import type { Db, InstalledPlugin } from "@open-bot/db"
import {
  type PluginHook,
  type PluginHookEvent,
  type PluginManifest,
  pluginPathOk,
} from "@open-bot/plugin-kit"
import {
  autoRunDecision,
  createSessionFromBody,
  interpretScriptRun,
  scriptBlocksAgent,
} from "./cron"
import { wakeDesktop } from "./desktop-wake"
import {
  desktopPhase,
  endpoint,
  opencodeScript,
  pluginSetupDone,
} from "./docker"
import { applyThinkingEffort } from "./effort"
import { hookMayWake, reserveHookRun } from "./plugin-hook-policy"
import {
  ensurePluginPageServer,
  pageStateFor,
  strippedHeaders,
  touchPluginPageActivity,
} from "./plugin-pages"
import { pluginPresence } from "./plugin-presence"
import { resolveThreadFolderAndProject } from "./viking-projects"

// Loop guards (a hook that writes messages must not feed itself):
// - sessions the dispatcher spawned (worker: titles) never re-trigger hooks
// - cron-run: sessions are ignored too
// - per-plugin daily cap + per-event concurrency cap

const MAX_PROMPT_CHARS = 8000

const TEARDOWN_WAIT_MS = 2000

type Lifecycle = Exclude<PluginHookEvent, "session.idle" | "thread.created">
const teardown = new Set<PluginHookEvent>([
  "user.logout",
  "user.offline",
  "desktop.stop",
  "plugin.disable",
])

const spawnedSessions = new Set<string>()
export function dispatchPluginHooks(
  db: Db,
  userId: string,
  event: { type?: unknown; properties?: unknown },
) {
  const type = typeof event.type === "string" ? event.type : ""
  if (type !== "session.idle" && type !== "session.created") return
  const props = event.properties as
    | { sessionID?: unknown; info?: { id?: unknown; title?: unknown } }
    | undefined
  const sessionId =
    typeof props?.sessionID === "string" && props.sessionID
      ? props.sessionID
      : typeof props?.info?.id === "string" && props.info.id
        ? props.info.id
        : null
  if (!sessionId || spawnedSessions.has(`${userId}:${sessionId}`)) return
  const title = typeof props?.info?.title === "string" ? props.info.title : ""
  if (title.startsWith("worker:") || title.startsWith("cron-run:")) {
    rememberWorker(userId, sessionId)
    return
  }
  void dispatch(
    db,
    userId,
    type === "session.created" ? "thread.created" : "session.idle",
    undefined,
    sessionId,
  )
}

function rememberWorker(userId: string, sessionId: string) {
  spawnedSessions.add(`${userId}:${sessionId}`)
  if (spawnedSessions.size > 1000)
    spawnedSessions.delete(spawnedSessions.values().next().value ?? "")
}

