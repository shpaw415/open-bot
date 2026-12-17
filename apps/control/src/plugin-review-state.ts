import type { Db } from "@open-bot/db"

export const VIEW_ROOT = "/home/agent/.open-bot/review-views"
export const VIEW_DIR_PATTERN =
  /^\/home\/agent\/\.open-bot\/review-views\/[a-f0-9-]{8,64}$/

export type ReviewRef = {
  path: string
  revision: string
  councilId: string
  name: string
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
