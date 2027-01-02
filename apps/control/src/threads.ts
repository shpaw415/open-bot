import { pauseDeliveryForMessage } from "./plugin-delivery"
import { forgetCreatorThread } from "./plugin-creator"
import { type Db, DEFAULT_AGENT_STEP_CAP, type User } from "@open-bot/db"
import { waitingQuestion } from "./agent-questions"
import {
  type CouncilView,
  findOrCreateCouncil,
  sanitizeCouncilName,
  sanitizeRole,
} from "./councils"
import { createSession, splitModelRef } from "./cron"
import {
  delegationCreatorOf,
  detachStandalone,
  lastActivityAt,
  lastTurnEnd,
  PROVIDER_LIMIT,
  providerResetAt,
  rearmSubject,
  recordDelegation,
  resolveDelegationCreator,
  stopSourceFor,
  wakeableSessionRow,
} from "./delegations"
import { resolveDesktopDaemon } from "./desktop-daemon"
import { sessionBusyTracker } from "./session-busy"
import { consumeThreadDraft } from "./thread-drafts"
import {
  applyModelChoice,
  resolveThreadModel,
  stepLimitReached,
  stepsAgent,
  storedThreadAgent,
  type ThreadModelChoice,
  type ThreadModelRow,
  type ThreadStepsChoice,
  threadModelChoice,
  threadStepCap,
  threadStepsView,
  turnAgent,
  UNLIMITED_STEPS_AGENT,
  validateModelChoice,
} from "./effort"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { formatTeammateUpdate } from "./internal-prompt"
import { pageMessages, parseMessagePageQuery } from "./messages-page"
import { trimDashboardMessages } from "./messages-trim"
import { openaiOauthBrokerActive } from "./openai-oauth-broker"
import { randomToken, sha256 } from "./passwords"
import { markGuardActiveThreadDeleted } from "./plugin-guard"
import { councilResumeCommand, councilResumeLine } from "./plugin-review-state"
import {
  ASSISTANT_ID,
  builtinLoadsAllSkills,
  findPersona,
  type PersonaMatch,
  type PersonaView,
  personaScope,
  resolvePersona,
} from "./personas"
import { type DesktopProcess, desktopProcessesOrUnknown } from "./processes"
import {
  destroySandboxBySession,
  launchSandbox,
  narrowProfileWithPersona,
  parseSandboxCopyIn,
  parseSandboxModelRef,
  resolveSandboxProfileRef,
  SANDBOX_BROKER_PROVIDER,
  sandboxDaemon,
  sandboxModelKey,
  touchSandbox,
} from "./sandbox"
import { validateSandboxModel } from "./sandbox-broker"
import { clearThreadNotifyRule } from "./notify-policy"
import {
  ensureThreadScreen,
  ensureThreadScreenWait,
  releaseThreadScreen,
  resolveRootSession,
  screenHeldBounded,
  screenProvisionState,
  stopThreadScreen,
} from "./screens"
import { passwordRequests } from "./password-manager/requests"
import { secretRequests } from "./secret-requests"
import { withSessionSendLock } from "./session-send-lock"
import { fetchSessionStatusMap, sessionObservation } from "./session-state"
import { parseActivityLimit, threadActivity } from "./thread-activity"
import {
  findOrCreateThreadDir,
  sanitizeDirName,
  type ThreadDirView,
} from "./thread-dirs"
import { releaseBranchDelegations } from "./thread-handover"
import {
  clearDeferredPosts,
  parseDeferredAt,
  pendingDeferredPost,
  scheduleDeferredPost,
  threadPostBody,
  threadPromptSystem,
} from "./thread-post"
import { enqueueDelegationMessage } from "./thread-queue-enqueue"
import { deleteSessionMedia } from "./workspace-snapshots"

// The persona + screen system line of every agent-thread prompt lives with
// the post builders in thread-post.ts; re-exported for its importers.
export { threadPromptSystem } from "./thread-post"

// Hidden threads reuse the worker: title prefix. The dashboard thread list and
// the media vault already skip worker:/cron-run: titled sessions, so a hidden
// thread never appears there and never files media.
export const WORKER_TITLE_PREFIX = "worker:"
export const CRON_TITLE_PREFIX = "cron-run:"
const TITLE_LIMIT = 80
const MESSAGE_LIMIT = 8000
const PROMPT_TIMEOUT_MS = 30_000

// Idempotent thread delivery (#141/#142): a post/notify-parent caller killed
// by its own tool timeout cannot tell whether the prompt landed, and a blind
// retry duplicated work. Callers send a deterministic dedupeId (the CLI
// hashes target+text); a delivery seen within the TTL answers the same
// receipt with `deduplicated: true` and prompts nothing again. In-memory is
// enough — the ambiguity window is minutes, and a control restart clears it.
const DELIVERY_DEDUPE_TTL_MS = 10 * 60_000
const recentDeliveries = new Map<string, number>()
const inFlightDeliveries = new Map<string, Promise<boolean>>()

function parseDedupeId(body: Record<string, unknown>): string | null {
  const raw = body.dedupeId
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  return trimmed.length >= 8 && trimmed.length <= 128 ? trimmed : null
}

function deliverySeen(key: string): boolean {
  const now = Date.now()
  for (const [k, at] of recentDeliveries) {
    if (now - at > DELIVERY_DEDUPE_TTL_MS) recentDeliveries.delete(k)
  }
  return recentDeliveries.has(key)
}

function deliveryMark(key: string) {
  recentDeliveries.set(key, Date.now())
  if (recentDeliveries.size > 1000) {
    const oldest = [...recentDeliveries.entries()]
      .sort((a, b) => a[1] - b[1])
      .slice(0, recentDeliveries.size - 1000)
    for (const [k] of oldest) recentDeliveries.delete(k)
  }
}

async function waitInFlightDelivery(key: string | null): Promise<boolean> {
  if (!key) return false
  const pending = inFlightDeliveries.get(key)
  if (!pending) return false
  return pending.catch(() => false)
}
const DELETE_LIMIT = 100

export function isThreadRequest(pathname: string, method: string): boolean {
  if (
    pathname === "/api/threads" &&
    (method === "GET" || method === "POST" || method === "DELETE")
  )
    return true
  if (method === "GET" && /^\/api\/threads\/[^/]+\/(?:status|parent)$/.test(pathname))
    return true
  if (
    method === "GET" &&
    /^\/api\/threads\/[^/]+\/post\/scheduled$/.test(pathname)
  )
    return true
  if (
    (method === "GET" || method === "POST") &&
    /^\/api\/threads\/[^/]+\/(?:model|screen)$/.test(pathname)
  )
    return true
  return (
    method === "POST" &&
    /^\/api\/threads\/[^/]+\/(?:stop|post|notify-parent|detach)$/.test(pathname)
  )
}

/** Cookie-only relay-handle management for one ordinary chat (#134). */
export function isThreadRelayGrantRequest(
  pathname: string,
  method: string,
): boolean {
  if (
    (method === "GET" || method === "POST") &&
    /^\/api\/threads\/[^/]+\/relay-grants$/.test(pathname)
  )
    return true
  return (
    method === "DELETE" && /^\/api\/thread-relay-grants\/[^/]+$/.test(pathname)
  )
}

/** Agent-token relay delivery. The handle, not the caller, scopes target. */
export function isThreadRelayRequest(
  pathname: string,
  method: string,
): boolean {
  return method === "POST" && pathname === "/api/thread-relay"
}

/** Shape of GET /api/threads/recent rows — the passive home/search summary. */
export type RecentThreadSummary = {
  sessionId: string
  title: string
  createdAt: number
}

/**
 * Drop hidden-prefix titles and cap the list. Same visibility rule as the
 * dashboard thread list: worker:/cron-run: sessions never surface. Exported
 * so the passive endpoint's contract has a test without booting the server.
 */
export function visibleRecentThreads(
  rows: { sessionId: string; title: string; createdAt: number }[],
  limit = 8,
): RecentThreadSummary[] {
  return rows
    .filter(
      (row) =>
        !row.title.startsWith(WORKER_TITLE_PREFIX) &&
        !row.title.startsWith(CRON_TITLE_PREFIX),
    )
    .slice(0, limit)
    .map((row) => ({
      sessionId: row.sessionId,
      title: row.title,
      createdAt: row.createdAt,
    }))
}

/**
 * One opencode session row → the passive summary shape, or null when the
 * session must never surface (subagent rows carry parentID; worker:/cron-run:
 * titles are hidden the same way the dashboard thread list hides them).
 * createdAt is the session's real last activity — time.updated, falling back
 * to time.created — so the home list can order by actual recency when the
 * real list was readable, without any DB migration inventing dates.
 */
export function recentRowFromSession(
  item: unknown,
): RecentThreadSummary | null {
  if (item == null || typeof item !== "object" || Array.isArray(item))
    return null
  const row = item as {
    id?: unknown
    title?: unknown
    parentID?: unknown
    time?: { updated?: unknown; created?: unknown }
  }
  if (typeof row.id !== "string" || !row.id) return null
  if (row.parentID) return null
  if (typeof row.title !== "string") return null
  if (
    row.title.startsWith(WORKER_TITLE_PREFIX) ||
    row.title.startsWith(CRON_TITLE_PREFIX)
  )
    return null
  const updated =
    typeof row.time?.updated === "number" && Number.isFinite(row.time.updated)
      ? row.time.updated
      : 0
  const created =
    typeof row.time?.created === "number" && Number.isFinite(row.time.created)
      ? row.time.created
      : 0
  return { sessionId: row.id, title: row.title, createdAt: updated || created }
}

export function sanitizeThreadTitle(raw: unknown): string | null {
  if (raw == null) return ""
  if (typeof raw !== "string") return null
  const stripped = Array.from(raw)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return code < 32 || code === 127 ? " " : ch
    })
    .join("")
  return stripped.replace(/\s+/g, " ").trim().slice(0, TITLE_LIMIT)
}

export function threadTitleError(title: string): string | null {
  if (title.startsWith(WORKER_TITLE_PREFIX))
    return "title cannot start with the reserved worker: prefix"
  if (title.startsWith(CRON_TITLE_PREFIX))
    return "title cannot start with the reserved cron-run: prefix"
  return null
}

/**
 * Explicit per-thread model + reasoning effort from a start body:
 * `model: "provider/model"` (or the `{providerID, modelID}` object) and
 * `effort: "high"` (`thinkingEffort` accepted as the same field's other
 * spelling). Null choice = desktop defaults. Shape errors are 400s here;
 * whether the model/effort actually exists on the desktop is
 * validateModelChoice's job once the provider list is readable.
 */
