import { afterAll, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { pages } from "../../../packages/plugin-kit/src/tours"
import type { PluginTab } from "./plugin-tabs"
import {
  findNavLandmarks,
  formatTrail,
  resolveTourLocation,
  scrollNavSubIntoView,
  tourPageKey,
} from "./tour-location"

const own = !GlobalRegistrator.isRegistered
if (own) GlobalRegistrator.register({ url: "http://localhost/" })
afterAll(async () => {
  if (own) await GlobalRegistrator.unregister()
})

function mockRect(
  el: HTMLElement,
  rect: { x: number; y: number; width: number; height: number },
) {
  const domRect = {
    ...rect,
    left: rect.x,
    top: rect.y,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
    toJSON() {},
  } as DOMRect
  el.getBoundingClientRect = () => domRect
  el.getClientRects = () => [domRect] as unknown as DOMRectList
}

test("every built-in tour page resolves with UI-accurate bilingual trails and nav keys", () => {
  for (const page of pages) {
    const en = resolveTourLocation(page, false)
    const fr = resolveTourLocation(page, true)
    expect(en.pageLabel.length).toBeGreaterThan(0)
    expect(fr.pageLabel.length).toBeGreaterThan(0)
    expect(en.trail.length).toBeGreaterThan(0)
    expect(fr.trail.length).toBeGreaterThan(0)
    if (page === "/desktop") {
      expect(en.primaryNav).toBeUndefined()
      expect(en.tabNav).toBeUndefined()
    } else {
      expect(en.primaryNav).toBeDefined()
      expect(fr.primaryNav).toBe(en.primaryNav)
    }
  }

  // French: exact UI labels, no redundant gloss
  expect(resolveTourLocation("/config/skills", true)).toMatchObject({
    pageKey: "/config/skills",
    pageLabel: "Compétences",
    uiPageLabel: "Compétences",
    primaryNav: "config",
    subNav: "skills",
  })
  expect(formatTrail(resolveTourLocation("/config/skills", true).trail)).toBe(
    "Paramètres › Assistant › Compétences",
  )

  // English: surfaces actual shell UI labels paired with English gloss; avoids double parens on MCP
  expect(formatTrail(resolveTourLocation("/config/skills", false).trail)).toBe(
    "Paramètres (Settings) › Assistant › Compétences (Skills)",
  )
  expect(formatTrail(resolveTourLocation("/config/mcp", false).trail)).toBe(
    "Paramètres (Settings) › Services et connexions (Services & connections) › Connexions avancées (MCP) — Advanced connections",
  )

  // Admin: bare /admin and /admin?tab=people share pageKey and default tabNav; Team stays accurate in FR
  expect(tourPageKey("/admin")).toBe("/admin")
  expect(tourPageKey("/admin?tab=people")).toBe("/admin")
  expect(tourPageKey("/admin?tab=team")).toBe("/admin?tab=team")
  expect(resolveTourLocation("/admin", true)).toMatchObject({
    pageKey: "/admin",
    tabNav: "admin:people",
  })
  expect(resolveTourLocation("/admin?tab=team", true)).toMatchObject({
    pageKey: "/admin?tab=team",
    primaryNav: "admin",
    tabNav: "admin:team",
  })
  expect(formatTrail(resolveTourLocation("/admin?tab=team", true).trail)).toBe(
    "Administration › Team (Équipe)",
  )
  expect(formatTrail(resolveTourLocation("/admin?tab=team", false).trail)).toBe(
    "Administration (Admin) › Team",
  )

  // Plugins tabs match catalogCopy exactly, normalize ?tab=catalog, include sub-tab in pageLabel, and respect uiFr
  expect(tourPageKey("/config/plugins")).toBe("/config/plugins")
  expect(tourPageKey("/config/plugins?tab=installed")).toBe("/config/plugins")
  expect(tourPageKey("/config/plugins?tab=catalog")).toBe(
    "/config/plugins?tab=catalogue",
  )
  expect(resolveTourLocation("/config/plugins", false)).toMatchObject({
    tabNav: "plugins:installed",
    pageLabel: "Plugins",
  })
  expect(
    resolveTourLocation("/config/plugins?tab=catalog", false, { uiFr: false }),
  ).toMatchObject({
    pageKey: "/config/plugins?tab=catalogue",
    pageLabel: "Plugins · Catalog",
    tabNav: "plugins:catalogue",
  })
  expect(
    formatTrail(
      resolveTourLocation("/config/plugins?tab=catalog", false, { uiFr: true })
        .trail,
    ),
  ).toBe("Paramètres (Settings) › Extensions (Plugins) › Catalogue (Catalog)")
  expect(
    formatTrail(
      resolveTourLocation("/config/plugins?tab=middleware", true).trail,
    ),
  ).toBe("Paramètres › Extensions › Middleware")

  // /desktop gives accurate desktop and mobile paths without highlighting Back to chat
  expect(formatTrail(resolveTourLocation("/desktop", false).trail)).toBe(
    "Conversations › Desktop icon",
  )
  expect(
    formatTrail(resolveTourLocation("/desktop", false, { mobile: true }).trail),
  ).toBe(
    "Conversations › Environnement (Environment) › Ouvrir le bureau (Open desktop)",
  )

  // In-page dialog params stay on the same pageKey and show real UI label + gloss in EN
  expect(tourPageKey("/automations")).toBe("/automations")
  expect(tourPageKey("/automations?job=new")).toBe("/automations")
  expect(formatTrail(resolveTourLocation("/automations?job=new", false).trail)).toBe(
    "Automatisations (Automations) › Nouvelle automatisation (New automation)",
  )
})

test("plugin pages resolve colon and slash routes identically with or without tabs loaded", () => {
  const tabs: PluginTab[] = [
    {
      key: "stock:dashboard",
      pluginId: "stock",
      pluginName: "Stock Desk",
      tabId: "dashboard",
      title: "Stock Dashboard",
      kind: "page",
    },
  ]

  // Canonical key matches for both slash and colon forms (prevents infinite pageSwitched loop)
  expect(tourPageKey("/stock/dashboard")).toBe("/stock:dashboard")
  expect(tourPageKey("/stock:dashboard")).toBe("/stock:dashboard")

  const slashWithoutTabs = resolveTourLocation("/stock/dashboard", false)
  expect(slashWithoutTabs).toMatchObject({
    pageKey: "/stock:dashboard",
    pageLabel: "Stock · Dashboard",
    primaryNav: "apps",
  })

  const colon = resolveTourLocation("/stock:dashboard?obpath=/alerts", false, {
    tabs,
    appOwner: "stock",
  })
  expect(colon).toMatchObject({
    pageKey: "/stock:dashboard",
    pageLabel: "Stock Dashboard",
    primaryNav: "apps",
  })
  expect(formatTrail(colon.trail)).toBe(
    "Applications (Apps) › Stock Dashboard › Alerts",
  )

  const slash = resolveTourLocation("/stock/dashboard", true, { tabs })
  expect(slash).toMatchObject({
    pageKey: "/stock:dashboard",
    pageLabel: "Stock Dashboard",
    primaryNav: "apps",
  })
  expect(formatTrail(slash.trail)).toBe("Applications › Stock Dashboard")
})

test("findNavLandmarks handles expanded sidebar, rail sub-trigger, open drawer priority, closing drawer guard, and in-page tabs", () => {
  const prevW = window.innerWidth
  const prevH = window.innerHeight
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true })
  Object.defineProperty(window, "innerHeight", { value: 860, configurable: true })

  const sidebar = document.createElement("aside")
  sidebar.className = "ob-sidebar"
  mockRect(sidebar, { x: 0, y: 64, width: 264, height: 796 })

  const configLink = document.createElement("a")
  configLink.dataset.obNav = "config"
  mockRect(configLink, { x: 10, y: 310, width: 244, height: 38 })

  const context = document.createElement("div")
  context.className = "ob-side-context"
  mockRect(context, { x: 10, y: 400, width: 244, height: 200 })
  Object.defineProperty(context, "scrollHeight", { value: 600, configurable: true })
  Object.defineProperty(context, "clientHeight", { value: 200, configurable: true })

  const skillsLink = document.createElement("a")
  skillsLink.dataset.obNavSub = "skills"
  mockRect(skillsLink, { x: 16, y: 560, width: 230, height: 30 })

  const railSubBtn = document.createElement("button")
  railSubBtn.dataset.obNavSubTrigger = "true"
  mockRect(railSubBtn, { x: 12, y: 390, width: 40, height: 40 })

  context.append(skillsLink)
  sidebar.append(configLink, context)
  document.body.append(sidebar)

  try {
    const loc = resolveTourLocation("/config/skills", false)
    const expanded = findNavLandmarks(loc, [
      { x: 320, y: 120, width: 200, height: 44 },
    ])
    expect(expanded.rail).toBe(false)
    expect(expanded.drawerOpen).toBe(false)
    expect(expanded.boxes).toHaveLength(2)
    expect(expanded.scrollTarget).toBe(skillsLink)

    // Centered scrolling inside .ob-side-context preserves group heading & ring clearance
    scrollNavSubIntoView(skillsLink)
    expect(context.scrollTop).toBe(75)

    // Collapsed rail highlights config icon + Settings sections trigger and anchors callout to sub-trigger
    sidebar.classList.add("ob-rail")
    mockRect(sidebar, { x: 0, y: 64, width: 64, height: 796 })
    mockRect(configLink, { x: 8, y: 310, width: 48, height: 38 })
    context.innerHTML = ""
    context.append(railSubBtn)
    const railRes = findNavLandmarks(loc, [
      { x: 120, y: 120, width: 200, height: 44 },
    ])
    expect(railRes.rail).toBe(true)
    expect(railRes.boxes).toHaveLength(2)
    expect(railRes.railAnchor).toEqual({ x: 12, y: 390, width: 40, height: 40 })

    // Open desktop rail Drawer takes priority over the hidden rail behind it and reports drawerRight
    const drawer = document.createElement("div")
    drawer.setAttribute("aria-label", "Navigation")
    mockRect(drawer, { x: 0, y: 0, width: 300, height: 860 })
    const drawerConfig = document.createElement("a")
    drawerConfig.dataset.obNav = "config"
    mockRect(drawerConfig, { x: 12, y: 200, width: 270, height: 38 })
    const drawerSkills = document.createElement("a")
    drawerSkills.dataset.obNavSub = "skills"
    mockRect(drawerSkills, { x: 18, y: 420, width: 260, height: 30 })
    drawer.append(drawerConfig, drawerSkills)
    document.body.append(drawer)
    try {
      const openDrawerRes = findNavLandmarks(loc, [])
      expect(openDrawerRes.rail).toBe(false)
      expect(openDrawerRes.drawerOpen).toBe(true)
      expect(openDrawerRes.drawerRight).toBe(300)
      expect(openDrawerRes.boxes).toEqual([
        { x: 12, y: 200, width: 270, height: 38 },
        { x: 18, y: 420, width: 260, height: 30 },
      ])

      // Closing drawer with aria-hidden="true" is ignored
      drawer.setAttribute("aria-hidden", "true")
      const closingRes = findNavLandmarks(loc, [])
      expect(closingRes.rail).toBe(true)
      expect(closingRes.drawerOpen).toBe(false)
    } finally {
      drawer.remove()
    }

    // In-page Admin tab button is illuminated alongside sidebar Admin link
    const main = document.createElement("main")
    main.id = "ob-main"
    mockRect(main, { x: 264, y: 64, width: 1016, height: 796 })
    const teamTab = document.createElement("button")
    teamTab.dataset.obNavTab = "admin:team"
    mockRect(teamTab, { x: 520, y: 130, width: 90, height: 36 })
    main.append(teamTab)
    const adminNav = document.createElement("a")
    adminNav.dataset.obNav = "admin"
    mockRect(adminNav, { x: 8, y: 360, width: 48, height: 38 })
    sidebar.append(adminNav)
    document.body.append(main)
    try {
      const adminRes = findNavLandmarks(
        resolveTourLocation("/admin?tab=team", false),
        [],
      )
      expect(adminRes.boxes).toEqual([
        { x: 8, y: 360, width: 48, height: 38 },
        { x: 520, y: 130, width: 90, height: 36 },
      ])
    } finally {
      main.remove()
    }
  } finally {
    sidebar.remove()
    Object.defineProperty(window, "innerWidth", { value: prevW, configurable: true })
    Object.defineProperty(window, "innerHeight", { value: prevH, configurable: true })
  }
})
