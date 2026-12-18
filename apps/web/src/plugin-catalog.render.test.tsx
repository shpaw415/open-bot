import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { act } from "react"

const register = !GlobalRegistrator.isRegistered
if (register) GlobalRegistrator.register({ url: "http://localhost/" })
const environment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const originalAct = environment.IS_REACT_ACT_ENVIRONMENT
environment.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = originalAct
  if (register) GlobalRegistrator.unregister()
})

const { createRoot } = await import("react-dom/client")
const { Plugins } = await import("./Plugins")
const { PluginsProvider } = await import("./plugin-ui")

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })

test("catalog renders cards, facets, sorting, server pagination, and rich detail dialog", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  const originalConfirm = window.confirm
  let confirmCalls = 0
  window.confirm = () => {
    confirmCalls++
    return true
  }
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  window.history.replaceState({}, "", "/config/plugins?tab=catalogue")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const marketCalls: string[] = []

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/plugins/installed")) {
      return Response.json({
        plugins: [
          {
            id: "inst-weather",
            pluginId: "weather-pro",
            name: "Weather Pro",
            version: "1.0.0",
            description: "Weather forecasts",
            author: "alice",
            repo: "alice/weather-pro",
            enabled: true,
            source: "marketplace",
            permissions: [],
            updateAvailable: "1.2.0",
            manifest: {},
            readme: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        configured: true,
        policy: "manual",
      })
    }
    if (url.startsWith("/api/plugins/market/stock-radar/comments")) {
      return Response.json({
        comments: [
          {
            id: "c1",
            author: "bob",
            authorKind: "user",
            body: "Does this support ETFs?",
            createdAt: Date.UTC(2026, 11, 1),
          },
        ],
      })
    }
    if (url === "/api/plugins/market/stock-radar") {
      return Response.json({
        plugin: {
          id: "stock-radar",
          name: "Stock Radar",
          version: "2.1.0",
          description: "Track equities and alerts.",
          author: "carol",
          repo: "carol/stock-radar",
          category: "finance",
          tags: ["stocks", "alerts"],
          status: "approved",
          securityStatus: "pass",
          downloads: 1420,
          priceCents: 999,
        },
        readme: "## Getting Started\n\nTrack your watchlist in real time.",
        manifest: {
          skills: [{ name: "stocks" }],
          dashboard: { tabs: [{ id: "main" }], database: { tables: [{ name: "ticks" }] } },
        },
        security: {
          status: "pass",
          summary: "Automated review passed with no findings.",
          findings: [],
        },
        versions: [
          {
            version: "2.1.0",
            stability: "stable",
            createdAt: Date.UTC(2026, 11, 10),
            notes: "Added ETF watchlist support.",
          },
        ],
      })
    }
    if (url.startsWith("/api/plugins/market")) {
      marketCalls.push(url)
      return Response.json({
        plugins: [
          {
            id: "weather-pro",
            name: "Weather Pro",
            version: "1.2.0",
            description: "Local weather forecasts and alerts.",
            author: "alice",
            repo: "alice/weather-pro",
            category: "utilities",
            tags: ["weather", "forecast"],
            status: "approved",
            securityStatus: "pass",
            downloads: 420,
            priceCents: null,
          },
          {
            id: "stock-radar",
            name: "Stock Radar",
            version: "2.1.0",
            description: "Track equities and alerts.",
            author: "carol",
            repo: "carol/stock-radar",
            category: "finance",
            tags: ["stocks", "alerts"],
            status: "approved",
            securityStatus: "pass",
            downloads: 1420,
            priceCents: 999,
          },
        ],
        total: 18,
        facets: [
          { category: "utilities", count: 10 },
          { category: "finance", count: 8 },
        ],
      })
    }
    return Response.json({})
  }) as typeof fetch

  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="catalog-user">
          <Plugins isAdmin={false} />
        </PluginsProvider>,
      ),
    )
    await flush()

    // Deep-linked straight to Catalog tab with cards, facets, and pricing pills.
    const activeTab = host.querySelector('[role="tab"][aria-selected="true"]')
    const tabPanel = host.querySelector('[role="tabpanel"]')
    expect(activeTab?.getAttribute("aria-controls")).toBe(tabPanel?.id)
    expect(tabPanel?.getAttribute("aria-labelledby")).toBe(activeTab?.id)
    expect(host.textContent).toContain("Weather Pro")
    expect(host.textContent).toContain("Stock Radar")
    expect(host.textContent).toContain("$9.99")
    expect(host.textContent).toContain("Free")
    expect(host.textContent).toContain("Verified")
    expect(host.textContent).toContain("Update v1.2.0")
    expect(host.textContent).toContain("Showing 1–2 of 18 plugins")
    expect(host.textContent).toContain("Utilities")
    expect(host.textContent).toContain("Finance")

    // Clicking a facet pill forwards ?category=finance to the backend.
    const financePill = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Finance"),
    )
    await act(async () => financePill?.click())
    await flush()
    expect(marketCalls.some((u) => u.includes("category=finance"))).toBe(true)

    // Clicking Next requests offset=12.
    const nextBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Next",
    )
    await act(async () => nextBtn?.click())
    await flush()
    expect(marketCalls.some((u) => u.includes("offset=12"))).toBe(true)

    // Opening Details fetches full README, capabilities, repo link, and versions.
    const radarTitle = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Stock Radar"),
    )
    await act(async () => radarTitle?.click())
    await flush()

    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("Track your watchlist in real time.")
    expect(dialog?.textContent).toContain("1 agent skill")
    expect(dialog?.textContent).toContain("Synced database (1 table)")
    const detailTab = dialog?.querySelector('[role="tab"][aria-selected="true"]')
    const detailPanel = dialog?.querySelector('[role="tabpanel"]')
    expect(detailTab?.getAttribute("aria-controls")).toBe(detailPanel?.id)
    expect(detailPanel?.getAttribute("aria-labelledby")).toBe(detailTab?.id)
    const repoLink = dialog?.querySelector<HTMLAnchorElement>(
      'a[href="https://github.com/carol/stock-radar"]',
    )
    expect(repoLink).not.toBeNull()

    // Versions & Security tab renders review summary and release notes.
    const versionsTab = Array.from(
      dialog?.querySelectorAll('[role="tab"]') ?? [],
    ).find((t) => t.textContent?.includes("Versions & Security")) as
      | HTMLButtonElement
      | undefined
    await act(async () => versionsTab?.click())
    expect(dialog?.textContent).toContain("Automated review passed")
    expect(dialog?.textContent).toContain("Added ETF watchlist support.")

    // Discussion tab renders comments and uses inline discard guard (no window.confirm).
    const discussionTab = Array.from(
      dialog?.querySelectorAll('[role="tab"]') ?? [],
    ).find((t) => t.textContent?.includes("Discussion (1)")) as
      | HTMLButtonElement
      | undefined
    await act(async () => discussionTab?.click())
    expect(dialog?.textContent).toContain("Does this support ETFs?")

    const input = dialog?.querySelector("input")
    expect(input).not.toBeNull()
    await act(async () => {
      if (!input) return
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set
      setter?.call(input, "Draft question")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(input?.value).toBe("Draft question")
    const postBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (b) => b.textContent?.trim() === "Post",
    ) as HTMLButtonElement | undefined
    expect(postBtn?.disabled).toBe(false)
    const closeBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (b) => b.textContent?.trim() === "Close",
    ) as HTMLButtonElement | undefined
    expect(closeBtn).toBeDefined()
    await act(async () => closeBtn?.click())
    expect(confirmCalls).toBe(0)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Discard your unposted comment?",
    )
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.history.replaceState({}, "", "/")
    window.confirm = originalConfirm
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})

