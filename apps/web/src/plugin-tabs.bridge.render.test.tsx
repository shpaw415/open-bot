import { GlobalRegistrator } from "@happy-dom/global-registrator"

// A DOM for this file only. Bun orders test files by size, and a file that
// server-renders (header.render.test.tsx) relies on `document` being
// undefined — mui-lite portals as soon as a DOM exists — so what this file
// registers, it unregisters.
const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterAll, describe, expect, test } from "bun:test"
import { act } from "react"
import type { Root } from "react-dom/client"
// React DOM detects input event support once, so load it after registration.
const { createRoot } = await import("react-dom/client")
import { type PaneNav, PaneNavContext } from "./back-nav"
import { shellRegistry } from "./plugin-commands"
import { createHandoff, Handoff } from "./plugin-handoff"
import { offeredFile } from "./plugin-resources"
import { AppTab, type AppTabSurface, PluginAppsView, type PluginTab } from "./plugin-tabs"
import { FrameTheme } from "./plugin-theme"
import { resolveTheme } from "../../../packages/plugin-kit/src/theme"
import { type InstalledPluginInfo, PluginsProvider } from "./plugin-ui"
import { WindowContext, type WindowHost } from "./plugin-window"
import { APPS_UI } from "./texts"
import { trustedClick } from "./test-trusted"
import { publishThreadInfos } from "./thread-info"
import { listUiFrames } from "./ui-control/frames"
import { uiController } from "./ui-control/runtime"

// The host side of `window.openbot` (control's plugin-frame-bridge.ts): a
// plugin page opened beside a chat by an action button is told its
// conversation, reaches its synced database and steers its pane — and only
// that page's own frame may ask.

const tab: PluginTab = {
  key: "notes:board",
  pluginId: "notes",
  pluginName: "Notes",
  tabId: "board",
  title: "Board",
  kind: "app",
  path: "/",
  hasDatabase: true,
}
afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

// The pane's URL as the action button wrote it: the action's page, the
// action, and the conversation the pane follows.
const PANE_SEARCH = "?obpath=%2Fboard&obaction=open-board&obthread=ses_a"

type FrameMessage = Record<string, unknown>

class FakeSocket {
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  closed = false
  open() {
    this.onopen?.()
  }
  close() {
    this.closed = true
    this.onclose?.()
  }
}

