import { coordinatedCapture } from "./dashboard-microphone"
import { voiceWorklet } from './voice-stream-worklet'

const RATE = 24_000
const PAUSE_MS = 500
const format = { type: 'audio/pcm', rate: RATE }

type Options = {
  url: string
  voice: string
  instructions: string
  tools: unknown[]
  // Return the immediate receipt. Background work can report back via notify().
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>
  emit: (type: string, data?: unknown) => void
}

type Fields = Record<string, unknown>
function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function str(value: unknown) {
  return typeof value === 'string' ? value : ''
}

function level(samples: Float32Array) {
  let sum = 0
  for (const sample of samples) sum += sample * sample
  return Math.min(1, Math.sqrt(sum / samples.length) * 4)
}

// Generation may finish well before playback. Keep the audio clock and the
// item's PCM position separate: gaps between chunks aren't part of the item.
function playback(context: AudioContext, drained: () => void) {
  type Chunk = { start: number; offset: number; id: string; index: number; samples: Float32Array }
  const queued = new Map<AudioBufferSourceNode, Chunk>()
  let next = 0
  let part: { id: string; index: number; length: number } | undefined

  function play(encoded: string, id: string, index: number) {
    const raw = atob(encoded)
    if (!raw.length || raw.length % 2) throw new Error('Invalid PCM')
    // start() can detach views returned by getChannelData(). Keep our clock
    // and meter independent of the browser's acquisition of the buffer.
    const samples = new Float32Array(raw.length / 2)
    for (let i = 0; i < samples.length; i++) {
      const word = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8)
      samples[i] = (word << 16 >> 16) / 32768
    }
    const buffer = context.createBuffer(1, samples.length, RATE)
    buffer.copyToChannel(samples, 0)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    source.onended = () => {
      source.disconnect()
      if (queued.delete(source) && !queued.size) drained()
    }
    if (!part || part.id !== id || part.index !== index) part = { id, index, length: 0 }
    const start = Math.max(context.currentTime, next)
    source.start(start)
    queued.set(source, { start, id, index, offset: part.length, samples })
    part.length += samples.length
    next = start + samples.length / RATE
  }

  function clear() {
    const now = context.currentTime
    const cuts = new Map<string, Fields>()
    for (const [source, { start, id, index, offset, samples }] of queued) {
      source.onended = null
      source.stop()
      source.disconnect()
      const heard = Math.max(0, now - start)
      if (id && heard < samples.length / RATE && !cuts.has(id)) {
        cuts.set(id, { type: 'conversation.item.truncate', item_id: id, content_index: index,
          audio_end_ms: Math.floor(1000 * (offset / RATE + heard)) })
      }
    }
    queued.clear()
    next = 0
    part = undefined
    return cuts.values()
  }

  function currentLevel() {
    for (const { start, samples } of queued.values()) {
      const i = Math.floor((context.currentTime - start) * RATE)
      if (i >= 0 && i < samples.length) return level(samples.subarray(i, i + 480))
    }
    return 0
  }
  return { play, clear, currentLevel, get busy() { return queued.size > 0 } }
}

/** Call directly from the start gesture. The gateway owns authentication and model selection.
 * https://docs.x.ai/developers/rest-api-reference/inference/voice#realtime
 */
