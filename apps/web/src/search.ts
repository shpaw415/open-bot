import { dashboardMessages } from "../../../packages/plugin-kit/src/dashboard-languages"
import { sourceText, translator } from "./translate"
import {
  configLabels,
  CONFIG_TABS,
  configPath,
  HELP_PATH,
  HOME_PATH,
  workspacePath,
} from "./routes"


/**
 * Global search over data the app already has:
 * - static navigation destinations (role-aware),
 * - enabled plugin app tabs (from the shell's shared plugin list),
 * - conversations of this account (titles only),
 * - projects of this account (GET /api/projects).
 *
 * There is no server-side message-content search; the UI says so honestly.
 * Matching ignores accents and carries FR/EN aliases for destinations —
 * « paramètres » and "settings" find the same place.
 */

export type SearchGroupId = "nav" | "apps" | "threads" | "projects"

export type SearchEntry = {
  id: string
  group: SearchGroupId
  title: string
  hint?: string
  run?: () => void
  activate?: (event: Event) => void
  shortcut?: string
  /** In-app destination for the shell's go(). */
  path?: string
  /** Conversations open through the thread pipeline, not a path. */
  sessionId?: string
  /** Projects open through the project pipeline (id, not just the view). */
  projectId?: string
  /**
   * The shell's "Nouvelle conversation" intent — the same blank composer
   * as Home/Help/the thread list, never a pre-created server thread.
   */
  newThread?: boolean
  /** Extra FR/EN words that match this entry with the same scoring. */
  keywords?: string[]
}

export const SEARCH_GROUP_LABELS: Record<SearchGroupId, string> = {
  nav: "Navigation",
  apps: "Applications",
  threads: "Conversations",
  projects: "Projets",
}

const GROUP_ORDER: SearchGroupId[] = ["nav", "apps", "threads", "projects"]

const frenchTabs = configLabels(translator("fr")).CONFIG_TAB_LABELS
const englishTabs = configLabels(translator("en")).CONFIG_TAB_LABELS

export function searchNavEntries(role: "admin" | "user", canCreateShared = false, tr = sourceText): SearchEntry[] {
  const { CONFIG_TAB_LABELS } = configLabels(tr)
  const entries: SearchEntry[] = [
    {
      id: "nav:home",
      group: "nav",
      title: tr.label("nav.home"),
      path: HOME_PATH,
      keywords: [...dashboardMessages["nav.home"], "home", "dashboard", "demarrage", "start"],
    },
    {
      id: "nav:new-thread",
      group: "nav",
      title: tr.label("chat.new"),
      hint: tr("Composeur vierge"),
      newThread: true,
      keywords: [
        ...dashboardMessages["chat.new"],
        "new thread",
        "nouvelle discussion",
        "ecrire",
        "rediger",
        "composer",
        "nouveau message",
      ],
    },
    {
      id: "nav:chat",
      group: "nav",
      title: tr.label("nav.chat"),
      path: workspacePath("chat"),
      keywords: [...dashboardMessages["nav.chat"], "chat", "threads", "discussions", "messages"],
    },
    {
      id: "nav:desktop",
      group: "nav",
      title: tr.label("nav.desktop"),
      path: workspacePath("desktop"),
      keywords: [...dashboardMessages["nav.desktop"], "desktop", "environment", "environnement", "vnc", "ecran"],
    },
    {
      id: "nav:projects",
      group: "nav",
      title: tr.label("nav.projects"),
      path: workspacePath("projects"),
      keywords: [...dashboardMessages["nav.projects"], "projects", "fichiers", "files", "editeur", "ide"],
    },
    {
      id: "nav:media",
      group: "nav",
      title: tr.label("nav.media"),
      path: workspacePath("media"),
      keywords: [...dashboardMessages["nav.media"], "media", "images", "videos", "3d", "coffre"],
    },
    {
      id: "nav:apps",
      group: "nav",
      title: tr.label("nav.apps"),
      path: "/apps",
      keywords: [...dashboardMessages["nav.apps"], "apps", "plugins", "extensions", "tableau de bord"],
    },
    {
      id: "nav:automations",
      group: "nav",
      title: tr.label("nav.automations"),
      path: "/automations",
      keywords: [...dashboardMessages["nav.automations"], "automations", "cron", "taches", "planifie", "rappel"],
    },
    {
      id: "nav:help",
      group: "nav",
      title: tr.label("nav.help"),
      path: HELP_PATH,
      keywords: [...dashboardMessages["nav.help"], "help", "assistance", "comment", "demarrer"],
    },
    {
      id: "nav:config",
      group: "nav",
      title: tr.label("nav.settings"),
      hint: tr("Toutes les sections"),
      path: configPath(""),
      keywords: [...dashboardMessages["nav.settings"], "settings", "reglages", "configuration", "preferences"],
    },
  ]
  for (const tab of CONFIG_TABS) {
    if (tab === "workers" && role !== "admin") continue
    if (tab === "team-projects" && (role !== "admin" || !canCreateShared)) continue
    entries.push({
      id: `nav:config:${tab}`,
      group: "nav",
      title: CONFIG_TAB_LABELS[tab],
      hint: tr.label("nav.settings"),
      path: configPath(tab),
      keywords: [frenchTabs[tab], englishTabs[tab], ...(CONFIG_TAB_KEYWORDS[tab] ?? [])],
    })
  }
  if (role === "admin")
    entries.push({
      id: "nav:admin",
      group: "nav",
      title: "Administration",
      path: "/admin",
      keywords: ["admin"],
    })
  return entries
}

