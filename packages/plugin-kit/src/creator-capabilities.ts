import { DASHBOARD_ACTIONS } from "./dashboard-actions"
import {
  type IntentFormatSpec,
  type IntentKind,
  isIntentKind,
  validateIntentHandlerSpec,
} from "./intents"

// A closed vocabulary crosses the desktop boundary. No source text, free-form
// permission descriptions, credentials, display names, commands or payloads.
export const permissionKeys = [
  "projects.read",
  "projects.create",
  "projects.edit",
  "desktopShare",
  "providerAccounts.read",
  "providerAccounts.switch",
  "voice",
  "uiControl.read",
  "uiControl.act",
  "messages.read",
  "messages.modify",
  "messages.cancel",
  "messages.stream",
  "vaultRead",
  "vaultCreate",
  "desktopTools",
  "opencode",
  "notifications",
  "presence",
  "modals",
  "ai.models",
  "ai.chat",
  "ai.embeddings",
  "ai.media",
  "ai.sandbox",
  "ai.desktop",
  "ai.usage",
  ...DASHBOARD_ACTIONS,
] as const
export const effectKeys = [
  "publicAll",
  "publicRoutes",
  "setup",
  "uninstall",
  "alwaysOn",
  "hooks",
  "cron",
  "providers",
  "imports",
  "exports",
  "threadImages",
  "threadContext",
  "threadBadge",
  "commandEndpoints",
  "agentRequests",
  "shareText",
  "shareCard",
  "pickFile",
  "pickFolder",
  "share",
  "messageEvents",
  "agentInstructions",
  "agentExtensions",
  "agentTools",
  "mcp",
  "agentPlugins",
  "tools",
  "renderers",
  "lockedModals",
] as const
export const featureKeys = [
  "tabs",
  "files",
  "shortcuts",
  "react",
  "actions",
  "commands",
  "handlers",
  "extensions",
  "database",
  "pages",
  "skills",
  "personas",
  "agents",
  "dependencies",
  "optionalDependencies",
  "settings",
  "requiredInputs",
  "optionalInputs",
  "workflows",
  "textbox",
  "mentions",
  "themes",
  "languages",
  "appearance",
  "modals",
  "floating",
  "contributions",
] as const
export type PermissionKey = (typeof permissionKeys)[number]
export type EffectKey = (typeof effectKeys)[number]
export type FeatureKey = (typeof featureKeys)[number]
export type Receiver = {
  intent: IntentKind
  accepts: IntentFormatSpec[]
  produces: IntentFormatSpec[]
}
export type IntentFacts = {
  incoming: Receiver[]
  outgoing: IntentKind[]
  partial: boolean
}
export type DraftFacts = IntentFacts & {
  plugin: string
  access: Partial<Record<PermissionKey, number>>
  effects: Partial<Record<EffectKey, number>>
  features: Partial<Record<FeatureKey, number>>
  // Opaque change indicators for e.g. a different allowlist of the same size.
  revisions: Partial<Record<PermissionKey | EffectKey, string>>
}
export type Inspection = { generation: string; facts: DraftFacts | null }
export type DraftLink = { id: string; slug: string; expires: number }
export type DraftView = {
  facts: DraftFacts
  snapshot: string
  checked: number
  proof: string
}
export type InstalledEvidence = {
  plugin: string
  install: string
  frame: string
  version: string
  enabled: boolean
  providers: { name: string; active: boolean }[]
  services: { name: string; active: boolean }[]
}

export const checkoutSlug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
export const maxReceivers = 48

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}
function counts<K extends string>(
  v: unknown,
  keys: readonly K[],
): Partial<Record<K, number>> {
  if (!record(v)) throw Error()
  const result: Partial<Record<K, number>> = {}
  for (const [key, n] of Object.entries(v)) {
    if (
      !keys.includes(key as K) ||
      typeof n !== "number" ||
      !Number.isSafeInteger(n) ||
      n < 1 ||
      n > 1_000_000
    )
      throw Error()
    result[key as K] = n
  }
  return result
}

// Control treats desktop output as untrusted and rebuilds the entire response.
export function parseInspection(raw: string): Inspection | null {
  if (raw.length > 65536) return null
  try {
    const data: unknown = JSON.parse(raw)
    if (
      !record(data) ||
      typeof data.generation !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.generation)
    )
      return null
    const { generation, facts: f } = data
    if (f === null) return { generation, facts: null }
    if (
      !record(f) ||
      typeof f.plugin !== "string" ||
      !/^[a-z0-9][a-z0-9-]{1,62}$/.test(f.plugin) ||
      typeof f.partial !== "boolean" ||
      !Array.isArray(f.incoming) ||
      f.incoming.length > maxReceivers ||
      !Array.isArray(f.outgoing) ||
      !f.outgoing.every(isIntentKind) ||
      new Set(f.outgoing).size !== f.outgoing.length ||
      !record(f.revisions)
    )
      return null
    const access = counts(f.access, permissionKeys)
    const effects = counts(f.effects, effectKeys)
    const revisions: DraftFacts["revisions"] = {}
    for (const [k, value] of Object.entries(f.revisions)) {
      if (
        !(Object.hasOwn(access, k) || Object.hasOwn(effects, k)) ||
        typeof value !== "string" ||
        !/^[0-9a-f]{64}$/.test(value)
      )
        return null
      revisions[k as keyof typeof revisions] = value
    }
    const incoming = f.incoming.map((r: unknown): Receiver => {
      if (
        !record(r) ||
        !isIntentKind(r.intent) ||
        !Array.isArray(r.accepts) ||
        !Array.isArray(r.produces)
      )
        throw Error()
      const spec = validateIntentHandlerSpec(r.intent, {
        ...(r.accepts.length ? { accepts: r.accepts } : {}),
        ...(r.produces.length ? { produces: r.produces } : {}),
      })
      if (!spec.ok) throw Error()
      return {
        intent: r.intent,
        accepts: spec.value.accepts,
        produces: spec.value.produces,
      }
    })
    return {
      generation,
      facts: {
        plugin: f.plugin,
        partial: f.partial,
        outgoing: f.outgoing,
        incoming,
        access,
        effects,
        features: counts(f.features, featureKeys),
        revisions,
      },
    }
  } catch {
    return null
  }
}