export function parseThreadModelChoice(
  body: Record<string, unknown>,
): { choice: ThreadModelChoice | null } | { error: string } {
  let providerID: string | null = null
  let modelID: string | null = null
  if (body.model !== undefined) {
    if (typeof body.model === "string") {
      if (body.model.trim()) {
        const split = splitModelRef(body.model)
        if ("error" in split) return { error: split.error }
        providerID = split.providerId
        modelID = split.modelId
      }
    } else if (
      body.model &&
      typeof body.model === "object" &&
      !Array.isArray(body.model)
    ) {
      const record = body.model as Record<string, unknown>
      const provider = record.providerID ?? record.providerId
      const model = record.modelID ?? record.modelId
      if (typeof provider !== "string" || typeof model !== "string")
        return { error: "model must be provider/model" }
      const split = splitModelRef(`${provider.trim()}/${model.trim()}`)
      if ("error" in split) return { error: split.error }
      providerID = split.providerId
      modelID = split.modelId
    } else {
      return { error: "model must be provider/model" }
    }
  }
  const effortRaw =
    body.effort !== undefined ? body.effort : body.thinkingEffort
  let effort: string | null = null
  if (effortRaw !== undefined) {
    if (typeof effortRaw !== "string")
      return { error: "effort must be a string" }
    const trimmed = effortRaw.trim()
    if (trimmed) {
      if (/\s/.test(trimmed) || trimmed.length > 40)
        return { error: "effort must be a single level name (e.g. high)" }
      effort = trimmed
    }
  }
  if (!providerID && !effort) return { choice: null }
  return { choice: { providerID, modelID, effort } }
}

/**
 * A hot model update for a live thread (`ob-thread model`, or the flags on
 * `ob-thread post`). Each half is tri-state: absent = keep the stored pick,
 * null (or an empty string) = clear it back to the desktop default, a value
 * = set it. The steps half follows the same rule (#168): `unlimited` binds
 * the no-cap agent, `default` (or null) the capped one. Shape errors are
 * 400s here, like parseThreadModelChoice.
 */
export type ThreadModelUpdate = {
  model?: { providerID: string; modelID: string } | null
  effort?: string | null
  steps?: ThreadStepsChoice
}

export function parseThreadModelUpdate(
  body: Record<string, unknown>,
): { update: ThreadModelUpdate } | { error: string } {
  const update: ThreadModelUpdate = {}
  if ("model" in body) {
    const raw = body.model
    if (raw === null || (typeof raw === "string" && !raw.trim())) {
      update.model = null
    } else {
      const parsed = parseThreadModelChoice({ model: raw })
      if ("error" in parsed) return { error: parsed.error }
      if (!parsed.choice?.providerID || !parsed.choice.modelID)
        return { error: "model must be provider/model" }
      update.model = {
        providerID: parsed.choice.providerID,
        modelID: parsed.choice.modelID,
      }
    }
  }
  const effortKey = "effort" in body ? "effort" : "thinkingEffort"
  if (effortKey in body) {
    const raw = body[effortKey]
    if (raw === null || (typeof raw === "string" && !raw.trim())) {
      update.effort = null
    } else {
      const parsed = parseThreadModelChoice({ effort: raw })
      if ("error" in parsed) return { error: parsed.error }
      update.effort = parsed.choice?.effort ?? null
    }
  }
  if ("steps" in body) {
    const raw = body.steps
    const text = typeof raw === "string" ? raw.trim().toLowerCase() : ""
    // Only a string can say "default": a number or a boolean is a bad
    // value, not a silent clear.
    if (
      raw === null ||
      (typeof raw === "string" && (text === "" || text === "default"))
    )
      update.steps = "default"
    else if (text === "unlimited") update.steps = "unlimited"
    else return { error: 'steps must be "unlimited" or "default"' }
  }
  return { update }
}

/** Stored pick with an update's halves applied — the thread's next pick. */
export function mergeThreadModelUpdate(
  stored: ThreadModelRow | null,
  update: ThreadModelUpdate,
): ThreadModelChoice {
  const current = threadModelChoice(stored)
  const merged: ThreadModelChoice = {
    providerID:
      update.model !== undefined
        ? (update.model?.providerID ?? null)
        : (current?.providerID ?? null),
    modelID:
      update.model !== undefined
        ? (update.model?.modelID ?? null)
        : (current?.modelID ?? null),
    effort:
      update.effort !== undefined ? update.effort : (current?.effort ?? null),
  }
  const agent =
    update.steps === undefined ? current?.agent : stepsAgent(update.steps)
  if (agent) merged.agent = agent
  return merged
}

function persistThreadModel(
  db: Db,
  userId: string,
  sessionId: string,
  choice: ThreadModelChoice,
) {
  const agent = choice.agent ?? null
  if (!choice.providerID && !choice.modelID && !choice.effort && !agent) {
    db.clearThreadModel(userId, sessionId)
    return
  }
  db.setThreadModel({
    userId,
    sessionId,
    providerId: choice.providerID,
    modelId: choice.modelID,
    effort: choice.effort,
    agent,
  })
}

/**
 * Validates a merged pick for a hot update. An explicitly passed effort the
 * model does not offer is refused (same 400 as start, naming the levels);
 * an effort merely carried over from the stored pick that the new model
 * does not offer is dropped and reported — the dashboard picker's rule, so
 * switching models never strands the caller on a stale variant. A steps-only
 * update re-validates nothing: the model halves are exactly what every
 * prompt already carried.
 */
async function resolveModelUpdate(
  db: Db,
  userId: string,
  stored: ThreadModelRow | null,
  update: ThreadModelUpdate,
): Promise<
  | { choice: ThreadModelChoice; effortDropped: string | null }
  | { error: string }
> {
  const merged = mergeThreadModelUpdate(stored, update)
  if (update.model === undefined && update.effort === undefined)
    return { choice: merged, effortDropped: null }
  const error = await validateModelChoice(db, userId, merged)
  if (!error) return { choice: merged, effortDropped: null }
  const effortExplicit = update.effort !== undefined && update.effort !== null
  if (!effortExplicit && merged.effort) {
    const dropped: ThreadModelChoice = { ...merged, effort: null }
    if (!(await validateModelChoice(db, userId, dropped)))
      return { choice: dropped, effortDropped: merged.effort }
  }
  return { error }
}

/**
 * One thread's model view for the agent routes: the effective pick (stored
 * halves over the desktop default) plus the explicit per-thread halves, so
 * the caller can tell what is pinned to this thread from what is inherited.
 * `stepCap` is the cap its prompts run under; `thread.steps` the pinned
 * binding behind it (#168).
 */
function threadModelView(db: Db, userId: string, sessionId: string) {
  const desktop = db.desktop(userId)
  const stored = threadModelRow(db, userId, sessionId)
  const resolved = resolveThreadModel(stored, {
    providerID: desktop?.selectedProvider ?? null,
    modelID: desktop?.selectedModel ?? null,
    thinkingEffort: desktop?.thinkingEffort ?? null,
  })
  return {
    id: sessionId,
    model:
      resolved.providerID && resolved.modelID
        ? `${resolved.providerID}/${resolved.modelID}`
        : null,
    effort: resolved.thinkingEffort,
    // A sandbox profile sets its own step limit: the user's cap would be
    // a lie about a sandbox thread, so it is simply not reported.
    ...(db.sandboxBySession?.(sessionId)
      ? {}
      : { stepCap: threadStepCap(stored, desktop?.agentStepCap) }),
    thread: {
      model:
        resolved.thread?.providerID && resolved.thread.modelID
          ? `${resolved.thread.providerID}/${resolved.thread.modelID}`
          : null,
      effort: resolved.thread?.effort ?? null,
      steps: threadStepsView(stored),
    },
  }
}

/** A thread's stored pick, or null — on a stub db that has no lookup too. */
function threadModelRow(
  db: Db,
  userId: string,
  sessionId: string,
): ThreadModelRow | null {
  return typeof db.threadModel === "function"
    ? db.threadModel(userId, sessionId)
    : null
}

/** The user's effective step cap: their configured value, else 512. */
function userStepCap(db: Db, userId: string): number {
  return db.desktop(userId)?.agentStepCap ?? DEFAULT_AGENT_STEP_CAP
}

/** What every desktop-branch status receipt carries about the step cap. */
function statusStepCap(
  db: Db,
  userId: string,
  sessionId: string,
): { stepCap: number | "unlimited" } {
  return {
    stepCap: threadStepCap(
      threadModelRow(db, userId, sessionId),
      userStepCap(db, userId),
    ),
  }
}

export type OwnedProcessView = { id: string; name: string; state: string }

export type OwnedProcessReport = {
  /** Live jobs registered under exactly this session. */
  owned: OwnedProcessView[]
  /**
   * Live jobs started without `--session` (`ob-process` records them under
   * "unknown"): they belong to nobody in particular, so they are counted,
   * never listed as this member's and never folded into "none".
   */
  unattributed: number
}

// A desktop saturated by a cold Chromium start can hold a `docker exec` for
// tens of seconds (#279): the receipt must not wait on it.
export const OWNED_PROCESSES_BUDGET_MS = 4_000
// The exec client itself is killed past this, so a saturated desktop does
// not accumulate one hanging `docker exec` per status call behind the race.
export const OWNED_PROCESSES_EXEC_MS = OWNED_PROCESSES_BUDGET_MS + 1_500

/**
 * The live ob-process jobs a member still owns (#168): the issue's stalled
 * worker had a registered test job whose receipt nobody collected. Every
 * listed row is live (`ob-process list` prunes the dead), so the state is
 * "running". Best effort — null when the desktop did not answer in budget,
 * does not have ob-process yet, or answered something that is not its
 * listing; the caller omits the field then, which is not the same as
 * "none running".
 */
