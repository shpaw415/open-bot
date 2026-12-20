/**
 * The dashboard's copy of the native-notification policy
 * (`packages/notify-policy`): which alerts may leave the page as browser or
 * system notifications, with their sound — per type and per conversation.
 *
 * The server keeps the policy (so Web Push follows it with no tab open) and
 * echoes every change on the event stream. This store applies an edit at
 * once, writes it through in order, and never lets an older answer paint over
 * a newer edit. The bell's history, the unread marks and the in-page toasts
 * read nothing here.
 */
import { useSyncExternalStore } from "react"
import {
  channelAllowed,
  emptyNotifyPolicy,
  NOTIFY_CHANNEL_SPECS,
  type NotifyChannel,
  type NotifyPolicy,
  parseNotifyPolicy,
  type ThreadNotifyRule,
} from "../../../packages/notify-policy"
import { ApiHttpError, api } from "./api"

export {
  NOTIFY_CHANNEL_SPECS,
  channelAllowed,
  emptyNotifyPolicy,
  parseNotifyPolicy,
}
export type { NotifyChannel, NotifyPolicy, ThreadNotifyRule }

const PATH = "/api/notifications/policy"
const CACHE_PREFIX = "ob-notify-policy:"
/** The hub event the control plane emits after every accepted edit. */
export const NOTIFY_POLICY_EVENT = "notify.policy"

let userId = ""
/** What this tab applies right now — it may hold an edit still being written. */
let policy: NotifyPolicy = emptyNotifyPolicy()
/** The last policy the server, or this browser's cache for the account, confirmed. */
let confirmed: NotifyPolicy = emptyNotifyPolicy()
const listeners = new Set<() => void>()

let chain: Promise<unknown> = Promise.resolve()
/** Edits queued or in flight. */
let pending = 0
/** Sequence number of the last edit enqueued; only its answer is painted. */
let latest = 0
/**
 * The last server copy that arrived while an edit was in flight. It is kept
 * until the edits land: if it holds a rule the last answer lacks, it came
 * from a write the answer predates, and the policy is read again.
 */
let pendingEcho: NotifyPolicy | null = null
let cacheListenerAttached = false

function emit() {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // a broken listener must not break the store
    }
  }
}

function cacheKey(id: string): string {
  return `${CACHE_PREFIX}${id}`
}

function readCache(id: string): NotifyPolicy {
  try {
    const raw = localStorage.getItem(cacheKey(id))
    return raw ? parseNotifyPolicy(JSON.parse(raw)) : emptyNotifyPolicy()
  } catch {
    return emptyNotifyPolicy()
  }
}

function writeCache(next: NotifyPolicy) {
  if (!userId) return
  try {
    localStorage.setItem(cacheKey(userId), JSON.stringify(next))
  } catch {
    // private mode or a full store: the next sign-in reads the server again
  }
}

/** Another account's copy is never read again on this browser. */
function pruneCache() {
  try {
    const keep = cacheKey(userId)
    // Backwards, so a removal never shifts the indexes still to come.
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index)
      if (key?.startsWith(CACHE_PREFIX) && key !== keep)
        localStorage.removeItem(key)
    }
  } catch {}
}

function paint(next: NotifyPolicy, confirm: boolean) {
  policy = next
  if (confirm) {
    confirmed = next
    writeCache(next)
  }
  emit()
}

/**
 * A policy the server, or this browser's cache, hands over. It is applied
 * only while no edit is in flight — an older copy would un-paint an edit
 * still being written — and answers whether it was applied now. A copy that
 * arrives mid-flight is kept and compared with the last answer (see
 * `carriesSomethingNewer`).
 */
export function acceptNotifyPolicy(raw: unknown): boolean {
  const next = parseNotifyPolicy(raw)
  if (pending > 0) {
    pendingEcho = next
    return false
  }
  paint(next, true)
  return true
}

/**
 * Whether a copy kept during an edit holds a rule the edit's answer lacks or
 * contradicts. The hub echoes every accepted write, so the copies that
 * arrive mid-flight are usually this tab's own echoes — an equal copy, or an
 * earlier one whose rules the answer all carries — and those need nothing. A
 * rule the answer does not hold came from a write the answer predates: most
 * often another device's, in the same instant.
 */
function carriesSomethingNewer(
  kept: NotifyPolicy,
  answered: NotifyPolicy,
): boolean {
  for (const [key, value] of Object.entries(kept.types)) {
    if (answered.types[key as NotifyChannel] !== value) return true
  }
  for (const [key, value] of Object.entries(kept.threads)) {
    const held = Object.hasOwn(answered.threads, key)
      ? answered.threads[key]
      : undefined
    if (held !== value) return true
  }
  return false
}

async function fetchPolicy(): Promise<NotifyPolicy> {
  return parseNotifyPolicy(await api<unknown>(PATH))
}

/**
 * Reads the server's policy again — a settings page opening, a socket
 * settling after a dropped copy. An unreachable server changes nothing: the
 * copy in hand keeps applying.
 */
export async function refreshNotifyPolicy(): Promise<void> {
  if (!userId) return
  const forUser = userId
  try {
    const next = await fetchPolicy()
    if (forUser !== userId) return
    acceptNotifyPolicy(next)
  } catch {
    // Offline, or an older control plane: the copy in hand keeps applying.
  }
}

/**
 * Signs the store onto an account. The account's cached copy answers at
 * once, so the first event after a reload is already decided; the server's
 * copy follows. Edits of the previous account can no longer paint.
 */
