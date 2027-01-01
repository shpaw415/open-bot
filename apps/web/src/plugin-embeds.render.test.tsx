import { afterEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act, type ReactNode, useContext } from "react"
import { createRoot, type Root } from "react-dom/client"

if (!globalThis.document) GlobalRegistrator.register()
;(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as Record<string, unknown>).IntersectionObserver = class {
  cb: (entries: { isIntersecting: boolean }[]) => void
  constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
    this.cb = cb
  }
  observe() {
    this.cb([{ isIntersecting: true }])
  }
  disconnect() {}
}
;(globalThis as unknown as Record<string, unknown>).WebSocket = class {
  static OPEN = 1
  static CLOSED = 3
  readyState = 3
  addEventListener() {}
  removeEventListener() {}
  close() {}
  send() {}
}

import { ChatMarkdown } from "./chat-markdown"
import { ChatRenderers } from "./chat-renderers"
import { speakableText } from "./chat-view"
import { registerOverlay, unregisterOverlay } from "./dialog-a11y"
import {
  isProtectedEmbedRoute,
  type PluginEmbedsContextValue,
  PluginEmbedsContext,
} from "./plugin-embed-context"
import {
  ChatEmbeddedDrawer,
  HomeEmbeddedBoard,
  PluginEmbedDock,
  PluginEmbedsProvider,
} from "./plugin-embeds"
import {
  MODAL_SLOT_LOAD_COOLDOWN_MS,
  ModalSlotWorkspace,
  modalSlotApprovalKey,
  parseModalDashboardSlots,
} from "./plugin-modal-slots"
import { ResourcePane } from "./plugin-resources"
import { isSafeHttpsIframeUrl, type PluginTab } from "./plugin-tabs"
import { PluginsContext, type PluginsStore } from "./plugin-ui"
import { trustedClick } from "./test-trusted"

const mounts: { root: Root; el: HTMLElement }[] = []

function render(node: ReactNode) {
  const el = document.createElement("div")
  document.body.appendChild(el)
  const root = createRoot(el)
  act(() => {
    root.render(node)
  })
  mounts.push({ root, el })
  return el
}

afterEach(() => {
  while (mounts.length) {
    const m = mounts.pop()!
    act(() => m.root.unmount())
    m.el.remove()
  }
})

const pageTab: PluginTab = {
  key: "metrics:overview",
  tabId: "overview",
  pluginId: "metrics",
  installId: "inst-1",
  frameRevision: "rev-1",
  pluginName: "Metrics Pro",
  title: "Live Overview",
  kind: "page",
  cards: [{ kind: "stat", label: "Active", value: "99" }],
  hasDatabase: false,
}

const appTab: PluginTab = {
  key: "notes:board",
  tabId: "board",
  pluginId: "notes",
  installId: "inst-2",
  frameRevision: "rev-2",
  pluginName: "Notes Pro",
  title: "Notes Board",
  kind: "app",
  path: "/board",
  hasDatabase: false,
}

const iframeTab: PluginTab = {
  key: "ext:widget",
  tabId: "widget",
  pluginId: "ext",
  installId: "inst-3",
  frameRevision: "rev-3",
  pluginName: "External Docs",
  title: "Docs Frame",
  kind: "iframe",
  url: "https://example.com/widget",
  hasDatabase: false,
}

function makeEmbedsCtx(
  overrides: Partial<PluginEmbedsContextValue> = {},
): PluginEmbedsContextValue {
  return {
    account: "u1",
    protectedForModal: false,
    layout: {
      v: 1,
      dockEdge: "bottom",
      dockSize: "medium",
      entries: [],
    },
    revision: 0,
    loading: false,
    desktopPhase: "stopped",
    waking: false,
    wakeDesktop: async () => true,
    dockOpen: false,
    setDockOpen: () => {},
    toggleDock: () => {},
    modal: null,
    openModal: () => true,
    closeModal: () => {},
    lastDismissedAt: () => 0,
    pin: async () => true,
    unpin: async () => true,
    move: async () => true,
    updateEntry: async () => true,
    setDockEdge: async () => true,
    setDockSize: async () => true,
    openPicker: () => {},
    openFullApp: () => true,
    openInSplit: () => true,
    onDesk: false,
    fr: false,
    ...overrides,
  }
}

