import { type Translate, sourceText } from "./translate"
import type { PluginTab } from "./plugin-tabs"

/**
 * Client-side routes. The app uses history.pushState with this parser —
 * no router dependency; every branch here has a test in routes.test.ts.
 */
export type WorkspaceTab = "chat" | "desktop" | "projects" | "media"

export type ConfigTab =
  | "providers"
  | "keys"
  | "passwords"
  | "chat"
  | "memory"
  | "nav"
  | "media"
  | "voice"
  | "language"
  | "personas"
  | "packs"
  | "team-projects"
  | "skills"
  | "backup"
  | "appearance"
  | "plugins"
  | "mcp"
  | "workers"
  | "endpoints"
  | "hardware"
  | "processes"
  | "reports"
  | "security"
  | "sandbox"
  | "account"
  | "notifications"

/** Accepted on the URL but redirected to its canonical destination. */
export type LegacyConfigTab = "cron"

export type AnyConfigTab = ConfigTab | LegacyConfigTab

export const DESK_PATH = "/desk"
export function isDesk(path: string) { return path.replace(/\/+$/, "") === DESK_PATH }

export type Route =
  | { view: "desk" }
  | { view: "home" }
  | { view: "help" }
  | { view: "setup" }
  | { view: "workspace"; tab: WorkspaceTab }
  | { view: "apps" }
  | { view: "plugin"; tab: PluginTab }
  /**
   * A URL that may name a plugin page while the install list is still
   * loading. Pending is not unknown: the shell holds the URL (no redirect)
   * until the tabs arrive and the route can be decided for real.
   */
  | { view: "plugin-pending" }
  | { view: "automations" }
  | { view: "config"; tab: ConfigTab | "" }
  | { view: "admin" }
  /**
   * A loaded, real answer that this address names nothing. Never a silent
   * redirect: the page explains and offers Home / Apps / Back.
   */
  | { view: "not-found"; path: string }

export type ParsedRoute = {
  route: Route
  /**
   * Canonical URL when the given path is a legacy alias; the shell
   * replace-states to it so the address bar and the active destination
   * always agree. Undefined when the path is canonical.
   */
  redirect?: string
}

export const WORKSPACE_TABS: WorkspaceTab[] = [
  "chat",
  "desktop",
  "projects",
  "media",
]

export const CONFIG_TABS: ConfigTab[] = [
  "providers",
  "keys",
  "passwords",
  "chat",
  "memory",
  "nav",
  "media",
  "voice",
  "language",
  "personas",
  "packs",
  "team-projects",
  "skills",
  "appearance",
  "plugins",
  "mcp",
  "workers",
  "endpoints",
  "backup",
  "hardware",
  "processes",
  "reports",
  "security",
  "sandbox",
  "account",
  "notifications",
]

export type ConfigGroup = {
  key: string
  label: string
  tabs: (ConfigTab | LegacyConfigTab)[]
}

export function configLabels(tr: Translate) {
  const CONFIG_TAB_LABELS: Record<AnyConfigTab, string> = {
    providers: tr.fr ? "Services IA" : "AI services",
    passwords: tr.fr ? "Gestionnaire de mots de passe" : "Password manager",
    keys: tr.fr ? "Clés API" : "API keys",
    chat: tr.fr ? "Modèle et réflexion" : "Model and reasoning",
    memory: tr.fr ? "Mémoire" : "Memory",
    nav: tr.fr ? "Assistant de navigation" : "Browser assistant",
    media: tr.fr ? "Génération de médias" : "Media generation",
    voice: tr.fr ? "Voix" : "Voice",
    language: tr.fr ? "Langue" : "Language",
    personas: tr.fr ? "Assistants personnalisés" : "Custom assistants",
    packs: tr.fr ? "Packs d’équipe" : "Team packs",
    "team-projects": tr.fr ? "Projets d’équipe" : "Team projects",
    skills: tr.fr ? "Compétences" : "Skills",
    appearance: tr.fr ? "Apparence" : "Appearance",
    plugins: tr.fr ? "Extensions" : "Plugins",
    mcp: tr.fr ? "Connexions avancées (MCP)" : "Advanced connections (MCP)",
    workers: tr.fr ? "Workers" : "Workers",
    endpoints: tr.fr ? "Accès publics et webhooks" : "Public access and webhooks",
    backup: tr.fr ? "Sauvegarde" : "Backup",
    hardware: tr.fr ? "Utilisation des ressources" : "Resource usage",
    processes: tr.fr ? "Processus" : "Processes",
    reports: tr.fr ? "Rapports" : "Reports",
    security: tr.fr ? "Protection de l'agent" : "Agent protection",
    sandbox: tr.fr ? "Bac à sable" : "Sandbox",
    account: tr.fr ? "Connexion et sécurité" : "Sign-in and security",
    notifications: tr.fr ? "Notifications" : "Notifications",
    cron: tr.fr ? "Automatisations" : "Automations",
  }

  /** Settings grouped by goal; `cron` routes to the Automations view. */
  const CONFIG_GROUPS: ConfigGroup[] = [
    {
      key: "account",
      label: tr.fr ? "Compte et préférences" : "Account and preferences",
      tabs: ["account", "passwords", "notifications", "language", "appearance"],
    },
    {
      key: "assistant",
      label: tr.fr ? "Assistant" : "Assistant",
      tabs: ["chat", "personas", "memory", "skills", "packs", "team-projects"],
    },
    {
      key: "connexions",
      label: tr.fr ? "Services et connexions" : "Services and connections",
      tabs: ["providers", "keys", "mcp"],
    },
    {
      key: "capabilities",
      label: tr.fr ? "Capacités" : "Capabilities",
      tabs: ["voice", "media", "nav"],
    },
    {
      key: "plugins",
      label: tr.fr ? "Extensions" : "Plugins",
      tabs: ["plugins", "workers", "endpoints", "cron"],
    },
    {
      key: "avance",
      label: tr.fr ? "Environnement et sécurité" : "Environment and security",
      tabs: ["sandbox", "backup", "hardware", "processes", "reports", "security"],
    },
  ]

  return { CONFIG_TAB_LABELS, CONFIG_GROUPS }
}