test("unconfigured marketplace gates Policies CTA to admins and supports French copy", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  window.history.replaceState({}, "", "/config/plugins?tab=catalogue")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/plugins/installed")) {
      return Response.json({ plugins: [], configured: false, policy: "manual" })
    }
    return Response.json({ configured: false, set: false, hint: null })
  }) as typeof fetch

  try {
    // Non-admin sees administrator guidance with no dead-end button.
    await act(async () =>
      root.render(
        <PluginsProvider active identity="fr-member">
          <Plugins isAdmin={false} language="fr" />
        </PluginsProvider>,
      ),
    )
    await flush()

    expect(host.textContent).toContain(
      "Le marketplace n’est pas encore configuré",
    )
    expect(host.textContent).toContain("Demandez à un administrateur")
    expect(
      Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Configurer la clé marketplace"),
      ),
    ).toBeUndefined()

    // Admin sees the direct CTA and jumps to Policies.
    await act(async () =>
      root.render(
        <PluginsProvider active identity="fr-admin">
          <Plugins isAdmin language="fr" />
        </PluginsProvider>,
      ),
    )
    await flush()

    const cta = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Configurer la clé marketplace"),
    )
    expect(cta).toBeDefined()
    await act(async () => cta?.click())
    await flush()
    expect(window.location.search).toContain("tab=policies")
    expect(host.textContent).toContain("Compte marketplace")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.history.replaceState({}, "", "/")
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})

