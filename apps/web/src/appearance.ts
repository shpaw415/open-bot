import { isBlockedDashboardRoute } from "@open-bot/nav-dom/routes"
import {
  type AppearanceSelection,
  type AppearanceStyles,
  appearanceLists,
  type StyleSlot,
  styleSlots,
  validateAppearance,
} from "../../../packages/plugin-kit/src/appearance"
import { pluginThemes } from "./plugin-theme"
import type { InstalledPluginInfo } from "./plugin-ui"

export function appearanceCatalog(plugins: InstalledPluginInfo[]) {
  const available = plugins.filter((p) => p.enabled && !p.packReleased)
  const providers = available.flatMap((p) => {
    const dashboard = p.manifest.dashboard
    const styles = dashboard?.appearance
    return styles && !validateAppearance(styles, dashboard.themes).length
      ? [{ provider: p.pluginId, name: p.name, styles }]
      : []
  })
  const themes = pluginThemes(available)
  function list<K extends StyleSlot>(slot: K) {
    return providers.flatMap(({ provider, name, styles }) =>
      (styles[appearanceLists[slot]] ?? []).map((style) => ({
        key: `${provider}:${style.id}`,
        label: `${style.name} · ${name}`,
        style,
      })),
    )
  }
  const packs = providers.flatMap(({ provider, name, styles }) =>
    (styles.packs ?? []).map((pack) => ({
      key: `${provider}:${pack.id}`,
      label: pack.name === name ? name : `${pack.name} · ${name}`,
      provider,
      pack,
    })),
  )
  function resolve(selection: AppearanceSelection) {
    const styles: AppearanceStyles = {}
    for (const slot of styleSlots) {
      if (!selection[slot]) continue
      const chosen = list(slot).find((item) => item.key === selection[slot])
      if (chosen) Object.assign(styles, { [slot]: chosen.style })
    }
    return {
      styles,
      theme: themes.find((item) => item.key === selection.theme)?.theme,
    }
  }
  return { list, packs, themes, resolve }
}

export function appearanceSuspended(primary: string, secondary: string | null) {
  return (
    isBlockedDashboardRoute(primary) ||
    (!!secondary && isBlockedDashboardRoute(secondary))
  )
}
