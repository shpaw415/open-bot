import { expect, test } from "bun:test"
import { validatePluginManifest } from "@open-bot/plugin-kit"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import stock from "../../../../examples/stock-dashboard/open-bot.plugin.json"
import { CapabilitiesPanel } from "../pages/plugins/[id]"

test("listing discloses automatic execution and dashboard interactions without script contents", () => {
  const result = validatePluginManifest({
    ...stock,
    permissions: { presence: true, modals: true },
    hooks: [{ event: "plugin.disable", run: "script", script: "cleanup.sh" }],
    dashboard: {
      ...stock.dashboard,
      modals: [{ id: "welcome", title: "Welcome", path: "/", dismissible: false }],
      commands: [
        ...stock.dashboard.commands,
        { id: "welcome", title: "Welcome", modal: "welcome" },
        { id: "sync", title: "Sync", endpoint: "/sync" },
      ],
      contributions: [{ slot: "floating.action", command: "sync" }],
    },
  })
  if (!result.ok) throw new Error(JSON.stringify(result.issues))
  const html = renderToStaticMarkup(createElement(CapabilitiesPanel, { manifest: result.manifest }))
  expect(html).toContain("plugin.disable: desktop script")
  expect(html).not.toContain("cleanup.sh")
  expect(html).toContain("Dashboard presence")
  expect(html).toContain("cannot dismiss")
  expect(html).toContain("floating controls")
  expect(html).toContain("plugin server endpoints")
  expect(html).toContain("open dialogs")
})

test("discloses dashboard grants, speech recipients, commands and keyboard shortcuts", () => {
  const result = validatePluginManifest({...stock, compatibility:{minApiVersion:"1.7.0"},
    permissions:{dashboardActions:["chat.dictate","open.chat"]},
    dashboard:{...stock.dashboard,nativeCommands:[{id:"chat",action:"open.chat",shortcut:"Alt+Shift+G"}],
      contributions:[{slot:"nav.item",command:"chat"}]}})
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  const html = renderToStaticMarkup(createElement(CapabilitiesPanel,{manifest:result.manifest}))
  for (const word of ["chat.dictate","speech provider","Alt+Shift+G","nav.item"]) expect(html).toContain(word)
})

test("discloses providerAccounts read and switch grants", () => {
  const result = validatePluginManifest({
    ...stock,
    compatibility: { minApiVersion: "1.8.0" },
    permissions: { providerAccounts: ["read", "switch"] },
  })
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  const html = renderToStaticMarkup(
    createElement(CapabilitiesPanel, { manifest: result.manifest }),
  )
  expect(html.toLowerCase()).toContain("account")
  expect(html.toLowerCase()).toContain("switch")
})
