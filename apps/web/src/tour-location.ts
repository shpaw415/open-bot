import { catalogCopy, parsePluginSection } from "./plugin-catalog"
import type { PluginTab } from "./plugin-tabs"
import {
  CONFIG_GROUPS,
  CONFIG_TAB_LABELS,
  type ConfigTab,
  isConfigTab,
} from "./routes"
import { NAV } from "./texts"
import type { Box } from "./tour-targets"

export type TourTrailSegment = {
  /** Exact label rendered by the shell/UI control the user must look for. */
  ui: string
  /** Optional user-language gloss when the shell control is rendered in another language. */
  gloss?: string
  /** Optional BCP-47 language tag for `ui` when it differs from the user's tour language. */
  uiLang?: "fr" | "en"
  /** True for non-clickable section headings (omitted on compact mobile trails). */
  groupHeading?: boolean
}

export type TourPageLocation = {
  /** Canonical page key used to detect switches between distinct pages/tabs. */
  pageKey: string
  /** Natural user-language display name (for TTS narration and compact summaries). */
  pageLabel: string
  /** Actual on-screen UI label of the destination leaf. */
  uiPageLabel: string
  /** Navigation path segments from the menu to this page. */
  trail: TourTrailSegment[]
  /** Primary sidebar nav key (`data-ob-nav`), if the page belongs to a sidebar section. */
  primaryNav?: string
  /** Settings sidebar sub-link key (`data-ob-nav-sub`), for `/config` routes. */
  subNav?: ConfigTab | "overview"
  /** In-page tab or toolbar landmark key (`data-ob-nav-tab`), e.g. `admin:team`, `plugins:catalogue`. */
  tabNav?: string
}

export type NavLandmarks = {
  /** Visible navigation boxes to cut out of the spotlight scrim and outline. */
  boxes: Box[]
  /** Primary rail icon box when collapsed desktop rail is active (for callout anchoring). */
  railAnchor?: Box
  /** Mobile header trigger box when sidebar is hidden and drawer is closed. */
  mobileAnchor?: Box
  /** True when the desktop sidebar is collapsed to its icon-only rail (and drawer is closed). */
  rail: boolean
  /** True when highlighting the mobile menu button instead of a visible sidebar/drawer item. */
  mobileTrigger: boolean
  /** True when the temporary navigation Drawer (`aria-label="Navigation"`) is open and visible. */
  drawerOpen: boolean
  /** Right edge of the open navigation Drawer (for desktop card safe inset). */
  drawerRight?: number
  /** Element to scroll into view once per mount/step (e.g. a deep Settings sub-link). */
  scrollTarget?: HTMLElement
}

const EN_NAV: Record<keyof typeof NAV, string> = {
  home: "Home",
  chat: "Conversations",
  apps: "Apps",
  automations: "Automations",
  projects: "Projects",
  media: "Media",
  settings: "Settings",
  help: "Help",
  admin: "Admin",
}

const EN_CONFIG_GROUPS: Record<string, string> = {
  account: "Account & preferences",
  assistant: "Assistant",
  connexions: "Services & connections",
  capabilities: "Capabilities",
  plugins: "Plugins",
  avance: "Environment & security",
}

const EN_CONFIG_TABS: Record<ConfigTab, string> = {
  providers: "AI services",
  keys: "API keys",
  chat: "Model & reasoning",
  memory: "Memory",
  nav: "Browser assistant",
  media: "Media generation",
  voice: "Voice",
  language: "Plugin language",
  personas: "Custom assistants",
  packs: "Team packs",
  "team-projects": "Team projects",
  skills: "Skills",
  appearance: "Appearance",
  plugins: "Plugins",
  mcp: "Advanced connections",
  workers: "Workers",
  endpoints: "Public access & webhooks",
  backup: "Backup",
  hardware: "Resource usage",
  processes: "Processes",
  reports: "Reports",
  security: "Agent protection",
  sandbox: "Sandbox",
  account: "Sign-in & security",
  notifications: "Notifications",
}