export async function ownedProcessReport(
  userId: string,
  sessionId: string,
  listing?: Promise<DesktopProcess[] | null> | null,
): Promise<OwnedProcessReport | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const listed = await Promise.race([
      listing ?? desktopProcessesOrUnknown(userId, OWNED_PROCESSES_EXEC_MS),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), OWNED_PROCESSES_BUDGET_MS)
      }),
    ])
    if (!listed) return null
    return {
      owned: listed
        .filter((row) => row.session === sessionId)
        .map((row) => ({ id: row.id, name: row.name, state: "running" })),
      unattributed: listed.filter((row) => row.session === "unknown").length,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export function hiddenThreadTitle(title: string): string {
  return title
    ? `${WORKER_TITLE_PREFIX}${title}`
    : `${WORKER_TITLE_PREFIX}${new Date().toISOString()}`
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

// Source reviewers are single-turn workers. Changing model (especially to a
// CLI bridge) or posting a second brief would defeat their read-only scope.
function reviewMember(db: Db, userId: string, id: string) {
  const member = db.councilMemberBySession?.(userId, id)
  return member?.councilId.startsWith("plugin-review:") ?? false
}

function reviewResumeCommand(db: Db, userId: string, id: string) {
  const member = db.councilMemberBySession?.(userId, id)
  return councilResumeCommand(db, userId, member?.councilId)
}

export async function handleThreads(
  req: Request,
  url: URL,
  db: Db,
  agent: User,
  hub?: EventHub,
  opts?: { allowDraftConsume?: boolean },
): Promise<Response> {
  const screenRelease = url.pathname.match(
    /^\/api\/threads\/([^/]+)\/screen\/release$/,
  )
  if (screenRelease && req.method === "POST") {
    const id = decodeURIComponent(screenRelease[1] ?? "")
    if (db.sandboxBySession?.(id))
      return json(
        {
          error: "sandbox threads have no desktop screen",
          code: "screen_unavailable",
        },
        400,
      )
    const resolved = await opencodeBase(db, agent)
    if ("error" in resolved) return resolved.error
    const root = await resolveRootSession(resolved.base, resolved.headers, id)
    try {
      const result = await releaseThreadScreen(db, agent.id, root)
      return json({ sessionId: root, state: "unallocated", ...result })
    } catch (error) {
      if (error instanceof HttpError) {
        return json(
          {
            sessionId: root,
            error: error.message,
            code: error.code,
          },
          error.status,
        )
      }
      throw error
    }
  }
  const screen = url.pathname.match(/^\/api\/threads\/([^/]+)\/screen$/)
  if (screen && (req.method === "GET" || req.method === "POST")) {
    const id = decodeURIComponent(screen[1] ?? "")
    if (db.sandboxBySession?.(id))
      return json(
        {
          error: "sandbox threads have no desktop screen",
          code: "screen_unavailable",
        },
        400,
      )
    const resolved = await opencodeBase(db, agent)
    if ("error" in resolved) return resolved.error
    const root = await resolveRootSession(resolved.base, resolved.headers, id)
    // Bounded hold probe (#279): a desktop mid-relaunch can take tens of
    // seconds to run the exec behind the probe, which used to hold this
    // route past every client deadline. An unanswered probe is reported
    // as `held: "unverified"` and the request proceeds to the state answer
    // — provisioning re-checks the hold itself, and input tools read the
    // `.hold` file locally before acting, so nothing here authorizes input.
    let holdUnverified = false
    const hold = await screenHeldBounded(agent.id, root)
    if (hold === "held")
      return json(
        {
          sessionId: root,
          state: "held",
          code: "screen_held",
          message:
            "The user holds this screen. Stop input until they return control.",
        },
        423,
      )
    if (hold === "unverified") holdUnverified = true
    if (req.method === "POST") {
      let waitSeconds = 0
      let release = false
      try {
        const body = (await req.json().catch(() => ({}))) as {
          waitSeconds?: unknown
          release?: unknown
        }
        if (typeof body.waitSeconds === "number" && body.waitSeconds > 0)
          waitSeconds = Math.min(Math.floor(body.waitSeconds), 240)
        if (body.release === true) release = true
      } catch {
        // empty or non-JSON body: plain ensure, as before
      }
      if (release) {
        const result = await releaseThreadScreen(
          db,
          agent.id,
          root,
          undefined,
          hub,
        )
        return json({ sessionId: root, state: "unallocated", ...result })
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        if (waitSeconds > 0) {
          // Bounded capacity wait (#248/#250): the route itself blocks
          // until a screen frees or the deadline passes — one call instead
          // of hammering manual --ensure. A refusal at the deadline is the
          // state answer below (429/503…), never an unhandled 500.
          await ensureThreadScreenWait(
            db,
            agent.id,
            root,
            waitSeconds,
            undefined,
            hub,
          ).catch((error: unknown) => {
            if (!(error instanceof HttpError)) throw error
          })
        } else {
          await Promise.race([
            ensureThreadScreen(db, agent.id, root, undefined, hub).catch(
              () => null,
            ),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), 2000)
            }),
          ])
        }
      } finally {
        clearTimeout(timer)
      }
    }
    const state = screenProvisionState(agent.id, root)
    return json(
      {
        ...state,
        coverage: "last-provision",
        ...(holdUnverified ? { held: "unverified" } : {}),
      },
      state.state === "allocating"
        ? 202
        : state.state === "capacity"
          ? 429
          : state.state === "failed"
            ? 503
            : 200,
    )
  }
  if (url.pathname === "/api/threads" && req.method === "POST")
    return startThread(req, db, agent, hub, opts)
  if (url.pathname === "/api/threads" && req.method === "GET")
    return listThreads(db, agent)
  if (url.pathname === "/api/threads" && req.method === "DELETE")
    return deleteThreads(req, db, agent, hub)
  const parent = url.pathname.match(/^\/api\/threads\/([^/]+)\/parent$/)
  if (parent && req.method === "GET") {
    const id = decodeURIComponent(parent[1]!)
    return json({ id, parent: delegationCreatorOf(db, agent.id, id) })
  }
  const managed = url.pathname.match(
    /^\/api\/threads\/([^/]+)\/(stop|post|notify-parent|detach)$/,
  )
  if (managed && req.method === "POST") {
    const id = decodeURIComponent(managed[1] ?? "")
    if (!id) return json({ error: "not found" }, 404)
    if (managed[2] === "stop") return stopThread(id, db, agent)
    if (managed[2] === "detach") {
      const detached = detachStandalone(db, agent.id, id, hub)
      if (detached === null)
        return json({ error: "only standalone threads can be detached" }, 409)
      return json({ id, detached, parent: null })
    }
    if (managed[2] === "notify-parent")
      return notifyParent(req, id, db, agent, hub)
    const next = reviewResumeCommand(db, agent.id, id)
    if (next) {
      return json(
        {
          error: `${id} is a plugin reviewer. ${councilResumeLine(next)}`,
          code: "plugin_review_member",
          next,
        },
        409,
      )
    }
    return postThread(req, id, db, agent, hub)
  }
  // The pending deferred post of one member (`ob-thread post ID
  // --scheduled`): a read of the caller's own rows, no desktop round trip.
  const scheduled = url.pathname.match(
    /^\/api\/threads\/([^/]+)\/post\/scheduled$/,
  )
  if (scheduled && req.method === "GET") {
    const id = decodeURIComponent(scheduled[1] ?? "")
    if (!id) return json({ error: "not found" }, 404)
    return json({ id, scheduled: pendingDeferredPost(db, agent.id, id) })
  }
  const status = url.pathname.match(/^\/api\/threads\/([^/]+)\/status$/)
  if (status && req.method === "GET") {
    const id = decodeURIComponent(status[1] ?? "")
    if (!id) return json({ error: "not found" }, 404)
    return threadStatus(id, db, agent)
  }
  const model = url.pathname.match(/^\/api\/threads\/([^/]+)\/model$/)
  if (model && (req.method === "GET" || req.method === "POST")) {
    const id = decodeURIComponent(model[1] ?? "")
    if (!id) return json({ error: "not found" }, 404)
    if (req.method === "POST" && reviewMember(db, agent.id, id))
      return json({ error: "Plugin review model is locked" }, 409)
    return req.method === "GET"
      ? getThreadModel(id, db, agent)
      : setThreadModelRoute(req, id, db, agent)
  }
  return json({ error: "not found" }, 404)
}

const RELAY_TOKEN_PREFIX = "obr_"
const RELAY_DEFAULT_TTL_MINUTES = 60
const RELAY_MAX_TTL_MINUTES = 1440
const RELAY_MAX_USES = 20

type RelayGrantRow = ReturnType<Db["threadRelayGrantById"]>

function relayGrantView(row: NonNullable<RelayGrantRow>) {
  return {
    id: row.id,
    targetSessionId: row.targetSessionId,
    remainingUses: row.remainingUses,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
  }
}

function boundedRelayInt(
  body: Record<string, unknown>,
  key: string,
  fallback: number,
  max: number,
): number | null {
  const raw = body[key]
  if (raw === undefined) return fallback
  if (typeof raw !== "number" || !Number.isInteger(raw)) return null
  return raw >= 1 && raw <= max ? raw : null
}

// A relay target is deliberately narrower than a manageable thread: one
// existing top-level ordinary desktop chat. Worker/cron/sandbox/subagent
// sessions already have their own delivery paths and never become targets.
export async function relayTargetError(
  db: Db,
  user: User,
  targetSessionId: string,
  distinguishUnavailable = false,
): Promise<Response | { base: string; headers: Record<string, string> }> {
  if (db.sandboxBySession?.(targetSessionId))
    return json({ error: "relay target must be an ordinary desktop chat" }, 400)
  const resolved = await opencodeBase(db, user)
  if ("error" in resolved) return resolved.error
  const res = await fetch(
    `${resolved.base}/session/${encodeURIComponent(targetSessionId)}`,
    { headers: resolved.headers, signal: AbortSignal.timeout(10_000) },
  ).catch(() => null)
  if (distinguishUnavailable && (!res || res.status >= 500))
    return json({ error: "desktop unavailable" }, 503)
  if (!res || !res.ok) return json({ error: "session not found" }, 404)
  const row = (await res.json().catch(() => null)) as {
    id?: unknown
    title?: unknown
    parentID?: unknown
  } | null
  if (!row || row.id !== targetSessionId || !wakeableSessionRow(row))
    return json({ error: "relay target must be an ordinary desktop chat" }, 400)
  return { base: resolved.base, headers: resolved.headers }
}

export async function handleThreadRelayGrants(
  req: Request,
  url: URL,
  db: Db,
  user: User,
): Promise<Response> {
  const revoke = url.pathname.match(/^\/api\/thread-relay-grants\/([^/]+)$/)
  if (revoke && req.method === "DELETE") {
    const id = decodeURIComponent(revoke[1] ?? "")
    const row = db.threadRelayGrantById(user.id, id)
    if (!row) return json({ error: "relay grant not found" }, 404)
    if (row.revokedAt === null)
      db.revokeThreadRelayGrant(user.id, id, Date.now())
    const revoked = db.threadRelayGrantById(user.id, id) ?? row
    return json(relayGrantView(revoked))
  }
  const target = url.pathname.match(/^\/api\/threads\/([^/]+)\/relay-grants$/)
  if (!target) return json({ error: "not found" }, 404)
  const targetSessionId = decodeURIComponent(target[1] ?? "")
  if (!targetSessionId) return json({ error: "not found" }, 404)
  if (req.method === "GET") {
    return json({
      grants: db
        .threadRelayGrants(user.id, targetSessionId)
        .map(relayGrantView),
    })
  }
  if (req.method !== "POST") return json({ error: "not found" }, 404)
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const ttlMinutes = boundedRelayInt(
    body,
    "ttlMinutes",
    RELAY_DEFAULT_TTL_MINUTES,
    RELAY_MAX_TTL_MINUTES,
  )
  const maxUses = boundedRelayInt(body, "maxUses", 1, RELAY_MAX_USES)
  if (ttlMinutes === null || maxUses === null)
    return json(
      {
        error: `ttlMinutes must be an integer from 1 to ${RELAY_MAX_TTL_MINUTES}, and maxUses an integer from 1 to ${RELAY_MAX_USES}`,
      },
      400,
    )
  const checked = await relayTargetError(db, user, targetSessionId)
  if (checked instanceof Response) return checked
  const now = Date.now()
  const token = `${RELAY_TOKEN_PREFIX}${randomToken()}`
  const row = {
    id: crypto.randomUUID(),
    userId: user.id,
    targetSessionId,
    tokenHash: sha256(token),
    remainingUses: maxUses,
    createdAt: now,
    expiresAt: now + ttlMinutes * 60_000,
    revokedAt: null,
    lastUsedAt: null,
  }
  db.createThreadRelayGrant(row)
  // The plaintext handle exists only in this response; list/get surfaces
  // expose metadata and never the token or its hash.
  return json({ ...relayGrantView(row), token }, 201)
}

