import type { Db } from "@open-bot/db"
import {
  channelAllowed,
  emptyNotifyPolicy,
  isNotifyChannel,
  isNotifyPolicyEmpty,
  MAX_THREAD_NOTIFY_RULES,
  type NotifyChannel,
  type NotifyPolicy,
  parseNotifyPolicy,
  type ThreadNotifyRule,
  validNotifySessionId,
} from "../../../packages/notify-policy"

/**
 * Per-user native-notification policy (Config → Notifications, and a
 * conversation's ⋯ menu). It is read where Web Push decides to send, so the
 * rule a user sets in a tab also holds when no tab is open. The dashboard
 * applies the same contract (`packages/notify-policy`) to its in-tab
 * notifications.
 *
 * Stored as one JSON value under `app_settings` (`notify_policy:<userId>`),
 * like the other per-account preferences; nothing to migrate.
 */

const PREFIX = "notify_policy:"

export function notifyPolicySettingKey(userId: string): string {
  return `${PREFIX}${userId}`
}

export function readNotifyPolicy(db: Db, userId: string): NotifyPolicy {
  const raw = db.getSetting(notifyPolicySettingKey(userId))
  if (!raw) return emptyNotifyPolicy()
  try {
    return parseNotifyPolicy(JSON.parse(raw))
  } catch {
    return emptyNotifyPolicy()
  }
}

/**
 * The delivery gate: may this native notification reach the user's screen?
 * `sessionId` is the conversation the notice is about, when it names one.
 */
export function nativeNotificationAllowed(
  db: Db,
  userId: string,
  channel: NotifyChannel,
  sessionId?: string,
): boolean {
  return channelAllowed(readNotifyPolicy(db, userId), channel, sessionId)
}

/** Writes the normalized policy; an empty one clears the row. */
function writeNotifyPolicy(
  db: Db,
  userId: string,
  policy: NotifyPolicy,
): NotifyPolicy {
  const stored = parseNotifyPolicy(policy)
  db.setSetting(
    notifyPolicySettingKey(userId),
    isNotifyPolicyEmpty(stored) ? "" : JSON.stringify(stored),
  )
  return stored
}

export type NotifyPolicyPatchResult =
  | { ok: true; policy: NotifyPolicy }
  | { ok: false; status: 400; error: string }

function refused(error: string): NotifyPolicyPatchResult {
  return { ok: false, status: 400, error }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/** An unknown key is echoed back, bounded and quoted — never taken as a rule. */
function quoted(key: string): string {
  return JSON.stringify(key.slice(0, 64))
}

/**
 * Applies one edit as a per-key merge, so two surfaces (a switch on the
 * settings page, a conversation's menu) and two devices never overwrite each
 * other's rules by writing back a whole policy they read earlier. A `null`
 * value clears its key. Unknown fields, types and values are refused, never
 * sanitized into something the user did not ask for.
 */
export function patchNotifyPolicy(
  db: Db,
  userId: string,
  patch: unknown,
): NotifyPolicyPatchResult {
  if (!isRecord(patch)) return refused("body must be an object")
  for (const key of Object.keys(patch)) {
    if (key !== "types" && key !== "threads" && key !== "reset")
      return refused(
        `unknown field ${quoted(key)} — send types, threads or reset`,
      )
  }
  if (patch.reset !== undefined) {
    if (
      patch.reset !== true ||
      patch.types !== undefined ||
      patch.threads !== undefined
    )
      return refused(
        "reset must be true and cannot be combined with types or threads",
      )
    return {
      ok: true,
      policy: writeNotifyPolicy(db, userId, emptyNotifyPolicy()),
    }
  }
  const current = readNotifyPolicy(db, userId)
  const types = { ...current.types }
  const threads = { ...current.threads }
  if (patch.types !== undefined) {
    if (!isRecord(patch.types)) return refused("types must be an object")
    for (const [key, value] of Object.entries(patch.types)) {
      if (!isNotifyChannel(key))
        return refused(`unknown notification type ${quoted(key)}`)
      if (value === null) delete types[key]
      else if (typeof value === "boolean") types[key] = value
      else return refused(`types.${key} must be true, false or null`)
    }
  }
  if (patch.threads !== undefined) {
    if (!isRecord(patch.threads)) return refused("threads must be an object")
    for (const [id, value] of Object.entries(patch.threads)) {
      // The id is never echoed: it is the user's own data, not an explanation.
      if (!validNotifySessionId(id))
        return refused("a conversation rule must be keyed by a conversation id")
      if (value === null) delete threads[id]
      else if (value === "allow" || value === "mute")
        threads[id] = value as ThreadNotifyRule
      else return refused('a conversation rule must be "allow", "mute" or null')
    }
    if (Object.keys(threads).length > MAX_THREAD_NOTIFY_RULES)
      return refused(
        `too many conversation rules (${MAX_THREAD_NOTIFY_RULES} max) — remove some first`,
      )
  }
  return { ok: true, policy: writeNotifyPolicy(db, userId, { types, threads }) }
}

/** A deleted conversation takes its rule with it. */
export function clearThreadNotifyRule(
  db: Db,
  userId: string,
  sessionId: string,
): void {
  const current = readNotifyPolicy(db, userId)
  if (!Object.hasOwn(current.threads, sessionId)) return
  const threads = { ...current.threads }
  delete threads[sessionId]
  writeNotifyPolicy(db, userId, { types: current.types, threads })
}
