import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import { readBoundedBytes } from "./body-limit"
import { companionChoice } from "./companion"
import { suiteKey } from "./managed-ai"
import { effectiveSpeech } from "./speech-auto"
import { teamMode } from "./team"
import {
  parseSttConfig,
  parseTtsConfig,
  resolveVoiceConfig,
  runStt,
  runTts,
  type VoiceKind,
} from "./voice-providers"
import {
  serviceSpeech,
  serviceTranscription,
  voiceService,
} from "./voice-service"

const phrase = "Hello, this is a voice test."
type Recording = { audio: Uint8Array; mime: string }
const sampleLimit = 4 * 1024 * 1024

// Resolve the same effective configuration as /api/stt and /api/tts. Only a
// fixed prompt or an owner-recorded sample can be used for a test.
export function speechTestsFor(
  db: Db,
  owner: string,
  authorized: () => boolean,
) {
  function prepare(kind: VoiceKind) {
    const user = db.userById(owner)
    if (!user || !db.desktop(owner)) return null
    const service = voiceService(db, owner, kind)
    if (service === "stale") return null
    const scope = teamMode(db)
    const { value } = resolveVoiceConfig(db, owner)
    const active = service
      ? value
      : effectiveSpeech(db, owner, scope, kind, value)
    if (!active) return null
    const stt = !service && kind === "stt" ? parseSttConfig(active) : null
    const tts = !service && kind === "tts" ? parseTtsConfig(active) : null
    const config = stt ?? tts
    if (!service && !config) return null
    const language =
      kind === "stt" ? (value.sttLanguage ?? value.language) : value.language
    const provider = service?.id ?? config?.provider
    const model =
      service?.model ?? (config && "model" in config ? config.model : "")
    const destination = [provider, model].filter(Boolean).join("/")
    if (!/^[a-zA-Z0-9@_+.~:/-]{1,512}$/.test(destination)) return null
    const managed =
      service?.id === "open-bot-ai"
        ? [suiteKey(db, owner), companionChoice(db, user)]
        : null
    const revision = createHash("sha256")
      .update(
        JSON.stringify([scope, kind, destination, value, config, managed]),
      )
      .digest("hex")
    return {
      revision,
      destination,
      async run(signal: AbortSignal, recording?: Recording) {
        signal.throwIfAborted()
        if (kind === "stt") {
          if (!recording) throw Error("Missing recording")
          const text = service
            ? await serviceTranscription(
                service,
                new File(
                  [Buffer.from(recording.audio)],
                  "sample." + recording.mime.slice(6),
                  { type: recording.mime },
                ),
                language,
                signal,
              )
            : await runStt({
                config: stt!,
                language,
                signal,
                ...recording,
              })
          return { text: text.trim().slice(0, 2000) }
        }
        const bytes = service
          ? await readBoundedBytes(
              await serviceSpeech(service, phrase, signal),
              sampleLimit,
              "audio_too_large",
              "Speech audio too large",
              signal,
            )
          : (
              await runTts({
                config: tts!,
                language,
                text: phrase,
                signal,
                maxBytes: sampleLimit,
              })
            ).bytes
        if (bytes.length > sampleLimit) throw Error("Sample too large")
        // Serve only audio with a recognized signature, never an upstream
        // Content-Type or a successful HTTP response containing an error page.
        const prefix = Buffer.from(bytes.subarray(0, 12)).toString("latin1")
        const mime =
          prefix.startsWith("RIFF") && prefix.endsWith("WAVE")
            ? "audio/wav"
            : prefix.startsWith("ID3") ||
                (bytes[0] === 255 && ((bytes[1] ?? 0) & 224) === 224)
              ? "audio/mpeg"
              : prefix.startsWith("OggS")
                ? "audio/ogg"
                : null
        if (!mime) throw Error("Invalid audio")
        return {
          audio: new Response(Buffer.from(bytes), {
            headers: {
              "Content-Type": mime,
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          }),
        }
      },
    }
  }

  return {
    review(kind: VoiceKind) {
      const prepared = prepare(kind)
      if (!prepared) return null
      return {
        revision: prepared.revision,
        destination: prepared.destination,
        action:
          kind === "stt"
            ? "Record 3 seconds from your microphone and send the audio for transcription."
            : `Generate a playback sample from “${phrase}” and listen on this device.`,
      }
    },
    run(
      kind: VoiceKind,
      expected: string,
      signal: AbortSignal,
      recording?: Recording,
    ) {
      if (!authorized()) return null
      const fresh = prepare(kind)
      if (!fresh || fresh.revision !== expected) return null
      return fresh.run(signal, recording)
    },
  }
}
