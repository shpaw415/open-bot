import { describe, expect, test } from "bun:test"
import { DashboardTextProvider } from "./dashboard-language"
import { renderToStaticMarkup } from "react-dom/server"
import {
  PluginAppsView,
  type PluginsViewStatus,
  type PluginTab,
} from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"

function installedPlugin(
  overrides: Partial<InstalledPluginInfo> = {},
): InstalledPluginInfo {
  return {
    id: "inst-stock",
    pluginId: "stock",
    version: "1.0.0",
    name: "Stock",
    description: "Inventory",
    author: "open-bot",
    repo: "shpaw415/stock",
    enabled: true,
    permissions: [],
    manifest: {},
    readme: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function tab(id: string): PluginTab {
  return {
    key: `stock:${id}`,
    pluginId: "stock",
    pluginName: "Stock",
    tabId: id,
    title: id,
    kind: "page",
  }
}

const ready: PluginsViewStatus = {
  status: "ready",
  error: "",
  refreshing: false,
  refresh: () => Promise.resolve(),
}

const errorStatus: PluginsViewStatus = {
  status: "error",
  error: "network down",
  refreshing: false,
  refresh: () => Promise.resolve(),
}

describe("PluginAppsView — render", () => {
  test("first load renders skeletons, not a fake empty state", () => {
    const html = renderToStaticMarkup(
      <PluginAppsView
        tabs={[]}
        status={{ ...ready, status: "loading" }}
        selectedKey=""
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(html).toContain("ob-skeleton")
    expect(html).toContain("Loading apps")
  })

  test("first-load error offers Retry and never reads as 'no apps'", () => {
    const html = renderToStaticMarkup(
      <PluginAppsView
        tabs={[]}
        status={errorStatus}
        selectedKey=""
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(html).toContain("Retry")
    expect(html).toContain("network down")
    expect(html).not.toContain("Aucune application pour l’instant")
  })

  test("French app failures localize the heading and recovery action, retaining diagnostics", () => {
    for (const tabs of [[], [tab("grid")]]) {
      const html = renderToStaticMarkup(
        <DashboardTextProvider base="fr">
          <PluginAppsView
            tabs={tabs}
            status={errorStatus}
            selectedKey=""
            onOpen={() => {}}
            onClose={() => {}}
            onAddPlugin={() => {}}
            onManagePlugins={() => {}}
          />
        </DashboardTextProvider>,
      )
      if (!tabs.length) expect(html).toContain("Impossible de charger les applications")
      expect(html).toContain("Réessayer")
      expect(html).toContain("network down")
      expect(html).not.toContain("Retry")
    }
  })

  test("an error after tabs loaded keeps the app list on screen", () => {
    const html = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("grid")]}
        status={errorStatus}
        selectedKey=""
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    // The last good tabs stay usable…
    expect(html).toContain("grid")
    // …and the failure is a quiet banner with a retry, not a replacement.
    expect(html).toContain("network down")
    expect(html).toContain("Retry")
    expect(html).not.toContain("Apps could not load")
  })

  test("an empty ready state is a real empty, not an error", () => {
    const html = renderToStaticMarkup(
      <PluginAppsView
        tabs={[]}
        status={ready}
        selectedKey=""
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(html).toContain("Aucune application pour l’instant")
    expect(html).toContain("Ajouter une application")
    expect(html).toContain("Gérer les extensions")
    expect(html).not.toContain("Retry")
  })

  test("the apps filter is a native field with a visible placeholder", () => {
    // mui-lite hides ::placeholder globally (its floating-label animation
    // keys off :placeholder-shown), so the filter must be the same native
    // control as the threads filter: real placeholder attribute + label.
    const html = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("grid")]}
        status={ready}
        selectedKey=""
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(html).toContain('placeholder="Filtrer les applications"')
    expect(html).toContain('aria-label="Filtrer les applications"')
    expect(html).toContain('type="search"')
    // Add/manage are reachable with apps installed, not only in the empty
    // state (second audit R10).
    expect(html).toContain("Ajouter une application")
    expect(html).toContain("Gérer les extensions")
  })
})

describe("PluginAppsView — selection lives in the route (V03)", () => {
  // The view is interactive; a static render of the desktop layout must at
  // least show the selection coming from selectedKey: an open app fills
  // the pane under its header, no selection shows the launcher grid.
  // Click-through (onOpen/onClose) is exercised by the shell wiring; here
  // the route contract is what matters.
  test("desktop: the route-selected tab fills the pane under its header", () => {
    const html = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("grid"), tab("leads")]}
        status={ready}
        selectedKey="stock:leads"
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    // the selected app's pane renders (and only that one)
    expect(html).toContain(">leads</h1>")
    expect(html).not.toContain(">grid</h1>")
    // full-bleed: the launcher is gone, the way back and the favorite
    // toggle ride OpenAppHeader instead of a side list
    expect(html).not.toContain("ob-app-grid")
    expect(html).toContain('aria-label="Retour aux applications"')
    expect(html).toContain("Ajouter « leads » aux favoris")
  })

  test("desktop: no selection (the /apps route) shows the launcher, opens nothing", () => {
    const html = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("grid"), tab("leads")]}
        status={ready}
        selectedKey=""
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    // both apps are offered as tiles in the one all-apps grid…
    expect(html).toContain("ob-app-grid")
    expect(html).toContain(">Toutes les applications</h2>")
    expect(html).toContain("Ajouter « grid » aux favoris")
    expect(html).toContain("Ajouter « leads » aux favoris")
    // …and no app pane is silently opened (the old first-app contract)
    expect(html).not.toContain(">grid</h1>")
    expect(html).not.toContain(">leads</h1>")
  })

  test("desktop: open app header shows config button only when plugin has settings", () => {
    const plain = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("leads")]}
        plugins={[installedPlugin()]}
        status={ready}
        selectedKey="stock:leads"
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(plain).not.toContain("Configurer « Stock »")

    const configurable = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("leads")]}
        plugins={[
          installedPlugin({
            manifest: {
              configs: [{ key: "currency", label: "Currency", def: "CAD" }],
            },
          }),
        ]}
        status={ready}
        selectedKey="stock:leads"
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(configurable).toContain('aria-label="Configurer « Stock »"')

    const withVault = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("leads")]}
        plugins={[
          installedPlugin({
            manifest: { permissions: { vaultRead: ["openai"] } },
          }),
        ]}
        status={ready}
        selectedKey="stock:leads"
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(withVault).toContain('aria-label="Configurer « Stock »"')

    const withPublic = renderToStaticMarkup(
      <PluginAppsView
        tabs={[tab("leads")]}
        plugins={[
          installedPlugin({
            manifest: {
              dashboard: { pages: { entry: "server.ts", public: true } },
            },
          }),
        ]}
        status={ready}
        selectedKey="stock:leads"
        onOpen={() => {}}
        onClose={() => {}}
        onAddPlugin={() => {}}
        onManagePlugins={() => {}}
      />,
    )
    expect(withPublic).toContain('aria-label="Configurer « Stock »"')
  })
})
