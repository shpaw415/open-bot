import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"
import type { Review } from "./plugin-council"
import { pauseDeliveryForMessage } from "./plugin-delivery"

const MAX_CORRECTIONS = 6
const MAX_STALLED = 2
const MAX_FINDINGS = 128

// Store no prompt text. The coordinator interprets the user's request.
// A council wake, tool call or card answer must never grant another budget.
type Submission = { sessionId: string; at: number; used?: true }
function submissions(db: Db, userId: string): Submission[] {
  return JSON.parse(db.getSetting(`plugin_review_requests:${userId}`) ?? "[]")
}

export function recordReviewRequest(
  db: Db,
  userId: string,
  sessionId: string,
  at: number,
) {
  if (!sessionId || sessionId.length > 160) return
  // Never cause a delivered chat message to be retried if storage is down.
  try {
    pauseDeliveryForMessage(db, userId, sessionId, at)
    const key = `plugin_review_requests:${userId}`
    const stored = db.getSetting(key)
    if (!stored) return // No tracked plugin reviews for this account.
    const entries = JSON.parse(stored) as Submission[]
    if (entries.some((s) => s.sessionId === sessionId && s.at >= at)) return
    const recent = entries.filter((s) => s.sessionId !== sessionId)
    recent.push({ sessionId, at })
    db.setSetting(key, JSON.stringify(recent.slice(-64)))
  } catch {
    console.warn("Could not record dashboard submission time for plugin review")
  }
}

// Claim in the same transaction as the renewal. A new-task dispatch reserves
// its submission before contacting reviewers and releases it if nobody starts.
export function claimReviewRequest(
  db: Db,
  userId: string,
  sessionId: string,
  after: number,
) {
  const entries = submissions(db, userId)
  const request = entries.find((s) => s.sessionId === sessionId)
  if (!request || request.used || !(request.at > after))
    throw new HttpError(
      409,
      "This requires fresh direction from the user in the coordinating dashboard chat after the previous review.",
      "review_request_required",
    )
  request.used = true
  db.setSetting(`plugin_review_requests:${userId}`, JSON.stringify(entries))
  return request.at
}

export function releaseReviewRequest(
  db: Db,
  userId: string,
  sessionId: string,
  at: number,
) {
  const entries = submissions(db, userId)
  const request = entries.find((s) => s.sessionId === sessionId && s.at === at)
  if (!request) return // A later message superseded this reservation.
  delete request.used
  db.setSetting(`plugin_review_requests:${userId}`, JSON.stringify(entries))
}

type Metrics = {
  requiredCount: number
  deficit: number
}

function improvedSince(now: Metrics, before: Metrics) {
  return now.requiredCount < before.requiredCount ||
    (now.requiredCount === before.requiredCount && now.deficit < before.deficit)
}

function metrics({ requiredCount, deficit }: Metrics): Metrics {
  return { requiredCount, deficit }
}

type Baseline = Metrics & {
  required: string[]
  changes: string[]
  truncated: boolean
  stalled: number
}

// Only the previous completed assessment is needed. Never advance it on a
// partial finish, retry, show, history read or repeated close.
export type ReviewPolicy = {
  version: 1
  startedAt: number
  completedAt?: number
  corrections: number
  baseline?: Baseline
  assessed?: ReturnType<typeof assessment>
  // Pending lasts until the first new start. Only explicit "until done"
  // carries a benchmark across successive sets of six corrections.
  continuation?: { pending?: true; benchmark?: Metrics }
  resumed?: boolean
  recoveryFailed?: boolean
  dispatchFailures?: string[]
}

export const findingInstructions =
  "Report all material defects together. Prefix each Required: and Change: value with a stable [short-id] for your role. Reuse IDs when wording changes. Recheck earlier issues and record fixes in Checked. For a newly required issue on a follow-up, give file, evidence, impact and fix, then append ' | why: regression: ...' or ' | why: missed: ...' explaining what changed or why the material defect was missed. Use Change for optional polish. Keep speculative improvements out of Required."

