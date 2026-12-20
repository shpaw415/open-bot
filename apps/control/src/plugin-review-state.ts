import type { Db } from "@open-bot/db"

export const VIEW_ROOT = "/home/agent/.open-bot/review-views"
export const VIEW_DIR_PATTERN =
  /^\/home\/agent\/\.open-bot\/review-views\/[a-f0-9-]{8,64}$/

export type ReviewRef = {
  path: string
  revision: string
  councilId: string
  name: string
  members?: { sessionId: string }[]
  approvedAt?: number
  outcome?: { revision: string }
  viewDir?: string
}

export function reviewKey(userId: string) {
  return `plugin_reviews:${userId}`
}

export function reviewForCouncil(
  db: Db,
  userId: string,
  councilId: string,
): ReviewRef | undefined {
  const raw = db.getSetting(reviewKey(userId))
  if (!raw) return undefined
  try {
    const list = JSON.parse(raw) as ReviewRef[]
    return Array.isArray(list)
      ? list.find((r) => r.councilId === councilId)
      : undefined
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
