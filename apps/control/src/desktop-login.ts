import type { AgentQuestion, Db } from "@open-bot/db"
import { DesktopSteps, startDesktopGuide } from "./desktop-guide"
import { opencodeExec } from "./docker"
import type { EventHub } from "./events"
import { desktopSite } from "./nav/desktop-login-sites"
import { drainScreenWaiters, ensureThreadScreen, vncViewPath } from "./screens"

type Claim = Pick<AgentQuestion, "id" | "threadId" | "userId" | "expiresAt"> & {
  spec: Pick<AgentQuestion["spec"], "signIn">
}
type Flow = {
  db: Db
  hub: EventHub
  q: Claim
  browser?: string
  state:
    | "ready"
    | "opening"
    | "guiding"
    | "desktop"
    | "finishing"
    | "completed"
    | "closing"
  steps?: DesktopSteps
  guiding?: Promise<unknown>
  dispatched?: boolean
  running?: Promise<string>
  cleanup?: Promise<boolean>
  retry?: ReturnType<typeof setTimeout>
  watch?: ReturnType<typeof setInterval>
  expires?: ReturnType<typeof setTimeout>
}
const flows = new Map<string, Flow>()
const screens = new Map<string, Flow>()
const key = (owner: string, thread: string) => owner + "\0" + thread
const reply = (state: string, aiLogin?: { origins: string[] }) =>
  Response.json(
    { state, aiLogin },
    { headers: { "cache-control": "no-store" } },
  )

function current(flow: Flow, answered = false) {
  const { q, browser, db } = flow
  const user = db.userById(q.userId)
  const row = db.userQuestion(q.id, q.userId)
  const session = browser && db.sessionByHash(browser)
  return (
    flows.get(q.id) === flow &&
    !!user &&
    !user.disabled &&
    !user.mustChangePassword &&
    (!browser ||
      (!!session &&
        session.userId === q.userId &&
        session.expiresAt > Date.now())) &&
    q.expiresAt > Date.now() &&
    row?.threadId === q.threadId &&
    row.spec.signIn?.desktop === q.spec.signIn?.desktop &&
    row.spec.signIn?.origin === q.spec.signIn?.origin &&
    (answered
      ? ["answered", "sending"].includes(row.state)
      : row.state === "pending")
  )
}
function changed(flow: Flow) {
  flow.hub.emit(flow.q.userId, { type: "questions.changed" })
}
// Persist just enough to close a held tab after a control restart, even
// if its pending question expired or the conversation was deleted.
const recoveryKey = "desktop-login-holds-v1"
function persist(db: Db) {
  db.setSetting(
    recoveryKey,
    JSON.stringify(
      [...screens.values()]
        .filter((flow) => flow.db === db && flow.dispatched)
        .map(({ q }) => [q.id, q.userId, q.threadId, q.spec.signIn?.origin]),
    ),
  )
}
export function recoverDesktopLogins(db: Db, hub: EventHub) {
  const saved = db.getSetting(recoveryKey)
  if (!saved) return
  for (const [id, userId, threadId, origin] of JSON.parse(saved)) {
    const site = desktopSite(origin)
    if (
      !site ||
      !/^[a-f0-9-]{36}$/.test(id) ||
      !/^[\w-]{1,128}$/.test(threadId)
    )
      continue
    const q: Claim = {
      id,
      userId,
      threadId,
      expiresAt: 0,
      spec: {
        signIn: { chrome: true, origin, desktop: site.name, report: "" },
      },
    }
    const flow: Flow = { db, hub, q, state: "closing", dispatched: true }
    flows.set(id, flow)
    screens.set(key(userId, threadId), flow)
    void stop(flow)
  }
}
function unlock(flow: Flow) {
  const { q, db, hub } = flow
  const screen = key(q.userId, q.threadId)
  if (screens.get(screen) === flow) {
    screens.delete(screen)
    persist(db)
    void drainScreenWaiters(db, q.userId, undefined, hub).catch(() => {})
  }
}
function forget(flow: Flow) {
  unlock(flow)
  clearTimeout(flow.retry)
  clearTimeout(flow.expires)
  clearInterval(flow.watch)
  flows.delete(flow.q.id)
}

export function registerDesktopLogin(db: Db, hub: EventHub, q: AgentQuestion) {
  const flow: Flow = { db, hub, q, state: "ready" }
  flows.set(q.id, flow)
  flow.expires = setTimeout(
    () => {
      void stop(flow)
    },
    Math.max(0, q.expiresAt - Date.now()),
  ).unref()
}
export function hasDesktopLogin(id: string) {
  return flows.has(id)
}
export function canResumeDesktop(db: Db, q: AgentQuestion) {
  const flow = flows.get(q.id)
  return (
    flow?.db === db &&
    flow.state === "completed" &&
    !!flow.browser &&
    flow.q.userId === q.userId &&
    flow.q.threadId === q.threadId &&
    current(flow, true)
  )
}
export function logoutDesktopLogins(browser: string) {
  for (const flow of flows.values())
    if (flow.browser === browser) void stop(flow)
}
export function desktopLoginHeld(owner: string, thread: string) {
  return screens.has(key(owner, thread))
}

