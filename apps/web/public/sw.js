// open-bot Service Worker: Web Push delivery (strict userVisibleOnly compliance),
// subscription rotation recovery, and reliable notification click routing.
const RECENT_TTL_MS = 2 * 60 * 1000
const RECENT_CAP = 200
const recentlyShown = new Map()

function pruneRecent(now) {
  for (const [tag, at] of recentlyShown) {
    if (now - at > RECENT_TTL_MS) recentlyShown.delete(tag)
  }
  while (recentlyShown.size > RECENT_CAP) {
    const oldest = recentlyShown.keys().next().value
    if (oldest === undefined) break
    recentlyShown.delete(oldest)
  }
}

function rememberTag(tag) {
  if (!tag) return
  const now = Date.now()
  pruneRecent(now)
  recentlyShown.set(tag, now)
}

function wasRecentlyShown(tag) {
  if (!tag) return false
  const at = recentlyShown.get(tag)
  if (at === undefined) return false
  if (Date.now() - at > RECENT_TTL_MS) {
    recentlyShown.delete(tag)
    return false
  }
  return true
}

function isDashboardClientUrl(rawUrl) {
  try {
    const url = new URL(rawUrl)
    if (url.origin !== self.location.origin) return false
    const path = url.pathname
    if (
      path.startsWith("/api/") ||
      path === "/login" ||
      path.startsWith("/login/")
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}

function urlBase64ToUint8Array(base64Url) {
  const normalized = base64Url.replace(/-/g, "+").replace(/_/g, "/")
  const pad = (4 - (normalized.length % 4)) % 4
  const binary = atob(normalized + "=".repeat(pad))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function encodeKey(buffer) {
  if (!buffer) return ""
  const bytes = new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

self.addEventListener("install", () => {
  self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener("message", (event) => {
  const data = event.data
  if (!data || typeof data !== "object") return
  if (data.type === "ob-notice-shown" && typeof data.tag === "string") {
    rememberTag(data.tag)
  }
})

// Re-register automatically when the browser rotates push endpoints/keys (Firefox, Safari).
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        let appServerKey = event.oldSubscription?.options?.applicationServerKey
        if (!appServerKey) {
          const cfgRes = await fetch("/api/push/config", {
            credentials: "same-origin",
          })
          if (!cfgRes.ok) return
          const cfg = await cfgRes.json()
          if (!cfg?.publicKey) return
          appServerKey = urlBase64ToUint8Array(cfg.publicKey)
        }
        const nextSub =
          event.newSubscription ||
          (await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: appServerKey,
          }))
        const p256dh = encodeKey(nextSub.getKey("p256dh"))
        const auth = encodeKey(nextSub.getKey("auth"))
        if (!nextSub.endpoint || !p256dh || !auth) return
        await fetch("/api/push/subscribe", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            endpoint: nextSub.endpoint,
            keys: { p256dh, auth },
          }),
        })
      } catch {}
    })(),
  )
})

self.addEventListener("push", (event) => {
  let data = null
  try {
    data = event.data ? event.data.json() : null
  } catch {
    try {
      const text = event.data ? event.data.text() : ""
      if (text) data = { title: "open-bot", body: text }
    } catch {
      data = null
    }
  }

  // Always call showNotification() on every push event to strictly satisfy
  // `userVisibleOnly: true` (Safari/iOS permanently revokes subscriptions after
  // 3 silent pushes; Chrome displays a generic background-update banner).
  if (!data || typeof data !== "object") {
    event.waitUntil(
      self.registration.showNotification("open-bot", {
        body: "Nouvelle activité",
        icon: "/icons/icon-192.png",
        tag: "ob-fallback",
        renotify: false,
        silent: true,
        data: { url: "/" },
      }),
    )
    return
  }

  const title =
    typeof data.title === "string" && data.title.trim()
      ? data.title.trim()
      : "open-bot"
  const body = typeof data.body === "string" ? data.body : ""
  const kind = typeof data.kind === "string" ? data.kind : "reply"
  const sessionId =
    typeof data.sessionId === "string" && data.sessionId
      ? data.sessionId
      : undefined
  const href =
    typeof data.href === "string" && data.href ? data.href : undefined
  const url =
    typeof data.url === "string" && data.url.startsWith("/")
      ? data.url
      : sessionId
        ? `/chat?thread=${encodeURIComponent(sessionId)}`
        : href || "/"
  const tag =
    typeof data.tag === "string" && data.tag
      ? data.tag
      : `ob-${kind}:${data.id || Date.now()}`

  event.waitUntil(
    (async () => {
      const existing = await self.registration
        .getNotifications({ tag })
        .catch(() => [])
      const alreadyDelivered =
        kind !== "test" && (wasRecentlyShown(tag) || existing.length > 0)

      rememberTag(tag)
      const clients = await self.clients
        .matchAll({ type: "window", includeUncontrolled: true })
        .catch(() => [])
      for (const client of clients) {
        try {
          client.postMessage({ type: "ob-push-shown", tag })
        } catch {}
      }

      // If the open tab already showed this exact notice tag, replacing with
      // `renotify: false, silent: true` satisfies `userVisibleOnly` without
      // re-buzzing or popping a duplicate alert.
      await self.registration.showNotification(title, {
        body,
        icon: "/icons/icon-192.png",
        tag,
        renotify: kind === "test",
        silent: alreadyDelivered,
        data: {
          url,
          kind,
          sessionId,
          href,
          noticeId: typeof data.id === "string" ? data.id : undefined,
          command: typeof data.command === "string" ? data.command : undefined,
          installId:
            typeof data.installId === "string" ? data.installId : undefined,
        },
      })
    })(),
  )
})

self.addEventListener("notificationclick", (event) => {
  const notification = event.notification
  const data =
    notification.data && typeof notification.data === "object"
      ? notification.data
      : {}
  notification.close()

  const targetPath =
    typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/"
  const targetUrl = new URL(targetPath, self.location.origin).toString()

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      })
      const dashboardClients = clients.filter((client) =>
        isDashboardClientUrl(client.url),
      )
      const chosen =
        dashboardClients.find((client) => client.focused) ||
        dashboardClients[0] ||
        null
      if (chosen) {
        try {
          await chosen.focus()
        } catch {}
        try {
          chosen.postMessage({
            type: "ob-notification-click",
            url: targetPath,
            sessionId: data.sessionId,
            href: data.href,
            noticeId: data.noticeId,
            command: data.command,
            installId: data.installId,
          })
          return
        } catch {}
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl)
      }
    })(),
  )
})
