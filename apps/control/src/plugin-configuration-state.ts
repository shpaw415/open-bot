import { createHash } from "node:crypto"
import type { Db, User } from "@open-bot/db"
import {
  configIsSecret,
  configType,
  type PluginManifest,
  validateConfigValue,
} from "@open-bot/plugin-kit"
import { names } from "./env"
import type { EventHub } from "./events"
import { installationState } from "./plugin-install-receipts"
import { HttpError } from "./http-error"
import { keyVaultSpecById } from "./key-vault"
import { managedPlugin } from "./pack-plugin-state"
import { packHold } from "./pack-state"
import { installedAppearance } from "./plugin-appearance"
import { edges, installedGraph } from "./plugin-dependencies"
import { installationOf, type Delivery, saveDelivery, deliveries } from "./plugin-delivery"
import { composerNames } from "./plugin-names"
import { pageRestartPending, pageStateFor } from "./plugin-pages"
import { activationTarget } from "./plugin-providers"
import { serviceCatalog } from "./plugin-services/broker"
import { isStructuredVaultValue } from "./plugin-vault-store"
import { pluginConfigPayload, pluginSettingsFor, reapplyPluginConfig } from "./plugins-apply"
import { sh } from "./shell"

import { revision } from "./plugin-configuration-version"
export { revision }

export function refuse(code: string, status = 409): never {
  throw new HttpError(status, "Plugin setup could not continue. Check the current plan.", code)
}
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
export function snapshot(db: Db, user: User, id: string, workflows?: string[]) {
  const row = db.installedPlugin(user.id, id)
  if (!row) refuse("not_installed", 404)
  const manifest = row.manifest as PluginManifest
  const c = manifest.configuration
  if (!c || manifest.worker) refuse("legacy_configuration_unverified")
  const selected = workflows ? c.workflows.filter((w) => workflows.includes(w.id)) : c.workflows
  if (!selected.length || (workflows && selected.length !== workflows.length))
    refuse("unknown_workflow", 400)
  const checks = c.cases.filter((t) => selected.some((w) => w.checks.includes(t.id)))
  const settings = db.pluginSettings(user.id, id)
  const values = Object.fromEntries(settings.map((s) => [s.key, s.value]))
  const pack = managedPlugin(db, user.id, id)
  const hold = packHold(db, user.id, id)
  const payload = pluginConfigPayload(db, user.id, manifest, pluginSettingsFor(manifest, values))
  const effective = payload.settings as Record<string, string>
  const missing: string[] = []
  const problems: string[] = []
  if (!row.enabled) problems.push("disabled")
  if (!row.frameRevision || !row.applied.configuration?.reviewed) problems.push("review_required")
  if (hold === "released") problems.push("pack_released")
  if (row.applied.init?.ok === false || (manifest.setup?.commands?.length && !row.applied.init))
    problems.push("setup_unconfirmed")
  if (row.applied.warnings?.length) problems.push("installation_warnings")
  const fields = (manifest.configs ?? []).map((k) => {
    const value = effective[k.key]
    const secret = configIsSecret(k)
    const locked = hold === "held" && pack?.settings?.[k.key]?.mode === "enforced"
    const required = selected.some((w) => w.settings.includes(k.key))
    const present = typeof value === "string" && !!value.trim()
    if (required && !present) missing.push("config/" + k.key)
    if (present && !validateConfigValue(k, value).ok) problems.push("invalid_setting/" + k.key)
    return {
      key: k.key,
      type: configType(k),
      required,
      locked,
      present,
      ...(!secret ? { value, default: k.def, options: k.options, min: k.min, max: k.max } : {}),
    }
  })
  const keys = [
    ...(manifest.permissions?.vaultCreate ?? []),
    ...(manifest.permissions?.vaultRead ?? []),
  ].map((slug) => {
    const item = db.getUserKey(user.id, slug)
    const binding = c.bindings?.includes(slug) ?? false
    const present =
      !!item?.apiKey &&
      binding === isStructuredVaultValue(item.apiKey) &&
      !keyVaultSpecById(slug)?.fields.some((f) => f.required && !item[f.id]?.trim())
    const required = selected.some((w) => w.vault.includes(slug))
    if (required && !present) missing.push("vault/" + slug)
    return {
      slug,
      binding,
      required,
      present,
      access: manifest.permissions?.vaultCreate?.includes(slug) ? "create" : "read",
    }
  })
  const installed = db.installedPlugins(user.id)
  const dependencies = edges(installedGraph(installed)).filter(
    (e) => e.consumer === id && !e.optional,
  )
  if (dependencies.some((e) => e.status !== "ok")) problems.push("dependency_unavailable")
  const services = manifest.services?.imports?.length
    ? serviceCatalog(db, user.id).imports.filter((g) => g.consumer === id)
    : []
  if (services.some((g) => !g.current?.active)) problems.push("service_grant_required")
  const providers = new Map(
    checks.flatMap((t) =>
      t.kind === "provider" ? [[t.id, activationTarget(db, user, id, t.provider)] as const] : [],
    ),
  )
  const appearance = checks.some((t) => t.kind === "appearance")
    ? installedAppearance(
        db,
        user.id,
        installed,
        composerNames(db, user.id, installed).find((n) => n.kind === "theme"),
      )
    : undefined
  const page = pageStateFor(user.id, id)
  const readers = installed.flatMap((i) => {
    const p = (i.manifest as PluginManifest).permissions
    return keys.some((k) => p?.vaultCreate?.includes(k.slug) || p?.vaultRead?.includes(k.slug))
      ? [installationOf(i)]
      : []
  })
  const shared = revision([
    user.id,
    user.role,
    readers,
    installationOf(row),
    row.enabled,
    row.applied.init?.ranAt,
    hold,
    pack?.settings,
    settings,
    payload,
    keys.map((k) => db.getUserKey(user.id, k.slug)),
    services,
    appearance?.version,
    dependencies.map((d) => [d, installed.find((i) => i.pluginId === d.provider)?.frameRevision]),
  ])
  const digest = revision([shared, [...providers]])
  return {
    shared,
    providers,
    row,
    manifest,
    c,
    selected,
    checks,
    payload,
    appearance,
    values,
    generation: page?.startedAt,
    restarting: pageRestartPending(user.id, id),
    plan: {
      revision: digest,
      fields,
      keys,
      missing,
      problems,
      workflows: selected.map((w) => w.id),
      inputs: c.inputs ?? [],
      checks: checks.map((t) => ({ id: t.id, kind: t.kind })),
    },
  }
}
export type Snapshot = ReturnType<typeof snapshot>

