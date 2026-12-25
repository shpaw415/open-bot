import { expect, test } from "bun:test"
import { act } from "react"
import type { Me } from "./api"
import { modelEvents } from "./model-events.fixture"
import { setupReactDom } from "./test-support/react-dom"

const { createRoot } = await setupReactDom()
const { AppHeader } = await import("./AppHeader")
const { Config } = await import("./Config")
const { PluginsProvider } = await import("./plugin-ui")
const { resetTeamModeCache } = await import("./team")

const owner: Me = {
  id: "alice",
  email: "alice@example.com",
  role: "admin",
  language: "en",
}

async function searchWorkers(input: HTMLInputElement | null) {
  if (!input) throw Error("Missing search input")
  await act(async () => {
    input.focus()
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set
    setValue?.call(input, "supabase")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(input.dataset.obUiProtected).toBe("true")
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    )
  })
}

test("Workers stays protected in both search menus, including synthetic Enter", async () => {
  const original = globalThis.fetch
  const events = modelEvents()
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const opened: string[] = []
  globalThis.fetch = (async (_input) =>
    Response.json({ projects: [], sessions: [] })) as typeof fetch
  try {
    await act(async () =>
      root.render(
        <Config
          tab=""
          me={owner}
          onChanged={() => {}}
          onTab={(tab) => opened.push(tab)}
        />,
      ),
    )
    await searchWorkers(host.querySelector("input"))
    const tile = host.querySelector<HTMLButtonElement>(
      ".ob-settings-grid button",
    )
    if (!tile) throw Error("Missing Worker settings tile")
    expect(tile.textContent).toContain("Workers")
    expect(tile.dataset.obUiProtected).toBe("true")
    await act(async () =>
      root.render(
        <AppHeader
          me={owner}
          mobile={false}
          pageContext="Chat"
          themeMode="dark"
          onToggleTheme={() => {}}
          onToggleNav={() => {}}
          appTabs={[]}
          onOpenThread={() => {}}
          onNewThread={() => {}}
          onLogout={() => {}}
          go={(path) => opened.push(path)}
        />,
      ),
    )
    await searchWorkers(host.querySelector('[role="combobox"]'))
    const result = host.querySelector<HTMLButtonElement>('[role="option"]')
    if (!result) throw Error("Missing Worker search result")
    expect(result.textContent).toContain("Workers")
    expect(result.dataset.obUiProtected).toBe("true")
    expect(opened).toEqual([])
    await act(async () => result.click())
    expect(opened).toEqual(["/config/workers"])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    events.restore()
    globalThis.fetch = original
    resetTeamModeCache()
  }
})

test("only the admin page loads Workers, with distinct unavailable, retry and empty states", async () => {
  const original = globalThis.fetch
  const events = modelEvents()
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const calls: string[] = []
  let status = 404
  let chosen = ""
  globalThis.fetch = (async (input, init) => {
    const path = String(input)
    calls.push(path)
    if (path === "/api/worker-pilot") {
      expect(init?.cache).toBe("no-store")
      expect(init?.body).toBeUndefined()
      return Response.json(
        status === 200 ? { installed: [], staged: [] } : {},
        { status },
      )
    }
    if (path === "/api/plugins/installed")
      return Response.json({
        plugins: [
          {
            pluginId: "ledger",
            enabled: true,
            manifest: { worker: { entry: "worker.ts" } },
          },
        ],
        configured: true,
        policy: "manual",
      })
    return Response.json({ pages: [], team: { mode: "personal" } })
  }) as typeof fetch
  const render = async (
    tab: "" | "workers" | "plugins" | "endpoints",
    me: Me = owner,
  ) => {
    await act(async () =>
      root.render(
        <PluginsProvider active identity={me.id}>
          <Config
            tab={tab}
            me={me}
            onChanged={() => {}}
            onTab={(next) => {
              chosen = next
            }}
          />
        </PluginsProvider>,
      ),
    )
  }
  const click = async (text: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === text,
    )
    if (!button) throw Error(`Missing ${text}`)
    await act(async () => button.click())
  }
  try {
    const member = { ...owner, role: "user" as const }
    await render("", member)
    expect(host.textContent).not.toContain("Workers")
    await render("workers", member)
    expect(host.textContent).toContain("Administrator access required")
    await render("plugins")
    expect(
      host.querySelector('[data-ob-nav-tab="plugins:installed"] .ob-tab-count'),
    ).toBeNull()
    await click("Manage Workers")
    expect(chosen).toBe("workers")
    await render("endpoints")
    chosen = ""
    await click("Manage Workers")
    expect(chosen).toBe("workers")
    expect(calls).not.toContain("/api/worker-pilot")
    await render("workers")
    expect(host.textContent).toContain("isolated pilot listener")
    expect(host.textContent).not.toContain("No Workers installed")
    await click("Hosted sites and public pages")
    expect(chosen).toBe("endpoints")
    status = 503
    await click("Refresh")
    expect(host.textContent).toContain("Worker status unavailable")
    status = 200
    await click("Refresh")
    expect(host.textContent).toContain("No Workers installed")
    expect(calls.filter((path) => path === "/api/worker-pilot")).toHaveLength(3)
    status = 404
    await render("workers", { ...owner, id: "other", language: "fr" })
    expect(host.textContent).toContain("serveur pilote isolé")
    expect(host.textContent).not.toContain("Aucun Worker installé")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    events.restore()
    globalThis.fetch = original
    resetTeamModeCache()
  }
})
