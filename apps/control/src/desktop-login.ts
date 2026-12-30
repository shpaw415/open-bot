import type { AgentQuestion, Db } from "@open-bot/db"
import { assertLocal, profileEpoch } from "./chrome-binding"
import { claimGoogleProfile, settleGoogleProfile } from "./chrome-profiles"
import { HttpError } from "./http-error"
import { reportLoginChange } from "./improvements"
import { DesktopSteps, startDesktopGuide } from "./desktop-guide"
import { opencodeExec } from "./docker"
import type { EventHub } from "./events"
import { desktopSite } from "./nav/desktop-login-sites"
import { drainScreenWaiters, ensureThreadScreen, vncViewPath } from "./screens"

type ProfileRequest = Pick<
  AgentQuestion,
  "id" | "threadId" | "userId" | "expiresAt"
>
type Claim = ProfileRequest & {
  messageId?: AgentQuestion["messageId"]
  spec: Pick<AgentQuestion["spec"], "signIn">
}
type Flow = {
  db: Db
  hub: EventHub
  q: Claim
  management?: boolean
  epoch: string
  choice?: string
  claiming?: boolean
  claimed?: boolean
  verifyTask?: () => Promise<boolean>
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
  if (flow.epoch) {
    try {
      assertLocal(db, q.userId)
    } catch {
      return false
    }
  }
  const user = db.userById(q.userId)
  const row = flow.management ? undefined : db.userQuestion(q.id, q.userId)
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
    (flow.claiming || profileEpoch(db, q.userId, q.threadId) === flow.epoch) &&
    (flow.management
      ? !answered
      : row?.threadId === q.threadId &&
        row.messageId === q.messageId &&
        row.spec.signIn?.desktop === q.spec.signIn?.desktop &&
        row.spec.signIn?.origin === q.spec.signIn?.origin &&
        (answered
          ? ["answered", "sending"].includes(row.state)
          : row.state === "pending"))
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
      [...flows.values()]
        .filter((flow) => flow.db === db && (flow.dispatched || flow.claimed))
        .map(({ q, epoch, management, claimed, dispatched }) => [
          q.id,
          q.userId,
          q.threadId,
          q.spec.signIn?.origin,
          epoch,
          !!management,
          !!claimed,
          !!dispatched,
        ]),
    ),
  )
}
export function recoverDesktopLogins(db: Db, hub: EventHub) {
  const saved = db.getSetting(recoveryKey)
  if (!saved) return
  for (const [
    id,
    userId,
    threadId,
    origin,
    epoch = "",
    management = false,
    claimed = false,
    dispatched = true,
  ] of JSON.parse(saved)) {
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
    const flow: Flow = {
      db,
      hub,
      q,
      state: "closing",
      dispatched,
      management,
      claimed,
      epoch,
    }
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
    void drainScreenWaiters(db, q.userId, undefined, hub).catch(() => {})
  }
  persist(db)
}
function forget(flow: Flow) {
  flows.delete(flow.q.id)
  unlock(flow)
  clearTimeout(flow.retry)
  clearTimeout(flow.expires)
  clearInterval(flow.watch)
}

function register(flow: Flow) {
  const { q } = flow
  flows.set(q.id, flow)
  flow.expires = setTimeout(
    () => {
      void stop(flow)
    },
    Math.max(0, q.expiresAt - Date.now()),
  ).unref()
}
export function registerDesktopLogin(
  db: Db,
  hub: EventHub,
  q: AgentQuestion,
  verifyTask: () => Promise<boolean>,
) {
  register({
    db,
    hub,
    q,
    state: "ready",
    verifyTask,
    epoch: profileEpoch(db, q.userId, q.threadId),
  })
}

const google = "https://accounts.google.com"

// A dashboard operation never creates an agent question or gains permission
// to deliver a prompt. Its lifetime starts at reservation, even before Open.
export function registerProfileLogin(
  db: Db,
  hub: EventHub,
  request: ProfileRequest,
  browser: string,
) {
  const { id, userId, threadId, expiresAt } = request
  const epoch = profileEpoch(db, userId, threadId)
  const existing = flows.get(id)
  if (
    existing?.management &&
    existing.db === db &&
    existing.browser === browser &&
    existing.q.userId === userId &&
    existing.q.threadId === threadId &&
    existing.epoch === epoch
  )
    return
  if (
    !epoch ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    !/^[\w-]{1,128}$/.test(threadId) ||
    existing ||
    screens.has(key(userId, threadId)) ||
    expiresAt <= Date.now()
  )
    throw new HttpError(409, "Sign-in is unavailable", "stale_binding")
  const q: Claim = {
    id,
    userId,
    threadId,
    expiresAt,
    spec: {
      signIn: { chrome: true, origin: google, desktop: "Google", report: "" },
    },
  }
  const flow: Flow = {
    db,
    hub,
    q,
    browser,
    state: "ready",
    management: true,
    claimed: true,
    epoch,
  }
  register(flow)
  screens.set(key(userId, threadId), flow)
  persist(db)
}

