import { api } from "./api"
import type { NoticeItem } from "./notices"
import { nativeNoticeTag, readNativePermission } from "./notify"
import { nativeAllowed } from "./notify-policy"
import { chatThreadPath } from "./routes"

const PUSH_TAG_TTL_MS = 2 * 60 * 1000
const PUSH_SYNC_COOLDOWN_MS = 10 * 60 * 1000
const SW_READY_TIMEOUT_MS = 3_000
const UNSUBSCRIBE_TIMEOUT_MS = 1_500
const recentlyPushedTags = new Map<string, number>()

let login = new AbortController()
let swPromise: Promise<ServiceWorkerRegistration | null> | null = null
let inflightSync: Promise<PushSyncResult> | null = null
let lastPushSyncAt = 0
let lastPushSyncResult: PushSyncResult | null = null
let swListenersAttached = false

export type NativeSupportKind =
  | "supported"
  | "needs_https"
  | "needs_homescreen"
  | "unsupported"

export function readNativeSupport(): NativeSupportKind {
  if (typeof window === "undefined") return "unsupported"
  if (!window.isSecureContext) return "needs_https"
  if (typeof Notification === "undefined") {
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : ""
    const isIos = /iPhone|iPad|iPod/i.test(ua)
    return isIos ? "needs_homescreen" : "unsupported"
  }
  return "supported"
}

export type SwClickPayload = {
  url?: string
  sessionId?: string
  href?: string
  noticeId?: string
  command?: string
  installId?: string
}

const clickListeners = new Set<(payload: SwClickPayload) => void>()

function prunePushedTags(now: number) {
  for (const [tag, at] of recentlyPushedTags) {
    if (now - at > PUSH_TAG_TTL_MS) recentlyPushedTags.delete(tag)
  }
}

export function notePushShown(tag: string) {
  if (!tag) return
  const now = Date.now()
  prunePushedTags(now)
  recentlyPushedTags.set(tag, now)
}

function wasRecentlyPushed(tag: string): boolean {
  const at = recentlyPushedTags.get(tag)
  if (at === undefined) return false
  if (Date.now() - at > PUSH_TAG_TTL_MS) {
    recentlyPushedTags.delete(tag)
    return false
  }
  return true
}

function attachServiceWorkerListener() {
  if (
    swListenersAttached ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return
  }
  swListenersAttached = true
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as
      | ({ type?: unknown } & SwClickPayload & { tag?: unknown })
      | null
    if (!data || typeof data !== "object") return
    if (data.type === "ob-push-shown" && typeof data.tag === "string") {
      notePushShown(data.tag)
      return
    }
    if (data.type === "ob-notification-click") {
      for (const listener of [...clickListeners]) {
        try {
          listener({
            url: typeof data.url === "string" ? data.url : undefined,
            sessionId:
              typeof data.sessionId === "string" ? data.sessionId : undefined,
            href: typeof data.href === "string" ? data.href : undefined,
            noticeId:
              typeof data.noticeId === "string" ? data.noticeId : undefined,
            command:
              typeof data.command === "string" ? data.command : undefined,
            installId:
              typeof data.installId === "string" ? data.installId : undefined,
          })
        } catch {}
      }
    }
  })
}

export function subscribeServiceWorkerClicks(
  listener: (payload: SwClickPayload) => void,
): () => void {
  attachServiceWorkerListener()
  clickListeners.add(listener)
  return () => {
    clickListeners.delete(listener)
  }
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.replace(/-/g, "+").replace(/_/g, "/")
  const pad = (4 - (normalized.length % 4)) % 4
  const binary = atob(normalized + "=".repeat(pad))
  const buffer = new ArrayBuffer(binary.length)
  const out = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function encodeKey(buffer: ArrayBuffer | null): string {
  if (!buffer) return ""
  const bytes = new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(fallback)
      }
    }, ms)
    promise.then(
      (value) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(value)
        }
      },
      () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(fallback)
        }
      },
    )
  })
}

/** Invalidate late callbacks, including browser operations that ignore abort. */
export function resetPushClientState() {
  login.abort()
  login = new AbortController()
  swPromise = null
  inflightSync = null
  lastPushSyncAt = 0
  lastPushSyncResult = null
  recentlyPushedTags.clear()
}

