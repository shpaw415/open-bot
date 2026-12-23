import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

import { describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { type PluginTab, PluginTabView } from "./plugin-tabs"

// A cold start holds the app frame's navigation for seconds before the
// control plane answers. Until the frame's document arrives the shell shows
// its opening skeleton over the blank frame; `load` ends the cover.

const appTab: PluginTab = {
  key: "stock:app",
  pluginId: "stock",
  pluginName: "Stock",
  tabId: "app",
  title: "Stock",
  kind: "app",
}

function mount(
  tab = appTab,
  reply: Record<string, unknown> = { frameUrl: "/frame/tok/", isolated: false },
) {
  const requests: RequestInit[] = []
  let pending: Promise<Response> | undefined
  const realFetch = globalThis.fetch
  globalThis.fetch = ((_url: unknown, init: RequestInit) => {
    requests.push(init)
    return pending ?? Promise.resolve(Response.json(reply))
  }) as unknown as typeof fetch
  const container = document.createElement("div")
  // Detached on purpose (see plugin-tabs.media.render.test.tsx): happy-dom
  // throws when a connected iframe's page load fires.
  const root: Root = createRoot(container)
  return {
    requests,
    deferNextFrame() {
      const next = Promise.withResolvers<Response>()
      pending = next.promise
      return async (frameUrl: string) => {
        await act(async () => {
          next.resolve(Response.json({ ...reply, frameUrl }))
          await next.promise
        })
      }
    },
    frame: () => container.querySelector("iframe"),
    async open(current = tab) {
      await act(async () => {
        root.render(<PluginTabView tab={current} />)
        await Promise.resolve()
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    },
    async frameLoads() {
      const iframe = container.querySelector("iframe")
      if (!iframe) throw new Error("app frame did not render")
      await act(async () => {
        iframe.dispatchEvent(new Event("load"))
        await Promise.resolve()
      })
    },
    cover: () => container.querySelectorAll('[aria-busy="true"]').length,
    close() {
      act(() => root.unmount())
      container.remove()
      globalThis.fetch = realFetch
    },
  }
}

describe("AppTab — the frame is covered until its document arrives", () => {
  test("the opening skeleton covers the blank frame and leaves on load", async () => {
    const view = mount()
    try {
      await view.open()
      // The frame address is minted (the frame exists) but nothing has
      // arrived in it yet: the skeleton is up, not an error.
      expect(view.cover()).toBe(1)
      await view.frameLoads()
      expect(view.cover()).toBe(0)
    } finally {
      view.close()
    }
  })

  test("the cover never outlives a document that never finishes loading", async () => {
    const view = mount()
    try {
      await view.open()
      expect(view.cover()).toBe(1)
      // A streaming document fires no load: past the cap the app shows.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 8_400))
      })
      expect(view.cover()).toBe(0)
    } finally {
      view.close()
    }
  }, 20_000)
})

describe("Classic static plugin frames", () => {
  const tab = { ...appTab, installId: "install", frameRevision: "f".repeat(32) }
  const frameUrl = `/api/pages/_frame/${"t".repeat(43)}/`
  const reply = { frameUrl, isolated: false, passive: false, staticFrame: 1 }

  test("the sandbox persists across loads without bridge context or device access", async () => {
    const view = mount(tab, reply)
    try {
      await view.open()
      const body = JSON.parse(String(view.requests[0].body))
      expect(body.staticFrame).toEqual({
        version: 1,
        installId: tab.installId,
        frameRevision: tab.frameRevision,
        tabId: tab.tabId,
      })
      await view.frameLoads()
      await view.frameLoads()
      const iframe = view.frame()
      expect(iframe?.getAttribute("src")).toBe(frameUrl)
      expect(iframe?.getAttribute("sandbox")).toBe("")
      expect(iframe?.getAttribute("allow")).toContain("camera 'none'")
      expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer")
      expect(iframe?.hasAttribute("data-tour-frame")).toBe(false)
      // A revision remount requests a fresh grant. The old document must
      // disappear even if the next grant has not arrived yet.
      const deliver = view.deferNextFrame()
      const revision = "a".repeat(32)
      await view.open({ ...tab, frameRevision: revision })
      expect(view.frame()).toBeNull()
      expect(
        JSON.parse(String(view.requests[1].body)).staticFrame.frameRevision,
      ).toBe(revision)
      const nextUrl = `/api/pages/_frame/${"n".repeat(43)}/`
      await deliver(nextUrl)
      expect(view.frame()).not.toBe(iframe)
      expect(view.frame()?.getAttribute("src")).toBe(nextUrl)
      expect(view.frame()?.getAttribute("sandbox")).toBe("")
    } finally {
      view.close()
    }
  })

  test("rejects an unnegotiated static response and external frame URLs", async () => {
    {
      const view = mount(appTab, reply)
      try {
        await view.open()
        expect(view.frame()).toBeNull()
      } finally {
        view.close()
      }
    }
    const remote = mount(tab, { ...reply, frameUrl: "https://other.invalid/" })
    try {
      await remote.open()
      expect(remote.frame()).toBeNull()
    } finally {
      remote.close()
    }
  })
})