export async function handleThreadRelay(
  req: Request,
  _url: URL,
  db: Db,
  agent: User,
): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const token = typeof body.token === "string" ? body.token.trim() : ""
  const message = typeof body.message === "string" ? body.message : ""
  if (!message.trim()) return json({ error: "message is required" }, 400)
  if (message.length > MESSAGE_LIMIT)
    return json(
      { error: `message is limited to ${MESSAGE_LIMIT} characters` },
      400,
    )
  const invalid = () => json({ error: "invalid or expired relay handle" }, 403)
  if (!token.startsWith(RELAY_TOKEN_PREFIX) || token.length > 200)
    return invalid()
  const grant = db.threadRelayGrantByHash(agent.id, sha256(token))
  if (!grant) return invalid()
  const dedupeId = parseDedupeId(body)
  const dedupeKey = dedupeId
    ? `${agent.id}:relay:${grant.id}:${dedupeId}`
    : null
  if (dedupeKey && (deliverySeen(dedupeKey) || (await waitInFlightDelivery(dedupeKey)))) {
    const current = db.threadRelayGrantById(agent.id, grant.id) ?? grant
    return json({
      targetSessionId: grant.targetSessionId,
      delivered: true,
      deduplicated: true,
      remainingUses: current.remainingUses,
    })
  }
  const checked = await relayTargetError(db, agent, grant.targetSessionId)
  if (checked instanceof Response) return checked
  const target = grant.targetSessionId
  if (waitingQuestion(db, agent.id, target)) {
    return json(
      {
        error:
          "This thread waits for the user's answer to an active question. Relay is refused until then.",
        code: "question_pending",
      },
      409,
    )
  }
  const claimed = db.claimThreadRelayGrant(agent.id, grant.id, Date.now())
  if (!claimed) return invalid()
  let resolveFlight!: (ok: boolean) => void
  if (dedupeKey) {
    inFlightDeliveries.set(
      dedupeKey,
      new Promise<boolean>((resolve) => {
        resolveFlight = resolve
      }),
    )
  }
  let ok = false
  try {
    return await withSessionSendLock(agent.id, target, async () => {
      if (waitingQuestion(db, agent.id, target)) {
        db.releaseThreadRelayGrant(agent.id, grant.id)
        return json(
          {
            error:
              "This thread waits for the user's answer to an active question. Relay is refused until then.",
            code: "question_pending",
          },
          409,
        )
      }
      const promptBody: Record<string, unknown> = {
        parts: [{ type: "text", text: `[voice relay] ${message}` }],
      }
      const binding = db.threadPersona(agent.id, target)
      let targetPersona: PersonaView | null = null
      try {
        targetPersona = binding
          ? resolvePersona(db, agent.id, binding.personaId)
          : null
      } catch {
        targetPersona = null
      }
      const line = await threadPromptSystem(db, agent.id, target, targetPersona)
      if (line) promptBody.system = line
      await applyModelChoice(
        db,
        agent.id,
        promptBody,
        threadModelChoice(db.threadModel(agent.id, target)),
      )
      const posted = await fetch(
        `${checked.base}/session/${encodeURIComponent(target)}/prompt_async`,
        {
          method: "POST",
          headers: checked.headers,
          body: JSON.stringify(promptBody),
          signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
        },
      ).catch(() => null)
      if (!posted || !posted.ok) {
        if (posted) db.releaseThreadRelayGrant(agent.id, grant.id)
        return json({ error: "relay delivery failed" }, 502)
      }
      ok = true
      if (dedupeKey) deliveryMark(dedupeKey)
      return json({
        targetSessionId: target,
        delivered: true,
        remainingUses: claimed.remainingUses,
      })
    })
  } finally {
    if (dedupeKey) {
      inFlightDeliveries.delete(dedupeKey)
      resolveFlight(ok)
    }
  }
}

/** The one opencode passthrough the agent's LLM token may use: reading a
 * managed thread's messages for `ob-thread read` and `ob-thread activity`. */
export function isOpencodeReadRequest(
  pathname: string,
  method: string,
): boolean {
  return (
    method === "GET" &&
    /^\/api\/opencode\/session\/[^/]+\/message$/.test(pathname)
  )
}

// `ob-thread read` on the agent token: the same manageable scope as
// wait/post/stop, trimmed like the dashboard's message-list route so the
// CLI's jq sees the identical shape across both auth paths.
export async function handleOpencodeRead(
  req: Request,
  url: URL,
  db: Db,
  agent: User,
): Promise<Response> {
  const ref = url.pathname.match(/^\/api\/opencode\/session\/([^/]+)\/message$/)
  if (!ref || req.method !== "GET") return json({ error: "not found" }, 404)
  const id = decodeURIComponent(ref[1] ?? "")
  if (!id) return json({ error: "not found" }, 404)
  const resolved = await opencodeBaseForSession(db, agent, id)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved
  const allowed = await manageableThread(id, base, headers, db, agent)
  if (!("session" in allowed)) return allowed
  const upstream = await fetch(
    `${base}/session/${encodeURIComponent(id)}/message`,
    { headers, signal: AbortSignal.timeout(30_000) },
  ).catch(() => null)
  if (!upstream || !upstream.ok)
    return json({ error: "message list failed" }, 502)
  const parsed: unknown = await upstream.json().catch(() => null)
  if (!Array.isArray(parsed)) return json({ error: "message list failed" }, 502)
  // `?view=activity` (ob-thread activity, #200/#201): the compact tool
  // tail of the newest `limit` messages instead of the transcript — the
  // bounded answer for a teammate whose recent work is all tool calls.
  // Only this one view exists; any other name is a 400 rather than a
  // silent fall-through to the full list this view exists to avoid.
  const view = url.searchParams.get("view")
  if (view !== null) {
    if (view !== "activity")
      return json(
        { error: "unknown message view", code: "message_view_unknown" },
        400,
      )
    return json(
      threadActivity(parsed, parseActivityLimit(url.searchParams.get("limit"))),
    )
  }
  // Same optional paging as the dashboard route (?limit/&before; see
  // messages-page.ts). No params keeps the plain array `ob-thread read`
  // and its jq pipeline are built on.
  const pageQuery = parseMessagePageQuery(url.searchParams)
  if (!pageQuery) return json(trimDashboardMessages(parsed))
  const page = pageMessages(parsed, pageQuery)
  if (!page)
    return json(
      { error: "unknown before cursor", code: "message_cursor_unknown" },
      400,
    )
  return json({ ...page, messages: trimDashboardMessages(page.messages) })
}

// Runs after opencode confirms a session deletion: drops the control-plane
// rows and side effects tied to that thread. Shared by the dashboard's
// cookie route (server.ts) and the agent's DELETE /api/threads.
export async function cleanupDeletedThread(
  db: Db,
  userId: string,
  sessionId: string,
): Promise<void> {
  secretRequests.clear(userId, sessionId)
  passwordRequests.clear(userId, sessionId)
  sessionBusyTracker.clearSession(userId, sessionId)
  // A branch gives back what it inherited before anything of it is dropped
  // (the queue and the watches go a few lines below).
  await releaseBranchDelegations(db, userId, sessionId).catch(() => {})
  // A sandbox thread's delete destroys its container too (idempotent).
  await destroySandboxBySession(db, userId, sessionId).catch(() => {})
  db.clearThreadPersona(userId, sessionId)
  db.clearThreadModel(userId, sessionId)
  db.clearThreadVikingProject?.(userId, sessionId)
  db.clearThreadQueue(userId, sessionId)
  db.clearThreadQuestions(userId, sessionId)
  forgetCreatorThread(db, userId, sessionId)
  db.clearThreadTitle(userId, sessionId)
  db.clearThreadDir(userId, sessionId)
  clearThreadNotifyRule(db, userId, sessionId)
  // The split lineage of a deleted branch goes with it; rows naming it as a
  // source stay, since the branches below it were still forked from it.
  db.clearThreadFork?.(userId, sessionId)
  db.clearCouncilMember(userId, sessionId)
  db.deleteDelegationWatches(userId, sessionId)
  db.deleteDelegationWatchesByCreator(userId, sessionId)
  db.deleteThreadRelayGrantsForTarget?.(userId, sessionId)
  // A deferred relaunch aimed at a session that no longer exists must never
  // fire: closing the council or deleting the member cancels it.
  clearDeferredPosts(db, userId, sessionId)
  markGuardActiveThreadDeleted(db, userId, sessionId)
  deleteSessionMedia(db, userId, sessionId)
  db.clearThreadScreenOutcome?.(userId, sessionId)
  await stopThreadScreen(db, userId, sessionId)
}

type ResolvedOpencode =
  | { error: Response }
  | { base: string; headers: Record<string, string>; sandboxId?: string }

/** Session-aware daemon resolution: a sandbox session routes to its own
 * container daemon, never sideways into the desktop (spec §7 — an
 * unknown/dead sandbox fails closed instead of falling back). */
async function opencodeBaseForSession(
  db: Db,
  agent: User,
  sessionId: string,
): Promise<ResolvedOpencode> {
  const row = db.sandboxBySession?.(sessionId) ?? null
  if (row) {
    if (row.userId !== agent.id)
      return { error: json({ error: "session not found" }, 404) }
    const daemon = await sandboxDaemon(db, agent.id, sessionId)
    if (!daemon)
      return {
        error: json(
          { error: "sandbox is not running", code: "sandbox_gone" },
          410,
        ),
      }
    return { base: daemon.base, headers: daemon.headers, sandboxId: row.id }
  }
  return opencodeBase(db, agent)
}

async function opencodeBase(db: Db, agent: User): Promise<ResolvedOpencode> {
  const resolved = await resolveDesktopDaemon(db, agent)
  if (resolved.ready) return { base: resolved.base, headers: resolved.headers }
  return {
    error: json(
      {
        error: resolved.error,
        ...(resolved.desktop
          ? { state: "desktop_down", desktop: resolved.desktop }
          : {}),
      },
      resolved.status,
    ),
  }
}

