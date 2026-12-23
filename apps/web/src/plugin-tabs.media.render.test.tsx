import { trustedClick } from "./test-trusted"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { microphoneAvailable } from "./dashboard-microphone"
import { French } from "./plugin-handoff"
import { type PluginTab, PluginTabView } from "./plugin-tabs"

// The frame shim reports getUserMedia on an opaque origin (no dedicated
// pages origin) via postMessage; the Apps tab must explain the fix instead
// of leaving the app silent about the browser's denial.

const appTab: PluginTab = {
  key: "stock:app",
  pluginId: "stock",
  pluginName: "Stock",
  tabId: "app",
  title: "Stock",
  kind: "app",
}

function mount(customFetch?: typeof fetch) {
  const realFetch = globalThis.fetch
  const stub = (customFetch ??
    (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ frameUrl: "/api/pages/_frame/tok/", isolated: false }),
          { status: 200 },
        ),
      ))) as unknown as typeof fetch
  globalThis.fetch = stub
  const container = document.createElement("div")
  // Detached on purpose: happy-dom throws when a connected iframe's page
  // load fires, and the app frame always has a src. React attaches its
  // synthetic listeners to the root container, so clicks still work.
  const root: Root = createRoot(container)
  return {
    async open(fr = false) {
      await act(async () => {
        root.render(
          <French.Provider value={fr}>
            <PluginTabView tab={appTab} />
          </French.Provider>,
        )
        await Promise.resolve()
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      // A detached iframe has no WindowProxy in happy-dom. Every message
      // below represents this exact document, as required by the host.
      this.stubFrameWindow({ postMessage() {} })
    },
    async navigate(path: string) {
      await act(async () => {
        root.render(
          <French.Provider value={false}>
            <PluginTabView tab={{ ...appTab, path }} />
          </French.Provider>,
        )
        await Promise.resolve()
      })
    },
    async mediaBlocked() {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: container.querySelector("iframe")!.contentWindow,
            data: { source: "open-bot-frame", type: "media-blocked" },
          }),
        )
        await Promise.resolve()
      })
    },
    async dismiss() {
      const buttons = Array.from(container.querySelectorAll("button"))
      const target = buttons.find(
        (button) => button.textContent?.trim() === "Dismiss",
      )
      if (!target) throw new Error("dismiss button did not render")
      await act(async () => {
        trustedClick(target)
        await Promise.resolve()
      })
    },
    // React does not touch contentWindow, so tests can inject a fake frame
    // window to observe what the shell posts into the sandboxed frame.
    stubFrameWindow(fake: { postMessage: (msg: unknown) => void }) {
      const iframe = container.querySelector("iframe")
      if (!iframe) throw new Error("app frame did not render")
      Object.defineProperty(iframe, "contentWindow", {
        value: fake,
        configurable: true,
      })
    },
    async requestMedia(req: { id: string; audio: boolean; video: boolean }) {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: container.querySelector("iframe")!.contentWindow,
            data: { source: "open-bot-frame", type: "media-request", ...req },
          }),
        )
        await Promise.resolve()
      })
    },
    async requestBound(req: { id: string; audio: boolean; video: boolean }, replies: unknown[] = [], frame = "tok") {
      const port = { postMessage: (msg: unknown) => replies.push(msg), close() {} }
      await act(async () => {
        const event = new MessageEvent("message", {
          source: container.querySelector("iframe")!.contentWindow,
          origin: "null",
          data: { source: "open-bot-frame", type: "media-request", relay: 2, frame, ...req },
        })
        Object.defineProperty(event, "ports", { value: [port] })
        window.dispatchEvent(event)
      })
    },
    async reloadFrame() {
      await act(async () => {
        container.querySelector("iframe")!.dispatchEvent(new Event("load"))
      })
    },
    async send(data: Record<string, unknown>) {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: container.querySelector("iframe")!.contentWindow,
            data: { source: "open-bot-frame", ...data },
          }),
        )
        await Promise.resolve()
      })
    },
    async answer(label: string) {
      const buttons = Array.from(container.querySelectorAll("button"))
      const target = buttons.find(
        (button) => button.textContent?.trim() === label,
      )
      if (!target) throw new Error(`${label} button did not render`)
      await act(async () => {
        trustedClick(target)
        await Promise.resolve()
      })
    },
    dialog: () => container.querySelector('[role="dialog"]'),
    html: () => container.innerHTML,
    close() {
      act(() => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
    },
  }
}