/** Admin.tsx hardcodes English tab labels regardless of account language. */
const ADMIN_TAB_LABELS: Record<string, { ui: string; fr: string; en: string }> =
  {
    people: { ui: "People", fr: "Utilisateurs", en: "People" },
    usage: { ui: "Usage", fr: "Utilisation", en: "Usage" },
    improvements: { ui: "Improvements", fr: "Améliorations", en: "Improvements" },
    team: { ui: "Team", fr: "Équipe", en: "Team" },
    updates: { ui: "Updates", fr: "Mises à jour", en: "Updates" },
  }

const RESERVED_SEGMENTS = new Set([
  "apps",
  "dashboards",
  "automations",
  "admin",
  "config",
  "providers",
  "plugins",
  "dashboard",
  "help",
  "setup",
  "chat",
  "desktop",
  "projects",
  "media",
])

function segment(
  ui: string,
  userLabel?: string,
  options?: { uiLang?: "fr" | "en"; groupHeading?: boolean },
): TourTrailSegment {
  const same =
    !userLabel || userLabel.trim().toLowerCase() === ui.trim().toLowerCase()
  return {
    ui,
    gloss: same ? undefined : userLabel,
    uiLang: same ? undefined : options?.uiLang,
    groupHeading: options?.groupHeading,
  }
}

/** Format a gloss suffix cleanly, avoiding double parentheses like `Foo (MCP) (Bar)`. */
export function formatGloss(ui: string, gloss: string): string {
  return ui.includes("(") ? ` — ${gloss}` : ` (${gloss})`
}

/** Format a trail segment for compact plain-text surfaces (callout, step list, tests). */
export function formatTrailSegment(seg: TourTrailSegment): string {
  return seg.gloss ? `${seg.ui}${formatGloss(seg.ui, seg.gloss)}` : seg.ui
}

