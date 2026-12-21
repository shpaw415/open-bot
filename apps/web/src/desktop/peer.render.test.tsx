import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { registerOverlay, unregisterOverlay } from "../dialog-a11y"
import { usePluginAppBridge } from "../plugin-apps"
import type { Command } from "../plugin-commands"
import { createHandoff, Handoff, usePluginHandoff } from "../plugin-handoff"
import { usePluginIntents } from "../plugin-intents"
import { parsePluginLaunch } from "../plugin-panel"
import type { PluginTab } from "../plugin-tabs"
import { PluginsProvider } from "../plugin-ui"
import { WindowContext } from "../plugin-window"
import { trustedClick } from "../test-trusted"
import { bindDesktopFrame, listenFrame } from "./frame-transport"
import type { DesktopPeer } from "./peer"

const ownDom = !GlobalRegistrator.isRegistered
if (ownDom) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const cleanup: (() => void)[] = []
afterEach(() => {
  setSystemTime()
  for (const dispose of cleanup.splice(0).reverse()) dispose()
})
afterAll(() => {
  if (ownDom) GlobalRegistrator.unregister()
})

const tab: PluginTab = {
  key: "notes:editor",
  pluginId: "notes",
  pluginName: "Notes",
  title: "Notes",
  kind: "app",
  tabId: "editor",
  installId: "same-install",
  frameRevision: "r1",
  path: "/editor",
}
function peer(id: string) {
  let handle = id
  const props: DesktopPeer = {
    windowId: "desk:" + id,
    label: "#" + id,
    visible: true,
    focused: true,
    shown: () => !!props.visible,
    active: () => !!props.focused && !!props.visible,
    handle: () => handle,
  }
  return {
    props,
    replace: () => {
      handle += "-next"
    },
  }
}
const cmd: Command = {
  id: "notes:import",
  installId: tab.installId,
  frameRevision: tab.frameRevision,
  slots: [],
  title: "Import",
  target: {
    key: "notes:edit",
    tabKey: tab.key,
    pluginId: "notes",
    pluginName: "Notes",
    thread: true,
    width: null,
    label: "Edit",
    path: null,
  },
}

test("mailboxes enforce revision, window, thread, document, timeout and single consumption", () => {
  const box = createHandoff(true)
  cleanup.push(box.clear)
  const one = peer("1")
  const two = peer("2")
  box.desktopSelection("thread")
  box.register("thread", async () => "sent")
  function reserve(owner: DesktopPeer, text: string) {
    const url = box.stage(cmd, "thread", { kind: "message", text })
    expect(url).not.toContain(text)
    const launch = parsePluginLaunch(new URL(url, location.origin).search)!
    const id = launch.shareId!
    expect(
      box.reserveDesktop(
        id,
        owner.windowId,
        { ...tab, frameRevision: "r2" },
        launch,
      ),
    ).toBe(false)
    expect(
      box.reserveDesktop(id, owner.windowId, tab, {
        ...launch,
        path: "/other",
      }),
    ).toBe(false)
    return { id, ok: box.reserveDesktop(id, owner.windowId, tab, launch) }
  }
  const take = (id: string, owner: DesktopPeer) =>
    box.take(
      id,
      tab.key,
      "notes:edit",
      "thread",
      tab.installId,
      owner,
      tab.frameRevision,
    )
  const a = reserve(one.props, "private A")
  const b = reserve(two.props, "private B")
  expect([a.ok, b.ok]).toEqual([true, true])
  expect(reserve(one.props, "already busy").ok).toBe(false)
  expect(box.bindDocument(a.id, two.props.windowId, "2")).toBe(false)
  expect(take(a.id, one.props)).toBeNull()
  expect(box.bindDocument(a.id, one.props.windowId, "1")).toBe(true)
  expect(box.bindDocument(b.id, two.props.windowId, "2")).toBe(true)
  expect(take(a.id, two.props)).toBeNull()
  expect(take(b.id, two.props)).toMatchObject({ text: "private B" })
  expect(take(b.id, two.props)).toBeNull()
  one.replace()
  expect(box.bindDocument(a.id, one.props.windowId, "1-next")).toBe(false)
  expect(take(a.id, one.props)).toBeNull()
  const changed = reserve(two.props, "stale chat")
  box.bindDocument(changed.id, two.props.windowId, "2")
  box.desktopSelection("other")
  box.register("other", async () => "sent")
  box.desktopSelection("thread")
  box.register("thread", async () => "sent")
  expect(take(changed.id, two.props)).toBeNull()
  const closedChat = reserve(two.props, "closed chat")
  expect(closedChat.ok).toBe(true)
  box.bindDocument(closedChat.id, two.props.windowId, "2")
  const before = box.chatEpoch
  box.desktopSelection("thread")
  expect(box.chatEpoch).toBe(before)
  box.desktopSelection("")
  box.register("thread", async () => "sent") // stale Workspace effect
  expect(box.chat("thread")).toBeUndefined()
  expect(box.stage(cmd, "thread", { kind: "message", text: "late" })).toBe("")
  box.desktopSelection("thread")
  box.register("thread", async () => "sent")
  expect(box.chatEpoch).toBeGreaterThan(before)
  const dirty = reserve(two.props, "recipient changed")
  expect(dirty.ok).toBe(true) // old reservation released immediately
  expect(take(closedChat.id, two.props)).toBeNull()
  box.bindDocument(dirty.id, two.props.windowId, "2")
  two.props.dirty = true
  expect(take(dirty.id, two.props)).toBeNull()
  two.props.dirty = false
  expect(take(dirty.id, two.props)).toBeNull()
  const expired = reserve(two.props, "expired item")
  box.bindDocument(expired.id, two.props.windowId, "2")
  setSystemTime(Date.now() + 60_001)
  expect(take(expired.id, two.props)).toBeNull()
  const closed = reserve(two.props, "closed window")
  box.dropDesktop(two.props.windowId)
  expect(box.bindDocument(closed.id, two.props.windowId, "2")).toBe(false)
})

