import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import { CircularProgress, LinearProgress } from "@shpaw415/mui-lite/Progress"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import Markdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { tourTarget } from "../../../packages/plugin-kit/src/tour-map"
import AccessibleDialog, { DialogActions } from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { useDirtyFlag } from "./dirty-form"
import {
  CheckCircleIcon,
  CloseIcon,
  DownloadIcon,
  ExtensionIcon,
  LayersIcon,
  OpenInNewIcon,
  RefreshIcon,
  SearchIcon,
  SecurityIcon,
  SettingsIcon,
  StoreIcon,
  TuneIcon,
  tileHue,
} from "./icons"
import { pluginHasSettings } from "./plugin-settings-dialog"
import type { InstalledPluginInfo } from "./plugin-ui"
import Stack from "./stack"
import TextField from "./TextField"
import { Tip } from "./Tip"

export type PluginSectionKey =
  | "installed"
  | "catalogue"
  | "stacks"
  | "updates"
  | "middleware"
  | "policies"

export const PLUGIN_SECTIONS: readonly PluginSectionKey[] = [
  "installed",
  "catalogue",
  "stacks",
  "updates",
  "middleware",
  "policies",
]

export function parsePluginSection(raw: string): PluginSectionKey {
  const lower = raw.trim().toLowerCase()
  if (lower === "catalog") return "catalogue"
  if ((PLUGIN_SECTIONS as readonly string[]).includes(lower))
    return lower as PluginSectionKey
  return "installed"
}

export type CatalogSort = "popular" | "new" | "name" | "price"
export type CatalogPrice = "all" | "free" | "paid"
export type CatalogInstallFilter = "all" | "missing" | "installed"

export type MarketPlugin = {
  id: string
  name: string
  version: string
  description: string
  author: string
  repo: string
  category: string
  tags: string[]
  status: "pending" | "approved" | "rejected"
  securityStatus?: string | null
  downloads: number
  priceCents?: number | null
  trust?: { trustworthy: number; untrustworthy: number }
  createdAt?: number
  updatedAt?: number
}

export type CatalogFacet = { category: string; count: number }

export type MarketCatalogResponse = {
  plugins?: MarketPlugin[]
  total?: number
  facets?: CatalogFacet[]
}

export type MarketComment = {
  id: string
  author: string
  authorKind: string
  body: string
  createdAt: number
}

type SecurityFinding = {
  severity?: string
  title?: string
  detail?: string
  summary?: string
  path?: string | null
  file?: string | null
}

type SecurityNote = {
  title?: string
  detail?: string
  summary?: string
  path?: string | null
}

export type MarketTrustSummary = {
  version: string
  trustworthy: number
  untrustworthy: number
  totalTrustworthy: number
  totalUntrustworthy: number
  viewerVerdict?: "trustworthy" | "untrustworthy" | null
  viewerReason?: string | null
  viewerIsAuthor?: boolean
  recentReports?: {
    verdict: "untrustworthy"
    reason: string
    author: string
    version: string
    updatedAt: number
  }[]
}

type MarketDetailResponse = {
  plugin?: MarketPlugin
  readme?: string | null
  trust?: MarketTrustSummary | null
  manifest?: {
    skills?: unknown[]
    personas?: unknown[]
    crons?: unknown[]
    setup?: { commands?: string[] }
    permissions?: {
      voice?: boolean
      dashboardActions?: string[]
      projects?: ("read" | "create" | "edit")[]
      providerAccounts?: ("read" | "switch")[]
      uiControl?: false | "read" | "act"
      messages?: { read?: boolean }
      notifications?: boolean
      modals?: boolean
      presence?: boolean
      vaultRead?: string[]
      desktopShare?: boolean
      vaultCreate?: string[]
    }
    dashboard?: {
      tabs?: unknown[]
      pages?: unknown
      database?: { tables?: unknown[] }
      themes?: unknown[]
      actions?: unknown[]
      commands?: unknown[]
      nativeCommands?: unknown[]
    }
  }
  security?: {
    status?: string | null
    summary?: string | null
    findings?: SecurityFinding[]
    notes?: SecurityNote[]
  } | null
  versions?: {
    version: string
    stability: "stable" | "dev"
    createdAt?: number
    notes?: string | null
    securityStatus?: string | null
  }[]
}

