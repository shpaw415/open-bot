import type { Db, InstalledPlugin } from "@open-bot/db"
import {
  configIsSecret,
  matchesPluginRange,
  PLUGIN_API_VERSION_PATTERN,
  type PluginManifest,
} from "@open-bot/plugin-kit"
import { HttpError } from "./http-error"
import { managedPlugin } from "./pack-plugin-state"
import { sha256 } from "./passwords"
import { grants as serviceGrants } from "./plugin-services/grants"

export type Node = {
  manifest: PluginManifest
  enabled: boolean
  failed?: boolean
}
export type Graph = Map<string, Node>
export type Edge = {
  consumer: string
  provider: string
  range: string
  version: string | null
  optional: boolean
  status:
    | "ok"
    | "missing"
    | "disabled"
    | "incompatible"
    | "failed"
    | "overridden"
}

// A pilot deployment reserves its ID but cannot satisfy desktop dependencies.
export function isWorkerInstall(row: InstalledPlugin) {
  return !!row.applied?.worker || Object.hasOwn(row.manifest, "worker")
}

export function installedGraph(rows: InstalledPlugin[]): Graph {
  return new Map(
    rows
      .filter((row) => !isWorkerInstall(row))
      .map((row) => [
        row.pluginId,
        {
          manifest: row.manifest as PluginManifest,
          enabled: row.enabled,
          failed: row.applied.init?.ok === false,
        },
      ]),
  )
}

export function edges(graph: Graph) {
  const result: Edge[] = []
  for (const [consumer, node] of graph) {
    for (const optional of [false, true]) {
      const map = optional
        ? node.manifest.optionalDependencies
        : node.manifest.dependencies
      for (const [provider, range] of Object.entries(map ?? {})) {
        const dep = graph.get(provider)
        const version = dep?.manifest.version ?? null
        result.push({
          consumer,
          provider,
          range,
          version,
          optional,
          status: !dep
            ? "missing"
            : !dep.enabled
              ? "disabled"
              : dep.failed
                ? "failed"
                : !matchesPluginRange(dep.manifest.version, range)
                  ? "incompatible"
                  : "ok",
        })
      }
    }
  }
  return result
}

// Also walk disabled installs so enabling one later cannot close a cycle.
export function dependencyOrder(graph: Graph) {
  const done = new Set<string>()
  const path = new Set<string>()
  function visit(id: string) {
    const node = graph.get(id)
    if (done.has(id) || !node) return
    if (path.has(id))
      throw new HttpError(
        409,
        `Plugin dependency cycle: ${[...path, id].join(" → ")}`,
        "dependency_cycle",
      )
    path.add(id)
    for (const child of Object.keys(node.manifest.dependencies ?? {}))
      visit(child)
    path.delete(id)
    done.add(id)
  }
  for (const id of graph.keys()) visit(id)
  return [...done]
}

export function conflicts(graph: Graph, touched: Set<string>) {
  dependencyOrder(graph)
  return edges(graph).filter(
    (e) =>
      !e.optional &&
      e.status !== "ok" &&
      (touched.has(e.consumer) ||
        (touched.has(e.provider) && graph.get(e.consumer)?.enabled)),
  )
}

export function refusal(issues: Edge[]) {
  return new HttpError(
    409,
    issues
      .map(
        (e) =>
          `${e.consumer} needs ${e.provider} ${e.range} (${e.version ?? "missing"}, ${e.status})`,
      )
      .join(", "),
    "dependency_conflict",
  )
}

type Lock = Edge & { identity: string }
export type Checkpoint = {
  id: string
  pluginId: string
  version: string
  at: number
  to: string
  manifestHash: string
  artifact?: string
  settings: Record<string, string>
  locks: Edge[]
  risky: boolean
}
type State = { locks: Lock[]; history: Checkpoint[]; pinned: string[] }
const key = (user: string) => `plugin_dependencies:${user}`
function state(db: Db, user: string): State {
  const raw = db.getSetting(key(user))
  return raw ? JSON.parse(raw) : { locks: [], history: [], pinned: [] }
}

export function manifestHash(manifest: unknown) {
  return sha256(JSON.stringify(manifest))
}
function identity(row: InstalledPlugin) {
  return [
    row.id,
    row.frameRevision,
    row.source,
    row.version,
    row.applied.artifact?.sha256,
    row.applied.review?.revision,
    manifestHash(row.manifest),
  ]
}

export function graphRevision(db: Db, user: string, rows: InstalledPlugin[]) {
  return manifestHash(
    rows.map((row) => [
      identity(row),
      row.enabled,
      row.applied.init?.ok,
      managedPlugin(db, user, row.pluginId),
    ]),
  )
}