function endpoint(id: string) {
  const messages: Record<string, unknown>[] = []
  const frame = { current: document.createElement("iframe") }
  const source = {
    postMessage: () => {
      throw new Error("global fallback")
    },
  } as unknown as Window
  Object.defineProperty(frame.current, "contentWindow", { value: source })
  const port = {
    postMessage: (data: Record<string, unknown>) => messages.push(data),
    close() {},
    onmessage: null,
  } as unknown as MessagePort
  cleanup.push(bindDesktopFrame(frame, id, () => true))
  const event = new MessageEvent("message", {
    source,
    origin: "null",
    data: { type: "ob-desk-connect", proof: id },
  })
  Object.defineProperty(event, "ports", { value: [port] })
  window.dispatchEvent(event)
  function send(data: object) {
    act(() => {
      port.onmessage!(
        new MessageEvent("message", {
          data: { source: "open-bot-frame", ...data },
        }),
      )
    })
  }
  return { ...peer(id), frame, messages, send }
}

async function mount() {
  const node = document.body.appendChild(document.createElement("div"))
  const root = createRoot(node)
  const oldFetch = globalThis.fetch,
    oldSocket = globalThis.WebSocket
  const embeds: unknown[] = []
  const launches: string[] = []
  const contextual: [string, number][] = []
  const plugins = [
    {
      id: tab.installId,
      frameRevision: tab.frameRevision,
      pluginId: "notes",
      enabled: true,
      name: "Notes",
      manifest: {
        dashboard: {
          tabs: [
            { kind: "app", id: "editor", title: "Notes", path: "/editor" },
          ],
        },
      },
    },
  ]
  globalThis.WebSocket = class {
    close() {}
  } as unknown as typeof WebSocket
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), location.origin).pathname
    if (path === "/api/plugins/installed")
      return Response.json({ plugins, policy: "manual", configured: true })
    if (path === "/api/desk-frames/embed") {
      embeds.push(JSON.parse(String(init?.body)))
      return Response.json({
        embedUrl: "/api/pages/_embed/token",
        expiresAt: Date.now() + 10000,
      })
    }
    return Response.json({})
  }) as typeof fetch
  const [source, a, b] = [endpoint("source"), endpoint("1"), endpoint("2")]
  a.props.focused = b.props.focused = false
  function Frame({ item }: { item: ReturnType<typeof endpoint> }) {
    const app = usePluginAppBridge(
      tab,
      "u1",
      item.frame,
      "/",
      false,
      true,
      null,
      false,
      false,
      undefined,
      item.props,
    )
    const intent = usePluginIntents(
      tab,
      "u1",
      item.frame,
      "/",
      false,
      item.props,
    )
    return (
      <>
        {app}
        {intent}
      </>
    )
  }
  const view = () =>
    root.render(
      <PluginsProvider active identity="u1">
        {[source, a, b].map((item) => (
          <WindowContext.Provider
            key={item.props.label}
            value={{
              desktop: {
                revision: "r1",
                shown: item.props.shown(),
                active: item.props.active(),
                interactive: item.props.active(),
                minimized: false,
                placement: "free",
                dirty: !!item.props.dirty,
                minimize: () => false,
                snap: () => false,
                setDirty() {},
                setTitle() {},
                close: () => false,
                navigate: () => false,
                markContextual() {
                  contextual.push([item.props.windowId, item.messages.length])
                },
              },
              publish() {},
              focus() {},
              open: () => false,
              openReviewed: (url) => {
                launches.push("reviewed:" + url)
                return true
              },
              openSplit: (url) => {
                launches.push(url)
                return true
              },
            }}
          >
            <Frame item={item} />
          </WindowContext.Provider>
        ))}
      </PluginsProvider>,
    )
  cleanup.push(() => {
    act(() => root.unmount())
    node.remove()
    globalThis.fetch = oldFetch
    globalThis.WebSocket = oldSocket
  })
  await act(async () => view())
  return { source, a, b, embeds, launches, contextual, render: () => act(() => view()) }
}
function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((el) =>
    el.textContent?.includes(label),
  )
  expect(button).toBeDefined()
  act(() => trustedClick(button!))
}