export function catalogCopy(fr: boolean) {
  return fr
    ? {
        tabsLabel: "Sections des extensions",
        tabs: {
          installed: "Installées",
          catalogue: "Catalogue",
          stacks: "Packs",
          updates: "Mises à jour",
          middleware: "Middleware",
          policies: "Politiques",
        } as Record<PluginSectionKey, string>,
        categoriesLabel: "Catégories",
        loadingLabel: "Chargement du catalogue",
        paginationLabel: "Pagination du catalogue",
        searchPlaceholder:
          "Rechercher par nom, fonctionnalité, auteur ou tag…",
        searchLabel: "Rechercher des extensions",
        clearSearch: "Effacer la recherche",
        sortLabel: "Trier",
        sort: {
          popular: "Plus installées",
          new: "Nouveautés",
          name: "Nom (A–Z)",
          price: "Prix croissant",
        } as Record<CatalogSort, string>,
        refresh: "Actualiser le catalogue",
        priceLabel: "Tarif",
        price: {
          all: "Tous",
          free: "Gratuit",
          paid: "Payant",
        } as Record<CatalogPrice, string>,
        installFilterLabel: "État d’installation",
        installFilter: {
          all: "Toutes",
          missing: "Non installées",
          installed: "Installées",
        } as Record<CatalogInstallFilter, string>,
        allCategories: "Toutes les catégories",
        moreCategories: (n: number) => `+${n} autres`,
        fewerCategories: "Moins",
        clearFilters: "Réinitialiser les filtres",
        filterByTag: (tag: string) => `Filtrer par tag ${tag}`,
        free: "Gratuit",
        byAuthor: (author: string) => `par ${author}`,
        installs: (n: number) =>
          `${formatCompactNumber(n)} installation${n <= 1 ? "" : "s"}`,
        installedBadge: "Installée",
        installedOffBadge: "Installée (inactive)",
        currentVersionBadge: "Installée",
        updateBadge: (v: string) => `Mise à jour v${v}`,
        details: "Détails",
        detailsFor: (name: string) => `Détails de ${name}`,
        install: "Installer",
        reinstall: "Réinstaller",
        update: "Mettre à jour",
        checking: "Vérification…",
        settings: "Paramètres",
        showingRange: (start: number, end: number, total: number) =>
          `Affichage ${start}–${end} sur ${total} extension${total <= 1 ? "" : "s"}`,
        showingCount: (count: number) =>
          `${count} extension${count <= 1 ? "" : "s"}`,
        filteredOfTotal: (shown: number, total: number) =>
          `${shown} sur ${total}`,
        cappedNote: (total: number) =>
          `Filtré parmi les 100 premiers résultats sur ${total}. Affinez la recherche pour voir plus d’extensions.`,
        previous: "Précédent",
        next: "Suivant",
        pageOf: (page: number, totalPages: number) =>
          `Page ${page} sur ${totalPages}`,
        unconfiguredTitle: "Le marketplace n’est pas encore configuré",
        unconfiguredBodyAdmin:
          "Ajoutez une clé API marketplace d’instance dans l’onglet Politiques (ou configurez OPEN_BOT_MARKETPLACE_URL sur le serveur) pour parcourir et installer des extensions.",
        unconfiguredBodyMember:
          "Demandez à un administrateur de cette instance de configurer la connexion au marketplace dans l’onglet Politiques.",
        configureMarketplace: "Configurer la clé marketplace",
        errorTitle: "Impossible de charger le catalogue",
        retry: "Réessayer",
        noMatchesTitle: "Aucune extension ne correspond à vos filtres",
        noMatchesBody:
          "Essayez un autre mot-clé ou réinitialisez les filtres actifs.",
        emptyCatalogTitle: "Aucune extension publiée pour le moment",
        emptyCatalogBody:
          "Les agents peuvent publier des extensions avec ob-plugin publish.",
        browseCatalog: "Parcourir le catalogue",
        detailTabsLabel: "Détails de l’extension",
        overview: "Aperçu",
        versionsSecurity: "Versions et sécurité",
        discussion: "Discussion",
        capabilities: "Capacités déclarées",
        readmeTitle: "Documentation",
        noReadme:
          "Aucune documentation README n’est fournie pour cette extension.",
        detailLoadError:
          "Impossible de charger les détails complets de cette extension.",
        installReviewError:
          "Impossible de préparer l’installation de cette version.",
        securityTitle: "Revue de sécurité",
        securityNotesTitle: "Notes de revue",
        noSecurity: "Aucune revue de sécurité détaillée disponible.",
        versionsTitle: "Versions publiées",
        noVersions: "Aucune autre version publiée.",
        installVersion: (v: string) => `Installer v${v}`,
        reinstallVersion: (v: string) => `Réinstaller v${v}`,
        stability: {
          stable: "stable",
          dev: "dév",
        } as Record<"stable" | "dev", string>,
        authorKinds: {
          user: "utilisateur",
          agent: "agent",
          creator: "créateur",
          author: "créateur",
          admin: "admin",
        } as Record<string, string>,
        loadingDetails: "Chargement des détails de l’extension…",
        loadingComments: "Chargement des commentaires…",
        noComments:
          "Aucun commentaire pour le moment. Posez une question au créateur.",
        commentsError: "Impossible de charger les commentaires.",
        askCreator: "Poser une question au créateur",
        post: "Publier",
        discardPrompt: "Abandonner votre commentaire non publié ?",
        keepEditing: "Continuer",
        discard: "Abandonner",
        close: "Fermer",
        reviewInstall: "Vérifier et installer",
        reviewUpdate: (v: string) => `Mettre à jour vers v${v}`,
        reviewReinstall: "Réinstaller",
        sourceRepo: "Dépôt source",
        opensNewTab: "ouvre un nouvel onglet",
        securityLabels: {
          pass: "Vérifiée",
          approved: "Vérifiée",
          unreviewed: "Non vérifiée — à vos risques",
          concern: "À vérifier",
          warning: "À vérifier",
          pending: "En attente",
          queued: "En attente",
          running: "Analyse en cours",
          error: "Analyse indisponible",
          rejected: "Refusée",
        } as Record<string, string>,
        capLabels: {
          skills: (n: number) =>
            `${n} compétence${n > 1 ? "s" : ""} agent`,
          tabs: (n: number) => `${n} onglet${n > 1 ? "s" : ""} dashboard`,
          pages: "Serveur d’application",
          database: (n: number) =>
            `Base synchronisée (${n} table${n > 1 ? "s" : ""})`,
          crons: (n: number) => `${n} tâche${n > 1 ? "s" : ""} planifiée${n > 1 ? "s" : ""}`,
          personas: (n: number) => `${n} personnalité${n > 1 ? "s" : ""}`,
          themes: (n: number) => `${n} thème${n > 1 ? "s" : ""} visuel${n > 1 ? "s" : ""}`,
          actions: (n: number) => `${n} action${n > 1 ? "s" : ""} de chat`,
          commands: (n: number) => `${n} commande${n > 1 ? "s" : ""}`,
          setup: "Script d’installation",
          voice: "Voix",
          uiControl: "Contrôle de l’interface",
          messages: "Lecture des messages",
          notifications: "Notifications",
          vault: "Coffre de clés",
        },
      }
    : {
        tabsLabel: "Plugin sections",
        tabs: {
          installed: "Installed",
          catalogue: "Catalog",
          stacks: "Stacks",
          updates: "Updates",
          middleware: "Middleware",
          policies: "Policies",
        } as Record<PluginSectionKey, string>,
        categoriesLabel: "Categories",
        loadingLabel: "Loading catalog",
        paginationLabel: "Catalog pagination",
        searchPlaceholder: "Search by name, capability, author, or tag…",
        searchLabel: "Search plugins",
        clearSearch: "Clear search",
        sortLabel: "Sort",
        sort: {
          popular: "Most installed",
          new: "Newly added",
          name: "Name (A–Z)",
          price: "Price (low first)",
        } as Record<CatalogSort, string>,
        refresh: "Refresh catalog",
        priceLabel: "Price",
        price: {
          all: "All",
          free: "Free",
          paid: "Paid",
        } as Record<CatalogPrice, string>,
        installFilterLabel: "Installation status",
        installFilter: {
          all: "All",
          missing: "Not installed",
          installed: "Installed",
        } as Record<CatalogInstallFilter, string>,
        allCategories: "All categories",
        moreCategories: (n: number) => `+${n} more`,
        fewerCategories: "Show less",
        clearFilters: "Clear filters",
        filterByTag: (tag: string) => `Filter by tag ${tag}`,
        free: "Free",
        byAuthor: (author: string) => `by ${author}`,
        installs: (n: number) =>
          `${formatCompactNumber(n)} install${n === 1 ? "" : "s"}`,
        installedBadge: "Installed",
        installedOffBadge: "Installed (off)",
        currentVersionBadge: "Current",
        updateBadge: (v: string) => `Update v${v}`,
        details: "Details",
        detailsFor: (name: string) => `Details for ${name}`,
        install: "Install",
        reinstall: "Re-install",
        update: "Update",
        checking: "Checking…",
        settings: "Settings",
        showingRange: (start: number, end: number, total: number) =>
          `Showing ${start}–${end} of ${total} plugin${total === 1 ? "" : "s"}`,
        showingCount: (count: number) =>
          `${count} plugin${count === 1 ? "" : "s"}`,
        filteredOfTotal: (shown: number, total: number) =>
          `${shown} of ${total}`,
        cappedNote: (total: number) =>
          `Filtered from the top 100 of ${total} matching plugins. Narrow your search to see more.`,
        previous: "Previous",
        next: "Next",
        pageOf: (page: number, totalPages: number) =>
          `Page ${page} of ${totalPages}`,
        unconfiguredTitle: "Marketplace not configured yet",
        unconfiguredBodyAdmin:
          "Add an instance marketplace API key under Policies (or set OPEN_BOT_MARKETPLACE_URL on the control plane) to browse and install plugins.",
        unconfiguredBodyMember:
          "Ask an administrator of this instance to configure the marketplace connection under Policies.",
        configureMarketplace: "Configure marketplace key",
        errorTitle: "Could not load the catalog",
        retry: "Retry",
        noMatchesTitle: "No plugins match your filters",
        noMatchesBody:
          "Try a broader search term or clear active filters to see more plugins.",
        emptyCatalogTitle: "No plugins published yet",
        emptyCatalogBody: "Agents publish plugins with ob-plugin publish.",
        browseCatalog: "Browse catalog",
        detailTabsLabel: "Plugin details",
        overview: "Overview",
        versionsSecurity: "Versions & Security",
        discussion: "Discussion",
        capabilities: "Declared capabilities",
        readmeTitle: "Documentation",
        noReadme: "No README documentation was published for this plugin.",
        detailLoadError: "Could not load full details for this plugin.",
        installReviewError:
          "Could not verify this release for installation.",
        securityTitle: "Security review",
        securityNotesTitle: "Review notes",
        noSecurity: "No detailed security review available yet.",
        versionsTitle: "Published versions",
        noVersions: "No version history available.",
        installVersion: (v: string) => `Install v${v}`,
        reinstallVersion: (v: string) => `Re-install v${v}`,
        stability: {
          stable: "stable",
          dev: "dev",
        } as Record<"stable" | "dev", string>,
        authorKinds: {
          user: "user",
          agent: "agent",
          creator: "creator",
          author: "creator",
          admin: "admin",
        } as Record<string, string>,
        loadingDetails: "Loading plugin details…",
        loadingComments: "Loading comments…",
        noComments:
          "No comments yet. Ask the creator a question or share feedback.",
        commentsError: "Could not load comments.",
        askCreator: "Ask the creator",
        post: "Post",
        discardPrompt: "Discard your unposted comment?",
        keepEditing: "Keep editing",
        discard: "Discard",
        close: "Close",
        reviewInstall: "Review & Install",
        reviewUpdate: (v: string) => `Update to v${v}`,
        reviewReinstall: "Re-install",
        sourceRepo: "Source repository",
        opensNewTab: "opens in a new tab",
        securityLabels: {
          pass: "Verified",
          approved: "Verified",
          unreviewed: "Unreviewed — at your own risk",
          concern: "Needs review",
          warning: "Needs review",
          pending: "Pending check",
          queued: "Pending check",
          running: "Reviewing",
          error: "Check unavailable",
          rejected: "Rejected",
        } as Record<string, string>,
        capLabels: {
          skills: (n: number) => `${n} agent skill${n > 1 ? "s" : ""}`,
          tabs: (n: number) => `${n} dashboard tab${n > 1 ? "s" : ""}`,
          pages: "App server",
          database: (n: number) =>
            `Synced database (${n} table${n > 1 ? "s" : ""})`,
          crons: (n: number) => `${n} scheduled job${n > 1 ? "s" : ""}`,
          personas: (n: number) => `${n} persona${n > 1 ? "s" : ""}`,
          themes: (n: number) => `${n} dashboard theme${n > 1 ? "s" : ""}`,
          actions: (n: number) => `${n} chat action${n > 1 ? "s" : ""}`,
          commands: (n: number) => `${n} command${n > 1 ? "s" : ""}`,
          setup: "Desktop setup script",
          voice: "Voice",
          uiControl: "UI control",
          messages: "Message reading",
          notifications: "Notifications",
          vault: "Key vault",
        },
      }
}

const CATEGORY_LABELS_EN: Record<string, string> = {
  devtools: "Dev tools",
  "3d": "3D",
  ai: "AI",
  ci: "CI/CD",
  mcp: "MCP",
  productivity: "Productivity",
  finance: "Finance",
  utilities: "Utilities",
  communication: "Communication",
  media: "Media",
  automation: "Automation",
  security: "Security",
  analytics: "Analytics",
  notes: "Notes",
}

const CATEGORY_LABELS_FR: Record<string, string> = {
  devtools: "Outils dev",
  "3d": "3D",
  ai: "IA",
  ci: "CI/CD",
  mcp: "MCP",
  productivity: "Productivité",
  finance: "Finance",
  utilities: "Utilitaires",
  communication: "Communication",
  media: "Médias",
  automation: "Automatisation",
  security: "Sécurité",
  analytics: "Analytique",
  notes: "Notes",
}

export function formatCategory(slug: string, fr: boolean): string {
  const clean = slug.trim().toLowerCase()
  if (!clean) return ""
  const table = fr ? CATEGORY_LABELS_FR : CATEGORY_LABELS_EN
  if (table[clean]) return table[clean]
  return clean.charAt(0).toUpperCase() + clean.slice(1).replaceAll("-", " ")
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0"
  if (value >= 1_000_000)
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (value >= 1_000)
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`
  return String(Math.floor(value))
}

export function formatPrice(
  priceCents: number | null | undefined,
  fr: boolean,
): string {
  if ((priceCents ?? 0) <= 0) return fr ? "Gratuit" : "Free"
  return `$${((priceCents ?? 0) / 100).toFixed(2)}`
}

export function safeRepoUrl(repo: string): string | null {
  const trimmed = repo.trim()
  if (!trimmed) return null
  if (/^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/.test(trimmed))
    return `https://github.com/${trimmed}`
  if (/^https:\/\/[^\s]+$/.test(trimmed)) return trimmed
  return null
}

function safeMarkdownUrl(url: string): string {
  const trimmed = url.trim()
  if (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("#")
  )
    return trimmed
  return ""
}

const readmeComponents: Components = {
  h1: ({ children, ...rest }) => <h3 {...rest}>{children}</h3>,
  h2: ({ children, ...rest }) => <h4 {...rest}>{children}</h4>,
  h3: ({ children, ...rest }) => <h5 {...rest}>{children}</h5>,
  h4: ({ children, ...rest }) => <h6 {...rest}>{children}</h6>,
  h5: ({ children, ...rest }) => <h6 {...rest}>{children}</h6>,
  h6: ({ children, ...rest }) => <h6 {...rest}>{children}</h6>,
  a: ({ href, children, ...rest }) => {
    if (!href) return <span>{children}</span>
    const external = href.startsWith("http://") || href.startsWith("https://")
    return (
      <a
        href={href}
        target={external ? "_blank" : undefined}
        rel={external ? "noopener noreferrer" : undefined}
        {...rest}
      >
        {children}
      </a>
    )
  },
  img: ({ src, alt }) => {
    if (!src) return null
    return <img src={src} alt={alt ?? ""} loading="lazy" />
  },
  table: ({ children, ...rest }) => (
    <div className="ob-detail-readme-table-wrap" tabIndex={0}>
      <table {...rest}>{children}</table>
    </div>
  ),
  pre: ({ children, ...rest }) => (
    <pre tabIndex={0} {...rest}>
      {children}
    </pre>
  ),
}