// An upgrade can tighten validation while preserving a user's previous
// settings. Only an atomic patch that fixes every invalid preference may pass.
export function correctable(s: Snapshot, problems = s.plan.problems) {
  return (
    problems.length > 0 &&
    problems.every((problem) =>
      s.plan.fields.some(
        (f) => !f.locked && "value" in f && problem === "invalid_setting/" + f.key,
      ),
    )
  )
}
export function settingPatch(s: Snapshot, patch: unknown) {
  if (!record(patch) || Object.keys(patch).some((k) => k !== "set" && k !== "clear"))
    refuse("invalid_patch", 400)
  const set = patch.set === undefined ? {} : patch.set
  const clear = patch.clear === undefined ? [] : patch.clear
  if (
    !record(set) ||
    !Array.isArray(clear) ||
    !clear.every((k) => typeof k === "string") ||
    [...Object.keys(set), ...clear].length !== new Set([...Object.keys(set), ...clear]).size
  )
    refuse("invalid_patch", 400)
  const changes = new Map<string, string | null>()
  for (const key of [...Object.keys(set), ...clear]) {
    const field = s.manifest.configs?.find((c) => c.key === key)
    if (!field || configIsSecret(field) || s.plan.fields.find((f) => f.key === key)?.locked)
      refuse("protected_or_unknown_setting")
    if (clear.includes(key)) {
      if (Object.hasOwn(s.values, key)) changes.set(key, null)
      continue
    }
    const value = set[key]
    if (!["string", "number", "boolean"].includes(typeof value) || value === "")
      refuse("invalid_value", 400)
    const result = validateConfigValue(field, value)
    if (!result.ok || !result.value.trim()) refuse("invalid_value", 400)
    if (s.plan.fields.find((f) => f.key === key)?.value !== result.value)
      changes.set(key, result.value)
  }
  if (s.plan.problems.some((p) => !changes.has(p.slice("invalid_setting/".length))))
    refuse("correct_invalid_settings", 400)
  return changes
}

