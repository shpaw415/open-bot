import { expect, test } from "bun:test"
import {
  DASHBOARD_ACTIONS,
  DASHBOARD_DESTINATIONS,
  dashboardCapabilities,
  type DashboardDestination,
} from "../../../packages/plugin-kit/src/dashboard-actions"
import { splitUrl } from "./back-nav"
import {
  dashboardPage,
  dashboardPair,
  dashboardSettings,
  dashboardUrl,
  dashboardViews,
  verifyDashboardSelection,
} from "./dashboard-navigation"
import type { PluginTab } from "./plugin-tabs"
import { CONFIG_TABS, parseRoute, WORKSPACE_TABS } from "./routes"
import { buildSplitUrl, parseSplit, stripSplit } from "./split"

test("all destinations round-trip and every route, config and workspace tab has a policy", () => {
  expect(dashboardViews).toEqual({
    home: "home",
    apps: "apps",
    help: "help",
    automations: "automations",
    workspace: "tab",
    config: "tab",
    desk: null,
    setup: null,
    admin: null,
    plugin: null,
    "plugin-pending": null,
    "not-found": null,
  })
  expect(Object.keys(dashboardSettings).sort()).toEqual([...CONFIG_TABS].sort())
  for (const tab of CONFIG_TABS) {
    const result = dashboardPage(parseRoute("/config/" + tab, []).route)
    expect(result).toBe(tab === "voice" || tab === "language" ? tab : null)
  }
  expect(
    WORKSPACE_TABS.map((tab) => dashboardPage({ view: "workspace", tab })),
  ).toEqual(["chat", null, "projects", "media"])
  for (const name of DASHBOARD_DESTINATIONS) {
    const path = dashboardUrl(name, [])!
    expect(dashboardPage(parseRoute(path, []).route)).toBe(name)
  }
  for (const path of [
    "/desk",
    "/desktop",
    "/admin",
    "/config",
    "/setup",
    "/unknown",
    "/other:missing",
  ]) {
    expect(dashboardPage(parseRoute(path, []).route)).toBeNull()
  }
  expect(
    dashboardPage(
      parseRoute("/other:missing", [], { awaitingPlugins: true }).route,
    ),
  ).toBeNull()
})

test("aliases, caller paths, special keys and shadowed settings are unavailable", () => {
  const tabs = [
    { key: "config:voice", pluginId: "config", tabId: "voice" },
  ] as PluginTab[]
  expect(dashboardUrl("voice", tabs)).toBeNull()
  for (const bad of [
    "dashboard",
    "/dashboard",
    "/plugins",
    "config/cron",
    "//x",
    "__proto__",
    "constructor",
    "chat?thread=x",
  ]) {
    expect(dashboardUrl(bad as DashboardDestination, [])).toBeNull()
  }
  expect(
    dashboardUrl("chat", [], { destination: "chat", id: "a&split=/admin" }),
  ).toBeNull()
  expect(
    dashboardUrl("media", [], { destination: "chat", id: "abc" }),
  ).toBeNull()
  expect(
    dashboardUrl("automations", [], { destination: "automations", id: "new" }),
  ).toBeNull()
  expect(
    dashboardUrl("projects", [], {
      destination: "projects",
      id: "p",
      child: "/root/../a",
    }),
  ).toBeNull()
})

test("current/beside target the logical window, preserve the peer and never nest or replace Desktop", () => {
  const first = "/a:app?obpath=%2Fmain"
  const second = "/media?album=1"
  const chat = "/chat?thread=ses_x"
  const url = buildSplitUrl(first, second)
  for (const reversed of [false, true]) {
    const source = reversed ? 2 : 1
    const beside = dashboardPair(url, chat, "beside", source, reversed)!
    expect(beside.pane).toBe(2)
    expect(parseSplit(splitUrl(beside.url).search)).toBe(chat)
    expect(stripSplit(beside.url)).toBe(first)
    const current = dashboardPair(url, chat, "current", source, reversed)!
    expect(current.pane).toBe(1)
    expect(current.url).toBe(buildSplitUrl(chat, second))
    expect(
      dashboardPair(url, chat, "beside", reversed ? 1 : 2, reversed),
    ).toEqual(current)
  }
  expect(dashboardPair(first, chat, "beside", 1, false)?.url).toBe(
    buildSplitUrl(first, chat),
  )
  expect(dashboardPair(first, chat, "current", 2, false)).toBeNull()
  expect(dashboardPair("/desk", chat, "beside", 1, false)).toBeNull()
})

