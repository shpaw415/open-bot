import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test"
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { AgentNotices, NoticeDialog } from "./AgentNotices"
import { AppHeader } from "./AppHeader"
import { NativeNoticeToggle } from "./NativeNoticeControls"
import type { Me } from "./api"
import {
  clearNotices,
  markNoticeRead,
  type NoticeItem,
  noticeFromHardwareEvent,
  noticeFromPermissionEvent,
  noticeFromPluginEvent,
  noticeFromSecurityEvent,
  pushNotice,
  readNotices,
} from "./notices"
import { resetNotifyPolicyStore } from "./notify-policy"
import { registerNotifyCue } from "./notify-sound"

const origWebSocket = globalThis.WebSocket
const origNotification = globalThis.Notification
const origMatchMedia = window.matchMedia
const origIsSecureContext = Object.getOwnPropertyDescriptor(
  window,
  "isSecureContext",
)

let activeSockets: FakeWebSocket[] = []

class FakeWebSocket {
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  closed = false
  constructor(public url: string) {
    activeSockets.push(this)
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }
  close() {
    this.closed = true
    this.onclose?.()
  }
}

const baseUser: Me = {
  id: "u1",
  email: "casey@example.com",
  role: "user",
  language: "fr",
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function mount(node: React.ReactNode) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(node)
  })
  return { container, root }
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
  })
}

function setViewport(mobile: boolean) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: mobile ? 390 : 1280,
  })
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width") ? mobile : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
}

beforeEach(() => {
  clearNotices()
  resetNotifyPolicyStore()
  activeSockets = []
  setViewport(false)
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
})

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()
    if (!entry) continue
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()
  }
  clearNotices()
  resetNotifyPolicyStore()
  globalThis.WebSocket = origWebSocket
  globalThis.Notification = origNotification
  window.matchMedia = origMatchMedia
  if (origIsSecureContext) {
    Object.defineProperty(window, "isSecureContext", origIsSecureContext)
  }
})

afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

test("a browser permission granted after sign-out cannot trigger a test in the next login", async () => {
  const permission = Promise.withResolvers<NotificationPermission>()
  let requested = false
  let shown = false
  class FakeNotification {
    static permission: NotificationPermission = "default"
    static requestPermission() {
      requested = true
      return permission.promise
    }
    constructor() {
      shown = true
    }
  }
  Object.defineProperty(window, "isSecureContext", {
    configurable: true,
    value: true,
  })
  globalThis.Notification = FakeNotification as unknown as typeof Notification
  const { root, container } = await mount(
    <>
      <AgentNotices key="a" onOpenNotice={() => {}} />
      <NativeNoticeToggle fr={false} />
    </>,
  )
  const trigger = container.querySelector("button")
  if (!trigger) throw new Error("permission control not mounted")
  await click(trigger)
  expect(requested).toBe(true)
  await act(async () => {
    root.render(<AgentNotices key="b" onOpenNotice={() => {}} />)
  })
  await act(async () => {
    FakeNotification.permission = "granted"
    permission.resolve("granted")
  })
  expect(shown).toBe(false)
})