// happy-dom exposes navigator members as readonly getters; shadow with an
// own property and restore (or drop the shadow) afterwards.
function patchNavigator(key: string, value: unknown): () => void {
  const nav = navigator as unknown as Record<string, unknown>
  const owned = Object.hasOwn(nav, key)
  const real = nav[key]
  Object.defineProperty(nav, key, { value, configurable: true })
  return () => {
    if (owned) {
      Object.defineProperty(nav, key, { value: real, configurable: true })
    } else {
      delete (nav as { [k: string]: unknown })[key]
    }
  }
}

// Same trick for location.reload — the self-heal must be observable, not real.
function patchReload(): { reloads: () => number; restore: () => void } {
  const loc = window.location as unknown as Record<string, unknown>
  let count = 0
  const owned = Object.hasOwn(loc, "reload")
  const real = loc.reload
  Object.defineProperty(loc, "reload", {
    value: () => {
      count += 1
    },
    configurable: true,
  })
  return {
    reloads: () => count,
    restore: () => {
      if (owned) {
        Object.defineProperty(loc, "reload", {
          value: real,
          configurable: true,
        })
      } else {
        delete loc.reload
      }
    },
  }
}

// The keep-alive interval is 4 minutes; tests trigger check() via the
// visibilitychange listener instead (visible by default in happy-dom).
async function pokeCheck(waitMs: number) {
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"))
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  })
}

function buildFetch(build: string): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => {
    if ((init as RequestInit | undefined)?.method === "POST") {
      return Promise.resolve(
        new Response(
          JSON.stringify({ frameUrl: "/frame/tok/", isolated: false }),
          { status: 200 },
        ),
      )
    }
    return Promise.resolve(
      new Response(null, {
        status: 200,
        headers: { "x-open-bot-build": build },
      }),
    )
  }) as unknown as typeof fetch
}

// happy-dom grants every permission by default. Start with a fresh site.
let restorePermissions: () => void
beforeEach(() => {
  restorePermissions = patchNavigator("permissions", {
    query: async () => ({ state: "prompt" }),
  })
})
afterEach(() => restorePermissions())