export const { CONFIG_TAB_LABELS, CONFIG_GROUPS } = configLabels(sourceText)

export function visibleConfigTab(tab: AnyConfigTab, team: boolean, admin: boolean) {
  if (tab === "workers") return admin
  if (tab === "packs") return team
  if (tab === "team-projects") return team && admin
  return true
}

export function isConfigTab(value: string): value is AnyConfigTab {
  return (CONFIG_TABS as string[]).includes(value) || value === "cron"
}

function workspaceTab(value: string): WorkspaceTab | null {
  return (WORKSPACE_TABS as string[]).includes(value)
    ? (value as WorkspaceTab)
    : null
}

/** decodeURIComponent that never throws; malformed escapes come back raw. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * True when the path is not a built-in view and could still resolve to a
 * plugin page once the install list loads: a single custom segment or a
 * two-segment plugin/tab pair.
 */
function looksLikePluginPath(segments: string[]): boolean {
  if (segments.length === 1) return !isReservedSegment(segments[0])
  return segments.length === 2 && Boolean(segments[0]) && Boolean(segments[1])
}

function isReservedSegment(segment: string): boolean {
  return (
    segment === "desk" ||
    segment === "apps" ||
    segment === "dashboards" ||
    segment === "automations" ||
    segment === "admin" ||
    segment === "config" ||
    segment === "providers" ||
    segment === "plugins" ||
    segment === "dashboard" ||
    segment === "help" ||
    segment === "setup" ||
    workspaceTab(segment) !== null
  )
}

/**
 * Parse a location.pathname into a route. plugin tabs are matched first so
 * a plugin id that shadows a built-in segment still wins its own page.
 *
 * `awaitingPlugins` marks the window where the session/manifests have not
 * resolved yet: a plugin-looking path parses as `plugin-pending` instead of
 * falling through to the not-found page, so a direct link or a reload on
 * /<pluginId>:<tabId> keeps its URL while the data loads.
 */
