import { companionChoice } from "./companion"
import { guideName, guideVoices } from "../../../packages/ai/src/guide-names"
import { suiteKey } from "./managed-ai"
import { managedService } from "./managed-services"
import { resolveVoiceConfig } from "./voice-providers"
import type { Db } from "@open-bot/db"
import { selectedService } from "./plugin-providers"
import { languageCode, ttsMaxChars, type VoiceKind } from "./voice-catalog"

// Only an absent selection permits use of the built-in provider.
export function voiceService(db: Db, uid: string, kind: VoiceKind) {
  try {
    const plugin = selectedService(db, uid, kind)
    if (plugin) return plugin
    if (!suiteKey(db, uid)) return null
    const { value } = resolveVoiceConfig(db, uid)
    if (value[kind === "stt" ? "sttProvider" : "ttsProvider"]) return null
    const user = db.userById(uid)
    if (!user || user.disabled) return null
    const choice = companionChoice(db, user)
    const language = kind === "stt" ? value.sttLanguage ?? value.language : value.language
    return managedService(db, uid, kind, languageCode(language) || choice.lang,
      guideVoices[guideName(choice.guide, choice.variant)])
  } catch {
    return "stale" as const
  }
}

type Service = Exclude<ReturnType<typeof voiceService>, "stale" | null>

export async function serviceTranscription(service: Service, file: File, language: string, signal: AbortSignal) {
  const form = new FormData()
  form.set("model", service.model)
  const code = languageCode(language)
  if (code) form.set("language", code)
  form.set("file", file, file.name || "audio.webm")
  const stream = await service.request(form, signal)
  const result = await new Response(stream).json() as { text?: unknown } | null
  if (typeof result?.text !== "string") throw new Error("Missing transcription")
  return result.text.trim()
}

export async function serviceSpeech(service: Service, text: string, signal: AbortSignal) {
  // A saved provider's voice may be a private clone ID. Don't forward it.
  const stream = await service.request({
    model: service.model, input: ttsMaxChars(text), voice: "alloy", response_format: "mp3",
  }, signal)
  return new Response(stream, {
    headers: { "content-type": "audio/mpeg", "cache-control": "no-store" },
  })
}