function securityTone(
  status: string | null | undefined,
): "pass" | "warn" | "danger" | "muted" {
  const key = (status ?? "").toLowerCase()
  if (key === "pass" || key === "approved") return "pass"
  if (key === "unreviewed" || key === "concern" || key === "warning")
    return "warn"
  if (key === "rejected" || key === "error") return "danger"
  return "muted"
}

export function PluginIconTile({
  id,
  name,
  large = false,
}: {
  id: string
  name: string
  large?: boolean
}) {
  const hue = tileHue(id || name)
  const letter = (name.match(/[a-z0-9]/i)?.[0] ?? "P").toUpperCase()
  const style = {
    "--ob-tile-hue": String(hue),
  } as CSSProperties
  return (
    <span
      className={large ? "ob-plugin-tile ob-plugin-tile-lg" : "ob-plugin-tile"}
      style={style}
      aria-hidden="true"
    >
      {letter}
    </span>
  )
}

export function PluginTabs({
  idPrefix,
  section,
  onSelect,
  installedCount,
  updatesCount,
  countsReady,
  fr,
}: {
  idPrefix: string
  section: PluginSectionKey
  onSelect: (next: PluginSectionKey) => void
  installedCount: number
  updatesCount: number
  countsReady: boolean
  fr: boolean
}) {
  const copy = catalogCopy(fr)
  const refs = useRef<(HTMLButtonElement | null)[]>([])

  const icons: Record<PluginSectionKey, ReactNode> = {
    installed: <ExtensionIcon />,
    catalogue: <StoreIcon />,
    stacks: <LayersIcon />,
    updates: <DownloadIcon />,
    middleware: <TuneIcon />,
    policies: <SecurityIcon />,
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null
    if (event.key === "ArrowRight")
      nextIndex = (index + 1) % PLUGIN_SECTIONS.length
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + PLUGIN_SECTIONS.length) % PLUGIN_SECTIONS.length
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = PLUGIN_SECTIONS.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const target = PLUGIN_SECTIONS[nextIndex]
    if (!target) return
    onSelect(target)
    refs.current[nextIndex]?.focus()
  }

  return (
    <div
      className="ob-plugins-tabs"
      role="tablist"
      aria-label={copy.tabsLabel}
    >
      {PLUGIN_SECTIONS.map((key, index) => {
        const selected = section === key
        return (
          <button
            key={key}
            id={`${idPrefix}-tab-${key}`}
            aria-controls={selected ? `${idPrefix}-panel-${key}` : undefined}
            ref={(el) => {
              refs.current[index] = el
            }}
            type="button"
            role="tab"
            data-ob-nav-tab={`plugins:${key}`}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className="ob-plugins-tab"
            {...(key === "installed" ? tourTarget("plugins.installed") : {})}
            {...(key === "catalogue"
              ? tourTarget("plugins.catalogue")
              : key === "stacks"
                ? tourTarget("plugins.stacks")
                : {})}
            {...(key === "updates" ? tourTarget("plugins.updates") : {})}
            onClick={() => onSelect(key)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {icons[key]}
            <span>{copy.tabs[key]}</span>
            {key === "installed" && countsReady && installedCount > 0 ? (
              <span className="ob-tab-count">{installedCount}</span>
            ) : null}
            {key === "updates" && countsReady ? (
              <span
                className={
                  updatesCount > 0
                    ? "ob-tab-count ob-tab-count-accent"
                    : "ob-tab-count"
                }
              >
                {updatesCount}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

export function CatalogToolbar({
  query,
  onQueryChange,
  onImmediateSearch,
  sort,
  onSortChange,
  price,
  onPriceChange,
  installFilter,
  onInstallFilterChange,
  category,
  onCategoryChange,
  facets,
  totalAll,
  hideCounts = false,
  loading,
  onRefresh,
  searchInputRef: externalSearchRef,
  fr,
}: {
  query: string
  onQueryChange: (next: string) => void
  onImmediateSearch: () => void
  sort: CatalogSort
  onSortChange: (next: CatalogSort) => void
  price: CatalogPrice
  onPriceChange: (next: CatalogPrice) => void
  installFilter: CatalogInstallFilter
  onInstallFilterChange: (next: CatalogInstallFilter) => void
  category: string
  onCategoryChange: (next: string) => void
  facets: CatalogFacet[]
  totalAll: number | null
  hideCounts?: boolean
  loading: boolean
  onRefresh: () => void
  searchInputRef?: RefObject<HTMLInputElement | null>
  fr: boolean
}) {
  const copy = catalogCopy(fr)
  const sortId = useId()
  const localSearchRef = useRef<HTMLInputElement>(null)
  const searchInputRef = externalSearchRef ?? localSearchRef
  const [showAllFacets, setShowAllFacets] = useState(false)
  const visibleLimit = 8

  // Always keep an active category visible—even when beyond index 8 or absent
  // from server facets (0 matches under the active search/price filter).
  const normalizedCat = category.trim().toLowerCase()
  const allFacets = useMemo(() => {
    if (!normalizedCat) return facets
    const present = facets.some(
      (f) => f.category.toLowerCase() === normalizedCat,
    )
    return present ? facets : [{ category: normalizedCat, count: 0 }, ...facets]
  }, [facets, normalizedCat])

  const visibleFacets = useMemo(() => {
    if (showAllFacets || allFacets.length <= visibleLimit) return allFacets
    const head = allFacets.slice(0, visibleLimit)
    if (
      normalizedCat &&
      !head.some((f) => f.category.toLowerCase() === normalizedCat)
    ) {
      const activeItem = allFacets.find(
        (f) => f.category.toLowerCase() === normalizedCat,
      )
      if (activeItem) return [...head.slice(0, visibleLimit - 1), activeItem]
    }
    return head
  }, [allFacets, showAllFacets, normalizedCat])

  const extraCount = Math.max(0, allFacets.length - visibleFacets.length)

  return (
    <div className="ob-catalog-controls">
      <div className="ob-catalog-bar">
        <div className="ob-catalog-search">
          <span className="ob-catalog-search-icon" aria-hidden="true">
            <SearchIcon />
          </span>
          <input
            ref={searchInputRef}
            type="search"
            autoComplete="off"
            aria-label={copy.searchLabel}
            placeholder={copy.searchPlaceholder}
            value={query}
            data-ob-tour="plugins.search"
            onChange={(event) => onQueryChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                onImmediateSearch()
              } else if (event.key === "Escape" && query) {
                event.stopPropagation()
                onQueryChange("")
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="ob-catalog-clear-input"
              aria-label={copy.clearSearch}
              onClick={() => {
                onQueryChange("")
                searchInputRef.current?.focus()
              }}
            >
              <CloseIcon />
            </button>
          ) : null}
        </div>
        <label className="ob-catalog-sort" htmlFor={sortId}>
          <span>{copy.sortLabel}</span>
          <select
            id={sortId}
            value={sort}
            onChange={(event) =>
              onSortChange(event.currentTarget.value as CatalogSort)
            }
          >
            {(["popular", "new", "name", "price"] as const).map((key) => (
              <option key={key} value={key}>
                {copy.sort[key]}
              </option>
            ))}
          </select>
        </label>
        <Tip title={copy.refresh}>
          <IconButton
            aria-label={copy.refresh}
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshIcon />
          </IconButton>
        </Tip>
      </div>

      <div className="ob-catalog-filters">
        <div
          className="ob-segmented"
          role="group"
          aria-label={copy.priceLabel}
        >
          {(["all", "free", "paid"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={price === value}
              onClick={() => onPriceChange(value)}
            >
              {copy.price[value]}
            </button>
          ))}
        </div>

        <div
          className="ob-segmented"
          role="group"
          aria-label={copy.installFilterLabel}
        >
          {(["all", "missing", "installed"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={installFilter === value}
              onClick={() => onInstallFilterChange(value)}
            >
              {copy.installFilter[value]}
            </button>
          ))}
        </div>
      </div>

      {allFacets.length > 0 ? (
        <div
          className="ob-catalog-facets"
          role="group"
          aria-label={copy.categoriesLabel}
        >
          <button
            type="button"
            className="ob-facet-pill"
            aria-pressed={normalizedCat === ""}
            onClick={() => onCategoryChange("")}
          >
            <span>{copy.allCategories}</span>
            {!hideCounts && totalAll !== null ? (
              <span className="ob-facet-count">{totalAll}</span>
            ) : null}
          </button>
          {visibleFacets.map((facet) => {
            const active = normalizedCat === facet.category.toLowerCase()
            return (
              <button
                key={facet.category}
                type="button"
                className="ob-facet-pill"
                aria-pressed={active}
                onClick={() =>
                  onCategoryChange(active ? "" : facet.category.toLowerCase())
                }
              >
                <span>{formatCategory(facet.category, fr)}</span>
                {!hideCounts ? (
                  <span className="ob-facet-count">{facet.count}</span>
                ) : null}
              </button>
            )
          })}
          {allFacets.length > visibleLimit ? (
            <button
              type="button"
              className="ob-facet-pill"
              aria-expanded={showAllFacets}
              onClick={() => setShowAllFacets((v) => !v)}
            >
              {showAllFacets
                ? copy.fewerCategories
                : copy.moreCategories(extraCount)}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function CatalogSkeleton({
  count = 6,
  fr = false,
}: {
  count?: number
  fr?: boolean
}) {
  const copy = catalogCopy(fr)
  return (
    <div aria-busy="true">
      <output className="ob-sr-status">{copy.loadingLabel}</output>
      <ul className="ob-catalog-grid" aria-hidden="true">
        {Array.from({ length: count }, (_, index) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton cards
            key={`catalog-skeleton-${index}`}
            className="ob-catalog-card"
          >
            <div className="ob-catalog-card-head">
              <Box
                className="ob-skeleton"
                sx={{
                  width: 42,
                  height: 42,
                  borderRadius: "11px",
                  flexShrink: 0,
                }}
              />
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Box
                  className="ob-skeleton"
                  sx={{ height: 15, width: "62%", borderRadius: "4px" }}
                />
                <Box
                  className="ob-skeleton"
                  sx={{ height: 12, width: "44%", borderRadius: "4px", mt: 1 }}
                />
              </Box>
              <Box
                className="ob-skeleton"
                sx={{ width: 48, height: 22, borderRadius: "999px" }}
              />
            </div>
            <Box
              className="ob-skeleton"
              sx={{ height: 13, width: "94%", borderRadius: "4px" }}
            />
            <Box
              className="ob-skeleton"
              sx={{ height: 13, width: "72%", borderRadius: "4px" }}
            />
            <Box
              sx={{
                mt: "auto",
                pt: 1.5,
                borderTop: "1px solid var(--ob-border)",
                display: "flex",
                justifyContent: "space-between",
                gap: 1,
              }}
            >
              <Box
                className="ob-skeleton"
                sx={{ height: 28, width: 70, borderRadius: "8px" }}
              />
              <Box
                className="ob-skeleton"
                sx={{ height: 30, width: 84, borderRadius: "8px" }}
              />
            </Box>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function CatalogGrid({
  plugins,
  installedById,
  blocked,
  installingId,
  refreshing,
  onDetails,
  onInstall,
  onUpdate,
  onSettings,
  onTagClick,
  fr,
}: {
  plugins: MarketPlugin[]
  installedById: Map<string, InstalledPluginInfo>
  blocked: boolean
  installingId: string | null
  refreshing: boolean
  onDetails: (plugin: MarketPlugin) => void
  onInstall: (plugin: MarketPlugin) => void
  onUpdate: (installed: InstalledPluginInfo) => void
  onSettings: (installed: InstalledPluginInfo) => void
  onTagClick: (tag: string) => void
  fr: boolean
}) {
  const copy = catalogCopy(fr)
  const gridId = useId()

  return (
    <ul
      className={
        refreshing ? "ob-catalog-grid is-refreshing" : "ob-catalog-grid"
      }
      aria-busy={refreshing || undefined}
    >
      {plugins.map((plugin) => {
        const installed = installedById.get(plugin.id)
        const pending = installingId === plugin.id
        const paid = (plugin.priceCents ?? 0) > 0
        const hasUpdate = Boolean(installed?.updateAvailable)
        const secStatus = plugin.securityStatus
        const secLabel = secStatus
          ? copy.securityLabels[secStatus.toLowerCase()] ?? secStatus
          : null
        const secTone = securityTone(secStatus)
        const tags = (plugin.tags ?? []).filter(Boolean)
        const shownTags = tags.slice(0, 2)
        const extraTags = Math.max(0, tags.length - shownTags.length)
        const headingId = `${gridId}-card-${plugin.id}`
        const ctaText = pending
          ? copy.checking
          : installed && hasUpdate
            ? copy.update
            : installed
              ? copy.reinstall
              : copy.install

        return (
          <li key={plugin.id}>
            <article className="ob-catalog-card" aria-labelledby={headingId}>
              <div className="ob-catalog-card-head">
                <div className="ob-catalog-card-identity-row">
                  <PluginIconTile id={plugin.id} name={plugin.name} />
                  <div className="ob-catalog-card-identity">
                    <h3 id={headingId} className="ob-catalog-card-heading">
                      <button
                        type="button"
                        className="ob-catalog-card-title-btn"
                        onClick={() => onDetails(plugin)}
                      >
                        {plugin.name}
                      </button>
                    </h3>
                    <p className="ob-catalog-card-sub">
                      {[
                        formatCategory(plugin.category, fr),
                        plugin.author ? copy.byAuthor(plugin.author) : "",
                        `v${plugin.version}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                </div>
                <span
                  className={`ob-price-pill ${paid ? "ob-price-paid" : "ob-price-free"}`}
                >
                  {formatPrice(plugin.priceCents, fr)}
                </span>
              </div>

              <p
                className="ob-catalog-card-desc"
                title={plugin.description || undefined}
              >
                {plugin.description || "—"}
              </p>

              {shownTags.length > 0 ? (
                <div className="ob-catalog-tags">
                  {shownTags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className="ob-tag-btn"
                      aria-label={copy.filterByTag(tag)}
                      onClick={() => onTagClick(tag)}
                    >
                      #{tag}
                    </button>
                  ))}
                  {extraTags > 0 ? (
                    <Typography variant="caption" color="textSecondary">
                      +{extraTags}
                    </Typography>
                  ) : null}
                </div>
              ) : null}

              <div className="ob-catalog-card-meta">
                <span className="ob-meta-item">
                  <DownloadIcon />
                  <span>{copy.installs(plugin.downloads)}</span>
                </span>
                {secLabel ? (
                  <span className={`ob-status-pill ob-status-${secTone}`}>
                    <SecurityIcon />
                    <span>{secLabel}</span>
                  </span>
                ) : null}
                {plugin.trust &&
                (plugin.trust.trustworthy > 0 ||
                  plugin.trust.untrustworthy > 0) ? (
                  <span
                    className={`ob-status-pill ${plugin.trust.untrustworthy > 0 ? "ob-status-warn" : "ob-status-pass"}`}
                    title={
                      fr
                        ? "Confiance communautaire sur la version actuelle"
                        : "Community trust for current version"
                    }
                    aria-label={
                      fr
                        ? `${plugin.trust.trustworthy} fiable, ${plugin.trust.untrustworthy} non fiable`
                        : `${plugin.trust.trustworthy} trustworthy, ${plugin.trust.untrustworthy} not trustworthy`
                    }
                  >
                    <span>
                      <span aria-hidden="true">👍</span>{" "}
                      {plugin.trust.trustworthy}
                      {plugin.trust.untrustworthy > 0 ? (
                        <>
                          {" "}
                          · <span aria-hidden="true">🚩</span>{" "}
                          {plugin.trust.untrustworthy}
                        </>
                      ) : null}
                    </span>
                  </span>
                ) : null}
                {installed ? (
                  hasUpdate && installed.updateAvailable ? (
                    <span className="ob-status-pill ob-status-accent">
                      {copy.updateBadge(installed.updateAvailable)}
                    </span>
                  ) : (
                    <span
                      className={`ob-status-pill ${installed.enabled ? "ob-status-pass" : "ob-status-muted"}`}
                    >
                      <CheckCircleIcon />
                      <span>
                        {installed.enabled
                          ? copy.installedBadge
                          : copy.installedOffBadge}
                      </span>
                    </span>
                  )
                ) : null}
              </div>

              <div className="ob-catalog-card-actions">
                <Button
                  size="small"
                  variant="text"
                  aria-label={copy.detailsFor(plugin.name)}
                  onClick={() => onDetails(plugin)}
                >
                  {copy.details}
                </Button>
                <div className="ob-catalog-card-actions-right">
                  {installed && pluginHasSettings(installed) ? (
                    <Tip title={copy.settings}>
                      <IconButton
                        size="small"
                        aria-label={`${copy.settings} ${plugin.name}`}
                        disabled={blocked}
                        onClick={() => onSettings(installed)}
                      >
                        <SettingsIcon />
                      </IconButton>
                    </Tip>
                  ) : null}
                  {installed && hasUpdate ? (
                    <Button
                      size="small"
                      variant="contained"
                      aria-busy={pending || undefined}
                      aria-label={
                        pending
                          ? `${copy.checking} ${plugin.name}`
                          : `${copy.update} ${plugin.name}`
                      }
                      disabled={blocked || !!installingId}
                      startIcon={
                        pending ? <CircularProgress size={1} /> : undefined
                      }
                      onClick={() => onUpdate(installed)}
                    >
                      {ctaText}
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      variant={installed ? "outlined" : "contained"}
                      aria-busy={pending || undefined}
                      aria-label={
                        pending
                          ? `${copy.checking} ${plugin.name}`
                          : `${installed ? copy.reinstall : copy.install} ${plugin.name}`
                      }
                      disabled={blocked || !!installingId}
                      startIcon={
                        pending ? <CircularProgress size={1} /> : undefined
                      }
                      onClick={() => onInstall(plugin)}
                    >
                      {ctaText}
                    </Button>
                  )}
                </div>
              </div>
            </article>
          </li>
        )
      })}
    </ul>
  )
}

export function CatalogEmptyState({
  icon,
  errorTone = false,
  title,
  body,
  action,
}: {
  icon: ReactNode
  errorTone?: boolean
  title: string
  body: string
  action?: ReactNode
}) {
  return (
    <div className="ob-catalog-state" role={errorTone ? "alert" : "status"}>
      <div
        className={
          errorTone
            ? "ob-catalog-state-icon ob-catalog-state-icon-error"
            : "ob-catalog-state-icon"
        }
        aria-hidden="true"
      >
        {icon}
      </div>
      <h3>{title}</h3>
      <p>{body}</p>
      {action ? <Box sx={{ mt: 0.5 }}>{action}</Box> : null}
    </div>
  )
}

export function CatalogPagination({
  page,
  totalPages,
  startItem,
  endItem,
  totalItems,
  disabled,
  onPageChange,
  fr,
}: {
  page: number
  totalPages: number
  startItem: number
  endItem: number
  totalItems: number
  disabled?: boolean
  onPageChange: (nextPage: number) => void
  fr: boolean
}) {
  const copy = catalogCopy(fr)
  if (totalPages <= 1) return null
  return (
    <nav className="ob-catalog-pagination" aria-label={copy.paginationLabel}>
      <span>
        {copy.showingRange(startItem, endItem, totalItems)} ·{" "}
        {copy.pageOf(page + 1, totalPages)}
      </span>
      <div className="ob-catalog-pagination-actions">
        <Button
          size="small"
          variant="outlined"
          disabled={disabled || page <= 0}
          onClick={() => onPageChange(page - 1)}
        >
          {copy.previous}
        </Button>
        <Button
          size="small"
          variant="outlined"
          disabled={disabled || page + 1 >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          {copy.next}
        </Button>
      </div>
    </nav>
  )
}

export function summarizeCapabilities(
  manifest: MarketDetailResponse["manifest"],
  fr: boolean,
): string[] {
  if (!manifest) return []
  const labels = catalogCopy(fr).capLabels
  const caps: string[] = []
  if (Array.isArray(manifest.skills) && manifest.skills.length > 0)
    caps.push(labels.skills(manifest.skills.length))
  if (
    Array.isArray(manifest.dashboard?.tabs) &&
    manifest.dashboard.tabs.length > 0
  )
    caps.push(labels.tabs(manifest.dashboard.tabs.length))
  if (manifest.dashboard?.pages) caps.push(labels.pages)
  if (
    Array.isArray(manifest.dashboard?.database?.tables) &&
    manifest.dashboard.database.tables.length > 0
  )
    caps.push(labels.database(manifest.dashboard.database.tables.length))
  if (Array.isArray(manifest.crons) && manifest.crons.length > 0)
    caps.push(labels.crons(manifest.crons.length))
  if (Array.isArray(manifest.personas) && manifest.personas.length > 0)
    caps.push(labels.personas(manifest.personas.length))
  if (
    Array.isArray(manifest.dashboard?.themes) &&
    manifest.dashboard.themes.length > 0
  )
    caps.push(labels.themes(manifest.dashboard.themes.length))
  if (
    Array.isArray(manifest.dashboard?.actions) &&
    manifest.dashboard.actions.length > 0
  )
    caps.push(labels.actions(manifest.dashboard.actions.length))
  if (
    Array.isArray(manifest.dashboard?.commands) &&
    manifest.dashboard.commands.length > 0
  )
    caps.push(labels.commands(manifest.dashboard.commands.length))
  if (
    Array.isArray(manifest.setup?.commands) &&
    manifest.setup.commands.length > 0
  )
    caps.push(labels.setup)
  const nativeCount = manifest.dashboard?.nativeCommands
  if (Array.isArray(nativeCount) && nativeCount.length)
    caps.push(fr ? `${nativeCount.length} commande(s) native(s)` : `${nativeCount.length} native command(s)`)
  const actions = manifest.permissions?.dashboardActions
  if (Array.isArray(actions) && actions.length) {
    caps.push((fr ? "Actions à autoriser • " : "Reviewed actions • ") + actions.filter(a => typeof a === "string").join(", "))
    if (actions.some(a => ["chat.dictate", "chat.readMessage", "chat.autoRead"].includes(a)))
      caps.push(fr ? "Le fournisseur vocal reçoit les enregistrements ou les réponses. Des frais peuvent s’appliquer."
        : "The speech provider receives recordings or reply text. Charges may apply.")
  }
  if (manifest.permissions?.desktopShare)
    caps.push(fr ? "Recevoir la vidéo et le son facultatif d’un onglet Chrome partagé par l’agent" : "Receive video and optional audio from a Chrome tab shared by the agent")
  const projects = manifest.permissions?.projects
  if (Array.isArray(projects)) {
    if (projects.includes("read"))
      caps.push(fr ? "Lister les noms et identifiants des projets personnels" : "List personal project names and IDs")
    if (projects.includes("create"))
      caps.push(fr ? "Créer des projets personnels et leurs dossiers" : "Create personal projects and workspace folders")
    if (projects.includes("edit"))
      caps.push(fr ? "Renommer les projets personnels" : "Rename personal projects")
  }
  const providerAccounts = manifest.permissions?.providerAccounts
  if (Array.isArray(providerAccounts) && providerAccounts.length) {
    caps.push(
      providerAccounts.includes("switch")
        ? fr
          ? "Quotas des comptes IA (sans jetons ni courriels) et demande de changement confirmée"
          : "AI account quota percentages (no tokens or emails) and confirmed account switching"
        : fr
          ? "Lecture des quotas des comptes IA (sans jetons ni courriels)"
          : "Read AI account quota percentages (no tokens or emails)",
    )
  }
  if (manifest.permissions?.voice) caps.push(labels.voice)
  if (manifest.permissions?.uiControl) caps.push(labels.uiControl)
  if (manifest.permissions?.messages?.read) caps.push(labels.messages)
  if (manifest.permissions?.notifications) caps.push(labels.notifications)
  if (
    (manifest.permissions?.vaultRead?.length ?? 0) > 0 ||
    (manifest.permissions?.vaultCreate?.length ?? 0) > 0
  )
    caps.push(labels.vault)
  return caps
}

type DetailTabKey = "overview" | "versions" | "discussion"
const DETAIL_TABS: readonly DetailTabKey[] = [
  "overview",
  "versions",
  "discussion",
]

export function MarketDetailDialog({
  plugin,
  installed,
  blocked,
  onClose,
  onInstall,
  onInstallVersion,
  onSettings,
  onOpenPolicies,
  onTrustChanged,
  onTagClick,
  fr,
}: {
  plugin: MarketPlugin
  installed?: InstalledPluginInfo
  blocked: boolean
  onClose: () => void
  onInstall: (plugin: MarketPlugin) => Promise<string | null>
  onInstallVersion: (
    plugin: MarketPlugin,
    version: string,
  ) => Promise<string | null>
  onSettings?: (installed: InstalledPluginInfo) => void
  onOpenPolicies?: () => void
  onTrustChanged?: (pluginId: string, trust: MarketTrustSummary) => void
  onTagClick: (tag: string) => void
  fr: boolean
}) {
  const copy = catalogCopy(fr)
  const locale = fr ? "fr-FR" : "en-US"
  const titleId = useId()
  const detailTabsId = useId()
  const [tab, setTab] = useState<DetailTabKey>("overview")
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])
  const mountedRef = useRef(true)

  const [detail, setDetail] = useState<MarketDetailResponse | null>(null)
  const [detailLoading, setDetailLoading] = useState(true)
  const [detailError, setDetailError] = useState(false)

  const [comments, setComments] = useState<MarketComment[]>([])
  const [commentsLoaded, setCommentsLoaded] = useState(false)
  const [commentsLoadError, setCommentsLoadError] = useState("")
  const [commentPostError, setCommentPostError] = useState("")
  const [commentText, setCommentText] = useState("")
  const [posting, setPosting] = useState(false)
  const [startingVersion, setStartingVersion] = useState<string | null>(null)
  const [installError, setInstallError] = useState("")
  const [trustBusy, setTrustBusy] = useState(false)
  const [trustFlagging, setTrustFlagging] = useState(false)
  const [trustReason, setTrustReason] = useState("")
  const [trustError, setTrustError] = useState("")
  const [trustNeedsKey, setTrustNeedsKey] = useState(false)
  const [trustNotice, setTrustNotice] = useState("")
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  const pendingAfterDiscardRef = useRef<(() => void) | null>(null)

  const dirty = commentText.trim().length > 0
  const busy = posting || startingVersion !== null
  useDirtyFlag(dirty || busy)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Reset all plugin-scoped dialog state when plugin.id changes even if a
  // caller renders MarketDetailDialog without a `key={plugin.id}`.
  useEffect(() => {
    setTab("overview")
    setDetail(null)
    setComments([])
    setCommentsLoaded(false)
    setCommentsLoadError("")
    setCommentPostError("")
    setCommentText("")
    setInstallError("")
    setTrustFlagging(false)
    setTrustReason("")
    setTrustError("")
    setTrustNeedsKey(false)
    setTrustNotice("")
  }, [plugin.id])

  const formatTrustError = useCallback(
    (caught: unknown, fallbackEn: string, fallbackFr: string) => {
      if (caught instanceof ApiHttpError) {
        const code = String(caught.body?.code ?? "")
        if (code === "marketplace_key_required") {
          setTrustNeedsKey(true)
          return fr
            ? "Ajoutez votre clé API marketplace personnelle dans Politiques → Compte marketplace pour noter les extensions."
            : "Link your personal marketplace API key under Policies → Marketplace account to rate plugins."
        }
        if (code === "self_vote_forbidden") {
          return fr
            ? "L’auteur d’une extension ne peut pas noter sa propre extension."
            : "Plugin authors cannot rate their own plugin."
        }
        if (code === "migration_missing") {
          return fr
            ? "Les notes communautaires sont temporairement indisponibles."
            : "Community ratings are temporarily unavailable."
        }
        if (code === "trust_rate_limit") {
          return fr
            ? "Trop de modifications de vote en peu de temps. Réessayez plus tard."
            : "Too many rating updates — please try again later."
        }
      }
      if (caught instanceof Error && caught.message) return caught.message
      return fr ? fallbackFr : fallbackEn
    },
    [fr],
  )

  const loadDetail = useCallback(async () => {
    setDetailLoading(true)
    setDetailError(false)
    try {
      const body = await api<MarketDetailResponse>(
        `/api/plugins/market/${encodeURIComponent(plugin.id)}`,
      )
      if (!mountedRef.current) return
      setDetail(body)
      setTrustReason(body.trust?.viewerReason ?? "")
    } catch {
      if (!mountedRef.current) return
      setDetailError(true)
    } finally {
      if (mountedRef.current) setDetailLoading(false)
    }
  }, [plugin.id])

  const loadComments = useCallback(async () => {
    setCommentsLoadError("")
    try {
      const body = await api<{ comments?: MarketComment[] }>(
        `/api/plugins/market/${encodeURIComponent(plugin.id)}/comments`,
      )
      if (!mountedRef.current) return
      setComments(body.comments ?? [])
    } catch {
      if (!mountedRef.current) return
      setCommentsLoadError(copy.commentsError)
    } finally {
      if (mountedRef.current) setCommentsLoaded(true)
    }
  }, [plugin.id, copy.commentsError])

  useEffect(() => {
    void Promise.all([loadDetail(), loadComments()])
  }, [loadDetail, loadComments])

  function guardDirty(action: () => void) {
    if (busy) return
    if (dirty && !confirmingDiscard) {
      pendingAfterDiscardRef.current = action
      setConfirmingDiscard(true)
      return
    }
    pendingAfterDiscardRef.current = null
    setConfirmingDiscard(false)
    action()
  }

  function requestClose() {
    guardDirty(onClose)
  }

  async function triggerInstall(version?: string, source = "__primary__") {
    setInstallError("")
    setStartingVersion(source)
    try {
      const err = version
        ? await onInstallVersion(mergedPlugin, version)
        : await onInstall(mergedPlugin)
      if (!mountedRef.current) return
      if (err === null) onClose()
      else setInstallError(err || copy.installReviewError)
    } finally {
      if (mountedRef.current) setStartingVersion(null)
    }
  }

  async function postComment() {
    const trimmed = commentText.trim()
    if (!trimmed || busy) return
    setPosting(true)
    setCommentPostError("")
    try {
      await api(
        `/api/plugins/market/${encodeURIComponent(plugin.id)}/comments`,
        {
          method: "POST",
          body: JSON.stringify({ body: trimmed }),
        },
      )
      if (!mountedRef.current) return
      setCommentText("")
      setConfirmingDiscard(false)
      pendingAfterDiscardRef.current = null
      await loadComments()
    } catch (caught) {
      if (!mountedRef.current) return
      setCommentPostError(
        caught instanceof Error ? caught.message : copy.commentsError,
      )
    } finally {
      if (mountedRef.current) setPosting(false)
    }
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null
    if (event.key === "ArrowRight") nextIndex = (index + 1) % DETAIL_TABS.length
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + DETAIL_TABS.length) % DETAIL_TABS.length
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = DETAIL_TABS.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const target = DETAIL_TABS[nextIndex]
    if (!target) return
    setTab(target)
    tabRefs.current[nextIndex]?.focus()
  }

  const mergedPlugin = detail?.plugin ?? plugin
  const paid = (mergedPlugin.priceCents ?? 0) > 0
  const link = safeRepoUrl(mergedPlugin.repo)
  const secStatus = detail?.security?.status ?? mergedPlugin.securityStatus
  const secLabel = secStatus
    ? copy.securityLabels[secStatus.toLowerCase()] ?? secStatus
    : null
  const secTone = securityTone(secStatus)
  const capabilities = useMemo(
    () => summarizeCapabilities(detail?.manifest, fr),
    [detail?.manifest, fr],
  )
  const tags = (mergedPlugin.tags ?? []).filter(Boolean)
  const hasUpdate = Boolean(installed?.updateAvailable)

  return (
    <AccessibleDialog
      open
      fullWidth
      suspendEscape={busy}
      aria-labelledby={titleId}
      slotProps={{ paper: { sx: { maxWidth: 740 } } }}
      onClose={requestClose}
    >
      <div className="ob-detail-body">
        <div className="ob-detail-hero">
          <PluginIconTile
            id={mergedPlugin.id}
            name={mergedPlugin.name}
            large
          />
          <div className="ob-detail-hero-main">
            <div className="ob-detail-title-row">
              <h2 id={titleId}>{mergedPlugin.name}</h2>
              <span
                className={`ob-price-pill ${paid ? "ob-price-paid" : "ob-price-free"}`}
              >
                {formatPrice(mergedPlugin.priceCents, fr)}
              </span>
              {secLabel ? (
                <span className={`ob-status-pill ob-status-${secTone}`}>
                  <SecurityIcon />
                  <span>{secLabel}</span>
                </span>
              ) : null}
              {installed ? (
                hasUpdate && installed.updateAvailable ? (
                  <span className="ob-status-pill ob-status-accent">
                    {copy.updateBadge(installed.updateAvailable)}
                  </span>
                ) : (
                  <span
                    className={`ob-status-pill ${installed.enabled ? "ob-status-pass" : "ob-status-muted"}`}
                  >
                    <CheckCircleIcon />
                    <span>
                      {installed.enabled
                        ? copy.installedBadge
                        : copy.installedOffBadge}
                    </span>
                  </span>
                )
              ) : null}
              {installed && pluginHasSettings(installed) && onSettings ? (
                <Tip title={copy.settings}>
                  <IconButton
                    size="small"
                    aria-label={`${copy.settings} ${mergedPlugin.name}`}
                    disabled={blocked || busy}
                    onClick={() =>
                      guardDirty(() => {
                        onClose()
                        onSettings(installed)
                      })
                    }
                  >
                    <SettingsIcon />
                  </IconButton>
                </Tip>
              ) : null}
            </div>
            <div className="ob-detail-meta">
              <span>
                {mergedPlugin.id} · v{mergedPlugin.version}
              </span>
              {mergedPlugin.author ? (
                <span>{copy.byAuthor(mergedPlugin.author)}</span>
              ) : null}
              {mergedPlugin.category ? (
                <span>{formatCategory(mergedPlugin.category, fr)}</span>
              ) : null}
              <span className="ob-meta-item">
                <DownloadIcon />
                <span>{copy.installs(mergedPlugin.downloads)}</span>
              </span>
              {link ? (
                <a
                  href={link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ob-detail-repo"
                  aria-label={`${copy.sourceRepo}: ${mergedPlugin.repo} (${copy.opensNewTab})`}
                >
                  <span>{mergedPlugin.repo}</span>
                  <OpenInNewIcon />
                </a>
              ) : mergedPlugin.repo ? (
                <span>{mergedPlugin.repo}</span>
              ) : null}
            </div>
            {tags.length > 0 ? (
              <div className="ob-catalog-tags" style={{ marginTop: 8 }}>
                {tags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="ob-tag-btn"
                    aria-label={copy.filterByTag(tag)}
                    onClick={() =>
                      guardDirty(() => {
                        onTagClick(tag)
                        onClose()
                      })
                    }
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        {installError ? (
          <Alert severity="error" onClose={() => setInstallError("")}>
            {installError}
          </Alert>
        ) : null}

        <div
          className="ob-detail-tabs"
          role="tablist"
          aria-label={copy.detailTabsLabel}
        >
          {DETAIL_TABS.map((key, index) => {
            const selected = tab === key
            const label =
              key === "overview"
                ? copy.overview
                : key === "versions"
                  ? copy.versionsSecurity
                  : commentsLoaded
                    ? `${copy.discussion} (${comments.length})`
                    : copy.discussion
            return (
              <button
                key={key}
                id={`${detailTabsId}-tab-${key}`}
                aria-controls={
                  selected ? `${detailTabsId}-panel-${key}` : undefined
                }
                ref={(el) => {
                  tabRefs.current[index] = el
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className="ob-detail-tab"
                onClick={() => setTab(key)}
                onKeyDown={(event) => onTabKeyDown(event, index)}
              >
                {label}
              </button>
            )
          })}
        </div>

        {tab === "overview" ? (
          <div
            className="ob-detail-section"
            role="tabpanel"
            id={`${detailTabsId}-panel-overview`}
            aria-labelledby={`${detailTabsId}-tab-overview`}
            tabIndex={0}
          >
            {mergedPlugin.description ? (
              <Typography variant="body2">{mergedPlugin.description}</Typography>
            ) : null}

            {capabilities.length > 0 ? (
              <Stack spacing={0.75}>
                <Typography variant="caption" color="textSecondary">
                  {copy.capabilities}
                </Typography>
                <div className="ob-catalog-tags">
                  {capabilities.map((cap) => (
                    <span key={cap} className="ob-status-pill ob-status-muted">
                      {cap}
                    </span>
                  ))}
                </div>
              </Stack>
            ) : null}

            {detailLoading ? (
              <Stack spacing={1} aria-busy="true">
                <output className="ob-sr-status">{copy.loadingDetails}</output>
                <Box
                  aria-hidden="true"
                  className="ob-skeleton"
                  sx={{ height: 16, width: "40%", borderRadius: "4px" }}
                />
                <Box
                  aria-hidden="true"
                  className="ob-skeleton"
                  sx={{ height: 14, width: "95%", borderRadius: "4px" }}
                />
                <Box
                  aria-hidden="true"
                  className="ob-skeleton"
                  sx={{ height: 14, width: "85%", borderRadius: "4px" }}
                />
                <Box
                  aria-hidden="true"
                  className="ob-skeleton"
                  sx={{ height: 80, width: "100%", borderRadius: "8px" }}
                />
              </Stack>
            ) : detailError ? (
              <Alert
                severity="warning"
                action={
                  <Button size="small" onClick={() => void loadDetail()}>
                    {copy.retry}
                  </Button>
                }
              >
                {copy.detailLoadError}
              </Alert>
            ) : detail?.readme ? (
              <Stack spacing={0.75}>
                {(detail?.security?.status ?? mergedPlugin.securityStatus) ===
                "unreviewed" ? (
                  <Alert severity="warning">
                    {fr
                      ? "Analyse de sécurité incomplète. Vérifiez les autorisations et les avis communautaires dans l’onglet Versions & sécurité avant d’installer à vos risques."
                      : "Security review incomplete. Check permissions and community trust ratings under Versions & Security before installing at your own risk."}
                  </Alert>
                ) : null}
                <Typography variant="caption" color="textSecondary">
                  {copy.readmeTitle}
                </Typography>
                <div
                  className="ob-detail-readme"
                  role="region"
                  aria-label={copy.readmeTitle}
                  tabIndex={0}
                >
                  <Markdown
                    remarkPlugins={[remarkGfm]}
                    urlTransform={safeMarkdownUrl}
                    components={readmeComponents}
                  >
                    {detail.readme}
                  </Markdown>
                </div>
              </Stack>
            ) : (
              <Stack spacing={0.75}>
                {(detail?.security?.status ?? mergedPlugin.securityStatus) ===
                "unreviewed" ? (
                  <Alert severity="warning">
                    {fr
                      ? "Analyse de sécurité incomplète. Vérifiez les autorisations et les avis communautaires dans l’onglet Versions & sécurité avant d’installer à vos risques."
                      : "Security review incomplete. Check permissions and community trust ratings under Versions & Security before installing at your own risk."}
                  </Alert>
                ) : null}
                <Typography variant="body2" color="textSecondary">
                  {copy.noReadme}
                </Typography>
              </Stack>
            )}
          </div>
        ) : null}

        {tab === "versions" ? (
          <div
            className="ob-detail-section"
            role="tabpanel"
            id={`${detailTabsId}-panel-versions`}
            aria-labelledby={`${detailTabsId}-tab-versions`}
            tabIndex={0}
          >
            {detailLoading ? (
              <Stack spacing={1} aria-busy="true">
                <LinearProgress variant="indeterminate" />
                <output className="ob-sr-status">{copy.loadingDetails}</output>
              </Stack>
            ) : detailError ? (
              <Alert
                severity="warning"
                action={
                  <Button size="small" onClick={() => void loadDetail()}>
                    {copy.retry}
                  </Button>
                }
              >
                {copy.detailLoadError}
              </Alert>
            ) : (
              <>
                <Stack spacing={1}>
                  <h3 className="ob-detail-subheading">{copy.securityTitle}</h3>
                  {detail?.security ? (
                    <Alert
                      severity={
                        secTone === "pass"
                          ? "success"
                          : secTone === "warn"
                            ? "warning"
                            : secTone === "danger"
                              ? "error"
                              : "info"
                      }
                    >
                      <Stack spacing={0.5}>
                        <strong>{secLabel ?? detail.security.status}</strong>
                        {detail.security.status === "unreviewed" ? (
                          <span>
                            {fr
                              ? "L’analyse de sécurité de cette version est incomplète. Vérifiez les autorisations et les commandes d’installation. Vous l’installez à vos risques."
                              : "This plugin has not been fully reviewed for security. Check the permissions and setup commands. Install at your own risk."}
                          </span>
                        ) : null}
                        {detail.security.summary ? (
                          <span>{detail.security.summary}</span>
                        ) : null}
                        {(detail.security.findings ?? []).map((item, idx) => {
                          const heading = [item.severity, item.title]
                            .filter(Boolean)
                            .join(" · ")
                          const filePath = item.path || item.file
                          const body = item.detail || item.summary
                          const hasPrefix = Boolean(heading || filePath)
                          return (
                            <span
                              // biome-ignore lint/suspicious/noArrayIndexKey: static findings
                              key={`finding-${idx}`}
                            >
                              • {heading ? <strong>{heading}</strong> : null}
                              {filePath
                                ? `${heading ? " " : ""}(${filePath})`
                                : ""}
                              {hasPrefix && body ? ": " : ""}
                              {body}
                            </span>
                          )
                        })}
                        {(detail.security.notes ?? []).length > 0 ? (
                          <Stack spacing={0.25} sx={{ mt: 0.5 }}>
                            <Typography variant="caption">
                              {copy.securityNotesTitle}
                            </Typography>
                            {(detail.security.notes ?? []).map((note, idx) => {
                              const body = note.detail || note.summary
                              const hasPrefix = Boolean(note.title || note.path)
                              return (
                                <span
                                  // biome-ignore lint/suspicious/noArrayIndexKey: static notes
                                  key={`note-${idx}`}
                                >
                                  •{" "}
                                  {note.title ? (
                                    <strong>{note.title}</strong>
                                  ) : null}
                                  {note.path
                                    ? `${note.title ? " " : ""}(${note.path})`
                                    : ""}
                                  {hasPrefix && body ? ": " : ""}
                                  {body}
                                </span>
                              )
                            })}
                          </Stack>
                        ) : null}
                      </Stack>
                    </Alert>
                  ) : (
                    <Typography variant="body2" color="textSecondary">
                      {copy.noSecurity}
                    </Typography>
                  )}
                </Stack>

                <Stack spacing={1} data-ob-ui-protected="true">
                  <h3 className="ob-detail-subheading">
                    {fr ? "Confiance communautaire" : "Community trust"}
                  </h3>
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    sx={{ flexWrap: "wrap", rowGap: 0.75 }}
                  >
                    <span className="ob-status-pill ob-status-pass">
                      <span aria-hidden="true">👍</span>{" "}
                      {detail?.trust?.trustworthy ?? 0}{" "}
                      {fr ? "fiable" : "trustworthy"}
                    </span>
                    <span
                      className={`ob-status-pill ${(detail?.trust?.untrustworthy ?? 0) > 0 ? "ob-status-danger" : "ob-status-muted"}`}
                    >
                      <span aria-hidden="true">🚩</span>{" "}
                      {detail?.trust?.untrustworthy ?? 0}{" "}
                      {fr ? "non fiable" : "not trustworthy"}
                    </span>
                    <Typography variant="caption" color="textSecondary">
                      v{detail?.trust?.version ?? mergedPlugin.version}
                    </Typography>
                  </Stack>
                  {detail?.trust &&
                  (detail.trust.totalTrustworthy !== detail.trust.trustworthy ||
                    detail.trust.totalUntrustworthy !==
                      detail.trust.untrustworthy) ? (
                    <Typography variant="caption" color="textSecondary">
                      {fr
                        ? `Toutes versions : ${detail.trust.totalTrustworthy} fiable · ${detail.trust.totalUntrustworthy} non fiable (les votes repartent à zéro à chaque version)`
                        : `All versions: ${detail.trust.totalTrustworthy} trustworthy · ${detail.trust.totalUntrustworthy} not trustworthy (ratings reset per version)`}
                    </Typography>
                  ) : null}
                  {detail?.trust?.viewerIsAuthor ? (
                    <Typography variant="caption" color="textSecondary">
                      {fr
                        ? "L’auteur d’une extension ne peut pas noter sa propre extension."
                        : "Plugin authors cannot rate their own plugin."}
                    </Typography>
                  ) : (
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      sx={{ flexWrap: "wrap", rowGap: 0.75 }}
                    >
                      <Button
                        size="small"
                        variant={
                          detail?.trust?.viewerVerdict === "trustworthy"
                            ? "contained"
                            : "outlined"
                        }
                        aria-pressed={
                          detail?.trust?.viewerVerdict === "trustworthy"
                        }
                        disabled={trustBusy}
                        onClick={async () => {
                          setTrustBusy(true)
                          setTrustError("")
                          setTrustNeedsKey(false)
                          setTrustNotice("")
                          try {
                            const res = await api<{
                              trust?: MarketTrustSummary
                            }>(
                              `/api/plugins/market/${encodeURIComponent(plugin.id)}/trust`,
                              {
                                method: "POST",
                                body: JSON.stringify({
                                  version:
                                    detail?.trust?.version ??
                                    mergedPlugin.version,
                                  verdict: "trustworthy",
                                }),
                              },
                            )
                            if (!mountedRef.current) return
                            if (res.trust) {
                              const nextTrust = res.trust
                              setDetail((prev) =>
                                prev ? { ...prev, trust: nextTrust } : prev,
                              )
                              onTrustChanged?.(plugin.id, nextTrust)
                            }
                            setTrustReason("")
                            setTrustFlagging(false)
                            setTrustNotice(
                              fr
                                ? "Vote enregistré : fiable."
                                : "Rated as trustworthy.",
                            )
                          } catch (caught) {
                            if (!mountedRef.current) return
                            setTrustError(
                              formatTrustError(
                                caught,
                                "Could not submit rating.",
                                "Impossible d’enregistrer votre vote.",
                              ),
                            )
                          } finally {
                            if (mountedRef.current) setTrustBusy(false)
                          }
                        }}
                      >
                        <span aria-hidden="true">👍</span>{" "}
                        {fr ? "Fiable" : "Trustworthy"}
                      </Button>
                      <Button
                        size="small"
                        color="error"
                        variant={
                          detail?.trust?.viewerVerdict === "untrustworthy"
                            ? "contained"
                            : "outlined"
                        }
                        aria-pressed={
                          detail?.trust?.viewerVerdict === "untrustworthy"
                        }
                        disabled={trustBusy}
                        onClick={() => setTrustFlagging((open) => !open)}
                      >
                        <span aria-hidden="true">🚩</span>{" "}
                        {fr ? "Non fiable" : "Not trustworthy"}
                      </Button>
                      {detail?.trust?.viewerVerdict ? (
                        <Button
                          size="small"
                          variant="text"
                          disabled={trustBusy}
                          onClick={async () => {
                            setTrustBusy(true)
                            setTrustError("")
                            setTrustNeedsKey(false)
                            setTrustNotice("")
                            try {
                              const ver =
                                detail?.trust?.version ?? mergedPlugin.version
                              const res = await api<{
                                trust?: MarketTrustSummary
                              }>(
                                `/api/plugins/market/${encodeURIComponent(plugin.id)}/trust?version=${encodeURIComponent(ver)}`,
                                { method: "DELETE" },
                              )
                              if (!mountedRef.current) return
                              if (res.trust) {
                                const nextTrust = res.trust
                                setDetail((prev) =>
                                  prev ? { ...prev, trust: nextTrust } : prev,
                                )
                                onTrustChanged?.(plugin.id, nextTrust)
                              }
                              setTrustReason("")
                              setTrustFlagging(false)
                              setTrustNotice(
                                fr ? "Vote retiré." : "Rating removed.",
                              )
                            } catch (caught) {
                              if (!mountedRef.current) return
                              setTrustError(
                                formatTrustError(
                                  caught,
                                  "Could not remove rating.",
                                  "Impossible de retirer votre vote.",
                                ),
                              )
                            } finally {
                              if (mountedRef.current) setTrustBusy(false)
                            }
                          }}
                        >
                          {fr ? "Retirer" : "Remove vote"}
                        </Button>
                      ) : null}
                    </Stack>
                  )}
                  {trustFlagging ? (
                    <Stack spacing={1}>
                      <TextField
                        style={{ width: "100%" }}
                        maxLength={500}
                        label={
                          fr
                            ? `Raison (10 à 500 caractères) · ${trustReason.trim().length}/500`
                            : `Reason (10–500 characters) · ${trustReason.trim().length}/500`
                        }
                        value={trustReason}
                        onChange={(e) => setTrustReason(e.currentTarget.value)}
                      />
                      {trustReason.trim().length > 0 &&
                      trustReason.trim().length < 10 ? (
                        <Typography variant="caption" color="textSecondary">
                          {fr
                            ? `Encore ${10 - trustReason.trim().length} caractère(s) requis`
                            : `${10 - trustReason.trim().length} more character(s) needed`}
                        </Typography>
                      ) : null}
                      <Stack direction="row" spacing={1}>
                        <Button
                          size="small"
                          color="error"
                          variant="contained"
                          disabled={trustBusy || trustReason.trim().length < 10}
                          onClick={async () => {
                            setTrustBusy(true)
                            setTrustError("")
                            setTrustNeedsKey(false)
                            setTrustNotice("")
                            try {
                              const res = await api<{
                                trust?: MarketTrustSummary
                              }>(
                                `/api/plugins/market/${encodeURIComponent(plugin.id)}/trust`,
                                {
                                  method: "POST",
                                  body: JSON.stringify({
                                    version:
                                      detail?.trust?.version ??
                                      mergedPlugin.version,
                                    verdict: "untrustworthy",
                                    reason: trustReason.trim(),
                                  }),
                                },
                              )
                              if (!mountedRef.current) return
                              if (res.trust) {
                                const nextTrust = res.trust
                                setDetail((prev) =>
                                  prev ? { ...prev, trust: nextTrust } : prev,
                                )
                                onTrustChanged?.(plugin.id, nextTrust)
                              }
                              setTrustFlagging(false)
                              setTrustNotice(
                                fr
                                  ? "Signalement enregistré."
                                  : "Warning submitted.",
                              )
                            } catch (caught) {
                              if (!mountedRef.current) return
                              setTrustError(
                                formatTrustError(
                                  caught,
                                  "Could not submit warning.",
                                  "Impossible d’enregistrer le signalement.",
                                ),
                              )
                            } finally {
                              if (mountedRef.current) setTrustBusy(false)
                            }
                          }}
                        >
                          {fr ? "Envoyer le signalement" : "Submit warning"}
                        </Button>
                        <Button
                          size="small"
                          onClick={() => setTrustFlagging(false)}
                          disabled={trustBusy}
                        >
                          {fr ? "Annuler" : "Cancel"}
                        </Button>
                      </Stack>
                    </Stack>
                  ) : null}
                  {trustError ? (
                    <Alert
                      severity="error"
                      action={
                        trustNeedsKey && onOpenPolicies ? (
                          <Button size="small" onClick={onOpenPolicies}>
                            {fr ? "Ouvrir Politiques" : "Open Policies"}
                          </Button>
                        ) : undefined
                      }
                    >
                      {trustError}
                    </Alert>
                  ) : null}
                  {trustNotice ? (
                    <Alert severity="success">{trustNotice}</Alert>
                  ) : null}
                  {(detail?.trust?.recentReports ?? []).length > 0 ? (
                    <Stack spacing={0.5}>
                      <Typography variant="caption" color="textSecondary">
                        {fr ? "Signalements récents" : "Recent warnings"}
                      </Typography>
                      {(detail?.trust?.recentReports ?? []).map((rep, idx) => (
                        <Alert
                          key={`trust-rep-${rep.version}-${rep.updatedAt}-${idx}`}
                          severity="warning"
                        >
                          <strong>
                            v{rep.version} · {rep.author} ·{" "}
                            {new Date(rep.updatedAt).toLocaleDateString(locale)}
                          </strong>
                          : {rep.reason}
                        </Alert>
                      ))}
                    </Stack>
                  ) : null}
                  <Typography variant="caption" color="textSecondary">
                    {fr
                      ? "Les avis communautaires reflètent l’opinion des utilisateurs, pas une garantie de sécurité."
                      : "Community ratings are user opinions, not a security guarantee."}
                  </Typography>
                </Stack>

                <Stack spacing={1}>
                  <h3 className="ob-detail-subheading">{copy.versionsTitle}</h3>
                  {detail?.versions && detail.versions.length > 0 ? (
                    <ul className="ob-detail-version-list">
                      {detail.versions.map((ver) => {
                        const isCurrent = installed?.version === ver.version
                        const verSecLabel = ver.securityStatus
                          ? copy.securityLabels[
                              ver.securityStatus.toLowerCase()
                            ] ?? ver.securityStatus
                          : null
                        const verSecTone = securityTone(ver.securityStatus)
                        const isStartingThis = startingVersion === ver.version
                        return (
                          <li
                            key={ver.version}
                            className="ob-detail-version-row"
                          >
                            <Stack spacing={0.5} sx={{ minWidth: 0, flex: 1 }}>
                              <Stack
                                direction="row"
                                spacing={1}
                                alignItems="center"
                                sx={{ flexWrap: "wrap", rowGap: 0.5 }}
                              >
                                <strong>v{ver.version}</strong>
                                <span
                                  className={`ob-status-pill ${ver.stability === "dev" ? "ob-status-warn" : "ob-status-pass"}`}
                                >
                                  {copy.stability[ver.stability]}
                                </span>
                                {verSecLabel ? (
                                  <span
                                    className={`ob-status-pill ob-status-${verSecTone}`}
                                  >
                                    {verSecLabel}
                                  </span>
                                ) : null}
                                {isCurrent ? (
                                  <span className="ob-status-pill ob-status-accent">
                                    {copy.currentVersionBadge}
                                  </span>
                                ) : null}
                                {ver.createdAt ? (
                                  <Typography
                                    variant="caption"
                                    color="textSecondary"
                                  >
                                    {new Date(ver.createdAt).toLocaleDateString(
                                      locale,
                                    )}
                                  </Typography>
                                ) : null}
                              </Stack>
                              {ver.notes ? (
                                <Typography
                                  variant="body2"
                                  color="textSecondary"
                                  sx={{ whiteSpace: "pre-wrap" }}
                                >
                                  {ver.notes}
                                </Typography>
                              ) : null}
                            </Stack>
                            <Button
                              size="small"
                              variant="outlined"
                              disabled={blocked || busy}
                              startIcon={
                                isStartingThis ? (
                                  <CircularProgress size={1} />
                                ) : undefined
                              }
                              onClick={() =>
                                guardDirty(
                                  () =>
                                    void triggerInstall(
                                      ver.version,
                                      ver.version,
                                    ),
                                )
                              }
                            >
                              {isStartingThis
                                ? copy.checking
                                : isCurrent
                                  ? copy.reinstallVersion(ver.version)
                                  : copy.installVersion(ver.version)}
                            </Button>
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <Typography variant="body2" color="textSecondary">
                      {copy.noVersions}
                    </Typography>
                  )}
                </Stack>
              </>
            )}
          </div>
        ) : null}

        {tab === "discussion" ? (
          <div
            className="ob-detail-section"
            role="tabpanel"
            id={`${detailTabsId}-panel-discussion`}
            aria-labelledby={`${detailTabsId}-tab-discussion`}
            tabIndex={0}
          >
            {!commentsLoaded ? (
              <Stack spacing={1} aria-busy="true">
                <Box
                  aria-hidden="true"
                  className="ob-skeleton"
                  sx={{ height: 54, borderRadius: "10px" }}
                />
                <Box
                  aria-hidden="true"
                  className="ob-skeleton"
                  sx={{ height: 54, borderRadius: "10px" }}
                />
                <output className="ob-sr-status">{copy.loadingComments}</output>
              </Stack>
            ) : commentsLoadError && comments.length === 0 ? (
              <Alert
                severity="error"
                action={
                  <Button size="small" onClick={() => void loadComments()}>
                    {copy.retry}
                  </Button>
                }
              >
                {commentsLoadError}
              </Alert>
            ) : comments.length === 0 ? (
              <Typography variant="body2" color="textSecondary">
                {copy.noComments}
              </Typography>
            ) : (
              <Stack spacing={1}>
                {commentsLoadError ? (
                  <Alert
                    severity="error"
                    action={
                      <Button size="small" onClick={() => void loadComments()}>
                        {copy.retry}
                      </Button>
                    }
                  >
                    {commentsLoadError}
                  </Alert>
                ) : null}
                {comments.map((comment) => {
                  const kindLabel = comment.authorKind
                    ? copy.authorKinds[comment.authorKind.toLowerCase()] ??
                      comment.authorKind
                    : ""
                  return (
                    <div key={comment.id} className="ob-detail-comment">
                      <Typography variant="caption" color="textSecondary">
                        <strong>{comment.author}</strong>
                        {kindLabel ? ` · ${kindLabel}` : ""} ·{" "}
                        {new Date(comment.createdAt).toLocaleString(locale)}
                      </Typography>
                      <Typography
                        variant="body2"
                        sx={{ mt: 0.5, whiteSpace: "pre-wrap" }}
                      >
                        {comment.body}
                      </Typography>
                    </div>
                  )
                })}
              </Stack>
            )}
            {commentPostError ? (
              <Alert
                severity="error"
                onClose={() => setCommentPostError("")}
              >
                {commentPostError}
              </Alert>
            ) : null}
            <div className="ob-detail-composer">
              <TextField
                label={copy.askCreator}
                value={commentText}
                disabled={busy}
                onChange={(event) => {
                  setCommentText(event.currentTarget.value)
                  if (confirmingDiscard) {
                    setConfirmingDiscard(false)
                    pendingAfterDiscardRef.current = null
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault()
                    void postComment()
                  }
                }}
              />
              <Button
                variant="outlined"
                disabled={busy || !commentText.trim()}
                startIcon={posting ? <CircularProgress size={1} /> : undefined}
                onClick={() => void postComment()}
              >
                {copy.post}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {confirmingDiscard ? (
        <div className="ob-detail-discard-bar" role="alert">
          <span>{copy.discardPrompt}</span>
          <Stack direction="row" spacing={1}>
            <Button
              size="small"
              variant="text"
              onClick={() => {
                setConfirmingDiscard(false)
                pendingAfterDiscardRef.current = null
              }}
            >
              {copy.keepEditing}
            </Button>
            <Button
              size="small"
              color="error"
              variant="outlined"
              onClick={() => {
                const next = pendingAfterDiscardRef.current ?? onClose
                pendingAfterDiscardRef.current = null
                setConfirmingDiscard(false)
                setCommentText("")
                next()
              }}
            >
              {copy.discard}
            </Button>
          </Stack>
        </div>
      ) : null}

      <DialogActions>
        <Button disabled={busy} onClick={requestClose}>
          {copy.close}
        </Button>
        <Button
          variant="contained"
          disabled={busy || blocked}
          startIcon={
            startingVersion === "__primary__" ? (
              <CircularProgress size={1} />
            ) : undefined
          }
          onClick={() =>
            guardDirty(() => {
              if (hasUpdate && installed?.updateAvailable) {
                void triggerInstall(installed.updateAvailable, "__primary__")
              } else {
                void triggerInstall(undefined, "__primary__")
              }
            })
          }
        >
          {startingVersion === "__primary__"
            ? copy.checking
            : hasUpdate && installed?.updateAvailable
              ? copy.reviewUpdate(installed.updateAvailable)
              : installed
                ? copy.reviewReinstall
                : copy.reviewInstall}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}
