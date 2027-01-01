import { describe, expect, test } from "bun:test"
import {
  isDevVersion,
  isPaidManifest,
  isPublicRoutePattern,
  manifestIssuesText,
  needsMessageConsent,
  PAGE_START_TIMEOUT_DEFAULT_SECONDS,
  PAGE_START_TIMEOUT_MAX_SECONDS,
  PAGE_START_TIMEOUT_MIN_SECONDS,
  pageLifecycle,
  parsePluginManifest,
  pluginPermissionSummary,
  publicRouteAllowed,
  renderTemplate,
  resolveCardData,
  validateConfigValue,
  validatePluginManifest,
} from "./manifest"
import { nearestKey, unknownManifestFields } from "./unknown-fields"
import { compareApiVersion, PLUGIN_API_VERSION } from "./index"

const valid = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "1.0.0",
  description: "Weather lookups and daily forecasts.",
  author: "open-bot",
  repo: "shpaw415/open-bot-plugin-weather-pro",
  category: "utilities",
  tags: ["weather"],
  skills: [
    {
      name: "weather",
      description: "Look up weather with the weather CLI",
      body: "# Weather\n\nRun weather <city>.",
    },
  ],
  personas: [{ name: "Meteorologist", instruction: "Talk weather." }],
  cron: [
    {
      name: "daily-weather",
      message: "Summarize the weather",
      everySeconds: 86400,
    },
  ],
  configs: [{ key: "units", label: "Units", def: "metric" }],
  dashboard: {
    tabs: [
      {
        id: "weather",
        title: "Weather",
        kind: "page",
        cards: [{ kind: "markdown", text: "# Weather" }],
      },
    ],
  },
  textbox: {
    renderers: [
      {
        type: "weather-card",
        title: "Weather card",
        spec: [{ kind: "stat", label: "City", value: "$.city" }],
      },
    ],
    commands: [
      { command: "weather", title: "Weather", template: "Weather in {input}?" },
    ],
  },
}

