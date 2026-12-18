import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  notePushShown,
  readNativeSupport,
  resetPushClientState,
  showBrowserNotification,
  syncPushSubscription,
  unsubscribePush,
} from "./push"

const origWindow = globalThis.window
const origNavigator = globalThis.navigator
const origNotification = globalThis.Notification

afterEach(() => {
  resetPushClientState()
  Object.defineProperty(globalThis, "window", {
    value: origWindow,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, "navigator", {
    value: origNavigator,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, "Notification", {
    value: origNotification,
    configurable: true,
    writable: true,
  })
})

describe("push client helpers", () => {
  test("delivers via ServiceWorkerRegistration.showNotification even when new Notification() throws (Android/PWA)", async () => {
    const shown: { title: string; options: Record<string, unknown> }[] = []
    const posted: unknown[] = []
    const reg = {
      active: { postMessage: (msg: unknown) => posted.push(msg) },
      getNotifications: async () => [],
      showNotification: async (
        title: string,
        options: Record<string, unknown>,
      ) => {
        shown.push({ title, options })
      },
    }
    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: true, focus: () => {} },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "navigator", {
      value: {
        userAgent: "Chrome",
        serviceWorker: {
          register: async () => reg,
          ready: Promise.resolve(reg),
          addEventListener: () => {},
        },
      },
      configurable: true,
      writable: true,
    })
    class ThrowingNotification {
      static permission = "granted"
      constructor() {
        throw new TypeError(
          "Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.",
        )
      }
    }
    Object.defineProperty(globalThis, "Notification", {
      value: ThrowingNotification,
      configurable: true,
      writable: true,
    })

    const ok = await showBrowserNotification({
      id: "msg_99",
      kind: "reply",
      title: "Mon fil",
      body: "Réponse prête",
      sessionId: "ses_1",
    })
    expect(ok).toBe(true)
    expect(shown).toHaveLength(1)
    expect(shown[0]!.title).toBe("Mon fil")
    expect(shown[0]!.options.tag).toBe("ob-reply:msg_99")
    expect(shown[0]!.options.data).toMatchObject({
      url: "/chat?thread=ses_1",
      sessionId: "ses_1",
    })
    expect(posted).toEqual([{ type: "ob-notice-shown", tag: "ob-reply:msg_99" }])

    // Deduplicates when Web Push already showed the exact same tag
    notePushShown("ob-reply:msg_100")
    const dup = await showBrowserNotification({
      id: "msg_100",
      kind: "reply",
      title: "Mon fil",
      body: "Déjà poussé",
      sessionId: "ses_1",
    })
    expect(dup).toBe(false)
    expect(shown).toHaveLength(1)
  })

  test("falls back to window Notification when serviceWorker.ready hangs past timeout", async () => {
    const created: { title: string; options: Record<string, unknown> }[] = []
    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: true, focus: () => {} },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "navigator", {
      value: {
        userAgent: "Firefox",
        serviceWorker: {
          register: async () => ({}),
          ready: new Promise(() => {}), // never resolves
          addEventListener: () => {},
        },
      },
      configurable: true,
      writable: true,
    })
    class MockNotification {
      static permission = "granted"
      onclick: (() => void) | null = null
      constructor(title: string, options: Record<string, unknown>) {
        created.push({ title, options })
      }
      close() {}
    }
    Object.defineProperty(globalThis, "Notification", {
      value: MockNotification,
      configurable: true,
      writable: true,
    })

    const ok = await showBrowserNotification(
      { id: "m_fb", kind: "reply", title: "Fallback", body: "Works" },
      undefined,
      { readyTimeoutMs: 25 },
    )
    expect(ok).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0]!.title).toBe("Fallback")
  })

  test("unsubscribePush resolves cleanly within timeout even if pushManager hangs", async () => {
    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: true },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "navigator", {
      value: {
        serviceWorker: {
          getRegistration: async () => ({
            pushManager: {
              getSubscription: async () => ({
                endpoint: "https://fcm.googleapis.com/fcm/send/hang",
                unsubscribe: () => new Promise(() => {}),
              }),
            },
          }),
        },
      },
      configurable: true,
      writable: true,
    })
    const start = Date.now()
    await unsubscribePush({ notifyServer: false, timeoutMs: 40 })
    expect(Date.now() - start).toBeLessThan(500)
  })

  test("readNativeSupport distinguishes HTTPS requirement from iOS Add-to-Home-Screen", () => {
    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: false },
      configurable: true,
      writable: true,
    })
    expect(readNativeSupport()).toBe("needs_https")

    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: true },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "Notification", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
      configurable: true,
      writable: true,
    })
    expect(readNativeSupport()).toBe("needs_homescreen")
  })

  test("syncPushSubscription throttles repeated background syncs within cooldown and honors force", async () => {
    const origFetch = globalThis.fetch
    let configCalls = 0
    let subscribeCalls = 0
    const fakeKey = new Uint8Array(65)
    fakeKey[0] = 0x04
    const fakeAuth = new Uint8Array(16)
    const fakeSub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/throttle-1",
      options: { applicationServerKey: fakeKey.buffer },
      getKey: (name: string) => (name === "p256dh" ? fakeKey.buffer : fakeAuth.buffer),
      unsubscribe: async () => true,
    }
    const reg = {
      active: { postMessage: () => {} },
      pushManager: {
        getSubscription: async () => fakeSub,
        subscribe: async () => fakeSub,
      },
    }
    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: true },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "Notification", {
      value: { permission: "granted" },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "navigator", {
      value: {
        serviceWorker: {
          register: async () => reg,
          ready: Promise.resolve(reg),
          addEventListener: () => {},
        },
      },
      configurable: true,
      writable: true,
    })
    const keyB64 = btoa(String.fromCharCode(...fakeKey))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "")
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/api/push/config")) {
        configCalls++
        return Response.json({ publicKey: keyB64, count: 1 })
      }
      if (url.endsWith("/api/push/subscribe")) {
        subscribeCalls++
        return Response.json({ ok: true, count: 1 })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    try {
      const r1 = await syncPushSubscription({ now: 100_000 })
      expect(r1.subscribed).toBe(true)
      expect(configCalls).toBe(1)
      expect(subscribeCalls).toBe(1)

      // Within cooldown window -> served from cache, zero extra HTTP calls
      const r2 = await syncPushSubscription({ now: 120_000 })
      expect(r2.subscribed).toBe(true)
      expect(configCalls).toBe(1)
      expect(subscribeCalls).toBe(1)

      // Explicit force bypasses cooldown
      const r3 = await syncPushSubscription({ force: true, now: 125_000 })
      expect(r3.subscribed).toBe(true)
      expect(configCalls).toBe(2)
      expect(subscribeCalls).toBe(2)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe("sw.js service worker behavior", () => {
  function loadSw() {
    const listeners = new Map<string, ((event: unknown) => void)[]>()
    const shown: { title: string; options: Record<string, unknown> }[] = []
    const opened: string[] = []
    const existing: { tag: string }[] = []
    let clients: {
      url: string
      focused: boolean
      focus: () => Promise<void>
      postMessage: (m: unknown) => void
    }[] = []
    const selfMock = {
      location: { origin: "https://bot.example.com" },
      skipWaiting: () => {},
      registration: {
        getNotifications: async ({ tag }: { tag?: string }) =>
          existing.filter((n) => !tag || n.tag === tag),
        showNotification: async (
          title: string,
          options: Record<string, unknown>,
        ) => {
          shown.push({ title, options })
        },
      },
      clients: {
        claim: async () => {},
        matchAll: async () => clients,
        openWindow: async (url: string) => {
          opened.push(url)
        },
      },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
    }
    const source = readFileSync(
      join(import.meta.dir, "..", "public", "sw.js"),
      "utf8",
    )
    new Function("self", source)(selfMock)
    const dispatch = async (type: string, event: Record<string, unknown>) => {
      const promises: Promise<unknown>[] = []
      const ev = {
        ...event,
        waitUntil: (p: Promise<unknown>) => {
          promises.push(p)
        },
      }
      for (const fn of listeners.get(type) ?? []) fn(ev)
      await Promise.all(promises)
    }
    return {
      dispatch,
      shown,
      opened,
      existing,
      setClients: (next: typeof clients) => {
        clients = next
      },
    }
  }

  test("strictly satisfies userVisibleOnly on malformed, normal, and duplicate pushes", async () => {
    const sw = loadSw()
    // Malformed push still calls showNotification (never violates userVisibleOnly)
    await sw.dispatch("push", {
      data: {
        json: () => {
          throw new Error("bad")
        },
        text: () => "",
      },
    })
    expect(sw.shown).toHaveLength(1)
    expect(sw.shown[0]!.options.silent).toBe(true)

    // Valid push shows non-silent notification
    await sw.dispatch("push", {
      data: {
        json: () => ({
          id: "m1",
          tag: "ob-reply:m1",
          kind: "reply",
          title: "Chat",
          body: "Done",
          sessionId: "s1",
        }),
      },
    })
    expect(sw.shown).toHaveLength(2)
    expect(sw.shown[1]!.options.silent).toBe(false)

    // Duplicate push for the same tag still calls showNotification (userVisibleOnly), but silent & no renotify
    await sw.dispatch("push", {
      data: {
        json: () => ({
          id: "m1",
          tag: "ob-reply:m1",
          kind: "reply",
          title: "Chat",
          body: "Done",
          sessionId: "s1",
        }),
      },
    })
    expect(sw.shown).toHaveLength(3)
    expect(sw.shown[2]!.options.silent).toBe(true)
    expect(sw.shown[2]!.options.renotify).toBe(false)
  })

  test("notificationclick skips /api/pages/_frame tabs and opens or focuses a real dashboard tab", async () => {
    const sw = loadSw()
    const frameMessages: unknown[] = []
    sw.setClients([
      {
        url: "https://bot.example.com/api/pages/_frame/demo/index.html",
        focused: true,
        focus: async () => {},
        postMessage: (m) => frameMessages.push(m),
      },
    ])
    await sw.dispatch("notificationclick", {
      notification: {
        data: { url: "/chat?thread=ses_1", sessionId: "ses_1" },
        close: () => {},
      },
    })
    expect(frameMessages).toHaveLength(0)
    expect(sw.opened).toEqual(["https://bot.example.com/chat?thread=ses_1"])

    // With a real dashboard tab present, focus & message it instead of opening a new tab
    const dashMessages: unknown[] = []
    let focused = false
    sw.setClients([
      {
        url: "https://bot.example.com/chat",
        focused: false,
        focus: async () => {
          focused = true
        },
        postMessage: (m) => dashMessages.push(m),
      },
    ])
    await sw.dispatch("notificationclick", {
      notification: {
        data: { url: "/chat?thread=ses_2", sessionId: "ses_2" },
        close: () => {},
      },
    })
    expect(focused).toBe(true)
    expect(dashMessages).toHaveLength(1)
    expect(dashMessages[0]).toMatchObject({
      type: "ob-notification-click",
      sessionId: "ses_2",
    })
  })
})