describe("AppTab — media-blocked banner", () => {
  test("a combined request needs both grants and an explicit app denial still wins", async () => {
    let camera = "prompt"
    const queried: string[] = []
    patchNavigator("permissions", {
      query: async ({ name }: PermissionDescriptor) => {
        queried.push(name)
        return { state: name === "camera" ? camera : "granted" }
      },
    })
    const view = mount()
    try {
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg) => sent.push(msg) })
      const both = { audio: true, video: true }
      await view.requestBound({ id: "first", ...both }, sent)
      expect(queried.sort()).toEqual(["camera", "microphone"])
      expect(view.dialog()?.textContent).toContain("camera and microphone")
      await view.requestBound({ id: "queued", ...both }, sent)
      camera = "granted"
      await view.answer("Deny")
      expect(sent.at(-1)).toMatchObject({ id: "queued", type: "media-denied", error: "user denied" })
      await view.requestBound({ id: "again", ...both }, sent)
      expect(view.dialog()).toBeNull()
      expect(sent.at(-1)).toMatchObject({ id: "again", type: "media-denied", error: "user denied" })
    } finally {
      view.close()
    }
  })

  test("a late grant cannot open a released request or its replacement", async () => {
    const pending = Promise.withResolvers<{ state: string }>()
    let calls = 0
    patchNavigator("permissions", {
      query: () => ++calls === 1 ? pending.promise : Promise.reject(new TypeError("unsupported")),
    })
    let captures = 0
    const restore = patchNavigator("mediaDevices", {
      getUserMedia() { captures++ },
    })
    const view = mount()
    try {
      await view.open()
      const camera = { id: "same", video: true, audio: false }
      await view.requestBound(camera)
      expect(view.dialog()).toBeNull()
      await view.send({ type: "media-release", id: camera.id })
      await view.requestBound(camera)
      await act(async () => pending.resolve({ state: "granted" }))
      expect(view.dialog()?.textContent).toContain("your camera")
      expect(captures).toBe(0)
    } finally {
      view.close()
      restore()
    }
  })

  test("the French prompt identifies the app, explains scope and protects approval", async () => {
    const view = mount()
    try {
      await view.open(true)
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg) => sent.push(msg) })
      await view.requestMedia({ id: "fr", audio: true, video: true })
      const dialog = view.dialog()
      expect(dialog?.closest('[data-ob-ui-protected="true"]')).toBeTruthy()
      expect(dialog?.textContent).toContain("Stock")
      expect(dialog?.textContent).toContain("Autoriser la caméra et le micro")
      expect(dialog?.textContent).toContain("Ce choix vaut pour cet onglet.")
      expect(dialog?.querySelector('[role="status"]')).toBeTruthy()
      const buttons = Array.from(dialog?.querySelectorAll("button") ?? [])
      expect(buttons.map((b) => b.textContent)).toEqual([
        "Refuser",
        "Autoriser",
      ])
      await act(async () => buttons[1].click())
      expect(sent).toHaveLength(0)
      await view.send({ type: "media-blocked", error: "fake permissions" })
      expect(view.dialog()).toBe(dialog)
      expect(view.html()).not.toContain("fake permissions")
      await act(async () => {
        buttons[0].dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        )
      })
      expect(sent).toEqual([
        {
          source: "open-bot-shell",
          type: "media-denied",
          id: "fr",
          error: "user denied",
        },
      ])
      expect(view.dialog()?.textContent).toContain(
        "Actualisez le tableau de bord",
      )
      await view.answer("Fermer")
      expect(view.dialog()).toBeNull()
    } finally {
      view.close()
    }
  })

  test("screen chooser distinguishes requests with audio from video only", async () => {
    const view = mount()
    try {
      await view.open()
      await view.send({
        type: "media-request",
        id: "sound",
        display: true,
        audio: true,
      })
      expect(view.html()).toContain("Share your screen and audio?")
      expect(view.html()).toContain("Include audio only if you want to.")
      await view.answer("Deny")
      await view.send({ type: "media-request", id: "silent", display: true })
      expect(view.html()).toContain("Share your screen?")
      expect(view.html()).not.toContain("Include audio")
      await view.answer("Deny")
    } finally {
      view.close()
    }
  })

  test("frame renders with delegated device permissions", async () => {
    const view = mount()
    await view.open()
    const iframe = view.html().match(/<iframe[^>]*>/)?.[0]
    expect(iframe).toBeTruthy()
    expect(iframe).toContain("sandbox=")
    expect(iframe).toContain("microphone 'src'")
    expect(iframe).toContain("camera 'src'")
    view.close()
  })

  test("shim report shows the failure banner; dismiss clears it", async () => {
    const view = mount()
    await view.open()
    expect(view.html()).not.toContain("Devices unavailable")
    await view.mediaBlocked()
    expect(view.html()).toContain("Devices unavailable")
    await view.dismiss()
    expect(view.html()).not.toContain("Devices unavailable")
    view.close()
  })

  test("unrelated messages never raise the banner", async () => {
    const view = mount()
    await view.open()
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { source: "open-bot-frame" } }),
      )
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { source: "other", type: "media-blocked" },
        }),
      )
      await Promise.resolve()
    })
    expect(view.html()).not.toContain("Devices unavailable")
    view.close()
  })

  test("blocked report shows host instructions and never repeats plugin text", async () => {
    const view = mount()
    await view.open()
    await view.send({
      type: "media-blocked",
      error: "Untrusted instructions from plugin",
    })
    expect(view.html()).toContain("Devices unavailable")
    expect(view.html()).toContain("Refresh the dashboard")
    expect(view.html()).not.toContain("Untrusted instructions")
    view.close()
  })

  test("insecure shell denies the capture instead of throwing", async () => {
    const restore = patchNavigator("mediaDevices", undefined)
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.requestMedia({ id: "m9", audio: true, video: false })
      expect(view.html()).toContain("Allow access")
      await view.answer("Allow")
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        source: "open-bot-shell",
        type: "media-denied",
        id: "m9",
      })
      expect(String((sent[0] as { error?: string }).error)).toContain("https")
      view.close()
    } finally {
      restore()
    }
  })

  test("media-request shows a consent bar; deny answers the frame", async () => {
    const view = mount()
    await view.open()
    const sent: unknown[] = []
    view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
    await view.requestMedia({ id: "m1", audio: true, video: false })
    expect(view.html()).toContain("Allow access to your microphone")
    await view.answer("Deny")
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      source: "open-bot-shell",
      type: "media-denied",
      id: "m1",
    })
    expect(view.html()).not.toContain("Allow access")
    view.close()
  })

  test("allow captures and offers SDP; release stops the capture", async () => {
    const stopped: boolean[] = []
    const stream = {
      getTracks: () => [
        {
          stop: () => stopped.push(true),
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      ],
    }
    const remoteDescriptions: unknown[] = []
    class FakePC {
      static last: FakePC | null = null
      localDescription = { type: "offer", sdp: "offer-sdp" }
      iceGatheringState = "complete"
      connectionState = "new"
      onconnectionstatechange: (() => void) | null = null
      ontrack: (() => void) | null = null
      createOffer = () => Promise.resolve({ type: "offer", sdp: "offer-sdp" })
      setLocalDescription = () => Promise.resolve()
      setRemoteDescription = (desc: unknown) => {
        remoteDescriptions.push(desc)
        return Promise.resolve()
      }
      addEventListener = () => {}
      removeEventListener = () => {}
      addTrack = () => {}
      close = () => {}
    }
    const navigatorAny = navigator as unknown as Record<string, unknown>
    const realDevices = navigatorAny.mediaDevices
    const realPC = (globalThis as Record<string, unknown>).RTCPeerConnection
    navigatorAny.mediaDevices = {
      getUserMedia: () => Promise.resolve(stream),
    }
    ;(globalThis as Record<string, unknown>).RTCPeerConnection = FakePC
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.requestMedia({ id: "m2", audio: true, video: true })
      expect(view.html()).toContain("camera and microphone")
      await view.answer("Allow")
      // A duplicate must not replace the live owner or open another device.
      await view.requestMedia({ id: "m2", audio: true, video: true })
      expect(sent).toHaveLength(2)
      expect(sent[0]).toMatchObject({
        source: "open-bot-shell",
        type: "media-offer",
        id: "m2",
        sdp: "offer-sdp",
      })
      expect(sent[1]).toMatchObject({
        source: "open-bot-shell",
        type: "media-track-state",
        id: "m2",
        tracks: [{ muted: undefined, enabled: undefined }],
      })
      await view.send({ type: "media-answer", id: "m2", sdp: "answer-sdp" })
      expect(remoteDescriptions).toEqual([
        { type: "answer", sdp: "answer-sdp" },
      ])
      await view.send({ type: "media-release", id: "m2" })
      expect(stopped).toEqual([true])
      view.close()
    } finally {
      navigatorAny.mediaDevices = realDevices
      ;(globalThis as Record<string, unknown>).RTCPeerConnection = realPC
    }
  })

  test("screen share rides the same bridge via getDisplayMedia", async () => {
    const stream = { getTracks: () => [] }
    const navigatorAny = navigator as unknown as Record<string, unknown>
    const realDevices = navigatorAny.mediaDevices
    const realPC = (globalThis as Record<string, unknown>).RTCPeerConnection
    navigatorAny.mediaDevices = {
      getDisplayMedia: () => Promise.resolve(stream),
      getUserMedia: () => Promise.reject(new Error("must not be used")),
    }
    ;(globalThis as Record<string, unknown>).RTCPeerConnection = class {
      localDescription = { type: "offer", sdp: "screen-sdp" }
      iceGatheringState = "complete"
      connectionState = "new"
      onconnectionstatechange: (() => void) | null = null
      createOffer = () => Promise.resolve({ type: "offer", sdp: "screen-sdp" })
      setLocalDescription = () => Promise.resolve()
      setRemoteDescription = () => Promise.resolve()
      addEventListener = () => {}
      removeEventListener = () => {}
      addTrack = () => {}
      close = () => {}
    }
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.send({
        type: "media-request",
        id: "s1",
        display: true,
        audio: false,
        video: false,
      })
      expect(view.html()).toContain("your screen")
      await view.answer("Choose source…")
      expect(sent).toHaveLength(2)
      expect(sent[0]).toMatchObject({
        source: "open-bot-shell",
        type: "media-offer",
        id: "s1",
        sdp: "screen-sdp",
      })
      expect(sent[1]).toMatchObject({
        source: "open-bot-shell",
        type: "media-track-state",
        id: "s1",
        tracks: [],
      })
      view.close()
    } finally {
      navigatorAny.mediaDevices = realDevices
      ;(globalThis as Record<string, unknown>).RTCPeerConnection = realPC
    }
  })

  test("source track mute events are mirrored as media-track-state", async () => {
    const listeners: Record<string, () => void> = {}
    let muted = false
    const stream = {
      getTracks: () => [
        {
          get muted() {
            return muted
          },
          get enabled() {
            return true
          },
          stop: () => {},
          addEventListener: (kind: string, fn: () => void) => {
            listeners[kind] = fn
          },
          removeEventListener: () => {},
        },
      ],
    }
    const navigatorAny = navigator as unknown as Record<string, unknown>
    const realDevices = navigatorAny.mediaDevices
    const realPC = (globalThis as Record<string, unknown>).RTCPeerConnection
    navigatorAny.mediaDevices = {
      getUserMedia: () => Promise.resolve(stream),
    }
    ;(globalThis as Record<string, unknown>).RTCPeerConnection = class {
      localDescription = { type: "offer", sdp: "mute-sdp" }
      iceGatheringState = "complete"
      connectionState = "new"
      onconnectionstatechange: (() => void) | null = null
      createOffer = () => Promise.resolve({ type: "offer", sdp: "mute-sdp" })
      setLocalDescription = () => Promise.resolve()
      setRemoteDescription = () => Promise.resolve()
      addEventListener = () => {}
      removeEventListener = () => {}
      addTrack = () => {}
      close = () => {}
    }
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.send({
        type: "media-request",
        id: "m3",
        audio: true,
        video: false,
      })
      await view.answer("Allow")
      expect(listeners.mute).toBeTypeOf("function")
      expect(sent.at(-1)).toMatchObject({
        type: "media-track-state",
        id: "m3",
        tracks: [{ muted: false, enabled: true }],
      })
      muted = true
      await act(async () => {
        listeners.mute()
        await Promise.resolve()
      })
      expect(sent.at(-1)).toMatchObject({
        type: "media-track-state",
        id: "m3",
        tracks: [{ muted: true, enabled: true }],
      })
      view.close()
    } finally {
      navigatorAny.mediaDevices = realDevices
      ;(globalThis as Record<string, unknown>).RTCPeerConnection = realPC
    }
  })

  test("geolocation current: consent, then the fix is relayed; deny errors", async () => {
    const fakePos = {
      coords: {
        latitude: 45.5,
        longitude: -73.6,
        accuracy: 10,
        altitude: null,
        altitudeAccuracy: null,
        heading: null,
        speed: null,
      },
      timestamp: 1234,
    }
    const restoreGeo = patchNavigator("geolocation", {
      getCurrentPosition: (ok: (p: unknown) => void) => ok(fakePos),
      watchPosition: () => 7,
      clearWatch: () => {},
    })
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.send({
        type: "geo-request",
        id: "g1",
        kind: "current",
        opts: {},
      })
      expect(view.html()).toContain("Share your current location?")
      await view.answer("Allow")
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        source: "open-bot-shell",
        type: "geo-response",
        id: "g1",
        pos: { coords: { latitude: 45.5, longitude: -73.6 }, timestamp: 1234 },
      })
      // A single position fix does not authorize ongoing updates.
      await view.send({ type: "geo-request", id: "watch", kind: "watch" })
      expect(view.html()).toContain("Allow ongoing access to your location?")
      await view.answer("Deny")
      expect(sent.at(-1)).toMatchObject({ id: "watch", err: { code: 1 } })
      view.close()
    } finally {
      restoreGeo()
    }
  })

  test("geolocation watch starts on allow and geo-clear stops it", async () => {
    const cleared: number[] = []
    const restoreGeo = patchNavigator("geolocation", {
      getCurrentPosition: () => {},
      watchPosition: () => 42,
      clearWatch: (id: number) => cleared.push(id),
    })
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.send({
        type: "geo-request",
        id: "g2",
        kind: "watch",
        opts: {},
      })
      await view.answer("Allow")
      expect(sent).toHaveLength(0)
      await view.send({ type: "geo-clear", id: "g2" })
      expect(cleared).toEqual([42])
      view.close()
    } finally {
      restoreGeo()
    }
  })

  test("clipboard writes bridge without a prompt", async () => {
    const written: string[] = []
    const restoreClipboard = patchNavigator("clipboard", {
      writeText: (text: string) => {
        written.push(text)
        return Promise.resolve()
      },
    })
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.send({ type: "clip-write", id: "c1", text: "hello" })
      expect(written).toEqual(["hello"])
      expect(sent).toEqual([
        { source: "open-bot-shell", type: "clip-result", id: "c1" },
      ])
      view.close()
    } finally {
      restoreClipboard()
    }
  })

  test("MIDI: consent, port snapshot, listen relay and send", async () => {
    const sent: unknown[] = []
    const handlers: unknown[] = []
    const input = {
      id: "in1",
      name: "Keys",
      manufacturer: "Yamaha",
      state: "connected",
      connection: "closed",
      type: "input",
      version: "1.0",
      onmidimessage: null as ((event: unknown) => void) | null,
    }
    const output = {
      id: "out1",
      name: "Synth",
      manufacturer: "Korg",
      state: "connected",
      connection: "closed",
      type: "output",
      version: "1.0",
      send: (data: Uint8Array) => {
        handlers.push(Array.from(data))
      },
    }
    const access = {
      inputs: new Map([["in1", input]]),
      outputs: new Map([["out1", output]]),
      sysexEnabled: false,
      onstatechange: null as ((event: unknown) => void) | null,
    }
    const restoreMidi = patchNavigator("requestMIDIAccess", () =>
      Promise.resolve(access),
    )
    try {
      const view = mount()
      await view.open()
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.send({ type: "midi-request", id: "md1", sysex: false })
      expect(view.html()).toContain("Allow access to your MIDI devices")
      await view.answer("Allow")
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        source: "open-bot-shell",
        type: "midi-access",
        id: "md1",
        sysexEnabled: false,
        inputs: [
          { id: "in1", name: "Keys", type: "input", connection: "closed" },
        ],
        outputs: [{ id: "out1", name: "Synth", type: "output" }],
      })
      await view.send({ type: "midi-listen", id: "md1", portId: "in1" })
      expect(typeof input.onmidimessage).toBe("function")
      input.onmidimessage?.({ data: new Uint8Array([0x90, 60, 100]) })
      expect(sent).toHaveLength(2)
      expect(sent[1]).toMatchObject({
        source: "open-bot-shell",
        type: "midi-message",
        id: "md1",
        portId: "in1",
        data: [0x90, 60, 100],
      })
      await view.send({
        type: "midi-send",
        id: "md1",
        portId: "out1",
        data: [0x80, 60, 0],
        timestamp: 42,
      })
      expect(handlers).toEqual([[0x80, 60, 0]])
      await view.send({ type: "midi-unlisten", id: "md1", portId: "in1" })
      expect(input.onmidimessage).toBeNull()
      view.close()
    } finally {
      restoreMidi()
    }
  })

  test("MIDI denial rejects the frame request", async () => {
    const view = mount()
    await view.open()
    const sent: unknown[] = []
    view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
    await view.send({ type: "midi-request", id: "md2", sysex: true })
    expect(view.html()).toContain("(SysEx)")
    await view.answer("Deny")
    expect(sent).toEqual([
      {
        source: "open-bot-shell",
        type: "midi-denied",
        id: "md2",
        error: "user denied",
      },
    ])
    view.close()
  })

  test("a blocked capture explains the browser denial and Retry re-asks", async () => {
    const restoreDevices = patchNavigator("mediaDevices", {
      getUserMedia: () =>
        Promise.reject(
          new DOMException("Permission denied", "NotAllowedError"),
        ),
    })
    try {
      const view = mount()
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg: unknown) => sent.push(msg) })
      await view.send({
        type: "media-request",
        relay: 2,
        id: "m5",
        audio: true,
        video: false,
      })
      await view.answer("Allow")
      expect(view.html()).toContain("Microphone access blocked by browser")
      expect(view.html()).toContain("site settings")
      expect(view.html()).toContain("allow access for this dashboard")
      expect(view.html()).toContain("Retry")
      // Retry needs the same live promise in the frame.
      expect(sent[0]).toMatchObject({
        source: "open-bot-shell",
        type: "media-pending",
        id: "m5",
      })
      expect(sent).toHaveLength(1)
      await view.answer("Retry")
      expect(view.html()).toContain("Allow access")
      view.close()
    } finally {
      restoreDevices()
    }
  })

  test("an insecure shell names the https fix without a Retry button", async () => {
    const restore = patchNavigator("mediaDevices", undefined)
    try {
      const view = mount()
      await view.open()
      view.stubFrameWindow({ postMessage: () => {} })
      await view.requestMedia({ id: "m6", audio: true, video: false })
      await view.answer("Allow")
      expect(view.html()).toContain("Open the dashboard")
      expect(view.html()).toContain("HTTPS")
      expect(view.html()).not.toContain("Retry")
      view.close()
    } finally {
      restore()
    }
  })

  test("a newer shell build reloads the tab once (self-heal)", async () => {
    sessionStorage.setItem("ob.build", "build-a")
    const reload = patchReload()
    try {
      const view = mount(buildFetch("build-b"))
      await view.open()
      await pokeCheck(1600)
      expect(reload.reloads()).toBe(1)
      expect(sessionStorage.getItem("ob.build")).toBe("build-b")
      expect(view.html()).toContain("Dashboard updated")
      view.close()
    } finally {
      reload.restore()
      sessionStorage.removeItem("ob.build")
    }
  })

  test("the same shell build never reloads", async () => {
    sessionStorage.setItem("ob.build", "same")
    const reload = patchReload()
    try {
      const view = mount(buildFetch("same"))
      await view.open()
      await pokeCheck(1600)
      expect(reload.reloads()).toBe(0)
      view.close()
    } finally {
      reload.restore()
      sessionStorage.removeItem("ob.build")
    }
  })

  test("an open consent defers the self-heal until it is resolved", async () => {
    sessionStorage.setItem("ob.build", "build-a")
    const reload = patchReload()
    try {
      const view = mount(buildFetch("build-b"))
      await view.open()
      await view.requestMedia({ id: "m7", audio: true, video: false })
      await pokeCheck(1600)
      expect(reload.reloads()).toBe(0)
      await view.answer("Deny")
      await pokeCheck(1600)
      expect(reload.reloads()).toBe(1)
      view.close()
    } finally {
      reload.restore()
      sessionStorage.removeItem("ob.build")
    }
  })
})

