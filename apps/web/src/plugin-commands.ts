import { useEffect, useMemo } from "react"
import {
  type FileHandler,
  KEYBINDING_PATTERN,
  pluginPathOk,
  type ShellContribution,
} from "../../../packages/plugin-kit/src/shell"
import { api } from "./api"
import { overlayDepth } from "./dialog-a11y"
import {
  type CommandTarget,
  pluginActionsOf,
  runTarget,
} from "./plugin-actions"
import type { PluginTab } from "./plugin-tabs"
import type { InstalledPluginInfo } from "./plugin-ui"
import { isDesk } from "./routes"
import type { SearchEntry } from "./search"

export type Command = {
  handlers?: FileHandler[]
  installId?: string
  frameRevision?: string
  id: string
  title: string
  shortcut?: string
  keywords?: string[]
  target: CommandTarget
  slots: ShellContribution["slot"][]
}

function openModal(pluginId: string, id: string, data?: unknown) {
  // Desktop intentionally suppresses Classic plugin surfaces. Avoid creating
  // a hidden server-side request that would appear later on exit.
  if (isDesk(location.pathname)) {
    toast(pluginId, document.querySelector(".desk-root")?.getAttribute("lang") === "fr"
      ? "Ouvrez cette boîte de dialogue en mode classique."
      : "Open this dialog in Classic mode.")
    return
  }
  window.dispatchEvent(new CustomEvent("ob-plugin-open-modal", {
    detail: { pluginId, id, data },
  }))
}

function toast(pluginId: string, message: string) {
  window.dispatchEvent(new CustomEvent("ob-plugin-command-toast", {
    detail: `${pluginId} · ${message.slice(0, 300)}`,
  }))
}

function post<T>(path: string, body: unknown) {
  return api<T>(path, {
    method: "POST",
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
    body: JSON.stringify(body),
  })
}

async function invoke(pluginId: string, id: string, endpoint: string, modals: Set<string>) {
  try {
    const result = await post<{
      modal?: { id: string; data?: unknown }
      button?: unknown
      toast?: { message: string }
    }>(`/api/pages/${pluginId}${endpoint}`, { command: id })
    if (result?.modal && modals.has(result.modal.id))
      openModal(pluginId, result.modal.id, result.modal.data)
    if (typeof result?.toast?.message === "string" && result.toast.message.trim())
      toast(pluginId, result.toast.message)
    const patch = result?.button
    if (patch && typeof patch === "object" && !Array.isArray(patch))
      await post("/api/plugins/interactions", { op: "update", pluginId, id, patch })
  } catch {
    toast(pluginId, "Command failed")
  }
}

