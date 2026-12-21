import { expect, test } from "bun:test"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import { type PluginHook, pluginPermissionSummary, validatePluginManifest } from "./manifest"

const modal = { id: "confirm", title: "Confirm", path: "/confirm", dismissible: false }
const command = { id: "open", title: "Open", modal: modal.id }
const options = { icon: "add", color: "#2288ff", position: "bottom-right", draggable: true }
const widget = {
  ...options, id: "quick", title: "Quick", path: "/quick", loading: "lazy",
  width: 48, height: 48, expanded: { width: 320, height: 480 }, transparent: true,
  visibility: { include: ["chat"], exclude: ["settings"], requiresThread: true },
  menu: [{ command: "refresh", icon: "refresh" }], command: command.id,
}
const dashboard = {
  pages: stock.dashboard.pages,
  modals: [modal], floating: [widget],
  commands: [command, { id: "refresh", title: "Refresh", endpoint: "/refresh" }],
  contributions: [{ ...options, slot: "floating.action", command: command.id, visibility: "global" }],
}
const base = { ...stock, textbox: undefined, permissions: { presence: true, modals: true }, dashboard }

test("lifecycle modes and dashboard controls survive validation and appear in consent", () => {
  const hooks: PluginHook[] = [
    { event: "user.login", run: "prompt", message: "welcome" },
    { event: "user.logout", run: "script", script: "cleanup" },
    { event: "user.online", run: "both", script: "check", message: "report" },
    { event: "user.offline", run: "auto", script: "check", message: "report" },
    { event: "plugin.configChanged", endpoint: "/update" },
    { event: "desktop.start", run: "endpoint", endpoint: "/" },
  ]
  const result = validatePluginManifest({ ...base, hooks })
  if (!result.ok) throw new Error(JSON.stringify(result.issues))
  expect(result.manifest.hooks).toEqual(hooks)
  expect(result.manifest.dashboard).toMatchObject(dashboard)
  const summary = pluginPermissionSummary(result.manifest).join(" ")
  for (const term of ["user.logout: desktop script", "plugin.configChanged: plugin server endpoint", "presence", "cannot dismiss", "floating controls"])
    expect(summary).toContain(term)
})

test("rejects incomplete or conflicting hooks and invalid grants", () => {
  for (const hook of [
    { run: "prompt" }, { run: "both", script: "check" }, { run: "auto", message: "report" },
    { run: "script", script: " " }, { run: "script", script: "x".repeat(16001) },
    { run: "endpoint" }, { run: "script", script: "check", endpoint: "/" },
  ]) expect(validatePluginManifest({ ...base, hooks: [{ event: "desktop.stop", ...hook }] }).ok).toBe(false)
  for (const permissions of [{}, { modals: false }, { modals: "true" }, { modals: true, presence: 1 }])
    expect(validatePluginManifest({ ...base, permissions }).ok).toBe(false)
})

test("local paths are required for each server target", () => {
  for (const path of ["relative", "//host", "/../x", "/%2e%2e", "/%252f", "/\\host", "/\n/host"]) {
    expect(new RegExp(schema.$defs.localPath.pattern).test(path)).toBe(false)
    const result = validatePluginManifest({
      ...base, hooks: [{ event: "plugin.enable", endpoint: path }],
      dashboard: { ...dashboard, modals: [{ ...modal, path }], floating: [{ ...widget, path }],
        commands: [command, { id: "refresh", title: "Refresh", endpoint: path }] },
    })
    if (result.ok) throw new Error(path)
    for (const key of ["hooks", "dashboard.commands", "dashboard.modals", "dashboard.floating"])
      expect(result.issues.some(i => i.path.startsWith(key))).toBe(true)
  }
})

test("validates floating options, command references and unique targets", () => {
  for (const patch of [
    { pages: undefined }, { modals: [modal, modal] }, { floating: [widget, widget] },
    { commands: [{ ...command, endpoint: "/" }, dashboard.commands[1]] },
    { commands: [{ ...command, modal: "other" }, dashboard.commands[1]] },
    { contributions: [{ slot: "floating.action", command: "open", visibility: { include: [1] } }] },
    ...[{ menu: [{ command: "other" }] }, { expanded: { width: 12 } }, { position: "left" },
      { loading: "now" }, { visibility: { requiresThread: 1 } }, { visibility: { typo: true } },
    ].map(change => ({ floating: [{ ...widget, ...change }] })),
  ]) expect(validatePluginManifest({ ...base, dashboard: { ...dashboard, ...patch } }).ok).toBe(false)
})

test("floating widgets and actions can start off or follow one public boolean setting", () => {
  const field = { key: "show_orb", label: "Show orb", type: "bool", def: "false" }
  const rule = { setting: field.key, equals: true }
  const validate = (options: object, configs: object[] = [field], slot = "floating.action") =>
    validatePluginManifest({
      ...base, configs,
      dashboard: {
        ...dashboard,
        floating: [{ ...widget, ...options }],
        contributions: [{ slot, command: command.id, ...options }],
      },
    })
  const options = { enabledByDefault: false, enabledWhen: rule }
  const result = validate(options)
  if (!result.ok) throw new Error(JSON.stringify(result.issues))
  expect(result.manifest.dashboard?.floating?.[0]).toMatchObject(options)
  expect(result.manifest.dashboard?.contributions?.[0]).toMatchObject(options)
  expect(validate({ enabledByDefault: false }, []).ok).toBe(true)
  expect(validate({ enabledWhen: { ...rule, equals: false } }).ok).toBe(true)
  for (const bad of [
    { enabledByDefault: "false" }, { enabledWhen: null }, { enabledWhen: {} },
    { enabledWhen: { ...rule, equals: "true" } }, { enabledWhen: { ...rule, extra: true } },
    { enabledWhen: { ...rule, setting: "unknown" } },
  ]) {
    const result = validate(bad)
    if (result.ok) throw new Error(JSON.stringify(bad))
    for (const target of ["floating", "contributions"])
      expect(result.issues.some(i => i.path.startsWith(`dashboard.${target}[0].enabled`))).toBe(true)
  }
  for (const fields of [
    [], [field, field], [{ ...field, secret: true }], [{ ...field, type: "secret" }],
    [{ ...field, type: "string" }], [{ ...field, type: undefined, secret: true }],
  ]) expect(validate(options, fields).ok).toBe(false)
  for (const option of [{ enabledByDefault: false }, { enabledWhen: rule }])
    expect(validate(option, [field], "status.tray").ok).toBe(false)
})