const desktopFields = new Map([
  ["status", []],
  ["open", []],
  ["cancel", []],
  ["finish", ["revision"]],
  ["retry", ["revision"]],
  ["enterEmail", ["revision"]],
  ["openLogin", ["revision"]],
  ["chooseEmail", ["revision"]],
  ["sendCode", ["revision"]],
  ["stay", ["revision"]],
  ["once", ["revision"]],
  ["refresh", ["revision"]],
  ["attach", ["revision", "en"]],
  ["commit", ["revision", "epoch", "sequence"]],
])
export function validDesktopAction(
  input: Record<string, unknown>,
  allowProfile: boolean,
) {
  const fields =
    allowProfile && input.action === "open"
      ? ["profileId", "profileGeneration", "profileRevision", "profileLabel"]
      : typeof input.action === "string" && desktopFields.get(input.action)
  return (
    !!fields &&
    Object.keys(input).every((k) => k === "action" || fields.includes(k))
  )
}

export async function profileLoginOwner(
  db: Db,
  id: string,
  userId: string,
  browser: string,
  input: Record<string, unknown>,
): Promise<Response> {
  const flow = flows.get(id)
  if (!flow?.management || flow.db !== db || flow.q.userId !== userId)
    return reply("interrupted")
  if (!validDesktopAction(input, false)) return reply("invalid")
  return ownerAction(flow, browser, input.action as string, input)
}

export function hasDesktopLogin(id: string) {
  return flows.has(id) && !flows.get(id)?.management
}
export function canResumeDesktop(db: Db, q: AgentQuestion) {
  const flow = flows.get(q.id)
  return (
    flow?.db === db &&
    !flow.management &&
    flow.state === "completed" &&
    !!flow.browser &&
    flow.q.userId === q.userId &&
    flow.q.threadId === q.threadId &&
    q.messageId === flow.q.messageId &&
    (!flow.epoch ||
      db.chrome.binding(q.userId, q.threadId)?.phase === "live") &&
    current(flow, true)
  )
}
export function logoutDesktopLogins(browser: string) {
  for (const flow of flows.values())
    if (flow.browser === browser) void stop(flow)
}
// Called before deleting a thread, outside the screen lock. The profile
// operation may need that lock to stop and quarantine an unfinished login.
export async function cancelDesktopLogin(
  db: Db,
  owner: string,
  thread: string,
) {
  const pending = [...flows.values()].filter(
    (flow) =>
      flow.db === db && flow.q.userId === owner && flow.q.threadId === thread,
  )
  return (await Promise.all(pending.map(stop))).every(Boolean)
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
  flow: Flow,
  action: "open" | "finish" | "cancel",
  reviewed?: string,
) {
  const { q, epoch } = flow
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
          (epoch
            ? "if [ ! -r /opt/open-bot/nav/login-epoch.ts ]; then echo updateRequired; exit 0; fi; "
            : "") +
          (action === "open"
            ? "if [ ! -r /opt/open-bot/nav/desktop-guided.ts ]; then echo updateRequired; exit 0; fi; "
            : "") +
          'if [ ! -r /opt/open-bot/nav/desktop-login.ts ]; then echo updateRequired; exit 0; fi; exec "$@"',
        "sh",
        "flock",
        "-w",
        "16",
        "/home/agent/.open-bot/vnc/" + q.threadId + ".control-lock",
        ...(epoch ? ["env", "OPEN_BOT_LOGIN_EPOCH=" + epoch] : []),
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
      const state = await command(flow, "cancel")
      if (state !== "cancelled") throw Error("Login cleanup pending")
      flow.dispatched = false
    }
    if (flow.claimed) {
      if (
        !(await settleGoogleProfile(
          db,
          q.userId,
          q.threadId,
          q.id,
          flow.epoch,
          false,
        ))
      )
        throw Error("Profile cleanup pending")
      flow.claimed = false
    }
    forget(flow)
    if (!flow.management && db.answerQuestion(q.id, q.userId, null))
      changed(flow)
    return true
  })().catch(() => {
    // Keep the hold until both target cleanup and profile quarantine succeed.
    flow.cleanup = undefined
    flow.retry = setTimeout(() => {
      if (flows.get(flow.q.id) === flow) void stop(flow)
    }, 5000).unref()
    return false
  })
  return flow.cleanup
}