async function startSandboxThread(
  db: Db,
  agent: User,
  hub: EventHub | undefined,
  args: {
    body: Record<string, unknown>
    title: string
    message: string
    visible: boolean
    persona: PersonaMatch | null
    modelChoice: ThreadModelChoice | null
    allowDraftConsume?: boolean
  },
) {
  const { body, title, message, visible, persona, modelChoice, allowDraftConsume } = args
  const resolvedProfile = resolveSandboxProfileRef(db, agent.id, body.sandbox)
  if ("error" in resolvedProfile)
    return json({ error: resolvedProfile.error }, 400)
  const profile = narrowProfileWithPersona(
    resolvedProfile.profile,
    persona?.persona ?? null,
  )
  const copyIn = parseSandboxCopyIn(body.copyIn)
  if ("error" in copyIn) return json({ error: copyIn.error }, 400)
  if (modelChoice?.effort)
    return json(
      { error: "sandbox threads do not take a reasoning effort" },
      400,
    )
  // Effective model: explicit launch pick > profile default > chat. A
  // provider/model pick is brokered keylessly through the vault and is
  // validated now so a missing key fails the launch, not the first turn.
  const wantedRef = modelChoice?.modelID
    ? modelChoice.providerID &&
      modelChoice.providerID !== SANDBOX_BROKER_PROVIDER
      ? `${modelChoice.providerID}/${modelChoice.modelID}`
      : modelChoice.modelID
    : profile.model
  const validatedModel = validateSandboxModel(db, agent.id, wantedRef)
  if ("error" in validatedModel)
    return json({ error: validatedModel.error }, 400)
  profile.model = validatedModel.model
  const modelRef = parseSandboxModelRef(validatedModel.model) ?? {
    kind: "instance" as const,
    id: "chat" as const,
  }
  const configModelKey = sandboxModelKey(modelRef)
  const effectiveTitle = visible ? title : hiddenThreadTitle(title)
  let launched: Awaited<ReturnType<typeof launchSandbox>>
  try {
    launched = await launchSandbox(db, agent, {
      profile,
      profileId: resolvedProfile.profileId,
      title: effectiveTitle,
      copyIn: copyIn.paths,
      hub,
    })
  } catch (error) {
    if (error instanceof HttpError)
      return json(
        { error: error.message, ...(error.code ? { code: error.code } : {}) },
        error.status,
      )
    return json(
      {
        error: error instanceof Error ? error.message : "sandbox launch failed",
      },
      502,
    )
  }
  const { sessionId } = launched
  const personaView = persona?.persona ?? null
  if (personaView) db.setThreadPersona(agent.id, sessionId, personaView.id)
  db.setThreadModel({
    userId: agent.id,
    sessionId,
    providerId: SANDBOX_BROKER_PROVIDER,
    modelId: configModelKey,
    effort: null,
  })
  let warning: string | null = null
  if (message) {
    const promptBody: Record<string, unknown> = {
      parts: [{ type: "text", text: message }],
      agent: "sandbox",
      model: {
        providerID: SANDBOX_BROKER_PROVIDER,
        modelID: configModelKey,
      },
    }
    if (personaView?.instruction && profile.instruction)
      promptBody.system = personaView.instruction
    const posted = await fetch(
      `${launched.base}/session/${encodeURIComponent(sessionId)}/prompt_async`,
      {
        method: "POST",
        headers: launched.headers,
        body: JSON.stringify(promptBody),
        signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      },
    ).catch(() => null)
    if (!posted || !posted.ok)
      warning = "sandbox thread created but the first message failed to post"
  }
  if (allowDraftConsume) consumeThreadDraft(db, agent.id, body.draftId, hub)
  hub?.emit(agent.id, { type: "threads.changed" })
  const result: Record<string, unknown> = {
    id: sessionId,
    title: effectiveTitle,
    display: visible,
    sandbox: {
      id: launched.row.id,
      profile: profile.name,
      expiresAt: launched.row.expiresAt,
      mcp: launched.mcp.included,
      mcpSkipped: launched.mcp.skipped,
      skillsSkipped: launched.skillsSkipped,
    },
  }
  if (personaView && persona && "matched" in persona)
    result.persona = {
      id: personaView.id,
      name: personaView.name,
      matched: persona.matched,
    }
  if (warning) result.warning = warning
  return json(result, 201)
}

async function startThread(
  req: Request,
  db: Db,
  agent: User,
  hub?: EventHub,
  opts?: { allowDraftConsume?: boolean },
) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const title = sanitizeThreadTitle(body.title)
  if (title === null) return json({ error: "title must be a string" }, 400)
  const reserved = threadTitleError(title)
  if (reserved) return json({ error: reserved }, 400)
  if (body.display !== undefined && typeof body.display !== "boolean")
    return json({ error: "display must be a boolean" }, 400)
  const display = body.display === true
  if (body.dir !== undefined && typeof body.dir !== "string")
    return json({ error: "dir must be a string" }, 400)
  const dirName =
    typeof body.dir === "string" ? sanitizeDirName(body.dir) || null : null
  if (dirName && body.display === false)
    return json({ error: "dir requires a visible thread" }, 400)
  const visible = display || Boolean(dirName)
  // Council-first policy: agent-started work runs as council members so the
  // dashboard thread list stays the user's own conversations and every
  // delegation is watchable (and closable) as one team. `standalone: true`
  // is the explicit bypass, reserved for a separate thread the user asked
  // for; the check itself runs below, after the sandbox dispatch.
  if (body.standalone !== undefined && typeof body.standalone !== "boolean")
    return json({ error: "standalone must be a boolean" }, 400)
  const standalone = body.standalone === true
  // Council members are always hidden worker: threads — the council viewer is
  // their dashboard surface, so the main thread list stays clean.
  if (body.council !== undefined && typeof body.council !== "string")
    return json({ error: "council must be a string" }, 400)
  const councilRaw = typeof body.council === "string" ? body.council.trim() : ""
  const councilName = sanitizeCouncilName(body.council) ?? ""
  if (councilName === null)
    return json({ error: "council must be a string" }, 400)
  if (councilRaw && !councilName)
    return json({ error: "council name must include letters or digits" }, 400)
  if (councilName && body.display === true)
    return json(
      { error: "council members are hidden; display cannot be combined" },
      400,
    )
  if (councilName && dirName)
    return json({ error: "dir cannot be combined with council" }, 400)
  if (standalone && councilName)
    return json({ error: "standalone cannot be combined with council" }, 400)
  if (body.role !== undefined && typeof body.role !== "string")
    return json({ error: "role must be a string" }, 400)
  const role = typeof body.role === "string" ? sanitizeRole(body.role) : ""
  if (role === null) return json({ error: "role must be a string" }, 400)
  // steps:"unlimited" binds the session to the no-step-cap agent variant —
  // long council members and background jobs that would outlive the step cap.
  if (body.steps !== undefined && body.steps !== "unlimited")
    return json({ error: 'steps must be "unlimited" or omitted' }, 400)
  const threadAgent = body.steps === "unlimited" ? UNLIMITED_STEPS_AGENT : null
  // Per-thread model/effort pick — one per council member, so a council can
  // mix a cheap researcher with a deep-reasoning reviewer.
  const parsedChoice = parseThreadModelChoice(body)
  if ("error" in parsedChoice) return json({ error: parsedChoice.error }, 400)
  const modelChoice = parsedChoice.choice
  const effectiveVisible = visible && !councilName
  if (body.message !== undefined && typeof body.message !== "string")
    return json({ error: "message must be a string" }, 400)
  const message = body.message ?? ""
  if (message.length > MESSAGE_LIMIT)
    return json(
      { error: `message is limited to ${MESSAGE_LIMIT} characters` },
      400,
    )
  if (body.persona !== undefined && typeof body.persona !== "string")
    return json({ error: "persona must be a string" }, 400)
  const personaQuery =
    typeof body.persona === "string" ? body.persona.trim() : ""
  let persona: PersonaMatch | null = null
  if (personaQuery) {
    const match = findPersona(db, agent.id, personaQuery)
    if (!match.persona)
      return json(
        {
          error: `unknown persona "${personaQuery}"`,
          suggestions: match.suggestions,
        },
        400,
      )
    persona = match
  }
  if (body.from !== undefined && typeof body.from !== "string")
    return json({ error: "from must be a string" }, 400)
  const fromRaw = typeof body.from === "string" ? body.from.trim() : ""
  if (body.noWake !== undefined && typeof body.noWake !== "boolean")
    return json({ error: "noWake must be a boolean" }, 400)
  const noWake = body.noWake === true
  if (noWake && (!standalone || fromRaw))
    return json({ error: "noWake requires standalone without from" }, 400)
  if (
    body.callerSessionId !== undefined &&
    typeof body.callerSessionId !== "string"
  )
    return json({ error: "callerSessionId must be a string" }, 400)
  const callerSessionId =
    typeof body.callerSessionId === "string" ? body.callerSessionId.trim() : ""

  // Sandbox threads run on their own ephemeral container, not the
  // desktop: separate launch path (docs/sandbox-threads-spec.md).
  if (body.sandbox !== undefined) {
    if (councilName)
      return json({ error: "sandbox cannot be combined with council" }, 400)
    if (standalone)
      return json({ error: "standalone cannot be combined with sandbox" }, 400)
    if (dirName)
      return json({ error: "sandbox cannot be combined with dir" }, 400)
    if (fromRaw)
      return json(
        { error: "sandbox threads do not take delegation wakes (from)" },
        400,
      )
    if (threadAgent)
      return json(
        { error: "the sandbox profile sets the step limit, not steps" },
        400,
      )
    return startSandboxThread(db, agent, hub, {
      body,
      title,
      message: typeof message === "string" ? message : "",
      visible: effectiveVisible,
      persona,
      modelChoice,
      allowDraftConsume: opts?.allowDraftConsume,
    })
  }

  if (!councilName && !standalone)
    return json(
      {
        error:
          "agent-started work must run in a council: pass council (ob-thread start --council <name>; a one-member council is fine), or standalone: true only when the user explicitly asked for a separate thread",
      },
      400,
    )

  const resolved = await opencodeBase(db, agent)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved

  // Refuse a provably wrong model/effort before creating anything, so the
  // caller fixes the flag instead of getting a thread whose first prompt
  // can never run. Brokered Codex picks require verified account access.
  const modelError = await validateModelChoice(db, agent.id, modelChoice)
  if (modelError) return json({ error: modelError }, 400)

  // Delegation wake-up: councils and persona teammates re-prompt the
  // coordinating thread when they finish. The creator is the caller's own
  // session (`from`) or, unprovided, the one busy chat on the desktop.
  // An explicit --from is an explicit wake request (#77): it arms (and is
  // acknowledged) even for the Assistant, which otherwise skips inference.
  const watchesDelegation =
    Boolean(councilName) ||
    Boolean(persona && persona.persona.id !== ASSISTANT_ID) ||
    Boolean(fromRaw)
  const delegation = watchesDelegation && !noWake
    ? await resolveDelegationCreator(base, headers, fromRaw, {
        callerSessionId,
        db,
        userId: agent.id,
      })
    : { creator: null, warning: null }

  // Model inheritance: a delegated member with no explicit --model runs the
  // coordinating thread's own pick, not the desktop default. Members used
  // to start on the default provider even when the parent thread ran
  // another — and died idle on that provider's exhausted quota while the
  // parent's provider had room. An inherited pick that no longer validates
  // (provider since disconnected) drops to the default instead of failing
  // the delegation.
  let effectiveChoice: ThreadModelChoice | null = modelChoice
  let modelInherited = false
  if (!effectiveChoice && delegation.creator) {
    const parent = db.threadModel?.(agent.id, delegation.creator) ?? null
    if (parent && (parent.providerId || parent.modelId || parent.effort)) {
      const inherited: ThreadModelChoice = {
        providerID: parent.providerId,
        modelID: parent.modelId,
        effort: parent.effort,
      }
      const invalid = await validateModelChoice(db, agent.id, inherited)
      if (invalid && inherited.providerID?.startsWith("obp-"))
        return Response.json({ error: invalid }, { status: 409 })
      if (!invalid) {
        effectiveChoice = inherited
        modelInherited = true
      }
    }
  }

  // An absent or invalid inherited pick falls back to the desktop. Its
  // saved model may have left the account catalog since it was selected.
  if (!effectiveChoice) {
    const desktop = db.desktop(agent.id)
    if (
      desktop?.selectedProvider === "openai" &&
      desktop.selectedModel &&
      openaiOauthBrokerActive(db)
    ) {
      const error = await validateModelChoice(db, agent.id, {
        providerID: "openai",
        modelID: desktop.selectedModel,
        effort: null,
      })
      if (error) return json({ error }, 400)
    }
  }
  const effectiveTitle = effectiveVisible ? title : hiddenThreadTitle(title)
  // Overlap guard (best effort): two workers with the same title on the same
  // files corrupt each other's edits, and nothing else warns about it. Never
  // blocks — the coordinator decides.
  const overlapWarning = effectiveVisible
    ? null
    : await hiddenStartWarning(base, headers, effectiveTitle)
  if (councilName) {
    const existingCouncil = db.councilByName(agent.id, councilName)
    if (existingCouncil?.id.startsWith("plugin-review:"))
      return json(
        {
          error:
            "plugin review council membership is control-managed; use ob-plugin council finish DIR --resume instead",
          code: "review_council_managed",
        },
        409,
      )
  }
  const ruleset = await personaScope(db, agent.id, persona?.persona ?? null)
  let sessionId: string
  try {
    sessionId = await createSession(
      base,
      headers,
      effectiveTitle,
      undefined,
      ruleset,
      threadAgent,
    )
  } catch (error) {
    return json(
      {
        error: error instanceof Error ? error.message : "session create failed",
      },
      502,
    )
  }
  let warning: string | null = null
  let dir: ThreadDirView | null = null
  let council: CouncilView | null = null
  if (dirName) {
    dir = findOrCreateThreadDir(db, agent.id, dirName)
    db.setThreadDir(agent.id, sessionId, dir.id)
  }
  if (councilName) {
    council = findOrCreateCouncil(db, agent.id, councilName)
    db.setCouncilMember({
      councilId: council.id,
      userId: agent.id,
      sessionId,
      role,
      briefAt: message.trim() ? Date.now() : 0,
      createdAt: Date.now(),
    })
  }
  if (persona) db.setThreadPersona(agent.id, sessionId, persona.persona.id)
  // The binding is stored here, not only on the opencode session: prompts
  // pick their agent off the request body, so the control plane is the one
  // place that can keep re-applying it (#168).
  if (effectiveChoice || threadAgent)
    db.setThreadModel({
      userId: agent.id,
      sessionId,
      providerId: effectiveChoice?.providerID ?? null,
      modelId: effectiveChoice?.modelID ?? null,
      effort: effectiveChoice?.effort ?? null,
      ...(threadAgent ? { agent: threadAgent } : {}),
    })
  if (delegation.creator) {
    recordDelegation(
      db,
      agent.id,
      councilName ? "council" : "persona",
      delegation.creator,
      sessionId,
      council?.id ?? null,
    )
  }
  if (message) {
    const promptBody: Record<string, unknown> = {
      parts: [{ type: "text", text: message }],
    }
    // The session-level agent is not what a prompt runs on (see
    // UNLIMITED_STEPS_AGENT): the first prompt carries the binding itself,
    // or an unlimited start was capped from its very first turn.
    if (threadAgent) promptBody.agent = threadAgent
    const line = await threadPromptSystem(
      db,
      agent.id,
      sessionId,
      persona?.persona ?? null,
    )
    if (line) promptBody.system = line
    await applyModelChoice(db, agent.id, promptBody, effectiveChoice)
    const posted = await fetch(
      `${base}/session/${encodeURIComponent(sessionId)}/prompt_async`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(promptBody),
        signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      },
    ).catch(() => null)
    if (!posted || !posted.ok)
      warning = "thread created but the first message failed to post"
  }
  const result: Record<string, unknown> = {
    id: sessionId,
    title: effectiveTitle,
    display: effectiveVisible,
  }
  if (persona) {
    const personaInfo: Record<string, unknown> = {
      id: persona.persona.id,
      name: persona.persona.name,
      matched: persona.matched,
    }
    if (persona.persona.builtin) {
      // Built-ins have a live base, not a stored list — report the default
      // plus the user's additions (or a block-all). The Assistant's skill
      // base is every skill; the others keep the seed default.
      personaInfo.skills = persona.persona.skillsNone
        ? { blocked: true }
        : builtinLoadsAllSkills(persona.persona)
          ? { all: true }
          : {
              seedDefault: true,
              extra: (persona.persona.skillsExtra ?? []).length,
            }
      personaInfo.mcp = persona.persona.mcpNone
        ? { blocked: true }
        : { seedDefault: true, extra: (persona.persona.mcpExtra ?? []).length }
    } else {
      const allowed = persona.persona.skillsEffective
      if (allowed)
        personaInfo.skills = {
          allowed: allowed.length,
          blocked: allowed.length === 0,
        }
      const mcpAllowed = persona.persona.mcpEffective
      if (mcpAllowed)
        personaInfo.mcp = {
          allowed: mcpAllowed.length,
          blocked: mcpAllowed.length === 0,
        }
    }
    result.persona = personaInfo
  }
  if (dir) result.dir = dir
  if (council) result.council = council
  if (standalone) result.standalone = true
  if (effectiveChoice?.providerID && effectiveChoice.modelID)
    result.model = `${effectiveChoice.providerID}/${effectiveChoice.modelID}`
  if (effectiveChoice?.effort) result.effort = effectiveChoice.effort
  if (threadAgent) result.steps = "unlimited"
  if (modelInherited) result.modelInherited = true
  if (watchesDelegation || noWake)
    result.wake = {
      armed: Boolean(delegation.creator),
      creator: delegation.creator,
    }
  warning = warning ?? delegation.warning
  if (warning) result.warning = warning
  if (overlapWarning)
    result.warning = result.warning
      ? `${result.warning}; ${overlapWarning}`
      : overlapWarning
  return json(result, 201)
}