function lockGraph(
  rows: InstalledPlugin[],
  previous: Lock[],
  approved: Edge[] = [],
) {
  const ids = new Map(rows.map((r) => [r.pluginId, identity(r)]))
  const allowed = new Set(
    previous.filter((e) => e.status === "overridden").map((e) => e.identity),
  )
  return edges(installedGraph(rows)).map((e) => {
    const identity = manifestHash([
      e.consumer,
      e.provider,
      e.range,
      ids.get(e.consumer),
      ids.get(e.provider),
    ])
    if (
      e.status === "incompatible" &&
      (allowed.has(identity) ||
        approved.some(
          (a) =>
            a.consumer === e.consumer &&
            a.provider === e.provider &&
            a.range === e.range &&
            a.version === e.version,
        ))
    )
      e.status = "overridden"
    return { ...e, identity }
  })
}

export function dependencyReport(db: Db, user: string) {
  const current = state(db, user)
  return {
    locks: lockGraph(db.installedPlugins(user), current.locks).map(
      ({ identity: _, ...e }) => e,
    ),
    history: current.history
      .filter((h) => !managedPlugin(db, user, h.pluginId))
      .map(({ id, pluginId, version, to, at, risky, locks }) => ({
        id,
        pluginId,
        version,
        to,
        at,
        risky,
        locks,
      })),
    pinned: current.pinned,
  }
}

export function recoveryPoint(
  db: Db,
  user: string,
  id: string,
  pluginId: string,
) {
  const point = state(db, user).history.find(
    (h) => h.id === id && h.pluginId === pluginId,
  )
  if (
    !point ||
    managedPlugin(db, user, pluginId) ||
    db.installedPlugin(user, pluginId)?.source !== "marketplace"
  )
    throw new HttpError(
      409,
      "Recovery point unavailable",
      "rollback_unavailable",
    )
  return point
}

export function automaticUpdateAllowed(db: Db, user: string, id: string) {
  const current = state(db, user)
  return (
    !current.pinned.includes(id) &&
    !serviceGrants(db, user).some(
      (g) => g.consumer === id || g.provider === id,
    ) &&
    !current.locks.some(
      (e) => !e.optional && (e.provider === id || e.consumer === id),
    )
  )
}

// Only declarations without setup, persistent data or independent background
// work are eligible for unattended recovery. Never replay an old vault grant.
export function risky(manifest: PluginManifest) {
  return Boolean(
    manifest.setup ||
      manifest.dashboard?.database ||
      manifest.dashboard?.pages ||
      manifest.cron?.length ||
      manifest.hooks?.length ||
      manifest.opencode ||
      manifest.permissions?.vaultCreate?.length ||
      manifest.personas?.length ||
      manifest.skills?.length ||
      manifest.providers,
  )
}

export function checkpoint(
  db: Db,
  user: string,
  next: PluginManifest,
): Checkpoint | undefined {
  const row = db.installedPlugin(user, next.id)
  if (
    !row ||
    row.source !== "marketplace" ||
    managedPlugin(db, user, next.id) ||
    !PLUGIN_API_VERSION_PATTERN.test(row.version) ||
    row.version === next.version
  )
    return
  const manifest = row.manifest as PluginManifest
  const keys = new Set(
    manifest.configs?.filter((c) => !configIsSecret(c)).map((c) => c.key),
  )
  const settings = Object.fromEntries(
    db
      .pluginSettings(user, next.id)
      .filter((s) => keys.has(s.key))
      .map((s) => [s.key, s.value]),
  )
  return {
    id: crypto.randomUUID(),
    pluginId: next.id,
    at: Date.now(),
    version: row.version,
    to: next.version,
    artifact: row.applied.artifact?.sha256,
    manifestHash: manifestHash(manifest),
    settings,
    locks: dependencyReport(db, user).locks.filter(
      (e) => e.consumer === next.id || e.provider === next.id,
    ),
    risky: risky(manifest) || risky(next),
  }
}

export function saveDependencies(
  db: Db,
  user: string,
  options: {
    point?: Checkpoint
    approved?: Edge[]
    removed?: string
    pin?: string
    unpin?: string
  } = {},
) {
  const current = state(db, user)
  const locks = lockGraph(
    db.installedPlugins(user),
    current.locks,
    options.approved,
  )
  let history = current.history.filter((h) => h.pluginId !== options.removed)
  if (options.point) history = [options.point, ...history].slice(0, 64)
  const pins = new Set(current.pinned)
  if (options.pin) pins.add(options.pin)
  if (options.removed) pins.delete(options.removed)
  if (options.unpin) pins.delete(options.unpin)
  db.setSetting(
    key(user),
    JSON.stringify({ locks, history, pinned: [...pins] }),
  )
}

export function assertChange(
  db: Db,
  user: string,
  id: string,
  replacement?: Node,
) {
  const graph = installedGraph(db.installedPlugins(user))
  if (replacement) graph.set(id, replacement)
  else graph.delete(id)
  const issues = conflicts(graph, new Set([id])).filter(
    (e) => replacement?.enabled || e.provider === id,
  )
  if (issues.length) throw refusal(issues)
}