async function open(flow: Flow, input: Record<string, unknown>) {
  try {
    const { db, hub, q } = flow
    if (!flow.management && q.spec.signIn?.origin === google) {
      if (flow.epoch || input.profileId !== undefined) {
        // The card can appear while the agent is ending its turn. Refuse
        // without consuming the question or touching the source browser.
        if (!(await flow.verifyTask?.())) return "unavailable"
        if (!current(flow) || flow.state !== "opening") return "interrupted"
      }
      // Only the validated claim may replace the pinned source epoch. The
      // cancellation path waits for this same promise before quarantine.
      flow.claiming = true
      try {
        flow.epoch = await claimGoogleProfile(
          db,
          q.userId,
          q.threadId,
          q.id,
          flow.browser!,
          { ...input, profileExpectedEpoch: flow.epoch },
        )
        flow.claimed = Boolean(flow.epoch)
        if (flow.claimed) persist(db)
      } finally {
        flow.claiming = false
      }
      if (flow.state !== "opening" || !current(flow)) return "interrupted"
    }
    const screen = await ensureThreadScreen(
      db,
      q.userId,
      q.threadId,
      undefined,
      hub,
      q.id,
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
    const result = await command(flow, "open")
    if (
      result === "updateRequired" ||
      result === "busy" ||
      result === "recording"
    ) {
      flow.dispatched = false
    } else if (result !== "desktop") {
      // Keep opening and its compensation one operation. A concurrent
      // cancellation waits for this promise before deciding what to close.
      if ((await command(flow, "cancel")) === "cancelled")
        flow.dispatched = false
    }
    return result
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.code === "stale_binding") return "interrupted"
      if (error.code === "profile_busy") return "busy"
      if (error.code === "update_required") return "updateRequired"
    }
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
    flow.management ||
    flow.db !== db ||
    flow.q.userId !== q.userId ||
    flow.q.threadId !== q.threadId
  )
    return reply("interrupted")
  return ownerAction(flow, browser, action, input, resume)
}

async function ownerAction(
  flow: Flow,
  browser: string,
  action: string,
  input: Record<string, unknown>,
  resume?: (q: AgentQuestion) => void,
) {
  const { db, q } = flow
  if (flow.browser && flow.browser !== browser) return reply("otherDevice")
  // Two tabs in one dashboard session can hold different unsubmitted
  // selections. Never show one tab a successful handback for the other.
  const selection =
    action === "open" && input.profileId !== undefined
      ? JSON.stringify([
          input.profileId,
          input.profileGeneration,
          input.profileRevision,
          input.profileLabel,
        ])
      : undefined
  if (selection && flow.state !== "ready" && flow.choice !== selection)
    return reply("interrupted")
  if (flow.state === "completed") return reply("completed")
  if (action === "cancel")
    return reply((await stop(flow)) ? "cancelled" : "unavailable")
  if (flow.state === "closing") return reply("interrupted")
  if (!current(flow)) {
    await stop(flow)
    return reply("interrupted")
  }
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
            path:
              vncViewPath(q.threadId) +
              "&login=" +
              q.id +
              (flow.epoch ? "&epoch=" + encodeURIComponent(flow.epoch) : ""),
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
      await stop(flow)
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
    if (screens.has(screen) && screens.get(screen) !== flow)
      return reply("busy")
    screens.set(screen, flow)
    flow.browser = browser
    flow.choice = selection
    flow.state = "opening"
    flow.watch = setInterval(() => {
      try {
        if (!current(flow)) void stop(flow)
      } catch {
        void stop(flow)
      }
    }, 1000).unref()
    flow.running = open(flow, input)
    const result = await flow.running
    flow.running = undefined
    if (!current(flow) || flow.cleanup) {
      await stop(flow)
      return reply("interrupted")
    }
    if (result === "desktop") {
      try {
        flow.steps = new DesktopSteps(
          startDesktopGuide(
            q.userId,
            q.threadId,
            q.id,
            site.origin,
            ...(flow.epoch ? [flow.epoch] : []),
          ),
          db,
          q.userId,
          browser,
          () => flow.state === "guiding" && current(flow),
          !!site.fields?.ai,
          flow.management
            ? undefined
            : (change) => {
                // A slow marketplace or a missing token must never hold a login.
                void reportLoginChange(db, q.userId, site.origin, change)
                  .then((result) => {
                    if (result && "warning" in result)
                      console.warn("Built-in login report could not be routed")
                  })
                  .catch(() =>
                    console.warn("Built-in login report unavailable"),
                  )
              },
        )
        return guide("open")
      } catch {
        void stop(flow)
        return reply("unavailable")
      }
    }
    if (flow.dispatched || flow.claimed || result === "interrupted") {
      await stop(flow)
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
  flow.running = command(flow, "finish", flow.steps.reviewed)
  const result = await flow.running
  flow.running = undefined
  if (!current(flow) || flow.cleanup) {
    await stop(flow)
    return reply("interrupted")
  }
  if (result === "interrupted" || result === "unavailable") {
    await stop(flow)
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
  flow.dispatched = false
  if (flow.claimed) {
    flow.running = settleGoogleProfile(
      db,
      q.userId,
      q.threadId,
      q.id,
      flow.epoch,
      true,
      flow.browser,
    ).then(
      (ok) => (ok ? "completed" : "interrupted"),
      () => "interrupted",
    )
    const settled = await flow.running
    flow.running = undefined
    if (settled === "completed") flow.claimed = false
    if (settled !== "completed" || !current(flow) || flow.cleanup) {
      await stop(flow)
      return reply("interrupted")
    }
  }
  const resolved = flow.management
    ? null
    : db.answerQuestion(q.id, q.userId, "Chrome")
  if (!flow.management && !resolved) {
    await stop(flow)
    return reply("interrupted")
  }
  flow.state = "completed"
  clearInterval(flow.watch)
  unlock(flow)
  if (resolved && resume) {
    changed(flow)
    resume(resolved)
  }
  return reply("completed")
}
