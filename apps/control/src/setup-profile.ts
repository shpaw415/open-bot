import { type Db, type User, vikingProviderReady } from "@open-bot/db"
import { type GuideChoice, guideName, profileFields, validGuide } from "../../../packages/ai/src/guide-names"
import { wakeDesktop } from "./desktop-wake"
import { desktopPhase } from "./docker"
import { names } from "./env"
import { HttpError } from "./http-error"
import { resolveVikingProvider } from "./key-vault"
import { sharedVikingActive } from "./team"
import { resolveVikingTargetForUser, vikingEmployeeUserId } from "./viking-target"
import { vikingUserId } from "./viking-user"
import { redactSecrets } from "./watchdog-rules"

const styles = {
  Laya: "Warm, affectionate, playfully curious and gently charming.",
  Liam: "Calm, confident and affectionate, with understated charm.",
  Elena: "An attentive, polished personal secretary. Show genuine warmth and interest.",
  Ero: "A discreet, organized personal secretary. Be direct, conversational and curious.",
  Yuna: "An enthusiastic creative partner. Spark ideas with vivid images and lively curiosity.",
  Yuri: "An inventive collaborator. Suggest unexpected connections and practical experiments.",
  Dani: "An animated storyteller with comic timing and playful self-deprecation.",
  Donny: "A witty assistant with dry, self-deprecating punchlines and mock seriousness.",
}

export function guideStyle(choice: GuideChoice) {
  const name = guideName(choice.guide, choice.variant)
  return `You are ${name}. ${styles[name]} Default to ${choice.lang === "en" ? "Canadian English" : "French"} unless asked otherwise. In French use ${choice.guide === "Ero" ? "vous" : "tu"} and ${choice.variant === "male" ? "masculine" : "feminine"} agreement for yourself.`
}

export function everydayAssistant(db: Db, userId: string) {
  const raw = db.getSetting(`setup_state:${userId}`)
  if (!raw) return ""
  try {
    const choice = JSON.parse(raw)?.assistant
    return validGuide(choice) ? guideStyle(choice) : ""
  } catch { return "" }
}

const labels = {
  name: "Preferred name", occupation: "Day-to-day work or studies", interests: "Interests",
  goals: "Goals", familiarity: "Experience with AI", style: "Preferred response style", more: "Other preferences",
}

// Only an explicit save sends the answers off the device. Never put free-form
// text in the setup settings, a system prompt or a company resource.
export async function saveSetupProfile(db: Db, user: User, answers: unknown, signal: AbortSignal) {
  const invalid = new HttpError(400, "Invalid profile answers", "setup_profile")
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw invalid
  const rows: string[] = []
  for (const [field, raw] of Object.entries(answers)) {
    if (!(field === "name" || profileFields.some(key => key === field)) || typeof raw !== "string" || raw.length > (field === "name" ? 42 : 500)) throw invalid
    const value = raw.trim().replace(/\s+/g, " ")
    if (value && redactSecrets(value) !== value) throw invalid
    if (value) rows.push(`- ${labels[field as keyof typeof labels]}: ${value}`)
  }
  if (!rows.length) throw invalid
  if (!vikingProviderReady(resolveVikingProvider(db, user.id)?.value ?? null)) {
    throw new HttpError(409, "Configure memory first", "setup_memory_unconfigured")
  }
  try {
    if (!sharedVikingActive(db) && await desktopPhase(user.id) !== "running") await wakeDesktop(db, user.id)
    const target = await resolveVikingTargetForUser(db, user.id, "user")
    const owner = target.shared ? vikingEmployeeUserId(user.id) : vikingUserId
    const headers = await target.headersFor({ actorPeerId: `user-${names(user.id).key}` })
    const write = (mode: "create" | "replace") => fetch(`${target.baseUrl}/api/v1/content/write`, {
      method: "POST", redirect: "error", headers: { ...headers, "content-type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      body: JSON.stringify({
        uri: `viking://user/${owner}/memories/preferences/open-bot-setup.md`,
        mode, content: ["# Open-bot setup preferences", ...rows].join("\n"),
      }),
    })
    let result = await write("create")
    let receipt = await result.json()
    if (receipt?.error?.code === "ALREADY_EXISTS") {
      result = await write("replace")
      receipt = await result.json()
    }
    if (!result.ok || receipt?.status !== "ok") throw Error()
    return Response.json({ saved: true })
  } catch {
    throw new HttpError(503, "Could not confirm memory save", "setup_memory_unavailable")
  }
}
