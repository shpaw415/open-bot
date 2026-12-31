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
const { PluginTrustRequests } = await import("./PluginTrustRequests")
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

test("unreviewed plugins show warning badge, trust counts, mandatory checkbox gating, and community trust voting", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  window.history.replaceState({}, "", "/config/plugins?tab=catalogue")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  let installPayload: Record<string, unknown> | null = null
  let trustVoted = false
  let trustRemoved = false

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    if (url.startsWith("/api/plugins/installed")) {
      return Response.json({ plugins: [], configured: true, policy: "auto" })
    }
    if (url.startsWith("/api/plugins/market/video-studio/comments")) {
      return Response.json({ comments: [] })
    }
    if (url.startsWith("/api/plugins/market/video-studio/trust")) {
      if (method === "POST") {
        trustVoted = true
        return Response.json({
          trust: {
            version: "2.0.0",
            trustworthy: 5,
            untrustworthy: 1,
            totalTrustworthy: 5,
            totalUntrustworthy: 1,
            viewerVerdict: "trustworthy",
            viewerReason: null,
            recentReports: [],
          },
        })
      }
      if (method === "DELETE") {
        trustRemoved = true
        return Response.json({
          trust: {
            version: "2.0.0",
            trustworthy: 4,
            untrustworthy: 1,
            totalTrustworthy: 4,
            totalUntrustworthy: 1,
            viewerVerdict: null,
            viewerReason: null,
            recentReports: [],
          },
        })
      }
    }
    if (url.startsWith("/api/plugins/market/video-studio?version=")) {
      const ver = new URL(url, "http://localhost").searchParams.get("version")
      const isPass = ver === "1.0.0"
      return Response.json({
        plugin: {
          id: "video-studio",
          name: "Video Studio",
          version: ver,
          description: "Large video editor.",
          author: "alice",
          repo: "alice/video-studio",
          category: "media",
          tags: ["video"],
          status: "approved",
          securityStatus: isPass ? "pass" : "unreviewed",
          downloads: 42,
          priceCents: null,
        },
        manifest: {
          id: "video-studio",
          name: "Video Studio",
          version: ver,
          description: "Large video editor.",
          author: "alice",
          repo: "alice/video-studio",
          category: "media",
          tags: ["video"],
        },
        version: ver,
        reviewDigest: isPass ? "b".repeat(64) : "a".repeat(64),
        securityStatus: isPass ? "pass" : "unreviewed",
        security: { status: isPass ? "pass" : "unreviewed", notes: [] },
        permissions: ["Runs a dashboard page"],
        setupCommands: [],
        trust: {
          version: ver,
          trustworthy: isPass ? 10 : 4,
          untrustworthy: isPass ? 0 : 1,
          totalTrustworthy: 14,
          totalUntrustworthy: 1,
        },
        versions: [
          { version: "2.0.0", createdAt: 2000, securityStatus: "unreviewed" },
          { version: "1.0.0", createdAt: 1000, securityStatus: "pass" },
        ],
      })
    }
    if (url.startsWith("/api/plugins/market/video-studio")) {
      return Response.json({
        plugin: {
          id: "video-studio",
          name: "Video Studio",
          version: "2.0.0",
          description: "Large video editor.",
          author: "alice",
          repo: "alice/video-studio",
          category: "media",
          tags: ["video"],
          status: "approved",
          securityStatus: "unreviewed",
          downloads: 42,
          priceCents: null,
        },
        manifest: {
          id: "video-studio",
          name: "Video Studio",
          version: "2.0.0",
        },
        readme: "# Video Studio\nEdit videos.",
        security: { status: "unreviewed", analyzedAt: 2000, notes: [] },
        trust: {
          version: "2.0.0",
          trustworthy: 4,
          untrustworthy: 1,
          totalTrustworthy: 14,
          totalUntrustworthy: 1,
          viewerVerdict: null,
          viewerReason: null,
          recentReports: [
            {
              verdict: "untrustworthy",
              reason: "Unexpected outbound call in export helper.",
              author: "bob",
              version: "2.0.0",
              updatedAt: 2000,
            },
          ],
        },
        versions: [
          { version: "2.0.0", createdAt: 2000, securityStatus: "unreviewed" },
          { version: "1.0.0", createdAt: 1000, securityStatus: "pass" },
        ],
      })
    }
    if (url.startsWith("/api/plugins/market")) {
      return Response.json({
        plugins: [
          {
            id: "video-studio",
            name: "Video Studio",
            version: "2.0.0",
            description: "Large video editor.",
            author: "alice",
            repo: "alice/video-studio",
            category: "media",
            tags: ["video"],
            status: "approved",
            securityStatus: "unreviewed",
            downloads: 42,
            priceCents: null,
            trust: { trustworthy: 4, untrustworthy: 1 },
          },
        ],
        total: 1,
        facets: [{ category: "media", count: 1 }],
      })
    }
    if (url.startsWith("/api/plugins/install") && method === "POST") {
      installPayload = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >
      return Response.json(
        {
          operation: {
            id: installPayload.operationId,
            state: "completed",
            step: "done",
          },
          plugin: {
            pluginId: "video-studio",
            version: "2.0.0",
            warnings: [
              "Installed without full automated payload security review — you accepted the risk of running unreviewed payload code.",
            ],
          },
          securityStatus: "unreviewed",
          warning:
            "Installed without full automated payload security review — you accepted the risk of running unreviewed payload code.",
        },
        { status: 200 },
      )
    }
    return Response.json({})
  }) as typeof fetch

  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="unrev-user">
          <Plugins isAdmin={false} />
        </PluginsProvider>,
      ),
    )
    await flush()

    // 1. Catalog card displays unreviewed badge and accessible trust pill
    expect(host.textContent).toContain("Unreviewed — at your own risk")
    const trustPill = host.querySelector(
      '[aria-label="4 trustworthy, 1 not trustworthy"]',
    )
    expect(trustPill).not.toBeNull()

    // 2. Open detail dialog -> Overview tab shows unreviewed warning banner immediately
    const detailsBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Details"),
    )
    expect(detailsBtn).toBeDefined()
    await act(async () => detailsBtn?.click())
    await flush()
    expect(document.body.textContent).toContain(
      "Security review incomplete.",
    )

    // 3. Switch to Versions & Security tab -> vote Trustworthy, then Remove vote
    const versionsTab = Array.from(
      document.body.querySelectorAll('[role="tab"]'),
    ).find((b) => b.textContent?.includes("Versions")) as
      | HTMLButtonElement
      | undefined
    expect(versionsTab).toBeDefined()
    await act(async () => versionsTab?.click())
    await flush()
    expect(document.body.textContent).toContain("Community trust")
    expect(document.body.textContent).toContain(
      "Unexpected outbound call in export helper.",
    )
    const voteBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Trustworthy"),
    )
    await act(async () => voteBtn?.click())
    await flush()
    expect(trustVoted).toBe(true)
    expect(document.body.textContent).toContain("Rated as trustworthy.")
    const removeBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Remove vote",
    )
    // Community trust controls inside MarketDetailDialog must be UI-protected from ob-ui agents
    expect(removeBtn?.closest('[data-ob-ui-protected="true"]')).not.toBeNull()
    await act(async () => removeBtn?.click())
    await flush()
    expect(trustRemoved).toBe(true)

    // 4. Click Install from detail dialog -> InstallDialog shows mandatory checkbox gating Install
    const openInstallBtn = Array.from(
      document.body.querySelectorAll("button"),
    ).find((b) => b.textContent?.trim() === "Install")
    expect(openInstallBtn).toBeDefined()
    await act(async () => openInstallBtn?.click())
    await flush()
    await flush()

    expect(document.body.textContent).toContain(
      "has not been fully reviewed for security. Check the permissions and setup commands.",
    )
    const checkbox = document.body.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement | null
    expect(checkbox).not.toBeNull()
    const dialogInstallBtns = Array.from(
      document.body.querySelectorAll("button"),
    ).filter((b) => b.textContent?.trim() === "Install")
    const confirmInstallBtn = dialogInstallBtns.at(-1) as
      | HTMLButtonElement
      | undefined
    expect(confirmInstallBtn?.disabled).toBe(true)

    // Checking the mandatory acknowledgment checkbox unlocks Install and submits allowUnreviewed: true
    await act(async () => checkbox?.click())
    await flush()
    expect(confirmInstallBtn?.disabled).toBe(false)
    await act(async () => confirmInstallBtn?.click())
    await flush()
    await flush()
    expect(installPayload).toMatchObject({
      pluginId: "video-studio",
      version: "2.0.0",
      allowUnreviewed: true,
    })
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.history.replaceState({}, "", "/")
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})