/** Join trail segments into a readable plain-text breadcrumb string. */
export function formatTrail(trail: TourTrailSegment[]): string {
  return trail.map(formatTrailSegment).join(" › ")
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function normalizePath(rawPage: string): { path: string; search: string } {
  const [rawPath, rawSearch = ""] = rawPage.split("?")
  const decoded = safeDecode(rawPath || "/")
  const trimmed = decoded.replace(/\/+$/, "") || "/"
  return { path: trimmed, search: rawSearch }
}

function humanizeSlug(slug: string): string {
  const cleaned = slug.replace(/^\/+|\/+$/g, "")
  if (!cleaned) return ""
  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
}

function canonicalPluginKey(path: string): string | null {
  if (path.includes(":")) return path.slice(1)
  const parts = path.slice(1).split("/").filter(Boolean)
  if (parts.length === 2 && !RESERVED_SEGMENTS.has(parts[0])) {
    return `${parts[0]}:${parts[1]}`
  }
  return null
}

/**
 * Canonical page key for detecting real page and top-level sub-tab switches.
 * - Normalizes legacy aliases, slash-form plugin routes (`/<plugin>/<tab>` -> `/<plugin>:<tab>`),
 *   and default tabs (`/admin?tab=people` -> `/admin`, `/config/plugins?tab=installed` -> `/config/plugins`,
 *   `?tab=catalog` -> `?tab=catalogue`).
 * - Keeps in-page modal/thread params (`?thread=`, `?job=new`, `?obpath=`) on the same key.
 */
export function tourPageKey(rawPage: string): string {
  const { path, search } = normalizePath(rawPage)
  const params = new URLSearchParams(search)
  if (path === "/dashboard") return "/"
  if (path === "/dashboards") return "/apps"
  if (path === "/providers") return "/config/providers"
  if (path === "/config/cron") return "/automations"
  if (path === "/admin") {
    const tab = params.get("tab") ?? ""
    return tab && tab !== "people" && tab in ADMIN_TAB_LABELS
      ? `/admin?tab=${tab}`
      : "/admin"
  }
  if (path === "/plugins" || path === "/config/plugins") {
    const rawTab = params.get("tab")
    if (!rawTab) return "/config/plugins"
    const section = parsePluginSection(rawTab)
    return section !== "installed"
      ? `/config/plugins?tab=${section}`
      : "/config/plugins"
  }
  const pluginKey = canonicalPluginKey(path)
  if (pluginKey) return `/${pluginKey}`
  return path
}

/**
 * Resolve any tour step page URL into its destination name, exact UI-matching
 * navigation path trail, and sidebar/tab landmark keys.
 */
export function resolveTourLocation(
  rawPage: string,
  fr: boolean,
  options?: {
    tabs?: PluginTab[]
    appOwner?: string
    mobile?: boolean
    /** Actual language rendered by localized views like Plugins.tsx (`me.language === "fr"`). */
    uiFr?: boolean
  },
): TourPageLocation {
  const { path, search } = normalizePath(rawPage)
  const params = new URLSearchParams(search)
  const pageKey = tourPageKey(rawPage)
  const uiFr = options?.uiFr ?? fr
  const navSeg = (key: keyof typeof NAV) =>
    segment(NAV[key], fr ? NAV[key] : EN_NAV[key], { uiLang: "fr" })
  const navWord = (key: keyof typeof NAV) => (fr ? NAV[key] : EN_NAV[key])

  if (pageKey === "/") {
    return {
      pageKey,
      pageLabel: navWord("home"),
      uiPageLabel: NAV.home,
      trail: [navSeg("home")],
      primaryNav: "home",
    }
  }

  if (pageKey === "/chat") {
    return {
      pageKey,
      pageLabel: navWord("chat"),
      uiPageLabel: NAV.chat,
      trail: [navSeg("chat")],
      primaryNav: "workspace:chat",
    }
  }

  if (pageKey === "/apps") {
    return {
      pageKey,
      pageLabel: navWord("apps"),
      uiPageLabel: NAV.apps,
      trail: [navSeg("apps")],
      primaryNav: "apps",
    }
  }

  if (pageKey === "/automations") {
    const isNew = params.get("job") === "new"
    const modalSeg = segment(
      "Nouvelle automatisation",
      fr ? "Nouvelle automatisation" : "New automation",
      { uiLang: "fr" },
    )
    return {
      pageKey,
      pageLabel: navWord("automations"),
      uiPageLabel: NAV.automations,
      trail: isNew ? [navSeg("automations"), modalSeg] : [navSeg("automations")],
      primaryNav: "automations",
    }
  }

  if (pageKey === "/projects") {
    return {
      pageKey,
      pageLabel: navWord("projects"),
      uiPageLabel: NAV.projects,
      trail: [navSeg("projects")],
      primaryNav: "workspace:projects",
    }
  }

  if (pageKey === "/media") {
    return {
      pageKey,
      pageLabel: navWord("media"),
      uiPageLabel: NAV.media,
      trail: [navSeg("media")],
      primaryNav: "workspace:media",
    }
  }

  if (pageKey === "/desktop") {
    const label = fr ? "Bureau virtuel" : "Virtual desktop"
    // /desktop is not a sidebar item (sidebar Conversations is inactive on /desktop);
    // users open it via the chat toolbar Desktop icon (or Environment sliders -> Ouvrir le bureau on mobile).
    const trail = options?.mobile
      ? [
          navSeg("chat"),
          segment("Environnement", fr ? "Environnement" : "Environment", {
            uiLang: "fr",
          }),
          segment("Ouvrir le bureau", fr ? "Ouvrir le bureau" : "Open desktop", {
            uiLang: "fr",
          }),
        ]
      : [navSeg("chat"), segment(fr ? "icône Bureau" : "Desktop icon")]
    return {
      pageKey,
      pageLabel: label,
      uiPageLabel: fr ? "Bureau" : "Desktop",
      trail,
    }
  }

  if (pageKey === "/help") {
    return {
      pageKey,
      pageLabel: navWord("help"),
      uiPageLabel: NAV.help,
      trail: [navSeg("help")],
      primaryNav: "help",
    }
  }

  if (pageKey === "/admin" || pageKey.startsWith("/admin?")) {
    const rawTab = params.get("tab") ?? ""
    const tab = rawTab in ADMIN_TAB_LABELS ? rawTab : "people"
    const tabMeta = ADMIN_TAB_LABELS[tab]
    const explicitTab = Boolean(rawTab && rawTab in ADMIN_TAB_LABELS)
    const tabSeg = explicitTab
      ? segment(tabMeta.ui, fr ? tabMeta.fr : tabMeta.en, { uiLang: "en" })
      : undefined
    const rootWord = navWord("admin")
    const tabWord = explicitTab ? (fr ? tabMeta.fr : tabMeta.en) : ""
    return {
      pageKey,
      pageLabel: tabWord ? `${rootWord} · ${tabWord}` : rootWord,
      uiPageLabel: explicitTab ? tabMeta.ui : NAV.admin,
      trail: tabSeg ? [navSeg("admin"), tabSeg] : [navSeg("admin")],
      primaryNav: "admin",
      tabNav: `admin:${tab}`,
    }
  }

  if (pageKey === "/config" || pageKey.startsWith("/config/")) {
    const basePath = pageKey.split("?")[0]
    const segmentKey = basePath.slice("/config".length).replace(/^\/+/, "")
    if (!segmentKey) {
      return {
        pageKey: "/config",
        pageLabel: navWord("settings"),
        uiPageLabel: NAV.settings,
        trail: [navSeg("settings")],
        primaryNav: "config",
        subNav: "overview",
      }
    }
    if (isConfigTab(segmentKey) && segmentKey !== "cron") {
      const group = CONFIG_GROUPS.find((g) => g.tabs.includes(segmentKey))
      const uiTab = CONFIG_TAB_LABELS[segmentKey]
      const userTab = fr ? uiTab : (EN_CONFIG_TABS[segmentKey] ?? uiTab)
      const trail: TourTrailSegment[] = [navSeg("settings")]
      if (group) {
        const uiGroup = group.label
        const userGroup = fr
          ? uiGroup
          : (EN_CONFIG_GROUPS[group.key] ?? uiGroup)
        if (uiGroup.toLowerCase() !== uiTab.toLowerCase()) {
          trail.push(
            segment(uiGroup, userGroup, { uiLang: "fr", groupHeading: true }),
          )
        }
      }
      trail.push(segment(uiTab, userTab, { uiLang: "fr" }))
      let tabNav: string | undefined
      let pageLabel = userTab
      let uiPageLabel = uiTab
      if (segmentKey === "plugins") {
        const rawTab = params.get("tab") ?? ""
        const section = parsePluginSection(rawTab)
        tabNav = `plugins:${section}`
        if (rawTab && section !== "installed") {
          const uiCopy = catalogCopy(uiFr).tabs[section]
          const userCopy = catalogCopy(fr).tabs[section]
          trail.push(
            segment(uiCopy, userCopy, { uiLang: uiFr ? "fr" : "en" }),
          )
          pageLabel = `${userTab} · ${userCopy}`
          uiPageLabel = uiCopy
        }
      }
      return {
        pageKey,
        pageLabel,
        uiPageLabel,
        trail,
        primaryNav: "config",
        subNav: segmentKey,
        tabNav,
      }
    }
    return {
      pageKey,
      pageLabel: navWord("settings"),
      uiPageLabel: NAV.settings,
      trail: [navSeg("settings")],
      primaryNav: "config",
    }
  }

  // Plugin pages: /<pluginId>:<tabId> or /<pluginId>/<tabId>
  const pluginKey = canonicalPluginKey(path)
  if (pluginKey) {
    const [pluginSlug, tabSlug] = pluginKey.split(":")
    const matchedTab = options?.tabs?.find(
      (t) =>
        t.key === pluginKey ||
        (t.pluginId === pluginSlug && t.tabId === tabSlug),
    )
    const appLabel =
      matchedTab?.title ||
      (options?.appOwner && tabSlug && tabSlug !== "home" && tabSlug !== "main"
        ? `${humanizeSlug(options.appOwner)} · ${humanizeSlug(tabSlug)}`
        : tabSlug && tabSlug !== "home" && tabSlug !== "main"
          ? `${humanizeSlug(pluginSlug)} · ${humanizeSlug(tabSlug)}`
          : humanizeSlug(options?.appOwner || pluginSlug || pluginKey))
    const obpath = params.get("obpath") ?? ""
    const subSegments = obpath
      .split("/")
      .map(humanizeSlug)
      .filter(Boolean)
      .map((name) => segment(name))
    return {
      pageKey: `/${matchedTab?.key ?? pluginKey}`,
      pageLabel: appLabel,
      uiPageLabel: appLabel,
      trail: [navSeg("apps"), segment(appLabel), ...subSegments],
      primaryNav: "apps",
    }
  }

  const fallback = humanizeSlug(path.slice(1)) || path
  return {
    pageKey,
    pageLabel: fallback,
    uiPageLabel: fallback,
    trail: [segment(fallback)],
  }
}

function visibleRect(
  el: HTMLElement,
  clipContainer?: HTMLElement | null,
): Box | null {
  if (!el.getClientRects().length) return null
  if (
    el.getAttribute("aria-hidden") === "true" ||
    el.closest('[aria-hidden="true"]')
  ) {
    return null
  }
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  let left = Math.max(0, r.left)
  let top = Math.max(0, r.top)
  let right = Math.min(window.innerWidth || r.right, r.right)
  let bottom = Math.min(window.innerHeight || r.bottom, r.bottom)
  if (clipContainer && clipContainer.getClientRects().length) {
    const c = clipContainer.getBoundingClientRect()
    left = Math.max(left, c.left)
    top = Math.max(top, c.top)
    right = Math.min(right, c.right)
    bottom = Math.min(bottom, c.bottom)
  }
  const width = right - left
  const height = bottom - top
  if (width < 4 || height < 4) return null
  return { x: left, y: top, width, height }
}

function overlapsTarget(box: Box, targets: Box[]): boolean {
  return targets.some((t) => {
    const ix = Math.max(
      0,
      Math.min(box.x + box.width, t.x + t.width) - Math.max(box.x, t.x),
    )
    const iy = Math.max(
      0,
      Math.min(box.y + box.height, t.y + t.height) - Math.max(box.y, t.y),
    )
    const area = ix * iy
    const minArea = Math.min(box.width * box.height, t.width * t.height)
    return minArea > 0 && area / minArea > 0.5
  })
}

function findInPageTabBox(
  tabNav: string | undefined,
  targetBoxes: Box[],
): Box | null {
  if (!tabNav) return null
  const main = document.getElementById("ob-main") ?? document.body
  const el = Array.from(
    main.querySelectorAll<HTMLElement>("[data-ob-nav-tab]"),
  ).find(
    (node) => node.dataset.obNavTab === tabNav && !node.closest("#ob-main-2"),
  )
  if (!el) return null
  const box = visibleRect(el, main === document.body ? undefined : main)
  return box && !overlapsTarget(box, targetBoxes) ? box : null
}

/**
 * Center a Settings sub-link inside `.ob-side-context` without scrolling ancestor
 * containers, so both the link and its group heading above remain visible.
 */
export function scrollNavSubIntoView(subEl: HTMLElement): void {
  const region = subEl.closest<HTMLElement>(".ob-side-context")
  if (region && region.scrollHeight > region.clientHeight) {
    const rRect = region.getBoundingClientRect()
    const eRect = subEl.getBoundingClientRect()
    const offset = eRect.top - rRect.top + region.scrollTop
    const targetTop = Math.max(
      0,
      Math.round(offset - (region.clientHeight - eRect.height) / 2),
    )
    region.scrollTop = targetTop
  } else {
    subEl.scrollIntoView?.({ block: "center", inline: "nearest" })
  }
}

/**
 * Locate the real visible navigation control(s) in the shell corresponding to `loc`
 * so the tour overlay can illuminate them through the spotlight mask.
 */
export function findNavLandmarks(
  loc: TourPageLocation,
  targetBoxes: Box[],
  options?: { includeInPageTabs?: boolean },
): NavLandmarks {
  if (typeof document === "undefined") {
    return { boxes: [], rail: false, mobileTrigger: false, drawerOpen: false }
  }

  const tabBox =
    options?.includeInPageTabs === false
      ? null
      : findInPageTabBox(loc.tabNav, targetBoxes)

  // 1. Check for an open navigation drawer FIRST (covers both mobile drawer and
  //    desktop rail Settings drawer so rings never paint behind the open drawer).
  const drawer = document.querySelector<HTMLElement>('[aria-label="Navigation"]')
  const drawerRect = drawer ? visibleRect(drawer) : null
  if (drawer && drawerRect && drawerRect.width > 40) {
    const boxes: Box[] = []
    let scrollTarget: HTMLElement | undefined
    if (loc.primaryNav) {
      const primaryEl = Array.from(
        drawer.querySelectorAll<HTMLElement>("[data-ob-nav]"),
      ).find((el) => el.dataset.obNav === loc.primaryNav)
      if (primaryEl) {
        const box = visibleRect(primaryEl, drawer)
        if (box && !overlapsTarget(box, targetBoxes)) boxes.push(box)
      }
      if (loc.subNav) {
        const subEl = Array.from(
          drawer.querySelectorAll<HTMLElement>("[data-ob-nav-sub]"),
        ).find((el) => el.dataset.obNavSub === loc.subNav)
        if (subEl) {
          scrollTarget = subEl
          const scrollRegion = subEl.closest<HTMLElement>(".ob-side-context")
          const box = visibleRect(subEl, scrollRegion ?? drawer)
          if (box && !overlapsTarget(box, targetBoxes)) boxes.push(box)
        }
      }
    }
    return {
      boxes,
      rail: false,
      mobileTrigger: false,
      drawerOpen: true,
      drawerRight: Math.round(drawerRect.x + drawerRect.width),
      scrollTarget,
    }
  }

  if (!loc.primaryNav) {
    return {
      boxes: tabBox ? [tabBox] : [],
      rail: false,
      mobileTrigger: false,
      drawerOpen: false,
    }
  }

  // 2. Desktop sidebar (expanded or collapsed icon rail).
  const sidebar = document.querySelector<HTMLElement>("aside.ob-sidebar")
  const sidebarVisible = !!sidebar && !!visibleRect(sidebar)

  if (sidebarVisible && sidebar) {
    const rail = sidebar.classList.contains("ob-rail")
    const boxes: Box[] = []
    let railAnchor: Box | undefined
    const primaryEl = Array.from(
      sidebar.querySelectorAll<HTMLElement>("[data-ob-nav]"),
    ).find((el) => el.dataset.obNav === loc.primaryNav)
    if (primaryEl) {
      const box = visibleRect(primaryEl, sidebar)
      if (box) {
        if (rail) railAnchor = box
        if (!overlapsTarget(box, targetBoxes)) boxes.push(box)
      }
    }

    let scrollTarget: HTMLElement | undefined
    if (rail && loc.subNav && loc.subNav !== "overview") {
      const subTrigger = sidebar.querySelector<HTMLElement>(
        '[data-ob-nav-sub-trigger="true"]',
      )
      if (subTrigger) {
        const box = visibleRect(subTrigger, sidebar)
        if (box && !overlapsTarget(box, targetBoxes)) {
          boxes.push(box)
          railAnchor = box
        }
      }
    } else if (!rail && loc.subNav) {
      const subEl = Array.from(
        sidebar.querySelectorAll<HTMLElement>("[data-ob-nav-sub]"),
      ).find((el) => el.dataset.obNavSub === loc.subNav)
      if (subEl) {
        scrollTarget = subEl
        const scrollRegion = subEl.closest<HTMLElement>(".ob-side-context")
        const box = visibleRect(subEl, scrollRegion ?? sidebar)
        if (box && !overlapsTarget(box, targetBoxes)) boxes.push(box)
      }
    }
    if (tabBox) boxes.push(tabBox)
    return {
      boxes,
      railAnchor,
      rail,
      mobileTrigger: false,
      drawerOpen: false,
      scrollTarget,
    }
  }

  // 3. Mobile layout with closed drawer: softly highlight the header menu trigger.
  const trigger = document.querySelector<HTMLElement>(
    'header.ob-header [data-ob-nav-trigger="true"]',
  )
  const boxes: Box[] = []
  let mobileAnchor: Box | undefined
  if (trigger) {
    const box = visibleRect(trigger)
    if (box) {
      mobileAnchor = box
      if (!overlapsTarget(box, targetBoxes)) boxes.push(box)
    }
  }
  if (tabBox) boxes.push(tabBox)
  return {
    boxes,
    mobileAnchor,
    rail: false,
    mobileTrigger: Boolean(mobileAnchor),
    drawerOpen: false,
  }
}