export function ensureServiceWorker(
  readyTimeoutMs = SW_READY_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration | null> {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return Promise.resolve(null)
  }
  attachServiceWorkerListener()
  if (!swPromise) {
    const { signal } = login
    swPromise = navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then(async (reg) => {
        const ready = await withTimeout<ServiceWorkerRegistration | null>(
          navigator.serviceWorker.ready,
          readyTimeoutMs,
          null,
        )
        if (ready) return ready
        if (reg.active) return reg
        if (!signal.aborted) swPromise = null
        return null
      })
      .catch(() => {
        if (!signal.aborted) swPromise = null
        return null
      })
  }
  return swPromise
}

export type PushSyncResult = {
  ok: boolean
  subscribed: boolean
  endpoint?: string
  reason?: string
}

export function syncPushSubscription(opts?: {
  force?: boolean
  now?: number
}): Promise<PushSyncResult> {
  if (readNativePermission() !== "granted") {
    return Promise.resolve({ ok: false, subscribed: false, reason: "permission" })
  }
  const now = opts?.now ?? Date.now()
  if (
    !opts?.force &&
    lastPushSyncResult?.subscribed &&
    now - lastPushSyncAt < PUSH_SYNC_COOLDOWN_MS
  ) {
    return Promise.resolve(lastPushSyncResult)
  }
  if (inflightSync) return inflightSync
  const { signal } = login
  const cancelled = { ok: false, subscribed: false, reason: "cancelled" }
  inflightSync = (async (): Promise<PushSyncResult> => {
    const reg = await ensureServiceWorker()
    if (signal.aborted) return cancelled
    if (!reg) {
      return { ok: false, subscribed: false, reason: "no_service_worker" }
    }
    if (!("pushManager" in reg) || !reg.pushManager) {
      return { ok: true, subscribed: false, reason: "no_push_manager" }
    }
    try {
      const cfg = await api<{ publicKey?: string }>("/api/push/config", { signal })
      if (signal.aborted) return cancelled
      const publicKey = cfg?.publicKey?.trim()
      if (!publicKey) {
        return { ok: false, subscribed: false, reason: "no_vapid_key" }
      }
      const appServerKey = urlBase64ToUint8Array(publicKey)
      let sub = await reg.pushManager.getSubscription()
      if (signal.aborted) return cancelled
      if (sub) {
        const existingKey = sub.options?.applicationServerKey
        if (
          existingKey &&
          !bytesEqual(new Uint8Array(existingKey), appServerKey)
        ) {
          await sub.unsubscribe().catch(() => {})
          if (signal.aborted) return cancelled
          sub = null
        }
      }
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey,
        })
        if (signal.aborted) return cancelled
      }
      const p256dh = encodeKey(sub.getKey("p256dh"))
      const auth = encodeKey(sub.getKey("auth"))
      if (!sub.endpoint || !p256dh || !auth) {
        return { ok: false, subscribed: false, reason: "missing_keys" }
      }
      await api("/api/push/subscribe", {
        method: "POST",
        signal,
        body: JSON.stringify({
          endpoint: sub.endpoint,
          keys: { p256dh, auth },
        }),
      })
      if (signal.aborted) return cancelled
      const result: PushSyncResult = {
        ok: true,
        subscribed: true,
        endpoint: sub.endpoint,
      }
      lastPushSyncAt = opts?.now ?? Date.now()
      lastPushSyncResult = result
      return result
    } catch (err) {
      return {
        ok: false,
        subscribed: false,
        reason: err instanceof Error ? err.message : "subscribe_failed",
      }
    }
  })().finally(() => {
    if (!signal.aborted) inflightSync = null
  })
  return inflightSync
}

/**
 * Unsubscribe the current browser device from Web Push. Bounded by a short
 * timeout so logout is never blocked if the push service or network stalls.
 */
export async function unsubscribePush(opts?: {
  notifyServer?: boolean
  timeoutMs?: number
}): Promise<void> {
  resetPushClientState()
  const { signal } = login
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return
  }
  const notifyServer = opts?.notifyServer !== false
  const timeoutMs = opts?.timeoutMs ?? UNSUBSCRIBE_TIMEOUT_MS
  await withTimeout(
    (async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration("/")
        if (signal.aborted) return
        const sub = await reg?.pushManager?.getSubscription()
        if (!sub || signal.aborted) return
        const endpoint = sub.endpoint
        const tasks: Promise<unknown>[] = [sub.unsubscribe().catch(() => {})]
        if (notifyServer && endpoint) {
          tasks.push(
            api("/api/push/unsubscribe", {
              method: "POST",
              signal,
              body: JSON.stringify({ endpoint }),
            }).catch(() => {}),
          )
        }
        await Promise.allSettled(tasks)
      } catch {}
    })(),
    timeoutMs,
    undefined,
  )
}