// Resolve references inside the owning plugin. Commands reuse the action's
// scope, path and width; a plain app target never gets conversation context.
export function shellRegistry(
  plugins: InstalledPluginInfo[],
  tabs: PluginTab[],
) {
  const actions = pluginActionsOf(plugins, tabs)
  const toolbar = new Map<string, CommandTarget>(actions.map((a) => [a.key, a]))
  const commands: Command[] = []
  for (const plugin of plugins) {
    const dashboard = plugin.manifest.dashboard
    if (!plugin.enabled || !dashboard?.commands) continue
    const { pluginId } = plugin
    const modals = new Set(
      (dashboard.modals ?? [])
        .filter(
          (m) =>
            ("path" in m && pluginPathOk(m.path)) ||
            ("tab" in m &&
              typeof m.tab === "string" &&
              tabs.some((t) => t.key === `${pluginId}:${m.tab}`)),
        )
        .map((m) => m.id),
    )
    for (const [index, cmd] of dashboard.commands.entries()) {
      const { endpoint, modal } = cmd
      if ([cmd.action, cmd.tab, endpoint, modal].filter(v => v !== undefined).length !== 1) continue
      const id = `${pluginId}:${cmd.id}`
      let target: CommandTarget | undefined = actions.find(
        (a) =>
          a.key === `${pluginId}:${cmd.action}` && cmd.action !== undefined,
      )
      if (endpoint !== undefined || modal !== undefined) {
        if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(pluginId)) continue
        if (endpoint !== undefined && (!pluginPathOk(endpoint) || endpoint.includes("#") ||
          endpoint.split("?")[0].split("/").includes("."))) continue
        if (modal !== undefined && !modals.has(modal)) continue
        target = {
          key: `${pluginId}:command:${cmd.id}`,
          pluginId, pluginName: plugin.name, label: cmd.title,
          thread: false, width: null,
          run: endpoint !== undefined ? () => invoke(pluginId, cmd.id, endpoint, modals)
            : () => openModal(pluginId, modal),
        }
      } else if (cmd.tab) {
        const tab = tabs.find(
          (t) => t.kind === "app" && t.key === `${pluginId}:${cmd.tab}`,
        )
        if (!tab) continue
        target = {
          key: `${pluginId}:tab:${cmd.tab}`,
          pluginId,
          pluginName: plugin.name,
          label: cmd.title,
          tabKey: tab.key,
          icon: tab.icon,
          path: null,
          thread: false,
          width: null,
          plainTab: true,
        }
      }
      if (!target) continue
      const shortcut = plugin.shortcuts?.find(
        (s) => s.kind === "keyboard" && s.index === index,
      )?.name
      const slots = (dashboard.contributions ?? [])
        .filter((c) => c.command === cmd.id)
        .map((c) => c.slot)
      commands.push({
        id,
        installId: plugin.id,
        frameRevision: plugin.frameRevision,
        handlers: "run" in target ? undefined : dashboard.fileHandlers?.filter((h) => h.command === cmd.id),
        title: cmd.title,
        keywords: cmd.keywords,
        shortcut,
        target,
        slots,
      })
      if (slots.includes("chat.toolbar"))
        toolbar.set(target.key, { ...target, label: cmd.title })
    }
  }
  return {
    commands,
    toolbar: [...toolbar.values()],
    floating: commands.filter((cmd) => cmd.slots.includes("floating.action")),
    menu: commands.filter((cmd) => cmd.slots.includes("thread.contextMenu")),
  }
}

export function commandEntries(
  commands: Command[],
  thread: string,
  open: (url: string, width: number | null) => void,
): SearchEntry[] {
  return commands
    .filter((cmd) => !cmd.target.thread || thread)
    .map((cmd) => ({
      id: `command:${cmd.id}`,
      group: "apps",
      title: cmd.title,
      hint: [cmd.target.pluginName, cmd.shortcut].filter(Boolean).join(" · "),
      keywords: [cmd.target.pluginId, ...(cmd.keywords ?? [])],
      run: () => runTarget(cmd.target, thread, open),
      shortcut: cmd.shortcut,
    }))
}

export function useShellCommands(
  registry: ReturnType<typeof shellRegistry>,
  thread: string,
  open: (url: string, width: number | null) => void,
) {
  const entries = useMemo(
    () => commandEntries(registry.commands, thread, open),
    [registry, thread, open],
  )
  useEffect(() => {
    if (!entries.length) return
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        !event.altKey ||
        !event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        overlayDepth()
      )
        return
      if (
        event.target instanceof Element &&
        event.target.closest(
          'input,textarea,select,[contenteditable],[role="textbox"],[role="dialog"],[role="menu"],.monaco-editor,.xterm',
        )
      )
        return
      const char = /^[a-z0-9]$/i.test(event.key)
        ? event.key.toUpperCase()
        : event.code.match(/^(?:Digit|Key)([A-Z0-9])$/)?.[1]
      const key = `Alt+Shift+${char}`
      if (!KEYBINDING_PATTERN.test(key)) return
      const entry = entries.find((item) => item.shortcut === key)
      if (!entry?.run) return
      event.preventDefault()
      entry.run()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [entries])
  return entries
}
