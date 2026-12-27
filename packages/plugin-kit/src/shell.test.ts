import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import { pluginPermissionSummary, validatePluginManifest } from "./manifest"

test("stock example declares scoped commands and an optional theme", () => {
  const result = validatePluginManifest(stock)
  if (!result.ok) throw new Error(JSON.stringify(result.issues))
  expect(result.manifest.dashboard?.commands).toEqual(stock.dashboard.commands)
  expect(stock.dashboard.contributions).toEqual(
    result.manifest.dashboard?.contributions ?? [],
  )
  expect(result.manifest.dashboard?.themes).toEqual(stock.dashboard.themes)
  const summary = pluginPermissionSummary(result.manifest).join(" ")
  expect(summary).toContain("keyboard shortcuts")
  expect(summary).toContain("color themes")
  expect(summary).toContain("selected text")
  expect(summary).toContain("review and send")
  expect(summary).toContain("card data")
  expect(summary).toContain("dockable panels")
  expect(stock.dashboard.fileHandlers).toEqual(
    result.manifest.dashboard?.fileHandlers ?? [],
  )
  expect(stock.dashboard.resources).toEqual(
    result.manifest.dashboard?.resources ?? [],
  )
  expect(summary).toContain("files you choose")
  expect(summary).toContain("files you open or send")
})

test("file handlers require standalone commands, distinct extensions and known capabilities", () => {
  const handler = stock.dashboard.fileHandlers[0]
  for (const change of [
    { resources: ["pickFile", "pickFile"] },
    { resources: ["readWorkspace"] },
    { fileHandlers: [handler, handler] },
    ...[
      { command: "notes" },
      { command: "unknown" },
      { mode: "save" },
      { extensions: [] },
      { extensions: [".csv", ".csv"] },
      { extensions: [".CSV"] },
      { extensions: ["*"] },
      { extensions: [".tar.gz"] },
    ].map((patch) => ({ fileHandlers: [{ ...handler, ...patch }] })),
  ]) {
    expect(
      validatePluginManifest({
        ...stock,
        dashboard: { ...stock.dashboard, ...change },
      }).ok,
    ).toBe(false)
  }
})

test("passive surfaces cannot implicitly bind a conversation", () => {
  for (const slot of ["home.widget", "status.tray"]) {
    const result = validatePluginManifest({
      ...stock,
      dashboard: {
        ...stock.dashboard,
        contributions: [{ slot, command: "notes" }],
      },
    })
    if (result.ok) throw new Error("thread-bound widget was accepted")
    expect(
      result.issues.some(
        (issue) => issue.path === "dashboard.contributions[0]",
      ),
    ).toBe(true)
  }
})

test("message, selection, result and assistant capabilities require an owned thread action", () => {
  const renderer = stock.textbox.renderers[0]
  for (const commands of [
    ["missing"],
    ["inventory"],
    ["notes", "notes"],
    "notes",
  ]) {
    expect(
      validatePluginManifest({
        ...stock,
        textbox: { renderers: [{ ...renderer, commands }] },
      }).ok,
    ).toBe(false)
  }
  for (const slot of ["message.actions", "selection.actions"]) {
    expect(
      validatePluginManifest({
        ...stock,
        dashboard: {
          ...stock.dashboard,
          contributions: [{ slot, command: "inventory" }],
        },
      }).ok,
    ).toBe(false)
  }
  const invalid = validatePluginManifest({
    ...stock,
    dashboard: {
      ...stock.dashboard,
      actions: [{ ...stock.dashboard.actions[0], context: [] }],
    },
  })
  if (invalid.ok) throw new Error("missing thread context accepted")
  expect(
    invalid.issues.some((issue) => issue.path.endsWith(".agentRequests")),
  ).toBe(true)
})

test("rejects ambiguous commands, invalid targets, duplicate slots and unreadable themes", () => {
  const { commands, contributions, themes } = stock.dashboard
  for (const change of [
    { commands: [...commands, commands[0]] },
    { commands: [{ ...commands[0], tab: "stock" }, commands[1]] },
    { commands: [commands[0], { ...commands[1], tab: "summary" }] },
    { commands: [{ ...commands[0], action: "missing" }, commands[1]] },
    { commands: [{ ...commands[0], shortcut: "Ctrl+K" }, commands[1]] },
    { contributions: [...contributions, contributions[0]] },
    { contributions: [{ slot: "chat.toolbar", command: "missing" }] },
    {
      themes: [
        {
          ...themes[0],
          dark: { ...themes[0].dark, text: themes[0].dark.background },
        },
      ],
    },
    {
      themes: [{ ...themes[0], light: { ...themes[0].light, border: "red" } }],
    },
  ])
    expect(
      validatePluginManifest({
        ...stock,
        dashboard: { ...stock.dashboard, ...change },
      }).ok,
    ).toBe(false)
})