export const passwordKeywords = [
  "password manager", "passwords", "saved logins", "vault", "bitwarden", "1password",
  "gestionnaire de mots de passe", "mot de passe", "identifiants", "coffre-fort",
]

export const webSearchKeywords = [
  "web search", "recherche web", "ob-web-search", "brave", "cloudflare", "tavily", "exa",
]

/** fr-CA (accent-free) words that should reach each settings section. */
const CONFIG_TAB_KEYWORDS: Record<string, string[]> = {
  appearance: ["appearance", "theme", "themes", "colors", "couleurs", "palette", "mascot", "mascotte"],
  providers: ["services ia", "fournisseurs", "modeles", "providers", ...webSearchKeywords],
  passwords: passwordKeywords,
  keys: ["cles", "api", "secrets", "coffre", "vault"],
  chat: ["modele", "reflexion", "effort", "model", "thinking"],
  memory: ["memoire", "viking", "embeddings"],
  nav: ["system1", "navigation", "system 1", "decision"],
  media: ["image", "video", "3d", "generation"],
  voice: ["voix", "dictée", "lecture", "stt", "tts", "speech"],
  language: ["langue", "language", "locale", "traduction", "i18n"],
  personas: ["personnalites", "assistants", "personas"],
  "team-projects": ["team projects", "company projects", "shared projects", "projets partagés", "openviking"],
  skills: ["competences", "skills"],
  plugins: ["applications", "extensions", "marketplace", "boutique"],
  mcp: ["mcp", "serveurs", "connexions avancees"],
  workers: ["supabase", "edge", "webhooks", "bindings", "sqlite", "rooms", "salons", "websockets", "déploiements"],
  endpoints: ["webhooks", "publics", "endpoints", "url"],
  backup: ["sauvegarde", "restauration", "backup"],
  hardware: ["disque", "memoire vive", "cpu", "materiel"],
  processes: ["processus", "process", "taches", "kill", "tuer", "arrêter"],
  reports: ["rapports", "bogues", "frictions", "bugs"],
  security: ["protection", "watchdog", "surveillance", "securite"],
}

export function searchAppEntries(
  tabs: { key: string; title: string; pluginName: string }[],
): SearchEntry[] {
  return tabs.map((tab) => ({
    id: `app:${tab.key}`,
    group: "apps",
    title: tab.title,
    hint: tab.pluginName,
    path: `/${tab.key}`,
  }))
}