export function parseRoute(
  pathname: string,
  tabs: PluginTab[],
  options?: { awaitingPlugins?: boolean },
): ParsedRoute {
  const path = pathname.replace(/\/+$/, "") || "/"
  const segments = path.slice(1).split("/")
  const decodedSegments = segments.map(safeDecode)

  // Home is the app's default destination; /dashboard is a friendly alias.
  if (isDesk(path)) return { route: { view: "desk" } }
  if (path === "/") return { route: { view: "home" } }
  if (path === "/dashboard") return { route: { view: "home" }, redirect: "/" }

  // Plugin tab pages: /<pluginId>:<tabId> or /<pluginId>/<tabId>
  if (segments.length >= 1 && tabs.length > 0) {
    const joined = safeDecode(segments.join(":"))
    const found = tabs.find(
      (tab) =>
        tab.key === joined ||
        (segments.length === 2 &&
          tab.pluginId === decodedSegments[0] &&
          tab.tabId === decodedSegments[1]),
    )
    if (found) return { route: { view: "plugin", tab: found } }
  }

  if (segments[0] === "apps" || segments[0] === "dashboards")
    return {
      route: { view: "apps" },
      redirect: segments[0] === "dashboards" ? "/apps" : undefined,
    }

  if (segments[0] === "automations") return { route: { view: "automations" } }

  if (segments[0] === "help") return { route: { view: "help" } }

  if (segments[0] === "setup") return { route: { view: "setup" } }

  if (segments[0] === "admin") return { route: { view: "admin" } }

  // Legacy flat settings paths.
  if (segments[0] === "providers" && segments.length === 1)
    return {
      route: { view: "config", tab: "providers" },
      redirect: "/config/providers",
    }
  if (segments[0] === "plugins" && segments.length === 1)
    return {
      route: { view: "config", tab: "plugins" },
      redirect: "/config/plugins",
    }

  if (segments[0] === "config") {
    const rest = segments.slice(1).join("/")
    if (rest === "") return { route: { view: "config", tab: "" } }
    // Deep junk under a known section normalizes to that section; a fully
    // unknown value falls back cleanly to the group list.
    const head = decodedSegments[1] ?? ""
    if (isConfigTab(head)) {
      if (head === "cron")
        return { route: { view: "automations" }, redirect: "/automations" }
      return {
        route: { view: "config", tab: head },
        redirect: segments.length > 2 ? `/config/${head}` : undefined,
      }
    }
    return {
      route: { view: "config", tab: "" },
      redirect: "/config",
    }
  }

  const tab = workspaceTab(decodedSegments[0])
  if (tab && segments.length === 1) return { route: { view: "workspace", tab } }

  // A plugin-shaped URL with the install list still in flight: hold the URL.
  // The caller re-parses once loading settles (success, empty, or error) and
  // this same path then resolves to its plugin page or lands on not-found.
  if (options?.awaitingPlugins && looksLikePluginPath(segments))
    return { route: { view: "plugin-pending" } }

  // Anything else is a real answer: this address names nothing. The shell
  // renders the not-found page for the attempted path — no silent redirect.
  return { route: { view: "not-found", path } }
}

/** URL for a workspace tab; Conversations live at /chat (Home owns /). */
export function workspacePath(tab: WorkspaceTab): string {
  return `/${tab}`
}

export const HOME_PATH = "/"
export const CHAT_PATH = workspacePath("chat")
export const HELP_PATH = "/help"
/** First-run setup wizard (relaunchable from the URL or Config). */
export const SETUP_PATH = "/setup"

export function configPath(tab: ConfigTab | ""): string {
  return tab ? `/config/${tab}` : "/config"
}

/** Canonical URL of a plugin dashboard tab: /<pluginId>:<tabId>. */
export function pluginPath(tab: PluginTab): string {
  return `/${tab.key}`
}

/**
 * In-page (search-param) destinations. Content the user opens inside a
 * page — a chat thread, a media album/item, a project, a council — rides
 * the query string so Back/Forward/reload restore the exact screen,
 * app-style. Param names are single-sourced here.
 */
export const PARAM_THREAD = "thread"
export const PARAM_DRAFT = "draft"
export const PARAM_ALBUM = "album"
export const PARAM_ITEM = "item"
export const PARAM_PROJECT = "id"
export const PARAM_FILE = "file"
export const PARAM_COUNCIL = "council"
export const PARAM_MEMBER = "member"
export const PARAM_PREVIEW = "preview"
/** Thread screen stage open beside the chat (`?screen=1`). */
export const PARAM_SCREEN = "screen"
/** Split file previewer: the desktop path open beside the thread. */
export const PARAM_FILEVIEW = "fileview"
export const PARAM_JOB = "job"
export const PARAM_ADMIN_TAB = "tab"
export const PARAM_PLUGINS_TAB = "tab"
/** Global split screen: the second pane's full URL (see split.ts). */
export const PARAM_SPLIT = "split"
/**
 * A plugin page opened in a split pane by a chat action button
 * (plugin-panel.ts): the path it renders, the conversation it follows
 * (present and empty = none open) and the action that opened it.
 */
export const PARAM_PLUGIN_PATH = "obpath"
export const PARAM_PLUGIN_THREAD = "obthread"
export const PARAM_PLUGIN_ACTION = "obaction"
export const PARAM_PLUGIN_PARAMS = "obparams"

/** Conversations URL naming one open thread: /chat?thread=<id>. */
export function chatThreadPath(sessionId: string): string {
  return sessionId
    ? `${CHAT_PATH}?${PARAM_THREAD}=${encodeURIComponent(sessionId)}`
    : CHAT_PATH
}

/** Conversations URL naming one open thread draft: /chat?draft=<id>. */
export function chatDraftPath(draftId: string): string {
  return draftId
    ? `${CHAT_PATH}?${PARAM_DRAFT}=${encodeURIComponent(draftId)}`
    : CHAT_PATH
}

/** Direct URL for the dashboard plugin catalog tab. */
export function pluginsCataloguePath(): string {
  return `/config/plugins?${PARAM_PLUGINS_TAB}=catalogue`
}
