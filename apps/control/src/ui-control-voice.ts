import type { Db, User } from "@open-bot/db"
import { resolveSystem1 } from "./key-vault"
import { askSystem1, type DecisionAudio } from "./nav/client"
import { system1ProviderById } from "./system1"

export type VoiceConfirmDecision = "APPROVE" | "DENY" | "HOLD" | "UNCLEAR"

export type VoiceConfirmInput = {
  actionSummary: string
  risk: "reversible" | "destructive"
  transcript?: string
  audio?: DecisionAudio
  challengeWord?: string
}

export type VoiceConfirmResult = {
  available: boolean
  decision: VoiceConfirmDecision
  confidence: number
  mode?: "audio" | "transcript"
  reason?: string
}

const APPROVE_CONFIDENCE_MIN = 0.85
const DENY_HOLD_CONFIDENCE_MIN = 0.45
const VOICE_CONFIRM_TIMEOUT_MS = 3_000
const MAX_AUDIO_BASE64 = 512 * 1024 // ~384 KiB short clip

function modelSupportsAudio(provider: string, model: string): boolean {
  const m = model.toLowerCase()
  return (
    (provider === "cloudflare-clef" || provider === "selfhosted-clef") &&
    m.includes("omni")
  )
}

function parseSystem1Decision(
  answers: Record<string, unknown>,
): { decision: VoiceConfirmDecision; confidence: number } {
  const raw = answers.decision
  if (typeof raw === "string") {
    const up = raw.trim().toUpperCase()
    // Fail closed: unscored string APPROVE must never fabricate confidence >= 0.85.
    if (up === "APPROVE") return { decision: "APPROVE", confidence: 0 }
    if (up === "DENY" || up === "HOLD") return { decision: up, confidence: 0.5 }
    if (up === "UNCLEAR") return { decision: "UNCLEAR", confidence: 0 }
  }
  if (raw && typeof raw === "object") {
    const row = raw as Record<string, unknown>
    const val = String(row.value ?? row.answer ?? row.label ?? "")
      .trim()
      .toUpperCase()
    const conf =
      typeof row.confidence === "number" && Number.isFinite(row.confidence)
        ? row.confidence
        : typeof row.probability === "number" && Number.isFinite(row.probability)
          ? row.probability
          : typeof row.score === "number" && Number.isFinite(row.score)
            ? row.score
            : 0
    if (
      val === "APPROVE" ||
      val === "DENY" ||
      val === "HOLD" ||
      val === "UNCLEAR"
    ) {
      return { decision: val, confidence: Math.max(0, Math.min(1, conf)) }
    }
  }
  return { decision: "UNCLEAR", confidence: 0 }
}

export async function classifyVoiceConfirmation(
  db: Db,
  user: User,
  input: VoiceConfirmInput,
  fetchImpl: typeof fetch = fetch,
): Promise<VoiceConfirmResult> {
  const resolved = resolveSystem1(db, user.id)
  if (!resolved?.value?.endpoint) {
    return { available: false, decision: "UNCLEAR", confidence: 0, reason: "system1_unconfigured" }
  }
  const spec = system1ProviderById(resolved.value.provider)
  if (spec?.keyRequired && !resolved.value.apiKey) {
    return { available: false, decision: "UNCLEAR", confidence: 0, reason: "system1_missing_key" }
  }

  const cleanSummary = input.actionSummary.replace(/\s+/g, " ").trim().slice(0, 160)
  const cleanTranscript = (input.transcript ?? "").replace(/\s+/g, " ").trim().slice(0, 240)
  const cleanChallenge = (input.challengeWord ?? "").replace(/[^a-zA-Z0-9 -]/g, "").trim().slice(0, 40)
  const useAudio =
    Boolean(input.audio?.base64) &&
    input.audio!.base64.length <= MAX_AUDIO_BASE64 &&
    modelSupportsAudio(resolved.value.provider, resolved.value.model)

  if (!useAudio && !cleanTranscript) {
    return { available: true, decision: "UNCLEAR", confidence: 0, reason: "empty_input" }
  }

  // Strictly isolated state: ONLY the sanitized action summary + user's own
  // post-dialog mic audio/transcript. Zero DOM/plugin content enters System 1.
  const stateLines = [
    "Task: Classify the user's spoken reply (in ANY language) to an on-screen dashboard confirmation dialog.",
    `Pending action: ${cleanSummary}`,
    `Risk level: ${input.risk}`,
  ]
  if (cleanChallenge) {
    stateLines.push(`Required spoken challenge phrase for APPROVE: "${cleanChallenge}"`)
  }
  if (cleanTranscript) {
    stateLines.push(`User spoken reply: "${cleanTranscript}"`)
  } else {
    stateLines.push("User spoken reply is in the attached audio clip.")
  }

  const questions = {
    decision: {
      instructions:
        "Choose APPROVE only if the user unambiguously consents to execute the pending action right now" +
        (cleanChallenge ? ` AND explicitly spoke the required challenge phrase "${cleanChallenge}"` : "") +
        ". Choose DENY if the user says no, cancels, declines, or hesitates negatively. Choose HOLD if the user asks to pause, stop control, or take over. Choose UNCLEAR for background chatter, unrelated remarks, or ambiguous replies.",
      options: ["APPROVE", "DENY", "HOLD", "UNCLEAR"],
    },
  }

  try {
    const outcome = await askSystem1(
      {
        endpoint: resolved.value.endpoint,
        apiKey: resolved.value.apiKey,
        gatewayToken: resolved.value.gatewayToken,
        model: resolved.value.model,
        provider: resolved.value.provider,
      },
      {
        state: stateLines.join("\n"),
        questions,
        ...(useAudio ? { audio: input.audio } : {}),
        timeout: VOICE_CONFIRM_TIMEOUT_MS,
        retries: 0,
      },
      fetchImpl,
    )
    const { decision, confidence } = parseSystem1Decision(outcome.answers)

    // Asymmetric fail-safe thresholds
    if ((decision === "DENY" || decision === "HOLD") && confidence >= DENY_HOLD_CONFIDENCE_MIN) {
      return {
        available: true,
        decision,
        confidence,
        mode: useAudio ? "audio" : "transcript",
      }
    }
    if (decision === "APPROVE") {
      // Destructive actions without an explicit spoken challenge stay click-only!
      if (input.risk === "destructive" && !cleanChallenge) {
        return {
          available: true,
          decision: "UNCLEAR",
          confidence,
          mode: useAudio ? "audio" : "transcript",
          reason: "destructive_click_only",
        }
      }
      if (confidence >= APPROVE_CONFIDENCE_MIN) {
        return {
          available: true,
          decision: "APPROVE",
          confidence,
          mode: useAudio ? "audio" : "transcript",
        }
      }
    }
    return {
      available: true,
      decision: "UNCLEAR",
      confidence,
      mode: useAudio ? "audio" : "transcript",
      reason: "below_threshold",
    }
  } catch {
    // Fail closed on timeout / network / provider error — keep dialog open for click.
    return {
      available: true,
      decision: "UNCLEAR",
      confidence: 0,
      mode: useAudio ? "audio" : "transcript",
      reason: "classifier_unavailable",
    }
  }
}