test("PluginTrustRequests recovers pending agent trust request and lets human confirm/edit verdict", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const submittedBodies: Record<string, unknown>[] = []

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === "/api/plugins/trust-requests") {
      return Response.json({
        requests: [
          {
            id: "tr-1",
            pluginId: "video-studio",
            pluginName: "Video Studio",
            version: "2.0.0",
            securityStatus: "unreviewed",
            recommendedVerdict: "trustworthy",
            analysis:
              "Audited all 12 installed files: ffmpeg runs locally, no outbound network exfiltration.",
            suggestedReason: null,
            currentTrust: { trustworthy: 4, untrustworthy: 1 },
            status: "pending",
            submittedVerdict: null,
            createdAt: 1000,
            expiresAt: Date.now() + 60_000,
          },
        ],
      })
    }
    if (url === "/api/plugins/trust-requests/tr-1/submit") {
      submittedBodies.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      )
      return Response.json({ ok: true })
    }
    return Response.json({})
  }) as typeof fetch

  try {
    await act(async () => root.render(<PluginTrustRequests fr={false} />))
    await flush()

    expect(document.body.textContent).toContain(
      "Rate trustworthiness of Video Studio?",
    )
    expect(document.body.textContent).toContain("Audited all 12 installed files")
    const publishBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Publish rating",
    )
    expect(publishBtn).toBeDefined()
    await act(async () => publishBtn?.click())
    await flush()
    expect(submittedBodies).toEqual([{ verdict: "trustworthy" }])
    expect(document.body.textContent).toContain(
      "Rating published: marked Video Studio v2.0.0 as trustworthy.",
    )
  } finally {
    await act(async () => root.unmount())
    host.remove()
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})

test("the catalog discloses native controls and speech costs in both languages", async () => {
  const {summarizeCapabilities} = await import("./plugin-catalog")
  for (const fr of [true,false]) {
    const text = summarizeCapabilities({permissions:{dashboardActions:["open.chat","chat.readMessage"]},
      dashboard:{nativeCommands:[{}]}},fr).join(" ")
    for (const label of ["open.chat","chat.readMessage",fr?"1 commande":"1 native",fr?"frais":"Charges"])
      expect(text).toContain(label)
  }
})

test("the catalog discloses only the requested personal project operations", async () => {
  const { summarizeCapabilities } = await import("./plugin-catalog")
  for (const fr of [true, false]) {
    const labels = fr ? ["Lister", "Créer", "Renommer"] : ["List", "Create", "Rename"]
    for (const [i, scope] of (["read", "create", "edit"] as const).entries()) {
      const text = summarizeCapabilities({ permissions: { projects: [scope] } }, fr).join(" ")
      expect(text).toContain(labels[i]!)
      for (const label of labels.filter((_, j) => j !== i)) expect(text).not.toContain(label)
    }
  }
})