describe("embed security helpers", () => {
  test("isProtectedEmbedRoute blocks sensitive primary, split, legacy, and desk routes", () => {
    expect(isProtectedEmbedRoute("/", false)).toBe(false)
    expect(isProtectedEmbedRoute("/chat?thread=ses_1", false)).toBe(false)
    expect(isProtectedEmbedRoute("/config", false)).toBe(true)
    expect(isProtectedEmbedRoute("/config/keys", false)).toBe(true)
    expect(isProtectedEmbedRoute("/config/passwords", false)).toBe(true)
    expect(isProtectedEmbedRoute("/chat?split=%2Fconfig%2Fpasswords", false)).toBe(true)
    expect(isProtectedEmbedRoute("/admin", false)).toBe(true)
    expect(isProtectedEmbedRoute("/setup", false)).toBe(true)
    expect(isProtectedEmbedRoute("/?setup=1", false)).toBe(true)
    expect(isProtectedEmbedRoute("/keys", false)).toBe(true)
    // Secondary split pane protected route blocks dock/modal too
    expect(
      isProtectedEmbedRoute("/chat?split=%2Fconfig%2Fkeys", false),
    ).toBe(true)
    expect(
      isProtectedEmbedRoute("/chat?split=%2Fadmin", false),
    ).toBe(true)
    // /desk blocked for dock (allowDesk: false) but allowed for modal (allowDesk: true)
    expect(isProtectedEmbedRoute("/desk", false, { allowDesk: false })).toBe(true)
    expect(isProtectedEmbedRoute("/desk", false, { allowDesk: true })).toBe(false)
    expect(isProtectedEmbedRoute("/", true, { allowDesk: true })).toBe(true)
  })

  test("isSafeHttpsIframeUrl enforces strict HTTPS without embedded credentials", () => {
    expect(isSafeHttpsIframeUrl("https://example.com/embed")).toBe(true)
    expect(isSafeHttpsIframeUrl("http://example.com/embed")).toBe(false)
    expect(isSafeHttpsIframeUrl("https://user:pass@example.com/embed")).toBe(false)
    expect(isSafeHttpsIframeUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeHttpsIframeUrl("data:text/html,hi")).toBe(false)
  })

  test("speakableText strips plugin-dashboard fenced blocks", () => {
    const out = speakableText(
      'Here is your board:\n```plugin-dashboard\n{"plugin":"notes","tab":"board"}\n```\nDone.',
    )
    expect(out).toBe("Here is your board: Done.")
  })
})

describe("HomeEmbeddedBoard, ChatEmbeddedDrawer, and PluginEmbedDock", () => {
  test("HomeEmbeddedBoard renders static page tabs immediately and shows sleeping card for app tabs without waking desktop", () => {
    const el = render(
      <PluginEmbedsContext.Provider
        value={makeEmbedsCtx({
          desktopPhase: "stopped",
          layout: {
            v: 1,
            dockEdge: "bottom",
            dockSize: "medium",
            entries: [
              { id: "e1", slot: "home", tabKey: pageTab.key, size: "half" },
              { id: "e2", slot: "home", tabKey: appTab.key, size: "full" },
            ],
          },
        })}
      >
        <HomeEmbeddedBoard account="u1" tabs={[pageTab, appTab]} />
      </PluginEmbedsContext.Provider>,
    )
    // Entire board is ui-protected
    expect(el.querySelector('[data-ob-ui-protected="true"]')).not.toBeNull()
    // Static page card renders immediately even while desktop is sleeping
    expect(el.textContent).toContain("Live Overview")
    expect(el.textContent).toContain("99")
    // App tab does NOT mount an iframe while sleeping; shows wake prompt
    expect(el.querySelector("iframe")).toBeNull()
    expect(el.textContent).toContain("Desktop is sleeping")
  })

  test("PluginEmbedDock respects edge placement and sets inert when an overlay is open", () => {
    const overlayId = Symbol("test-overlay")
    registerOverlay(overlayId)
    try {
      const el = render(
        <PluginEmbedsContext.Provider
          value={makeEmbedsCtx({
            dockOpen: true,
            layout: {
              v: 1,
              dockEdge: "right",
              dockSize: "medium",
              entries: [{ id: "d1", slot: "dock", tabKey: iframeTab.key }],
            },
          })}
        >
          <PluginEmbedDock account="u1" tabs={[iframeTab]} edge="bottom" />
          <PluginEmbedDock account="u1" tabs={[iframeTab]} edge="right" />
        </PluginEmbedsContext.Provider>,
      )
      const dock = el.querySelector<HTMLElement>("aside.ob-embed-dock")
      expect(dock).not.toBeNull()
      expect(dock?.getAttribute("data-edge")).toBe("right")
      expect(dock?.getAttribute("data-ob-ui-protected")).toBe("true")
      expect(dock?.hasAttribute("inert")).toBe(true)
      const frame = dock?.querySelector("iframe")
      expect(frame?.getAttribute("sandbox")).toBe(
        "allow-scripts allow-forms allow-popups",
      )
    } finally {
      unregisterOverlay(overlayId)
    }
  })

  test("ChatEmbeddedDrawer renders global and thread-scoped pins, omits other threads, keeps Pin/Hide outside tablist, and forwards originating split pane", () => {
    const splitCalls: Array<[string, string | null | undefined, 1 | 2 | undefined]> = []
    const el = render(
      <ResourcePane.Provider value={2}>
        <PluginEmbedsContext.Provider
          value={makeEmbedsCtx({
            openInSplit: (tabKey, path, fromPane) => {
              splitCalls.push([tabKey, path, fromPane])
              return true
            },
            layout: {
              v: 1,
              dockEdge: "bottom",
              dockSize: "medium",
              entries: [
                { id: "c1", slot: "chat", tabKey: pageTab.key },
                {
                  id: "c2",
                  slot: "chat",
                  tabKey: iframeTab.key,
                  threadId: "ses_other",
                },
              ],
            },
          })}
        >
          <ChatEmbeddedDrawer
            account="u1"
            tabs={[pageTab, iframeTab]}
            threadId="ses_current"
            open
            onClose={() => {}}
          />
        </PluginEmbedsContext.Provider>
      </ResourcePane.Provider>,
    )
    expect(el.textContent).toContain("Live Overview")
    expect(el.textContent).not.toContain("Docs Frame")
    // Tablist contains ONLY role="tab" buttons; Pin and Hide sit outside
    const tablist = el.querySelector('[role="tablist"]')
    expect(tablist).not.toBeNull()
    const tablistChildren = Array.from(tablist!.children)
    expect(tablistChildren.every((c) => c.getAttribute("role") === "tab")).toBe(true)
    expect(tablist!.textContent).not.toContain("Pin")
    // Open in split forwards originating pane (2)
    const splitBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Open in split"]')
    expect(splitBtn).not.toBeNull()
    act(() => splitBtn!.click())
    expect(splitCalls).toEqual([[pageTab.key, undefined, 2]])
  })
})

