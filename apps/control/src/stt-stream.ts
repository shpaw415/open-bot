import { languageCode, sttStreaming, type SttConfig } from "./voice-catalog"

export type DictationSocket = {
  kind: "dictation"
  approval?: string | null
  userId: string
  config: SttConfig
  language: string
  stream?: { message(data: string | Uint8Array): void; close(): void }
}

const active = new Set<string>()
const bytesPerSecond = 24000 * 2
const maxTranscriptChars = 65_536
const join = (...parts: string[]) => parts.map(s => s.trim()).filter(Boolean).join(" ")

function endpoint(config: SttConfig, language: string) {
  if (config.provider === "openai-stt") return "wss://api.openai.com/v1/realtime?intent=transcription"
  const query = new URLSearchParams({ sample_rate: "24000", interim_results: "true" })
  if (language) query.set("language", language)
  if (config.provider === "xai-stt") {
    query.set("model", config.model)
    query.set("encoding", "pcm")
    if (language) query.set("format", "true")
    return `wss://api.x.ai/v1/stt?${query}`
  }
  if (config.provider !== "cloudflare-stt") throw new Error("unsupported")
  query.set("encoding", "linear16")
  query.set("channels", "1")
  query.set("smart_format", "true")
  query.set("punctuate", "true")
  if (!language) query.set("language", "multi")
  return `wss://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/ai/run/${config.model}?${query}`
}

function string(value: unknown) {
  if (typeof value !== "string" || value.length > maxTranscriptChars) throw new Error("invalid provider message")
  return value
}

function connectProvider(url: string, headers: Record<string, string>) {
  const Socket = WebSocket as typeof WebSocket & {
    new (url: string, options: { headers: Record<string, string> }): WebSocket
  }
  return new Socket(url, { headers })
}

