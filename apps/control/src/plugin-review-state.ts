import type { Db } from "@open-bot/db"
import { reviewReplayErrors } from "./cli-bridge/providers"
import type { Review, ReviewDiagnostic } from "./plugin-council"

export const VIEW_ROOT = "/home/agent/.open-bot/review-views"
export const VIEW_DIR_PATTERN =
  /^\/home\/agent\/\.open-bot\/review-views\/[a-f0-9-]{8,64}$/

export type ReviewRef = {
  path: string
  revision: string
  councilId: string
  name: string
  members?: Review["members"]
  policy?: Review["policy"]
  lastAttempt?: Review["lastAttempt"]
  approvedAt?: number
  outcome?: { revision: string }
  viewDir?: string
}

// An interrupted turn may have no structured bridge error. finish records
// turn_not_done only after checking status, prompt and model binding.
export function terminalReviewError(reason: string) {
  return reason === "turn_not_done" || Object.hasOwn(reviewReplayErrors, reason)
}

// A terminal turn failure or a failed replacement after the one allowed
// recovery lets the owner close after finish. Neither is a release receipt.
// A resume changes session IDs, invalidating the prior attempt for closure.
export function recordedTerminalFailure(review: ReviewRef) {
  const attempt = review.lastAttempt
  const exhausted = review.policy?.resumed && review.policy.recoveryFailed
  const terminal = ({ status, reason }: ReviewDiagnostic) => {
    if (!reason) return false
    if (status === "invalid_report")
      return exhausted || terminalReviewError(reason)
    return exhausted && (
      (status === "missing" && reason === "membership_changed") ||
      (status === "unbound" && (reason === "prompt_mismatch" || reason === "model_mismatch"))
    )
  }
  if (
    !attempt ||
    attempt.revision !== review.revision ||
    !review.members?.length ||
    !Array.isArray(attempt.diagnostics) ||
    !attempt.diagnostics.some(terminal) ||
    attempt.diagnostics.length !== review.members.length
  )
    return false
  return review.members.every(({ role, sessionId }) => {
    const diagnostic = attempt.diagnostics.find(
      (d) => d.role === role && d.sessionId === sessionId,
    )
    if (!diagnostic || !sessionId) return false
    const { status } = diagnostic
    return (
      status === "approved" ||
      status === "receipt" ||
      status === "changes_requested" ||
      terminal(diagnostic)
    )
  })
}

export function reviewKey(userId: string) {
  return `plugin_reviews:${userId}`
}

// Older, unscored councils could retain a prior approval alongside a failed
// re-read. Never revive those receipts on close, check or a second finish.
export function readReviews(db: Db, userId: string): Review[] {
  const rows: Review[] = JSON.parse(db.getSetting(reviewKey(userId)) ?? "[]")
  for (const row of rows) {
    const attempt = row.lastAttempt
    if (!attempt || attempt.revision !== row.revision || !Array.isArray(attempt.diagnostics))
      continue
    for (const d of attempt.diagnostics) {
      if (d?.status !== "invalid_report" || !d.reason || !terminalReviewError(d.reason))
        continue
      delete row.savedReports?.[d.role]
      delete row.outcome
      delete row.approvedAt
    }
  }
  return rows
}

export function reviewForCouncil(
  db: Db,
  userId: string,
  councilId: string,
): ReviewRef | undefined {
  try {
    return readReviews(db, userId).find((r) => r.councilId === councilId)
  } catch {
    return undefined
  }
}

/**
 * The command that resumes a stalled reviewer of a plugin review council, or
 * null for any other council. A reviewer is never resumed by a post: the
 * control plane refuses it, and a second prompt would void the report.
 */
export function councilResumeCommand(
  db: Db,
  userId: string,
  councilId: string | null | undefined,
): string | null {
  if (!councilId?.startsWith("plugin-review:")) return null
  const path = reviewForCouncil(db, userId, councilId)?.path || "DIR"
  const arg = /^[a-zA-Z0-9._/-]+$/.test(path)
    ? path
    : `'${path.replaceAll("'", "'\\''")}'`
  return `ob-plugin council resume ${arg}`
}

/** The sentence every wake and relaunch hint of a plugin review council uses. */
export function councilResumeLine(command: string): string {
  return `A post to a reviewer is refused because a second prompt would void its report. For a permitted retry after all reviewers are idle, use \`${command}\` to rerun missing or unapproved roles.`
}