function noticeUrl(notice: Pick<NoticeItem, "sessionId" | "href">): string {
  if (notice.sessionId) return chatThreadPath(notice.sessionId)
  if (notice.href?.startsWith("/")) return notice.href
  return "/"
}

/**
 * Show a native OS/browser notification using ServiceWorkerRegistration
 * (`showNotification`) first — required on Android Chrome, iOS Safari PWAs,
 * and reliable on desktop — with a bounded fallback to `new Notification(...)`.
 */
export async function showBrowserNotification(
  notice: Pick<
    NoticeItem,
    | "id"
    | "kind"
    | "channel"
    | "title"
    | "body"
    | "sessionId"
    | "href"
    | "dedupeKey"
    | "command"
    | "installId"
  >,
  onOpenNotice?: (notice: NoticeItem) => void,
  opts?: { force?: boolean; fullNotice?: NoticeItem; readyTimeoutMs?: number },
): Promise<boolean> {
  const { signal } = login
  const tag = nativeNoticeTag(notice)
  // Service Worker readiness and duplicate detection both yield to other
  // events, including logout, a policy update or a matching Web Push.
  const allowed = () =>
    !signal.aborted &&
    readNativePermission() === "granted" &&
    (!notice.channel || nativeAllowed(notice.channel, notice.sessionId)) &&
    (opts?.force || !wasRecentlyPushed(tag))
  if (!allowed()) return false
  const url = noticeUrl(notice)

  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    const reg = await ensureServiceWorker(opts?.readyTimeoutMs)
    if (reg && typeof reg.showNotification === "function") {
      try {
        if (!opts?.force && typeof reg.getNotifications === "function") {
          const existing = await reg.getNotifications({ tag }).catch(() => [])
          if (existing.length > 0) return false
        }
        if (!allowed()) return false
        await reg.showNotification(notice.title, {
          body: notice.body,
          icon: "/icons/icon-192.png",
          tag,
          data: {
            url,
            kind: notice.kind,
            sessionId: notice.sessionId,
            href: notice.href,
            noticeId: notice.id,
            command: notice.command,
            installId: notice.installId,
          },
        })
        reg.active?.postMessage({ type: "ob-notice-shown", tag })
        return true
      } catch {
        // Fall through to Window Notification constructor below.
      }
    }
  }

  try {
    if (!allowed()) return false
    const note = new Notification(notice.title, {
      body: notice.body,
      icon: "/icons/icon-192.png",
      tag,
    })
    note.onclick = () => {
      if (signal.aborted) return note.close()
      window.focus()
      if (onOpenNotice && opts?.fullNotice) onOpenNotice(opts.fullNotice)
      note.close()
    }
    return true
  } catch {
    return false
  }
}

/** A browser prompt can outlive the dashboard that requested it. */
export async function requestNativePermission() {
  const { signal } = login
  const permission = await Notification.requestPermission()
  signal.throwIfAborted()
  return permission
}

export async function sendTestBrowserNotification(
  fr = true,
): Promise<{ ok: boolean; via: "push" | "local" | "none" }> {
  if (readNativePermission() !== "granted") return { ok: false, via: "none" }
  const { signal } = login
  const synced = await syncPushSubscription({ force: true })
  if (signal.aborted) return { ok: false, via: "none" }
  if (synced.subscribed && synced.endpoint) {
    try {
      const res = await api<{ sent?: number }>("/api/push/test", {
        method: "POST",
        signal,
        body: JSON.stringify({ endpoint: synced.endpoint }),
      })
      if ((res.sent ?? 0) > 0) return { ok: true, via: "push" }
    } catch {
      // Push service unreachable (e.g. offline/local dev) — fall back to local SW notification.
    }
  }
  if (signal.aborted) return { ok: false, via: "none" }
  const shown = await showBrowserNotification(
    {
      id: `test-${Date.now()}`,
      kind: "reply",
      title: "open-bot",
      body: fr
        ? "Les notifications du navigateur sont actives sur cet appareil."
        : "Browser notifications are active on this device.",
    },
    undefined,
    { force: true },
  )
  return { ok: shown, via: shown ? "local" : "none" }
}
