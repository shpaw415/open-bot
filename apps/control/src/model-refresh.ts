import type { Db, Desktop } from "@open-bot/db"
import {
  endpoint,
  isRunning,
  opencodeExec,
  pendingRestart,
  restartOpencode,
} from "./docker"
import { basicOpencodeAuth, clearModelVariants } from "./effort"
import { names } from "./env"
import type { EventHub } from "./events"
import { backgroundInventory, singleFlight } from "./maintenance"
import {
  catalogCommands,
  modelFields,
  type Metadata,
  type Probe,
} from "./model-refresh-probe"

// The opencode daemon loads its provider/model catalog (models.dev, cached
// in ~/.cache/opencode/models.json) into memory at startup and never
// reloads it, so a desktop that stays awake for days keeps offering the
// model list from its last boot — new releases never reach the picker
// (field 2026-11-20: GPT-6.2 released 2026-11-17 was invisible because
// the daemon had started 2026-11-16). This sweeper closes the gap: a
// fresh `opencode models <provider>` process reads the same cache and
// config a restarted daemon would, so its output is exactly what the
// picker would show after a restart. When that differs from what the
// daemon serves for a connected provider, the daemon restarts through
// the usual drain-aware path and the dashboard refetches on
// `models.changed`.

export const MODEL_REFRESH_SWEEP_MS = 15 * 60_000
const FIRST_SWEEP_MS = 30_000
const CONFIRM_POLL_MS = 2_000
const CONFIRM_TIMEOUT_MS = 120_000

export type ServedCatalog = {
  connected: string[]
  /** "providerID/modelID" refs the daemon serves for connected providers. */
  models: Set<string>
  metadata?: Metadata
}

/** The live daemon's `/provider` body as a comparable catalog. */
export function parseServedCatalog(body: unknown): ServedCatalog | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const record = body as { all?: unknown; connected?: unknown }
  const connected = Array.isArray(record.connected)
    ? record.connected.filter(
        (id): id is string => typeof id === "string" && id !== "",
      )
    : []
  if (connected.length === 0 || !Array.isArray(record.all)) return null
  const connectedSet = new Set(connected)
  const models = new Set<string>()
  const metadata: Metadata = new Map()
  const available = new Set<string>()
  for (const entry of record.all) {
    if (!entry || typeof entry !== "object") continue
    const provider = entry as { id?: unknown; models?: unknown }
    if (typeof provider.id !== "string" || !connectedSet.has(provider.id))
      continue
    if (
      !provider.models ||
      typeof provider.models !== "object" ||
      Array.isArray(provider.models)
    )
      continue
    for (const [modelID, row] of Object.entries(provider.models)) {
      if (!modelID || /\s/.test(modelID)) return null
      available.add(provider.id)
      const ref = `${provider.id}/${modelID}`
      models.add(ref)
      metadata.set(ref, modelFields(row))
    }
  }
  return available.size ? { connected: [...available], models, metadata } : null
}

function sortedRefs(models: Iterable<string>): string[] {
  return [...new Set(models)].sort()
}

/** Stable fingerprint of a model-ref set, for restart-loop suppression. */
export function catalogSignature(models: Iterable<string>): string {
  return sortedRefs(models).join("\n")
}

function providerOf(ref: string): string {
  const slash = ref.indexOf("/")
  return slash > 0 ? ref.slice(0, slash) : ""
}

/** Refs limited to the given providers (both sides compare the same scope). */
function comparableCatalog(
  models: Iterable<string>,
  providers: Iterable<string>,
): Set<string> {
  const keep = new Set(providers)
  const out = new Set<string>()
  for (const ref of models) if (keep.has(providerOf(ref))) out.add(ref)
  return out
}

function catalogsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const ref of a) if (!b.has(ref)) return false
  return true
}

export function catalogDiff(
  served: Set<string>,
  probed: Set<string>,
): { added: string[]; removed: string[] } {
  return {
    added: sortedRefs([...probed].filter((ref) => !served.has(ref))),
    removed: sortedRefs([...served].filter((ref) => !probed.has(ref))),
  }
}

