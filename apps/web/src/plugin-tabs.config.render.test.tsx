import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

import { afterAll, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { PluginAppsView, type PluginTab } from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"

afterAll(async () => {
  if (registeredHere) await GlobalRegistrator.unregister()
})

const tab: PluginTab = {
  key: "stock:summary",
  pluginId: "stock",
  pluginName: "Stock",
  tabId: "summary",
  title: "Summary",
  kind: "page",
}

const plugin: InstalledPluginInfo = {
  id: "inst-stock",
  pluginId: "stock",
  version: "1.0.0",
  name: "Stock",
  description: "Inventory",
  author: "open-bot",
  repo: "shpaw415/stock",
  enabled: true,
  permissions: [],
  settings: { currency: "CAD" },
  manifest: {
    configs: [{ key: "currency", label: "Currency", def: "USD" }],
  },
  readme: null,
  createdAt: 0,
  updatedAt: 0,
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    const key = Object.keys(input).find((k) => k.startsWith("__reactProps$"))
    if (!key) throw new Error("Missing input props")
    input.value = value
    Reflect.get(input, key).onChange({ currentTarget: input, target: input })
  })
}

describe("PluginAppsView — open plugin config modal from app header", () => {
  test("clicking the header config button opens the modal and saves settings", async () => {
    const realFetch = globalThis.fetch
    const calls: { method: string; path: string; body: unknown }[] = []
    let refreshed = 0
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost")
      calls.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      return Response.json({ ok: true })
    }) as typeof fetch

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root: Root = createRoot(host)
    const status = {
      status: "ready" as const,
      error: "",
      refreshing: false,
      refresh: async () => {
        refreshed++
      },
    }

    try {
      await act(async () => {
        root.render(
          <PluginAppsView
            tabs={[tab]}
            plugins={[plugin]}
            status={status}
            selectedKey="stock:summary"
            onOpen={() => {}}
            onClose={() => {}}
            onAddPlugin={() => {}}
            onManagePlugins={() => {}}
          />,
        )
      })
      await flush()

      const configButton = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Configurer « Stock »"]',
      )
      expect(configButton).not.toBeNull()
      expect(document.body.textContent).not.toContain("Stock settings")

      await act(async () => {
        configButton?.click()
      })
      await flush()

      expect(document.body.textContent).toContain("Stock settings")
      const input = document.body.querySelector<HTMLInputElement>("input")
      expect(input?.value).toBe("CAD")
      if (!input) throw new Error("Missing setting input")

      await type(input, "EUR")
      await flush()

      const saveButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.trim() === "Save")
      expect(saveButton).toBeDefined()
      expect(saveButton?.disabled).toBe(false)

      await act(async () => {
        saveButton?.click()
      })
      await flush()

      expect(calls).toEqual([
        {
          method: "PUT",
          path: "/api/plugins/installed/stock/settings",
          body: { settings: { currency: "EUR" } },
        },
      ])
      expect(refreshed).toBe(1)
      expect(document.body.textContent).not.toContain("Stock settings")
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
      globalThis.fetch = realFetch
    }
  })

  test("leaving the app closes an open config modal and does not reopen it on return", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      Response.json({ items: [] })) as unknown as typeof fetch
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root: Root = createRoot(host)
    const status = {
      status: "ready" as const,
      error: "",
      refreshing: false,
      refresh: async () => {},
    }

    const renderKey = async (selectedKey: string) => {
      await act(async () => {
        root.render(
          <PluginAppsView
            tabs={[tab]}
            plugins={[plugin]}
            status={status}
            selectedKey={selectedKey}
            onOpen={() => {}}
            onClose={() => {}}
            onAddPlugin={() => {}}
            onManagePlugins={() => {}}
          />,
        )
      })
      await flush()
    }

    try {
      await renderKey("stock:summary")
      const configButton = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Configurer « Stock »"]',
      )
      await act(async () => {
        configButton?.click()
      })
      await flush()
      expect(document.body.textContent).toContain("Stock settings")

      await renderKey("")
      expect(document.body.textContent).not.toContain("Stock settings")

      await renderKey("stock:summary")
      expect(document.body.textContent).not.toContain("Stock settings")
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
      globalThis.fetch = realFetch
    }
  })
})
