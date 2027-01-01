import { GlobalRegistrator } from "@happy-dom/global-registrator"

const registeredHere = !GlobalRegistrator.isRegistered
if (registeredHere) GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

import { afterAll, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { PluginAppsView, type PluginTab } from "./plugin-tabs"
import { PluginSettingsDialog } from "./plugin-settings-dialog"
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

  test("a managed setting stays disabled while a personal edit submits just its changed key", async () => {
    const realFetch = globalThis.fetch
    const writes: unknown[] = []
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true })
    }) as typeof fetch
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      const info: InstalledPluginInfo = {
        ...plugin,
        settingsVersion: "current",
        settings: { threshold: "10", caption: "Stock", currency: "CAD" },
        lockedSettings: ["threshold"],
        manifest: { configs: [
          { key: "threshold", label: "Limit", type: "number", def: "4" },
          { key: "caption", label: "Caption", def: "Stock" },
          { key: "currency", label: "Currency", def: "USD" },
        ] },
      }
      await act(async () => {
        root.render(<PluginSettingsDialog plugin={info} onClose={() => {}} />)
      })
      await flush()
      const inputs = Array.from(document.querySelectorAll<HTMLInputElement>("input"))
      expect(inputs.find((field) => field.value === "10")?.disabled).toBe(true)
      await type(inputs.find((field) => field.value === "Stock")!, "My stock")
      const save = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Save",
      )
      await act(async () => { save!.click() })
      await flush()
      expect(writes).toEqual([{ settings: { caption: "My stock" }, revision: "current" }])
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
      globalThis.fetch = realFetch
    }
  })

  test("a vault save advances only that draft's revision after a concurrent edit", async () => {
    const realFetch = globalThis.fetch
    const posts: { slug: string; revision: string }[] = []
    const versions: Record<string, string> = { first: "a1", second: "b1" }
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        const { slug, revision } = JSON.parse(String(init.body))
        posts.push({ slug, revision })
        if (revision !== versions[slug])
          return Response.json({ error: "Changed elsewhere" }, { status: 409 })
        versions[slug] = "a2"
        return Response.json({ ok: true, slug, revision: versions[slug] })
      }
      return Response.json({
        slugs: Object.entries(versions).map(([slug, revision]) => ({
          slug, revision, access: "create", shared: false, hasKey: false, accountId: "", baseUrl: "",
        })),
      })
    }) as typeof fetch
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      const info = { ...plugin, manifest: { permissions: { vaultCreate: ["first", "second"] } } }
      await act(async () => {
        root.render(<PluginSettingsDialog plugin={info} onClose={() => {}} />)
      })
      await flush()
      const inputs = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'))
      const save = async (index: number) => {
        const buttons = Array.from(document.querySelectorAll("button")).filter(
          (button) => button.textContent?.trim() === "Save",
        )
        await act(async () => { buttons[index]!.click() })
        await flush()
      }
      expect(inputs()).toHaveLength(2)
      await type(inputs()[0]!, "fixture-a")
      await type(inputs()[1]!, "fixture-b")
      versions.second = "b2"
      await save(0)
      await save(1)
      expect(inputs()[1]?.value).toBe("fixture-b")
      await type(inputs()[0]!, "fixture-a-new")
      await save(0)
      expect(posts).toEqual([
        { slug: "first", revision: "a1" },
        { slug: "second", revision: "b1" },
        { slug: "first", revision: "a2" },
      ])
    } finally {
      await act(async () => { root.unmount() })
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
