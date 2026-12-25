import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import {
  DASHBOARD_ACTIONS,
  type DashboardActionName,
} from "../../../packages/plugin-kit/src/dashboard-actions"
import { connectorEntries } from "./plugin-providers"
import { managedOrigin, suiteKey } from "./managed-ai"
import { effectiveSpeech } from "./speech-auto"
import { teamMode } from "./team"
import {
  parseSttConfig,
  parseTtsConfig,
  resolveVoiceConfig,
} from "./voice-providers"
import { voiceService } from "./voice-service"

type Binding = {
  pluginId: string
  installId: string
  revision: string
  action: DashboardActionName
}
type Kind = "stt" | "tts"
type Approval = {
  uid: string
  binding: Binding
  fingerprint: string
  expires: number
  used: Set<string>
}
const approvals = new WeakMap<Db, Map<string, Approval>>()

// Keep credentials and provider routing state out of the browser. Re-resolve on
// dispatch, including when streaming failed and the same take falls back to POST.
function snapshot(db: Db, uid: string, b: Binding) {
  const row = db.installedPlugin(uid, b.pluginId)
  const user = db.userById(uid)
  const grants = (row?.manifest.permissions as { dashboardActions?: unknown })
    ?.dashboardActions
  if (
    !user ||
    user.disabled ||
    !row?.enabled ||
    !row.frameRevision ||
    row.frameRevision !== b.revision ||
    row.id !== b.installId ||
    !Array.isArray(grants) ||
    !grants.includes(b.action)
  )
    return
  const kind =
    b.action === "chat.dictate"
      ? "stt"
      : b.action === "chat.readMessage" || b.action === "chat.autoRead"
        ? "tts"
        : undefined
  const scope = teamMode(db)
  const parts: unknown[] = [uid, user.role, b, scope]
  let provider = ""
  if (kind) {
    const service = voiceService(db, uid, kind)
    if (service === "stale") return
    const { value } = resolveVoiceConfig(db, uid)
    parts.push(value.language)
    if (service) {
      if (service.id === "open-bot-ai") {
        provider = [service.id, service.model, managedOrigin()].join(" · ")
        parts.push(suiteKey(db, uid))
      } else {
        const entry = connectorEntries(db, user, {
          provider: service.id,
          model: service.model,
        }).find((item) => item.kind === kind)
        if (!entry?.destination) return
        provider = [
          entry.plugin,
          service.model,
          new URL(entry.destination).origin,
        ].join(" · ")
        parts.push(service.id, entry.destination, entry.revision)
      }
    } else {
      const effective = effectiveSpeech(db, uid, scope, kind, value)
      if (!effective) return
      const config =
        kind === "stt" ? parseSttConfig(effective) : parseTtsConfig(effective)
      if (!config?.apiKey) return
      parts.push(config)
      provider = [
        config.provider,
        "model" in config ? config.model : "default",
      ].join(" · ")
    }
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([...parts, provider]))
    .digest("hex")
  return { fingerprint, kind, provider, scope }
}

export function dashboardApproval(db: Db, uid: string, input: unknown) {
  if (!input || typeof input !== "object") return null
  const data = input as Record<string, unknown>
  const map = approvals.get(db) ?? new Map<string, Approval>()
  approvals.set(db, map)
  const now = Date.now()
  for (const [id, item] of map) if (item.expires <= now) map.delete(id)
  if (typeof data.token === "string") {
    const a = map.get(data.token)
    if (!a || a.uid !== uid) return null
    if (data.op === "release") {
      map.delete(data.token)
      return { ok: true }
    }
    if (data.op !== "verify" || !valid(db, a)) return null
    return { ok: true }
  }
  if (
    data.op !== "review" ||
    typeof data.pluginId !== "string" ||
    typeof data.installId !== "string" ||
    typeof data.revision !== "string" ||
    !DASHBOARD_ACTIONS.includes(data.action as DashboardActionName)
  )
    return null
  const binding: Binding = {
    pluginId: data.pluginId,
    installId: data.installId,
    revision: data.revision,
    action: data.action as DashboardActionName,
  }
  const state = snapshot(db, uid, binding)
  if (
    !state ||
    map.size >= 4096 ||
    [...map.values()].filter((a) => a.uid === uid).length >= 64
  )
    return null
  const token = crypto.randomUUID()
  const expires =
    now +
    (binding.action === "chat.autoRead"
      ? 660_000
      : state.kind === "stt"
        ? 300_000
        : 150_000)
  map.set(token, {
    uid,
    binding,
    fingerprint: state.fingerprint,
    expires,
    used: new Set(),
  })
  return { token, provider: state.provider, scope: state.scope }
}

function valid(db: Db, a: Approval, kind?: Kind) {
  if (a.expires <= Date.now()) return false
  const state = snapshot(db, a.uid, a.binding)
  return state?.fingerprint === a.fingerprint && (!kind || state.kind === kind)
}

export function checkSpeechApproval(
  db: Db,
  uid: string,
  token: string | null,
  kind: Kind,
  mode: "stream" | "post" | "check",
) {
  if (token === null) return true // Existing native control
  const a = approvals.get(db)?.get(token)
  try {
    if (!a || a.uid !== uid || !valid(db, a, kind)) return false
    if (mode !== "check" && a.binding.action !== "chat.autoRead") {
      if (a.used.has(mode) || a.used.has("post")) return false
      a.used.add(mode)
    }
    return true
  } catch {
    return false
  }
}
