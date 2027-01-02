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

test("the installed table names the pack state of an install and leaves removal to the released one", async () => {
  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  globalThis.WebSocket = class extends EventTarget {
    close() {}
  } as unknown as typeof WebSocket

  window.history.replaceState({}, "", "/config/plugins?tab=installed")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)

  const install = (over: Record<string, unknown>) => ({
    id: `inst-${String(over.pluginId)}`,
    pluginId: "plugin",
    name: "Plugin",
    version: "1.0.0",
    description: "",
    author: "open-bot",
    repo: "shpaw415/weather-pro",
    enabled: false,
    source: "marketplace",
    permissions: [],
    manifest: {},
    ...over,
  })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith("/api/plugins/installed")) {
      return Response.json({
        plugins: [
          install({
            pluginId: "mine",
            name: "Mine",
            description: "Weather forecasts",
            permissions: ["Adds vault keys: weather-api-key"],
            setupCommands: ["weather setup"],
            warnings: ["Requires setup"],
            readme: "Weather guide",
          }),
          // A pack provides this one.
          install({
            pluginId: "held",
            name: "Held",
            enabled: true,
            managed: true,
          }),
          // A removed pack left this one behind.
          install({
            pluginId: "released",
            name: "Released",
            packReleased: true,
          }),
        ],
        configured: false,
        policy: "manual",
      })
    }
    return Response.json({ configured: false, set: false, hint: null })
  }) as typeof fetch

  const labelled = (label: string) =>
    Array.from(host.querySelectorAll("button")).find(
      (button) => button.getAttribute("aria-label") === label,
    )
  // The switch is a checkbox input under its span.
  const toggle = (label: string) =>
    Array.from(host.querySelectorAll("input")).find(
      (input) => input.getAttribute("aria-label") === label,
    )
  try {
    await act(async () =>
      root.render(
        <PluginsProvider active identity="pack-member">
          <Plugins isAdmin={false} language="fr" />
        </PluginsProvider>,
      ),
    )
    await flush()

    // Each state is named on its row, and an ordinary install is not.
    expect(host.textContent).toContain("Pack d’équipe")
    expect(host.textContent).toContain("Pack retiré")

    // Each install expands below its own controls, across the entire table.
    const mine = labelled("Détails – Mine")
    const held = labelled("Détails – Held")
    if (!mine || !held) throw new Error("Missing plugin details buttons")
    expect(mine.getAttribute("aria-expanded")).toBe("false")
    await act(async () => mine.click())
    const row = mine.closest("tr")
    const details = document.getElementById(
      mine.getAttribute("aria-controls") ?? "",
    )
    if (!details) throw new Error("Missing expanded plugin details")
    expect(row?.nextElementSibling).toBe(details.closest("tr"))
    expect(details.closest("td")?.colSpan).toBe(5)
    expect(details.textContent).toContain("Weather forecasts")
    expect(details.textContent).toContain("Adds vault keys: weather-api-key")
    expect(details.textContent).toContain("Requires setup")
    expect(details.querySelector("pre")?.textContent).toContain("weather setup")
    expect(details.querySelector("details")?.textContent).toContain(
      "Weather guide",
    )
    expect(toggle("Activer Mine")?.closest("tr")).toBe(row)
    await act(async () => held.click())
    expect(mine.getAttribute("aria-expanded")).toBe("true")
    expect(held.getAttribute("aria-controls")).not.toBe(
      mine.getAttribute("aria-controls"),
    )
    await act(async () => mine.click())
    expect(details.isConnected).toBe(false)
    expect(held.getAttribute("aria-expanded")).toBe("true")

    // Removing: the pack's while it provides the install, this account's
    // once the pack is gone.
    expect(labelled("Supprimer Mine")?.disabled).toBe(false)
    expect(labelled("Supprimer Held")?.disabled).toBe(true)
    expect(labelled("Supprimer Released")?.disabled).toBe(false)

    // Switching on and off, re-installing: neither pack install is this
    // account's to change.
    expect(toggle("Activer Mine")?.disabled).toBe(false)
    expect(toggle("Désactiver Held")?.disabled).toBe(true)
    expect(toggle("Activer Released")?.disabled).toBe(true)
    expect(labelled("Réinstaller Mine")?.disabled).toBe(false)
    expect(labelled("Réinstaller Held")?.disabled).toBe(true)
    expect(labelled("Réinstaller Released")?.disabled).toBe(true)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.history.replaceState({}, "", "/")
    globalThis.WebSocket = originalWs
    globalThis.fetch = originalFetch
  }
})