// One opencode round trip for a hidden start, best effort (null on any
// failure). A same-titled busy worker gets the specific warning; otherwise
// any busy worker threads are named — every worker shares this desktop's
// filesystem, and parallel members writing one tree silently overwrote
// each other often enough that the coordinator should hear who else is
// live before launching more of them.
async function hiddenStartWarning(
  base: string,
  headers: Record<string, string>,
  effectiveTitle: string,
): Promise<string | null> {
  try {
    const [sessionsRes, statusRes] = await Promise.all([
      fetch(`${base}/session`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null),
      fetch(`${base}/session/status`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null),
    ])
    if (!sessionsRes?.ok) return null
    const sessions = (await sessionsRes.json().catch(() => null)) as
      | { id?: unknown; title?: unknown; parentID?: unknown }[]
      | null
    const statusMap = (await statusRes?.json().catch(() => null)) as Record<
      string,
      { type?: unknown } | undefined
    > | null
    if (!Array.isArray(sessions) || !statusMap) return null
    const busy = (item: { id?: unknown }) =>
      typeof item.id === "string" &&
      statusMap[item.id as string]?.type !== undefined &&
      statusMap[item.id as string]?.type !== "idle"
    const match = sessions.find(
      (item) => !item.parentID && item.title === effectiveTitle && busy(item),
    )
    if (match && typeof match.id === "string")
      return `another worker with this title is already running (${match.id}) — parallel briefs on the same files can corrupt each other's edits`
    const others = sessions.filter(
      (item) =>
        !item.parentID &&
        typeof item.title === "string" &&
        item.title.startsWith(WORKER_TITLE_PREFIX) &&
        busy(item),
    )
    if (others.length === 0) return null
    const titles = others
      .slice(0, 4)
      .map((item) => String(item.title).replace(/^worker:/, ""))
      .join(", ")
    const more = others.length > 4 ? ` and ${others.length - 4} more` : ""
    return `${others.length} other worker thread${others.length === 1 ? " is" : "s are"} running on this shared filesystem right now (${titles}${more}) — parallel members must own separate trees/files or their writes can overwrite each other`
  } catch {
    return null
  }
}

async function listThreads(db: Db, agent: User) {
  // Sandbox sessions live on their own daemons; they list even while the
  // desktop sleeps.
  const sandboxThreads: Record<string, unknown>[] = []
  for (const row of db.liveSandboxes?.(agent.id) ?? []) {
    if (!row.sessionId) continue
    const daemon = await sandboxDaemon(db, agent.id, row.sessionId)
    let title = row.id
    if (daemon) {
      const res = await fetch(
        `${daemon.base}/session/${encodeURIComponent(row.sessionId)}`,
        { headers: daemon.headers, signal: AbortSignal.timeout(5_000) },
      ).catch(() => null)
      const info = (await res?.json().catch(() => null)) as {
        title?: unknown
      } | null
      if (typeof info?.title === "string") title = info.title
    }
    sandboxThreads.push({
      id: row.sessionId,
      title,
      sandbox: { id: row.id, expiresAt: row.expiresAt },
    })
  }
  const resolved = await opencodeBase(db, agent)
  if ("error" in resolved) {
    if (sandboxThreads.length > 0) return json({ threads: sandboxThreads })
    return resolved.error
  }
  const { base, headers } = resolved
  const res = await fetch(`${base}/session`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!res || !res.ok) return json({ error: "session list failed" }, 502)
  const body = (await res.json().catch(() => null)) as unknown
  if (!Array.isArray(body)) return json({ error: "session list failed" }, 502)
  const threads = body
    .filter((item) => {
      const row = item as { title?: unknown; parentID?: unknown }
      return (
        !row.parentID &&
        typeof row?.title === "string" &&
        row.title.startsWith(WORKER_TITLE_PREFIX)
      )
    })
    .map((item) => {
      const row = item as { id?: unknown; title?: unknown }
      const thread: Record<string, unknown> = { id: row.id, title: row.title }
      // Delegated workers can discover their coordinator here (#62).
      if (typeof row.id === "string") {
        const creator = delegationCreatorOf(db, agent.id, row.id)
        if (creator) thread.creatorSessionId = creator
      }
      return thread
    })
  return json({ threads: [...threads, ...sandboxThreads] })
}

