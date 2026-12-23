import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import {
  DASHBOARD_ACTIONS,
  DASHBOARD_DESTINATIONS,
  dashboardCapabilities,
  parseDashboardRequest,
} from "./dashboard-actions"
import {
  needsMessageConsent,
  pluginPermissionSummary,
  validatePluginManifest,
} from "./manifest"
import { SHELL_SLOTS } from "./shell"

const dashboard = {
  pages: stock.dashboard.pages,
  tabs: stock.dashboard.tabs,
  nativeCommands: [
    { id: "talk", action: "chat.dictate" },
    { id: "read", action: "chat.readMessage" },
    { id: "jump", action: "open.chat", shortcut: "Alt+Shift+J" },
  ],
  contributions: [
    { slot: "chat.composer.actions", command: "talk" },
    { slot: "chat.message.controls", command: "read" },
    { slot: "page.actions", command: "jump", page: "media" },
    { slot: "nav.item", command: "jump" },
  ],
}
const base = {
  ...stock,
  textbox: undefined,
  compatibility: { minApiVersion: "1.7.0" },
  dashboard,
  permissions: {
    dashboardActions: ["chat.dictate", "chat.readMessage", "open.chat"],
  },
}

test("dashboard contract matches the schema, preserves prior manifests and requires escalation review", () => {
  const top = schema.properties
  expect(top.permissions.properties.dashboardActions.items.enum).toEqual([
    ...DASHBOARD_ACTIONS,
  ])
  expect(
    top.dashboard.properties.nativeCommands.items.properties.action.enum,
  ).toEqual(DASHBOARD_ACTIONS.filter((a) => a !== "chat.insertDraft"))
  expect(
    top.dashboard.properties.contributions.items.properties.slot.enum,
  ).toEqual([...SHELL_SLOTS])
  const original = validatePluginManifest(stock)
  if (!original.ok) throw Error(JSON.stringify(original.issues))
  expect(original.manifest.permissions).not.toHaveProperty("dashboardActions")
  expect(original.manifest.dashboard).not.toHaveProperty("nativeCommands")
  const result = validatePluginManifest(base)
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  const { manifest } = result
  expect<unknown>(manifest.dashboard?.nativeCommands).toEqual(
    dashboard.nativeCommands,
  )
  const larger = {
    ...manifest,
    permissions: {
      ...manifest.permissions,
      dashboardActions: [...DASHBOARD_ACTIONS],
    },
  }
  expect(needsMessageConsent(undefined, manifest)).toBe(true)
  expect(needsMessageConsent(manifest, larger)).toBe(true)
  expect(needsMessageConsent(larger, manifest)).toBe(false)
  expect(needsMessageConsent(larger, larger)).toBe(false)
  expect(pluginPermissionSummary(larger).join(" ")).toMatch(
    /chat.dictate.*speech provider.*draft/,
  )
  expect(dashboardCapabilities(["chat.readMessage"])).toEqual([
    "chat.tts.speak",
    "chat.tts.stop",
  ])
})

test("native controls reject mismatched targets, unknown fields, pre-1.6 hosts and privilege jumps", () => {
  for (const change of [
    { compatibility: undefined },
    { compatibility: { minApiVersion: "1.6.0" } },
    ...[
      null,
      [],
      ["open.admin"],
      ["open.chat"],
      ["open.chat", "open.chat"],
      "open.chat",
    ].map((dashboardActions) => ({ permissions: { dashboardActions } })),
    ...[
      { pages: undefined },
      { tabs: [] },
      { nativeCommands: [] },
      {
        nativeCommands: [
          ...dashboard.nativeCommands,
          dashboard.nativeCommands[0],
        ],
      },
      {
        commands: [
          { id: "talk", title: "Other", tab: stock.dashboard.tabs[0]!.id },
        ],
      },
      {
        nativeCommands: [
          ...dashboard.nativeCommands,
          { id: "bad", action: "chat.dictate", shortcut: "Alt+Shift+G" },
        ],
      },
      {
        nativeCommands: [
          ...dashboard.nativeCommands,
          { id: "bad", action: "open.chat", path: "/admin" },
        ],
      },
      {
        nativeCommands: [
          ...dashboard.nativeCommands,
          { id: "bad", action: "open.media" },
        ],
      },
      {
        fileHandlers: [{ command: "jump", extensions: [".txt"], mode: "send" }],
      },
      ...[
        { slot: "chat.toolbar", command: "talk" },
        { slot: "floating.action", command: "jump" },
        { slot: "chat.message.controls", command: "jump" },
        { slot: "page.actions", command: "jump" },
        { slot: "page.actions", command: "jump", page: "voice" },
        { slot: "nav.item", command: "jump", page: "home" },
        { slot: "status.tray", command: "read" },
        { slot: "chat.message.controls", command: "read", path: "/" },
      ].map((c) => ({ contributions: [c] })),
    ].map((change) => ({ dashboard: { ...dashboard, ...change } })),
  ])
    expect(validatePluginManifest({ ...base, ...change }).ok).toBe(false)
})

test("frame requests have closed payloads and no caller-supplied identities or routes", () => {
  for (const destination of DASHBOARD_DESTINATIONS) {
    const action = "open." + destination
    expect<unknown>(
      parseDashboardRequest({ action, target: "beside" }),
    ).toEqual({ action, target: "beside" })
    expect<unknown>(
      parseDashboardRequest({ action, target: "/chat" }),
    ).toBeNull()
    expect<unknown>(
      parseDashboardRequest({ action, thread: "secret" }),
    ).toBeNull()
  }
  for (const r of [
    { action: "chat.dictate" },
    { action: "chat.dictate", op: "cancel", handle: "abc-1" },
    { action: "chat.readMessage", op: "stop", handle: "xyz" },
    { action: "open.media", pick: true },
    { action: "chat.readMessage", target: "latestReply" },
    { action: "chat.readMessage", target: "pick" },
    { action: "chat.autoRead", enabled: false },
    { action: "chat.insertDraft", text: "a".repeat(4000) },
  ])
    expect<unknown>(parseDashboardRequest(r)).toEqual(r)
  for (const r of [
    null,
    [],
    {},
    Object.create({ action: "open.home" }),
    { action: "open.voice", pick: true },
    { action: "open.admin" },
    { action: "open.chat", force: true },
    { action: "chat.dictate", handle: "x" },
    { action: "chat.dictate", op: "stop" },
    { action: "chat.readMessage", op: "cancel", handle: "x" },
    { action: "chat.readMessage", target: "any" },
    { action: "chat.autoRead", enabled: 1 },
    { action: "chat.insertDraft", text: "" },
    { action: "chat.insertDraft", text: "x".repeat(4001) },
    { action: "chat.insertDraft", text: "test", send: true },
  ])
    expect<unknown>(parseDashboardRequest(r)).toBeNull()
})