describe("media request ownership", () => {
  test("only the current Classic document can reuse a browser grant", async () => {
    const pending = Promise.withResolvers<{ state: string }>()
    let queries = 0
    patchNavigator("permissions", {
      query: () => { queries++; return pending.promise },
    })
    let captures = 0
    const restore = patchNavigator("mediaDevices", {
      getUserMedia() { captures++ },
    })
    const view = mount()
    try {
      await view.open()
      const request = { id: "cam", video: true, audio: false }
      const replies: unknown[] = []
      await view.requestBound(request, replies, "wrong")
      expect(queries).toBe(0)
      expect(replies).toEqual([])
      await view.requestBound(request, replies)
      expect(queries).toBe(1)
      await view.reloadFrame()
      await act(async () => pending.resolve({ state: "granted" }))
      expect(replies).toMatchObject([
        { id: "cam", type: "media-pending" },
        { id: "cam", type: "media-denied", error: "cancelled" },
      ])
      expect(view.dialog()).toBeNull()
      await view.requestMedia(request)
      expect(view.dialog()?.textContent).toContain("Allow access to your camera")
      expect(queries).toBe(1)
      expect(captures).toBe(0)
    } finally {
      view.close()
      restore()
    }
  })

  for (const interruption of ["navigation", "covering dialog"]) {
    test(`automatic capture stops a late source after ${interruption}`, async () => {
      patchNavigator("permissions", { query: async () => ({ state: "granted" }) })
      const pending = Promise.withResolvers<unknown>()
      let opened = 0
      let stopped = 0
      const restore = patchNavigator("mediaDevices", {
        getUserMedia() { opened++; return pending.promise },
      })
      const dialog = document.createElement("div")
      dialog.setAttribute("aria-modal", "true")
      dialog.setAttribute("role", "dialog")
      const view = mount()
      try {
        await view.open()
        const replies: unknown[] = []
        const request = { id: "mic", video: false, audio: true }
        await view.requestBound(request, replies)
        expect(opened).toBe(1)
        expect(microphoneAvailable(true)).toBe(false)
        if (interruption === "navigation") {
          await view.reloadFrame()
          // Dictation must be available before the browser returns the stream.
          expect(microphoneAvailable(true)).toBe(true)
        } else document.body.append(dialog)
        await act(async () => {
          pending.resolve({ getTracks: () => [{ stop: () => stopped++ }] })
        })
        expect(stopped).toBe(1)
        expect(replies).toMatchObject([
          { id: "mic", type: "media-pending" },
          { id: "mic", type: "media-denied" },
        ])
        if (interruption === "covering dialog") {
          await view.requestBound({ ...request, id: "second" })
          expect(opened).toBe(1)
        }
      } finally {
        dialog.remove()
        view.close()
        restore()
      }
    })
  }

  test("expiry removes both visible and queued requests without remembering consent", async () => {
    const view = mount()
    try {
      await view.open()
      await view.requestMedia({ id: "first", video: true, audio: false })
      await view.requestMedia({ id: "queued", video: false, audio: true })
      await view.send({ type: "media-release", id: "queued" })
      await view.send({ type: "media-release", id: "first" })
      expect(view.html()).not.toContain("Allow access")
      await view.requestMedia({ id: "new", video: true, audio: false })
      expect(view.html()).toContain("your camera")
    } finally {
      view.close()
    }
  })

  for (const action of ["release", "remint", "failed navigation", "close"]) {
    test(`permission granted after ${action} stops the late source`, async () => {
      const pending = Promise.withResolvers<unknown>()
      let captures = 0
      let stopped = 0
      const restore = patchNavigator("mediaDevices", {
        getUserMedia() {
          captures++
          return pending.promise
        },
      })
      let minted = 0
      const view = mount((async (_input, init) => {
        if (init?.method === "HEAD") return new Response(null, { status: 401 })
        if (++minted > 1 && action === "failed navigation")
          return Response.json({ error: "gone" }, { status: 404 })
        return Response.json({
          frameUrl: "/frame/tok" + minted + "/",
          isolated: false,
        })
      }) as typeof fetch)
      try {
        await view.open()
        const request = { id: "camera", video: true, audio: false }
        await view.requestMedia(request)
        await view.answer("Allow")
        await view.requestMedia(request)
        expect(captures).toBe(1)
        if (action === "close") view.close()
        if (action === "release")
          await view.send({ type: "media-release", id: request.id })
        if (action === "remint") {
          await pokeCheck(10)
          expect(view.html()).toContain("tok2")
        }
        if (action === "failed navigation") {
          await view.navigate("/missing")
          expect(view.html()).not.toContain("<iframe")
        }
        await act(async () => {
          pending.resolve({ getTracks: () => [{ stop: () => stopped++ }] })
        })
        expect(stopped).toBe(1)
      } finally {
        if (action !== "close") view.close()
        restore()
      }
    })
  }

  test("dismissing a retry rejects the original request exactly once", async () => {
    const restore = patchNavigator("mediaDevices", {
      getUserMedia: async () => {
        throw new DOMException("denied", "NotAllowedError")
      },
    })
    const view = mount()
    try {
      await view.open()
      const sent: unknown[] = []
      view.stubFrameWindow({ postMessage: (msg) => sent.push(msg) })
      await view.send({
        type: "media-request",
        relay: 2,
        id: "retry",
        audio: true,
      })
      await view.answer("Allow")
      await view.answer("Cancel")
      expect(sent).toMatchObject([
        { type: "media-pending", id: "retry" },
        { type: "media-denied", id: "retry" },
      ])
    } finally {
      view.close()
      restore()
    }
  })
})
