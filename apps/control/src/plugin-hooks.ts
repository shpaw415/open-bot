import type { Db, InstalledPlugin } from "@open-bot/db"
import {
  type PluginHook,
  type PluginHookEvent,
  type PluginManifest,
  pluginPathOk,
} from "@open-bot/plugin-kit"
import {
  autoRunDecision,
  createSession,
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

const DAILY_CAP = 20
const MAX_CONCURRENT_PER_EVENT = 2
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_PROMPT_CHARS = 8000

type Lifecycle = Exclude<PluginHookEvent, "session.idle" | "thread.created">
const teardown = new Set<PluginHookEvent>([
  "user.logout",
  "user.offline",
  "desktop.stop",
  "plugin.disable",
])

const runsByPlugin = new Map<string, number[]>()
const spawnedSessions = new Set<string>()
const inFlight = new Map<string, number>()

function dailyAllowed(key: string): boolean {
  const now = Date.now()
  const recent = (runsByPlugin.get(key) ?? []).filter(
    (time) => now - time < DAY_MS,
  )
  runsByPlugin.set(key, recent)
  if (recent.length >= DAILY_CAP) return false
  recent.push(now)
  return true
}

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
  const job = dispatch(db, userId, event, pluginId)
  // Give an outgoing server a short chance to acknowledge before it is stopped.
  if (event === "desktop.stop" || event === "plugin.disable") {
    await Promise.race([job, Bun.sleep(2000)])
  } else await job
}

async function dispatch(
  db: Db,
  userId: string,
  event: PluginHookEvent,
  target?: string,
  sessionId?: string,
) {
  const at = Date.now()
  const presence = pluginPresence(userId)
  // Even a synchronous lookup failure must stay off the auth path.
  await Promise.resolve()
  try {
    const jobs: Promise<void>[] = []
    let ready: Promise<boolean> | undefined
    const prepare = async () => {
      if (event === "desktop.start") return true
      if ((await desktopPhase(userId)) !== "running") {
        if (event !== "user.login" && event !== "user.online") return false
        if (!(await wakeDesktop(db, userId))) return false
      }
      if (!teardown.has(event)) await pluginSetupDone(userId)
      return true
    }
    for (const row of db.installedPlugins(userId)) {
      if (
        row.userId !== userId ||
        !row.enabled ||
        (target && target !== row.pluginId)
      )
        continue
      const manifest = row.manifest as PluginManifest
      if (!Array.isArray(manifest.hooks)) continue
      for (const hook of manifest.hooks) {
        if (hook?.event !== event) continue
        const user = db.userById(userId)
        if (
          !user ||
          user.disabled ||
          user.mustChangePassword ||
          !db.desktop(userId)
        )
          return
        const threadContext = sessionId
          ? resolveThreadFolderAndProject(db, user, sessionId)
          : null
        const payload = JSON.stringify({
          event,
          at,
          pluginId: row.pluginId,
          presence,
          sessionId,
          ...(threadContext
            ? {
                folder: threadContext.folder,
                project: threadContext.project,
              }
            : {}),
        })
        const flightKey = `${userId}:${row.pluginId}:${hook.event}`
        if ((inFlight.get(flightKey) ?? 0) >= MAX_CONCURRENT_PER_EVENT) continue
        if (!dailyAllowed(`${userId}:${row.pluginId}`)) {
          console.error(
            `plugin ${row.pluginId} hook daily cap (${DAILY_CAP}) reached — skipping ${hook.event}`,
          )
          continue
        }
        ready ??= prepare()
        jobs.push(runHook(db, row, hook, flightKey, payload, ready))
      }
    }
    await Promise.all(jobs)
  } catch {
    console.warn(`Plugin hook dispatch failed: ${event}`)
  }
}

async function runHook(
  db: Db,
  row: InstalledPlugin,
  hook: PluginHook,
  flightKey: string,
  payload: string,
  ready: Promise<boolean>,
) {
  const { userId, pluginId } = row
  const hookEvent = hook.event
  const current = () => {
    const user = db.userById(userId)
    const live = db.installedPlugin(userId, pluginId)
    return (
      user &&
      !user.disabled &&
      !user.mustChangePassword &&
      live?.enabled &&
      live.id === row.id &&
      live.version === row.version &&
      JSON.stringify(live.manifest.hooks) === JSON.stringify(row.manifest.hooks)
    )
  }
  inFlight.set(flightKey, (inFlight.get(flightKey) ?? 0) + 1)
  try {
    if (!(await ready) || !current()) return
    const desktop = db.desktop(userId)
    if (!desktop) return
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
      if (!state) return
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
        body: payload,
        headers: strippedHeaders(
          new Headers({ "content-type": "application/json" }),
          state.token,
          undefined,
          state.ownerToken,
        ),
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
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
          payload,
        ),
      )
      if (run === "script" || scriptBlocksAgent(ran)) return
      const decision = autoRunDecision(ran.output)
      if (run === "auto" && (ran.code !== 0 || !decision.agent)) return
      output = `\nScript exit ${ran.code}:\n${run === "auto" ? decision.output : ran.output}`
    }
    if (!hook.message?.trim() || !current()) return
    const prompt =
      `${hook.message}\n\nEvent: ${hookEvent}\nPayload: ${payload}${output}`.slice(
        0,
        MAX_PROMPT_CHARS,
      )
    const headers = {
      authorization: `Basic ${Buffer.from(
        `opencode:${desktop.opencodePassword}`,
      ).toString("base64")}`,
      "content-type": "application/json",
    }
    const base = await endpoint(userId, "opencode", 4096)
    const sessionId = await createSession(
      base,
      headers,
      `worker: plugin-${pluginId} ${hookEvent}`,
    )
    rememberWorker(userId, sessionId)
    const hookBody: Record<string, unknown> = {
      parts: [{ type: "text", text: prompt }],
    }
    await applyThinkingEffort(db, userId, hookBody)
    if (!current()) return
    const response = await fetch(`${base}/session/${sessionId}/prompt_async`, {
      method: "POST",
      headers,
      body: JSON.stringify(hookBody),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      console.error(
        `plugin ${pluginId} hook prompt failed (${response.status})`,
      )
    }
  } catch {
    console.error(`plugin ${pluginId} hook failed: ${hookEvent}`)
  } finally {
    const remaining = (inFlight.get(flightKey) ?? 1) - 1
    if (remaining) inFlight.set(flightKey, remaining)
    else inFlight.delete(flightKey)
  }
}
