import { pauseDeliveryForMessage } from "./plugin-delivery"
import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"
import type { Review } from "./plugin-council"

const MAX_CORRECTIONS = 6
const MAX_STALLED = 2
const MAX_FINDINGS = 128

// Record only the dispatch time and thread of successful dashboard submissions.
// A council wake, tool call or card answer must never grant another budget.
type Submission = { sessionId: string; at: number }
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
    pauseDeliveryForMessage(db,userId,sessionId,at)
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

type Baseline = {
  required: string[]
  changes: string[]
  requiredCount: number
  deficit: number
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
    requiredCount < previous.requiredCount ||
    (requiredCount === previous.requiredCount && deficit < previous.deficit)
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

export function reviewProgress(row: Review) {
  const policy = row.policy
  if (!policy) return
  const result = policy.assessed
  const stalled = result?.baseline.stalled ?? policy.baseline?.stalled ?? 0
  const remaining = MAX_CORRECTIONS - policy.corrections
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
  return {
    corrections: policy.corrections,
    remaining,
    stalled,
    stop,
    canResume: !stop && !row.approvedAt && !policy.resumed,
    findings: result?.findings,
    ...(stop
      ? {
          message: `${reasons[stop]} Stop editing. Record and close the council when idle. Summarize unresolved findings and the scope or design decision needed. Do not ask for another cycle.`,
        }
      : {}),
  }
}

export function nextReviewPolicy(
  db: Db,
  userId: string,
  creatorId: string,
  previous: Review | undefined,
  newRequest: boolean,
): ReviewPolicy {
  const last = previous?.policy
  const initial = { version: 1 as const, startedAt: Date.now(), corrections: 0 }
  if (!previous || !last) return initial
  if (newRequest) {
    const after = last.completedAt ?? last.startedAt
    if (
      !submissions(db, userId).some(
        (s) => s.sessionId === creatorId && s.at > after,
      )
    )
      throw new HttpError(
        409,
        "A new task needs a fresh dashboard message in the coordinating chat. Do not request another cycle.",
        "review_request_required",
      )
    return initial
  }
  const progress = reviewProgress(previous)!
  if (progress.stop || !progress.remaining)
    throw new HttpError(
      409,
      progress.message ??
        `${reasons.limit} Stop editing and summarize outstanding work.`,
      "review_paused",
      { progress },
    )
  return {
    ...initial,
    corrections: last.corrections + 1,
    baseline: last.assessed?.baseline ?? last.baseline,
  }
}