function mount(
  search = PANE_SEARCH,
  // `split: false` is the pane maximized out of the split.
  options: {
    split?: boolean
    surface?: AppTabSurface
    noDatabase?: boolean
    handoff?: ReturnType<typeof createHandoff>
    windowHost?: WindowHost
    resources?: string[]
    voiceInstall?: { id: string; voice: boolean }
  } = {},
) {
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const realWorker = globalThis.Worker
  const requests: { url: string; body: unknown }[] = []
  const pulls: string[] = []
  const pullBindings: (string | null)[] = []
  const workerCalls: string[] = []
  const posted: FrameMessage[] = []
  const navigated: Record<string, string | null | undefined>[] = []
  let closed = 0
  let width = 0
  const frameWindow = {
    postMessage(message: FrameMessage) {
      posted.push(message)
    },
  }
  let socket: FakeSocket | null = null
  ;(globalThis as any).WebSocket = function Socket(_url: string) {
    socket = new FakeSocket()
    setTimeout(() => socket?.open(), 0)
    return socket
  }
  ;(globalThis as any).Worker = class {
    onmessage: ((event: { data: unknown }) => void) | null = null
    onerror: (() => void) | null = null
    postMessage(input: { id: number; method: string; args: unknown[] }) {
      workerCalls.push(input.method)
      queueMicrotask(() => {
        const value =
          input.method === "open"
            ? 0
            : input.method === "query"
              ? [{ id: "a", body: "one" }]
              : input.method === "apply"
                ? 5
                : true
        this.onmessage?.({ data: { id: input.id, value } })
      })
    }
    terminate() {}
  }
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    requests.push({ url: url.pathname + url.search, body: init?.body })
    if (url.pathname === "/api/ai/v1/chat/completions") {
      const headers=new Headers(init?.headers)
      if (headers.get("x-open-bot-plugin-id")!=="notes" || headers.has("authorization")) throw Error()
      return Response.json({result:"received"})
    }
    if (url.pathname === "/api/plugins/installed" && options.voiceInstall) return Response.json({
      plugins: [{ id: options.voiceInstall.id, pluginId: "notes", enabled: true,
        manifest: { permissions: { voice: options.voiceInstall.voice } } }],
    })
    if (url.pathname === "/api/companion") return Response.json({
      available: true, creditsPerMinute: 5, billing: "payg", maxDurationSeconds: 120,
      personality: "Laya", language: "en", secret: "private", tools: ["private"],
    })
    if (url.pathname === "/api/pages/frame") {
      return Response.json({
        frameUrl: "/api/pages/_frame/tok/",
        passive: JSON.parse(String(init?.body)).passive,
        isolated: false,
      })
    }
    if (url.pathname === "/api/plugins/interactions") return Response.json({ ok: true })
    if (url.pathname === "/api/plugins/db/notes/state") {
      return Response.json({
        binding: "notes-binding",
        shared: false,
        schema: {
          tables: [
            {
              name: "notes",
              sql: 'CREATE TABLE IF NOT EXISTS "notes" ("id" TEXT PRIMARY KEY NOT NULL, "body" TEXT)',
              columns: [
                { name: "id", def: '"id" TEXT NOT NULL' },
                { name: "body", def: '"body" TEXT' },
              ],
              key: ["id"],
            },
          ],
          indexes: [],
        },
        cursor: 5,
        floor: 0,
      })
    }
    if (url.pathname === "/api/plugins/db/notes/pull") {
      pulls.push(url.search)
      pullBindings.push(new Headers(init?.headers).get("x-open-bot-db-binding"))
      return Response.json({
        entries: [
          {
            seq: 5,
            opId: "op-5",
            actor: "server",
            changes: [
              { o: "u", t: "notes", k: ["a"], r: { id: "a", body: "one" } },
            ],
          },
        ],
        cursor: 5,
        more: false,
      })
    }
    return Response.json({ error: "not found" }, { status: 404 })
  }) as typeof fetch

  const container = document.createElement("div")
  const root: Root = createRoot(container)
  let mounted: HTMLIFrameElement | null = null
  const paneNav: PaneNav = {
    pathname: "/notes:board",
    search,
    pushSearch: (patch) => {
      navigated.push(patch)
      return true
    },
    backOr: () => {},
    active: true,
  }
  return {
    requests,
    pulls,
    pullBindings,
    workerCalls,
    posted,
    navigated,
    dom: container,
    get closed() {
      return closed
    },
    get width() {
      return width
    },
    frameWindow,
    setSearch(next: string) {
      paneNav.search = next
    },
    async open(mode: "light" | "dark" = "dark") {
      await act(async () => {
        root.render(
          <FrameTheme.Provider
            value={{
              mode,
              tokens: resolveTheme(mode, {
                background: "#101010",
                surface: "#000000",
                text: "#ffffff",
                muted: "#dddddd",
                accent: "#eeeeee",
                border: "#333333",
                primary: "#0000cc",
              }).tokens,
            }}
          >
            <Handoff.Provider value={options.handoff ?? null}>
              <WindowContext.Provider value={options.windowHost ?? null}>
                <PaneNavContext.Provider value={paneNav}>
                  {options.voiceInstall ? (
                    <PluginsProvider active identity="user-a">
                      <AppTab tab={{ ...tab, installId: "current", hasDatabase: false }} identity="user-a" surface={options.surface} />
                    </PluginsProvider>
                  ) : options.surface ? (
                    <AppTab tab={{ ...tab, hasDatabase: false }} surface={options.surface} passive />
                  ) : <PluginAppsView
                    tabs={[
                      options.noDatabase
                        ? {
                            ...tab,
                            hasDatabase: false,
                            installId: "test-install",
                            resources: options.resources,
                            statusCommands: ["summary"],
                            agentActions: ["open-board"],
                            resultTypes: ["stock-note"],
                          }
                        : tab,
                    ]}
                    status={{
                      status: "ready",
                      error: "",
                      refreshing: false,
                      refresh: async () => {},
                    }}
                    selectedKey="notes:board"
                    onOpen={() => {}}
                    onClose={() => {}}
                    onAddPlugin={() => {}}
                    onManagePlugins={() => {}}
                    meId="user-a"
                    onCloseSplit={
                      options.split === false
                        ? undefined
                        : () => {
                            closed++
                          }
                    }
                    onPaneWidth={
                      options.split === false
                        ? undefined
                        : (share) => {
                            width = share
                          }
                    }
                  />}
                </PaneNavContext.Provider>
              </WindowContext.Provider>
            </Handoff.Provider>
          </FrameTheme.Provider>,
        )
        await new Promise((resolve) => setTimeout(resolve, 80))
      })
      const iframe = container.querySelector("iframe")
      if (!iframe) throw new Error("app frame did not render")
      Object.defineProperty(iframe, "contentWindow", {
        value: frameWindow,
        configurable: true,
      })
      mounted = iframe
      return iframe.getAttribute("src") ?? ""
    },
    iframe: () => {
      if (!mounted) throw new Error("not mounted")
      return mounted
    },
    async send(
      data: FrameMessage,
      from: unknown = frameWindow,
      origin = "null",
    ) {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { source: "open-bot-frame", ...data },
            source: from as never,
            origin,
          }),
        )
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    },
    async event(type: string, properties: unknown) {
      const current = socket
      if (!current?.onmessage) throw new Error("the event stream is not open")
      await act(async () => {
        current.onmessage?.({ data: JSON.stringify({ type, properties }) })
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    },
    close() {
      act(() => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
      globalThis.WebSocket = realSocket
      globalThis.Worker = realWorker
    },
  }
}

const repliesTo = (posted: FrameMessage[], id: unknown) =>
  posted.filter(
    (message) => message.id === id && message.source === "open-bot-shell",
  )

function voiceRequest(view: ReturnType<typeof mount>, id: string, patch: FrameMessage = {}, source: unknown = view.frameWindow) {
  const { port1, port2 } = new MessageChannel()
  const replies: FrameMessage[] = []
  port1.onmessage = event => replies.push(event.data)
  const event = new MessageEvent("message", {
    data: { type: "ob-voice", source: "open-bot-frame", op: "start", frame: "tok", opts: {}, id, ...patch },
    source: source as never, origin: "null",
  })
  Object.defineProperty(event, "ports", { value: [port2] })
  window.dispatchEvent(event)
  return { replies, port: port1 }
}

test("voice requires this install's grant even on a direct message", async () => {
  for (const voiceInstall of [{ id: "current", voice: false }, { id: "old", voice: true }]) {
    const view = mount("", { voiceInstall })
    try {
      await view.open()
      await view.send({ type: "ob-ready" })
      expect(view.posted.find(m => m.type === "ob-capabilities")?.capabilities).not.toContain("voice")
      const request = voiceRequest(view, "probe", { op: "availability" })
      await Bun.sleep(10)
      expect(request.replies).toEqual([{ type: "error", code: "unavailable" }])
      expect(view.requests.some(r => r.url.startsWith("/api/companion"))).toBe(false)
      request.port.close()
    } finally { view.close() }
  }
})

test("floating voice scopes pricing, controls and events; navigation cancels consent and rejects replay", async () => {
  const view = mount("", { voiceInstall: { id: "current", voice: true }, surface: {
    kind: "floating", id: "orb", visible: true, expanded: true, onResize() {},
  } })
  const calls: { signal: AbortSignal; resolve(session: typeof controls): void; emit(type: string, data?: unknown): void }[] = []
  const actions: unknown[] = []
  const controls = { mute(muted: boolean) { actions.push(muted) }, interrupt() { actions.push("interrupt") }, stop() { actions.push("stop") } }
  const open = (e: Event) => { calls.push((e as CustomEvent).detail) }
  window.addEventListener("ob-companion-open", open)
  try {
    await view.open()
    await view.send({ type: "ob-ready" })
    expect(view.posted.find(m => m.type === "ob-capabilities")?.capabilities).toContain("voice.start")
    const probe = voiceRequest(view, "probe", { op: "availability", pluginId: "other" })
    await Bun.sleep(10)
    expect(view.requests.at(-1)?.url).toBe("/api/companion?pluginId=notes")
    expect(probe.replies).toEqual([{ type: "availability", value: {
      available: true, creditsPerMinute: 5, billing: "payg", maxDurationSeconds: 120, personality: "Laya", language: "en",
    } }])
    probe.port.close()
    voiceRequest(view, "wrong", {}, {}).port.close()
    voiceRequest(view, "stale", { frame: "another" }).port.close()
    voiceRequest(view, "bad", { opts: { tools: true, threadId: "other" } }).port.close()
    expect(calls).toHaveLength(0)
    const live = voiceRequest(view, "live", { pluginId: "fake", opts: {
      personality: "user", language: "auto", instructions: "Talk", maxDurationSeconds: 42,
    } })
    const call = calls[0]!
    expect(call).toMatchObject({ pluginId: "notes", instructions: "Talk", maxDurationSeconds: 42 })
    call.emit("transcript", { role: "user", text: "before consent" })
    call.resolve(controls)
    call.emit("tool", "private")
    call.emit("listening", "private")
    call.emit("transcript", { role: "tool", text: "private" })
    call.emit("transcript", { role: "user", text: "Hello", context: "private" })
    for (const command of ["mute", "unmute", "interrupt", "stop", "stop"]) live.port.postMessage(command)
    await Bun.sleep(20)
    expect(actions).toEqual([true, false, "interrupt", "stop"])
    expect(call.signal.aborted).toBe(true)
    expect(live.replies).toEqual([{ type: "started" }, { type: "listening" },
      { type: "transcript", value: { role: "user", text: "Hello" } }, { type: "ended", value: undefined }])
    live.port.close()
    voiceRequest(view, "live").port.close()
    expect(calls).toHaveLength(1)
    const pending = voiceRequest(view, "pending")
    act(() => { view.iframe().dispatchEvent(new Event("load")) })
    expect(calls[1]!.signal.aborted).toBe(true)
    calls[1]!.resolve(controls)
    expect(actions.at(-1)).toBe("stop")
    expect(actions).toHaveLength(5)
    pending.port.close()
    voiceRequest(view, "last").port.close()
    calls[2]!.resolve(controls)
  } finally {
    window.removeEventListener("ob-companion-open", open)
    view.close()
  }
  expect(calls[2]!.signal.aborted).toBe(true)
  expect(actions).toHaveLength(6)
})

test("a passive widget can only act as its plugin and resize its own surface", async () => {
  const sizes: unknown[] = []
  const surface: AppTabSurface = {
    kind: "floating", id: "voice", visible: true, expanded: false, onResize: size => sizes.push(size),
  }
  const view = mount("", { surface })
  const request = { type: "ob-surface", pluginId: "other", id: "q" }
  const opens: unknown[] = []
  const open = (event: Event) => {
    const detail = (event as CustomEvent).detail
    opens.push(detail.pluginId)
    detail.resolve({ status: "submitted" })
  }
  window.addEventListener("ob-plugin-open-modal", open)
  try {
    await view.open()
    expect(JSON.parse(String(view.requests[0]?.body)).passive).toBe(true)
    expect(view.dom.textContent).toBe("")
    await view.send({ type: "ob-ready" })
    expect(view.posted.find(m => m.type === "ob-floating")).toMatchObject({ expanded: false, visible: true })
    await view.send({ ...request, op: "expand" }, {})
    await view.send({ ...request, op: "resize", opts: { width: 4097, height: 1 } })
    await view.send({ ...request, op: "resize", opts: { width: 56, height: 56 } })
    expect(sizes).toEqual([{ width: 56, height: 56 }])
    await view.send({ ...request, op: "getData" })
    expect(view.posted.at(-1)?.ok).toBe(false)
    await view.send({ ...request, op: "presence" }, {})
    await view.send({ ...request, op: "presence" })
    const opts = { id: "voice", pluginId: "other", op: "settle", patch: { visible: false } }
    await view.send({ ...request, op: "update", opts })
    expect(view.requests.filter(r => r.url === "/api/plugins/interactions").map(r => JSON.parse(String(r.body)))).toEqual([
      { op: "presence", pluginId: tab.pluginId },
      { op: "update", pluginId: tab.pluginId, id: "voice", patch: opts.patch },
    ])
    await view.send({ ...request, op: "open", opts: { ...opts, timeout: 0 } })
    await view.send({ ...request, op: "open", opts: { ...opts, data: "x".repeat(16384) } })
    await view.send({ ...request, op: "open", opts })
    expect(opens).toEqual([tab.pluginId])
    expect(view.posted.at(-1)?.value).toEqual({ status: "submitted" })
  } finally {
    window.removeEventListener("ob-plugin-open-modal", open)
    view.close()
  }
})

test("only the modal's own frame receives its input and settles its request", async () => {
  const results: unknown[] = []
  const view = mount("", { surface: {
    kind: "modal", id: "review", data: { line: 3 }, settle: async (...args) => { results.push(args) },
  } })
  try {
    await view.open()
    const ask = { type: "ob-surface", id: "read", op: "getData" }
    await view.send(ask, {})
    expect(repliesTo(view.posted, "read")).toHaveLength(0)
    await view.send(ask)
    expect(view.posted.at(-1)?.value).toEqual({ line: 3 })
    await view.send({ ...ask, op: "close" }, {})
    await view.send({ ...ask, op: "submit", opts: { data: true, requestId: "other" } })
    expect(results).toEqual([["submitted", true]])
  } finally { view.close() }
})

test("modal surface advertises apps.list but omits apps.embed and apps.render", async () => {
  const view = mount("", {
    voiceInstall: { id: "current", voice: false },
    surface: {
      kind: "modal",
      id: "review",
      data: {},
      settle: async () => {},
    },
  })
  try {
    await view.open()
    await view.send({ type: "ob-ready" })
    const modalCaps = view.posted.find((m) => m.type === "ob-capabilities")
      ?.capabilities as string[] | undefined
    expect(modalCaps).toContain("apps.list")
    expect(modalCaps).not.toContain("apps.embed")
    expect(modalCaps).not.toContain("apps.render")
  } finally {
    view.close()
  }
})

test("embed and dashboard-modal surfaces enforce opaque sandbox, minimal capabilities, handler denials, and source-verified Escape relay", async () => {
  const embedView = mount(PANE_SEARCH, {
    voiceInstall: { id: "current", voice: true },
    surface: { kind: "embed", id: "emb_1", slot: "home" },
    resources: ["pickFile", "share"],
  })
  try {
    await embedView.open()
    const iframe = embedView.iframe()
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms allow-popups")
    expect(iframe.getAttribute("allow")).toContain("camera 'none'")
    expect(iframe.getAttribute("allow")).toContain("clipboard-write 'none'")
    expect(iframe.getAttribute("data-tour-frame")).toBeNull()

    await embedView.send({ type: "ob-ready" })
    const embedCaps = embedView.posted.find((m) => m.type === "ob-capabilities")
      ?.capabilities as string[] | undefined
    expect(embedCaps).toEqual([
      "packDb",
      "storage",
      "storage.get",
      "storage.set",
      "storage.remove",
      "storage.keys",
    ])
    // Handler-level enforcement even if a frame sends raw requests
    await embedView.send({ id: "ai1", type: "ai-request", op: "models" })
    expect(repliesTo(embedView.posted, "ai1")[0]).toMatchObject({ ok: false })
    await embedView.send({ id: "surf1", type: "ob-surface", op: "open", opts: { id: "m1" } })
    expect(repliesTo(embedView.posted, "surf1")[0]).toMatchObject({ ok: false })
    await embedView.send({ id: "pane1", type: "pane-close" })
    expect(repliesTo(embedView.posted, "pane1")[0]).toMatchObject({ ok: false })
    await embedView.send({ id: "img1", type: "images-list" })
    expect(repliesTo(embedView.posted, "img1")[0]).toMatchObject({ ok: false })
    await embedView.send({ id: "clip1", type: "clip-write", text: "stolen" })
    expect(embedView.posted.some((m) => m.type === "clip-result" && m.id === "clip1" && m.err)).toBe(true)
  } finally {
    embedView.close()
  }

  let escaped = 0
  const modalView = mount("", {
    voiceInstall: { id: "current", voice: true },
    surface: {
      kind: "dashboard-modal",
      id: "notes:board",
      onEscape: () => {
        escaped += 1
      },
    },
  })
  try {
    await modalView.open()
    await modalView.send({ type: "ob-ready" })
    const modalCaps = modalView.posted.find((m) => m.type === "ob-capabilities")
      ?.capabilities as string[] | undefined
    expect(modalCaps).toContain("apps.list")
    expect(modalCaps).toContain("ai")
    expect(modalCaps).not.toContain("apps.open")
    expect(modalCaps).not.toContain("apps.embed")
    expect(modalCaps).not.toContain("modal.open")
    expect(modalCaps).not.toContain("voice.start")
    // Foreign window, non-opaque origin, or missing/wrong grant prefix cannot spoof ob-modal-escape
    await modalView.send({ type: "ob-modal-escape", frame: "tok" }, {})
    await modalView.send({ type: "ob-modal-escape", frame: "tok" }, modalView.frameWindow, "https://evil.example")
    await modalView.send({ type: "ob-modal-escape", frame: "tok" }, modalView.frameWindow, "")
    await modalView.send({ type: "ob-modal-escape" })
    await modalView.send({ type: "ob-modal-escape", frame: "wrong-prefix" })
    expect(escaped).toBe(0)
    // Authenticated opaque modal frame with matching grant prefix triggers onEscape
    await modalView.send({ type: "ob-modal-escape", frame: "tok" })
    expect(escaped).toBe(1)
  } finally {
    modalView.close()
  }

  // Path-backed modal (surface.kind === "modal") validates ob-dashboard-slots grant prefix, origin, rate cap, ob-ready & 2nd onLoad teardown
  const receivedSlots: Array<{ contentHeight: number; slots: unknown[] }> = []
  let pathModalEscaped = 0
  const pathModalView = mount("", {
    surface: {
      kind: "modal",
      id: "compose",
      data: null,
      settle: async () => {},
      onEscape: () => {
        pathModalEscaped += 1
      },
      onDashboardSlots: (payload) => {
        receivedSlots.push(payload)
      },
    },
  })
  try {
    await pathModalView.open()
    // Wrong frame prefix or wrong origin rejected
    await pathModalView.send({
      type: "ob-dashboard-slots",
      frame: "bad",
      contentHeight: 400,
      slots: [{ id: "s1", plugin: "notes", tab: "board", rect: { top: 0, left: 0, width: 300, height: 200 } }],
    })
    await pathModalView.send(
      {
        type: "ob-dashboard-slots",
        frame: "tok",
        contentHeight: 400,
        slots: [{ id: "s1", plugin: "notes", tab: "board", rect: { top: 0, left: 0, width: 300, height: 200 } }],
      },
      pathModalView.frameWindow,
      "https://evil.example",
    )
    expect(receivedSlots.some((p) => p.slots.length > 0)).toBe(false)
    // Valid grant prefix accepted
    await pathModalView.send({
      type: "ob-dashboard-slots",
      frame: "tok",
      contentHeight: 420,
      slots: [{ id: "s1", plugin: "notes", tab: "board", rect: { top: 10, left: 0, width: 300, height: 200 } }],
    })
    expect(receivedSlots.at(-1)?.slots).toHaveLength(1)
    expect(receivedSlots.at(-1)?.contentHeight).toBe(420)
    // ob-ready clears stale slots, then bridged navigation emits new slots BEFORE 2nd load -> load #2 preserves new slots
    await pathModalView.send({ type: "ob-ready" })
    expect(receivedSlots.at(-1)?.slots).toHaveLength(0)
    await act(async () => {
      pathModalView.iframe().dispatchEvent(new Event("load"))
    })
    await pathModalView.send({ type: "ob-ready" })
    await pathModalView.send({
      type: "ob-dashboard-slots",
      frame: "tok",
      contentHeight: 460,
      slots: [{ id: "s2", plugin: "notes", tab: "board", rect: { top: 10, left: 0, width: 300, height: 200 } }],
    })
    await act(async () => {
      pathModalView.iframe().dispatchEvent(new Event("load"))
    })
    expect(receivedSlots.at(-1)?.slots).toHaveLength(1)
    expect(receivedSlots.at(-1)?.contentHeight).toBe(460)
    // Subsequent unbridged load (no ob-ready) clears stale slots immediately
    await act(async () => {
      pathModalView.iframe().dispatchEvent(new Event("load"))
    })
    expect(receivedSlots.at(-1)?.slots).toHaveLength(0)
    // Authenticated ob-modal-escape works on path modal
    await pathModalView.send({ type: "ob-modal-escape", frame: "tok" })
    expect(pathModalEscaped).toBe(1)
  } finally {
    pathModalView.close()
  }
})

test("only the mounted frame discovers host actions and accesses scoped JSON", async () => {
  const handoff = createHandoff()
  handoff.register("ses_a", async () => "sent" as const)
  const windowHost: WindowHost = { windowId: 2, focus() {}, open: () => true, publish() {} }
  const view = mount(PANE_SEARCH, { noDatabase: true, handoff, windowHost, resources: ["share", "pickFile"] })
  const request = { key: "draft", scope: "window", thread: null }
  const value = { parts: [false, 0, null] }
  const rpc = async (id: string, type: string, extra = {}) => {
    await view.send({ ...request, id, type, ...extra })
    return repliesTo(view.posted, id)[0]
  }
  try {
    await view.open()
    await view.send({ type: "ob-ready" }, {})
    await view.send({ ...request, type: "storage-set", id: "fake", value }, {})
    expect(repliesTo(view.posted, "fake")).toEqual([])
    expect(view.posted.some(m => m.type === "ob-capabilities")).toBe(false)
    await view.send({ type: "ob-ready" })
    expect(view.posted.find(m => m.type === "ob-capabilities")?.capabilities).toEqual([
      "modal", "modal.open", "user", "user.presence", "presence", "fab", "fab.update", "fab.hide", "fab.show", "fab.reset",
      "apps", "apps.request", "apps.handle", "apps.intents.v2", "apps.listIntents", "apps.list", "apps.open", "apps.embed", "apps.render",
      "storage", "storage.get", "storage.set", "storage.remove", "storage.keys",
      "window.open", "window.focus", "window.save", "window.restore", "window.status", "window.close",
      "pane.close", "pane.navigate", "pane.setWidth", "pane",
      "agent", "agent.request", "resources", "resources.pickFile", "resources.share", "resources.drag", "ai", "packDb",
    ])
    expect(await rpc("chat","ai-request",{op:"chat/completions",opts:{model:"instance/chat"}})).toMatchObject({ok:true,value:{result:"received"}})
    expect(await rpc("escape","ai-request",{op:"../providers/grants"})).toMatchObject({ok:false})
    expect((await rpc("missing", "storage-get"))?.value).toBeNull()
    expect(await rpc("set", "storage-set", { value })).toMatchObject({ ok: true, value: undefined })
    expect((await rpc("keys", "storage-keys"))?.value).toEqual(["draft"])
    windowHost.windowId = 1
    await view.open()
    expect((await rpc("other", "storage-get"))?.value).toBeNull()
    windowHost.windowId = 2
    const beforeSwitch = view.posted.length
    view.setSearch(PANE_SEARCH.replace("ses_a", "ses_b"))
    await view.open()
    const updates = view.posted.slice(beforeSwitch)
    const refresh = updates.findIndex(m => m.type === "ob-capabilities")
    expect(refresh).toBeGreaterThanOrEqual(0)
    expect(updates.findIndex(m => m.type === "ob-context")).toBeGreaterThan(refresh)
    expect((await rpc("read", "storage-get"))?.value).toEqual(value)
    expect(await rpc("stale", "storage-keys", { scope: "thread", thread: "ses_a" }))
      .toMatchObject({ ok: false, error: { code: "storage_thread" } })
    expect(await rpc("remove", "storage-remove")).toMatchObject({ ok: true, value: undefined })
    expect((await rpc("empty", "storage-keys"))?.value).toEqual([])
  } finally {
    view.close()
  }
})

describe("a plugin page opened beside a chat (the frame host)", () => {
  test("standalone files reach the intended install once, including a second launch into a ready frame", async () => {
    const host = createHandoff()
    const plugin = {
      id: "test-install",
      pluginId: "notes",
      name: "Notes",
      enabled: true,
      manifest: {
        dashboard: { commands: [{ id: "view", title: "View", tab: "board" }] },
      },
    } as unknown as InstalledPluginInfo
    const command = shellRegistry([plugin], [tab]).commands[0]
    const view = mount("", { noDatabase: true, handoff: host })
    try {
      await view.open()
      await view.send({ type: "input-ready" })
      for (const name of ["first.csv", "second.csv"]) {
        const resource = offeredFile("workspace", {
          name,
          bytes: new ArrayBuffer(7),
        })
        if (!resource) throw new Error("expected file")
        const url = host.stage(command, "", {
          kind: "resource",
          mode: "open",
          resource,
        })
        expect(url).toMatch(/^\/notes:board\?obshare=[\d-]+$/)
        const { search, searchParams } = new URL(url, "http://localhost")
        expect(
          host.take(
            searchParams.get("obshare") ?? "",
            tab.key,
            "notes:",
            "",
            "replacement",
          ),
        ).toBeNull()
        view.setSearch(search)
        expect(await view.open()).not.toContain("obshare")
        expect(
          view.posted.filter((m) => m.type === "ob-input").at(-1)?.input,
        ).toMatchObject({ resource, threadId: "", command: "view" })
        await view.send({ type: "input-ready" })
      }
      expect(view.posted.filter((m) => m.type === "ob-input")).toHaveLength(2)
    } finally {
      host.clear()
      view.close()
    }
  })
  test("a window restores only its own draft and publishes declared statuses", async () => {
    const events: string[] = []
    const view = mount(PANE_SEARCH, {
      noDatabase: true,
      windowHost: {
        focus: () => events.push("focus"),
        maximize: () => events.push("maximize"),
        open: (key) => {
          events.push(key)
          return true
        },
        publish: (id, status) => events.push(`${id} ${status.progress}`),
      },
    })
    try {
      await view.open()
      await view.send({ type: "ob-ready" })
      expect(
        view.posted.find((m) => m.type === "ob-window")?.state,
      ).toMatchObject({ split: true, active: true })
      await view.send({
        type: "pane-save",
        id: "save",
        thread: "ses_a",
        value: { draft: "hello" },
      })
      expect(repliesTo(view.posted, "save")[0]).toMatchObject({ ok: true })
      await view.send({ type: "pane-restore", id: "restore", thread: "ses_a" })
      expect(repliesTo(view.posted, "restore")[0]).toMatchObject({
        value: { draft: "hello" },
      })
      view.setSearch(PANE_SEARCH.replace("ses_a", "ses_b"))
      await view.open()
      await view.send({ type: "pane-restore", id: "other", thread: "ses_b" })
      expect(repliesTo(view.posted, "other")[0]).toMatchObject({
        ok: true,
        value: null,
      })
      await view.send({ type: "pane-restore", id: "stale", thread: "ses_a" })
      expect(repliesTo(view.posted, "stale")[0]).toMatchObject({ ok: false })
      await view.send({
        type: "pane-status",
        id: "bad",
        command: "other",
        label: "other",
      })
      await view.send({
        type: "pane-status",
        id: "tick",
        command: "summary",
        label: "progress",
        progress: 45,
      })
      await view.send({ type: "pane-focus", id: "focus" })
      await view.send({ type: "pane-open", id: "open", tab: "extra" })
      await view.send({ type: "pane-maximize", id: "max" })
      expect(events).toEqual([
        "notes:summary 45",
        "focus",
        "notes:extra",
        "maximize",
      ])
    } finally {
      view.close()
    }
  })
  test("delivers reviewed content once and cancels an app proposal on a thread switch", async () => {
    const host = createHandoff()
    const plugin = {
      pluginId: "notes",
      name: "Notes",
      enabled: true,
      manifest: {
        dashboard: {
          actions: [
            {
              id: "open-board",
              label: "Notes",
              tab: "board",
              context: ["thread"],
              path: "/board",
            },
          ],
          commands: [{ id: "add", action: "open-board", title: "Add" }],
        },
      },
    } as unknown as InstalledPluginInfo
    const command = shellRegistry([plugin], [tab]).commands[0]
    const input = { kind: "selection" as const, text: "order twelve" }
    const url = host.stage(command, "ses_a", input)
    expect(url).not.toContain("twelve")
    const params = new URL(url, "http://localhost").searchParams
    const share = params.get("obshare") ?? ""
    expect(host.take(share, tab.key, command.target.key, "ses_b")).toBeNull()
    const prompts: string[] = []
    host.register("ses_a", async (text) => {
      prompts.push(text)
      return "sent"
    })
    const view = mount(`?${params}`, { noDatabase: true, handoff: host })
    try {
      const src = await view.open()
      expect(src).not.toContain("obshare")
      await view.send({ type: "input-ready" })
      await view.send({ type: "input-ready" })
      expect(view.posted.filter((m) => m.type === "ob-input")).toMatchObject([
        { input: { ...input, threadId: "ses_a", command: "add" } },
      ])
      const ask = {
        type: "agent-request",
        id: "ask",
        thread: "ses_a",
        text: "Improve",
        resultType: "stock-note",
      }
      await view.send({ ...ask, id: "unknown", resultType: "other" })
      expect(repliesTo(view.posted, "unknown")[0]).toMatchObject({ ok: false })
      await view.send(ask)
      expect(repliesTo(view.posted, "ask")).toEqual([])
      const draft =
        view.dom.querySelector("textarea") ?? document.querySelector("textarea")
      expect(draft?.value).toBe("Improve")
      expect(prompts).toEqual([])
      view.setSearch(PANE_SEARCH.replace("ses_a", "ses_b"))
      await view.open()
      expect(repliesTo(view.posted, "ask")[0]).toMatchObject({
        ok: false,
        error: { code: "cancelled" },
      })
      expect(prompts).toEqual([])
    } finally {
      view.close()
      host.clear()
    }
  })

  test("a reviewed request is submitted once and returns a queue receipt", async () => {
    const host = createHandoff()
    const prompts: string[] = []
    host.register("ses_a", async (text) => {
      prompts.push(text)
      return "queued"
    })
    const view = mount(PANE_SEARCH, { noDatabase: true, handoff: host })
    try {
      await view.open()
      await view.send({
        type: "agent-request",
        id: "q",
        thread: "ses_a",
        text: "Rewrite",
        resultType: "stock-note",
      })
      expect(repliesTo(view.posted, "q")).toEqual([])
      const send = [
        ...view.dom.querySelectorAll("button"),
        ...document.querySelectorAll("button"),
      ].find((b) => b.textContent === "Send")
      expect(send).toBeDefined()
      await act(async () => {
        if (send) {
          trustedClick(send)
          trustedClick(send)
        }
      })
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('"type":"stock-note"')
      expect(repliesTo(view.posted, "q")).toMatchObject([
        { ok: true, value: { status: "queued" } },
      ])
    } finally {
      view.close()
    }
  })
  test("a mounted app receives live palette changes and the latest mode on ready", async () => {
    const view = mount(PANE_SEARCH, { noDatabase: true })
    try {
      await view.open()
      const frame = view.iframe()
      await view.send({ type: "ob-ready" })
      const modes = () =>
        view.posted.filter((m) => m.type === "ob-theme").map((m) => m.mode)
      expect(modes().at(-1)).toBe("dark")
      await view.open("light")
      expect(view.iframe()).toBe(frame)
      expect(modes().at(-1)).toBe("light")
      await view.send({ type: "ob-ready" })
      expect(modes().at(-1)).toBe("light")
    } finally {
      view.close()
    }
  })
  test("is opened on the action's page, told its conversation, and reaches its database", async () => {
    publishThreadInfos([
      {
        id: "ses_a",
        title: "Notes de réunion",
        persona: "Reviewer",
        busy: false,
        folder: { id: "d1", name: "Billing team" },
        project: {
          id: "p-billing",
          slug: "billing",
          name: "Billing Platform",
          inherited: true,
        },
      },
    ])
    const view = mount()
    try {
      const src = await view.open()
      // The action's path, not the tab's.
      expect(view.requests[0]?.url).toBe("/api/pages/frame")
      expect(JSON.parse(String(view.requests[0]?.body)).path).toBe("/board")
      // The launch rides the frame URL for the page server's first answer.
      const url = new URL(src, "http://localhost")
      expect(url.pathname).toBe("/api/pages/_frame/tok/")
      expect(url.searchParams.get("obplugin")).toBe("notes")
      expect(url.searchParams.get("obaction")).toBe("open-board")
      expect(url.searchParams.get("obthread")).toBe("ses_a")
      expect(url.searchParams.get("obtitle")).toBe("Notes de réunion")
      expect(url.searchParams.get("obpersona")).toBe("Reviewer")
      expect(url.searchParams.get("obfolderid")).toBe("d1")
      expect(url.searchParams.get("obfolder")).toBe("Billing team")
      expect(url.searchParams.get("obproject")).toBe("billing")
      expect(url.searchParams.get("obprojectinherited")).toBe("1")
      // The mirror opened, took the server's schema and replayed the log.
      expect(view.workerCalls.slice(0, 3)).toEqual(["open", "schema", "apply"])
      expect(view.pulls).toEqual(["?since=0"])
      expect(view.pullBindings).toEqual(["notes-binding"])
      // The page's bridge announces itself; the shell hands it the
      // conversation (and again on the frame's load event).
      const expectedContext = {
        source: "open-bot-shell",
        type: "ob-context",
        context: {
          plugin: { id: "notes" },
          action: { id: "open-board" },
          thread: {
            id: "ses_a",
            title: "Notes de réunion",
            persona: "Reviewer",
            folder: { id: "d1", name: "Billing team" },
            project: {
              id: "p-billing",
              slug: "billing",
              name: "Billing Platform",
              inherited: true,
            },
          },
        },
      }
      expect(view.posted).not.toContainEqual(expectedContext)
      await view.send({ type: "ob-ready" })
      expect(view.posted).toContainEqual(expectedContext)
      const iframe = view.iframe()
      await act(async () => {
        iframe.dispatchEvent(new Event("load"))
        await new Promise((resolve) => setTimeout(resolve, 5))
      })
      expect(view.posted.filter((m) => m.type === "ob-context")).toHaveLength(2)

      // When the thread's project changes (e.g. folder re-pointed or agent/user
      // selects another project), the plugin frame receives a fresh ob-context.
      await act(async () => {
        publishThreadInfos([
          {
            id: "ses_a",
            title: "Notes de réunion",
            persona: "Reviewer",
            busy: false,
            folder: { id: "d1", name: "Billing team" },
            project: {
              id: "p-core",
              slug: "core",
              name: "Core API",
              inherited: false,
            },
          },
        ])
      })
      expect(view.posted.filter((m) => m.type === "ob-context")).toHaveLength(3)
      expect(view.posted.filter((m) => m.type === "ob-context").at(-1)).toEqual(
        {
          source: "open-bot-shell",
          type: "ob-context",
          context: {
            plugin: { id: "notes" },
            action: { id: "open-board" },
            thread: {
              id: "ses_a",
              title: "Notes de réunion",
              persona: "Reviewer",
              folder: { id: "d1", name: "Billing team" },
              project: {
                id: "p-core",
                slug: "core",
                name: "Core API",
                inherited: false,
              },
            },
          },
        },
      )

      await view.send({ type: "db-status", id: "q1" })
      expect(view.posted).toContainEqual({
        source: "open-bot-shell",
        id: "q1",
        ok: true,
        value: { status: "ready" },
      })
      await view.send({
        type: "db-query",
        id: "q2",
        sql: "SELECT * FROM notes",
        params: [],
      })
      expect(view.posted).toContainEqual({
        source: "open-bot-shell",
        id: "q2",
        ok: true,
        value: [{ id: "a", body: "one" }],
      })
      // A write the screen refuses never leaves the frame host.
      await view.send({
        type: "db-query",
        id: "q3",
        sql: "DELETE FROM notes",
        params: [],
      })
      expect(view.posted).toContainEqual({
        source: "open-bot-shell",
        id: "q3",
        ok: false,
        error: {
          code: "plugin_db_sql",
          message: expect.stringContaining("a read starts with"),
        },
      })
      // The page may ask for a sync itself: the log is pulled again and a
      // replayed entry is announced to it.
      await view.send({ type: "db-sync", id: "s1" })
      expect(view.posted).toContainEqual({
        source: "open-bot-shell",
        id: "s1",
        ok: true,
        value: 1,
      })
      expect(view.posted).toContainEqual({
        source: "open-bot-shell",
        type: "db-changed",
        seq: 5,
        tables: ["notes"],
      })
    } finally {
      view.close()
    }
  })

  test("carries no app header while it is the chat's split pane", async () => {
    // Opened by a chat action: no "back to the apps" arrow and no favorite
    // toggle — the split's own bar (the switcher on phones) leaves or
    // closes the pane — and the frame is what fills it.
    const pane = mount()
    try {
      await pane.open()
      expect(
        pane.dom.querySelector(`[aria-label="${APPS_UI.backToApps}"]`),
      ).toBeNull()
      expect(
        pane.dom.querySelector(
          `[aria-label="${APPS_UI.addFavorite(tab.title)}"]`,
        ),
      ).toBeNull()
      expect(pane.dom.querySelector("iframe")).not.toBeNull()
    } finally {
      pane.close()
    }
    // Maximized out of the split, the same page is an ordinary app page:
    // the header returns.
    const maximized = mount(PANE_SEARCH, { split: false })
    try {
      await maximized.open()
      expect(
        maximized.dom.querySelector(`[aria-label="${APPS_UI.backToApps}"]`),
      ).not.toBeNull()
      expect(
        maximized.dom.querySelector(
          `[aria-label="${APPS_UI.addFavorite(tab.title)}"]`,
        ),
      ).not.toBeNull()
    } finally {
      maximized.close()
    }
  })

  test("only the page's own frame may ask", async () => {
    publishThreadInfos([])
    const view = mount()
    try {
      await view.open()
      const before = view.posted.length
      // Another frame on the page (a preview, an embedded card) posing with
      // the bridge's source tag gets nothing: not a read, not a pane move.
      const stranger = { postMessage() {} }
      await view.send({ type: "db-status", id: "x1" }, stranger)
      await view.send({ type: "pane-close", id: "x2" }, stranger)
      await view.send(
        { type: "pane-navigate", id: "x3", path: "/elsewhere" },
        stranger,
      )
      await view.send(
        { type: "db-query", id: "x4", sql: "SELECT 1", params: [] },
        stranger,
      )
      expect(repliesTo(view.posted, "x1")).toHaveLength(0)
      expect(repliesTo(view.posted, "x4")).toHaveLength(0)
      expect(view.closed).toBe(0)
      expect(view.navigated).toEqual([])
      expect(view.posted.length).toBe(before)
    } finally {
      view.close()
    }
  })

  test("steers its pane: another page, a share of the window, or closed", async () => {
    publishThreadInfos([])
    const view = mount()
    try {
      await view.open()
      await view.send({
        type: "pane-navigate",
        id: "p1",
        path: "/board?item=3",
      })
      // The pane's own URL changes, in place.
      expect(view.navigated).toEqual([{ obpath: "/board?item=3" }])
      expect(view.posted).toContainEqual({
        source: "open-bot-shell",
        id: "p1",
        ok: true,
        value: true,
      })
      // Not a path of this plugin: refused, nothing moves.
      await view.send({
        type: "pane-navigate",
        id: "p2",
        path: "//evil.example/",
      })
      await view.send({ type: "pane-navigate", id: "p3", path: "/../secrets" })
      expect(view.navigated).toHaveLength(1)
      expect(repliesTo(view.posted, "p2")[0]).toMatchObject({
        ok: false,
        error: { code: "pane_refused" },
      })
      expect(repliesTo(view.posted, "p3")[0]).toMatchObject({ ok: false })
      await view.send({ type: "pane-width", id: "w1", width: 0.4 })
      expect(view.width).toBe(0.4)
      await view.send({ type: "pane-width", id: "w2", width: 0.9 })
      expect(view.width).toBe(0.4)
      await view.send({ type: "pane-close", id: "c1" })
      expect(view.closed).toBe(1)
    } finally {
      view.close()
    }
  })

  test("follows the conversation: a change from the chat reaches the page", async () => {
    const view = mount()
    try {
      await view.open()
      publishThreadInfos([
        { id: "ses_a", title: "Renamed", persona: null, busy: true },
      ])
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(view.posted.at(-1)).toEqual({
        source: "open-bot-shell",
        type: "ob-context",
        context: {
          plugin: { id: "notes" },
          action: { id: "open-board" },
          thread: {
            id: "ses_a",
            title: "Renamed",
            persona: null,
            folder: null,
            project: null,
          },
        },
      })
      // The control plane says the database changed: the mirror pulls.
      const before = view.pulls.length
      await view.event("plugin-db.changed", { pluginId: "notes", seq: 6 })
      expect(view.pulls.length).toBe(before + 1)
      expect(view.pullBindings[before]).toBe("notes-binding")
      // Another plugin's database is not this one's.
      await view.event("plugin-db.changed", { pluginId: "other", seq: 7 })
      expect(view.pulls.length).toBe(before + 1)
    } finally {
      view.close()
    }
  })

  test("useFrameUiBridge registers ob-ui-frame-ready, survives visibility toggles, enforces uiControl & floating expanded", async () => {
    const pluginWithUi = {
      id: "inst-ui",
      pluginId: "stock",
      version: "1.0.0",
      name: "Stock",
      description: "Stock",
      author: "test",
      category: "utilities",
      repo: "a/b",
      installedAt: 0,
      updatedAt: 0,
      enabled: true,
      manifest: {
        permissions: { uiControl: "act" as const },
      },
    } as unknown as InstalledPluginInfo
    const grant = "grant123456789012345"
    const realFetch = globalThis.fetch
    const realWs = globalThis.WebSocket
    globalThis.WebSocket = class FakeWs {
      readyState = 1
      addEventListener() {}
      removeEventListener() {}
      send() {}
      close() {}
    } as unknown as typeof WebSocket
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/pages/frame")) {
        return Response.json({ frameUrl: `/api/pages/_frame/${grant}/`, isolated: false })
      }
      if (url.includes("/api/plugins")) {
        return Response.json({ plugins: [pluginWithUi] })
      }
      return Response.json({})
    }) as unknown as typeof fetch

    const hostDiv = document.createElement("div")
    const root = createRoot(hostDiv)
    const tab: PluginTab = {
      key: "stock:app",
      pluginId: "stock",
      pluginName: "Stock",
      installId: "inst-ui",
      tabId: "app",
      title: "Stock",
      kind: "app",
    }
    const unbindHost = uiController.bindHost({
      userId: "u-bridge",
      language: "en",
      mobile: false,
      splitOpen: false,
      focusPane: 1,
      setFocusPane: () => {},
      navigatePrimary: () => true,
      navigateSecondary: () => true,
      openSplitSecondary: () => true,
      historyWithBypass: () => {},
      isTourActive: () => false,
    })

    const renderSurface = (expanded: boolean, visible = true) => (
      <PluginsProvider active identity="u-bridge">
        <AppTab
          identity="u-bridge"
          tab={tab}
          surface={{ kind: "floating", id: "fab1", expanded, visible, onResize: () => {} }}
        />
      </PluginsProvider>
    )

    try {
      await act(async () => {
        root.render(renderSurface(true, true))
        await new Promise((r) => setTimeout(r, 30))
      })
      const iframe = hostDiv.querySelector("iframe")!
      expect(iframe).not.toBeNull()
      Object.defineProperty(iframe, "isConnected", { value: true, configurable: true })
      const fakeWin = { postMessage: () => {} } as unknown as Window
      Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true })

      // Register frame-initiated MessageChannel
      const regCh = new MessageChannel()
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "null",
            source: fakeWin,
            data: { source: "open-bot-frame", type: "ob-ui-frame-ready", frame: grant },
            ports: [regCh.port2],
          }),
        )
        await Promise.resolve()
      })
      expect(listUiFrames().some((f) => f.pluginId === "stock")).toBe(true)

      // Toggle expanded=false -> frame port survives, but ob-ui-api is refused while collapsed!
      await act(async () => {
        root.render(renderSurface(false, true))
        await Promise.resolve()
      })
      expect(listUiFrames().some((f) => f.pluginId === "stock")).toBe(true)
      const collapsedCh = new MessageChannel()
      const collapsedReply = new Promise<Record<string, unknown>>((resolve) => {
        collapsedCh.port1.onmessage = (ev) => resolve(ev.data as Record<string, unknown>)
      })
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: fakeWin,
          data: { source: "open-bot-frame", type: "ob-ui-api", op: "state", params: {}, frame: grant, id: "req-1" },
          ports: [collapsedCh.port2],
        }),
      )
      expect(await collapsedReply).toEqual({ type: "error", code: "unavailable" })

      // Expand again -> ob-ui-api state succeeds!
      await act(async () => {
        root.render(renderSurface(true, true))
        await Promise.resolve()
      })
      const expandedCh = new MessageChannel()
      const expandedReply = new Promise<Record<string, unknown>>((resolve) => {
        expandedCh.port1.onmessage = (ev) => resolve(ev.data as Record<string, unknown>)
      })
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: fakeWin,
          data: { source: "open-bot-frame", type: "ob-ui-api", op: "state", params: {}, frame: grant, id: "req-2" },
          ports: [expandedCh.port2],
        }),
      )
      const okRes = await expandedReply
      expect(okRes.type).toBe("result")
      regCh.port1.close()
    } finally {
      await act(async () => root.unmount())
      unbindHost()
      globalThis.fetch = realFetch
      globalThis.WebSocket = realWs
    }
  })
})
