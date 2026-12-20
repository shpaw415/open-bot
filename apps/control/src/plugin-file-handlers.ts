import type { Db } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { pageServerByToken } from "./plugin-pages"

export const PLUGIN_FILE_HANDLERS_PATH = "/api/plugins/file-handlers"

export type FileHandlerEntry = {
  pluginId: string
  /** The choice name the account's file defaults use: `<pluginId>:<command>`. */
  id: string
  /** The app command's title, what the "Open with…" chooser shows. */
  label: string
  command: string
  mode: "open" | "send"
  extensions: string[]
}

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  })

export function isPluginFileHandlersPath(pathname: string): boolean {
  return pathname === PLUGIN_FILE_HANDLERS_PATH
}

// `csv`, `.csv` and `.CSV` name the same key; anything else matches nothing.
function normalizedExtension(raw: string): string {
  const ext = raw.trim().toLowerCase()
  return ext.startsWith(".") ? ext : `.${ext}`
}

/**
 * The compatible file handlers of one account, read off its ENABLED installs:
 * every `dashboard.fileHandlers` entry (optionally only those declaring the
 * extension), named by the command's own title. Declared data only — no
 * settings, secrets, state or install details.
 */
export function fileHandlersFor(
  db: Pick<Db, "installedPlugins">,
  userId: string,
  ext?: string,
): FileHandlerEntry[] {
  const wanted = ext === undefined ? null : normalizedExtension(ext)
  const out: FileHandlerEntry[] = []
  for (const row of db.installedPlugins(userId)) {
    if (!row.enabled) continue
    const dashboard = (row.manifest as PluginManifest | undefined)?.dashboard
    if (!Array.isArray(dashboard?.fileHandlers)) continue
    for (const handler of dashboard.fileHandlers) {
      const extensions = Array.isArray(handler?.extensions)
        ? handler.extensions.filter((item) => typeof item === "string")
        : []
      if (wanted && !extensions.some((item) => item.toLowerCase() === wanted))
        continue
      const command = dashboard.commands?.find(
        (item) => item.id === handler.command,
      )
      out.push({
        pluginId: row.pluginId,
        id: `${row.pluginId}:${handler.command}`,
        label: command?.title ?? handler.command,
        command: handler.command,
        mode: handler.mode,
        extensions,
      })
    }
  }
  return out
}

/**
 * `GET /api/plugins/file-handlers[?ext=csv]` — a plugin page server asks which
 * installed apps of ITS user can open a file. Authenticated like the plugin
 * database routes: by the page token the control plane injects into every
 * request it proxies to that server, which names the user and plugin (neither
 * a session cookie nor the agent token reaches it).
 *
 * It is a read of what the manifests declare and nothing more. The related
 * routes stay as they are on purpose: `GET /api/plugins/conflicts` is the
 * dashboard's and the agent's view of every shortcut claim, and
 * `POST /api/plugins/overrides` rewires the account's `file:.<ext>` defaults
 * (which app opens what) — a frame or a page server must never change that,
 * so it remains user-only. To hand a file to another app a page uses
 * `openbot.apps.open({ extension, params })`: the user picks in the host's
 * "Open with…" chooser.
 */
export function handlePluginFileHandlers(
  req: Request,
  url: URL,
  db: Pick<Db, "installedPlugins">,
): Response {
  const token = req.headers.get("x-open-bot-page-token") ?? ""
  const owner = token ? pageServerByToken(token) : null
  if (!owner) {
    return json({ error: "unauthorized", code: "unauthorized" }, 401)
  }
  if (req.method !== "GET") {
    return json(
      { error: "method not allowed", code: "method_not_allowed" },
      405,
    )
  }
  const ext = url.searchParams.get("ext")
  return json({ handlers: fileHandlersFor(db, owner.userId, ext ?? undefined) })
}