export async function dispatchPluginLifecycle(
  db: Db,
  userId: string,
  event: Lifecycle,
  pluginId?: string,
) {
  if (event.startsWith("plugin.") !== !!pluginId) return
  if (event !== "desktop.stop" && event !== "plugin.disable")
    return dispatch(db, userId, event, pluginId)
  // Outgoing servers get a short grace period. Do not let an unfinished
  // preparation begin work after teardown resumes.
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      stop.abort()
      resolve()
    }, TEARDOWN_WAIT_MS)
  })
  try {
    await Promise.race([
      dispatch(db, userId, event, pluginId, undefined, stop.signal),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function dispatch(
  db: Db,
  userId: string,
  event: PluginHookEvent,
  target?: string,
  sessionId?: string,
  signal?: AbortSignal,
) {
  const at = Date.now()
  const presence = pluginPresence(userId)
  // Even a synchronous lookup failure must stay off the auth path.
  await Promise.resolve()
  try {
    const rows = db.pluginHookCandidates(userId, event, target)
    if (!rows.length) return
    const desktop = db.desktop(userId)
    if (!desktop) return
    const jobs: Promise<void>[] = []
    const reserved: InstalledPlugin[] = []
    const active = (row: InstalledPlugin) =>
      !signal?.aborted && db.pluginHookActive(row, desktop)
    let ready: Promise<boolean> | undefined
    const prepare = async () => {
      if (event === "desktop.start") return true
      if ((await desktopPhase(userId)) !== "running") {
        if (!hookMayWake(event) || !reserved.some(active)) return false
        if (!(await wakeDesktop(db, userId))) return false
      }
      if (!teardown.has(event)) await pluginSetupDone(userId)
      return true
    }
    for (const row of rows) {
      const hooks = (row.manifest as PluginManifest).hooks
      if (!Array.isArray(hooks) || !active(row)) continue
      const current = () => active(row)
      // Only the event metadata is a snapshot. A folder or Team project
      // can change while the desktop starts, or while a script runs.
      const payload = () => {
        const user = sessionId ? db.userById(userId) : null
        if (sessionId && !user) throw retired
        const context =
          sessionId && user
            ? resolveThreadFolderAndProject(db, user, sessionId)
            : undefined
        return JSON.stringify({
          event,
          at,
          pluginId: row.pluginId,
          presence,
          sessionId,
          ...context,
        })
      }
      for (const hook of hooks) {
        if (hook?.event !== event) continue
        const release = reserveHookRun(userId, row.pluginId, event)
        if (!release) continue
        reserved.push(row)
        ready ??= prepare()
        jobs.push(
          runHook(db, row, hook, {
            release,
            payload,
            ready,
            current,
            password: desktop.opencodePassword,
            signal,
          }),
        )
      }
    }
    await Promise.all(jobs)
  } catch {
    console.warn(`Plugin hook dispatch failed: ${event}`)
  }
}

const retired = new Error("Hook no longer current")

async function runHook(
  db: Db,
  row: InstalledPlugin,
  hook: PluginHook,
  runContext: {
    release: () => void
    payload: () => string
    ready: Promise<boolean>
    current: () => boolean
    password: string
    signal?: AbortSignal
  },
) {
  const { release, payload, ready, current, password, signal } = runContext
  const { userId, pluginId } = row
  const hookEvent = hook.event
  const checkCurrent = () => {
    if (!current()) throw retired
  }
  try {
    if (!(await ready) || !current()) return
    const run = hook.run ?? (hook.endpoint ? "endpoint" : "prompt")
    if (run === "endpoint") {
      if (
        !pluginPathOk(hook.endpoint) ||
        !(row.manifest as PluginManifest).dashboard?.pages?.entry
      )
        return
      if (!teardown.has(hookEvent)) {
        await ensurePluginPageServer(userId, row, undefined, {
          desktopUp: hookEvent === "desktop.start",
        })
      }
      const state = pageStateFor(userId, pluginId)
      if (!state || state.revision !== row.frameRevision || !current()) return
      const base = await endpoint(userId, "opencode", state.port)
      const url = new URL(hook.endpoint, base)
      if (
        url.origin !== new URL(base).origin ||
        !current() ||
        state !== pageStateFor(userId, pluginId)
      )
        return
      touchPluginPageActivity(userId, pluginId)
      const response = await fetch(url, {
        method: "POST",
        redirect: "manual",
        body: payload(),
        headers: strippedHeaders(
          new Headers({ "content-type": "application/json" }),
          state.token,
          undefined,
          state.ownerToken,
        ),
        signal: signal ?? AbortSignal.timeout(5000),
      })
      void response.body?.cancel().catch(() => {})
      if (!response.ok) throw new Error("hook endpoint failed")
      return
    }
    let output = ""
    if (run !== "prompt") {
      if (!hook.script?.trim()) return
      const ran = interpretScriptRun(
        await opencodeScript(
          userId,
          hook.script,
          teardown.has(hookEvent) ? 1800 : 120_000,
          payload(),
        ),
      )
      if (run === "script" || scriptBlocksAgent(ran)) return
      const decision = autoRunDecision(ran.output)
      if (run === "auto" && (ran.code !== 0 || !decision.agent)) return
      output = `\nScript exit ${ran.code}:\n${run === "auto" ? decision.output : ran.output}`
    }
    if (!hook.message?.trim() || !current()) return
    const headers = {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString(
        "base64",
      )}`,
      "content-type": "application/json",
    }
    const base = await endpoint(userId, "opencode", 4096)
    const sessionId = await createSessionFromBody(
      base,
      headers,
      { title: `worker: plugin-${pluginId} ${hookEvent}` },
      checkCurrent,
      signal,
    )
    rememberWorker(userId, sessionId)
    if (!current()) return
    const hookBody: Record<string, unknown> = {}
    await applyThinkingEffort(db, userId, hookBody)
    if (!current()) return
    const prompt =
      `${hook.message}\n\nEvent: ${hookEvent}\nPayload: ${payload()}${output}`.slice(
        0,
        MAX_PROMPT_CHARS,
      )
    hookBody.parts = [{ type: "text", text: prompt }]
    const response = await fetch(`${base}/session/${sessionId}/prompt_async`, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify(hookBody),
      signal: signal ?? AbortSignal.timeout(30_000),
    })
    void response.body?.cancel().catch(() => {})
    if (!response.ok) {
      console.error(
        `plugin ${pluginId} hook prompt failed (${response.status})`,
      )
    }
  } catch (error) {
    if (error !== retired && !signal?.aborted)
      console.error(`plugin ${pluginId} hook failed: ${hookEvent}`)
  } finally {
    release()
  }
}