async function servedCatalog(
  userId: string,
  desktop: Desktop,
): Promise<ServedCatalog | null> {
  try {
    const base = await endpoint(userId, "opencode", 4096)
    const response = await fetch(`${base}/provider`, {
      headers: basicOpencodeAuth(desktop.opencodePassword),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return null
    }
    return parseServedCatalog(await response.json())
  } catch {
    return null
  }
}

export type ModelRefreshDeps = {
  inventory?: typeof backgroundInventory
  running: (userId: string) => Promise<boolean>
  served: (userId: string, desktop: Desktop) => Promise<ServedCatalog | null>
  prepare?: (
    userId: string,
    providers: string[],
    current: () => boolean,
  ) => Promise<Set<string>>
  probe: (
    userId: string,
    providerId: string,
    current: () => boolean,
  ) => Promise<string[] | Probe | null>
  restart: (
    userId: string,
    desktop: Desktop,
    db: Db,
    hub: EventHub | undefined,
    current: () => boolean,
  ) => Promise<void>
  pending: (userId: string) => Promise<unknown> | undefined
  sleep: (ms: number) => Promise<void>
  now: () => number
}

const realDeps: ModelRefreshDeps = {
  inventory: backgroundInventory,
  running: (userId) => isRunning(names(userId).opencode),
  served: servedCatalog,
  ...catalogCommands(opencodeExec),
  restart: (userId, desktop, db, hub, current) =>
    restartOpencode(userId, { db, desktop, hub, current }),
  pending: (userId) => pendingRestart(userId),
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
}

// Scope the budget to a provider: an unrelated failed probe must neither
// re-arm nor erase a persistent mismatch. Cap retries at one per six hours.
const MAX_DELAY = 6 * 60 * 60_000
function backoff(count: number) {
  return Math.min(MAX_DELAY, MODEL_REFRESH_SWEEP_MS * 2 ** Math.min(count, 5))
}
type Attempt = {
  signature: string
  count: number
  failures: number
  retryAt: number
  fields: Metadata
}
const restartedFor = new Map<string, Map<string, Attempt>>()
function matches(metadata: Metadata | undefined, expected: Metadata) {
  for (const [ref, fields] of expected)
    for (const [key, value] of Object.entries(fields))
      if (metadata?.get(ref)?.[key] !== value) return false
  return true
}
// A status change alone does not justify interrupting a live daemon. Keep
// only differences for models it actually serves. New IDs still require the
// regular post-restart /provider confirmation.
const workerProvider = "cloudflare-workers-ai"
const badgeOverrides = new Map<string, Map<string, boolean>>()

export function chatModelDeprecated(
  userId: string,
  provider: string,
  model: string,
  status?: string,
) {
  if (provider === workerProvider) {
    const override = badgeOverrides.get(userId)?.get(`${provider}/${model}`)
    if (override !== undefined) return override
  }
  return status === "deprecated"
}

function updateBadges(userId: string, served: ServedCatalog, probe: Probe) {
  const next = new Map<string, boolean>()
  for (const [ref, row] of probe.metadata) {
    if (!served.models.has(ref) || (row.status !== "deprecated" && row.status !== "active"))
      continue
    const warning = row.status === "deprecated"
    if ((served.metadata?.get(ref)?.status === "deprecated") !== warning)
      next.set(ref, warning)
  }
  const previous = badgeOverrides.get(userId)
  if (
    next.size === (previous?.size ?? 0) &&
    [...next].every(([ref, flag]) => previous?.get(ref) === flag)
  )
    return false
  if (next.size) badgeOverrides.set(userId, next)
  else badgeOverrides.delete(userId)
  return true
}

const checking = new Set<string>()
const confirming = new Set<string>()

// A late boot can land after polling ends, even when the next CLI probe
// fails. Confirm providers independently against the last attempted target.
function reconcile(userId: string, served: ServedCatalog, hub?: EventHub) {
  const guards = restartedFor.get(userId)
  if (!guards) return
  const landed = [...guards].filter(([id, attempt]) =>
    catalogSignature(comparableCatalog(served.models, [id])) === attempt.signature &&
    matches(served.metadata, attempt.fields),
  )
  if (!landed.length) return
  clearModelVariants(userId)
  hub?.emit(userId, { type: "models.changed" })
  for (const [id] of landed) guards.delete(id)
  if (!guards.size) restartedFor.delete(userId)
}

export type ModelRefreshStatus =
  "current" | "restarted" | "suppressed" | "skipped" | "unavailable"

export type ModelRefreshResult = {
  status: ModelRefreshStatus
  added: string[]
  removed: string[]
  /** Resolves true once the daemon serves the probed catalog. */
  confirmed?: Promise<boolean>
}

async function confirmModelRefresh(
  hub: EventHub | undefined,
  userId: string,
  desktop: Desktop,
  attempts: Map<string, Attempt>,
  deps: ModelRefreshDeps,
  current: () => boolean,
): Promise<boolean> {
  if (confirming.has(userId)) return false
  confirming.add(userId)
  try {
    // A deferred restart first waits out running threads (up to the
    // drain cap); the poll budget below covers the boot after it.
    const pending = deps.pending(userId)
    if (pending) await pending.catch(() => {})
    const deadline = deps.now() + CONFIRM_TIMEOUT_MS
    for (;;) {
      if (!current()) return false
      const served = await deps.served(userId, desktop).catch(() => null)
      if (!current()) return false
      if (served) reconcile(userId, served, hub)
      if ([...attempts.keys()].every((id) => !restartedFor.get(userId)?.has(id)))
        return true
      if (deps.now() >= deadline) return false
      await deps.sleep(CONFIRM_POLL_MS)
    }
  } finally {
    confirming.delete(userId)
  }
}

/**
 * One user's catalog check. Running desktops only — a sleeping desktop
 * loads the current catalog on its next wake, so it is never woken for
 * this. On drift the daemon restarts through `restartOpencode` (busy
 * threads drain first) and the confirmation watcher emits
 * `models.changed` once the new daemon serves the probed catalog.
 */
export async function refreshUserModelCatalog(
  db: Db,
  hub: EventHub | undefined,
  userId: string,
  deps: ModelRefreshDeps = realDeps,
): Promise<ModelRefreshResult> {
  const empty = { added: [] as string[], removed: [] as string[] }
  const skipped = { status: "skipped" as const, ...empty }
  const desktop = db.desktop(userId)
  if (
    !desktop ||
    checking.has(userId) ||
    confirming.has(userId) ||
    deps.pending(userId)
  )
    return skipped
  // Discovery and the subsequent drain can outlive an account disable or
  // desktop token rotation. Discard this desktop's results in either case.
  let superseded = false
  const current = () => {
    if (superseded) return false
    if (
      db.userById(userId)?.disabled === false &&
      db.desktop(userId)?.opencodePassword === desktop.opencodePassword
    )
      return true
    superseded = true
    restartedFor.delete(userId)
    badgeOverrides.delete(userId)
    return false
  }
  checking.add(userId)
  try {
    if (!(await deps.running(userId)) || !current()) return skipped
    const served = await deps.served(userId, desktop)
    if (!current()) return skipped
    if (!served) return { status: "unavailable", ...empty }

    reconcile(userId, served, hub)
    const unavailable = await deps
      .prepare?.(userId, served.connected, current)
      .catch(() => new Set(served.connected))
    if (!current()) return skipped
    const guards = restartedFor.get(userId) ?? new Map<string, Attempt>()
    const attempts = new Map<string, Attempt>()
    const fields: Metadata = new Map()
    const probed = new Set<string>()
    const probedProviders: string[] = []
    const connected = new Set(served.connected)
    if (!connected.has(workerProvider)) badgeOverrides.delete(userId)
    for (const providerId of connected) {
      if (unavailable?.has(providerId)) continue
      const result = await deps
        .probe(userId, providerId, current)
        .catch(() => null)
      if (!current()) return skipped
      if (!result) continue
      const models = Array.isArray(result) ? result : result.refs
      if (
        !models.length ||
        models.some(
          (ref) => providerOf(ref) !== providerId || ref === `${providerId}/`,
        )
      )
        continue
      probedProviders.push(providerId)
      for (const ref of models) probed.add(ref)
      const target: Metadata = new Map()
      if (!Array.isArray(result)) {
        if (providerId === workerProvider && updateBadges(userId, served, result))
          hub?.emit(userId, { type: "models.changed" })
        for (const ref of sortedRefs(models)) {
          const live = served.metadata?.get(ref)
          const common = Object.fromEntries(
            Object.entries(result.metadata.get(ref) ?? {}).filter(
              ([key]) =>
                live?.[key] !== undefined &&
                !(providerId === workerProvider && key === "status"),
            ),
          )
          if (Object.keys(common).length) {
            target.set(ref, common)
            fields.set(ref, common)
          }
        }
      }
      const previous = guards.get(providerId)
      if (
        catalogsEqual(
          comparableCatalog(served.models, [providerId]),
          new Set(models),
        ) &&
        matches(served.metadata, target)
      ) {
        if (previous && (previous.signature !== catalogSignature(models) || matches(served.metadata, previous.fields)))
          guards.delete(providerId)
        continue
      }
      const signature = catalogSignature(models)
      // A fallback to plain refs isn't a new upstream revision. Retain
      // previously verified expectations across missing metadata.
      // Changing labels or limits must not mint a fresh restart budget.
      const same = previous?.signature === signature
      if (same) {
        for (const [ref, row] of previous.fields) {
          const merged = { ...row, ...target.get(ref) }
          target.set(ref, merged)
          fields.set(ref, merged)
        }
      }
      if (same && previous.retryAt > deps.now())
        continue
      attempts.set(providerId, {
        signature,
        count: same ? previous.count : 0,
        failures: same ? previous.failures : 0,
        retryAt: 0,
        fields: target,
      })
    }
    if (probedProviders.length === 0) return { status: "unavailable", ...empty }

    const servedComparable = comparableCatalog(served.models, probedProviders)
    if (!guards.size) restartedFor.delete(userId)
    if (
      catalogsEqual(servedComparable, probed) &&
      matches(served.metadata, fields)
    ) {
      // A matching subset cannot establish freshness for the whole desktop.
      const complete = probedProviders.length === connected.size
      return { status: complete ? "current" : "unavailable", ...empty }
    }

    const diff = catalogDiff(servedComparable, probed)
    if (!attempts.size) return { status: "suppressed", ...diff }
    if (!(await deps.running(userId)) || !current() || deps.pending(userId))
      return skipped
    for (const [id, attempt] of attempts) guards.set(id, attempt)
    restartedFor.set(userId, guards)

    clearModelVariants(userId)
    console.log(
      `model catalog changed (+${diff.added.length}/-${diff.removed.length}), restarting OpenCode`,
    )
    try {
      await deps.restart(userId, desktop, db, hub, current)
      if (!current()) return skipped
    } catch (error) {
      // Back off from the failure without spending a convergence attempt.
      for (const attempt of attempts.values())
        attempt.retryAt = deps.now() + backoff(attempt.failures++)
      throw error
    }
    for (const attempt of attempts.values()) {
      attempt.retryAt = deps.now() + backoff(attempt.count++)
      attempt.failures = 0
    }
    const confirmed = confirmModelRefresh(
      hub,
      userId,
      desktop,
      attempts,
      deps,
      current,
    ).catch(() => false)
    // The sweeper never awaits confirmation (a deferred restart can wait
    // out a long turn); a later sweep reconciles missed confirmations.
    return { status: "restarted", ...diff, confirmed }
  } finally {
    checking.delete(userId)
  }
}

export function createModelCatalogSweep(
  db: Db,
  hub?: EventHub,
  deps: ModelRefreshDeps = realDeps,
) {
  // The first sweep and the interval must share the whole pass. Per-user
  // guards alone let a slow pass duplicate all the other desktops' probes.
  return singleFlight(async () => {
    const enabled = new Set(
      db
        .listUsers()
        .filter((user) => !user.disabled)
        .map((user) => user.id),
    )
    // Keep retry budgets for sleeping desktops, drop departed owners.
    for (const cache of [restartedFor, badgeOverrides])
      for (const id of cache.keys()) if (!enabled.has(id)) cache.delete(id)
    if (!enabled.size) return
    const state = await deps.inventory?.().catch(() => null)
    for (const id of enabled) {
      if (state && state(id) !== "running") continue
      try {
        await refreshUserModelCatalog(db, hub, id, deps)
      } catch {
        // desktop may be restarting
      }
    }
  })
}

export function startModelCatalogRefresh(db: Db, hub?: EventHub) {
  // A first pass shortly after boot heals desktops that were already
  // stale when the control plane (re)started, instead of waiting out
  // the first interval.
  const sweep = createModelCatalogSweep(db, hub)
  const run = () =>
    void sweep().catch(() => {
      console.warn("[model-refresh] background refresh interrupted")
    })
  const first = setTimeout(run, FIRST_SWEEP_MS)
  first.unref?.()
  const timer = setInterval(run, MODEL_REFRESH_SWEEP_MS)
  timer.unref?.()
  return timer
}