// Rechecked on both directions of every proxy connection. A pre-existing
// screen viewer cannot follow the owner into sign-in, or vice versa.
export function desktopViewerAllowed(
  owner: string,
  thread: string,
  login: string | null,
  browser: string,
) {
  const flow = screens.get(key(owner, thread))
  if (!flow) return login === null
  return (
    login === flow.q.id &&
    flow.browser === browser &&
    flow.state === "desktop" &&
    !!flow.steps?.fallback &&
    current(flow)
  )
}

export function desktopEditorPending(db: Db, owner: string, session: string) {
  for (const flow of flows.values()) {
    if (
      flow.db === db &&
      flow.q.userId === owner &&
      flow.browser === session &&
      flow.state === "guiding" &&
      flow.steps?.waitingForViewer &&
      current(flow)
    )
      return true
  }
  return false
}

async function command(
  q: Claim,
  action: "open" | "finish" | "cancel",
  reviewed?: string,
) {
  const origin = q.spec.signIn?.origin
  const site = origin && desktopSite(origin)
  if (!origin || !site || site.name !== q.spec.signIn?.desktop)
    return "interrupted"
  // Older desktops understand the original four destinations only. Stop
  // before they can claim a tab or leave cleanup waiting on an unknown site.
  const catalogCheck =
    action === "open" && site.fields
      ? "if [ ! -r /opt/open-bot/nav/login-elements.ts ]; then echo updateRequired; exit 0; fi; " +
        (site.fields.steam
          ? "if [ ! -r /opt/open-bot/nav/login-steam.ts ]; then echo updateRequired; exit 0; fi; "
          : "") +
        (site.fields.ai
          ? "if [ ! -r /opt/open-bot/nav/login-ai.ts ]; then echo updateRequired; exit 0; fi; "
          : "")
      : ""
  try {
    const result = await opencodeExec(
      q.userId,
      [
        "sh",
        "-c",
        catalogCheck +
          (action === "open"
            ? "if [ ! -r /opt/open-bot/nav/desktop-guided.ts ]; then echo updateRequired; exit 0; fi; "
            : "") +
          'if [ ! -r /opt/open-bot/nav/desktop-login.ts ]; then echo updateRequired; exit 0; fi; exec "$@"',
        "sh",
        "flock",
        "-w",
        "16",
        "/home/agent/.open-bot/vnc/" + q.threadId + ".control-lock",
        ...(reviewed ? ["env", "OPEN_BOT_LOGIN_REVIEW=" + reviewed] : []),
        "bun",
        "/opt/open-bot/nav/desktop-login.ts",
        action,
        q.threadId,
        q.id,
        origin,
      ],
      22000,
    )
    return result.code === 0 ? result.stdout.trim() : "unavailable"
  } catch {
    return "unavailable"
  }
}
function stop(flow: Flow): Promise<boolean> {
  if (flow.cleanup) return flow.cleanup
  if (flow.state === "completed") {
    forget(flow)
    return Promise.resolve(true)
  }
  flow.state = "closing"
  flow.steps?.close()
  clearInterval(flow.watch)
  clearTimeout(flow.expires)
  clearTimeout(flow.retry)
  flow.cleanup = (async () => {
    const { db, q } = flow
    await flow.running
    await flow.guiding
    if (flow.dispatched && screens.get(key(q.userId, q.threadId)) === flow) {
      const state = await command(q, "cancel")
      if (state !== "cancelled") {
        flow.cleanup = undefined
        // Retain the hold and retry cleanup if the desktop is restarting.
        flow.retry = setTimeout(() => {
          if (flows.get(q.id) === flow) void stop(flow)
        }, 5000).unref()
        return false
      }
    }
    forget(flow)
    if (db.answerQuestion(q.id, q.userId, null)) changed(flow)
    return true
  })().catch(() => {
    forget(flow)
    return false
  })
  return flow.cleanup
}

async function open(flow: Flow) {
  try {
    const { db, hub, q } = flow
    const screen = await ensureThreadScreen(
      db,
      q.userId,
      q.threadId,
      undefined,
      hub,
    )
    if (
      screen.sessionId !== q.threadId ||
      flow.state !== "opening" ||
      !current(flow)
    )
      return "interrupted"
    if (screen.held) return "held"
    flow.dispatched = true
    persist(db)
    const result = await command(q, "open")
    if (
      result === "updateRequired" ||
      result === "busy" ||
      result === "recording"
    ) {
      flow.dispatched = false
    } else if (result !== "desktop") {
      // Keep opening and its compensation one operation. A concurrent
      // cancellation waits for this promise before deciding what to close.
      if ((await command(q, "cancel")) === "cancelled") flow.dispatched = false
    }
    return result
  } catch {
    return "unavailable"
  }
}

