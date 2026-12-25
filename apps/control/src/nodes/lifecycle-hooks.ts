import type { Db } from "@open-bot/db"
import type { PluginHookEvent, PluginManifest } from "@open-bot/plugin-kit"
import { hookMayWake, reserveHookRun } from "../plugin-hook-policy"
import { pluginPresence } from "../plugin-presence"
import { teamMode } from "../team"
import type { desktopFleet } from "./fleet"
import { hookCredentials, hookPath, type PageServer } from "./service-http"

type Fleet = ReturnType<typeof desktopFleet>
type Routes = Pick<Fleet, "generationFor" | "hasService"> & {
  coordinator: Pick<Fleet["coordinator"], "start" | "ensure" | "pageHook">
}

const lifecycle = new Set<PluginHookEvent>([
  "user.login",
  "user.logout",
  "user.online",
  "user.offline",
  "desktop.start",
  "desktop.stop",
  "plugin.enable",
  "plugin.disable",
  "plugin.configChanged",
])

export type HookApproval = {
  owner: string
  generation: string
  revision: number
  pluginId: string
  installId: string
  frameRevision: string
  event: Exclude<PluginHookEvent, "session.idle" | "thread.created">
  endpoint: string
  wake: boolean
  expiresAt: number
  current: () => boolean
  // Trusted process registry. Return null until setup and the exact reviewed
  // private page process on 4740 have been verified for this revision.
  // Keep a stable record per process, even when tokens survive a restart.
  server: (revision: number) => PageServer | null
}

function installed(db: Db, grant: HookApproval) {
  const { owner, pluginId, installId, frameRevision, event, endpoint } = grant
  const row = db.installedPlugin(owner, pluginId)
  if (
    !row?.enabled ||
    row.id !== installId ||
    row.frameRevision !== frameRevision ||
    row.applied?.worker !== undefined
  )
    return false
  const manifest = row.manifest as PluginManifest
  const pages = manifest.dashboard?.pages
  if (
    manifest.id !== pluginId ||
    manifest.version !== row.version ||
    manifest.worker !== undefined ||
    typeof pages?.entry !== "string" ||
    !pages.entry.trim() ||
    (pages.public !== undefined && pages.public !== false) ||
    pages.publicRoutes !== undefined ||
    !Array.isArray(manifest.hooks)
  )
    return false
  const matches = manifest.hooks.filter((hook) => hook?.event === event)
  const hook = matches[0]
  return (
    matches.length === 1 &&
    hook.endpoint === endpoint &&
    (hook.run === undefined || hook.run === "endpoint") &&
    hook.message === undefined &&
    hook.script === undefined
  )
}

type Outcome = "skipped" | "limited" | "uncertain" | "acknowledged"

// One trusted event, one reviewed installation. Never mount on an HTTP
// handler or forward a session event, arbitrary payload or destination.
export function assignedLifecycleHook(
  db: Db,
  fleet: Routes,
  approval: HookApproval,
) {
  const grant = { ...approval }
  const { owner, generation, pluginId, event, endpoint, expiresAt } = grant
  const target = { owner, generation }
  const at = Date.now()
  const body = JSON.stringify({
    event,
    at,
    pluginId,
    presence: pluginPresence(owner),
  })
  let used = false
  let revision = grant.revision

  function current(signal: AbortSignal) {
    if (
      signal.aborted ||
      Date.now() >= expiresAt ||
      grant.current() !== true ||
      !fleet.hasService(owner, "page") ||
      fleet.generationFor(owner) !== generation ||
      teamMode(db) !== "personal"
    )
      return false
    const user = db.userById(owner)
    const row = db.placement.activeByGeneration(generation)
    return (
      !!user &&
      !user.disabled &&
      !user.mustChangePassword &&
      !!db.desktop(owner) &&
      row?.owner === owner &&
      row.kind === "desktop" &&
      row.teamStorage === null &&
      row.revision === revision &&
      installed(db, grant)
    )
  }

  return async (signal: AbortSignal): Promise<Outcome> => {
    if (used) return "skipped"
    used = true
    let attempted = false
    let release: (() => void) | null = null
    try {
      if (
        !lifecycle.has(event) ||
        !hookPath(endpoint) ||
        !/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId) ||
        !grant.installId ||
        !/^[a-f0-9]{32}$/.test(grant.frameRevision) ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= at ||
        expiresAt > at + 300000 ||
        !current(signal)
      )
        return "skipped"
      const row = db.placement.activeByGeneration(generation)
      if (!row) return "skipped"
      const sleeping = row.desired === "sleeping" && row.observed === "sleeping"
      const running = row.desired === "running" && row.observed === "running"
      const reconcile = grant.wake === true && hookMayWake(event)
      if (!running && !(reconcile && (sleeping || row.desired === "running")))
        return "skipped"
      release = reserveHookRun(owner, pluginId, event)
      if (!release) return "limited"
      if (reconcile) {
        if (sleeping) {
          fleet.coordinator.start(target, revision)
          revision++
        }
        await fleet.coordinator.ensure(target)
      }
      const timeout = AbortSignal.any([
        signal,
        AbortSignal.timeout(
          event === "desktop.stop" || event === "plugin.disable" ? 2000 : 5000,
        ),
      ])
      const ready = () => {
        if (!current(timeout)) return null
        const live = db.placement.activeByGeneration(generation)
        return live?.desired === "running" && live.observed === "running"
          ? grant.server(revision)
          : null
      }
      const server = ready()
      if (!server || !hookCredentials(server)) return "skipped"
      const { token, ownerToken } = server
      const authorized = () => {
        const latest = ready()
        return (
          latest === server &&
          latest.token === token &&
          latest.ownerToken === ownerToken
        )
      }
      if (!authorized()) return "skipped"
      attempted = true
      await fleet.coordinator.pageHook(target, authorized, timeout, {
        token,
        ownerToken,
        path: endpoint,
        body,
      })
      return authorized() ? "acknowledged" : "uncertain"
    } catch {
      return attempted ? "uncertain" : "skipped"
    } finally {
      release?.()
    }
  }
}
