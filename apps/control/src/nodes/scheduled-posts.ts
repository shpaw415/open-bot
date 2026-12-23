import type { CronJob, Db } from "@open-bot/db"
import { waitingQuestion } from "../agent-questions"
import { wakeableSessionRow } from "../delegations"
import { DEFAULT_STEPS_AGENT } from "../effort"
import { isSessionSendLocked, withSessionSendLock } from "../session-send-lock"
import { sessionObservation } from "../session-state"
import { everydayAssistant } from "../setup-profile"
import {
  DEFERRED_POST_MAX_ATTEMPTS,
  DEFERRED_POST_MESSAGE_LIMIT,
  type DeferredPostOutcome,
  deferredPostDecision,
  deferredPostFailure,
  deferredPostJobName,
  newestTurnAt,
  newestTurnIsPost,
  recordDeferredPostOutcome,
} from "../thread-post"
import type { desktopFleet } from "./fleet"
import {
  nativePromptModel,
  plainPromptEligible,
  plainPromptText,
} from "./prompts"
import { unavailable } from "./protocol"
import { messagesFor, sessionRows, sessionStatus } from "./session-snapshot"

type Fleet = ReturnType<typeof desktopFleet>
type Routes = {
  generationFor: Fleet["generationFor"]
  coordinator: Pick<
    Fleet["coordinator"],
    "ensure" | "start" | "history" | "prompt"
  >
}

export type PostApproval = {
  generation: string
  revision: number
  providerID: string
  modelID: string
  resume: boolean
  expiresAt: number
  current: () => boolean
}

function supported(job: CronJob) {
  const thread = job.targetSessionId
  return (
    job.kind === "at" &&
    job.runKind === "post" &&
    job.deleteAfterRun &&
    job.runCount >= 0 &&
    job.runCount < DEFERRED_POST_MAX_ATTEMPTS &&
    !job.sessionId &&
    !job.script &&
    !job.personaId &&
    !job.providerId &&
    !job.modelId &&
    thread &&
    /^ses_[\w-]{1,128}$/.test(thread) &&
    job.name === deferredPostJobName(thread) &&
    job.message.length <= DEFERRED_POST_MESSAGE_LIMIT &&
    plainPromptText(job.message)
  )
}

// Single-controller pilot. The trusted operator approves the complete due
// snapshot. The normal scheduler and local Docker never run on this database.
export async function sweepAssignedPosts(
  db: Db,
  fleet: Routes,
  approve: (job: Readonly<CronJob>) => PostApproval | null,
  signal: AbortSignal,
) {
  const counts = {
    delivered: 0,
    skipped: 0,
    retry: 0,
    failed: 0,
    uncertain: 0,
    unclaimed: 0,
  }
  for (const job of db.dueCronJobs(Date.now())) {
    if (signal.aborted) break
    if (!supported(job) || !job.targetSessionId) continue
    const thread = job.targetSessionId
    const owner = job.userId
    let grant: PostApproval | null
    try {
      const approved = approve(Object.freeze({ ...job }))
      grant = approved ? { ...approved } : null
    } catch {
      counts.unclaimed++
      continue
    }
    if (!grant || isSessionSendLocked(owner, thread)) {
      counts.unclaimed++
      continue
    }
    const result = await withSessionSendLock(owner, thread, () =>
      dispatch(db, fleet, job, thread, grant, signal),
    )
    counts[result]++
  }
  return counts
}