// Keep the scored wire format. Unlabelled legacy and checkpoint findings
// retain their full text and get a repeatable ID from the redacted receipt.
function finding(role: string, text: string) {
  const label = /^\[([a-z0-9][a-z0-9._-]{0,47})\]\s+(.+)$/i.exec(text)
  const value = label?.[2] ?? text
  const reason = /\s+\|\s*why:\s*(regression|missed):\s*(\S.*)$/i.exec(value)
  const body = value.slice(0, reason?.index).trim().replace(/\s+/g, " ")
  const id =
    label?.[1]?.toLowerCase() ??
    createHash("sha256").update(body).digest("hex").slice(0, 12)
  return {
    key: `${role}/${id}`,
    justified: Boolean(
      body && reason && !/^(?:none|n\/a|\.\.\.)$/i.test(reason[2].trim()),
    ),
  }
}

function assessment(row: Review) {
  const previous = row.policy?.baseline
  if (!row.outcome || row.outcome.revision !== row.revision) return
  const required = new Set<string>()
  const changes = new Set<string>()
  const unjustified = new Set<string>()
  let requiredCount = 0
  let deficit = 0
  let truncated = false
  for (const report of row.outcome.reports) {
    const count = report.blockerCount ?? report.blockers.length
    requiredCount += count
    deficit += Math.max(
      0,
      Math.round(((report.target ?? 0) - (report.score ?? 0)) * 10),
    )
    if (count !== report.blockers.length && previous)
      unjustified.add(`${report.role}/(truncated)`)
    if (
      count !== report.blockers.length ||
      (report.recommendationCount ?? report.recommendations.length) !==
        report.recommendations.length
    )
      truncated = true
    for (const item of report.blockers) {
      const { key, justified } = finding(report.role, item)
      if (
        required.size >= MAX_FINDINGS ||
        item.endsWith("[report cap reached]")
      ) {
        truncated = true
        if (previous) unjustified.add(`${report.role}/(truncated)`)
        continue
      }
      if (
        previous &&
        (!previous.required.includes(key) || required.has(key)) &&
        !justified
      )
        unjustified.add(key)
      required.add(key)
    }
    for (const item of report.recommendations) {
      if (
        changes.size >= MAX_FINDINGS ||
        item.endsWith("[report cap reached]")
      ) {
        truncated = true
        continue
      }
      changes.add(finding(report.role, item).key)
    }
  }
  // Exchanging one blocker for another is not progress. Measure the total
  // shortfall in tenths over failing roles, never use it to grant approval.
  const improved =
    !!row.approvedAt ||
    !previous ||
    improvedSince({ requiredCount, deficit }, previous)
  const baseline: Baseline = {
    required: [...required],
    changes: [...changes],
    requiredCount,
    deficit,
    truncated,
    stalled: improved ? 0 : previous.stalled + 1,
  }
  const before = new Set([
    ...(previous?.required ?? []),
    ...(previous?.changes ?? []),
  ])
  const current = new Set([...required, ...changes])
  return {
    baseline,
    findings: {
      added: [...current].filter((id) => !before.has(id)),
      remaining: [...current].filter((id) => before.has(id)),
      resolved: truncated ? [] : [...before].filter((id) => !current.has(id)),
      unjustified: [...unjustified],
      truncated: truncated || !!previous?.truncated,
    },
  }
}

const reasons = {
  limit: "The six correction rounds are used up.",
  stalled: "Two corrections made no net progress.",
  justification:
    "New required findings need evidence and an explanation of why they are blocking now.",
  recovery: "The single recovery attempt ended without a complete review.",
}

export function recordReviewAttempt(row: Review) {
  const policy = row.policy
  if (!policy || !row.lastAttempt) return
  if (row.outcome) {
    // Keep the comparison across a transiently incomplete re-read. It can
    // pause further starts but can never stand in for an approval receipt.
    policy.assessed = assessment(row)
    delete policy.recoveryFailed
  } else if (
    policy.resumed &&
    row.lastAttempt.diagnostics.some(
      (d) =>
        d.status === "invalid_report" ||
        d.status === "unbound" ||
        d.status === "missing",
    )
  ) {
    policy.recoveryFailed = true
  }
  if (row.outcome || policy.recoveryFailed)
    policy.completedAt ??= row.lastAttempt.at
}