export async function desktopOwner(
  db: Db,
  q: AgentQuestion,
  browser: string,
  action: string,
  resume: (q: AgentQuestion) => void,
  input: Record<string, unknown> = {},
) {
  const flow = flows.get(q.id)
  if (!flow && action === "status") {
    if (q.state === "rejected") return reply("cancelled")
    if (["answered", "sending", "resumed"].includes(q.state))
      return reply("completed")
    if (q.state !== "pending") return reply("gone")
  }
  if (
    !flow ||
    flow.db !== db ||
    flow.q.userId !== q.userId ||
    flow.q.threadId !== q.threadId
  )
    return reply("interrupted")
  if (flow.browser && flow.browser !== browser) return reply("otherDevice")
  if (flow.state === "completed") return reply("completed")
  if (action === "cancel")
    return reply((await stop(flow)) ? "cancelled" : "unavailable")
  if (flow.state === "closing" || !current(flow)) return reply("interrupted")
  // Show only catalog-approved sign-in origins, never a URL from the page.
  const signIn = flow.q.spec.signIn
  const site = signIn && desktopSite(signIn.origin)
  if (!site || site.name !== signIn.desktop) return reply("interrupted")
  const aiLogin = site.fields?.ai
    ? {
        origins: [...new Set(site.login?.map(({ origin }) => origin))].filter(
          (origin) => origin !== site.origin,
        ),
      }
    : undefined
  const viewer = () =>
    flow.steps?.fallback
      ? Response.json(
          {
            ...flow.steps.result,
            aiLogin,
            path: vncViewPath(q.threadId) + "&login=" + q.id,
          },
          { headers: { "cache-control": "no-store" } },
        )
      : reply("interrupted")
  const guide = async (operation: string) => {
    const steps = flow.steps!
    flow.state = "guiding"
    const pending = steps.handle(operation, input)
    flow.guiding = pending
    const result = await pending.catch(() => null)
    flow.guiding = undefined
    if (!result || !current(flow) || flow.cleanup) {
      void stop(flow)
      return reply("interrupted")
    }
    if (steps.fallback) {
      flow.state = "desktop"
      return viewer()
    }
    return Response.json(
      { ...result, aiLogin },
      { headers: { "cache-control": "no-store" } },
    )
  }
  if (flow.running || flow.guiding) return reply("opening", aiLogin)
  if (action !== "finish" && flow.state === "guiding") return guide(action)
  if (action === "status" || action === "open") {
    if (flow.state === "desktop") return viewer()
    if (action === "status") return reply("ready", aiLogin)
    const screen = key(q.userId, q.threadId)
    if (screens.has(screen)) return reply("busy")
    screens.set(screen, flow)
    flow.browser = browser
    flow.state = "opening"
    flow.watch = setInterval(() => {
      try {
        if (!current(flow)) void stop(flow)
      } catch {
        void stop(flow)
      }
    }, 1000).unref()
    flow.running = open(flow)
    const result = await flow.running
    flow.running = undefined
    if (!current(flow) || flow.cleanup) {
      void stop(flow)
      return reply("interrupted")
    }
    if (result === "desktop") {
      try {
        flow.steps = new DesktopSteps(
          startDesktopGuide(q.userId, q.threadId, q.id, site.origin),
          db,
          q.userId,
          browser,
          () => flow.state === "guiding" && current(flow),
          !!site.fields?.ai,
        )
        return guide("open")
      } catch {
        void stop(flow)
        return reply("unavailable")
      }
    }
    if (flow.dispatched) {
      void stop(flow)
      return reply("interrupted")
    }
    clearInterval(flow.watch)
    flow.browser = undefined
    flow.state = "ready"
    flow.dispatched = false
    unlock(flow)
    return reply(
      result === "busy"
        ? "held"
        : ["recording", "held", "updateRequired"].includes(result)
          ? result
          : "unavailable",
      aiLogin,
    )
  }
  if (
    action !== "finish" ||
    !flow.steps?.canFinish(input.revision) ||
    !flow.browser
  )
    return reply("interrupted")
  flow.state = "finishing"
  flow.running = command(q, "finish", flow.steps.reviewed)
  const result = await flow.running
  flow.running = undefined
  if (!current(flow) || flow.cleanup) {
    void stop(flow)
    return reply("interrupted")
  }
  if (result === "interrupted" || result === "unavailable") {
    void stop(flow)
    return reply("interrupted")
  }
  if (result !== "completed") {
    if (!flow.steps.fallback) return guide("recheck")
    flow.state = "desktop"
    flow.steps.failedHandback(
      ["stillSigningIn", "wrongPage", "wrongTab", "tabClosed"].includes(result)
        ? result
        : "notReady",
    )
    return viewer()
  }
  flow.steps.close()
  flow.steps = undefined
  const resolved = db.answerQuestion(q.id, q.userId, "Chrome")
  if (!resolved) {
    void stop(flow)
    return reply("interrupted")
  }
  flow.state = "completed"
  clearInterval(flow.watch)
  unlock(flow)
  changed(flow)
  resume(resolved)
  return reply("completed")
}