test("the action inventory is closed and the discovered methods match the grant", () => {
  const methods = [
    "navigation.open",
    "chat.stt.start",
    "chat.stt.stop",
    "chat.stt.cancel",
    "chat.tts.speak",
    "chat.tts.stop",
    "chat.tts.setAutoRead",
    "chat.composer.insert",
  ]
  expect(dashboardCapabilities(DASHBOARD_ACTIONS)).toEqual(methods)
  expect(dashboardCapabilities([])).toEqual([])
  for (const name of DASHBOARD_DESTINATIONS)
    expect(dashboardCapabilities([`open.${name}`])).toEqual(["navigation.open"])
  expect(dashboardCapabilities(["chat.dictate"])).toEqual(methods.slice(1, 4))
  expect(dashboardCapabilities(["chat.readMessage"])).toEqual(
    methods.slice(4, 6),
  )
  expect(dashboardCapabilities(["chat.autoRead"])).toEqual([methods[6]])
  expect(dashboardCapabilities(["chat.insertDraft"])).toEqual([methods[7]])
})

test("revalidate picker choices with passive sessions, accessible projects and exact album membership", async () => {
  const fetchBefore = globalThis.fetch
  const project = "/home/agent/workspace/p"
  const file = project + "/a b#?&.ts"
  const records: Record<string, unknown> = {
    "/api/opencode/session?passive=1": [
      { id: "t" },
      { id: "child", parentID: "t" },
      { id: "job", title: "cron-run:z" },
    ],
    "/api/projects": {
      projects: [
        { id: "p", path: project },
        { id: "old", archived: true },
      ],
    },
    "/api/projects/p/search": {
      files: [file, "/home/agent/workspace/p2/file.txt", project + "/../a"],
    },
    "/api/media/albums": { albums: [{ id: "a" }] },
    "/api/media/albums/a/items": { album: { id: "a" }, items: [{ id: "i" }] },
    "/api/cron": [{ id: "j", name: "check" }],
  }
  globalThis.fetch = (async (path: string) =>
    Response.json(records[path] ?? {}, {
      status: path in records ? 200 : 404,
    })) as typeof fetch
  try {
    expect(
      await verifyDashboardSelection({ destination: "chat", id: "t" }),
    ).toBe(true)
    for (const id of ["child", "job", "deleted"])
      expect(await verifyDashboardSelection({ destination: "chat", id })).toBe(
        false,
      )
    const choice = { destination: "projects", id: "p", child: file } as const
    expect(await verifyDashboardSelection(choice)).toBe(true)
    const params = new URLSearchParams(
      splitUrl(dashboardUrl("projects", [], choice)!).search,
    )
    expect(params.get("file")).toBe(file)
    expect([...params.keys()]).toEqual(["id", "file"])
    expect(
      await verifyDashboardSelection({
        ...choice,
        child: project + "2/file.txt",
      }),
    ).toBe(false)
    expect(await verifyDashboardSelection({ ...choice, id: "old" })).toBe(false)
    expect(
      await verifyDashboardSelection({ destination: "automations", id: "j" }),
    ).toBe(true)
    const media = { destination: "media", id: "a", child: "i" } as const
    expect(await verifyDashboardSelection(media)).toBe(true)
    records["/api/media/albums/a/items"] = {
      album: { id: "other" },
      items: [{ id: "i" }],
    }
    expect(await verifyDashboardSelection(media)).toBe(false)
    records["/api/projects"] = { projects: [] }
    expect(await verifyDashboardSelection(choice)).toBe(false)
  } finally {
    globalThis.fetch = fetchBefore
  }
})