export type DesktopResult = {
  ok: true
  changed?: boolean
  values?: Record<string, unknown>
  configured?: string[]
  revision?: string
}
export async function desktopCheck(
  s: Snapshot,
  action: "readback" | "inspect" | "verify" | "apply" | "reset" | "plan",
  message: unknown = {},
): Promise<DesktopResult> {
  const fields =
    action === "verify" ? s.checks.flatMap((t) => (t.kind === "tool" ? [t.field] : [])) : []
  const input = {
    id: s.row.pluginId,
    expected: createHash("sha256").update(JSON.stringify(s.payload)).digest("hex"),
    tool: s.row.applied.configuration?.toolDigest,
    action,
    message,
    fields,
    keys: s.c.inputs ?? [],
  }
  const r = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      names(s.row.userId).opencode,
      "/usr/local/bin/bun",
      "--no-env-file",
      "--install=disable",
      "--config=/opt/open-bot/empty-bunfig.toml",
      "/opt/open-bot/plugin-verify.ts",
    ],
    JSON.stringify(input),
    16000,
  ).catch(() => null)
  if (!r || r.code !== 0 || r.stdout.length > 16384) refuse("desktop_unverified")
  const result = JSON.parse(r.stdout)
  if (!result?.ok) refuse(result?.code === "sync_pending" ? "sync_pending" : "check_failed")
  return result
}

// Only the opaque receipt reaches the journal. Never persist tool output.
export function toolStamp(s: Snapshot, value?: string) {
  if (!s.c.inputs?.length) return undefined
  if (!value) refuse("missing_tool_revision")
  return revision([installationOf(s.row), value])
}

export interface SetupContext {
  db: Db
  user: User
  hub: EventHub
  current: () => boolean
  live: (session: string) => Promise<boolean>
  vaultChanged: (slug: string, key: string) => Promise<unknown>
  sessionHash: string
  providerRequest?: typeof import("./plugin-provider-network").providerRequest
  providerSync?: typeof import("./plugin-providers").syncInference
  desktop?: typeof desktopCheck
  sync?: typeof reapplyPluginConfig
}
export const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } })
export function checkpoint(
  ctx: SetupContext,
  run: Delivery,
  state: Delivery["state"],
  code: string,
  attention?: Delivery["attention"],
) {
  if (!saveDelivery(ctx.db, ctx.user.id, run, state, code, attention)) refuse("stale_run")
  ctx.hub.emit(ctx.user.id, { type: "plugins.changed" })
}
export const observation = (s: Snapshot) => revision([s.plan.revision, s.generation])
// A credential belongs to the installation and current settings. Reloading
// an unchanged page does not change its destination. Outcome approvals also
// attest to the particular running copy the owner saw.
export function requestRevision(s: Snapshot, input: string) {
  return input.startsWith("check/") ? observation(s) : s.plan.revision
}
export function requestCurrent(s: Snapshot, request: NonNullable<Delivery["request"]>) {
  return (
    request.expires > Date.now() &&
    !(request.input.startsWith("check/") && s.restarting) &&
    request.revision === requestRevision(s, request.input)
  )
}

// Keep owner observations tied to the whole configuration. Each paid provider
// test depends on its own grant and the shared setup, not its siblings' grants.
export function proofRevision(s: Snapshot, id: string) {
  return s.providers.has(id)
    ? revision([s.shared, s.generation, id, s.providers.get(id)])
    : observation(s)
}
export function fresh(
  ctx: SetupContext,
  run: Delivery,
  expected?: string,
  allowCorrection = false,
) {
  const { db, user } = ctx
  if (!ctx.current()) refuse("unauthorized", 403)
  const active = deliveries(db, user.id).find((r) => r.id === run.id)
  if (!active || active.step !== run.step || active.until <= Date.now()) refuse("stale_run")
  const s = snapshot(db, user, run.plugin, run.workflows)
  if (installationOf(s.row) !== run.installation || (expected && s.plan.revision !== expected))
    refuse("stale_revision")
  if (s.plan.problems.length && !(allowCorrection && correctable(s))) refuse(s.plan.problems[0]!)
  if (installationState(db, user.id, run.operation) !== "completed")
    refuse("installation_unconfirmed")
  return s
}
