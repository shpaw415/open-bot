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

function mount() {
  const realFetch = globalThis.fetch
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(
        JSON.stringify({ frameUrl: "/frame/tok/", isolated: false }),
        { status: 200 },
      ),
    )) as unknown as typeof fetch
  const container = document.createElement("div")
  // Detached on purpose (see plugin-tabs.media.render.test.tsx): happy-dom
  // throws when a connected iframe's page load fires.
  const root: Root = createRoot(container)
  return {
    async open() {
      await act(async () => {
        root.render(<PluginTabView tab={appTab} />)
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