// An earlier assessment can enforce a pause across an incomplete reread,
// but only the actual completed council can authorize more corrections.
function completeReview(row: Review) {
  const outcome = row.outcome
  return !!row.policy?.completedAt &&
    !!row.policy.assessed &&
    outcome?.revision === row.revision &&
    row.lastAttempt?.revision === row.revision &&
    row.members.length > 0 &&
    outcome.reports.length === row.members.length &&
    row.members.every(({ role }) => outcome.reports.some(
      (r) => r.role === role && r.score !== undefined && r.target !== undefined,
    ))
}

export function reviewProgress(row: Review) {
  const policy = row.policy
  if (!policy) return
  const result = policy.assessed
  const { pending, benchmark } = policy.continuation ?? {}
  const stalled = pending ? 0 : (result?.baseline.stalled ?? policy.baseline?.stalled ?? 0)
  // Compare whole windows too. Alternating better and worse reviews must
  // never generate unlimited corrections. Only a user resets stalls.
  const rollover = !!(
    benchmark && !pending && !row.approvedAt && !policy.recoveryFailed &&
    policy.corrections === MAX_CORRECTIONS && stalled < MAX_STALLED &&
    result && !result.findings.unjustified.length && !result.findings.truncated &&
    completeReview(row) && improvedSince(result.baseline, benchmark)
  )
  const corrections = pending || rollover ? 0 : policy.corrections
  const remaining = MAX_CORRECTIONS - corrections
  const stop = row.approvedAt
    ? null
    : result?.findings.unjustified.length
      ? "justification"
      : policy.recoveryFailed
        ? "recovery"
        : result && remaining === 0
          ? "limit"
          : stalled >= MAX_STALLED
            ? "stalled"
            : null
  const renewable = (stop === "limit" || stop === "stalled" ||
    (!!row.approvedAt && !remaining)) && completeReview(row)
  return {
    corrections,
    remaining,
    stalled,
    stop,
    renewable,
    ...(policy.continuation && (!row.approvedAt || pending)
      ? { continuation: benchmark ? "until-done" : "once", renewed: !!pending || rollover }
      : {}),
    canResume: !stop && !pending && !rollover && !row.approvedAt && !policy.resumed,
    findings: result?.findings,
    ...(stop
      ? {
          message: `${reasons[stop]} Stop editing. Record and close the council when idle. Summarize unresolved findings.${renewable ? " Only on fresh user direction in the original chat, run ob-plugin council continue DIR --from SESSION before editing. Add --until-done only when explicitly requested." : " Explain the decision or recovery needed."}`,
        }
      : {}),
  }
}

export function renewReview(
  db: Db,
  userId: string,
  row: Review,
  untilDone: boolean,
) {
  const policy = row.policy
  const result = policy?.assessed
  if (!policy?.completedAt || !row.creatorId || !row.effort || !result ||
      !reviewProgress(row)?.renewable)
    throw new HttpError(
      409,
      "Only a completed review paused for the correction limit or stalled progress can continue.",
      "review_continuation",
    )
  if (untilDone && result.findings.truncated)
    throw new HttpError(
      409,
      "A truncated report cannot establish progress. Continue without --until-done for one set of corrections.",
      "review_continuation",
    )
  claimReviewRequest(db, userId, row.creatorId, policy.completedAt)
  policy.continuation = {
    pending: true,
    ...(untilDone ? { benchmark: metrics(result.baseline) } : {}),
  }
}

export function nextReviewPolicy(
  previous: Review | undefined,
  newRequest: boolean,
): ReviewPolicy {
  const last = previous?.policy
  const initial = { version: 1 as const, startedAt: Date.now(), corrections: 0 }
  if (!previous || !last || newRequest) return initial
  const progress = reviewProgress(previous)!
  if (progress.stop || !progress.remaining)
    throw new HttpError(
      409,
      progress.message ??
        `${reasons.limit} Complete the approved handoff or obtain user direction before further edits.`,
      "review_paused",
      { progress },
    )
  const baseline = last.assessed?.baseline ?? last.baseline
  const next: ReviewPolicy = {
    ...initial,
    corrections: progress.corrections + 1,
    baseline: last.continuation?.pending && baseline ? { ...baseline, stalled: 0 } : baseline,
  }
  if (progress.continuation) {
    next.continuation = {}
    if (last.continuation?.benchmark)
      next.continuation.benchmark = progress.renewed && baseline
        ? metrics(baseline)
        : last.continuation.benchmark
  }
  return next
}