export function openDictation(
  client: { send(data: string): number; close(): void },
  { config, language: locale, userId }: DictationSocket,
  connect = connectProvider,
): DictationSocket["stream"] {
  const language = languageCode(locale)
  let upstream: WebSocket
  try {
    if (active.has(userId) || sttStreaming(config) === "none") throw new Error("unavailable")
    upstream = connect(endpoint(config, language), { Authorization: `Bearer ${config.apiKey}` })
  } catch {
    client.send('{"type":"error"}')
    client.close()
    return
  }
  active.add(userId)
  let phase: "connecting" | "ready" | "finishing" | "closed" = "connecting"
  let bytes = 0, frames = 0
  const lifetime = setTimeout(fail, 210_000)
  let timer = setTimeout(fail, 10_000)
  function deadline(ms: number) {
    clearTimeout(timer)
    timer = setTimeout(fail, ms)
  }
  function close() {
    if (phase === "closed") return
    phase = "closed"
    clearTimeout(timer)
    clearTimeout(lifetime)
    active.delete(userId)
    upstream.onopen = upstream.onmessage = upstream.onerror = upstream.onclose = null
    upstream.close()
  }
  function fail() {
    if (phase === "closed") return
    close()
    client.send('{"type":"error"}')
    client.close()
  }
  function ready() {
    if (phase !== "connecting") return fail()
    phase = "ready"
    deadline(15_000)
    if (client.send('{"type":"ready"}') <= 0) fail()
  }
  let lastPartial: string | undefined
  function snapshot(text: string, final = false) {
    if (phase === "connecting" || (final && phase !== "finishing") || text.length > maxTranscriptChars) return fail()
    if (!final && text === lastPartial) return
    lastPartial = text
    if (client.send(JSON.stringify({ type: final ? "done" : "partial", text })) <= 0) return fail()
    if (final) {
      close()
      client.close()
    }
  }
  const send = (event: object) => upstream.send(JSON.stringify(event))

  // Explicit commits give finish a known acknowledgement count, even when
  // release races a pause. Commit order, not completion order, orders turns.
  type Turn = { text: string; final: boolean }
  const turns = new Map<string, Turn>()
  let turnChars = 0
  // Transcription can race the acknowledgement that establishes audio order.
  // Keep only validated updates, bounded even for repeated empty deltas.
  const early = new Map<string, Turn[]>()
  let queuedUpdates = 0, queuedChars = 0
  let commits = 0, pendingBytes = 0, quietBytes = 0
  function commit() {
    if (!pendingBytes) return
    // OpenAI requires at least 100 ms per commit, including the last tail.
    if (pendingBytes < 4800) send({ type: "input_audio_buffer.append", audio: Buffer.alloc(4800 - pendingBytes).toString("base64") })
    send({ type: "input_audio_buffer.commit" })
    commits++
    pendingBytes = quietBytes = 0
  }
  function publishTurns(onlyFinal = false) {
    const items = [...turns.values()]
    const final = phase === "finishing" && !early.size && commits === items.length && items.every(t => t.final)
    if (!onlyFinal || final) snapshot(join(...items.map(t => t.text)), final)
  }
  function applyUpdate(turn: Turn, update: Turn) {
    if (turn.final) return fail()
    // Bound retained text before concatenation. A trimmed snapshot can hide
    // arbitrarily many leading and trailing spaces across multiple turns.
    const replace = update.final || config.model === "whisper-1"
    turnChars += update.text.length - (replace ? turn.text.length : 0)
    if (turnChars > maxTranscriptChars) return fail()
    turn.final = update.final
    turn.text = replace ? update.text : turn.text + update.text
    publishTurns()
  }
  function append(data: Uint8Array) {
    const pcm = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    send({ type: "input_audio_buffer.append", audio: pcm.toString("base64") })
    pendingBytes += pcm.length
    for (let i = 0; i < pcm.length; i += 2) {
      quietBytes = Math.abs(pcm.readInt16LE(i)) < 500 ? quietBytes + 2 : 0
    }
    if (pendingBytes >= bytesPerSecond * 8 ||
        (pendingBytes >= bytesPerSecond && quietBytes >= bytesPerSecond / 3)) commit()
  }

  upstream.onerror = upstream.onclose = fail
  upstream.onopen = () => {
    try {
      if (config.provider === "cloudflare-stt") return ready()
      if (config.provider === "openai-stt") {
        const input = {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: { model: config.model, language: language || undefined },
          turn_detection: null,
        }
        send({ type: "session.update", session: { type: "transcription", audio: { input } } })
      }
    } catch { fail() }
  }
  let stable = "", chunks = "", interim = ""
  upstream.onmessage = ({ data }) => {
    try {
      if (typeof data !== "string" || data.length > 1024 * 1024) return fail()
      const e = JSON.parse(data)
      const type = string(e.type)
      if (type === "error" || type === "Error" || type.endsWith(".failed")) return fail()
      if (config.provider === "openai-stt") {
        if (type === "session.updated") return ready()
        if (type === "input_audio_buffer.committed") {
          const id = string(e.item_id)
          if (!id || id.length > 256 || turns.has(id) || turns.size >= commits) return fail()
          const turn = { text: "", final: false }
          turns.set(id, turn)
          const queued = early.get(id)
          if (!queued) return
          early.delete(id)
          for (const update of queued) {
            queuedUpdates--
            queuedChars -= update.text.length
            applyUpdate(turn, update)
            if (phase === "closed") return
          }
        }
        if (type === "conversation.item.input_audio_transcription.delta" ||
            type === "conversation.item.input_audio_transcription.completed") {
          const id = string(e.item_id)
          if (!id || id.length > 256) return fail()
          const final = type.endsWith(".completed")
          const update = { final, text: string(final ? e.transcript : e.delta) }
          const turn = turns.get(id)
          if (turn) return applyUpdate(turn, update)
          const queued = early.get(id) ?? []
          if (queued.at(-1)?.final || (!queued.length && early.size >= 32)) return fail()
          queuedChars += update.text.length
          if (++queuedUpdates > 1024 || queuedChars > maxTranscriptChars * 2) return fail()
          queued.push(update)
          early.set(id, queued)
        }
      } else if (config.provider === "xai-stt") {
        if (type === "transcript.created") return ready()
        if (type === "transcript.done") return snapshot(string(e.text).trim(), true)
        if (type !== "transcript.partial") return
        const text = string(e.text)
        // speech_final replaces the entire utterance, including locked chunks.
        if (e.speech_final) {
          stable = join(stable, text)
          chunks = ""
        } else if (e.is_final) chunks = join(chunks, text)
        snapshot(join(stable, chunks, e.is_final || e.speech_final ? "" : text))
      } else if (type === "Results") {
        if (typeof e.is_final !== "boolean") return fail()
        interim = string(e.channel.alternatives[0].transcript)
        if (e.is_final) {
          stable = join(stable, interim)
          interim = ""
        }
        snapshot(join(stable, interim))
      } else if (type === "Metadata" && phase === "finishing") {
        // CloseStream flushes final Results before the trailing Metadata.
        if (interim.trim()) return fail()
        snapshot(stable, true)
      }
    } catch { fail() }
  }
  return {
    close,
    message(data) {
      try {
        if (phase !== "ready" || upstream.readyState !== 1 || upstream.bufferedAmount > 1024 * 1024) return fail()
        if (typeof data === "string") {
          if (data !== "finish" || !bytes) return fail()
          phase = "finishing"
          deadline(15_000)
          if (config.provider === "openai-stt") {
            commit()
            publishTurns(true)
          } else send({ type: config.provider === "xai-stt" ? "audio.done" : "CloseStream" })
          return
        }
        bytes += data.byteLength
        if (!data.byteLength || data.byteLength % 2 || data.byteLength > 65536 ||
            bytes > 180 * bytesPerSecond || ++frames > 72000) return fail()
        deadline(15_000)
        if (config.provider === "openai-stt") append(data)
        else upstream.send(data)
      } catch { fail() }
    },
  }
}