test("out-of-range page clamps back to valid page and pins active 0-match category", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  window.history.replaceState(
    {},
    "",
    "/config/plugins?tab=catalogue&cat=finance&page=9",
  )
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/plugins/installed")) {
      return Response.json({ plugins: [], configured: true, policy: "manual" })
    }
    if (url.startsWith("/api/plugins/market")) {
      return Response.json({
        plugins: [],
        total: 5,
        facets: [{ category: "utilities", count: 5 }],
      })
    }
    return Response.json({})
  }) as typeof fetch

  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="clamp-user">
          <Plugins isAdmin={false} />
        </PluginsProvider>,
      ),
    )
    await flush()
    await flush()

    // Out-of-range ?page=9 clamped back to page 1 (removed from URL).
    expect(window.location.search).not.toContain("page=9")
    // Active category "finance" remains pinned and visible even with 0 matches.
    const financePill = Array.from(host.querySelectorAll("button")).find(
      (b) =>
        b.getAttribute("aria-pressed") === "true" &&
        b.textContent?.includes("Finance"),
    )
    expect(financePill).toBeDefined()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.history.replaceState({}, "", "/")
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})

test("marketplace load error renders inline Retry button that recovers", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  window.history.replaceState({}, "", "/config/plugins?tab=catalogue")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  let attempts = 0

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/plugins/installed")) {
      return Response.json({ plugins: [], configured: true, policy: "manual" })
    }
    if (url.startsWith("/api/plugins/market")) {
      attempts++
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: "Marketplace timeout" }), {
          status: 502,
          headers: { "content-type": "application/json" },
        })
      }
      return Response.json({
        plugins: [
          {
            id: "notes-sync",
            name: "Notes Sync",
            version: "1.0.0",
            description: "Sync markdown notes.",
            author: "dan",
            repo: "dan/notes-sync",
            category: "notes",
            tags: [],
            status: "approved",
            downloads: 12,
            priceCents: null,
          },
        ],
        total: 1,
        facets: [{ category: "notes", count: 1 }],
      })
    }
    return Response.json({})
  }) as typeof fetch

  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="retry-user">
          <Plugins isAdmin={false} />
        </PluginsProvider>,
      ),
    )
    await flush()

    expect(host.textContent).toContain("Could not load the catalog")
    expect(host.textContent).toContain("Marketplace timeout")
    const retryBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    )
    expect(retryBtn).toBeDefined()
    await act(async () => retryBtn?.click())
    await flush()

    expect(host.textContent).toContain("Notes Sync")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.history.replaceState({}, "", "/")
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})

test("Back navigation from a narrower category filter restores ?page=2 without clamping", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  window.history.replaceState({}, "", "/config/plugins?tab=catalogue&page=2")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/plugins/installed")) {
      return Response.json({ plugins: [], configured: true, policy: "manual" })
    }
    if (url.startsWith("/api/plugins/market")) {
      const parsed = new URL(url, "http://localhost")
      const cat = parsed.searchParams.get("category")
      if (cat === "finance") {
        return Response.json({
          plugins: [
            {
              id: "fin-one",
              name: "Fin One",
              version: "1.0.0",
              description: "Finance plugin.",
              author: "alice",
              repo: "alice/fin-one",
              category: "finance",
              tags: [],
              status: "approved",
              downloads: 10,
              priceCents: null,
            },
          ],
          total: 1,
          facets: [
            { category: "utilities", count: 23 },
            { category: "finance", count: 1 },
          ],
        })
      }
      return Response.json({
        plugins: [
          {
            id: "page2-plugin",
            name: "Page Two Plugin",
            version: "1.0.0",
            description: "Lives on page 2.",
            author: "bob",
            repo: "bob/page2",
            category: "utilities",
            tags: [],
            status: "approved",
            downloads: 20,
            priceCents: null,
          },
        ],
        total: 24,
        facets: [
          { category: "utilities", count: 23 },
          { category: "finance", count: 1 },
        ],
      })
    }
    return Response.json({})
  }) as typeof fetch

  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="back-nav-user">
          <Plugins isAdmin={false} />
        </PluginsProvider>,
      ),
    )
    await flush()
    expect(host.textContent).toContain("Page Two Plugin")
    expect(window.location.search).toContain("page=2")

    // Narrow to Finance (1 total result -> 1 page).
    const financePill = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Finance"),
    )
    await act(async () => financePill?.click())
    await flush()
    expect(host.textContent).toContain("Fin One")
    expect(window.location.search).toContain("cat=finance")

    // Simulate Browser Back back to ?tab=catalogue&page=2.
    await act(async () => {
      window.history.replaceState({}, "", "/config/plugins?tab=catalogue&page=2")
      window.dispatchEvent(new PopStateEvent("popstate"))
    })
    await flush()
    await flush()

    // ?page=2 must survive without being prematurely clamped by Finance's stale total=1.
    expect(window.location.search).toContain("page=2")
    expect(host.textContent).toContain("Page Two Plugin")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.history.replaceState({}, "", "/")
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})
