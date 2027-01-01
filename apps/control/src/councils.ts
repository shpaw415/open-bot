import { type Db, DEFAULT_AGENT_STEP_CAP, type User } from "@open-bot/db"
import { waitingQuestion } from "./agent-questions"
import {
  lastAssistantText,
  lastTurnEnd,
  PROVIDER_LIMIT,
  providerResetAt,
  stopSourceFor,
  turnEndStalled,
} from "./delegations"
import { resolveDesktopDaemon } from "./desktop-daemon"
import { desktopPhase, endpoint, opencodeExec } from "./docker"
import {
  stepLimitReached,
  storedThreadAgent,
  threadStepCap,
  turnAgent,
} from "./effort"
import type { EventHub } from "./events"
import { builtins } from "./personas"
import {
  councilResumeCommand,
  recordedTerminalFailure,
  reviewForCouncil,
  VIEW_DIR_PATTERN,
} from "./plugin-review-state"
import { type DesktopProcess, desktopProcesses } from "./processes"
import { fetchSessionStatusMap, sessionObservation } from "./session-state"
import { TAIL_MESSAGES } from "./stale-wake"
import {
  cleanupDeletedThread,
  lastActivityAt,
  OWNED_PROCESSES_EXEC_MS,
  type OwnedProcessView,
  ownedProcessReport,
} from "./threads"

export const COUNCIL_NAME_MAX = 48
export const ROLE_MAX = 80

export type CouncilView = {
  id: string
  name: string
  createdAt: number
}

export type CouncilMemberView = {
  sessionId: string
  role: string
  briefAt?: number
  title: string
  createdAt: number
  /** Persona name bound at creation ("" = none). */
  persona: string
  /** Explicit "provider/model" pick ("" = desktop default). */
  model: string
  /** Explicit reasoning-effort level ("" = desktop default). */
  effort: string
}

/**
 * Per-member creation picks (persona name, model, effort) keyed by session
 * id — the viewer rail and `council status` label each member with the
 * exact configuration the coordinating agent chose for it.
 */
export function councilMemberMeta(
  db: Db,
  userId: string,
  sessionIds: string[],
): Map<string, { persona: string; model: string; effort: string }> {
  const personaNames = new Map<string, string>()
  for (const row of builtins) personaNames.set(row.id, row.name)
  for (const row of db.personas(userId)) personaNames.set(row.id, row.name)
  const models = new Map(
    db.threadModels(userId).map((row) => [row.sessionId, row]),
  )
  const meta = new Map<
    string,
    { persona: string; model: string; effort: string }
  >()
  for (const sessionId of sessionIds) {
    const bound = db.threadPersona(userId, sessionId)
    const pick = models.get(sessionId)
    meta.set(sessionId, {
      persona: bound ? (personaNames.get(bound.personaId) ?? "") : "",
      model:
        pick?.providerId && pick.modelId
          ? `${pick.providerId}/${pick.modelId}`
          : "",
      effort: pick?.effort ?? "",
    })
  }
  return meta
}

// A task-tool subagent (opencode child session) spawned by one of the
// council's members. Derived live from the opencode session list — never
// stored, so it disappears with its session and needs no migration.
export type CouncilSubagentView = {
  sessionId: string
  parentId: string
  title: string
  createdAt: number
}

export type CouncilDetail = CouncilView & {
  members: CouncilMemberView[]
  subagents: CouncilSubagentView[]
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

// Council names become slugs in the agent's reply marker
// (open-bot://council/<name>) and markdown destinations break on spaces, so
// names normalize to lowercase kebab: spaces/underscores fold to dashes,
// anything else invalid is stripped.
export function sanitizeCouncilName(raw: unknown): string | null {
  if (raw == null) return ""
  if (typeof raw !== "string") return null
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, COUNCIL_NAME_MAX)
    .replace(/-+$/g, "")
}

