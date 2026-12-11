import Button from "@shpaw415/mui-lite/Button"
import { AppTileIcon } from "./icons"
import { pluginPanelUrl } from "./plugin-panel"
import type { PluginTab } from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"
import Stack from "./stack"

/**
 * The action buttons plugins add to the chat (`dashboard.actions`): each
 * opens one of the plugin's app pages in the split screen, beside the
 * conversation. An action that asked for thread context needs a conversation
 * to be open — without one its button waits, disabled — and the pane then
 * follows the conversation (plugin-panel.ts).
 */

export type PluginAction = {
  key: string
  pluginId: string
  pluginName: string
  label: string
  icon?: string
  /** The app tab the pane renders. */
  tabKey: string
  /** Another page of that tab to render; null for the tab's own. */
  path: string | null
  /** The action is told about the open conversation. */
  thread: boolean
  /** The share of the window the pane asks for; null for the default. */
  width: number | null
}

export function pluginActionsOf(
  plugins: InstalledPluginInfo[],
  tabs: PluginTab[],
): PluginAction[] {
  const out: PluginAction[] = []
  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    for (const action of plugin.manifest.dashboard?.actions ?? []) {
      // Only an action whose tab is a page the pane can render.
      if (
        !tabs.some(
          (tab) =>
            tab.key === `${plugin.pluginId}:${action.tab}` &&
            tab.kind === "app",
        )
      ) {
        continue
      }
      const width =
        typeof action.width === "number" &&
        Number.isFinite(action.width) &&
        action.width >= 0.25 &&
        action.width <= 0.75
          ? action.width
          : null
      out.push({
        key: `${plugin.pluginId}:${action.id}`,
        pluginId: plugin.pluginId,
        pluginName: plugin.name || plugin.pluginId,
        label: action.label,
        icon: action.icon,
        tabKey: `${plugin.pluginId}:${action.tab}`,
        path: action.path || null,
        thread: Boolean(action.context?.includes("thread")),
        width,
      })
    }
  }
  return out
}

/** The URL of the pane an action opens for the conversation `threadId`. */
export function pluginActionUrl(
  action: PluginAction,
  threadId: string,
): string {
  return pluginPanelUrl(action.tabKey, {
    path: action.path,
    actionId: action.key.split(":").slice(1).join(":"),
    threadId: action.thread ? threadId : null,
  })
}

export function PluginActionRow({
  actions,
  threadId,
  onOpen,
}: {
  actions: PluginAction[]
  /** The conversation open in this chat ("" for the blank composer). */
  threadId: string
  onOpen: (url: string, width: number | null) => void
}) {
  if (actions.length === 0) return null
  return (
    <Stack
      direction="row"
      spacing={0.75}
      className="ob-plugin-actions"
      role="toolbar"
      aria-label="Actions des extensions"
      sx={{
        flexShrink: 0,
        overflowX: "auto",
        pb: 0.25,
        "& > *": { flexShrink: 0 },
      }}
    >
      {actions.map((action) => {
        const waiting = action.thread && !threadId
        return (
          <Button
            key={action.key}
            size="small"
            variant="outlined"
            color="primary"
            disabled={waiting}
            title={
              waiting
                ? "Ouvrez une conversation pour utiliser cette action"
                : `${action.pluginName} — ${action.label}`
            }
            startIcon={
              action.icon ? (
                <AppTileIcon icon={action.icon} name={action.label} size={15} />
              ) : undefined
            }
            onClick={() =>
              onOpen(pluginActionUrl(action, threadId), action.width)
            }
          >
            {action.label}
          </Button>
        )
      })}
    </Stack>
  )
}
