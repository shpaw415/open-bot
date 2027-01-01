import type { Db } from "@open-bot/db"
import {
  compareApiVersion,
  type PluginManifest,
  pluginCompatibilityIssue,
} from "@open-bot/plugin-kit"
import { viewerAllowed } from "./chrome-binding"
import { tabStreamFrameCurrent } from "./plugin-pages"
import { type TabScope, tabStreams, unavailable } from "./tab-stream"

function allowed(db: Db, scope: TabScope) {
  const { user, plugin, revision, install, thread } = scope
  const owner = db.userById(user)
  const row = db.installedPlugin(user, plugin)
  if (
    !owner ||
    owner.disabled ||
    owner.mustChangePassword ||
    !row?.enabled ||
    row.frameRevision !== revision ||
    row.id !== install ||
    db.sandboxBySession(thread) ||
    db.placement.active().some((p) => p.owner === user && p.kind === "desktop")
  )
    return false
  const manifest = row.manifest as PluginManifest
  return (
    manifest.permissions?.desktopShare === true &&
    !!manifest.dashboard?.pages?.entry &&
    !!manifest.compatibility &&
    !pluginCompatibilityIssue(manifest.compatibility) &&
    compareApiVersion(manifest.compatibility.minApiVersion, "1.12.0") >= 0
  )
}

function scopeFor(
  db: Db,
  user: string,
  data: Record<string, unknown>,
): TabScope | null {
  const { thread, plugin } = data
  if (
    typeof thread !== "string" ||
    !/^[\w-]{1,128}$/.test(thread) ||
    typeof plugin !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,62}$/.test(plugin)
  )
    return null
  const row = db.installedPlugin(user, plugin)
  if (!row?.frameRevision) return null
  return { user, thread, plugin, revision: row.frameRevision, install: row.id }
}

// Build the predicate separately so a live stream never retains the request,
// its body, bearer token or the dashboard cookie.
function publisherValid(db: Db, scope: TabScope) {
  const { user, thread } = scope
  const epoch = db.chrome.binding(user, thread)?.epoch ?? null
  const display = db.threadScreen(user, thread)?.display
  return () =>
    !!display &&
    db.threadScreen(user, thread)?.display === display &&
    viewerAllowed(db, user, thread, epoch) &&
    allowed(db, scope)
}

export async function publishTab(
  db: Db,
  user: string,
  data: Record<string, unknown>,
  authorize: (thread: string) => Promise<boolean>,
) {
  if (data.op !== "begin") return tabStreams.publish(user, data)
  const scope = scopeFor(db, user, data)
  if (!scope) return unavailable()
  const current = publisherValid(db, scope)
  return tabStreams.admit(scope, data, current, () =>
    authorize(scope.thread).catch(() => false),
  )
}

export function viewTab(
  db: Db,
  user: string,
  session: string,
  data: Record<string, unknown>,
) {
  const scope = scopeFor(db, user, data)
  const { frame, revision, install } = data
  if (
    !scope ||
    typeof frame !== "string" ||
    revision !== scope.revision ||
    install !== scope.install
  )
    return unavailable()
  return tabStreams.view(scope, session, frame, data, () => {
    const login = db.sessionByHash(session)
    return (
      !!login &&
      login.expiresAt > Date.now() &&
      login.userId === user &&
      tabStreamFrameCurrent(frame, user, session, scope.plugin, scope.revision)
    )
  })
}
