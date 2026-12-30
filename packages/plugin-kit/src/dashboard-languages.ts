import type { ManifestIssue } from "./manifest"

// This is the complete public translation surface. Only passive dashboard
// copy belongs here. Keep consent, permissions, account controls, action
// confirmations and the language picker itself under host control.
export const dashboardMessages = {
  "nav.home": ["Accueil", "Home"],
  "nav.chat": ["Conversations", "Conversations"],
  "nav.apps": ["Applications", "Apps"],
  "nav.automations": ["Automatisations", "Automations"],
  "nav.projects": ["Projets", "Projects"],
  "nav.media": ["Médias", "Media"],
  "nav.settings": ["Paramètres", "Settings"],
  "nav.help": ["Aide", "Help"],
  "nav.desktop": ["Bureau", "Desktop"],
  "nav.expand": ["Déplier la navigation", "Expand navigation"],
  "nav.collapse": ["Replier la navigation", "Collapse navigation"],
  "nav.open": ["Ouvrir la navigation", "Open navigation"],
  "home.title": [
    "Que voulez-vous faire aujourd’hui?",
    "What would you like to do today?",
  ],
  "home.prompt": ["Décrivez votre tâche", "Describe your task"],
  "home.placeholder": ["Décrivez votre tâche…", "Describe your task…"],
  "home.recent": ["Conversations récentes", "Recent conversations"],
  "home.upcoming": ["À venir", "Coming up"],
  "home.noJobs": ["Aucune automatisation à venir.", "No upcoming automations."],
  "home.viewAll": ["Tout voir", "View all"],
  "home.shortcuts": ["Raccourcis", "Shortcuts"],
  "home.getStarted": ["Bien démarrer", "Getting started"],
  "home.noApps": [
    "Ajoutez une extension pour retrouver ses applications ici.",
    "Add a plugin to see its apps here.",
  ],
  "search.title": ["Recherche", "Search"],
  "search.placeholder": ["Rechercher — Ctrl K", "Search — Ctrl K"],
  "search.mobile": [
    "Rechercher applications, conversations, projets…",
    "Search apps, conversations, projects…",
  ],
  "search.label": [
    "Rechercher des destinations, applications, conversations et projets",
    "Search destinations, apps, conversations and projects",
  ],
  "search.clear": ["Effacer la recherche", "Clear search"],
  "search.loading": [
    "Chargement des conversations et projets…",
    "Loading conversations and projects…",
  ],
  "search.navigation": ["Navigation", "Navigation"],
  "search.project": ["Projet", "Project"],
  "chat.new": ["Nouvelle conversation", "New conversation"],
  "chat.drafts": ["Brouillons", "Drafts"],
  "chat.draft": ["Brouillon", "Draft"],
  "chat.filter": [
    "Filtrer les conversations chargées",
    "Filter loaded conversations",
  ],
  "chat.clearFilter": [
    "Effacer le filtre de conversations",
    "Clear conversation filter",
  ],
  "chat.empty": ["Aucune conversation pour l’instant", "No conversations yet"],
  "chat.select": ["Choisissez une conversation", "Select a conversation"],
  "chat.noMessages": ["Aucun message pour l’instant", "No messages yet"],
  "chat.loading": ["Chargement des messages…", "Loading messages…"],
  "chat.older": ["Charger les messages plus anciens", "Load older messages"],
  "chat.models": ["Rechercher un modèle", "Search models"],
  "chat.noModel": ["Aucun modèle correspondant", "No matching models"],
  "chat.files": ["Fichiers joints au message", "Files attached to the message"],
  "apps.filter": ["Filtrer les applications", "Filter apps"],
  "apps.clearFilter": ["Effacer le filtre d’applications", "Clear app filter"],
  "apps.back": ["Retour aux applications", "Back to apps"],
  "apps.favorites": ["Favoris", "Favorites"],
  "apps.recents": ["Récents", "Recent"],
  "apps.all": ["Toutes les applications", "All apps"],
  "apps.app": ["Application", "App"],
  "apps.page": ["Tableau de bord", "Dashboard"],
  "settings.overview": ["Vue d’ensemble", "Overview"],
  "settings.sections": ["Sections des paramètres", "Settings sections"],
  "settings.search": ["Rechercher un paramètre", "Search settings"],
  "settings.placeholder": ["Rechercher un paramètre…", "Search settings…"],
  "settings.noResults": [
    "Aucun résultat. Essayez un autre terme.",
    "No results. Try another search.",
  ],
  "help.search": ["Rechercher dans l’aide", "Search help"],
} as const

export type DashboardMessageKey = keyof typeof dashboardMessages
export type DashboardLanguage = {
  code: string
  name: string
  messages: Partial<Record<DashboardMessageKey, string>>
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value))
  )
}

function plain(value: unknown, limit: number) {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    value === value.trim() &&
    /[\p{L}\p{N}]/u.test(value) &&
    !/[<>{}\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)
  )
}

function locale(code: unknown): code is string {
  if (
    typeof code !== "string" ||
    !/^(?!(?:en|fr)(?:-|$))[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/.test(
      code,
    )
  )
    return false
  try {
    return Intl.getCanonicalLocales(code)[0] === code
  } catch {
    return false
  }
}

export function validateDashboardLanguages(value: unknown): ManifestIssue[] {
  const path = "dashboard.languages"
  if (!Array.isArray(value) || value.length < 1 || value.length > 4)
    return [{ path, message: "Expected one to four dashboard languages" }]
  const issues: ManifestIssue[] = []
  const seen = new Set<string>()
  for (const [i, pack] of value.entries()) {
    const at = path + "[" + i + "]"
    if (
      !record(pack) ||
      Object.keys(pack).some(
        (k) => !["code", "name", "messages"].includes(k),
      ) ||
      !["code", "name", "messages"].every((k) => Object.hasOwn(pack, k))
    ) {
      issues.push({ path: at, message: "Expected code, name and messages" })
      continue
    }
    const { code, name, messages } = pack
    if (!locale(code) || seen.has(code))
      issues.push({
        path: at + ".code",
        message:
          "Use a unique canonical language code other than English or French",
      })
    else seen.add(code)
    if (!plain(name, 48))
      issues.push({
        path: at + ".name",
        message: "Expected a plain language name up to 48 characters",
      })
    if (
      !record(messages) ||
      !Object.keys(messages).length ||
      Object.entries(messages).some(
        ([k, text]) =>
          !Object.hasOwn(dashboardMessages, k) || !plain(text, 160),
      )
    )
      issues.push({
        path: at + ".messages",
        message:
          "Supply known dashboard keys with plain text up to 160 characters, without markup or placeholders",
      })
  }
  return issues
}