// The member's job in the council, shown in the viewer rail ("Reviewer").
export function sanitizeRole(raw: unknown): string | null {
  if (raw == null) return ""
  if (typeof raw !== "string") return null
  const stripped = Array.from(raw)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return code < 32 || code === 127 ? " " : ch
    })
    .join("")
  return stripped.replace(/\s+/g, " ").trim().slice(0, ROLE_MAX)
}

export function councilView(row: {
  id: string
  name: string
  createdAt: number
}): CouncilView {
  return { id: row.id, name: row.name, createdAt: row.createdAt }
}

// Case-insensitive find-or-create used by POST /api/threads (ob-thread
// --council): the agent names a council at member creation and should not
// need a create call first.
export function findOrCreateCouncil(
  db: Db,
  userId: string,
  name: string,
): CouncilView {
  const existing = db.councilByName(userId, name)
  if (existing) return councilView(existing)
  const row = {
    id: crypto.randomUUID(),
    userId,
    name,
    createdAt: Date.now(),
  }
  db.createCouncil(row)
  return councilView(row)
}

export function isCouncilPath(pathname: string): boolean {
  return pathname === "/api/councils" || pathname.startsWith("/api/councils/")
}

export function handleCouncils(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub: EventHub,
): Response | Promise<Response> | null {
  if (url.pathname === "/api/councils" && req.method === "GET") {
    const counts = new Map<string, number>()
    for (const row of db.allCouncilMembers(user.id))
      counts.set(row.councilId, (counts.get(row.councilId) ?? 0) + 1)
    return json({
      councils: db.councils(user.id).map((row) => ({
        ...councilView(row),
        members: counts.get(row.id) ?? 0,
      })),
    })
  }

  const status = url.pathname.match(/^\/api\/councils\/([^/]+)\/status$/)
  if (status && req.method === "GET")
    return councilStatus(db, user, decodeURIComponent(status[1] ?? ""))

  const match = url.pathname.match(/^\/api\/councils\/([^/]+)$/)
  if (!match) return null
  const name = decodeURIComponent(match[1] ?? "")
  if (req.method === "GET") return councilDetail(db, user, name)
  if (req.method === "DELETE")
    return closeCouncil(
      db,
      user,
      hub,
      name,
      url.searchParams.get("force") === "1",
    )
  return null
}