describe("reply lookup lifetime", () => {
  test("only the latest idle lookup reads messages and a retired account stops at metadata", async () => {
    const originalFetch = globalThis.fetch
    const metadata = [
      Promise.withResolvers<Response>(),
      Promise.withResolvers<Response>(),
      Promise.withResolvers<Response>(),
    ]
    const calls: string[] = []
    const signals: (AbortSignal | null | undefined)[] = []
    globalThis.fetch = (async (path: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(path))
      if (String(path).includes("/message?")) return Response.json([])
      signals.push(init?.signal)
      return metadata[signals.length - 1].promise
    }) as typeof fetch
    try {
      const { root } = await mount(<AgentNotices onOpenNotice={() => {}} />)
      const socket = activeSockets[activeSockets.length - 1]
      const idle = (sessionID: string) => {
        socket.emit({ type: "message.part.updated", properties: { sessionID } })
        socket.emit({ type: "session.idle", properties: { sessionID } })
      }
      await act(async () => {
        idle("first")
        idle("second")
        idle("first")
        metadata[0].resolve(Response.json({ title: "stale" }))
        metadata[2].resolve(Response.json({ title: "current" }))
      })
      expect(signals.map((signal) => signal?.aborted)).toEqual([true, false, false])
      await act(async () => root.render(null))
      expect(signals[1]?.aborted).toBe(true)
      await act(async () => {
        metadata[1].resolve(Response.json({ title: "retired" }))
      })
      expect(calls.filter((path) => path.includes("/message?"))).toEqual([
        "/api/opencode/session/first/message?limit=5",
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  for (const stop of ["switch", "deleted", "live"] as const) {
    test(`a delayed reply only reaches the original live session (${stop})`, async () => {
      const originalFetch = globalThis.fetch
      const sessionID = `ses_${stop}`
      const id = `reply_${stop}`
      let send!: (response: Response) => void
      let signal: AbortSignal | null | undefined
      const unread = localStorage.getItem("ob-unread")
      const claims = localStorage.getItem("ob-notified")
      globalThis.fetch = (async (path: RequestInfo | URL, init?: RequestInit) => {
        if (String(path).includes("/message?")) {
          signal = init?.signal
          return new Promise<Response>((resolve) => {
            send = resolve
          })
        }
        return Response.json({ title: "Private thread" })
      }) as typeof fetch
      try {
        const { root } = await mount(<AgentNotices key="a" onOpenNotice={() => {}} />)
        const socket = activeSockets[activeSockets.length - 1]
        await act(async () => {
          socket.emit({ type: "message.part.updated", properties: { sessionID } })
          socket.emit({ type: "session.idle", properties: { sessionID } })
        })
        expect(send).toBeDefined()
        if (stop === "switch") {
          await act(async () => {
            root.render(<AgentNotices key="b" onOpenNotice={() => {}} />)
          })
          clearNotices()
        }
        if (stop === "deleted") {
          socket.emit({ type: "session.deleted", properties: { info: { id: sessionID } } })
        }
        await act(async () => {
          send(Response.json([{
            info: { role: "assistant", id, time: { completed: Date.now() } },
            parts: [{ type: "text", text: "Private reply" }],
          }]))
        })
        if (stop === "live") {
          expect(readNotices()[0]?.body).toBe("Private reply")
        } else {
          expect(readNotices()).toHaveLength(0)
          expect(localStorage.getItem("ob-unread")).toBe(unread)
          expect(localStorage.getItem("ob-notified")).toBe(claims)
          expect(signal?.aborted).toBe(true)
        }
      } finally {
        globalThis.fetch = originalFetch
        for (const [key, value] of [["ob-unread", unread], ["ob-notified", claims]] as const) {
          if (value === null) localStorage.removeItem(key)
          else localStorage.setItem(key, value)
        }
      }
    })
  }
})

describe("non-thread dashboard notifications modal", () => {
  test("clicking a plugin notification in the bell panel opens a modal with its full information", async () => {
    const body =
      "Ligne 1 : alerte de seuil atteinte.\nLigne 2 : détail complet sans troncature."
    pushNotice(
      noticeFromPluginEvent(
        {
          pluginId: "stock",
          name: "Stock Tracker",
          title: "AAPL dépassé",
          body,
        },
        "p-1",
      ),
      Date.UTC(2026, 11, 13, 14, 30),
    )

    const openedThreads: string[] = []
    const navigated: string[] = []
    const { container } = await mount(
      <AppHeader
        me={baseUser}
        mobile={false}
        pageContext="Accueil"
        themeMode="dark"
        onToggleTheme={() => {}}
        onToggleNav={() => {}}
        appTabs={[]}
        onOpenThread={(id) => openedThreads.push(id)}
        onNewThread={() => {}}
        go={(path) => navigated.push(path)}
        onLogout={() => {}}
      />,
    )

    const bell = container.querySelector(
      'button[aria-haspopup="dialog"]',
    ) as HTMLButtonElement
    expect(bell).toBeTruthy()
    await click(bell)

    const row = container.querySelector(".ob-notice-row") as HTMLButtonElement
    expect(row).toBeTruthy()
    await click(row)

    expect(openedThreads).toEqual([])
    expect(navigated).toEqual([])
    expect(readNotices()[0]?.read).toBe(true)
    expect(container.querySelector(".ob-notice-panel")).toBeNull()

    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog?.textContent).toContain("Stock Tracker: AAPL dépassé")
    expect(dialog?.textContent).toContain("Extension")
    expect(dialog?.textContent).toContain(body)

    const closeBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent === "Fermer",
    )
    expect(closeBtn).toBeTruthy()
    if (closeBtn) await click(closeBtn)
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  test("security and hardware notifications open in a modal with a destination action", async () => {
    pushNotice(
      noticeFromHardwareEvent(
        {
          title: "Desktop memory pressure",
          body: "RAM at 93% of the container cap — crashed tabs are being swept.",
          percent: 93,
        },
        "h-1",
      ),
      Date.UTC(2026, 11, 13, 15, 0),
    )
    pushNotice(
      noticeFromSecurityEvent(
        {
          findingId: 7,
          severity: "high",
          title: "Attempted write to ~/.ssh/authorized_keys",
          action: "stopped",
        },
        "s-1",
      ),
      Date.UTC(2026, 11, 13, 15, 5),
    )

    const navigated: string[] = []
    const { container } = await mount(
      <AppHeader
        me={baseUser}
        mobile={false}
        pageContext="Accueil"
        themeMode="dark"
        onToggleTheme={() => {}}
        onToggleNav={() => {}}
        appTabs={[]}
        onOpenThread={() => {}}
        onNewThread={() => {}}
        go={(path) => navigated.push(path)}
        onLogout={() => {}}
      />,
    )

    const bell = container.querySelector(
      'button[aria-haspopup="dialog"]',
    ) as HTMLButtonElement
    await click(bell)

    const rows = Array.from(container.querySelectorAll(".ob-notice-row"))
    expect(rows).toHaveLength(2)
    await click(rows[0])

    let dialog = container.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Watchdog (high) — turn stopped")
    expect(dialog?.textContent).toContain(
      "Attempted write to ~/.ssh/authorized_keys",
    )
    const securityBtn = Array.from(
      dialog?.querySelectorAll("button") ?? [],
    ).find((btn) => btn.textContent === "Ouvrir Protection de l'agent")
    expect(securityBtn).toBeTruthy()
    if (securityBtn) await click(securityBtn)
    expect(navigated).toEqual(["/config/security"])
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    await click(bell)
    const hardwareRow = container.querySelectorAll(".ob-notice-row")[1]
    await click(hardwareRow)

    dialog = container.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Desktop memory pressure (93%)")
    expect(dialog?.textContent).toContain("crashed tabs are being swept")
    const hardwareBtn = Array.from(
      dialog?.querySelectorAll("button") ?? [],
    ).find((btn) => btn.textContent === "Ouvrir Utilisation des ressources")
    expect(hardwareBtn).toBeTruthy()
    if (hardwareBtn) await click(hardwareBtn)
    expect(navigated).toEqual(["/config/security", "/config/hardware"])
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  test("thread-related notices open the thread directly while session-less permission notices open the modal", async () => {
    pushNotice(
      {
        id: "r-1",
        kind: "reply",
        title: "Thread A",
        body: "Done",
        sessionId: "ses_123",
      },
      1000,
    )
    pushNotice(
      noticeFromPermissionEvent(
        {
          title: "Permission rejected",
          body: "Tool outside denylist",
        },
        "perm-1",
      ),
      2000,
    )

    const openedThreads: string[] = []
    const { container } = await mount(
      <AppHeader
        me={baseUser}
        mobile={false}
        pageContext="Accueil"
        themeMode="dark"
        onToggleTheme={() => {}}
        onToggleNav={() => {}}
        appTabs={[]}
        onOpenThread={(id) => openedThreads.push(id)}
        onNewThread={() => {}}
        go={() => {}}
        onLogout={() => {}}
      />,
    )

    const bell = container.querySelector(
      'button[aria-haspopup="dialog"]',
    ) as HTMLButtonElement
    await click(bell)

    const rows = Array.from(container.querySelectorAll(".ob-notice-row"))
    await click(rows[1])
    expect(openedThreads).toEqual(["ses_123"])
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    await click(bell)
    const permRow = container.querySelectorAll(".ob-notice-row")[0]
    await click(permRow)
    expect(openedThreads).toEqual(["ses_123"])
    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Permission rejected")
    expect(dialog?.textContent).toContain("Tool outside denylist")
  })

  test("desktop toast, mobile toast, and native notification all open non-thread notices in the modal", async () => {
    const createdNative: Array<{
      title: string
      options?: NotificationOptions
      onclick: (() => void) | null
      closed: boolean
      close(): void
    }> = []

    class FakeNotification {
      static permission: NotificationPermission = "granted"
      onclick: (() => void) | null = null
      closed = false
      constructor(
        public title: string,
        public options?: NotificationOptions,
      ) {
        createdNative.push(this)
      }
      close() {
        this.closed = true
      }
    }

    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    })
    globalThis.Notification = FakeNotification as unknown as typeof Notification

    function Harness() {
      const [active, setActive] = useState<NoticeItem | null>(null)
      return (
        <>
          <AgentNotices
            onOpenNotice={(notice) => {
              markNoticeRead(notice.id)
              if (!notice.sessionId) setActive(notice)
            }}
          />
          <NoticeDialog notice={active} onClose={() => setActive(null)} />
        </>
      )
    }

    const { container } = await mount(<Harness />)
    expect(activeSockets.length).toBeGreaterThan(0)
    const socket = activeSockets[activeSockets.length - 1]

    await act(async () => {
      socket.emit({
        type: "plugin.notice",
        properties: {
          pluginId: "alerts",
          name: "Alerts",
          title: "Build finished",
          body: "All checks green on main.",
        },
      })
    })

    const snackBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Ouvrir",
    )
    expect(snackBtn).toBeTruthy()
    if (snackBtn) await click(snackBtn)

    let dialog = container.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Alerts: Build finished")
    expect(dialog?.textContent).toContain("All checks green on main.")
    expect(readNotices()[0]?.read).toBe(true)

    const closeBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent === "Fermer",
    )
    if (closeBtn) await click(closeBtn)
    expect(container.querySelector('[role="dialog"]')).toBeNull()

    expect(createdNative).toHaveLength(1)
    expect(createdNative[0]?.options?.tag).toMatch(/^ob-plugin-notice:/)
    await act(async () => {
      createdNative[0]?.onclick?.()
    })
    expect(createdNative[0]?.closed).toBe(true)
    dialog = container.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Alerts: Build finished")
  })

  test("the user's policy keeps a muted alert in the page: toast and bell stay, no native notification", async () => {
    const createdNative: string[] = []
    class FakeNotification {
      static permission: NotificationPermission = "granted"
      onclick: (() => void) | null = null
      constructor(public title: string) {
        createdNative.push(title)
      }
      close() {}
    }
    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: true,
    })
    globalThis.Notification = FakeNotification as unknown as typeof Notification
    // Unfocused, so the two native-only alerts are not replaced by an in-page surface.
    const origHasFocus = document.hasFocus
    document.hasFocus = () => false
    let cues = 0
    const release = registerNotifyCue(() => {
      cues++
      return true
    })

    function Harness() {
      const [active, setActive] = useState<NoticeItem | null>(null)
      return (
        <>
          <AgentNotices
            onOpenNotice={(notice) => {
              markNoticeRead(notice.id)
              if (!notice.sessionId) setActive(notice)
            }}
          />
          <NoticeDialog notice={active} onClose={() => setActive(null)} />
        </>
      )
    }

    try {
      const { container } = await mount(<Harness />)
      const socket = activeSockets[activeSockets.length - 1]
      const emit = (event: unknown) =>
        act(async () => {
          socket.emit(event)
        })
      const pluginNotice = (title: string) => ({
        type: "plugin.notice",
        properties: { pluginId: "ci", name: "CI", title, body: "…" },
      })
      const question = (id: string, threadId: string) => ({
        type: "questions.changed",
        properties: { created: { id, title: "Go on?", threadId } },
      })
      const claims = () => {
        try {
          return Object.keys(
            JSON.parse(localStorage.getItem("ob-notified") ?? "{}") as object,
          )
        } catch {
          return []
        }
      }

      // The default: a plugin notice alerts, and claims its alert across tabs.
      await emit(pluginNotice("Build finished"))
      expect(createdNative).toEqual(["CI: Build finished"])
      expect(claims()).toContain("plugin-notice:ci:Build finished")
      expect(cues).toBe(1)

      // The user mutes plugins on another device: the hub's echo arrives here.
      await emit({
        type: "notify.policy",
        properties: { types: { plugin: false } },
      })
      await emit(pluginNotice("Build failed"))
      // No native notification, no claim (the sound rides the same block)…
      expect(createdNative).toEqual(["CI: Build finished"])
      expect(claims()).not.toContain("plugin-notice:ci:Build failed")
      // …but the toast and the bell are untouched.
      expect(container.textContent).toContain("CI: Build failed")
      expect(readNotices().map((notice) => notice.title)).toEqual([
        "CI: Build failed",
        "CI: Build finished",
      ])
      expect(readNotices()[0]?.channel).toBe("plugin")

      // Other kinds still alert.
      await emit({
        type: "security.notice",
        properties: { findingId: 1, severity: "high", title: "Keys" },
      })
      expect(createdNative).toHaveLength(2)

      // A conversation rule reaches that conversation alone.
      await emit({
        type: "notify.policy",
        properties: { threads: { ses_q: "mute" } },
      })
      await emit(question("q1", "ses_q"))
      expect(createdNative).toHaveLength(2)
      expect(container.textContent).toContain(
        "Votre réponse est nécessaire : Go on?",
      )
      expect(readNotices()[0]?.channel).toBe("question")
      await emit(question("q2", "ses_other"))
      expect(createdNative).toHaveLength(3)

      // The two alerts that have no in-page surface follow the policy too.
      await emit({
        type: "notify.policy",
        properties: { types: { reset: false } },
      })
      await emit({ type: "reset.request", properties: { id: "r1" } })
      expect(createdNative).toHaveLength(3)
      await emit({
        type: "plugin.trustRequest",
        properties: { id: "t1", pluginName: "Demo" },
      })
      expect(createdNative).toHaveLength(4)
      expect(createdNative[3]).toBe("Évaluer Demo ?")
      expect(cues).toBe(1)
    } finally {
      release()
      document.hasFocus = origHasFocus
    }
  })

  test("mobile toast offers Open for non-thread notifications", async () => {
    setViewport(true)
    const opened: NoticeItem[] = []
    const { container } = await mount(
      <AgentNotices onOpenNotice={(notice) => opened.push(notice)} />,
    )
    const socket = activeSockets[activeSockets.length - 1]
    await act(async () => {
      socket.emit({
        type: "plugin.notice",
        properties: {
          pluginId: "sync",
          name: "Sync",
          title: "Backup done",
          body: "Uploaded 42 files.",
        },
      })
    })

    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Ouvrir",
    )
    expect(openBtn).toBeTruthy()
    if (openBtn) await click(openBtn)
    expect(opened).toHaveLength(1)
    expect(opened[0]?.title).toBe("Sync: Backup done")
    expect(opened[0]?.body).toBe("Uploaded 42 files.")
  })

  test("NoticeDialog refreshes live on deduped repeats and shows fallback when body is empty", async () => {
    const first = pushNotice(
      {
        id: "dup-1",
        kind: "plugin",
        title: "Sync: Running",
        body: "",
        dedupeKey: "plugin-notice:sync:Running",
      },
      1000,
    )
    const { container } = await mount(
      <NoticeDialog notice={first} onClose={() => {}} />,
    )
    const dialog = container.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Aucun détail supplémentaire.")

    await act(async () => {
      pushNotice(
        {
          id: "dup-2",
          kind: "plugin",
          title: "Sync: Running",
          body: "Updated details arrived.",
          dedupeKey: "plugin-notice:sync:Running",
        },
        2000,
      )
    })
    expect(dialog?.textContent).toContain("Updated details arrived.")
  })
})