export function startRealtime({ url, voice, instructions, tools, call, emit }: Options) {
  let context: AudioContext | undefined
  let stream: MediaStream | undefined
  let mic: MediaStreamAudioSourceNode | undefined
  let node: AudioWorkletNode | undefined
  let moduleUrl: string | undefined
  let audio: ReturnType<typeof playback> | undefined
  let ws: WebSocket | undefined
  let stopped = false
  let muted = false
  let ready = false
  let userSpeaking = false
  let waiting = false // VAD end or client response.create, before response.created
  let active: string | undefined
  let cancelNext = false
  let discard = false
  let phase = ''
  let pause: ReturnType<typeof setTimeout> | undefined
  const setup = setTimeout(() => end('Voice setup timed out.'), 30_000)
  const notices: string[] = []
  const retired = new Set<string>()
  const transcripts = new Set<string>()
  const partials = new Map<string, string>()
  const functions = new Set(tools.filter(object).filter(t => t.type === 'function').map(t => str(t.name)))
  const calls = new Set<string>()
  const items = new Map<string, string>()
  const drafts = new Map<string, { name: string; args: string }>()
  let pending = 0
  let resume = false

  function end(error?: string) {
    if (stopped) return
    stopped = true
    clearTimeout(setup)
    clearTimeout(pause)
    globalThis.removeEventListener?.('pagehide', stop)
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      ws.close()
    }
    for (const track of stream?.getTracks() ?? []) {
      track.onended = null
      track.stop()
    }
    mic?.disconnect()
    if (node) {
      node.port.onmessage = node.port.onmessageerror = node.onprocessorerror = null
      node.port.close()
      node.disconnect()
    }
    if (moduleUrl) URL.revokeObjectURL(moduleUrl)
    audio?.clear()
    void context?.close().catch(() => {})
    if (error) emit('error', error)
    emit('ended')
  }

  function stop() { end() }

  function send(message: Fields) {
    if (stopped) return
    try {
      if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 128 * 1024)
        return end('Voice connection unavailable or too slow.')
      ws.send(JSON.stringify(message))
    } catch {
      end('Could not send voice data.')
    }
  }

  function requestResponse() {
    waiting = true
    send({ type: 'response.create' })
  }

  function update() {
    if (stopped || !ready) return
    clearTimeout(pause)
    // A response boundary closes the batch of parallel calls. Send one
    // continuation, never one per promise, and don't preempt a new VAD turn.
    if (resume && !pending && active === undefined && !waiting && !userSpeaking) {
      resume = false
      requestResponse()
    }
    if (stopped) return
    const next = audio?.busy ? 'speaking' : waiting || active !== undefined || resume ? 'thinking' : 'listening'
    if (next === 'listening' && !userSpeaking && !pending && !cancelNext && notices.length) {
      pause = setTimeout(() => {
        const text = notices.splice(0).join('\n')
        send({ type: 'conversation.item.create', item: {
          type: 'message', role: 'user', content: [{ type: 'input_text', text }],
        } })
        requestResponse()
        update()
      }, PAUSE_MS)
    }
    if (next !== phase) {
      phase = next
      emit(next)
    }
  }

  function interrupt(manual = true) {
    if (stopped || !ready) return
    const busy = active !== undefined || waiting || audio?.busy || resume
    const cuts = audio?.clear()
    // Server VAD cancels generation itself. A second cancel could race the
    // following response. Truncate even if only local playout was outstanding.
    if (manual && waiting) cancelNext = true
    if (manual && active !== undefined) send({ type: 'response.cancel', response_id: active || undefined })
    for (const cut of cuts ?? []) send(cut)
    if (active) retired.add(active)
    active = undefined
    discard = !!busy || discard
    resume = waiting = false
    partials.clear()
    drafts.clear()
    items.clear()
    if (busy && !stopped) {
      phase = 'interrupted'
      emit(phase)
    }
    update()
  }

  function transcript(role: 'user' | 'assistant', id: string, text: string) {
    const key = `${role}:${id}`
    if (stopped || !text.trim() || (id && transcripts.has(key))) return
    if (id) transcripts.add(key)
    emit('transcript', { role, text: text.trim() })
  }

  async function runTool(call_id: string, name: string, raw: unknown) {
    calls.add(call_id)
    pending++
    resume = true
    let output: string
    try {
      const args: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (!name || !functions.has(name) || !object(args)) throw new Error('Invalid call')
      output = JSON.stringify(await call(name, args)) ?? 'null'
    } catch {
      output = JSON.stringify({ error: 'Tool call failed.' })
    }
    pending--
    send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id, output } })
    update()
  }

  function tool(event: Fields, done: boolean) {
    if (stopped) return
    const id = str(event.item_id) || str(event.id)
    const callId = str(event.call_id) || items.get(id)
    if (!callId || calls.has(callId)) return
    if (id) items.set(id, callId)
    const draft = drafts.get(callId) ?? { name: '', args: '' }
    draft.name = str(event.name) || draft.name
    draft.args += str(event.delta)
    if (!done) {
      drafts.set(callId, draft)
      return
    }
    drafts.delete(callId)
    void runTool(callId, draft.name, event.arguments ?? draft.args)
  }

  function outputItem(item: unknown, done: boolean) {
    if (!object(item) || (item.status && done && item.status !== 'completed')) return
    if (item.type === 'function_call') tool(item, done)
    if (done && item.role === 'assistant' && Array.isArray(item.content)) {
      const text = item.content.filter(object).map(p => str(p.transcript) || str(p.text)).join('')
      transcript('assistant', str(item.id) || active || '', text)
    }
  }

  function receive(event: Fields) {
    const type = str(event.type).replace(/^response\.output_(audio|text)/, 'response.$1')
    if (type === 'error') {
      // A manual cancel may cross response.done on the wire.
      if (ready && object(event.error) && /no active response/i.test(str(event.error.message))) return
      const code = object(event.error) ? str(event.error.code) : ''
      if (code === 'companion_busy') return end('Session already active.')
      if (code === 'gateway_unavailable') return end('Voice gateway unavailable.')
      if (code === 'setup_timeout') return end('Voice setup timed out.')
      return end('The voice service reported an error.')
    }
    if (type === 'session.updated' && !ready) {
      clearTimeout(setup)
      ready = true
      emit('ready')
      return update()
    }
    if (!ready) return
    if (type === 'input_audio_buffer.speech_started') {
      cancelNext = false
      userSpeaking = true
      return interrupt(false)
    }
    if (type === 'input_audio_buffer.speech_stopped') {
      userSpeaking = false
      waiting = true
      return update()
    }
    if (type === 'conversation.item.input_audio_transcription.completed')
      return transcript('user', str(event.item_id), str(event.transcript))
    if (!type.startsWith('response.')) return
    const response = object(event.response) ? event.response : {}
    const responseId = str(event.response_id) || str(response.id)
    if (retired.has(responseId)) return
    if (type === 'response.created') {
      if (userSpeaking || cancelNext) {
        if (responseId) retired.add(responseId)
        if (cancelNext) send({ type: 'response.cancel', response_id: responseId || undefined })
        cancelNext = false
        return update()
      }
      discard = waiting = false
      active = responseId
      return update()
    }
    if (discard || userSpeaking || (responseId && active && responseId !== active)) return
    const id = str(event.item_id) || responseId || active || ''
    switch (type) {
      case 'response.audio.delta': {
        const encoded = str(event.delta)
        if (!encoded) return
        active ||= responseId
        waiting = false
        audio?.play(encoded, str(event.item_id), Number(event.content_index) || 0)
        break
      }
      case 'response.audio_transcript.delta':
      case 'response.text.delta':
        partials.set(id, (partials.get(id) ?? '') + str(event.delta))
        return
      case 'response.audio_transcript.done':
      case 'response.text.done':
        transcript('assistant', id, str(event.transcript) || str(event.text) || partials.get(id) || '')
        partials.delete(id)
        return
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done':
        tool(event, type.endsWith('.done'))
        break
      case 'response.output_item.added':
      case 'response.output_item.done':
        outputItem(event.item, type.endsWith('.done'))
        break
      case 'response.done': {
        // Also accept a standalone final snapshot. Keep the batch open while
        // validating it, even when several malformed calls fail synchronously.
        const completedId = responseId || active || ''
        active = completedId
        if (response.status === 'cancelled' || response.status === 'canceled') return interrupt(false)
        if (response.status === 'failed') return end('Voice response failed.')
        if (response.status !== 'incomplete') {
          if (Array.isArray(response.output)) for (const item of response.output) outputItem(item, true)
          for (const [key, text] of partials) transcript('assistant', key, text)
        }
        partials.clear()
        drafts.clear()
        items.clear()
        if (completedId) retired.add(completedId)
        active = undefined
        waiting = false
        break
      }
      default: return
    }
    update()
  }

  function capture({ data }: MessageEvent<ArrayBuffer>) {
    if (!ready || stopped) return
    if (audio?.busy) emit('audioLevel', audio.currentLevel())
    if (muted) {
      // End an open VAD turn with silence, never with captured samples.
      if (userSpeaking) send({ type: 'input_audio_buffer.append', audio: btoa('\0'.repeat(data.byteLength)) })
      return
    }
    const pcm = new DataView(data)
    if (!audio?.busy) {
      const samples = new Float32Array(data.byteLength / 2)
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768
      emit('audioLevel', level(samples))
    }
    send({ type: 'input_audio_buffer.append', audio: btoa(String.fromCharCode(...new Uint8Array(data))) })
  }

  async function start() {
    if (!['ws:', 'wss:'].includes(new URL(url).protocol)) throw new Error('Invalid gateway')
    globalThis.addEventListener?.('pagehide', stop)
    // Unlock playback in the click handler. Use the hardware sample rate for
    // Firefox; voice-pcm downmixes/resamples to 20 ms of little-endian PCM16.
    context = new AudioContext()
    const unlocked = context.resume().catch(() => end('Could not start audio playback.'))
    const input = await coordinatedCapture({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    if (stopped) {
      for (const track of input.getTracks()) track.stop()
      return
    }
    stream = input
    for (const track of stream.getTracks()) {
      track.enabled = !muted
      track.onended = () => end('Microphone disconnected.')
    }
    mic = context.createMediaStreamSource(input)
    moduleUrl = URL.createObjectURL(new Blob([voiceWorklet], { type: 'text/javascript' }))
    await Promise.all([context.audioWorklet.addModule(moduleUrl), unlocked])
    if (stopped) return
    URL.revokeObjectURL(moduleUrl)
    moduleUrl = undefined
    node = new AudioWorkletNode(context, 'voice-pcm', {
      channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 0,
    })
    node.onprocessorerror = node.port.onmessageerror = () => end('Microphone processing failed.')
    node.port.onmessage = capture
    mic.connect(node)
    audio = playback(context, () => {
      if (muted && !stopped) emit('audioLevel', 0)
      update()
    })

    ws = new WebSocket(url)
    ws.onopen = () => send({ type: 'session.update', session: {
      voice, instructions, tools, turn_detection: { type: 'server_vad' },
      audio: { input: { format }, output: { format } },
    } })
    ws.onerror = () => end('Voice connection failed.')
    ws.onclose = e => end(ready && e.code === 1000 ? undefined : 'Voice connection closed.')
    ws.onmessage = ({ data }) => {
      if (stopped) return
      try {
        const event: unknown = JSON.parse(data)
        if (!object(event) || !str(event.type)) throw new Error('Invalid event')
        receive(event)
      } catch {
        end('Could not process voice data.')
      }
    }
  }

  void start().catch(() => end('Could not start voice. Check microphone access and browser audio support.'))
  return {
    stop,
    interrupt: () => interrupt(),
    mute(value: boolean) {
      if (stopped) return
      muted = value
      for (const track of stream?.getTracks() ?? []) track.enabled = !muted
      if (ready && muted && !audio?.busy) emit('audioLevel', 0)
    },
    notify(text: string) {
      if (stopped || !text.trim()) return
      notices.push(text.trim())
      update()
    },
  }
}