// Deletes hidden agent threads in bulk. Only top-level worker:-titled
// sessions are deletable — the same set listThreads returns — so the agent
// can never touch the user's visible threads or cron jobs. Everything else
// comes back skipped with a reason.
async function deleteThreads(
  req: Request,
  db: Db,
  agent: User,
  hub?: EventHub,
) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const raw = body.ids
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string"))
    return json({ error: "ids must be an array of strings" }, 400)
  const ids = [...new Set(raw as string[])].filter((id) => id.trim())
  if (ids.length === 0) return json({ error: "ids must not be empty" }, 400)
  if (ids.length > DELETE_LIMIT)
    return json({ error: `ids is limited to ${DELETE_LIMIT} per request` }, 400)

  // Sandbox ids destroy their container; they never touch the desktop.
  const deletedEarly: string[] = []
  const desktopIds: string[] = []
  for (const id of ids) {
    if (await destroySandboxBySession(db, agent.id, id, hub)) {
      await cleanupDeletedThread(db, agent.id, id).catch(() => {})
      deletedEarly.push(id)
    } else {
      desktopIds.push(id)
    }
  }
  if (desktopIds.length === 0)
    return json({ deleted: deletedEarly, skipped: [] })

  const resolved = await opencodeBase(db, agent)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved
  const res = await fetch(`${base}/session`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!res || !res.ok) return json({ error: "session list failed" }, 502)
  const sessions = (await res.json().catch(() => null)) as unknown
  if (!Array.isArray(sessions))
    return json({ error: "session list failed" }, 502)
  const deletable = new Set(
    sessions
      .filter((item) => {
        const row = item as { title?: unknown; parentID?: unknown }
        return (
          !row.parentID &&
          typeof row?.title === "string" &&
          row.title.startsWith(WORKER_TITLE_PREFIX)
        )
      })
      .map((item) => (item as { id?: unknown }).id)
      .filter((id): id is string => typeof id === "string"),
  )
  const deleted: string[] = [...deletedEarly]
  const skipped: { id: string; reason: string }[] = []
  for (const id of desktopIds) {
    if (reviewMember(db, agent.id, id)) {
      skipped.push({
        id,
        reason:
          "plugin review member — run ob-plugin council finish DIR then ob-thread council close",
      })
      continue
    }
    if (!deletable.has(id)) {
      skipped.push({ id, reason: "not a hidden agent thread" })
      continue
    }
    const del = await fetch(`${base}/session/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (!del || !del.ok) {
      skipped.push({ id, reason: "delete failed" })
      continue
    }
    try {
      await cleanupDeletedThread(db, agent.id, id)
    } catch {
      // The thread is gone; leftover control-plane rows are harmless.
    }
    deleted.push(id)
  }
  return json({ deleted, skipped })
}

// A top-level session the coordinator may manage with stop/post: its own
// hidden worker: threads (the delete set) and persona-bound teammates.
// Plain user chats and cron-run: sessions stay out of reach — visible threads
// remain the user's to close, cron runs belong to the cron system.
async function manageableThread(
  id: string,
  base: string,
  headers: Record<string, string>,
  db: Db,
  agent: User,
): Promise<Response | { session: { id: string } }> {
  const res = await fetch(`${base}/session/${encodeURIComponent(id)}`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!res || !res.ok) return json({ error: "session not found" }, 404)
  const row = (await res.json().catch(() => null)) as {
    id?: unknown
    title?: unknown
    parentID?: unknown
  } | null
  if (!row || typeof row.id !== "string" || row.id !== id || row.parentID)
    return json({ error: "session not found" }, 404)
  const title = typeof row.title === "string" ? row.title : ""
  // A sandbox session is manageable by construction: the row proves the
  // caller owns the sandbox, and its daemon serves nothing else.
  const sandboxRow = db.sandboxBySession?.(id) ?? null
  if (sandboxRow?.userId === agent.id) return { session: { id } }
  if (!title.startsWith(WORKER_TITLE_PREFIX) && !db.threadPersona(agent.id, id))
    return json(
      { error: "only worker: or persona-bound threads can be managed" },
      403,
    )
  return { session: { id } }
}

// How long a prompt may sit with no status entry before it counts as never
// started rather than still starting. A queued prompt behind a busy turn
// keeps that turn's busy entry, so absence plus age means nothing is coming
// to run it (a lost prompt_async, an opencode restart mid-admission).
export { STARTING_GRACE_MS, turnStateFromMessages } from "./session-state"

export { lastActivityAt } from "./delegations"

// Reports whether a managed thread is still running a turn. `ob-thread wait`
// polls this to block on a teammate or council member without holding a raw
// sleep loop; the same manageable scope as stop/post applies. A dead desktop
// answers a definite `desktop_down` state (with OOM info) instead of a
// neutral error, so a silently OOM-killed council is visible in wait output.
// Every desktop receipt carries `stepCap` (#168): the cap the thread's
// prompts run under, which the start flag alone never proved — the binding
// now lives in the control plane.
async function threadStatus(id: string, db: Db, agent: User) {
  const sandboxRow = db.sandboxBySession?.(id) ?? null
  if (sandboxRow) {
    if (sandboxRow.userId !== agent.id)
      return json({ error: "session not found" }, 404)
    const resolved = await opencodeBaseForSession(db, agent, id)
    if ("error" in resolved)
      return json({ id, running: false, state: "sandbox_gone" })
    const { base, headers } = resolved
    const allowed = await manageableThread(id, base, headers, db, agent)
    if (!("session" in allowed)) return allowed
    const res = await fetch(`${base}/session/status`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (!res || !res.ok) return json({ error: "status failed" }, 502)
    const body = (await res.json().catch(() => null)) as Record<
      string,
      { type?: unknown } | undefined
    > | null
    const entry = body?.[id]
    if (!entry) return json({ id, running: false, state: "idle" })
    const state = typeof entry.type === "string" ? entry.type : "idle"
    return json({ id, running: state !== "idle", state })
  }
  // The sandbox profile sets its own step limit; only desktop threads run
  // under the user's cap.
  const stepCap = statusStepCap(db, agent.id, id)
  const resolved = await resolveDesktopDaemon(db, agent)
  if (!resolved.ready) {
    if (resolved.desktop)
      return json({
        id,
        running: false,
        state: "desktop_down",
        desktop: resolved.desktop,
        ...stepCap,
      })
    return json({ error: resolved.error }, resolved.status)
  }
  const { base, headers } = resolved
  const allowed = await manageableThread(id, base, headers, db, agent)
  if (!("session" in allowed)) return allowed
  const [statusMap, list] = await Promise.all([
    fetchSessionStatusMap(base, headers),
    fetch(`${base}/session/${encodeURIComponent(id)}/message`, {
      headers,
      signal: AbortSignal.timeout(6_000),
    }).catch(() => null),
  ])
  const messages = list?.ok ? await list.json().catch(() => null) : null
  const member = db.councilMemberBySession?.(agent.id, id)
  const observed = sessionObservation(
    statusMap,
    id,
    messages,
    member && db.postJobsForTarget?.(agent.id, id).length
      ? 0
      : (member?.briefAt ?? member?.createdAt),
    councilResumeCommand(db, agent.id, member?.councilId),
  )
  if (observed.state === "never_started")
    return json({ id, ...observed, ...stepCap })
  if (observed.state === "unknown")
    return json({
      id,
      running: null,
      state: "unknown",
      statusVerified: statusMap !== null,
      statusError: statusMap
        ? "message list unavailable"
        : "session/status unavailable and no completed newest turn could be verified",
      ...stepCap,
    })
  if (!statusMap?.[id] || statusMap[id]?.type === "idle") {
    // Absence from the status map is ambiguous: a just-created session has
    // not registered a turn yet, but opencode also drops the entry once a
    // turn ends (and loses the whole map on restart) — reading every absent
    // entry as "starting" stranded finished teammates there forever. A map
    // that keeps explicit `{ type: "idle" }` entries gets the exact same
    // stalled/error/step-cap/owned-process enrichment.
    if (list?.status === 404) return json({ error: "session not found" }, 404)
    const derived = observed.state
    if (derived === "starting")
      return json({ id, running: true, state: "starting", ...stepCap })
    const body: Record<string, unknown> = {
      id,
      running: false,
      state: derived,
      ...stepCap,
    }
    const creator = delegationCreatorOf(db, agent.id, id)
    if (creator) body.creatorSessionId = creator
    // Idle, but owed an answer by the user: its request is what it waits on,
    // and that answer resumes it — a finished turn is not a finished member.
    const waiting = waitingQuestion(db, agent.id, id)
    if (waiting)
      body.waitingForUser = { id: waiting.id, title: waiting.spec.title }
    // A turn that ended on a provider limit reads as plain idle otherwise,
    // and the coordinator cannot tell finished from quota-stalled (#65).
    const end = lastTurnEnd(messages)
    const interrupted = end.state === "error" || end.state === "cut"
    if (interrupted) {
      // `idle` + lastError still reads as "finished" to a coordinator
      // skimming wait output: a turn that died on a provider auth 401
      // never ran at all (#118). State carries the verdict, not just the
      // detail field — same stalled semantics as council status.
      if (derived === "idle") body.state = "stalled"
      if (end.detail) body.lastError = end.detail
      body.providerLimit = PROVIDER_LIMIT.test(end.detail)
      body.resetAt = providerResetAt(end.detail)
    }
    // A capped turn ends on opencode's forced text-only step and reads as a
    // clean `done`; the one measurable trace is the turn's step count
    // reaching the cap (stepLimitReached). Reported beside the verdict,
    // never folded into it.
    const limit = stepLimitReached({
      messages,
      ranAgent: turnAgent(messages),
      storedAgent: storedThreadAgent(threadModelRow(db, agent.id, id)),
      cap: userStepCap(db, agent.id),
    })
    if (limit) {
      body.stepCapReached = true
      body.steps = limit.steps
    }
    // A stalled or step-cut member may still own registered jobs whose
    // receipts nobody will collect (#168): name them when the desktop
    // answers, and say nothing when it does not.
    if (body.state === "stalled" || limit) {
      const resume = reviewResumeCommand(db, agent.id, id)
      // A watchdog stop may also be followed by a capped wrap-up.
      const activity = lastActivityAt(messages)
      const stop = stopSourceFor(db, agent.id, id, end, activity)
      if (interrupted || stop.source === "watchdog") {
        if (activity !== null) body.lastActivityAt = activity
        body.stopSource = stop.source
        if (stop.source !== "unknown") body.stopDetail = stop.detail
        if (stop.findingId) body.watchdogFindingId = stop.findingId
        if (stop.stopKind) body.stopKind = stop.stopKind
      }
      if (resume && stop.source !== "watchdog")
        body.relaunch = councilResumeLine(resume)
      const report = await ownedProcessReport(agent.id, id)
      if (report) {
        body.processes = report.owned
        if (report.unattributed > 0)
          body.unattributedProcesses = report.unattributed
      }
    }
    return json(body)
  }
  const state = observed.state
  // A session still listed as idle (a map that keeps idle entries) gets the
  // same verdict as one dropped from it.
  const waiting = state === "idle" ? waitingQuestion(db, agent.id, id) : null
  return json({
    id,
    running: state !== "idle",
    state,
    ...(waiting
      ? { waitingForUser: { id: waiting.id, title: waiting.spec.title } }
      : {}),
    ...stepCap,
  })
}

async function stopThread(id: string, db: Db, agent: User) {
  const resolved = await opencodeBaseForSession(db, agent, id)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved
  const allowed = await manageableThread(id, base, headers, db, agent)
  if (!("session" in allowed)) return allowed
  pauseDeliveryForMessage(db,agent.id,id,Date.now())
  const abort = await fetch(`${base}/session/${encodeURIComponent(id)}/abort`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null)
  if (!abort || !abort.ok)
    return json({ error: "stop failed" }, abort?.status === 404 ? 404 : 502)
  return json({ id, stopped: true })
}

async function postThread(
  req: Request,
  id: string,
  db: Db,
  agent: User,
  hub?: EventHub,
) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  if (typeof body.message !== "string" || !body.message.trim())
    return json({ error: "message is required" }, 400)
  if (body.message.length > MESSAGE_LIMIT)
    return json(
      { error: `message is limited to ${MESSAGE_LIMIT} characters` },
      400,
    )
  // Optional hot switch riding this turn: the new model/effort pick and the
  // step-cap binding (`--steps`) stamp this prompt and persist for later
  // turns. Absent halves keep the stored values.
  const parsedUpdate = parseThreadModelUpdate(body)
  if ("error" in parsedUpdate) return json({ error: parsedUpdate.error }, 400)
  const update = parsedUpdate.update
  const hasUpdate =
    update.model !== undefined ||
    update.effort !== undefined ||
    update.steps !== undefined
  // Deferred relaunch (#285): `at` sends nothing now. Checked first since
  // it is a pure read of the request — a bad time is refused before any
  // desktop round trip.
  const deferred = body.at !== undefined && body.at !== null
  const at = deferred ? parseDeferredAt(body.at) : null
  if (at && "error" in at) return json({ error: at.error, code: at.code }, 400)
  if (deferred && hasUpdate)
    return json(
      {
        error:
          "a deferred post cannot switch model, effort, or steps — run `ob-thread model ID --model …` / `--steps …` first; that pick applies to the deferred prompt",
        code: "at_model_switch",
      },
      400,
    )
  // A sandbox lives on its own expiring container, not this desktop's
  // scheduler: it cannot hold a deferred post, asleep or not.
  if (deferred && db.sandboxBySession?.(id)?.userId === agent.id)
    return json(
      {
        error: "sandbox threads cannot take a deferred post (--at)",
        code: "at_sandbox",
      },
      400,
    )
  const resolved = await opencodeBaseForSession(db, agent, id)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved
  if (resolved.sandboxId) {
    // Sandbox follow-ups stay on the broker model and the sandbox agent;
    // no persona/screen system line (those are desktop concepts). The
    // profile sets the step limit, so --steps is refused like the model.
    if (hasUpdate)
      return json(
        { error: "sandbox threads cannot switch model, effort, or steps" },
        400,
      )
    const allowed = await manageableThread(id, base, headers, db, agent)
    if (!("session" in allowed)) return allowed
    const dedupeId = parseDedupeId(body)
    const dedupeKey = dedupeId ? `${agent.id}:${id}:${dedupeId}` : null
    if (dedupeKey && deliverySeen(dedupeKey))
      return json({ id, posted: true, deduplicated: true })
    const stored = db.threadModel(agent.id, id)
    const promptBody: Record<string, unknown> = {
      parts: [{ type: "text", text: body.message }],
      agent: "sandbox",
      model: {
        providerID: SANDBOX_BROKER_PROVIDER,
        modelID: stored?.modelId ?? "chat",
      },
    }
    const posted = await fetch(
      `${base}/session/${encodeURIComponent(id)}/prompt_async`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(promptBody),
        signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      },
    ).catch(() => null)
    if (!posted || !posted.ok) return json({ error: "post failed" }, 502)
    if (dedupeKey) deliveryMark(dedupeKey)
    touchSandbox(db, resolved.sandboxId)
    return json({ id, posted: true })
  }
  const allowed = await manageableThread(id, base, headers, db, agent)
  if (!("session" in allowed)) return allowed
  if (deferred && at && !("error" in at)) {
    // The session is manageable: the message becomes a durable one-shot
    // job instead of a prompt. Nothing touches the in-memory delivery
    // dedupe — the job's one-slot-per-member rule is the durable form.
    const { job, replaced } = scheduleDeferredPost(
      db,
      agent.id,
      id,
      body.message,
      at.atMs,
    )
    hub?.emit(agent.id, { type: "cron.changed" })
    const scheduled = {
      jobId: job.id,
      atMs: job.atMs,
      at: new Date(job.atMs ?? at.atMs).toISOString(),
    }
    return json(
      replaced
        ? { id, posted: false, scheduled, replaced: true }
        : { id, posted: false, scheduled },
      201,
    )
  }
  const dedupeId = parseDedupeId(body)
  const dedupeKey = dedupeId ? `${agent.id}:${id}:${dedupeId}` : null
  if (dedupeKey && (deliverySeen(dedupeKey) || (await waitInFlightDelivery(dedupeKey))))
    return json({ id, posted: true, deduplicated: true })
  // A provably wrong switch refuses the whole post before anything is sent,
  // like start refuses before creating — the caller fixes the flag and
  // retries instead of the message landing on an unintended model.
  const storedRow = db.threadModel(agent.id, id)
  let choice = threadModelChoice(storedRow)
  let effortDropped: string | null = null
  if (hasUpdate) {
    const next = await resolveModelUpdate(db, agent.id, storedRow, update)
    if ("error" in next) return json({ error: next.error }, 400)
    choice = next.choice
    effortDropped = next.effortDropped
  }
  // A thread that asked the user and stopped takes no post: the user's
  // answer is its next turn, and a post would talk over it.
  const waiting = waitingQuestion(db, agent.id, id)
  if (waiting)
    return json(
      {
        error: `This thread waits for the user's answer to "${waiting.spec.title}". The user answers in the dashboard and that answer resumes it; a post is refused until then.`,
        code: "question_pending",
      },
      409,
    )
  let resolveFlight!: (ok: boolean) => void
  if (dedupeKey) {
    inFlightDeliveries.set(
      dedupeKey,
      new Promise<boolean>((resolve) => {
        resolveFlight = resolve
      }),
    )
  }
  let ok = false
  try {
    // Posts carry the same persona + screen system line as the first prompt:
    // a member created without --message is briefed through here, and every
    // member needs its screen/session id on each turn to drive the browser.
    // `choice` carries the stored agent, so every post re-applies the binding
    // (#168) — opencode would otherwise run the turn on its default agent.
    const promptBody = await threadPostBody(
      db,
      agent.id,
      id,
      body.message,
      choice,
    )
    const waitingNow = waitingQuestion(db, agent.id, id)
    if (waitingNow)
      return json(
        {
          error: `This thread waits for the user's answer to "${waitingNow.spec.title}". The user answers in the dashboard and that answer resumes it; a post is refused until then.`,
          code: "question_pending",
        },
        409,
      )
    const posted = await fetch(
      `${base}/session/${encodeURIComponent(id)}/prompt_async`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(promptBody),
        signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      },
    ).catch(() => null)
    if (!posted || !posted.ok) return json({ error: "post failed" }, 502)
    ok = true
    if (dedupeKey) deliveryMark(dedupeKey)
    // Re-arm delegation watches + clear holderWoken and any superseded
    // deferred relaunch so the new turn wakes the coordinator and won't
    // block council close.
    rearmSubject(db, agent.id, id)
    if (clearDeferredPosts(db, agent.id, id) > 0)
      hub?.emit(agent.id, { type: "cron.changed" })
  } finally {
    if (dedupeKey) {
      inFlightDeliveries.delete(dedupeKey)
      resolveFlight(ok)
    }
  }
  const result: Record<string, unknown> = { id, posted: true }
  if (hasUpdate && choice) {
    // Persist only once the turn carrying the switch actually landed, so a
    // failed post leaves the thread on its previous pick.
    persistThreadModel(db, agent.id, id, choice)
    if (choice.providerID && choice.modelID)
      result.model = `${choice.providerID}/${choice.modelID}`
    if (choice.effort) result.effort = choice.effort
    if (effortDropped) result.effortDropped = effortDropped
    // The cap this turn ran under: "unlimited", or the user's number.
    if (update.steps !== undefined)
      result.steps = threadStepCap(
        threadModelRow(db, agent.id, id),
        userStepCap(db, agent.id),
      )
  }
  return json(result)
}

