import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, expect, test } from "bun:test"
import { act } from "react"
import { AppTab, type PluginTab } from "../plugin-tabs"
import { trustedClick } from "../test-trusted"
import {
  desktopFramesFrozen,
  mountDesktopLeases,
  revalidateDesktopLeases,
  watchLease,
} from "./frame-lease"
import {
  clearDesktopStorage,
  pluginStorage,
  sweepDesktopStorage,
} from "../plugin-storage"
import { checkpoint, type WindowHost, WindowContext } from "../plugin-window"

const registered = !GlobalRegistrator.isRegistered
if (registered) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(() => {
  if (registered) GlobalRegistrator.unregister()
})
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import("react-dom/client")

const tab: PluginTab = {
  key: "stock:board",
  pluginId: "stock",
  pluginName: "Stock",
  title: "Board",
  kind: "app",
  tabId: "board",
  installId: "install",
  frameRevision: "rev",
}

test("one attested document owns the window and a hidden frame cannot open a dialog or take focus", async () => {
  const unmountLeases = mountDesktopLeases()
  const originalFetch = globalThis.fetch
  const target = {
    postMessage: () => {
      throw new Error("Unverified global fallback")
    },
  } as unknown as Window
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLIFrameElement.prototype,
    "contentWindow",
  )
  // A detached iframe has no WindowProxy in this DOM.
  Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
    configurable: true,
    get: () => target,
  })
  const requests: string[] = []
  globalThis.fetch = (async (url: string, options: RequestInit) => {
    requests.push(url)
    if (url === "/api/pages/frame") {
      expect(JSON.parse(String(options.body)).desktop).toEqual({
        version: 1,
        installId: "install",
        frameRevision: "rev",
        tabId: "board",
      })
      return Response.json({
        frameUrl: "/api/pages/_frame/tok/",
        isolated: true,
        desktop: {
          version: 1,
          frameRevision: "rev",
          proof: "proof",
          handle: "handle",
          expiresAt: Date.now() + 120000,
        },
      })
    }
    if (url === "/api/desk-frames/renew")
      return Response.json({
        results: [{ handle: "handle", status: "expired" }],
      })
    return Response.json({ ok: true })
  }) as unknown as typeof fetch
  const container = document.createElement("div")
  const root = createRoot(container)
  const actions: unknown[] = []
  const host: WindowHost = {
    windowId: "desk:w",
    open: (key) => {
      actions.push(key)
      return true
    },
    focus: () => actions.push("focus"),
    publish: () => {},
    desktop: {
      revision: "rev",
      active: true,
      interactive: true,
      shown: true,
      placement: "free",
      minimized: false,
      dirty: false,
      snap: (p) => {
        actions.push(p)
        return true
      },
      minimize: () => true,
      setDirty: (v) => actions.push(v),
      setTitle: (v) => actions.push(v),
      close: () => false,
      navigate: () => false,
      onReady: () => actions.push("ready"),
    },
  }
  async function render() {
    await act(async () => {
      root.render(
        <WindowContext.Provider value={{ ...host }}>
          <AppTab identity="person" tab={tab} />
        </WindowContext.Provider>,
      )
      await Bun.sleep(5)
    })
  }
  const messages: Record<string, unknown>[] = []
  const port = {
    onmessage: null,
    close() {},
    postMessage: (data: Record<string, unknown>) => messages.push(data),
  } as unknown as MessagePort
  function connect(proof: string, origin = "null") {
    const event = new MessageEvent("message", {
      source: target,
      origin,
      data: { type: "ob-desk-connect", proof },
    })
    Object.defineProperty(event, "ports", { value: [port] })
    window.dispatchEvent(event)
  }
  async function send(data: object) {
    await act(async () => {
      port.onmessage!(
        new MessageEvent("message", {
          data: { source: "open-bot-frame", ...data },
        }),
      )
    })
  }
  try {
    await render()
    const iframe = container.querySelector("iframe")
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin")
    expect(iframe?.getAttribute("allow")).toContain("camera 'none'")
    connect("bad")
    connect("proof", "http://localhost")
    expect(port.onmessage).toBeNull()
    connect("proof")
    await send({ type: "ob-ready" })
    expect(actions).toEqual(["ready"])
    expect(
      messages.find((m) => m.type === "ob-capabilities")?.capabilities,
    ).toContain("window.setDirty")
    window.dispatchEvent(
      new MessageEvent("message", {
        source: target,
        data: {
          source: "open-bot-frame",
          id: "forge",
          type: "pane-dirty",
          dirty: true,
        },
      }),
    )
    await send({
      id: "a",
      type: "pane-title",
      title: "A",
      windowId: "desk:other",
    })
    await send({ id: "a2", type: "pane-title", title: "A\u202e" })
    await send({ id: "b", type: "pane-dirty", dirty: true })
    await send({ id: "c", type: "pane-title", title: "Stock" })
    await send({ id: "c2", type: "pane-open", tab: "board?obthread=private" })
    expect(messages.find((m) => m.id === "c2")).toMatchObject({
      ok: false,
      error: { code: "pane_refused" },
    })
    await send({ id: "d", type: "pane-close" })
    expect(messages.find((m) => m.id === "d")).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    })
    expect(actions).toEqual(["ready", true, "Stock"])
    host.desktop = { ...host.desktop!, close: () => true }
    await render()
    await send({ id: "accept", type: "pane-close" })
    expect(messages.find((m) => m.id === "accept")).toMatchObject({
      ok: true,
      value: true,
    })
    // Dragging leaves the same window focused and visible. Device authority
    // must still end, even if the browser completes a prompt after the drag.
    const media = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")
    const permissions = Object.getOwnPropertyDescriptor(navigator, "permissions")
    let camera = "granted"
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: {
        query: async ({ name }: PermissionDescriptor) => ({
          state: name === "camera" ? camera : "prompt",
        }),
      },
    })
    const pending = Promise.withResolvers<unknown>()
    let opened = 0
    let stopped = 0
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia() {
          opened++
          return pending.promise
        },
      },
    })
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    dialog.setAttribute("aria-modal", "true")
    const allow = () =>
      act(() =>
        trustedClick(container.querySelector('.ob-device-confirm')!),
      )
    try {
      await send({ id: "cam", type: "media-request", video: true })
      expect(container.textContent).not.toContain("Allow access")
      expect(opened).toBe(1)
      await send({ id: "cam", type: "media-release" })
      camera = "prompt"
      await send({ id: "revoked", type: "media-request", video: true })
      expect(container.textContent).toContain("Allow access to your camera")
      await send({ id: "revoked", type: "media-release" })
      await send({ id: "mic", type: "media-request", audio: true })
      document.body.append(dialog)
      allow()
      expect(opened).toBe(1)
      dialog.remove()
      allow()
      expect(opened).toBe(2)
      host.desktop = { ...host.desktop!, interactive: false }
      await render()
      expect(messages.find((m) => m.id === "mic")).toMatchObject({
        type: "media-denied",
        error: "cancelled",
      })
      host.desktop = { ...host.desktop!, interactive: true }
      await render()
      await act(async () => {
        pending.resolve({ getTracks: () => [{ stop: () => stopped++ }] })
      })
      expect(stopped).toBe(2)
      expect(messages.some((m) => m.type === "media-offer")).toBe(false)
      await send({ id: "mic2", type: "media-request", audio: true })
      expect(container.textContent).toContain("Allow access")
      expect(container.textContent).toContain("while this window stays active")
      host.desktop = { ...host.desktop!, interactive: false }
      await render()
      expect(container.textContent).not.toContain("Allow access")
      expect(messages.find((m) => m.id === "mic2")).toMatchObject({
        type: "media-denied",
        error: "cancelled",
      })
    } finally {
      dialog.remove()
      if (permissions) Object.defineProperty(navigator, "permissions", permissions)
      else Reflect.deleteProperty(navigator, "permissions")
      if (media) Object.defineProperty(navigator, "mediaDevices", media)
      else Reflect.deleteProperty(navigator, "mediaDevices")
    }
    const geo = Object.getOwnPropertyDescriptor(navigator, "geolocation")
    const midi = Object.getOwnPropertyDescriptor(navigator, "requestMIDIAccess")
    let fix: PositionCallback | undefined
    const cleared: number[] = []
    const access = Promise.withResolvers<unknown>()
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        watchPosition(cb: PositionCallback) {
          fix = cb
          return 19
        },
        clearWatch(id: number) {
          cleared.push(id)
        },
      },
    })
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: () => access.promise,
    })
    try {
      host.desktop = { ...host.desktop!, interactive: true }
      await render()
      await send({ id: "geo", type: "geo-request", kind: "watch" })
      allow()
      await send({ id: "midi", type: "midi-request" })
      allow()
      host.desktop = { ...host.desktop!, interactive: false }
      await render()
      expect(cleared).toEqual([19])
      host.desktop = { ...host.desktop!, interactive: true }
      await render()
      await act(async () => {
        fix!({ coords: { latitude: 1 } } as GeolocationPosition)
        access.resolve({ inputs: new Map(), outputs: new Map() })
      })
      expect(messages.filter((m) => m.id === "geo")).toMatchObject([
        { type: "geo-response", err: { message: "cancelled" } },
      ])
      expect(messages.filter((m) => m.id === "midi")).toMatchObject([
        { type: "midi-denied", error: "cancelled" },
      ])
    } finally {
      if (geo) Object.defineProperty(navigator, "geolocation", geo)
      else Reflect.deleteProperty(navigator, "geolocation")
      if (midi) Object.defineProperty(navigator, "requestMIDIAccess", midi)
      else Reflect.deleteProperty(navigator, "requestMIDIAccess")
    }
    host.desktop = {
      ...host.desktop!,
      minimized: true,
      shown: false,
      interactive: false,
      active: false,
    }
    await render()
    expect(container.querySelector("iframe")).toBe(iframe)
    expect(
      messages.filter((m) => m.type === "ob-window").at(-1)?.state,
    ).toMatchObject({ visible: false, minimized: true })
    await send({ id: "e", type: "pane-focus" })
    await send({ id: "f", type: "media-request", audio: true })
    expect(container.textContent).not.toContain("Allow access")
    expect(actions).toEqual(["ready", true, "Stock"])
    window.dispatchEvent(
      Object.assign(new Event("pagehide"), { persisted: true }),
    )
    expect(desktopFramesFrozen()).toBe(true)
    await send({ id: "frozen", type: "pane-dirty", dirty: false })
    expect(actions).toEqual(["ready", true, "Stock"])
    await act(async () => {
      expect(await revalidateDesktopLeases()).toBe(true)
    })
    expect(container.textContent).toContain("expired")
    await send({ id: "late", type: "pane-dirty", dirty: false })
    expect(actions).toEqual(["ready", true, "Stock"])
    act(() => container.querySelector("button")!.click())
    expect(actions.at(-1)).toBe(tab.key)
    expect(requests.filter((n) => n === "/api/pages/frame")).toHaveLength(1)
  } finally {
    act(() => root.unmount())
    unmountLeases()
    globalThis.fetch = originalFetch
    if (descriptor)
      Object.defineProperty(
        HTMLIFrameElement.prototype,
        "contentWindow",
        descriptor,
      )
    else Reflect.deleteProperty(HTMLIFrameElement.prototype, "contentWindow")
  }
})