describe("plugin manifest", () => {
  test("API minimum is optional and preserves supported versions", () => {
    expect(PLUGIN_API_VERSION).toBe("1.12.0")
    expect(compareApiVersion("1.10.0", "1.2.0")).toBe(1)
    expect(compareApiVersion("1.1.0", "1.1.0")).toBe(0)
    expect(compareApiVersion("1.0.9", "1.1.0")).toBe(-1)
    for (const compatibility of [
      undefined,
      { minApiVersion: "0.99.10" },
      { minApiVersion: "1.0.0", maxApiVersion: PLUGIN_API_VERSION },
      { minApiVersion: PLUGIN_API_VERSION, maxApiVersion: PLUGIN_API_VERSION },
    ]) {
      const result = validatePluginManifest({ ...valid, compatibility })
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.manifest.compatibility).toEqual(compatibility)
    }
  })

  test("API minimum and maximum require strict numeric triples and a closed object", () => {
    const invalid = [null, 1, "beta", "v1.0.0", "1.0", "0.01.0", "0.1.0-rc", "0.1.0+build", " 0.1.0"]
    for (const compatibility of [
      null,
      [],
      {},
      { minApiVersion: "1.0.0", typo: true },
      { minApiVersion: "1.1.0", maxApiVersion: "1.0.0" },
      ...invalid.map(minApiVersion => ({ minApiVersion })),
      ...invalid.map(maxApiVersion => ({ minApiVersion: "1.0.0", maxApiVersion })),
    ]) {
      expect(validatePluginManifest({ ...valid, compatibility }).ok).toBe(false)
    }
  })

  test("unsupported API minimum or maximum names the required and available versions", () => {
    for (const minApiVersion of ["1.12.1", "1.13.0", "2.0.0"]) {
      const result = validatePluginManifest({ ...valid, compatibility: { minApiVersion } })
      expect(result.ok).toBe(false)
      if (result.ok) continue
      const issue = result.issues.find(i => i.path === "compatibility.minApiVersion")
      expect(issue?.message).toContain(minApiVersion)
      expect(issue?.message).toContain(PLUGIN_API_VERSION)
    }
    const tooOld = validatePluginManifest({
      ...valid,
      compatibility: { minApiVersion: "1.0.0", maxApiVersion: "1.9.0" },
    })
    expect(tooOld.ok).toBe(false)
    if (!tooOld.ok) {
      const issue = tooOld.issues.find(i => i.path === "compatibility.maxApiVersion")
      expect(issue?.message).toContain("1.9.0")
      expect(issue?.message).toContain(PLUGIN_API_VERSION)
    }
  })

  test("accepts a valid manifest", () => {
    const result = validatePluginManifest(valid)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.id).toBe("weather-pro")
      expect(result.manifest.permissions?.vaultRead).toEqual([])
      expect(pluginPermissionSummary(result.manifest)).toContain(
        "Installs agent skills",
      )
    }
  })

  test("rejects a bad id and version", () => {
    const result = validatePluginManifest({
      ...valid,
      id: "Bad Id",
      version: "1.0",
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const text = manifestIssuesText(result.issues)
      expect(text).toContain("id")
      expect(text).toContain("version")
    }
  })

  test("rejects reserved plugin ids", () => {
    const result = validatePluginManifest({ ...valid, id: "frame" })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(manifestIssuesText(result.issues)).toContain(
        'id "frame" is reserved',
      )
    }
  })

  test("accepts dev tags and prereleases as versions", () => {
    for (const version of ["beta-1", "staging.2", "1.2.3-beta.1"]) {
      const result = validatePluginManifest({ ...valid, version })
      expect(result.ok).toBe(true)
      if (result.ok) expect(isDevVersion(result.manifest.version)).toBe(true)
    }
    expect(isDevVersion("1.0.0")).toBe(false)
  })

  test("rejects cron with both schedules", () => {
    const result = validatePluginManifest({
      ...valid,
      cron: [
        { name: "x", message: "m", everySeconds: 60, cronExpr: "* * * * *" },
      ],
    })
    expect(result.ok).toBe(false)
  })

  test("accepts script and auto cron runs", () => {
    const result = validatePluginManifest({
      ...valid,
      cron: [
        {
          name: "watcher",
          message: "Handle what changed",
          script: "echo '[cron-agent] inbox changed'",
          run: "auto",
          everySeconds: 900,
        },
        {
          name: "snapshot",
          script: "curl -s http://127.0.0.1:4740/api/summary",
          run: "script",
          cronExpr: "0 6 * * *",
        },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.cron?.[0]?.run).toBe("auto")
      expect(result.manifest.cron?.[0]?.script).toContain("cron-agent")
      expect(result.manifest.cron?.[1]?.message).toBeUndefined()
    }
  })

  test("rejects bad cron runs", () => {
    const noScript = validatePluginManifest({
      ...valid,
      cron: [{ name: "x", message: "m", run: "auto", everySeconds: 60 }],
    })
    expect(noScript.ok).toBe(false)
    if (!noScript.ok) {
      expect(manifestIssuesText(noScript.issues)).toContain("cron.script")
    }
    const noMessage = validatePluginManifest({
      ...valid,
      cron: [{ name: "x", run: "both", script: "true", everySeconds: 60 }],
    })
    expect(noMessage.ok).toBe(false)
    if (!noMessage.ok) {
      expect(manifestIssuesText(noMessage.issues)).toContain("cron.message")
    }
    const badRun = validatePluginManifest({
      ...valid,
      cron: [{ name: "x", message: "m", run: "sometimes", everySeconds: 60 }],
    })
    expect(badRun.ok).toBe(false)
    if (!badRun.ok) {
      expect(manifestIssuesText(badRun.issues)).toContain("cron.run")
    }
    const longScript = validatePluginManifest({
      ...valid,
      cron: [
        {
          name: "x",
          message: "m",
          run: "script",
          script: "x".repeat(16001),
          everySeconds: 60,
        },
      ],
    })
    expect(longScript.ok).toBe(false)
    if (!longScript.ok) {
      expect(manifestIssuesText(longScript.issues)).toContain("cron.script")
    }
  })

  test("rejects an iframe tab without a url", () => {
    const result = validatePluginManifest({
      ...valid,
      dashboard: { tabs: [{ id: "x", title: "X", kind: "iframe" }] },
    })
    expect(result.ok).toBe(false)
  })

  test("accepts a page server with app and live page tabs", () => {
    const result = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server/server.js", exec: true }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [
          { id: "stock", title: "Stock", kind: "app" },
          { id: "stock", title: "Dup", kind: "app" },
          {
            id: "summary",
            title: "Summary",
            kind: "page",
            dataUrl: "/api/summary",
            pollSeconds: 15,
            cards: [
              { kind: "table", columns: ["Item", "Qty"], rows: "$.rows" },
            ],
          },
        ],
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const text = manifestIssuesText(result.issues)
      expect(text).toContain("tab.id must be unique")
      expect(text).not.toContain("app tab needs")
    }
    const good = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server/server.js", exec: true }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [
          { id: "stock", title: "Stock", kind: "app", path: "/manage" },
          {
            id: "summary",
            title: "Summary",
            kind: "page",
            dataUrl: "/api/summary",
            pollSeconds: 15,
            cards: [
              { kind: "table", columns: ["Item", "Qty"], rows: "$.rows" },
            ],
          },
        ],
      },
    })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.dashboard?.pages?.entry).toBe("server.js")
      expect(good.manifest.dashboard?.tabs?.[0]?.path).toBe("/manage")
      expect(pluginPermissionSummary(good.manifest)).toContain(
        "Serves a live dashboard page (API + UI) from the desktop to the dashboard",
      )
    }
  })

  test("rejects a page server without a matching files[] entry", () => {
    const missing = validatePluginManifest({
      ...valid,
      dashboard: { pages: { entry: "server.js" }, tabs: [] },
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(manifestIssuesText(missing.issues)).toContain(
        "dashboard.pages.entry",
      )
    }
    const badName = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: { pages: { entry: "Server JS" }, tabs: [] },
    })
    expect(badName.ok).toBe(false)
  })

  test("page server public flag must be a boolean", () => {
    const good = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: { pages: { entry: "server.js", public: true }, tabs: [] },
    })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.dashboard?.pages?.public).toBe(true)
    }
    const bad = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js", public: "yes" } as never,
        tabs: [],
      },
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(manifestIssuesText(bad.issues)).toContain("dashboard.pages.public")
    }
  })

  test("page server alwaysOn and startTimeoutSeconds validate and resolve", () => {
    const withPages = (pages: Record<string, unknown>) =>
      validatePluginManifest({
        ...valid,
        files: [{ name: "server.js", source: "server.js" }],
        dashboard: { pages: { entry: "server.js", ...pages }, tabs: [] },
      })
    const good = withPages({ alwaysOn: true, startTimeoutSeconds: 120 })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(pageLifecycle(good.manifest.dashboard?.pages)).toEqual({
        alwaysOn: true,
        startTimeoutMs: 120_000,
      })
      expect(pluginPermissionSummary(good.manifest).join("\n")).toContain(
        "Keeps its page server running whenever the desktop is up",
      )
    }
    // Default: lazy with the platform's cold-start budget, and a lazy server
    // never carries the always-on consent line.
    const lazy = withPages({})
    expect(lazy.ok).toBe(true)
    if (lazy.ok) {
      expect(pageLifecycle(lazy.manifest.dashboard?.pages)).toEqual({
        alwaysOn: false,
        startTimeoutMs: PAGE_START_TIMEOUT_DEFAULT_SECONDS * 1000,
      })
      expect(
        pluginPermissionSummary(lazy.manifest).some((line) =>
          line.includes("always"),
        ),
      ).toBe(false)
    }
    for (const pages of [
      { alwaysOn: "yes" },
      { startTimeoutSeconds: "30" },
      { startTimeoutSeconds: 2.5 },
      { startTimeoutSeconds: 0 },
      { startTimeoutSeconds: PAGE_START_TIMEOUT_MAX_SECONDS + 1 },
    ]) {
      const bad = withPages(pages)
      expect(bad.ok).toBe(false)
      if (!bad.ok) {
        expect(manifestIssuesText(bad.issues)).toContain("dashboard.pages.")
      }
    }
    // A stored manifest is read without the validator: out-of-range and junk
    // values fall back to the defaults instead of becoming a hazard.
    expect(pageLifecycle(undefined)).toEqual({
      alwaysOn: false,
      startTimeoutMs: PAGE_START_TIMEOUT_DEFAULT_SECONDS * 1000,
    })
    expect(
      pageLifecycle({
        alwaysOn: true,
        startTimeoutSeconds: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({
      alwaysOn: true,
      startTimeoutMs: PAGE_START_TIMEOUT_DEFAULT_SECONDS * 1000,
    })
    expect(
      pageLifecycle({
        alwaysOn: true,
        startTimeoutSeconds: PAGE_START_TIMEOUT_MAX_SECONDS * 10,
      }).startTimeoutMs,
    ).toBe(PAGE_START_TIMEOUT_MAX_SECONDS * 1000)
    expect(
      pageLifecycle({ alwaysOn: true, startTimeoutSeconds: 0 }).startTimeoutMs,
    ).toBe(PAGE_START_TIMEOUT_MIN_SECONDS * 1000)
  })

  test("publicRoutes narrows the public endpoint to an allowlist", () => {
    const good = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: {
          entry: "server.js",
          public: true,
          publicRoutes: ["/", "/share/*", "/api/info"],
        },
        tabs: [],
      },
    })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.dashboard?.pages?.publicRoutes).toEqual([
        "/",
        "/share/*",
        "/api/info",
      ])
      expect(pluginPermissionSummary(good.manifest).join("\n")).toContain(
        "limited to these routes: /, /share/*, /api/info",
      )
    }
    // Legacy: no list means every route stays public.
    expect(publicRouteAllowed(undefined, "/anything")).toBe(true)
    const routes = ["/", "/share/*", "/api/info"]
    expect(publicRouteAllowed(routes, "/")).toBe(true)
    expect(publicRouteAllowed(routes, "/share")).toBe(true)
    expect(publicRouteAllowed(routes, "/share/abc")).toBe(true)
    expect(publicRouteAllowed(routes, "/shareholder")).toBe(false)
    expect(publicRouteAllowed(routes, "/api/info")).toBe(true)
    expect(publicRouteAllowed(routes, "/api/info/more")).toBe(false)
    expect(publicRouteAllowed(routes, "/admin")).toBe(false)
    expect(publicRouteAllowed([], "/")).toBe(false)
    expect(isPublicRoutePattern("/a/*/b")).toBe(false)
    expect(isPublicRoutePattern("share")).toBe(false)
    expect(isPublicRoutePattern("/a?x=1")).toBe(false)
    expect(isPublicRoutePattern("/a/../b")).toBe(false)
  })

  test("publicRoutes requires public:true and well-formed entries", () => {
    for (const pages of [
      { entry: "server.js", publicRoutes: ["/a"] },
      { entry: "server.js", public: true, publicRoutes: ["/a/*/b"] },
      { entry: "server.js", public: true, publicRoutes: ["/a", "/a"] },
      {
        entry: "server.js",
        public: true,
        publicRoutes: Array.from({ length: 17 }, (_, i) => `/r${i}`),
      },
    ]) {
      const bad = validatePluginManifest({
        ...valid,
        files: [{ name: "server.js", source: "server.js" }],
        dashboard: { pages, tabs: [] },
      })
      expect(bad.ok).toBe(false)
      if (!bad.ok)
        expect(manifestIssuesText(bad.issues)).toContain("publicRoutes")
    }
  })

  test("page server ui must be a declared files[] .html source", () => {
    const good = validatePluginManifest({
      ...valid,
      files: [
        { name: "server.ts", source: "server/server.ts", exec: true },
        { name: "index.html", source: "server/index.html" },
      ],
      dashboard: {
        pages: { entry: "server.ts", ui: "server/index.html" },
        tabs: [],
      },
    })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.dashboard?.pages?.ui).toBe("server/index.html")
    }
    const notDeclared = validatePluginManifest({
      ...valid,
      files: [{ name: "server.ts", source: "server/server.ts", exec: true }],
      dashboard: {
        pages: { entry: "server.ts", ui: "server/index.html" },
        tabs: [],
      },
    })
    expect(notDeclared.ok).toBe(false)
    if (!notDeclared.ok) {
      expect(manifestIssuesText(notDeclared.issues)).toContain(
        "dashboard.pages.ui",
      )
    }
    const notHtml = validatePluginManifest({
      ...valid,
      files: [{ name: "server.ts", source: "server/server.ts", exec: true }],
      dashboard: {
        pages: { entry: "server.ts", ui: "server/app.ts" },
        tabs: [],
      },
    })
    expect(notHtml.ok).toBe(false)
    const traversal = validatePluginManifest({
      ...valid,
      files: [{ name: "server.ts", source: "server/server.ts", exec: true }],
      dashboard: {
        pages: { entry: "server.ts", ui: "../index.html" },
        tabs: [],
      },
    })
    expect(traversal.ok).toBe(false)
  })

  test("app tabs require the page server and sane paths", () => {
    const noPages = validatePluginManifest({
      ...valid,
      dashboard: { tabs: [{ id: "x", title: "X", kind: "app" }] },
    })
    expect(noPages.ok).toBe(false)
    if (!noPages.ok) {
      expect(manifestIssuesText(noPages.issues)).toContain(
        "app tab needs dashboard.pages.entry",
      )
    }
    const badPath = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [{ id: "x", title: "X", kind: "app", path: "/../etc" }],
      },
    })
    expect(badPath.ok).toBe(false)
  })

  test("mention sections need the page server and fresh slugs", () => {
    const good = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [],
        mentions: [{ section: "cities", label: "Cities", path: "/mentions" }],
      },
    })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.dashboard?.mentions?.[0]?.section).toBe("cities")
      expect(pluginPermissionSummary(good.manifest)).toContain(
        "Adds dynamic @mention entries to the chat composer",
      )
    }
    const noPages = validatePluginManifest({
      ...valid,
      dashboard: {
        tabs: [],
        mentions: [{ section: "cities" }],
      },
    })
    expect(noPages.ok).toBe(false)
    if (!noPages.ok) {
      expect(manifestIssuesText(noPages.issues)).toContain(
        "mentions need dashboard.pages.entry declared",
      )
    }
    const reserved = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [],
        mentions: [{ section: "plugins" }],
      },
    })
    expect(reserved.ok).toBe(false)
    if (!reserved.ok) {
      expect(manifestIssuesText(reserved.issues)).toContain(
        'mention.section "plugins" is reserved',
      )
    }
    const dupe = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [],
        mentions: [{ section: "cities" }, { section: "cities" }],
      },
    })
    expect(dupe.ok).toBe(false)
    const badPath = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [],
        mentions: [{ section: "cities", path: "/../secret" }],
      },
    })
    expect(badPath.ok).toBe(false)
  })

  const withPageServer = (dashboard: unknown) =>
    validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard,
    })
  const appTab = { id: "board", title: "Board", kind: "app" }
  const refusals = (cases: [unknown, string][]) => {
    for (const [actions, expected] of cases) {
      const result = withPageServer({
        pages: { entry: "server.js" },
        tabs: [
          appTab,
          {
            id: "notes",
            title: "Notes",
            kind: "page",
            cards: [{ kind: "markdown", text: "x" }],
          },
        ],
        actions,
      })
      expect(result.ok, JSON.stringify(actions)).toBe(false)
      if (!result.ok) {
        expect(
          manifestIssuesText(result.issues),
          JSON.stringify(actions),
        ).toContain(expected)
      }
    }
  }

  test("actions open an app tab in a split pane and name their target", () => {
    const good = withPageServer({
      pages: { entry: "server.js" },
      tabs: [appTab],
      actions: [
        {
          id: "open-board",
          label: "Board",
          icon: "📋",
          tab: "board",
          path: "/board",
          context: ["thread"],
          width: 0.4,
        },
      ],
    })
    expect(good.ok).toBe(true)
    if (good.ok) {
      const action = good.manifest.dashboard?.actions?.[0]
      expect(action?.tab).toBe("board")
      expect(action?.path).toBe("/board")
      expect(action?.context).toEqual(["thread"])
      const summary = pluginPermissionSummary(good.manifest)
      expect(summary).toContain(
        "Adds 1 action button to the chat that open its pages in the split screen",
      )
      expect(summary).toContain(
        "Reads the open conversation's id, title and persona when a panel is opened from it",
      )
    }
    // Without thread context nothing about the conversation is read.
    const plain = withPageServer({
      pages: { entry: "server.js" },
      tabs: [appTab],
      actions: [{ id: "open-board", label: "Board", tab: "board" }],
    })
    expect(plain.ok).toBe(true)
    if (plain.ok) {
      expect(
        pluginPermissionSummary(plain.manifest).some((line) =>
          line.includes("Reads the open conversation"),
        ),
      ).toBe(false)
    }
    refusals([
      [
        [{ id: "x", label: "X", tab: "missing" }],
        "must name one of this plugin's app tabs: missing",
      ],
      // A page tab has no page of its own to render.
      [
        [{ id: "x", label: "X", tab: "notes" }],
        "must name one of this plugin's app tabs: notes",
      ],
      [
        [{ id: "x", label: "X" }],
        "action.tab is the id of this plugin's app tab",
      ],
      [
        [{ id: "not a slug", label: "X", tab: "board" }],
        "action.id must be a slug",
      ],
      [
        [
          { id: "x", label: "X", tab: "board" },
          { id: "x", label: "Y", tab: "board" },
        ],
        "action.id must be unique",
      ],
      [[{ id: "x", label: "", tab: "board" }], "action.label is required"],
      [
        [{ id: "x", label: "<b>X</b>", tab: "board" }],
        "action.label must be plain text",
      ],
      [
        [{ id: "x", label: "X", tab: "board", icon: "https://x/y.png" }],
        "no URLs or markup",
      ],
      [
        [{ id: "x", label: "X", tab: "board", path: "/../x" }],
        "plugin-server-relative path",
      ],
      [
        [{ id: "x", label: "X", tab: "board", context: ["user"] }],
        "entries are one of thread",
      ],
      [
        [{ id: "x", label: "X", tab: "board", context: ["thread", "thread"] }],
        "duplicate context: thread",
      ],
      [
        [{ id: "x", label: "X", tab: "board", context: "thread" }],
        "action.context must be a list",
      ],
      [
        [{ id: "x", label: "X", tab: "board", width: 0.9 }],
        "between 0.25 and 0.75",
      ],
      [
        Array.from({ length: 9 }, (_, index) => ({
          id: `a${index}`,
          label: "A",
          tab: "board",
        })),
        "actions must be a list (max 8)",
      ],
    ])
    const noPages = withPageServer({
      tabs: [appTab],
      actions: [{ id: "x", label: "X", tab: "board" }],
    })
    expect(noPages.ok).toBe(false)
    if (!noPages.ok) {
      expect(manifestIssuesText(noPages.issues)).toContain(
        "actions need dashboard.pages.entry declared",
      )
    }
  })

  test("the synced database declares keyed tables and serves through the page server", () => {
    const notes = {
      name: "notes",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "body", type: "text", notNull: true, default: "" },
        { name: "n", type: "integer" },
      ],
      indexes: [{ name: "notes_n", columns: ["n"], unique: true }],
    }
    const withDatabase = (database: unknown) =>
      withPageServer({
        pages: { entry: "server.js" },
        tabs: [],
        database,
      })
    const good = withDatabase({ tables: [notes] })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.dashboard?.database?.tables[0]?.name).toBe("notes")
      expect(pluginPermissionSummary(good.manifest)).toContain(
        "Keeps a synced SQLite database for its own data (a server copy in the control plane, a copy in the browser)",
      )
    }
    const cases: [unknown, string][] = [
      ["notes", "dashboard.database must be an object"],
      [{}, "dashboard.database.tables must be a list"],
      [{ tables: [] }, "tables needs 1-32 tables"],
      [{ tables: [notes, notes] }, "duplicate table: notes"],
      [{ tables: [{ ...notes, name: "sqlite_master" }] }, "not sqlite*"],
      [{ tables: [{ ...notes, name: "Notes" }] }, "table.name must be"],
      [
        { tables: [{ ...notes, columns: [{ name: "id", type: "text" }] }] },
        "needs a primary key",
      ],
      [
        {
          tables: [
            {
              ...notes,
              columns: [{ name: "id", type: "blob", primaryKey: true }],
            },
          ],
        },
        "a primary-key column is text or integer",
      ],
      [
        {
          tables: [
            {
              ...notes,
              columns: [{ name: "id", type: "uuid", primaryKey: true }],
            },
          ],
        },
        "column.type must be one of",
      ],
      [
        {
          tables: [
            {
              ...notes,
              columns: [
                { name: "id", type: "text", primaryKey: true },
                { name: "id", type: "text" },
              ],
            },
          ],
        },
        "duplicate column: id",
      ],
      [
        {
          tables: [
            {
              ...notes,
              columns: [{ name: "rowid", type: "integer", primaryKey: true }],
            },
          ],
        },
        "are reserved",
      ],
      [
        {
          tables: [
            {
              ...notes,
              columns: [{ name: "id", type: "text", primaryKey: "yes" }],
            },
          ],
        },
        "column.primaryKey must be a boolean",
      ],
      [
        {
          tables: [
            {
              ...notes,
              columns: [
                {
                  name: "id",
                  type: "text",
                  primaryKey: true,
                  default: { now: 1 },
                },
              ],
            },
          ],
        },
        "column.default is a constant",
      ],
      [
        {
          tables: [
            {
              ...notes,
              columns: [
                { name: "id", type: "text", primaryKey: true, default: "a\nb" },
              ],
            },
          ],
        },
        "no control characters",
      ],
      [
        {
          tables: [
            { ...notes, indexes: [{ name: "notes_n", columns: ["missing"] }] },
          ],
        },
        "unknown index column: missing",
      ],
      [
        {
          tables: [{ ...notes, indexes: [{ name: "notes", columns: ["n"] }] }],
        },
        "duplicate index name: notes",
      ],
      [
        { tables: [{ ...notes, indexes: [{ name: "notes_n", columns: [] }] }] },
        "needs at least one column",
      ],
      [
        {
          tables: [
            notes,
            {
              ...notes,
              name: "tags",
              indexes: [{ name: "notes_n", columns: ["n"] }],
            },
          ],
        },
        "duplicate index name: notes_n",
      ],
    ]
    for (const [database, expected] of cases) {
      const result = withDatabase(database)
      expect(result.ok, JSON.stringify(database)).toBe(false)
      if (!result.ok) {
        expect(
          manifestIssuesText(result.issues),
          JSON.stringify(database),
        ).toContain(expected)
      }
    }
    const tooMany = withDatabase({
      tables: Array.from({ length: 33 }, (_, index) => ({
        ...notes,
        name: `t${index}`,
        indexes: [],
      })),
    })
    expect(tooMany.ok).toBe(false)
    const noPages = validatePluginManifest({
      ...valid,
      dashboard: { tabs: [], database: { tables: [notes] } },
    })
    expect(noPages.ok).toBe(false)
    if (!noPages.ok) {
      expect(manifestIssuesText(noPages.issues)).toContain(
        "dashboard.database needs dashboard.pages.entry declared",
      )
    }
  })

  test("tab icons accept emoji or icon names and reject URLs", () => {
    const withIcon = (icon: unknown) =>
      validatePluginManifest({
        ...valid,
        dashboard: {
          tabs: [
            {
              id: "x",
              title: "X",
              kind: "iframe",
              url: "https://a.b",
              icon,
            } as never,
          ],
        },
      })
    expect(withIcon("📈").ok).toBe(true)
    expect(withIcon("chart").ok).toBe(true)
    expect(withIcon("").ok).toBe(false)
    expect(withIcon("https://evil.example/x.png").ok).toBe(false)
    expect(withIcon("<script>").ok).toBe(false)
    expect(withIcon("x".repeat(33)).ok).toBe(false)
  })

  test("page tab dataUrl and pollSeconds validate", () => {
    const base = {
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [
          {
            id: "s",
            title: "S",
            kind: "page",
            dataUrl: "api/relative",
            cards: [{ kind: "markdown", text: "hi" }],
          },
        ],
      },
    }
    expect(validatePluginManifest(base).ok).toBe(false)
    const protocolRelative = validatePluginManifest({
      ...base,
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [
          {
            id: "s",
            title: "S",
            kind: "page",
            dataUrl: "//evil.example/collect",
            cards: [{ kind: "markdown", text: "hi" }],
          },
        ],
      },
    })
    expect(protocolRelative.ok).toBe(false)
    const badPoll = validatePluginManifest({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [
          {
            id: "s",
            title: "S",
            kind: "page",
            pollSeconds: 15,
            cards: [{ kind: "markdown", text: "hi" }],
          },
        ],
      },
    })
    expect(badPoll.ok).toBe(false)
    if (!badPoll.ok) {
      const text = manifestIssuesText(badPoll.issues)
      expect(text).toContain("pollSeconds needs a dataUrl")
    }
  })

  test("card layout fields validate (span, emptyText)", () => {
    const page = (cards: Record<string, unknown>[]) => ({
      ...valid,
      files: [{ name: "server.js", source: "server.js" }],
      dashboard: {
        pages: { entry: "server.js" },
        tabs: [
          {
            id: "s",
            title: "S",
            kind: "page",
            dataUrl: "/api/summary",
            cards,
          },
        ],
      },
    })
    const good = validatePluginManifest(
      page([
        { kind: "stat", label: "CPU", value: "$.cpu", span: 2 },
        { kind: "table", columns: ["A"], emptyText: "Nothing yet" },
      ]),
    )
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.dashboard?.tabs?.[0]?.cards?.[0]?.span).toBe(2)
      expect(good.manifest.dashboard?.tabs?.[0]?.cards?.[1]?.emptyText).toBe(
        "Nothing yet",
      )
    }
    for (const span of [0, 5, 1.5, "2"]) {
      const bad = validatePluginManifest(
        page([{ kind: "stat", label: "CPU", span }]),
      )
      expect(bad.ok).toBe(false)
      if (!bad.ok)
        expect(manifestIssuesText(bad.issues)).toContain(
          "card span must be an integer",
        )
    }
    const longEmpty = validatePluginManifest(
      page([{ kind: "list", items: [], emptyText: "x".repeat(201) }]),
    )
    expect(longEmpty.ok).toBe(false)
  })

  test("rejects a bad regex validator", () => {
    const result = validatePluginManifest({
      ...valid,
      textbox: {
        validators: [{ pattern: "([", message: "no" }],
      },
    })
    expect(result.ok).toBe(false)
  })

  test("accepts setup commands and reports them", () => {
    const result = validatePluginManifest({
      ...valid,
      setup: {
        commands: [
          "sudo apt-get install -y figlet",
          "pip install --user cowsay",
        ],
        uninstall: ["sudo apt-get remove -y figlet"],
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.setup?.commands).toHaveLength(2)
      expect(result.manifest.setup?.uninstall).toEqual([
        "sudo apt-get remove -y figlet",
      ])
      const summary = pluginPermissionSummary(result.manifest)
      expect(summary).toContain(
        "Runs 2 shell commands as root in the desktop at install and on every desktop start",
      )
      expect(summary).toContain("Runs shell commands on uninstall")
    }
  })

  test("rejects bad setup commands", () => {
    const empty = validatePluginManifest({
      ...valid,
      setup: { commands: ["   "] },
    })
    expect(empty.ok).toBe(false)
    const tooLong = validatePluginManifest({
      ...valid,
      setup: { commands: ["x".repeat(501)] },
    })
    expect(tooLong.ok).toBe(false)
    const tooMany = validatePluginManifest({
      ...valid,
      setup: { commands: Array.from({ length: 17 }, () => "true") },
    })
    expect(tooMany.ok).toBe(false)
    const notStrings = validatePluginManifest({
      ...valid,
      setup: { uninstall: [42] },
    })
    expect(notStrings.ok).toBe(false)
  })

  test("parses raw JSON", () => {
    const result = parsePluginManifest(JSON.stringify(valid))
    expect(result.ok).toBe(true)
    expect(parsePluginManifest("{").ok).toBe(false)
  })

  test("organization pricing requires an explicit valid price or ordered seat bundles", () => {
    const check = (organization: unknown) =>
      validatePluginManifest({
        ...valid,
        pricing: { model: "one-time", amount: 499, organization },
      })
    const tier = { seats: 5, amount: 1500 }
    for (const organization of [
      { model: "unlimited", amount: 50000 },
      { model: "per-seat", amount: 99 },
      { model: "tiered", tiers: [tier, { seats: 10, amount: 2400 }] },
    ]) {
      const result = check(organization)
      expect(result.ok).toBe(true)
      if (result.ok)
        expect(result.manifest.pricing?.organization).toMatchObject(
          organization,
        )
    }
    for (const bad of [
      null,
      { model: "unlimited", amount: 98 },
      { model: "per-seat", amount: 100.1 },
      { model: "tiered", tiers: [] },
      { model: "tiered", tiers: [tier, tier] },
      { model: "tiered", tiers: [{ ...tier, seats: 0 }] },
      { model: "tiered", tiers: [tier], amount: 99 },
    ])
      expect(check(bad).ok).toBe(false)
  })

  test("validates pricing and defaults to free", () => {
    const free = validatePluginManifest(valid)
    expect(free.ok).toBe(true)
    if (free.ok) expect(free.manifest.pricing).toBeUndefined()
    expect(isPaidManifest({ pricing: undefined })).toBe(false)

    const paid = validatePluginManifest({
      ...valid,
      pricing: { model: "one-time", amount: 499 },
    })
    expect(paid.ok).toBe(true)
    if (paid.ok) {
      expect(paid.manifest.pricing).toEqual({
        model: "one-time",
        amount: 499,
      })
    }
    expect(
      isPaidManifest({ pricing: { model: "one-time", amount: 499 } }),
    ).toBe(true)

    for (const bad of [
      { model: "subscription", amount: 499 },
      { model: "one-time", amount: 98 },
      { model: "one-time", amount: 50001 },
      { model: "one-time", amount: 9.99 },
      { model: "one-time", amount: "499" },
      { model: "one-time" },
      "one-time",
    ]) {
      const result = validatePluginManifest({ ...valid, pricing: bad })
      expect(result.ok).toBe(false)
    }
  })

  test("fills vault permissions", () => {
    const result = validatePluginManifest({
      ...valid,
      permissions: {
        vaultRead: ["openai"],
        vaultCreate: ["weatherapi"],
        desktopTools: true,
      },
      tools: [{ name: "weather", content: "#!/bin/sh\n" }],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.permissions?.vaultRead).toEqual(["openai"])
      expect(pluginPermissionSummary(result.manifest)).toContain(
        "Installs tools in the desktop container",
      )
    }
  })

  test("resolves card data paths and templates", () => {
    const card = resolveCardData(
      { kind: "table", columns: ["a"], rows: "$.rows" },
      { rows: [[1, 2]] },
    )
    expect(card.rows).toEqual([["1", "2"]])
    expect(renderTemplate("Weather in {input}?", { input: "Paris" })).toBe(
      "Weather in Paris?",
    )
    expect(renderTemplate("Keep {missing}", {})).toBe("Keep {missing}")
  })

  test("accepts payload files and reports them", () => {
    const result = validatePluginManifest({
      ...valid,
      files: [
        { name: "addon.py", source: "files/addon.py" },
        { name: "runner", source: "files/runner.sh", exec: true },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.files).toHaveLength(2)
      const summary = pluginPermissionSummary(result.manifest)
      expect(summary).toContain(
        "Installs 2 payload files from the reviewed release into the desktop",
      )
    }
  })

  test("consent names public endpoints, MCP servers, and npm packages", () => {
    const result = validatePluginManifest({
      ...valid,
      files: [{ name: "serve.ts", source: "server/serve.ts" }],
      dashboard: {
        pages: { entry: "serve.ts", public: true },
      },
      opencode: {
        mcp: { context7: { url: "https://mcp.example.com" } },
        plugin: ["opencode-alpha@1.2.3"],
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      const summary = pluginPermissionSummary(result.manifest)
      expect(summary).toContain(
        "Exposes a public internet endpoint (/hooks/…) with every page-server route public — anyone can call them unless you set a secret",
      )
      expect(summary).toContain("Adds MCP servers: context7")
      expect(summary).toContain(
        "Installs OpenCode plugin packages: opencode-alpha@1.2.3",
      )
    }
    // Non-public page servers must not claim internet exposure.
    const quiet = validatePluginManifest({
      ...valid,
      files: [{ name: "serve.ts", source: "server/serve.ts" }],
      dashboard: { pages: { entry: "serve.ts" } },
      opencode: {},
    })
    expect(quiet.ok).toBe(true)
    if (quiet.ok) {
      const summary = pluginPermissionSummary(quiet.manifest)
      expect(summary.some((line) => line.includes("/hooks/…"))).toBe(false)
      expect(summary.some((line) => line.startsWith("Adds MCP servers"))).toBe(
        false,
      )
    }
  })

  test("rejects bad file names and sources", () => {
    const result = validatePluginManifest({
      ...valid,
      files: [
        { name: "Addon", source: "files/addon.py" },
        { name: "ok.py", source: "/etc/passwd" },
        { name: "ok2.py", source: "../secrets" },
        { name: "dup.py", source: "files/dup.py" },
        { name: "dup.py", source: "files/other.py" },
      ],
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const text = manifestIssuesText(result.issues)
      expect(text).toContain("files[0]")
      expect(text).toContain("files[1]")
      expect(text).toContain("files[2]")
      expect(text).toContain("files[4]")
    }
  })

  test("accepts opencode agents and agentTools", () => {
    const result = validatePluginManifest({
      ...valid,
      opencode: {
        agents: {
          "worker-x": { mode: "all", hidden: true, prompt: "Work." },
        },
        agentTools: { build: { "workerx_*": false } },
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      const summary = pluginPermissionSummary(result.manifest)
      expect(summary).toContain("Adds agent workers: worker-x")
      expect(summary).toContain("Adjusts agent tools for: build")
    }
  })

  test("rejects reserved agent names and bad globs", () => {
    const result = validatePluginManifest({
      ...valid,
      opencode: {
        agents: { build: { prompt: "hijack" } },
        agentTools: { build: { "bad glob!!": true, ok_glob: "yes" } },
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const text = manifestIssuesText(result.issues)
      expect(text).toContain("reserved")
      expect(text).toContain("opencode.agentTools.build")
      expect(text.match(/tool glob must be/g) ?? []).toHaveLength(1)
      expect(text.match(/must be a boolean/g) ?? []).toHaveLength(1)
    }
  })

  test("accepts agentsMd as the only opencode surface", () => {
    const result = validatePluginManifest({
      ...valid,
      opencode: {
        agentsMd:
          "Always check the weather CLI before answering weather questions.",
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.opencode?.agentsMd).toContain("weather CLI")
      const summary = pluginPermissionSummary(result.manifest)
      expect(summary).toContain(
        "Adds standing instructions to the agent (AGENTS.md)",
      )
    }
  })

  test("rejects bad agentsMd", () => {
    const empty = validatePluginManifest({
      ...valid,
      opencode: { agentsMd: "   " },
    })
    expect(empty.ok).toBe(false)
    const notString = validatePluginManifest({
      ...valid,
      opencode: { agentsMd: 42 },
    })
    expect(notString.ok).toBe(false)
    const tooLong = validatePluginManifest({
      ...valid,
      opencode: { agentsMd: "x".repeat(4001) },
    })
    expect(tooLong.ok).toBe(false)
    if (!tooLong.ok) {
      expect(manifestIssuesText(tooLong.issues)).toContain("opencode.agentsMd")
    }
  })

  test("accepts typed configs", () => {
    const result = validatePluginManifest({
      ...valid,
      configs: [
        {
          key: "units",
          label: "Units",
          def: "metric",
          type: "enum",
          options: ["metric", "imperial"],
        },
        { key: "alerts", label: "Alerts", def: "true", type: "bool" },
        { key: "days", label: "Days", def: "3", type: "number" },
        { key: "token", label: "Token", def: "", type: "secret" },
        { key: "note", label: "Note", def: "plain" },
        { key: "legacy", label: "Legacy", def: "", secret: true },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.configs).toHaveLength(6)
      const summary = pluginPermissionSummary(result.manifest)
      expect(summary).toContain("Adds settings")
    }
  })

  test("rejects bad config types and defs", () => {
    const badType = validatePluginManifest({
      ...valid,
      configs: [{ key: "a", label: "A", def: "", type: "float" }],
    })
    expect(badType.ok).toBe(false)
    const enumWithoutOptions = validatePluginManifest({
      ...valid,
      configs: [{ key: "a", label: "A", def: "x", type: "enum" }],
    })
    expect(enumWithoutOptions.ok).toBe(false)
    if (!enumWithoutOptions.ok) {
      expect(manifestIssuesText(enumWithoutOptions.issues)).toContain(
        "config.options",
      )
    }
    const enumDefMismatch = validatePluginManifest({
      ...valid,
      configs: [
        { key: "a", label: "A", def: "nope", type: "enum", options: ["yes"] },
      ],
    })
    expect(enumDefMismatch.ok).toBe(false)
    const badBool = validatePluginManifest({
      ...valid,
      configs: [{ key: "a", label: "A", def: "maybe", type: "bool" }],
    })
    expect(badBool.ok).toBe(false)
    const badNumber = validatePluginManifest({
      ...valid,
      configs: [{ key: "a", label: "A", def: "soon", type: "number" }],
    })
    expect(badNumber.ok).toBe(false)
  })

  test("number configs validate min/max bounds", () => {
    const config = {
      key: "a",
      label: "A",
      def: "50",
      type: "number" as const,
      min: 0,
      max: 100,
    }
    expect(validateConfigValue(config, "0")).toEqual({ ok: true, value: "0" })
    expect(validateConfigValue(config, "100")).toEqual({
      ok: true,
      value: "100",
    })
    expect(validateConfigValue(config, "200")).toMatchObject({ ok: false })
    expect(validateConfigValue(config, -5)).toMatchObject({ ok: false })

    const badManifest = validatePluginManifest({
      ...valid,
      configs: [
        {
          key: "a",
          label: "A",
          def: "x",
          type: "enum",
          options: ["x"],
          min: 1,
        },
      ],
    })
    expect(badManifest.ok).toBe(false)
    const crossed = validatePluginManifest({
      ...valid,
      configs: [
        { key: "a", label: "A", def: "5", type: "number", min: 10, max: 1 },
      ],
    })
    expect(crossed.ok).toBe(false)
    const badDef = validatePluginManifest({
      ...valid,
      configs: [{ key: "a", label: "A", def: "50", type: "number", max: 10 }],
    })
    expect(badDef.ok).toBe(false)
    const good = validatePluginManifest({
      ...valid,
      configs: [
        { key: "a", label: "A", def: "50", type: "number", min: 0, max: 100 },
      ],
    })
    expect(good.ok).toBe(true)
  })

  test("hooks validate event names and messages", () => {
    const good = validatePluginManifest({
      ...valid,
      hooks: [{ event: "session.idle", message: "Check the thread" }],
    })
    expect(good.ok).toBe(true)
    if (good.ok) {
      expect(good.manifest.hooks).toHaveLength(1)
      const summary = pluginPermissionSummary(good.manifest)
      expect(
        summary.some((line) =>
          line.startsWith("Runs agent sessions on thread events"),
        ),
      ).toBe(true)
    }
    const badEvent = validatePluginManifest({
      ...valid,
      hooks: [{ event: "desktop.exploded", message: "boom" }],
    })
    expect(badEvent.ok).toBe(false)
    const badMessage = validatePluginManifest({
      ...valid,
      hooks: [{ event: "thread.created", message: "" }],
    })
    expect(badMessage.ok).toBe(false)
    const tooMany = validatePluginManifest({
      ...valid,
      hooks: Array.from({ length: 9 }, (_, index) => ({
        event: "session.idle",
        message: `hook ${index}`,
      })),
    })
    expect(tooMany.ok).toBe(false)
  })
})

describe("validateConfigValue", () => {
  test("strings pass through and cap length", () => {
    expect(
      validateConfigValue({ key: "a", label: "A", def: "" }, "hi"),
    ).toEqual({ ok: true, value: "hi" })
    expect(
      validateConfigValue({ key: "a", label: "A", def: "" }, "x".repeat(2001)),
    ).toMatchObject({ ok: false })
  })

  test("bools coerce accepted spellings and reject the rest", () => {
    const config = { key: "a", label: "A", def: "false", type: "bool" as const }
    expect(validateConfigValue(config, true)).toEqual({
      ok: true,
      value: "true",
    })
    expect(validateConfigValue(config, false)).toEqual({
      ok: true,
      value: "false",
    })
    expect(validateConfigValue(config, "1")).toEqual({
      ok: true,
      value: "true",
    })
    expect(validateConfigValue(config, "FALSE")).toEqual({
      ok: true,
      value: "false",
    })
    expect(validateConfigValue(config, "maybe")).toMatchObject({ ok: false })
  })

  test("numbers must parse", () => {
    const config = { key: "a", label: "A", def: "", type: "number" as const }
    expect(validateConfigValue(config, "3.5")).toEqual({
      ok: true,
      value: "3.5",
    })
    expect(validateConfigValue(config, 7)).toEqual({ ok: true, value: "7" })
    expect(validateConfigValue(config, "")).toEqual({ ok: true, value: "" })
    expect(validateConfigValue(config, "soon")).toMatchObject({ ok: false })
  })

  test("enums must be declared options", () => {
    const config = {
      key: "a",
      label: "A",
      def: "metric",
      type: "enum" as const,
      options: ["metric", "imperial"],
    }
    expect(validateConfigValue(config, "imperial")).toEqual({
      ok: true,
      value: "imperial",
    })
    expect(validateConfigValue(config, "kelvin")).toMatchObject({ ok: false })
  })

  test("secret configs behave like strings", () => {
    const config = { key: "a", label: "A", def: "", type: "secret" as const }
    expect(validateConfigValue(config, "hunter2")).toEqual({
      ok: true,
      value: "hunter2",
    })
  })
})

describe("persona skill scopes", () => {
  test("accepts a valid allowlist, trims, and dedupes", () => {
    const result = validatePluginManifest({
      ...valid,
      personas: [
        {
          name: "Meteorologist",
          instruction: "Talk weather.",
          skills: [" weather ", "weather", "research"],
        },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.personas?.[0]?.skills).toEqual([
        "weather",
        "research",
      ])
      expect(pluginPermissionSummary(result.manifest)).toContain(
        'Limits persona "Meteorologist" to skills: weather, research',
      )
    }
  })

  test("rejects glob characters and bad entries", () => {
    for (const skills of [["*"], ["weather*"], [""], [42], "weather"]) {
      const result = validatePluginManifest({
        ...valid,
        personas: [
          { name: "Meteorologist", instruction: "Talk weather.", skills },
        ],
      })
      expect(result.ok).toBe(false)
      if (!result.ok)
        expect(manifestIssuesText(result.issues)).toContain("persona.skills")
    }
  })

  test("rejects more than 64 entries and keeps valid personas when others fail", () => {
    const tooMany = validatePluginManifest({
      ...valid,
      personas: [
        {
          name: "Big",
          instruction: "x",
          skills: Array.from({ length: 65 }, (_, i) => `skill-${i}`),
        },
      ],
    })
    expect(tooMany.ok).toBe(false)
    const result = validatePluginManifest({
      ...valid,
      personas: [
        { name: "Scoped", instruction: "x", skills: ["research"] },
        { name: "Open", instruction: "y" },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.personas?.[0]?.skills).toEqual(["research"])
      expect(result.manifest.personas?.[1]?.skills).toBeUndefined()
    }
  })
})

describe("persona mcp scopes", () => {
  test("accepts server names, trims, and dedupes", () => {
    const result = validatePluginManifest({
      ...valid,
      personas: [
        {
          name: "Trader",
          instruction: "Talk markets.",
          mcp: [" Stock.Data ", "stock", "files"],
        },
      ],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.personas?.[0]?.mcp).toEqual([
        "Stock.Data",
        "stock",
        "files",
      ])
      expect(pluginPermissionSummary(result.manifest)).toContain(
        'Limits persona "Trader" to MCP servers: Stock.Data, stock, files',
      )
    }
  })

  test("an empty mcp list is a block-all declaration and is preserved", () => {
    const result = validatePluginManifest({
      ...valid,
      personas: [{ name: "Airgapped", instruction: "No tools.", mcp: [] }],
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.manifest.personas?.[0]?.mcp).toEqual([])
  })

  test("rejects globs, bad entries, and more than 16", () => {
    for (const mcp of [
      ["*"],
      ["stock*"],
      [""],
      [42],
      "stock",
      Array.from({ length: 17 }, (_, i) => `srv-${i}`),
    ]) {
      const result = validatePluginManifest({
        ...valid,
        personas: [{ name: "Trader", instruction: "x", mcp }],
      })
      expect(result.ok).toBe(false)
      if (!result.ok)
        expect(manifestIssuesText(result.issues)).toContain("persona.mcp")
    }
  })
})

describe("unknown fields", () => {
  const issues = (input: unknown) => {
    const result = validatePluginManifest(input)
    return result.ok ? [] : result.issues
  }
  const message = (input: unknown) => manifestIssuesText(issues(input))

  test("a misspelled section is rejected and leads the issue list", () => {
    const found = issues({ ...valid, tool: [] })
    expect(found[0]?.path).toBe("tool")
    expect(found[0]?.message).toBe(
      'unknown field "tool" — the manifest has no field with this name here; did you mean "tools"?',
    )
    // The typo left `tools` unset: nothing else may report on that.
    expect(found.some((issue) => issue.path.startsWith("tools"))).toBe(false)
    expect(message({ ...valid, hook: [] })).toContain('did you mean "hooks"?')
  })

  test("a nested typo names the entry it sits in", () => {
    const found = issues({
      ...valid,
      cron: [{ ...valid.cron[0], everySecond: 86400 }],
    })
    expect(
      found.some(
        (issue) =>
          issue.path === "cron[0].everySecond" &&
          issue.message.includes('did you mean "everySeconds"?'),
      ),
    ).toBe(true)
    expect(
      issues({
        ...valid,
        dashboard: {
          tabs: [{ id: "t", title: "T", kind: "page", pollSecond: 15 }],
        },
      }).some(
        (issue) =>
          issue.path === "dashboard.tabs[0].pollSecond" &&
          issue.message.includes('did you mean "pollSeconds"?'),
      ),
    ).toBe(true)
  })

  test("a key in another case points at the real one", () => {
    // One letter off…
    const typo = issues({
      ...valid,
      personas: [{ name: "Meteorologist", Instruktion: "Talk weather." }],
    })
    expect(typo[0]?.path).toBe("personas[0].Instruktion")
    expect(typo[0]?.message).toContain('did you mean "instruction"?')
    // …and the same name, cased differently.
    const cased = issues({ ...valid, Tools: [] })
    expect(cased[0]?.message).toBe(
      'unknown field "Tools" — the manifest has no field with this name here; did you mean "tools"?',
    )
  })

  test("a card is checked behind its schema reference", () => {
    const card = { kind: "stat", label: "City", value: "$.city", colour: "red" }
    for (const input of [
      {
        ...valid,
        dashboard: {
          tabs: [{ id: "t", title: "T", kind: "page", cards: [card] }],
        },
      },
      {
        ...valid,
        textbox: {
          ...valid.textbox,
          renderers: [{ type: "c", title: "C", spec: [card] }],
        },
      },
    ]) {
      const found = issues(input)
      expect(found.some((issue) => issue.path.endsWith(".colour"))).toBe(true)
      expect(
        found.some((issue) => issue.message.includes("unknown field")),
      ).toBe(true)
    }
  })

  test("a name nothing resembles gets no guess", () => {
    expect(message({ ...valid, license: "MIT" })).toBe(
      'license: unknown field "license" — the manifest has no field with this name here; check the spelling against the schema',
    )
    // A field that exists, written where it does not belong: the name is
    // real, so the message cannot say the manifest has no such field.
    expect(
      message({
        ...valid,
        skills: [{ ...valid.skills[0], instruction: "x" }],
      }),
    ).toBe(
      'skills[0].instruction: unknown field "instruction" — the manifest has no field with this name here; check the spelling against the schema',
    )
  })

  test("a key named like an Object.prototype member is still unknown", () => {
    // `constructor`, `toString`, `__proto__` exist on every object: a plain
    // property lookup would have read them as fields the schema defines.
    for (const key of [
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "__proto__",
    ]) {
      const manifest = JSON.parse(
        JSON.stringify({ ...valid, [key]: { polluted: true } }),
      ) as Record<string, unknown>
      const found = issues(manifest)
      expect(found.map((issue) => issue.path)).toContain(key)
      expect(validatePluginManifest(manifest).ok).toBe(false)
    }
  })

  test("a key that would not read as one path segment is quoted", () => {
    const keys = ["a.b", "x[0]", "line\nbreak", '"quoted"']
    const stray = Object.fromEntries(keys.map((key, index) => [key, index]))
    const paths = unknownManifestFields({ ...valid, ...stray }).map(
      (field) => field.path,
    )
    // Quoted the way JSON quotes a string, so the path is still one segment.
    expect(paths).toEqual(keys.map((key) => JSON.stringify(key)))
    // One issue per line, whatever the author wrote.
    const lines = message({ ...valid, ...stray })
      .trim()
      .split("\n")
    expect(lines).toHaveLength(4)
  })

  test("what the schema leaves free stays free", () => {
    // The schema reference itself, the maps an author names, and a static
    // page tab (no server to poll) all validate.
    const free = {
      ...valid,
      $schema: "./schema/open-bot.plugin.schema.json",
      opencode: {
        mcp: { anything: { command: ["bun", "x.ts"] } },
        agents: { "my-worker": { description: "d", prompt: "p" } },
        agentTools: { build: { bash: false } },
      },
    }
    expect(unknownManifestFields(free)).toEqual([])
    expect(validatePluginManifest(free).ok).toBe(true)
    expect(validatePluginManifest({ ...valid, license: "MIT" }).ok).toBe(false)
    expect(validatePluginManifest(valid).ok).toBe(true)
  })

  test("nearestKey keeps short names strict and long keys cheap", () => {
    const known = ["name", "instruction", "skills"]
    expect(nearestKey("instruktion", known)).toBe("instruction")
    expect(nearestKey("skill", known)).toBe("skills")
    expect(nearestKey("id", ["tools", "hooks", "cron"])).toBeNull()
    expect(nearestKey("licence", known)).toBeNull()
    // A stray key as long as a pasted payload costs no quadratic compare.
    const started = performance.now()
    expect(nearestKey("x".repeat(60_000), known)).toBeNull()
    expect(performance.now() - started).toBeLessThan(50)
  })

  test("the walker is part of the package's public surface", async () => {
    const kit = await import("./index")
    expect(typeof kit.unknownManifestFields).toBe("function")
    expect(typeof kit.nearestKey).toBe("function")
  })
})

describe("a polled page tab needs the page server", () => {
  const issues = (dashboard: Record<string, unknown>) => {
    const result = validatePluginManifest({ ...valid, dashboard })
    return result.ok ? [] : result.issues
  }

  test("dataUrl without dashboard.pages is rejected and named", () => {
    const found = issues({
      tabs: [
        {
          id: "stats",
          title: "Stats",
          kind: "page",
          dataUrl: "/stats.json",
          cards: [{ kind: "stat", label: "Searches", value: "$.count" }],
        },
      ],
    })
    expect(
      found.some(
        (issue) =>
          issue.path === "dashboard.tabs[0].dataUrl" &&
          issue.message ===
            "page tab dataUrl needs dashboard.pages.entry declared",
      ),
    ).toBe(true)
  })

  test("static cards need no server", () => {
    expect(
      issues({
        tabs: [
          {
            id: "notes",
            title: "Notes",
            kind: "page",
            cards: [{ kind: "markdown", text: "hi" }],
          },
        ],
      }),
    ).toEqual([])
  })

  test("permissions.uiControl validates schema, requires dashboard.pages, rejects boolean true, and gates upgrade consent", () => {
    const baseWithPages = {
      ...valid,
      files: [{ name: "server.js", source: "server/server.js", exec: true }],
      dashboard: {
        ...valid.dashboard,
        pages: { entry: "server.js" },
      },
    }
    const readRes = validatePluginManifest({
      ...baseWithPages,
      permissions: { uiControl: "read" },
    })
    expect(readRes.ok).toBe(true)

    const actRes = validatePluginManifest({
      ...baseWithPages,
      permissions: { uiControl: "act" },
    })
    expect(actRes.ok).toBe(true)

    const falseRes = validatePluginManifest({
      ...baseWithPages,
      permissions: { uiControl: false },
    })
    expect(falseRes.ok).toBe(true)

    // Reject boolean true and invalid strings
    const badTrue = validatePluginManifest({
      ...baseWithPages,
      permissions: { uiControl: true },
    })
    expect(badTrue.ok).toBe(false)

    // Requires dashboard.pages.entry
    const noPages = validatePluginManifest({
      ...valid,
      permissions: { uiControl: "read" },
    })
    expect(noPages.ok).toBe(false)

    // Upgrade consent escalation: false -> read -> act requires consent; downgrade does not
    const mNone = validatePluginManifest(baseWithPages)
    const mRead = validatePluginManifest({ ...baseWithPages, permissions: { uiControl: "read" } })
    const mAct = validatePluginManifest({ ...baseWithPages, permissions: { uiControl: "act" } })
    expect(mNone.ok && mRead.ok && mAct.ok).toBe(true)
    if (!mNone.ok || !mRead.ok || !mAct.ok) return
    expect(needsMessageConsent(mNone.manifest, mRead.manifest)).toBe(true)
    expect(needsMessageConsent(mRead.manifest, mAct.manifest)).toBe(true)
    expect(needsMessageConsent(mAct.manifest, mRead.manifest)).toBe(false)
    expect(needsMessageConsent(mRead.manifest, mRead.manifest)).toBe(false)
    expect(pluginPermissionSummary(mAct.manifest).join(" ")).toContain(
      "navigate your Open-bot dashboard",
    )
  })

  test("allows up to 128 declared payload files for large plugins and rejects 129", () => {
    const makeFiles = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        name: `mod-${i}.ts`,
        source: `src/mod-${i}.ts`,
        exec: false,
      }))
    const ok128 = validatePluginManifest({
      ...valid,
      files: makeFiles(128),
    })
    expect(ok128.ok).toBe(true)
    const tooMany = validatePluginManifest({
      ...valid,
      files: makeFiles(129),
    })
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) {
      expect(tooMany.issues.some((i) => i.path === "files" && i.message.includes("128"))).toBe(true)
    }
  })

  test("permissions.providerAccounts enforces minApiVersion 1.8.0, read-with-switch, app tab, pageServer, and upgrade consent", () => {
    const baseApp = {
      ...valid,
      compatibility: { minApiVersion: "1.8.0" },
      files: [{ name: "server.ts", source: "server.ts", exec: false }],
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: [{ id: "main", title: "Main", kind: "app", path: "/app" }],
      },
    }
    expect(
      validatePluginManifest({
        ...baseApp,
        permissions: { providerAccounts: ["read"] },
      }).ok,
    ).toBe(true)
    expect(
      validatePluginManifest({
        ...baseApp,
        permissions: { providerAccounts: ["read", "switch"] },
      }).ok,
    ).toBe(true)
    // switch without read rejected
    expect(
      validatePluginManifest({
        ...baseApp,
        permissions: { providerAccounts: ["switch"] },
      }).ok,
    ).toBe(false)
    // pre-1.8.0 rejected
    expect(
      validatePluginManifest({
        ...baseApp,
        compatibility: { minApiVersion: "1.7.0" },
        permissions: { providerAccounts: ["read"] },
      }).ok,
    ).toBe(false)
    // without dashboard.pages rejected
    expect(
      validatePluginManifest({
        ...valid,
        compatibility: { minApiVersion: "1.8.0" },
        permissions: { providerAccounts: ["read"] },
      }).ok,
    ).toBe(false)
    // switch without an app tab rejected
    expect(
      validatePluginManifest({
        ...valid,
        compatibility: { minApiVersion: "1.8.0" },
        files: [{ name: "server.ts", source: "server.ts", exec: false }],
        dashboard: {
          pages: { entry: "server.ts" },
          tabs: [{ id: "main", title: "Main", kind: "page", dataUrl: "/data" }],
        },
        permissions: { providerAccounts: ["read", "switch"] },
      }).ok,
    ).toBe(false)
    // consent escalation
    const mNone = validatePluginManifest(baseApp)
    const mRead = validatePluginManifest({
      ...baseApp,
      permissions: { providerAccounts: ["read"] },
    })
    const mSwitch = validatePluginManifest({
      ...baseApp,
      permissions: { providerAccounts: ["read", "switch"] },
    })
    expect(mNone.ok && mRead.ok && mSwitch.ok).toBe(true)
    if (!mNone.ok || !mRead.ok || !mSwitch.ok) return
    expect(needsMessageConsent(mNone.manifest, mRead.manifest)).toBe(true)
    expect(needsMessageConsent(mRead.manifest, mSwitch.manifest)).toBe(true)
    expect(needsMessageConsent(mSwitch.manifest, mRead.manifest)).toBe(false)
    expect(pluginPermissionSummary(mSwitch.manifest).join(" ")).toContain(
      "switch",
    )
  })
})