// One /session/status read, retried once: a single transient failure used to
// paint every member `unknown` (#139/#144/#149) even while /session and
// message reads on the same desktop worked. Only a 2xx JSON object counts as
// a verified status map — a 5xx body must never read as "everyone idle".
// Per-member live status for the coordinating agent (and the dashboard): one
// call that pairs each member's idle/busy state with the tail of its last
// assistant reply, so a wake-up can read results without N transcript fetches.
// A down desktop degrades to unknown statuses and empty replies.
async function councilStatus(
  db: Db,
  user: User,
  name: string,
): Promise<Response> {
  const council = db.councilByName(user.id, name)
  if (!council) return json({ error: "not found" }, 404)
  const rows = db.councilMembers(user.id, council.id)
  // A plugin review's reviewers are resumed, never posted to.
  const resume = councilResumeCommand(db, user.id, council.id)
  type MemberStatus = {
    sessionId: string
    role: string
    title: string
    status: string
    relaunch?: string
    // Where the status verdict came from: the live status endpoint, a
    // finished turn proven by the message list, or nowhere (#153).
    statusSource: "live" | "messages" | "none"
    lastReply: string
    // How the newest turn ended (done|error|cut|empty|unknown) and whether
    // an idle member looks stalled mid-work rather than finished — the
    // cut-vs-done signal coordinators need before trusting deliverables.
    endState: string
    endDetail: string
    stalled: boolean
    // Who ended a stalled turn: watchdog | provider | unknown (#169).
    stopSource?: "watchdog" | "provider" | "unknown"
    stopDetail?: string
    // A turn that died on a provider usage limit, and when the provider
    // says it lifts — the two inputs of a deferred relaunch (#285).
    stopKind?: "usage_limit"
    providerLimit: boolean
    resetAt: string | null
    persona: string
    model: string
    effort: string
    /** The step cap the member's prompts run under (#168). */
    stepCap: number | "unlimited"
    /** The newest turn ran to the step cap: its final reply is opencode's
     * forced text-only wrap-up, not evidence the work is done. */
    stepCapReached?: boolean
    steps?: number
    /** Live ob-process jobs the member still owns — present only when the
     * desktop answered; absent is "unknown", never "none". */
    processes?: OwnedProcessView[]
    /** Live jobs on this desktop started without `--session`: counted, not
     * listed — they are nobody's in particular. Present only beside
     * `processes`, and only when there are some. */
    unattributedProcesses?: number
    /** The request the member's agent filed for the user and waits on
     * (`ob-ask`): idle, but not finished — the user's answer resumes it. */
    question?: { id: string; kind: string; title: string }
  }
  const questionOf = (sessionId: string) => {
    const waiting = waitingQuestion(db, user.id, sessionId)
    return waiting
      ? {
          question: {
            id: waiting.id,
            kind: waiting.spec.kind,
            title: waiting.spec.title,
          },
        }
      : {}
  }
  const meta = councilMemberMeta(
    db,
    user.id,
    rows.map((row) => row.sessionId),
  )
  const picks = new Map(
    db.threadModels(user.id).map((row) => [row.sessionId, row]),
  )
  // The capped agent's step cap: the user's configured value, else 512.
  const userStepCap =
    db.desktop(user.id)?.agentStepCap ?? DEFAULT_AGENT_STEP_CAP
  const pickOf = (sessionId: string) => picks.get(sessionId) ?? null
  const members: MemberStatus[] = rows.map((row) => ({
    sessionId: row.sessionId,
    role: row.role,
    title: "",
    status: "unknown",
    statusSource: "none",
    lastReply: "",
    endState: "unknown",
    endDetail: "",
    stalled: false,
    providerLimit: false,
    resetAt: null,
    ...questionOf(row.sessionId),
    persona: meta.get(row.sessionId)?.persona ?? "",
    model: meta.get(row.sessionId)?.model ?? "",
    effort: meta.get(row.sessionId)?.effort ?? "",
    stepCap: threadStepCap(pickOf(row.sessionId), userStepCap),
  }))
  // A dead desktop is a definite member state, not an unknown one — an OOM
  // kill used to leave every member reading neutral `unknown`/`idle` while
  // nothing ran at all.
  let desktop: Record<string, unknown> | null = null
  // False when member states could not be verified (desktop sleeping, or the
  // status endpoint failed). `unknown` then means "unverified" — callers must
  // never present it as running work (#139).
  let statusVerified = false
  // Why live verification failed, when it did (#153: an intermittent
  // `unknown` with no cause named reads as a flap, not a diagnosis).
  let statusError = ""
  try {
    const resolved = await resolveDesktopDaemon(db, user)
    if (!resolved.ready) {
      if (resolved.desktop) {
        desktop = resolved.desktop
        for (const member of members) {
          member.status = "desktop_down"
          member.statusSource = "live"
        }
        statusVerified = true
      } else if (rows.length > 0)
        statusError =
          resolved.error === "desktop is not running"
            ? `desktop is ${resolved.phase}`
            : resolved.error
    }
    if (resolved.ready && rows.length > 0) {
      const { base, headers } = resolved
      const [statusMap, sessionsRes] = await Promise.all([
        fetchSessionStatusMap(base, headers),
        fetch(`${base}/session`, {
          headers,
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null),
      ])
      statusVerified = statusMap !== null
      if (!statusVerified && !statusError)
        statusError =
          "session/status fetch failed — statuses fall back to message-list proof where available"
      const sessions = (await sessionsRes?.json().catch(() => null)) as
        | { id?: unknown; title?: unknown }[]
        | null
      const titles = new Map<string, string>()
      if (Array.isArray(sessions)) {
        for (const item of sessions) {
          if (typeof item?.id === "string" && typeof item.title === "string")
            titles.set(item.id, item.title.replace(/^worker:/, ""))
        }
      }
      // Message tails fetch in parallel: a sequential 10 s-per-member
      // walk made this call itself the intermittent timeout (#153).
      await Promise.all(
        members.map(async (member, index) => {
          member.title = titles.get(member.sessionId) ?? ""
          const res = await fetch(
            `${base}/session/${encodeURIComponent(member.sessionId)}/message`,
            { headers, signal: AbortSignal.timeout(6_000) },
          ).catch(() => null)
          const messages = res?.ok ? await res.json().catch(() => null) : null
          const observed = sessionObservation(
            statusMap,
            member.sessionId,
            messages,
            Array.isArray(messages) &&
              messages.length === 0 &&
              db.postJobsForTarget?.(user.id, member.sessionId).length
              ? 0
              : (rows[index]?.briefAt ?? rows[index]?.createdAt),
            resume,
          )
          if (observed.relaunch) member.relaunch = observed.relaunch
          member.status = observed.state
          member.statusSource = observed.source
          member.lastReply = lastAssistantText(messages)
          const end = lastTurnEnd(messages)
          member.endState = end.state
          member.endDetail = end.detail
          // Only a provider error carries the provider's text.
          if (end.state === "error") {
            member.providerLimit = PROVIDER_LIMIT.test(end.detail)
            member.resetAt = providerResetAt(end.detail)
          }
          // A finished newest turn is stable terminal proof the member is
          // idle, even when /session/status is down — message evidence
          // never un-finishes, so the verdict stops flapping (#153). No
          // proof stays `unknown`; nothing here ever derives "busy".
          member.stalled =
            member.status === "stalled" ||
            (member.status === "idle" && turnEndStalled(end))
          if (turnEndStalled(end)) {
            const stop = stopSourceFor(
              db,
              user.id,
              member.sessionId,
              end,
              lastActivityAt(messages),
            )
            member.stopSource = stop.source
            if (stop.source !== "unknown") member.stopDetail = stop.detail
            if (stop.stopKind) member.stopKind = stop.stopKind
          }
          // A capped turn ends on opencode's forced text-only step and
          // reads as a clean `done`; the measurable trace is the turn's
          // step count reaching the cap. Counted only once the turn is
          // over — in flight, the count is merely partial.
          if (member.status === "idle" || member.status === "stalled") {
            const limit = stepLimitReached({
              messages,
              ranAgent: turnAgent(messages),
              storedAgent: storedThreadAgent(pickOf(member.sessionId)),
              cap: userStepCap,
            })
            if (limit) {
              member.stepCapReached = true
              member.steps = limit.steps
            }
          }
        }),
      )
      // Registered jobs a stalled or step-cut member still owns (#168): the
      // receipts nobody will collect. One desktop read serves every member;
      // a desktop that does not answer leaves the field off.
      const owing = members.filter(
        (member) => member.stalled || member.stepCapReached,
      )
      if (owing.length > 0) {
        const listing: Promise<DesktopProcess[]> = desktopProcesses(
          user.id,
          OWNED_PROCESSES_EXEC_MS,
        )
        await Promise.all(
          owing.map(async (member) => {
            const report = await ownedProcessReport(
              user.id,
              member.sessionId,
              listing,
            )
            if (!report) return
            member.processes = report.owned
            if (report.unattributed > 0)
              member.unattributedProcesses = report.unattributed
          }),
        )
      }
    }
  } catch (error) {
    // keep the degraded rows; status is a convenience view — but name
    // the failure so an intermittent unknown carries its diagnosis.
    if (!statusError)
      statusError = (
        error instanceof Error ? error.message : "status check failed"
      ).slice(0, 200)
  }
  return json({
    name: council.name,
    ...(resume ? { councilId: council.id, pluginReview: true, resume } : {}),
    statusVerified,
    ...(statusError ? { statusError } : {}),
    members,
    ...(desktop ? { desktop } : {}),
  })
}

// One call for the viewer pane: membership from the control plane plus the
// live session titles from opencode. A down desktop degrades to empty titles
// — the pane still opens and the transcript fetch reports the real error.
async function councilDetail(
  db: Db,
  user: User,
  name: string,
): Promise<Response> {
  const council = db.councilByName(user.id, name)
  if (!council) return json({ error: "not found" }, 404)
  const rows = db.councilMembers(user.id, council.id)
  const titles = new Map<string, string>()
  const subagents: CouncilSubagentView[] = []
  try {
    if (rows.length > 0) {
      const phase = await desktopPhase(user.id)
      if (phase === "running") {
        const base = await endpoint(user.id, "opencode", 4096)
        const desktop = db.desktop(user.id)
        const res = await fetch(`${base}/session`, {
          headers: desktop
            ? {
                authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
              }
            : undefined,
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null)
        const body = (await res?.json().catch(() => null)) as unknown
        if (res?.ok && Array.isArray(body)) {
          const memberIds = new Set(rows.map((row) => row.sessionId))
          for (const item of body) {
            const row = item as {
              id?: unknown
              title?: unknown
              parentID?: unknown
              time?: { created?: unknown }
            }
            if (typeof row.id !== "string") continue
            const title =
              typeof row.title === "string"
                ? row.title.replace(/^worker:/, "")
                : ""
            titles.set(row.id, title)
            // One level deep: native task-tool children of members. A
            // subagent's own children stay out of the rail.
            if (
              typeof row.parentID === "string" &&
              memberIds.has(row.parentID)
            ) {
              subagents.push({
                sessionId: row.id,
                parentId: row.parentID,
                title,
                createdAt:
                  typeof row.time?.created === "number" ? row.time.created : 0,
              })
            }
          }
        }
      }
    }
  } catch {
    // keep the empty map; titles and subagents are cosmetic
  }
  subagents.sort((a, b) => a.createdAt - b.createdAt)
  const meta = councilMemberMeta(
    db,
    user.id,
    rows.map((row) => row.sessionId),
  )
  const detail: CouncilDetail = {
    ...councilView(council),
    members: rows.map((row) => ({
      sessionId: row.sessionId,
      role: row.role,
      title: titles.get(row.sessionId) ?? "",
      ...(db.postJobsForTarget?.(user.id, row.sessionId).length
        ? { briefAt: 0 }
        : row.briefAt != null
          ? { briefAt: row.briefAt }
          : {}),
      createdAt: row.createdAt,
      persona: meta.get(row.sessionId)?.persona ?? "",
      model: meta.get(row.sessionId)?.model ?? "",
      effort: meta.get(row.sessionId)?.effort ?? "",
    })),
    subagents,
  }
  return json(detail)
}

// Closes a council: deletes every member's hidden worker: session through the
// same path as DELETE /api/threads, runs the shared thread cleanup, then drops
// the council row once the last member is gone. Sessions that fail to delete
// are reported skipped and stay tracked under the council for a retry.
async function closeCouncil(
  db: Db,
  user: User,
  hub: EventHub,
  name: string,
  force = false,
): Promise<Response> {
  const council = db.councilByName(user.id, name)
  if (!council)
    return json({ deleted: [], skipped: [], closed: true, alreadyGone: true })
  const rows = db.councilMembers(user.id, council.id)
  if (!force && council.id.startsWith("plugin-review:")) {
    const review = reviewForCouncil(db, user.id, council.id)
    if (
      review &&
      !review.approvedAt &&
      review.outcome?.revision !== review.revision &&
      !recordedTerminalFailure(review)
    ) {
      return json(
        {
          error: `Plugin review evidence for ${review.name} is not recorded yet. Run ob-plugin council finish ${review.path} first (or pass --force to discard).`,
          code: "review_evidence_unrecorded",
          council: review.name,
          path: review.path,
        },
        409,
      )
    }
  }
  if (rows.length === 0) {
    db.deleteCouncil(council.id, user.id)
    const viewDir = council.id.startsWith("plugin-review:")
      ? reviewForCouncil(db, user.id, council.id)?.viewDir
      : undefined
    if (viewDir && VIEW_DIR_PATTERN.test(viewDir))
      await opencodeExec(user.id, ["rm", "-rf", "--", viewDir], 10_000).catch(
        () => {},
      )
    hub.emit(user.id, { type: "councils.changed" })
    hub.emit(user.id, { type: "threads.changed" })
    return json({ deleted: [], skipped: [], closed: true })
  }
  const resolved = await resolveDesktopDaemon(db, user)
  if (!resolved.ready)
    return json(
      {
        error: resolved.error,
        phase: resolved.phase,
        ...(resolved.desktop ? { desktop: resolved.desktop } : {}),
      },
      resolved.status,
    )
  const { base, headers } = resolved

  // The CLI's preflight is advisory: validate again at the mutation boundary,
  // including message-list proof when live status is down. Unknown is never
  // busy and never permission to delete. --force is an explicit caller choice.
  if (!force) {
    const statusMap = await fetchSessionStatusMap(base, headers)
    const resume = councilResumeCommand(db, user.id, council.id)
    const blocked = (
      await Promise.all(
        rows.map(async (row) => {
          const url = `${base}/session/${encodeURIComponent(row.sessionId)}`
          const response = await fetch(`${url}/message?limit=${TAIL_MESSAGES}`, {
            headers,
            signal: AbortSignal.timeout(6_000),
          }).catch(() => null)
          const messages = response?.ok
            ? await response.json().catch(() => null)
            : null
          if (response?.status === 404) {
            const exists = await fetch(url, {
              headers,
              signal: AbortSignal.timeout(4_000),
            }).catch(() => null)
            if (exists?.status === 404) return null
          }
          if (waitingQuestion(db, user.id, row.sessionId))
            return {
              sessionId: row.sessionId,
              state: "waiting_for_user",
              source: "question",
            }
          if (db.postJobsForTarget?.(user.id, row.sessionId).length)
            return {
              sessionId: row.sessionId,
              state: "scheduled",
              source: "queue",
            }
          const observed = sessionObservation(
            statusMap,
            row.sessionId,
            messages,
            row.briefAt ?? row.createdAt,
            resume,
          )
          return observed.running === false
            ? null
            : {
                sessionId: row.sessionId,
                state: observed.state,
                source: observed.source,
              }
        }),
      )
    ).filter((row) => row !== null)
    if (blocked.length)
      return json(
        {
          error: "council members are active or could not be verified",
          code: "council_not_idle",
          members: blocked,
        },
        409,
      )
  }

  const deleted: string[] = []
  const skipped: { sessionId: string; reason: string }[] = []
  for (const row of rows) {
    const del = await fetch(
      `${base}/session/${encodeURIComponent(row.sessionId)}`,
      { method: "DELETE", headers, signal: AbortSignal.timeout(10_000) },
    ).catch(() => null)
    if (!del || (!del.ok && del.status !== 404)) {
      skipped.push({ sessionId: row.sessionId, reason: "delete failed" })
      continue
    }
    try {
      await cleanupDeletedThread(db, user.id, row.sessionId)
    } catch {
      // The session is gone; leftover control-plane rows are harmless.
    }
    deleted.push(row.sessionId)
  }
  // A member added while the close was in flight belongs to the next pass,
  // not to this snapshot. Never drop its membership with the council row.
  const remaining = db.councilMembers(user.id, council.id)
  for (const row of remaining) {
    if (!skipped.some((item) => item.sessionId === row.sessionId))
      skipped.push({
        sessionId: row.sessionId,
        reason: "member remains after cleanup or was added while closing",
      })
  }
  const closed = remaining.length === 0
  if (closed) {
    db.deleteCouncil(council.id, user.id)
    const viewDir = council.id.startsWith("plugin-review:")
      ? reviewForCouncil(db, user.id, council.id)?.viewDir
      : undefined
    if (viewDir && VIEW_DIR_PATTERN.test(viewDir))
      await opencodeExec(user.id, ["rm", "-rf", "--", viewDir], 10_000).catch(
        () => {},
      )
  }
  hub.emit(user.id, { type: "councils.changed" })
  hub.emit(user.id, { type: "threads.changed" })
  return json({ deleted, skipped, closed })
}