async function dispatch(
  db: Db,
  { coordinator, generationFor }: Routes,
  job: CronJob,
  thread: string,
  grant: PostApproval,
  signal: AbortSignal,
) {
  const owner = job.userId
  const { generation, providerID, modelID, expiresAt } = grant
  const target = { owner, generation }
  const model = { providerID, modelID }
  let revision = grant.revision
  let claim: string | null = null
  let attempted = false
  const system = everydayAssistant(db, owner)
  function current() {
    try {
      const row = db.placement.activeByGeneration(generation)
      const user = db.userById(owner)
      return (
        !signal.aborted &&
        Number.isSafeInteger(expiresAt) &&
        expiresAt > Date.now() &&
        expiresAt <= Date.now() + 300000 &&
        grant.current() === true &&
        generationFor(owner) === generation &&
        row?.owner === owner &&
        row.kind === "desktop" &&
        row.teamStorage === null &&
        row.revision === revision &&
        (row.desired === "running" ||
          (grant.resume === true &&
            row.desired === "sleeping" &&
            row.observed === "sleeping")) &&
        !!user &&
        !user.disabled &&
        !user.mustChangePassword &&
        !!db.desktop(owner) &&
        nativePromptModel(model) &&
        plainPromptEligible(db, { owner, thread, ...model }) &&
        !db.delegationWatchesBySubject(owner, thread).length &&
        !db.delegationWatchesByCreator(owner, thread).length &&
        !db.hasCronDeliverySession(owner, thread) &&
        !db.hasActiveCronRun(job.id, owner) &&
        everydayAssistant(db, owner) === system &&
        (!claim || db.ownsDeferredPost(job, claim))
      )
    } catch {
      return false
    }
  }
  if (!current()) return "unclaimed" as const
  claim = db.claimCronOccurrence(job, Date.now(), null)
  if (!claim) return "unclaimed" as const
  const dispatchId = claim
  let settled = false
  function finish(outcome: DeferredPostOutcome) {
    db.atomic(() => {
      if (!current()) throw unavailable()
      recordDeferredPostOutcome(db, job, thread, outcome, undefined, Date.now())
      db.deleteCronJob(job.id, owner, { keepNotices: true })
    })
    settled = true
    return outcome.kind
  }
  try {
    if (!current()) throw unavailable()
    if (waitingQuestion(db, owner, thread))
      return finish({ kind: "skipped", reason: "waiting_for_user" })
    if (db.placement.activeByGeneration(generation)?.desired === "sleeping") {
      coordinator.start(target, revision)
      revision++
    }
    await coordinator.ensure(target)
    if (!current()) throw unavailable()
    db.touchDesktop(owner)
    const live = () => current() && !waitingQuestion(db, owner, thread)
    const source = coordinator.history(target, live)
    if (!source) throw unavailable()
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    const sessions = sessionRows(
      db,
      await source.read({ kind: "sessions" }, timeout),
    )
    const session = sessions.find((row) => row.id === thread)
    if (
      !source.current() ||
      !session?.title?.trim() ||
      !wakeableSessionRow(session)
    )
      throw unavailable()
    const messages = messagesFor(
      await source.read({ kind: "messages", session: thread }, timeout),
      thread,
    )
    if (!source.current()) throw unavailable()
    const latest = newestTurnAt(messages)
    if (
      latest !== null &&
      latest >= Math.max(job.createdAt, job.atMs ?? job.createdAt) &&
      newestTurnIsPost(messages, job.message)
    )
      return finish({ kind: "delivered" })
    const status = sessionStatus(
      db,
      await source.read({ kind: "status" }, timeout),
    )
    if (!source.current()) throw unavailable()
    const decision = deferredPostDecision({
      sessionExists: true,
      councilClosed: false,
      busy: sessionObservation(status, thread, messages).running,
      newestTurnAt: latest,
      scheduledAt: job.createdAt,
    })
    if (decision === "unverified") throw unavailable()
    if (decision.kind === "skipped") return finish(decision)
    const body = JSON.stringify({
      parts: [{ type: "text", text: job.message }],
      model,
      agent: DEFAULT_STEPS_AGENT,
      ...(system ? { system } : {}),
    })
    if (Buffer.byteLength(body) > 49152 || !source.current() || timeout.aborted)
      throw unavailable()
    // Once submission starts even an SSH failure can mean a delivered turn.
    attempted = true
    await coordinator.prompt(target, live, timeout, thread, body, [])
    if (!source.current()) throw unavailable()
    return finish({ kind: "delivered" })
  } catch {
    if (attempted || !current()) return "uncertain" as const
    if (waitingQuestion(db, owner, thread))
      return finish({ kind: "skipped", reason: "waiting_for_user" })
    return db.atomic(() => {
      if (!current()) return "uncertain" as const
      deferredPostFailure(db, job, "Assigned desktop unavailable")
      settled = true
      return job.runCount + 1 < DEFERRED_POST_MAX_ATTEMPTS
        ? ("retry" as const)
        : ("failed" as const)
    })
  } finally {
    db.finishCronDispatch(job, dispatchId, !settled)
  }
}
