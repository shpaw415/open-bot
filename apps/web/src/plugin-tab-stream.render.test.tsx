import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"
import { mountDesktopLeases } from "./desktop/frame-lease"
import { summarizeCapabilities } from "./plugin-catalog"
import { AppTab, type PluginTab } from "./plugin-tabs"
import { WindowContext, type WindowHost } from "./plugin-window"
import { trustedClick } from "./test-trusted"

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
  desktopShare: true,
}

test("catalog names the agent-owned source in both languages", () => {
  for (const fr of [true, false])
    expect(
      summarizeCapabilities({ permissions: { desktopShare: true } }, fr).join(
        " ",
      ),
    ).toContain("Chrome")
})

for (const desktop of [false, true])
  test(`private plugin viewer in ${desktop ? "Desktop" : "Classic"}`, async () => {
    const unmount = mountDesktopLeases()
    const original = globalThis.fetch
    const calls: Record<string, unknown>[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url === "/api/pages/frame")
        return Response.json({
          frameUrl: "/api/pages/_frame/tok/",
          isolated: false,
          ...(desktop && {
            desktop: {
              version: 1,
              frameRevision: "rev",
              proof: "proof",
              handle: "handle",
              expiresAt: Date.now() + 120000,
            },
          }),
        })
      if (url === "/api/tab-stream/view") {
        const data = JSON.parse(String(init.body))
        calls.push(data)
        return data.op === "pull"
          ? new Response("webm", {
              headers: { "content-type": "application/octet-stream" },
            })
          : Response.json({ key: "secret" })
      }
      return Response.json({})
    }) as unknown as typeof fetch
    const messages: Record<string, unknown>[] = []
    const target = {
      postMessage: (m: Record<string, unknown>) => messages.push(m),
    } as unknown as Window
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLIFrameElement.prototype,
      "contentWindow",
    )
    Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
      configurable: true,
      get: () => target,
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    const host = {
      windowId: "desk:w",
      open: () => true,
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
        onReady: () => {},
      },
    } as unknown as WindowHost
    const render = async (threadId: string) => {
      await act(async () => {
        const app = (
          <AppTab
            identity="owner"
            tab={tab}
            launch={{ actionId: "watch", threadId, path: null }}
          />
        )
        root.render(
          desktop ? (
            <WindowContext.Provider value={host}>{app}</WindowContext.Provider>
          ) : (
            app
          ),
        )
        await Bun.sleep(10)
      })
    }
    const endpoint = {
      onmessage: null,
      close() {},
      postMessage: target.postMessage,
    } as unknown as MessagePort
    const received: unknown[] = []
    const port = {
      onmessage: null,
      close() {},
      postMessage: (value: unknown) => received.push(value),
    } as unknown as MessagePort
    const send = (
      data: object,
      ports: MessagePort[] = [],
      bootstrap = false,
    ) => {
      const ev = new MessageEvent("message", {
        source: target,
        origin: "null",
        data: { source: "open-bot-frame", ...data },
      })
      Object.defineProperty(ev, "ports", { value: ports })
      if (desktop && !bootstrap) endpoint.onmessage?.(ev)
      else window.dispatchEvent(ev)
    }
    try {
      await render("ses_1")
      const iframe = container.querySelector("iframe")
      if (!iframe) throw Error("Expected a viewer frame")
      Object.defineProperty(iframe, "checkVisibility", { value: () => true })
      if (desktop)
        send({ type: "ob-desk-connect", proof: "proof" }, [endpoint], true)
      await act(async () => {
        send({ type: "ob-ready" })
      })
      expect(
        messages.find((m) => m.type === "ob-capabilities")?.capabilities,
      ).toContain("desktop.share")
      const request = {
        type: "desktop-share",
        frame: "tok",
        opts: { source: "tab", audio: true, autoReconnect: true },
      }
      await act(async () => {
        send({ ...request, frame: "other" }, [port])
        send({ ...request, opts: { ...request.opts, source: "screen" } }, [
          port,
        ])
        send(request)
      })
      expect(calls.length).toBe(0)
      received.length = 0
      await act(async () => {
        send(request, [port])
        await Bun.sleep(15)
      })
      expect(calls[0]).toMatchObject({
        op: "join",
        frame: "tok",
        plugin: "stock",
        revision: "rev",
        install: "install",
        thread: "ses_1",
        audio: true,
      })
      expect(received.length).toBe(1)
      expect(new TextDecoder().decode(received[0] as ArrayBuffer)).toBe("webm")
      expect(JSON.stringify([received, messages])).not.toContain("secret")
      if (desktop) {
        for (let i = 0; i < 280; i++) send({ type: "unknown" })
        const stop = Array.from(container.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === "Stop",
        )
        if (!stop) throw Error("Expected a Stop control")
        expect(stop.closest('[data-ob-ui-protected="true"]')).toBeTruthy()
        await act(async () => {
          trustedClick(stop)
        })
      } else await render("ses_2")
      expect(calls.at(-1)).toMatchObject({
        op: "stop",
        thread: "ses_1",
        key: "secret",
      })
      expect(received.at(-1)).toBe("unavailable")
    } finally {
      act(() => root.unmount())
      unmount()
      globalThis.fetch = original
      if (descriptor)
        Object.defineProperty(
          HTMLIFrameElement.prototype,
          "contentWindow",
          descriptor,
        )
      else Reflect.deleteProperty(HTMLIFrameElement.prototype, "contentWindow")
    }
  })