test("Desktop app chooser addresses exactly one document and never redirects an expired choice", async () => {
  const { source, a, b, embeds, launches, contextual } = await mount()
  const open = {
    type: "apps-open",
    app: tab.key,
    params: { document: "invoice" },
  }
  source.send({ ...open, id: "forged", windowId: "desk:2" })
  expect(source.messages.pop()).toMatchObject({
    id: "forged",
    error: { code: "invalid_request" },
  })
  source.send({ ...open, id: "first" })
  expect(document.body.textContent).toContain("New window")
  expect(a.messages).toHaveLength(0)
  const blocking = Symbol("other review")
  registerOverlay(blocking)
  try {
    click("#2")
    expect(b.messages).toHaveLength(0)
    expect(contextual).toEqual([])
  } finally {
    unregisterOverlay(blocking)
  }
  click("#2")
  expect(contextual).toEqual([["desk:2", 0]])
  expect(a.messages).toHaveLength(0)
  expect(b.messages[0]).toMatchObject({
    type: "ob-app-open",
    event: { params: open.params },
  })
  expect(source.messages.pop()).toMatchObject({
    id: "first",
    value: { status: "already_open" },
  })
  source.send({ ...open, id: "changed" })
  a.replace()
  click("#1")
  expect(a.messages).toHaveLength(0)
  expect(source.messages.pop()).toMatchObject({ id: "changed", ok: false })
  expect(launches).toHaveLength(0)
  source.send({ ...open, id: "reviewed" })
  click("New window")
  expect(launches.pop()).toStartWith("reviewed:/notes:editor")
  a.props.visible = false
  b.props.dirty = true
  source.send({ ...open, id: "fresh" })
  expect(launches).toHaveLength(1)
  expect(b.messages).toHaveLength(1)
  await act(async () =>
    source.send({ ...open, type: "apps-embed", id: "embed", forceEmbed: true }),
  )
  expect(embeds).toEqual([
    {
      handle: "source",
      installId: tab.installId,
      frameRevision: tab.frameRevision,
      pluginId: "notes",
      tabId: "editor",
      path: "/editor",
      params: open.params,
    },
  ])
  expect(source.messages.pop()).toMatchObject({
    id: "embed",
    value: { status: "embedded" },
  })
  expect(contextual).toEqual([["desk:2", 0]])
})

test("plain live opens preserve the default window checkpoint", async () => {
  const { source, a, contextual } = await mount()
  source.send({ type: "apps-open", app: tab.key, id: "plain" })
  click("#1")
  expect(a.messages[0]).toMatchObject({ type: "ob-app-open" })
  expect(contextual).toEqual([])
})