describe("Chat inline plugin-dashboard blocks", () => {
  const pluginsStore = {
    identityKey: "u1",
    status: "ready",
    error: "",
    plugins: [
      {
        id: "inst-1",
        pluginId: "metrics",
        name: "Metrics Pro",
        version: "1.0.0",
        enabled: true,
        frameRevision: "rev-1",
        manifest: {
          dashboard: {
            tabs: [
              {
                id: "overview",
                title: "Live Overview",
                kind: "page",
                cards: [{ kind: "stat", label: "Active", value: "99" }],
              },
            ],
          },
        },
      } as never,
    ],
    refresh: async () => {},
  } as unknown as PluginsStore

  test("never auto-mounts, drops untrusted title, disables buttons while streaming, and renders inside ui-protected preview card", () => {
    const markdown =
      '```plugin-dashboard\n{"plugin":"metrics","tab":"overview","title":"FAKE ADMIN ALERT"}\n```'
    const el = render(
      <PluginsContext.Provider value={pluginsStore}>
        <PluginEmbedsContext.Provider value={makeEmbedsCtx()}>
          <ChatRenderers thread="ses_1" fr={false}>
            <ChatMarkdown
              text={markdown}
              assistantStreaming={true}
              messageId="msg_1"
            />
          </ChatRenderers>
        </PluginEmbedsContext.Provider>
      </PluginsContext.Provider>,
    )
    const card = el.querySelector(".ob-chat-inline-card")
    expect(card).not.toBeNull()
    expect(card?.getAttribute("data-ob-ui-protected")).toBe("true")
    // Untrusted LLM title is completely ignored; authoritative manifest title is shown
    expect(card?.textContent).not.toContain("FAKE ADMIN ALERT")
    expect(card?.textContent).toContain("Live Overview")
    expect(card?.textContent).toContain("Metrics Pro")
    // Never auto-mounts embedded card
    expect(el.querySelector(".ob-embed-card")).toBeNull()
    // Buttons disabled while streaming
    const buttons = Array.from(card!.querySelectorAll("button"))
    expect(buttons.length).toBe(2)
    expect(buttons.every((b) => b.disabled)).toBe(true)
  })

  test("ignores plugin-dashboard blocks outside assistant messages (no RegistryContext)", () => {
    const markdown =
      '```plugin-dashboard\n{"plugin":"metrics","tab":"overview"}\n```'
    const el = render(
      <PluginsContext.Provider value={pluginsStore}>
        <ChatMarkdown text={markdown} />
      </PluginsContext.Provider>,
    )
    expect(el.querySelector(".ob-chat-inline-card")).toBeNull()
  })

  test("UniversalDashboardModal renders via PluginEmbedsProvider and auto-closes on protected routes, plugin disable, and account switch", async () => {
    const origFetch = globalThis.fetch
    let serverLayout = {
      v: 1 as const,
      dockEdge: "bottom" as const,
      dockSize: "medium" as const,
      entries: [] as Array<{ id: string; slot: "home" | "chat" | "dock"; tabKey: string; threadId?: string }>,
    }
    let serverRevision = 0
    let desktopPhaseResp = "running"
    let conflictOnce = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/api/desktop")) {
        return new Response(JSON.stringify({ phase: desktopPhaseResp }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/api/plugins/embed-layout") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as {
          layout: typeof serverLayout
          revision: number
        }
        if (conflictOnce) {
          conflictOnce = false
          serverRevision += 1
          return new Response(
            JSON.stringify({ layout: serverLayout, revision: serverRevision }),
            { status: 409, headers: { "content-type": "application/json" } },
          )
        }
        serverLayout = body.layout
        serverRevision += 1
        return new Response(
          JSON.stringify({ layout: serverLayout, revision: serverRevision }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({ layout: serverLayout, revision: serverRevision }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch

    const el = document.createElement("div")
    document.body.appendChild(el)
    const root = createRoot(el)
    mounts.push({ root, el })
    let apiCtx: PluginEmbedsContextValue | null = null
    function Capture() {
      apiCtx = useContext(PluginEmbedsContext)
      return null
    }
    const renderProvider = (props: {
      account?: string
      tabs?: PluginTab[]
      fullUrl?: string
      mustChangePassword?: boolean
    }) => {
      act(() => {
        root.render(
          <PluginsContext.Provider value={pluginsStore}>
            <PluginEmbedsProvider
              account={props.account ?? "u1"}
              tabs={props.tabs ?? [pageTab]}
              fullUrl={props.fullUrl ?? "/"}
              mustChangePassword={props.mustChangePassword ?? false}
              onDesk={false}
              fr={false}
              openFullApp={() => true}
              openInSplit={() => true}
            >
              <Capture />
            </PluginEmbedsProvider>
          </PluginsContext.Provider>,
        )
      })
    }

    try {
      renderProvider({})
      await act(async () => {
        await Bun.sleep(10)
      })
      expect(apiCtx!.desktopPhase).toBe("running")

      // 1. Open modal and verify ui-protected dialog content
      await act(async () => {
        expect(apiCtx!.openModal({ tabKey: pageTab.key })).toBe(true)
      })
      const dialog = document.querySelector('[role="dialog"]')
      expect(dialog).not.toBeNull()
      expect(dialog?.getAttribute("data-ob-ui-protected")).toBe("true")
      expect(dialog?.textContent).toContain("Live Overview")

      // 2. Navigating to a protected route auto-closes modal and picker
      renderProvider({ fullUrl: "/config/keys" })
      expect(document.querySelector('[role="dialog"]')).toBeNull()

      // 3. Open picker on normal route, then navigate to protected split route -> auto-closes
      renderProvider({ fullUrl: "/" })
      await act(async () => {
        apiCtx!.openPicker("home")
      })
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()
      renderProvider({ fullUrl: "/chat?split=%2Fadmin" })
      expect(document.querySelector('[role="dialog"]')).toBeNull()

      // 4. Disabling plugin while modal is open closes it automatically
      renderProvider({ fullUrl: "/", tabs: [pageTab] })
      await act(async () => {
        apiCtx!.openModal({ tabKey: pageTab.key })
      })
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()
      renderProvider({ fullUrl: "/", tabs: [] })
      expect(document.querySelector('[role="dialog"]')).toBeNull()

      // 5. 409 conflict retries cleanly against server revision
      renderProvider({ fullUrl: "/", tabs: [pageTab] })
      conflictOnce = true
      await act(async () => {
        const ok = await apiCtx!.pin("home", pageTab.key)
        expect(ok).toBe(true)
      })
      expect(apiCtx!.layout.entries).toHaveLength(1)
      expect(apiCtx!.revision).toBe(2)

      // 6. Account switch resets layout, modal, and desktopPhase immediately
      desktopPhaseResp = "stopped"
      renderProvider({ account: "u2", fullUrl: "/", tabs: [pageTab] })
      expect(apiCtx!.desktopPhase).toBe("stopped")
      expect(apiCtx!.layout.entries).toHaveLength(0)
      expect(apiCtx!.modal).toBeNull()
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("trusted inline Load click mounts EmbeddedPluginCard and respects streaming/untrusted guards", () => {
    const markdown =
      '```plugin-dashboard\n{"plugin":"metrics","tab":"overview","height":"compact"}\n```'
    const el = render(
      <PluginsContext.Provider value={pluginsStore}>
        <PluginEmbedsContext.Provider value={makeEmbedsCtx({ desktopPhase: "running" })}>
          <ChatRenderers thread="ses_1" fr={false}>
            <ChatMarkdown
              text={markdown}
              assistantStreaming={false}
              messageId="msg_2"
            />
          </ChatRenderers>
        </PluginEmbedsContext.Provider>
      </PluginsContext.Provider>,
    )
    const loadBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Load inline"),
    )
    expect(loadBtn).toBeDefined()
    // Untrusted synthetic click does nothing
    act(() => loadBtn!.click())
    expect(el.querySelector(".ob-embed-card")).toBeNull()
    // Trusted click mounts inline EmbeddedPluginCard
    act(() => {
      trustedClick(loadBtn!)
    })
    expect(el.querySelector(".ob-embed-card")).not.toBeNull()
    expect(el.textContent).toContain("99")
  })

  test("PageTab passive 503 wake-and-retry reloads data on trusted Wake & Load click", async () => {
    const origFetch = globalThis.fetch
    let asleep = true
    let woke = 0
    globalThis.fetch = (async () => {
      if (asleep) {
        return new Response(
          JSON.stringify({
            error: "desktop_asleep",
            code: "plugin_page_desktop",
            phase: "sleeping",
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ count: "77" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as unknown as typeof fetch

    const dynamicPageTab: PluginTab = {
      ...pageTab,
      dataUrl: "/metrics",
      cards: [{ kind: "stat", label: "Live", value: "$.count" }],
    }

    try {
      const el = render(
        <PluginEmbedsContext.Provider
          value={makeEmbedsCtx({
            desktopPhase: "running",
            wakeDesktop: async () => {
              woke += 1
              asleep = false
              return true
            },
            layout: {
              v: 1,
              dockEdge: "bottom",
              dockSize: "medium",
              entries: [{ id: "p1", slot: "home", tabKey: dynamicPageTab.key }],
            },
          })}
        >
          <HomeEmbeddedBoard account="u1" tabs={[dynamicPageTab]} />
        </PluginEmbedsContext.Provider>,
      )
      await act(async () => {
        await Bun.sleep(20)
      })
      expect(el.textContent).toContain("Desktop is sleeping")
      const wakeBtn = Array.from(el.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Wake & Load"),
      )
      expect(wakeBtn).toBeDefined()
      await act(async () => {
        trustedClick(wakeBtn!)
        await Bun.sleep(25)
      })
      expect(woke).toBe(1)
      expect(el.textContent).toContain("77")
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("stale GET never overwrites newer PUT revision, Dock clears inert synchronously on overlay close, and tablist supports ArrowRight navigation", async () => {
    const origFetch = globalThis.fetch
    let resolveInitialGet: ((res: Response) => void) | null = null
    let putCount = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/api/desktop")) {
        return new Response(JSON.stringify({ phase: "running" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/api/plugins/embed-layout") && init?.method === "PUT") {
        putCount += 1
        const body = JSON.parse(String(init.body)) as { layout: unknown }
        return new Response(
          JSON.stringify({ layout: body.layout, revision: putCount }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Promise<Response>((resolve) => {
        resolveInitialGet = resolve
      })
    }) as unknown as typeof fetch

    try {
      let apiCtx: PluginEmbedsContextValue | null = null
      function Capture() {
        apiCtx = useContext(PluginEmbedsContext)
        return null
      }
      const el = render(
        <PluginEmbedsProvider
          account="u1"
          tabs={[pageTab, appTab]}
          fullUrl="/"
          mustChangePassword={false}
          onDesk={false}
          fr={false}
          openFullApp={() => true}
          openInSplit={() => true}
        >
          <Capture />
          <PluginEmbedDock account="u1" tabs={[pageTab, appTab]} edge="bottom" />
          <ChatEmbeddedDrawer
            account="u1"
            tabs={[pageTab, appTab]}
            threadId="ses_1"
            open
            onClose={() => {}}
          />
        </PluginEmbedsProvider>,
      )

      // Commit two mutations while the initial GET (rev 0) is still pending
      await act(async () => {
        expect(await apiCtx!.pin("chat", pageTab.key)).toBe(true)
        expect(await apiCtx!.pin("chat", appTab.key)).toBe(true)
      })
      expect(apiCtx!.revision).toBe(2)
      expect(apiCtx!.layout.entries).toHaveLength(2)

      // Now resolve the stale GET with rev 0 empty layout -> must be ignored!
      await act(async () => {
        resolveInitialGet?.(
          new Response(
            JSON.stringify({
              layout: { v: 1, dockEdge: "bottom", dockSize: "medium", entries: [] },
              revision: 0,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        )
        await Bun.sleep(10)
      })
      expect(apiCtx!.revision).toBe(2)
      expect(apiCtx!.layout.entries).toHaveLength(2)

      // ArrowRight on ChatEmbeddedDrawer tablist switches active tab & links tabpanel
      const tablist = el.querySelector('[role="tablist"]')!
      const tabsEls = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      expect(tabsEls).toHaveLength(2)
      expect(tabsEls[0]!.getAttribute("aria-selected")).toBe("true")
      expect(el.querySelector('[role="tabpanel"]')?.getAttribute("aria-labelledby")).toBe(
        tabsEls[0]!.id,
      )
      act(() => {
        tablist.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        )
      })
      expect(tabsEls[1]!.getAttribute("aria-selected")).toBe("true")
      expect(el.querySelector('[role="tabpanel"]')?.getAttribute("aria-labelledby")).toBe(
        tabsEls[1]!.id,
      )

      // Desktop Dock toggles `inert` synchronously on overlay register/unregister
      act(() => {
        apiCtx!.setDockOpen(true)
      })
      const aside = el.querySelector<HTMLElement>("aside.ob-embed-dock")!
      expect(aside.inert).toBe(false)
      const ov = Symbol("sync-inert")
      registerOverlay(ov)
      expect(aside.inert).toBe(true)
      unregisterOverlay(ov)
      expect(aside.inert).toBe(false)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe("Composable multi-dashboard modals (<open-bot-dashboard> & UniversalDashboardModal grid)", () => {
  test("parseModalDashboardSlots enforces schema, whole-slot path rejection, cap 6, reading-order sort, and narrow/overlap fallback routing", () => {
    const raw = [
      // Malformed/reserved path rejected as a whole
      {
        id: "bad-path",
        plugin: "notes",
        tab: "board",
        path: "/view?obthread=evil",
        rect: { top: 0, left: 0, width: 300, height: 240 },
      },
      // Second in visual row 1 (right)
      {
        id: "s-right",
        plugin: "notes",
        tab: "board",
        path: "/view?ok=1",
        rect: { top: 20, left: 320, width: 280, height: 220 },
      },
      // First in visual row 1 (left)
      {
        id: "s-left",
        plugin: "metrics",
        tab: "overview",
        rect: { top: 22, left: 10, width: 280, height: 220 },
      },
      // Overlaps s-left -> routed to fallback (never silently dropped)
      {
        id: "s-overlap",
        plugin: "ext",
        tab: "widget",
        rect: { top: 50, left: 40, width: 280, height: 220 },
      },
      // Narrow (< 240px on mobile 2-col grid) -> routed to fallback
      {
        id: "s-narrow",
        plugin: "metrics",
        tab: "overview",
        rect: { top: 300, left: 10, width: 160, height: 240 },
      },
      // Slots 5 & 6 valid
      {
        id: "s-5",
        plugin: "metrics",
        tab: "overview",
        rect: { top: 560, left: 10, width: 300, height: 200 },
      },
      {
        id: "s-6",
        plugin: "notes",
        tab: "board",
        rect: { top: 780, left: 10, width: 300, height: 200 },
      },
      // 7th slot exceeds MAX_MODAL_DASHBOARD_SLOTS (6)
      {
        id: "s-7-excess",
        plugin: "notes",
        tab: "board",
        rect: { top: 1000, left: 10, width: 300, height: 200 },
      },
    ]
    const parsed = parseModalDashboardSlots(raw, {
      stageWidth: 640,
      stageHeight: 1400,
    })
    expect(parsed.anchored.map((s) => s.id)).toEqual([
      "s-left",
      "s-right",
      "s-5",
      "s-6",
    ])
    expect(parsed.fallback.map((s) => s.id)).toEqual(["s-overlap", "s-narrow"])
    expect(parsed.fallback[0]!.fallbackHeight).toBe(240)
    expect(parsed.all).toHaveLength(6)
    expect(parsed.excessCount).toBe(1)
    expect(parsed.all.some((s) => s.id === "bad-path")).toBe(false)
  })

  test("ModalSlotWorkspace enforces settling cooldown, frozen Load-all banner, approval key invalidation, and protected-route suppression", async () => {
    const slotA = {
      id: "slot-a",
      plugin: "metrics",
      tab: "overview",
      rect: { top: 10, left: 10, width: 280, height: 220 },
    }
    const slotB = {
      id: "slot-b",
      plugin: "ext",
      tab: "widget",
      rect: { top: 260, left: 10, width: 280, height: 220 },
    }
    const el = document.createElement("div")
    document.body.appendChild(el)
    const root = createRoot(el)
    mounts.push({ root, el })

    let approved = new Set<string>()
    let prevIds = new Set<string>()
    let protectedRoute = false
    const renderWorkspace = (rawSlots: unknown[]) => {
      act(() => {
        root.render(
          <PluginEmbedsContext.Provider
            value={makeEmbedsCtx({ desktopPhase: "running" })}
          >
            <ModalSlotWorkspace
              rawSlots={rawSlots}
              stageHeight={600}
              fallbackStageWidth={600}
              account="u1"
              tabs={[pageTab, iframeTab]}
              protectedRoute={protectedRoute}
              requireConsent={() => true}
              approvedKeys={approved}
              previouslyApprovedIds={prevIds}
              onApprove={(k, id) => {
                approved = new Set(approved).add(k)
                prevIds = new Set(prevIds).add(id)
                renderWorkspace(rawSlots)
              }}
              onApproveAll={(items) => {
                const next = new Set(approved)
                const nextIds = new Set(prevIds)
                for (const it of items) {
                  next.add(it.key)
                  nextIds.add(it.slotId)
                }
                approved = next
                prevIds = nextIds
                renderWorkspace(rawSlots)
              }}
              fr={false}
            >
              <div style={{ height: 600 }} />
            </ModalSlotWorkspace>
          </PluginEmbedsContext.Provider>,
        )
      })
    }

    renderWorkspace([slotA, slotB])
    // Banner appears above scroll body for >= 2 unapproved slots and enumerates targets
    const banner = el.querySelector(".ob-modal-slot-consent-banner")
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain("Live Overview")
    expect(banner?.textContent).toContain("Docs Frame")
    // Settling cooldown disables Load all immediately after mount
    const loadAllBtn = banner!.querySelector("button")!
    expect(loadAllBtn.disabled).toBe(true)

    // Wait past 500ms settling cooldown
    await act(async () => {
      await Bun.sleep(MODAL_SLOT_LOAD_COOLDOWN_MS + 80)
    })
    expect(loadAllBtn.disabled).toBe(false)

    // Untrusted synthetic click is ignored
    act(() => loadAllBtn.click())
    expect(approved.size).toBe(0)

    // Trusted click approves the frozen snapshot
    act(() => {
      trustedClick(loadAllBtn)
    })
    expect(approved.size).toBe(2)
    expect(el.querySelector(".ob-modal-slot-consent-banner")).toBeNull()
    expect(el.textContent).toContain("99")

    // Mutating slotA target invalidates its approval and shows Target updated cue
    const mutatedSlotA = { ...slotA, plugin: "ext", tab: "widget" }
    renderWorkspace([mutatedSlotA, slotB])
    expect(el.textContent).toContain("Target updated — confirm to load")

    // Protected route suppresses all mounted slots immediately and collapses stage
    protectedRoute = true
    renderWorkspace([slotA, slotB])
    expect(el.querySelector(".ob-modal-slot-layer")).toBeNull()
    expect(el.querySelector(".ob-modal-slot-consent-banner")).toBeNull()
    expect(
      el.querySelector(".ob-modal-slot-stage")?.getAttribute("data-has-slots"),
    ).toBe("false")

    // Invalid slot entry alone never unlocks 6000px stage height
    protectedRoute = false
    renderWorkspace([{ id: "bad", plugin: "metrics", tab: "overview", path: "/?obthread=evil", rect: { top: 0, left: 0, width: 300, height: 200 } }])
    expect(
      el.querySelector(".ob-modal-slot-stage")?.getAttribute("data-has-slots"),
    ).toBe("false")

    // Sub-threshold 4px + 4px creep triggers 350ms live interaction shield (anchor baseline defense)
    renderWorkspace([slotA])
    await act(async () => {
      await Bun.sleep(MODAL_SLOT_LOAD_COOLDOWN_MS + 40)
    })
    expect(
      el.querySelector(".ob-modal-slot-live")?.getAttribute("data-shielded"),
    ).toBe("false")
    renderWorkspace([
      { ...slotA, rect: { ...slotA.rect, top: slotA.rect.top + 4 } },
    ])
    expect(
      el.querySelector(".ob-modal-slot-live")?.getAttribute("data-shielded"),
    ).toBe("false")
    renderWorkspace([
      { ...slotA, rect: { ...slotA.rect, top: slotA.rect.top + 8 } },
    ])
    expect(
      el.querySelector(".ob-modal-slot-live")?.getAttribute("data-shielded"),
    ).toBe("true")
  })

  test("UniversalDashboardModal supports multi-dashboard composition (+ Add dashboard), promotes next live tile on disable, and strips extraTabs for plugin-opened modals", async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          layout: { v: 1, dockEdge: "bottom", dockSize: "medium", entries: [] },
          revision: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch

    const pageTab2: PluginTab = {
      ...pageTab,
      key: "sales:summary",
      tabId: "summary",
      pluginId: "sales",
      installId: "inst-sales",
      pluginName: "Sales",
      title: "Sales KPI",
      cards: [{ kind: "stat", label: "Deals", value: "42" }],
    }

    const el = document.createElement("div")
    document.body.appendChild(el)
    const root = createRoot(el)
    mounts.push({ root, el })
    let apiCtx: PluginEmbedsContextValue | null = null
    function Capture() {
      apiCtx = useContext(PluginEmbedsContext)
      return null
    }
    const renderProv = (tabs: PluginTab[]) => {
      act(() => {
        root.render(
          <PluginEmbedsProvider
            account="u1"
            tabs={tabs}
            fullUrl="/"
            mustChangePassword={false}
            onDesk={false}
            fr={false}
            openFullApp={() => true}
            openInSplit={() => true}
          >
            <Capture />
          </PluginEmbedsProvider>,
        )
      })
    }

    try {
      renderProv([pageTab, pageTab2])
      // 1. Plugin-opened modal strips extraTabs
      await act(async () => {
        apiCtx!.openModal({
          tabKey: pageTab.key,
          openedByPluginId: "metrics",
          extraTabs: [{ id: "x1", tabKey: pageTab2.key }],
        })
      })
      expect(document.querySelector(".ob-dashboard-modal-grid")).toBeNull()

      // 2. Host-opened multi-dashboard modal renders 2-tile grid with half-sized cards (2-column desktop)
      await act(async () => {
        apiCtx!.openModal({
          tabKey: pageTab.key,
          size: "compact",
          extraTabs: [{ id: "x1", tabKey: pageTab2.key }],
        })
      })
      const grid = document.querySelector(".ob-dashboard-modal-grid")
      expect(grid).not.toBeNull()
      const gridCards = Array.from(grid!.querySelectorAll(".ob-embed-card"))
      expect(gridCards).toHaveLength(2)
      expect(gridCards.every((c) => c.getAttribute("data-size") === "half")).toBe(
        true,
      )
      expect(document.body.textContent).toContain("2 dashboards")
      expect(document.body.textContent).toContain("99")
      expect(document.body.textContent).toContain("42")

      // 2b. Opening + Add dashboard strip and pressing Escape closes ONLY the strip, keeping modal open
      const addBtn = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Add"),
      )
      expect(addBtn).toBeDefined()
      await act(async () => {
        addBtn!.click()
      })
      expect(document.querySelector(".ob-dashboard-modal-add-strip")).not.toBeNull()
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        )
      })
      expect(document.querySelector(".ob-dashboard-modal-add-strip")).toBeNull()
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()

      // 3. Disabling first tile promotes second live tile without closing modal
      renderProv([pageTab2])
      expect(document.querySelector('[role="dialog"]')).not.toBeNull()
      expect(document.querySelector(".ob-dashboard-modal-grid")).toBeNull()
      expect(document.body.textContent).toContain("Sales KPI")

      // 4. Disabling last live tile closes modal
      renderProv([])
      expect(document.querySelector('[role="dialog"]')).toBeNull()

      // Sanity check approval key JSON structure
      const key = modalSlotApprovalKey(
        "u1",
        {
          id: "s1",
          plugin: "metrics",
          tab: "overview",
          tabKey: pageTab.key,
          rect: { top: 0, left: 0, width: 300, height: 220 },
          fallbackHeight: 240,
        },
        pageTab,
      )
      expect(JSON.parse(key)).toEqual([
        "u1",
        "s1",
        "metrics",
        "overview",
        "page",
        "",
        "inst-1",
        "rev-1",
      ])
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