export async function loadNotifyPolicy(nextUserId: string): Promise<void> {
  if (!nextUserId) return
  attachCacheListener()
  if (nextUserId !== userId) {
    userId = nextUserId
    latest += 1
    pendingEcho = null
    confirmed = readCache(nextUserId)
    paint(confirmed, false)
    pruneCache()
  }
  await refreshNotifyPolicy()
}

/**
 * Same browser, another tab, sockets down: the copy each confirmed change
 * writes is the fallback path between tabs.
 */
function attachCacheListener() {
  if (cacheListenerAttached || typeof window === "undefined") return
  cacheListenerAttached = true
  window.addEventListener("storage", (event) => {
    if (!userId || event.key !== cacheKey(userId) || !event.newValue) return
    try {
      acceptNotifyPolicy(JSON.parse(event.newValue))
    } catch {}
  })
}

/** Test-only: forgets the account, the copies and the queue. */
export function resetNotifyPolicyStore(): void {
  userId = ""
  policy = emptyNotifyPolicy()
  confirmed = emptyNotifyPolicy()
  chain = Promise.resolve()
  pending = 0
  latest += 1
  pendingEcho = null
}

export function readNotifyPolicy(): NotifyPolicy {
  return policy
}

export function subscribeNotifyPolicy(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useNotifyPolicy(): NotifyPolicy {
  return useSyncExternalStore(
    subscribeNotifyPolicy,
    readNotifyPolicy,
    readNotifyPolicy,
  )
}

/** May this native notification leave the page? Read at delivery time. */
export function nativeAllowed(
  channel: NotifyChannel,
  sessionId?: string,
): boolean {
  return channelAllowed(policy, channel, sessionId)
}

/** The type's own rule: `null` is the default (allowed). */
export function typeRule(channel: NotifyChannel): boolean | null {
  return policy.types[channel] ?? null
}

/** The conversation's own rule: `null` follows the type rules. */
export function threadRule(sessionId: string): ThreadNotifyRule | null {
  return Object.hasOwn(policy.threads, sessionId)
    ? policy.threads[sessionId]
    : null
}

/**
 * A control plane that predates the route (a dashboard-only deploy against an
 * older one) answers 404: the edit is not refused, the server is simply not
 * there yet. Surfaces name that instead of a bare "Not Found".
 */
export function notifyPolicyUnsupported(caught: unknown): boolean {
  return caught instanceof ApiHttpError && caught.status === 404
}

async function sendEdit(body: unknown): Promise<NotifyPolicy> {
  return parseNotifyPolicy(
    await api<unknown>(PATH, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  )
}

/**
 * Applies `optimistic` at once, then writes `body` — behind every edit
 * queued before it, so two quick toggles (or two surfaces) land in order and
 * each answer reflects the ones before. Only the last queued edit's answer
 * is painted: an earlier answer would not carry the later edit. A failed
 * edit re-reads the server; if that fails too, the last confirmed copy
 * returns, so the switches never show a rule the server refused.
 */
function edit(optimistic: NotifyPolicy, body: unknown): Promise<NotifyPolicy> {
  const id = ++latest
  const forUser = userId
  pending += 1
  paint(optimistic, false)
  const run = async (): Promise<NotifyPolicy> => {
    try {
      const answered = await sendEdit(body)
      if (forUser === userId) {
        if (id === latest) {
          // The answer is the server's state after this write; a copy kept
          // meanwhile only matters if it holds a rule the answer lacks.
          if (!pendingEcho || !carriesSomethingNewer(pendingEcho, answered))
            pendingEcho = null
          paint(answered, true)
        } else confirmed = answered
      }
      return answered
    } catch (caught) {
      if (forUser === userId && id === latest) {
        try {
          // Fresher than anything kept during the edit.
          const fresh = await fetchPolicy()
          pendingEcho = null
          paint(fresh, true)
        } catch {
          pendingEcho = null
          paint(confirmed, false)
        }
      }
      throw caught
    } finally {
      pending = Math.max(0, pending - 1)
      if (pending === 0 && pendingEcho) {
        pendingEcho = null
        void refreshNotifyPolicy()
      }
    }
  }
  const result = chain.then(run, run)
  chain = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

/**
 * The map with one key replaced or removed. Own data properties throughout,
 * whatever the key: a rule map is a plain record on both sides.
 */
function withRule<M extends object>(map: M, key: string, value: unknown): M {
  const entries: [string, unknown][] = []
  for (const [id, current] of Object.entries(map)) {
    if (id !== key && current !== undefined) entries.push([id, current])
  }
  if (value !== null) entries.push([key, value])
  return Object.fromEntries(entries) as M
}

/**
 * Allow or deny a type. Allowing clears the rule rather than storing an
 * explicit `true`: both read the same, and a cleared rule follows the
 * default again.
 */
export function setNotifyType(
  channel: NotifyChannel,
  allowed: boolean,
): Promise<NotifyPolicy> {
  const types = withRule(policy.types, channel, allowed ? null : false)
  return edit(
    { types, threads: policy.threads },
    {
      types: { [channel]: allowed ? null : false },
    },
  )
}

/** A conversation's own rule; `null` returns it to the type rules. */
export function setThreadRule(
  sessionId: string,
  rule: ThreadNotifyRule | null,
): Promise<NotifyPolicy> {
  const threads = withRule(policy.threads, sessionId, rule)
  return edit(
    { types: policy.types, threads },
    {
      threads: { [sessionId]: rule },
    },
  )
}

/** Every rule at once: the default, allowed everywhere. */
export function resetNotifyRules(): Promise<NotifyPolicy> {
  return edit(emptyNotifyPolicy(), { reset: true })
}