test("Desktop intents work without split, label duplicate recipients and cancel on minimize", async () => {
  const { source, a, b, render } = await mount()
  for (const item of [a, b])
    item.send({
      type: "apps-register",
      intent: "data.import",
      registration: "reg",
      spec: { accepts: [{ format: "text/plain" }] },
    })
  const input = { format: "text/plain", data: { text: "note" } }
  const request = {
    type: "apps-request",
    request: { intent: "data.import", payload: input },
  }
  source.send({ ...request, id: "first" })
  click("#1")
  expect(a.messages[0]).toMatchObject({ type: "ob-intent", input })
  expect(b.messages).toHaveLength(0)
  a.props.visible = false
  render()
  expect(source.messages.pop()).toMatchObject({
    id: "first",
    error: { code: "apps_cancelled" },
  })
  b.props.visible = false
  render()
  source.send({ ...request, id: "none" })
  expect(source.messages.pop()).toMatchObject({
    id: "none",
    error: { code: "apps_unavailable" },
  })
})

test("the private port of the selected instance receives the reviewed file once, after resume", () => {
  const host = createHandoff(true)
  const node = document.body.appendChild(document.createElement("div"))
  const root = createRoot(node)
  const unrelated = endpoint("sibling")
  const receiver = endpoint("target")
  receiver.props.visible = false
  const fileCmd: Command = {
    ...cmd,
    target: {
      key: "notes:tab:editor",
      tabKey: tab.key,
      pluginId: tab.pluginId,
      pluginName: tab.pluginName,
      label: "Open",
      plainTab: true,
      thread: false,
      path: null,
      width: null,
    },
  }
  const url = host.stage(fileCmd, "", {
    kind: "resource",
    mode: "open",
    resource: {
      kind: "file",
      bytes: new Uint8Array([7]).buffer,
      mime: "text/plain",
      name: "note.txt",
      source: "files",
      uri: "open-bot://resource/42",
    },
  })
  const launch = parsePluginLaunch(new URL(url, location.origin).search)
  if (!launch?.shareId) throw new Error("Expected share")
  expect(
    host.reserveDesktop(launch.shareId, receiver.props.windowId, tab, launch),
  ).toBe(true)
  // An unrelated change to Chat must preserve a threadless file reservation.
  host.desktopSelection("other")
  host.desktopSelection("")
  function Frame({ item }: { item: ReturnType<typeof endpoint> }) {
    return usePluginHandoff(tab, launch, item.frame, "/", item.props)
  }
  const render = () =>
    act(() =>
      root.render(
        <Handoff.Provider value={host}>
          <Frame item={unrelated} />
          <Frame item={receiver} />
        </Handoff.Provider>,
      ),
    )
  cleanup.push(() => {
    act(() => root.unmount())
    node.remove()
    host.clear()
  })
  render()
  unrelated.send({ type: "input-ready" })
  receiver.send({ type: "input-ready" })
  expect(unrelated.messages).toHaveLength(0)
  expect(receiver.messages).toHaveLength(0)
  receiver.props.visible = true
  render()
  receiver.send({ type: "input-ready" })
  expect(receiver.messages).toHaveLength(1)
  expect(receiver.messages[0]).toMatchObject({
    type: "ob-input",
    input: { kind: "resource", resource: { name: "note.txt" } },
  })
})

test("device releases survive a busy Desktop port and still require a live grant", () => {
  setSystemTime(new Date(2026, 11, 1))
  const source = {} as Window
  const frame = { current: { contentWindow: source } as HTMLIFrameElement }
  const port = { close() {}, postMessage() {} } as unknown as MessagePort
  let valid = true
  cleanup.push(bindDesktopFrame(frame, "proof", () => valid))
  const received: string[] = []
  cleanup.push(listenFrame(frame, (event) => received.push(event.data.type)))
  const event = new MessageEvent("message", {
    source,
    origin: "null",
    data: { type: "ob-desk-connect", proof: "proof" },
  })
  Object.defineProperty(event, "ports", { value: [port] })
  window.dispatchEvent(event)
  function send(type: string, kind?: string) {
    port.onmessage?.(
      new MessageEvent("message", {
        data: { source: "open-bot-frame", id: "track", type, kind },
      }),
    )
  }
  for (let i = 0; i < 256; i++) send("input-ready")
  send("media-request")
  send("media-release", "video")
  send("media-release")
  valid = false
  send("media-release")
  expect(received.slice(256)).toEqual(["media-release", "media-release"])
})