test("app tab extensions validate distinct lowercase extensions, formats, and MIME types and reject non-app tabs", () => {
  const validTokens = [
    ".pdf",
    ".md",
    "url",
    "url:https",
    "url:mailto",
    "base64",
    "base64:image",
    "data-url",
    "json",
    "jwt",
    "image/*",
    "application/pdf",
    "image/svg+xml",
  ]
  const withExt = validatePluginManifest({
    ...stock,
    dashboard: {
      ...stock.dashboard,
      tabs: [
        { ...stock.dashboard.tabs[0], extensions: validTokens },
        stock.dashboard.tabs[1],
      ],
    },
  })
  if (!withExt.ok) throw new Error(JSON.stringify(withExt.issues))
  expect(withExt.manifest.dashboard?.tabs?.[0]?.extensions).toEqual(validTokens)
  expect(pluginPermissionSummary(withExt.manifest).join(" ")).toContain(
    "file extension and format handlers",
  )

  for (const badTabs of [
    // Empty extensions list
    [{ ...stock.dashboard.tabs[0], extensions: [] }],
    // Duplicate entries
    [{ ...stock.dashboard.tabs[0], extensions: [".pdf", ".pdf"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["url", "url"] }],
    // Uppercase / compound dot / unscoped wildcard / full URL / whitespace / leading slash
    [{ ...stock.dashboard.tabs[0], extensions: [".PDF"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["URL"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["Base64"] }],
    [{ ...stock.dashboard.tabs[0], extensions: [".tar.gz"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["*"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["*/*"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["https://example.com"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["foo bar"] }],
    [{ ...stock.dashboard.tabs[0], extensions: ["/etc/passwd"] }],
    // Over max (33)
    [
      {
        ...stock.dashboard.tabs[0],
        extensions: Array.from({ length: 33 }, (_, i) => `.e${i}`),
      },
    ],
    // Not allowed on page tab
    [stock.dashboard.tabs[0], { ...stock.dashboard.tabs[1], extensions: [".csv"] }],
    // Not allowed on iframe tab
    [
      {
        id: "ext",
        title: "External",
        kind: "iframe",
        url: "https://example.com",
        extensions: ["url"],
      },
    ],
  ]) {
    const res = validatePluginManifest({
      ...stock,
      dashboard: { ...stock.dashboard, tabs: badTabs },
    })
    expect(res.ok).toBe(false)
  }
})

test("dashboard.modals[].tab requires API 1.9.0, enforces XOR with path, and blocks dismissible: false on page/iframe tabs", () => {
  const appTabId = stock.dashboard.tabs[0]!.id
  const pageTabId = stock.dashboard.tabs[1]!.id
  const baseWithTabs = {
    ...stock,
    compatibility: { minApiVersion: "1.9.0" },
    permissions: { modals: true },
    dashboard: {
      ...stock.dashboard,
      tabs: [
        ...stock.dashboard.tabs,
        {
          id: "ext",
          title: "External",
          kind: "iframe",
          url: "https://example.com/embed",
        },
      ],
    },
  }

  // Valid tab-backed modals for app, page, and iframe tabs
  const validModals = validatePluginManifest({
    ...baseWithTabs,
    dashboard: {
      ...baseWithTabs.dashboard,
      modals: [
        { id: "app-modal", title: "App modal", tab: appTabId, dismissible: false },
        { id: "page-modal", title: "Page modal", tab: pageTabId },
        { id: "iframe-modal", title: "Iframe modal", tab: "ext" },
      ],
    },
  })
  expect(validModals.ok).toBe(true)

  // Works without dashboard.pages.entry when targeting a page or iframe tab
  const serverless = validatePluginManifest({
    id: "cards-only",
    name: "Cards Only",
    version: "1.0.0",
    description: "Serverless tab modal",
    author: "open-bot",
    repo: "shpaw415/open-bot",
    category: "utilities",
    compatibility: { minApiVersion: "1.9.0" },
    permissions: { modals: true },
    dashboard: {
      tabs: [
        {
          id: "summary",
          title: "Summary",
          kind: "page",
          cards: [{ kind: "stat", label: "Count", value: "42" }],
        },
      ],
      modals: [{ id: "summary-modal", title: "Summary", tab: "summary" }],
      commands: [{ id: "open-summary", title: "Open Summary", modal: "summary-modal" }],
    },
  })
  expect(serverless.ok).toBe(true)

  // Pre-1.9.0 rejected
  const tooOld = validatePluginManifest({
    ...baseWithTabs,
    compatibility: { minApiVersion: "1.8.0" },
    dashboard: {
      ...baseWithTabs.dashboard,
      modals: [{ id: "m1", title: "Modal", tab: appTabId }],
    },
  })
  expect(tooOld.ok).toBe(false)
  if (!tooOld.ok) {
    expect(tooOld.issues.some((i) => i.path === "compatibility.minApiVersion")).toBe(true)
  }

  // Both path and tab rejected, neither rejected, unknown tab rejected
  for (const modal of [
    { id: "m1", title: "Both", path: "/x", tab: appTabId },
    { id: "m2", title: "Neither" },
    { id: "m3", title: "Unknown", tab: "missing" },
    { id: "m4", title: "Page stuck", tab: pageTabId, dismissible: false },
    { id: "m5", title: "Iframe stuck", tab: "ext", dismissible: false },
  ]) {
    const res = validatePluginManifest({
      ...baseWithTabs,
      dashboard: { ...baseWithTabs.dashboard, modals: [modal] },
    })
    expect(res.ok).toBe(false)
  }
})