test("closing 100 windows frees their checkpoints and partitions, preserving siblings, revisions and Classic", () => {
  const owner = {
    identity: "desk-account",
    installId: "i",
    pluginId: "p",
    thread: null,
  }
  const scope = [owner.identity, owner.installId, "board", "", "", "rev"]
  const desktop = { revision: "rev", tab: "board" }
  const read = { type: "storage-get", key: "k", scope: "window" }
  const write = { ...read, type: "storage-set", value: 42 }
  const sibling = { ...owner, desktop, windowId: "desk:sibling" as const }
  pluginStorage(owner, write)
  pluginStorage(sibling, write)
  expect(
    pluginStorage(
      { ...sibling, desktop: { ...desktop, revision: "rev2" } },
      read,
    ),
  ).toBeNull()
  expect(() => pluginStorage({ ...owner, desktop }, write)).toThrow()
  const before = sessionStorage.length
  for (let i = 0; i < 100; i++) {
    const windowId = `desk:${i}` as const
    const binding = { ...owner, desktop, windowId }
    pluginStorage(binding, write)
    checkpoint(sessionStorage, scope, "save", i, windowId)
    expect(checkpoint(sessionStorage, scope, "restore", null, windowId)).toBe(i)
    clearDesktopStorage(owner.identity, windowId)
    expect(sessionStorage.length).toBe(before)
    expect(pluginStorage(binding, read)).toBeNull()
  }
  expect(pluginStorage(sibling, read)).toBe(42)
  pluginStorage({ ...sibling, windowId: "desk:orphan" }, write)
  sweepDesktopStorage(owner.identity, new Set([sibling.windowId]))
  expect(
    pluginStorage({ ...sibling, windowId: "desk:orphan" }, read),
  ).toBeNull()
  expect(pluginStorage(sibling, read)).toBe(42)
  clearDesktopStorage(owner.identity)
  expect(pluginStorage(owner, read)).toBe(42)
  pluginStorage(owner, { ...read, type: "storage-remove" })
})