/** Titles of visible conversations only. */
export function searchThreadEntries(
  sessions: { id: string; title?: string }[], tr = sourceText
): SearchEntry[] {
  return sessions.map((session) => ({
    id: `thread:${session.id}`,
    group: "threads",
    title: session.title?.trim() || tr.label("chat.new"),
    sessionId: session.id,
  }))
}

export function searchProjectEntries(
  projects: { id: string; name: string }[], tr = sourceText
): SearchEntry[] {
  return projects.map((project) => ({
    id: `project:${project.id}`,
    group: "projects",
    title: project.name,
    hint: tr.label("search.project"),
    path: workspacePath("projects"),
    projectId: project.id,
  }))
}

/** Lowercase + accent-free so « mémo » matches "memo" and vice versa. */
export function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
}

/**
 * Match score: lower wins. null = no match.
 * 0 title prefix · 1 word or keyword prefix · 2 substring or hint.
 */
export function scoreSearchEntry(
  query: string,
  entry: SearchEntry,
): number | null {
  return scoreNormalized(normalizeSearchText(query.trim()), entry)
}

function scoreNormalized(q: string, entry: SearchEntry): 0 | 1 | 2 | null {
  if (!q) return null
  const title = normalizeSearchText(entry.title)
  if (title.startsWith(q)) return 0
  if (title.includes(q)) {
    return title.split(/[\s/:-]+/).some((word) => word.startsWith(q)) ? 1 : 2
  }
  const hint = entry.hint ? normalizeSearchText(entry.hint) : ""
  if (hint.includes(q)) return 2
  for (const keyword of entry.keywords ?? []) {
    const normalized = normalizeSearchText(keyword)
    if (normalized.startsWith(q)) return 1
    if (normalized.includes(q)) return 2
  }
  return null
}

export type SearchGroup = {
  id: SearchGroupId
  label: string
  items: SearchEntry[]
}

/** Filter + rank, then group in stable SEARCH_GROUP order. */
export function runSearch(
  query: string,
  entries: SearchEntry[],
  limit = 24, tr = sourceText
): SearchGroup[] {
  const q = normalizeSearchText(query.trim())
  if (!q || limit <= 0) return []

  // Only three scores exist. Keep ties in source order and bound each
  // tier by the visible result limit, even for a very common title.
  type Tiers = [SearchEntry[], SearchEntry[], SearchEntry[]]
  const groups = new Map<SearchGroupId, Tiers>()
  for (const entry of entries) {
    let tiers = groups.get(entry.group)
    if (tiers && tiers[0].length >= limit) continue
    const score = scoreNormalized(q, entry)
    if (score == null) continue
    if (!tiers) {
      tiers = [[], [], []]
      groups.set(entry.group, tiers)
    }
    if (tiers[score].length < limit) tiers[score].push(entry)
  }

  const out: SearchGroup[] = []
  let remaining = limit
  for (const id of GROUP_ORDER) {
    const tiers = groups.get(id)
    if (!tiers) continue
    const items = tiers.flat().slice(0, remaining)
    out.push({ id, label: tr.label(({ nav: "search.navigation", apps: "nav.apps", threads: "nav.chat", projects: "nav.projects" } as const)[id]), items })
    remaining -= items.length
    if (remaining <= 0) break
  }
  return out
}

/** Empty-query landing state: destinations only, no noisy data dumps. */
export function initialSearchResults(entries: SearchEntry[], tr = sourceText): SearchGroup[] {
  const nav = entries.filter((entry) => entry.group === "nav")
  return nav.length ? [{ id: "nav", label: tr.label("search.navigation"), items: nav }] : []
}

export function flattenSearchGroups(groups: SearchGroup[]): SearchEntry[] {
  return groups.flatMap((group) => group.items)
}

/** Clamped cursor move for ↑/↓ (no wrap: predictable with screen readers). */
export function moveSearchSelection(
  index: number,
  delta: number,
  length: number,
): number {
  if (length <= 0) return -1
  if (index < 0) return delta > 0 ? 0 : length - 1
  const next = index + delta
  if (next < 0) return 0
  if (next >= length) return length - 1
  return next
}
