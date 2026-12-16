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