test("batch renewal coalesces, rejects stale completions and treats session loss as revocation", async () => {
  const unmountLeases = mountDesktopLeases()
  const original = globalThis.fetch
  const results: string[] = []
  const pending = Promise.withResolvers<Response>()
  let attempts = 0
  globalThis.fetch = (async (_url, opts) => {
    expect(JSON.parse(String(opts?.body)).handles).toEqual(["a", "b"])
    if (++attempts === 1) return pending.promise
    return new Response("{}", { status: 403 })
  }) as typeof fetch
  const remove = ["a", "b"].map((handle) =>
    watchLease(
      {
        handle,
        proof: "proof",
        version: 1,
        frameRevision: "rev",
        expiresAt: Date.now() + 120000,
      },
      (reason) => results.push(reason),
    ),
  )
  try {
    const first = revalidateDesktopLeases()
    expect(revalidateDesktopLeases()).toBe(first)
    expect(attempts).toBe(1)
    window.dispatchEvent(
      Object.assign(new Event("pagehide"), { persisted: true }),
    )
    pending.resolve(Response.json({ results: [] }))
    expect(await first).toBe(false)
    expect(desktopFramesFrozen()).toBe(true)
    expect(results).toEqual([])
    expect(await revalidateDesktopLeases()).toBe(true)
    expect(results).toEqual(["revoked", "revoked"])
    expect(desktopFramesFrozen()).toBe(false)
  } finally {
    globalThis.fetch = original
    for (const cleanup of remove) cleanup()
    unmountLeases()
  }
})