// Interim update from a delegated worker to its coordinator (#62): the
// worker names its OWN thread id; the only reachable target is the creator
// recorded on its delegation watch, queued with the same [teammate]
// convention the completion wake uses. There is no free-form post into a
// user chat here — manageable scope on the worker plus a recorded creator
// are both required.
async function notifyParent(
  req: Request,
  id: string,
  db: Db,
  agent: User,
  hub?: EventHub,
) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  if (typeof body.message !== "string" || !body.message.trim())
    return json({ error: "message is required" }, 400)
  if (body.message.length > MESSAGE_LIMIT)
    return json(
      { error: `message is limited to ${MESSAGE_LIMIT} characters` },
      400,
    )
  const resolved = await opencodeBase(db, agent)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved
  const allowed = await manageableThread(id, base, headers, db, agent)
  if (!("session" in allowed)) return allowed
  const creator = delegationCreatorOf(db, agent.id, id)
  const dedupeId = parseDedupeId(body)
  const dedupeKey =
    dedupeId && creator ? `${agent.id}:${creator}:${dedupeId}` : null
  if (dedupeKey && deliverySeen(dedupeKey))
    return json({
      id,
      parent: creator,
      notified: true,
      queued: true,
      deduplicated: true,
    })
  if (!creator)
    return json(
      {
        error:
          "no delegating thread recorded for this thread — it was not started as a delegation",
      },
      404,
    )
  // One instant for the text's stamp and the row's provenance (#341). The
  // stamp follows the prefix, not the first sentence: the sentences are
  // the worker's, and there is no telling where it ends its first one.
  const emittedAt = Date.now()
  enqueueDelegationMessage(
    db,
    agent.id,
    creator,
    formatTeammateUpdate(id, emittedAt, body.message),
    hub,
    // Interim progress is superseded (dropped, unflushed) once this
    // member's completion lands — stale approvals and progress never
    // replay after the final report (#255).
    { kind: "interim", subject: id, emittedAt },
  )
  if (dedupeKey) deliveryMark(dedupeKey)
  return json({ id, parent: creator, notified: true, queued: true })
}

// Reads a managed thread's current model pick (`ob-thread model ID`).
async function getThreadModel(id: string, db: Db, agent: User) {
  const resolved = await opencodeBaseForSession(db, agent, id)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved
  const allowed = await manageableThread(id, base, headers, db, agent)
  if (!("session" in allowed)) return allowed
  return json(threadModelView(db, agent.id, id))
}

// Hot-switches a managed thread's model pick without posting
// (`ob-thread model ID --model …`). The model is stamped per prompt, so the
// change takes effect on the thread's next turn — a turn already running
// keeps its model, and nothing restarts or is recreated. The step-cap
// binding switches the same way (`--steps unlimited|default`, #168).
async function setThreadModelRoute(
  req: Request,
  id: string,
  db: Db,
  agent: User,
) {
  if (db.sandboxBySession?.(id))
    return json(
      { error: "sandbox threads cannot switch model, effort, or steps" },
      400,
    )
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const parsed = parseThreadModelUpdate(body)
  if ("error" in parsed) return json({ error: parsed.error }, 400)
  const update = parsed.update
  if (
    update.model === undefined &&
    update.effort === undefined &&
    update.steps === undefined
  )
    return json({ error: "model, effort, or steps is required" }, 400)
  const resolved = await opencodeBase(db, agent)
  if ("error" in resolved) return resolved.error
  const { base, headers } = resolved
  const allowed = await manageableThread(id, base, headers, db, agent)
  if (!("session" in allowed)) return allowed
  const next = await resolveModelUpdate(
    db,
    agent.id,
    threadModelRow(db, agent.id, id),
    update,
  )
  if ("error" in next) return json({ error: next.error }, 400)
  persistThreadModel(db, agent.id, id, next.choice)
  const view: Record<string, unknown> = threadModelView(db, agent.id, id)
  if (next.effortDropped) view.effortDropped = next.effortDropped
  return json(view)
}