test("a pending first mint cannot attach after pagehide, and a new sign-in starts unfrozen", async () => {
  const originalFetch = globalThis.fetch
  let unmountLeases = mountDesktopLeases()
  const container = document.createElement("div")
  const root = createRoot(container)
  const pending = Promise.withResolvers<Response>()
  const requests: string[] = []
  globalThis.fetch = (async (url: string) => {
    requests.push(url)
    if (url === "/api/pages/frame") return pending.promise
    return Response.json({ ok: true })
  }) as unknown as typeof fetch
  const host: WindowHost = {
    windowId: "desk:pending",
    open: () => false,
    focus: () => {},
    publish: () => {},
    desktop: {
      revision: "rev",
      active: true,
      interactive: true,
      shown: true,
      placement: "free",
      minimized: false,
      dirty: false,
      snap: () => false,
      minimize: () => false,
      setDirty: () => {},
      setTitle: () => {},
      close: () => false,
      navigate: () => false,
    },
  }
  const hide = () =>
    window.dispatchEvent(
      Object.assign(new Event("pagehide"), { persisted: true }),
    )
  try {
    await act(async () => {
      root.render(
        <WindowContext.Provider value={host}>
          <AppTab identity="person" tab={tab} />
        </WindowContext.Provider>,
      )
    })
    expect(requests).toEqual(["/api/pages/frame"])
    hide()
    expect(desktopFramesFrozen()).toBe(true)
    expect(await revalidateDesktopLeases()).toBe(true)
    await act(async () => {
      pending.resolve(
        Response.json({
          frameUrl: "/api/pages/_frame/stale/",
          desktop: {
            version: 1,
            frameRevision: "rev",
            proof: "proof",
            handle: "stale",
            expiresAt: Date.now() + 120000,
          },
        }),
      )
    })
    expect(container.querySelector("iframe")).toBeNull()
    expect(requests).toEqual(["/api/pages/frame", "/api/desk-frames/retire"])
    // Failed reauthentication exits without calling revalidateDesktopLeases.
    hide()
    expect(desktopFramesFrozen()).toBe(true)
    unmountLeases()
    unmountLeases = mountDesktopLeases()
    expect(desktopFramesFrozen()).toBe(false)
  } finally {
    act(() => root.unmount())
    unmountLeases()
    globalThis.fetch = originalFetch
  }
})
