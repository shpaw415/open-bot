import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Drawer from "@shpaw415/mui-lite/Drawer"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Snackbar from "@shpaw415/mui-lite/Snackbar"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Admin } from "./Admin"
import { AgentNotices, NoticeDialog } from "./AgentNotices"
import { QuestionsDialogHost, QuestionsProvider } from "./AgentQuestions"
import { AppHeader } from "./AppHeader"
import { api, type Me, ApiHttpError } from "./api"
import {
  backNav,
  installShellHost,
  layersOf,
  type PaneNav,
  PaneNavContext,
  patchSearch,
  backOr as primaryBackOr,
  pushSearch as primaryPushSearch,
  searchParam,
  splitUrl,
  stepBack,
  useLocationSearch,
} from "./back-nav"
import { Companion } from "./Companion"
import { Config } from "./Config"
import { NewCronResults } from "./CronResults"
import { CronView } from "./CronView"
import { ConversationsProvider } from "./conversations"
import { Dashboard } from "./Dashboard"
import { DashboardHost } from "./dashboard-host"
import { checkArrival } from "./dashboard-arrival"
import { type DashboardNavigate, dashboardUrl, dashboardPage, dashboardPair } from "./dashboard-navigation"
import { DashboardPins, PageCommands, PlacementButtons, useDashboardSearch } from "./dashboard-placements"
import { clearComposerSeed, setComposerSeed } from "./dashboard-data"
import { useOverlayA11y } from "./dialog-a11y"
import { dirtyForms } from "./dirty-form"
import { Help } from "./Help"
import { OpenBotMark } from "./OpenBotMark"
import { useEventStream, useMobile } from "./hooks"
import {
  AdminPanelSettingsIcon,
  AppsIcon,
  ChatIcon,
  FolderIcon,
  FullscreenIcon,
  HelpIcon,
  HomeIcon,
  PhotoLibraryIcon,
  RefreshIcon,
  ScheduleIcon,
  SettingsIcon,
  SwapHorizIcon,
} from "./icons"
import { Login, LoginFrame, SetCredentials } from "./Login"
import { createPopGuard } from "./nav-guard"
import {
  clearNotices,
  markNoticeRead,
  markNoticesForSession,
  type NoticeItem,
} from "./notices"
import { resetSubscriptionUsageStore } from "./subscription-usage"
import { openNotifiedThread, setNoticeFocus } from "./notify"
import { loadNotifyPolicy, resetNotifyPolicyStore } from "./notify-policy"
import { unsubscribePush } from "./push"
import { PluginSurfaces } from "./PluginSurfaces"
import { isProtectedEmbedRoute } from "./plugin-embed-context"
import { PluginEmbedDock, PluginEmbedsProvider } from "./plugin-embeds"
import { pluginActionsOf, pluginActionUrl, runTarget } from "./plugin-actions"
import { shellRegistry, useShellCommands } from "./plugin-commands"
import { HandoffProvider } from "./plugin-handoff"
import {
  followPluginPanels,
  launchPluginPanel,
  pluginPanelUrl,
} from "./plugin-panel"
import { ResourcePane, ResourceProvider } from "./plugin-resources"
import {
  PluginAppsView,
  type PluginsViewStatus,
  pluginTabs,
} from "./plugin-tabs"
import { AppearanceProvider } from "./AppearanceProvider"
import { PluginsProvider, pluginsAwaitingRoute, usePlugins } from "./plugin-ui"
import { WindowContext, type WindowHost } from "./plugin-window"
import {
  dockPair,
  HomeWidgets,
  useAppStatus,
  WorkspaceBar,
} from "./plugin-workspace"
import { PluginTrustRequests } from "./PluginTrustRequests"
import { ResetApprovals } from "./ResetApprovals"
import {
  CHAT_PATH,
  DESK_PATH,
  isDesk,
  configLabels,
  visibleConfigTab,
  type ConfigTab,
  chatDraftPath,
  chatThreadPath,
  configPath,
  HELP_PATH,
  HOME_PATH,
  parseRoute,
  pluginPath,
  pluginsCataloguePath,
  type Route,
  SETUP_PATH,
  WORKSPACE_TABS,
  workspacePath,
} from "./routes"
import { SetupWizard } from "./Setup"
import { SavedLayoutsDialog } from "./saved-layouts-dialog"
import {
  buildSecondaryPaneNav,
  buildSplitUrl,
  clampSplitRatio,
  parseSplit,
  SPLIT_LAST_KEY,
  SPLIT_RATIO_KEY,
  splitWindowId,
  stripSplit,
  windowOrder,
} from "./split"
import Stack from "./stack"
import { Tip } from "./Tip"
import { Tours } from "./Tours"
import { resetTeamModeCache, useTeamMode } from "./team"
import { DashboardLanguageProvider, DashboardTextProvider } from "./dashboard-language"
import { useThemeMode } from "./theme"
import {
  clearThreadDraftSession,
  createThreadDraftId,
  startThreadDraftSync,
  stopThreadDraftSync,
  threadDraftClient,
  writeLastChatTarget,
} from "./thread-draft-sync"
import { replyTourContext } from "./tour-context"
import { UiControlBanner, UiControlOverlays } from "./ui-control/overlay"
import { uiController } from "./ui-control/runtime"
import { Workspace } from "./Workspace"
import type { DesktopApi } from "./desktop/Desktop"
import { clearDesktopStorage } from "./plugin-storage"
const Desktop = lazy(() => import("./desktop/Desktop"))

const NAV_RAIL_KEY = "ob-nav-rail"

type NavEntry = {
  view: string
  path: string
  label: string
  icon: React.ReactNode
  roles?: "admin"
  /** Secondary zone (Settings, Help, Admin) sits under a divider. */
  secondary?: boolean
}

function navActiveKey(route: ReturnType<typeof parseRoute>["route"]): string {
  if (route.view === "home") return "home"
  if (route.view === "help") return "help"
  if (route.view === "workspace") return `workspace:${route.tab}`
  if (route.view === "plugin" || route.view === "plugin-pending") return "apps"
  if (route.view === "not-found") return ""
  return route.view
}

/** Human name of a route (header context, document title, pane bar). */
function routeContext(route: Route, { NAV, tr }: ReturnType<typeof useDashboardText>): string {
  const { CONFIG_TAB_LABELS } = configLabels(tr)
  if (route.view === "desk") return tr.fr ? "Mode bureau" : "Desktop Mode"
  if (route.view === "home") return NAV.home
  if (route.view === "help") return NAV.help
  if (route.view === "workspace")
    return {
      chat: NAV.chat,
      desktop: tr.label("nav.desktop"),
      projects: NAV.projects,
      media: NAV.media,
    }[route.tab]
  if (route.view === "apps" || route.view === "plugin-pending") return NAV.apps
  if (route.view === "plugin") return route.tab.title
  if (route.view === "automations") return NAV.automations
  if (route.view === "admin") return NAV.admin
  if (route.view === "config")
    return route.tab
      ? `${NAV.settings} · ${CONFIG_TAB_LABELS[route.tab]}`
      : NAV.settings
  return ""
}

/** Remount key per distinct view, so a pane swap rebuilds only that pane. */
function routeViewKey(route: Route): string {
  return route.view === "plugin" ? `plugin:${route.tab.key}` : route.view
}

/** Collapsed-rail preference. Persisted; resize never overwrites the choice. */
function useRailPreference() {
  const [rail, setRail] = useState(() => {
    try {
      return localStorage.getItem(NAV_RAIL_KEY) === "1"
    } catch {
      return false
    }
  })
  const setRailPersisted = useCallback((next: boolean) => {
    setRail(next)
    try {
      localStorage.setItem(NAV_RAIL_KEY, next ? "1" : "0")
    } catch {
      // session-only collapse is fine
    }
  }, [])
  return { rail, setRailPersisted }
}

function NavLink({
  entry,
  active,
  rail,
  badge,
  onGo,
}: {
  entry: NavEntry
  active: boolean
  rail: boolean
  badge?: number
  onGo: (path: string) => void
}) {
  const body = (
    <>
      <span className="ob-nav-icon">
        {entry.icon}
        {badge ? <span className="ob-nav-badge">{badge}</span> : null}
      </span>
      {rail ? null : <span className="ob-nav-label">{entry.label}</span>}
    </>
  )
  if (rail)
    return (
      <a
        data-ob-nav={entry.view}
        data-ob-tour={entry.view === "help" ? "nav.help" : undefined}
        className={`ob-nav-item${active ? " ob-nav-active" : ""}`}
        href={entry.path}
        title={entry.label}
        aria-label={entry.label}
        aria-current={active ? "page" : undefined}
        onClick={(event) => {
          event.preventDefault()
          onGo(entry.path)
        }}
      >
        {body}
      </a>
    )
  return (
    <a
      data-ob-nav={entry.view}
      data-ob-tour={entry.view === "help" ? "nav.help" : undefined}
      className={`ob-nav-item${active ? " ob-nav-active" : ""}`}
      href={entry.path}
      aria-current={active ? "page" : undefined}
      onClick={(event) => {
        event.preventDefault()
        onGo(entry.path)
      }}
    >
      {body}
    </a>
  )
}

/** Section-scoped categories rendered in the sidebar while in Settings. */
function ConfigCategories({
  admin,
  active,
  onGo,
}: {
  admin: boolean
  active: ConfigTab | ""
  onGo: (path: string) => void
}) {
  const { tr } = useDashboardText()
  const { CONFIG_GROUPS, CONFIG_TAB_LABELS } = configLabels(tr)
  const team = useTeamMode()
  const teamMode = team.mode === "team" && !team.unavailable
  return (
    <Box
      className="ob-side-context"
      role="navigation"
      aria-label={tr.label("settings.sections")}
    >
      <a
        href="/config"
        data-ob-nav-sub="overview"
        className={`ob-side-link${!active ? " ob-nav-active" : ""}`}
        aria-current={!active ? "page" : undefined}
        onClick={(event) => {
          event.preventDefault()
          onGo("/config")
        }}
      >
        {tr.label("settings.overview")}
      </a>
      {CONFIG_GROUPS.map((group) => (
        <Box key={group.key} className="ob-side-group">
          <Typography className="ob-side-group-label" variant="caption">
            {group.label}
          </Typography>
          {group.tabs.map((tab) => {
            if (!visibleConfigTab(tab, teamMode, admin)) return null
            const href = tab === "cron" ? "/automations" : configPath(tab)
            const isActive = active === tab
            return (
              <a
                key={tab}
                data-ob-nav-sub={tab}
                className={`ob-side-link${isActive ? " ob-nav-active" : ""}`}
                href={href}
                aria-current={isActive ? "page" : undefined}
                onClick={(event) => {
                  event.preventDefault()
                  onGo(href)
                }}
              >
                {CONFIG_TAB_LABELS[tab]}
              </a>
            )
          })}
        </Box>
      ))}
    </Box>
  )
}

export function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [loginLanguage, setLoginLanguage] = useState("fr")
  useEffect(() => {
    if (me) setLoginLanguage(me.language)
  }, [me?.language])
  const traveler = useRef<HTMLDivElement>(null)
  const [arrival, setArrival] = useState<"login" | "credentials" | null>(null)
  const [landingSize, setLandingSize] = useState(0)
  const [ready, setReady] = useState(false)
  const [path, setPath] = useState(
    typeof location !== "undefined" ? location.pathname : "/",
  )
  const setup =
    !!me &&
    !me.mustChangePassword &&
    (me.setup?.required ||
      path.replace(/\/+$/, "") === SETUP_PATH ||
      (path === HOME_PATH &&
        new URLSearchParams(location.search).get("setup") === "1"))
  const finishArrival = useCallback(() => {
    setLandingSize(setup ? (traveler.current?.clientWidth ?? 0) : 0)
    setArrival(null)
  }, [setup])
  useEffect(() => {
    if (!arrival) return
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)")
    // Setup normally advances on the traveler's animationend. Fall back if
    // animations are interrupted or disabled by a browser override.
    const timer = window.setTimeout(finishArrival, setup ? 1950 : 3450)
    motion.addEventListener("change", finishArrival)
    return () => {
      window.clearTimeout(timer)
      motion.removeEventListener("change", finishArrival)
    }
  }, [arrival, finishArrival, setup])
  const mobile = useMobile()
  const { mode, toggle } = useThemeMode()
  // The admin changed the team config while this tab was open: drop the
  // cached mode/locks (Config's model selector, Keys, Watchdog, Voice) and
  // re-read the effective model, which the team lock can change.
  const { subscribe: subscribeStream, reconnects } = useEventStream(
    me !== null && !me.mustChangePassword,
  )
  // Keep server/client thread-draft sync alive across every page while signed
  // in so live WS updates and pagehide flushes work even off /chat.
  useEffect(() => {
    if (!me || me.mustChangePassword) {
      stopThreadDraftSync()
      return
    }
    startThreadDraftSync(me.id)
    return () => {
      stopThreadDraftSync()
    }
  }, [me?.id, me?.mustChangePassword])
  useEffect(
    () =>
      subscribeStream((event) => {
        if (
          event.type === "tours.context" &&
          me &&
          !me.mustChangePassword &&
          !setup
        ) {
          replyTourContext(event.properties, mobile, me.language)
        }
        if (event.type === "team.changed") resetTeamModeCache()
        else if (event.type !== "chat.model.changed" ||
          (event.properties as { sessionId?: string })?.sessionId) return
        void api<Me>("/api/me")
          .then((next) =>
            setMe((current) => (current?.id === next.id ? next : current)),
          )
          .catch(() => {})
      }),
    [subscribeStream, me, mobile, setup],
  )

  useEffect(() => {
    if (!me || me.mustChangePassword) return
    let pending: AbortController | undefined
    const refresh = () => {
      pending?.abort()
      const stop = new AbortController()
      pending = stop
      void api<Me>("/api/me", { signal: stop.signal, cache: "no-store" }).then(next => {
        if (!stop.signal.aborted)
          setMe(current => current?.id === next.id ? { ...current, language: next.language } : current)
      }).catch(() => {})
    }
    if (reconnects) refresh()
    const unsubscribe = subscribeStream(event => {
      if (event.type === "language.changed") refresh()
    })
    return () => { pending?.abort(); unsubscribe() }
  }, [me?.id, me?.mustChangePassword, subscribeStream, reconnects])

  const lastDeskAccount = useRef<string | null>(null)
  useEffect(() => {
    const previous = lastDeskAccount.current
    if (previous && previous !== me?.id) {
      clearDesktopStorage(previous)
      try { sessionStorage.removeItem(`ob-desk:v1:${previous}`) } catch {}
    }
    lastDeskAccount.current = me?.id ?? null
  }, [me?.id])
  const announce = useCallback(() => {
    window.dispatchEvent(new CustomEvent("ob-navigate"))
  }, [])

  // Internal navigation guards forms with unsaved changes. beforeunload only
  // covers tab close/refresh — pushState and popstate come through here.
  const confirmDirty = useCallback(() => {
    if (!dirtyForms.hasDirty()) return true
    return window.confirm(me?.language === "en" ? "You have unsaved changes. Leave this page anyway?" : "Vous avez des modifications non enregistrées. Quitter cette page quand même?")
  }, [me?.language])

  // The shell tags every history entry with a monotonic id (`ob`, identity)
  // and its traversal position in the stack (`obPos`) so the pop guard knows
  // a pop's direction and distance and can restore the exact entry — exact
  // even after a push truncates the Forward branch, where ids stop being
  // contiguous. See nav-guard.ts. Foreign state fields ride along untouched.
  const popGuardRef = useRef<ReturnType<typeof createPopGuard> | null>(null)
  const posRef = useRef(0)
  const announceRef = useRef(announce)
  const confirmDirtyRef = useRef(confirmDirty)
  confirmDirtyRef.current = confirmDirty
  const pathRef = useRef(path)
  pathRef.current = path
  // Full rendered URL (pathname+search): pops compare against it to tell
  // layer dismissals and in-page (search) moves from page navigations.
  const urlRef = useRef(
    typeof location !== "undefined" ? location.pathname + location.search : "/",
  )
  // Dirty-guard suppression for pure layer pops (same full URL — only
  // history.state layers changed): the page and its forms stay mounted,
  // and a dialog-editor's own discard confirm runs through its onClose.
  // Search moves keep the guard: leaving the IDE (?id= removed) unmounts
  // a dirty editor even though the pathname stays /projects.
  const suppressDirtyRef = useRef(false)
  // Inner-scroller positions per history entry (the document itself never
  // scrolls in this shell, so the browser restores nothing on its own).
  const scrollByPosRef = useRef(new Map<number, number>())
  const saveScroll = useCallback(() => {
    const scroller = document.querySelector<HTMLElement>("#ob-main .ob-scroll")
    if (scroller) scrollByPosRef.current.set(posRef.current, scroller.scrollTop)
  }, [])
  const saveScrollRef = useRef(saveScroll)
  saveScrollRef.current = saveScroll

  // Exact navigation: push `next` (pathname+search) as a fresh page entry.
  // Back layers belong to the page being left, so they close silently
  // first and the new entry starts layer-free.
  // Two logical windows: only their order needs to ride history. Even a
  // swap of identical URLs must repaint and be reversible with Back.
  const [reversed, setReversed] = useState(
    () => typeof history !== "undefined" && windowOrder(history.state),
  )
  const goExact = useCallback(
    (requested: string, move?: "swap", bypassDirty = false) => {
      // A plugin pane bound to a conversation stays on the one open in the
      // other pane: every URL written to history names a consistent pair.
      const next = followPluginPanels(requested)
      const current = location.pathname + location.search
      if (next === current && !move) return true
      const { pathname } = splitUrl(next)
      if (
        !bypassDirty &&
        pathname !== location.pathname &&
        !confirmDirtyRef.current()
      )
        return false
      const obReversed = windowOrder(history.state, move)
      saveScrollRef.current()
      backNav.closeAllSilently()
    const pos = posRef.current + 1
    const id = popGuardRef.current?.tagPush(pos) ?? 0
    posRef.current = pos
    history.pushState(
      { ob: id, obPos: pos, obLayers: [], obReversed },
      "",
      next,
    )
    setReversed(obReversed)
    backNav.syncEntry()
    urlRef.current = next
    document.documentElement.dataset.obNav = "forward"
    setPath(pathname)
    announceRef.current()
    return true
  }, [])

  // Shell-chrome navigation (nav items, CTAs): workspace destinations keep
  // the open thread (`?thread=`) when coming from another workspace tab,
  // so Chat → Desktop → Projects never drops the conversation context.
  // In-page state changes use goExact via pushSearch/backOr instead.
  const go = useCallback(
    (next: string, bypassDirty = false) => {
      const target = splitUrl(next)
      const here = splitUrl(location.pathname + location.search)
      const workspacePaths = new Set(WORKSPACE_TABS.map(workspacePath))
      let url = next
      if (
        workspacePaths.has(target.pathname) &&
        workspacePaths.has(here.pathname) &&
        !searchParam(target.search, "thread")
      ) {
        const thread = searchParam(here.search, "thread")
        if (thread)
          url = target.pathname + patchSearch(target.search, { thread })
      }
      return goExact(url, undefined, bypassDirty)
    },
    [goExact],
  )

  const replace = useCallback((requested: string) => {
    const next = followPluginPanels(requested)
    const { pathname } = splitUrl(next)
    const id = popGuardRef.current?.tagReplace(posRef.current) ?? 0
    history.replaceState(
      { ...history.state, ob: id, obPos: posRef.current },
      "",
      next,
    )
    urlRef.current = next
    setPath(pathname)
    announceRef.current()
  }, [])
  const goExactRef = useRef(goExact)
  goExactRef.current = goExact
  const replaceRef = useRef(replace)
  replaceRef.current = replace

  useEffect(() => {
    api<Me>("/api/me")
      .then(setMe)
      .catch(error => {
        if (error instanceof ApiHttpError && error.body.language === "en") setLoginLanguage("en")
        setMe(null)
      })
      .finally(() => setReady(true))
  }, [])

  // Tab close/refresh guard for every registered form (shell-level, so
  // thinking effort, public origin and future sections are covered by the
  // same rule as the sections that used to carry a private listener).
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (dirtyForms.hasDirty()) event.preventDefault()
    }
    window.addEventListener("beforeunload", guard)
    return () => window.removeEventListener("beforeunload", guard)
  }, [])

  // Internal navigation guards forms with unsaved changes; a canceled pop
  // re-enters the current entry in the opposite direction of the pop
  // (forward() after Back, back() after Forward) so the exact guarded entry
  // is restored and no stack is truncated — see nav-guard.ts.
  //
  // Back layers (back-nav.ts) ride the same stack: a pop onto the same
  // full URL only dismisses/reopens layers (Back = Escape for dialogs,
  // drawers, lightboxes…) and never prompts the dirty guard; in-page
  // search moves (thread, album, project…) sync from the URL through the
  // same accept path as page navigations, dirty guard included.
  useEffect(() => {
    const guard = createPopGuard(
      {
        locationPath: () => location.pathname,
        go: (delta) => history.go(delta),
        forward: () => history.forward(),
        // The settle fallback rebuilds the guarded entry — tag it like a
        // shell push so position tracking stays exact afterwards.
        pushState: (next) => {
          const pos = posRef.current + 1
          const id = popGuardRef.current?.tagPush(pos) ?? 0
          posRef.current = pos
          history.pushState(
            { ob: id, obPos: pos, obLayers: backNav.openTokens() },
            "",
            next,
          )
          backNav.syncEntry()
        },
      },
      {
        isBlocked: () => !suppressDirtyRef.current && dirtyForms.hasDirty(),
        confirmLeave: () => confirmDirtyRef.current(),
        getGuardedPath: () => pathRef.current,
      },
    )
    popGuardRef.current = guard
    // The back-layer host: layer pushes/replaces get the same ob/obPos
    // tags as page pushes so guard position math stays exact; page moves
    // requested from inside views (pushSearch/backOr) come back through
    // goExact/replace so route state, scroll and focus stay shell-owned.
    const uninstallHost = installShellHost({
      getState: () => history.state,
      getUrl: () => location.pathname + location.search,
      push: (patch, url) => {
        const pos = posRef.current + 1
        const id = popGuardRef.current?.tagPush(pos) ?? 0
        posRef.current = pos
        history.pushState(
          {
            ob: id,
            obPos: pos,
            obReversed: history.state?.obReversed,
            ...patch,
          },
          "",
          url,
        )
        urlRef.current = url
      },
      replace: (patch, url) => {
        const id = popGuardRef.current?.tagReplace(posRef.current) ?? 0
        history.replaceState(
          { ...history.state, ob: id, obPos: posRef.current, ...patch },
          "",
          url,
        )
        urlRef.current = url
      },
      back: stepBack,
      go: (url) => goExactRef.current(url),
      replaceUrl: (url) => replaceRef.current(url),
      canGoBackInApp: () => posRef.current > 0,
    })
    const entryTags = (event: PopStateEvent) => {
      const state = event.state as { ob?: unknown; obPos?: unknown } | null
      return {
        id: state && typeof state.ob === "number" ? (state.ob as number) : null,
        pos:
          state && typeof state.obPos === "number"
            ? (state.obPos as number)
            : null,
      }
    }
    const onPop = (event: PopStateEvent) => {
      const tags = entryTags(event)
      const prevPos = posRef.current
      // Record the leaving entry's scroll before position tracking moves.
      const leaving = document.querySelector<HTMLElement>("#ob-main .ob-scroll")
      if (leaving) scrollByPosRef.current.set(prevPos, leaving.scrollTop)
      if (tags.pos != null) posRef.current = tags.pos
      suppressDirtyRef.current =
        suppressDirtyRef.current ||
        urlRef.current === location.pathname + location.search
      const consumed = guard.onPop(tags.id, tags.pos)
      suppressDirtyRef.current = false
      if (consumed) return
      setReversed(windowOrder(event.state))
      backNav.syncFromPop()
      const pathnameChanged =
        splitUrl(urlRef.current).pathname !== location.pathname
      urlRef.current = location.pathname + location.search
      document.documentElement.dataset.obNav =
        tags.pos != null && tags.pos > prevPos ? "forward" : "back"
      setPath(location.pathname)
      announceRef.current()
      // Restore the landed entry's inner scroll after the view paints —
      // page moves only; layer/search pops keep the live scroller put.
      const restore = pathnameChanged
        ? scrollByPosRef.current.get(posRef.current)
        : undefined
      if (restore != null) {
        requestAnimationFrame(() => {
          const scroller = document.querySelector<HTMLElement>(
            "#ob-main .ob-scroll",
          )
          if (scroller) scroller.scrollTop = restore
        })
      }
    }
    window.addEventListener("popstate", onPop)
    // The shell owns scroll positions (inner scrollers); the browser must
    // not also try to restore document scroll on traversal.
    try {
      history.scrollRestoration = "manual"
    } catch {
      // older engines: document never scrolls here anyway
    }
    // Tag the entry this tab booted on (position 0) so later pops know
    // where they stand. The search string rides along — boot happens before
    // deep-linked views (?job=…) read the query, and stripping it here used
    // to erase the deep link before its consumer ever mounted.
    history.replaceState(
      {
        ...history.state,
        ob: guard.tagReplace(0),
        obPos: 0,
        obLayers: layersOf(history.state),
      },
      "",
      location.pathname + location.search,
    )
    backNav.syncEntry()
    return () => {
      window.removeEventListener("popstate", onPop)
      uninstallHost()
      popGuardRef.current = null
      guard.reset()
    }
  }, [])

  // When signed out (including after session expiry on a shared browser),
  // detach any lingering local PushSubscription so the previous account's
  // notifications cannot arrive here.
  useEffect(() => {
    if (ready && !me) {
      void unsubscribePush({ notifyServer: false })
    }
  }, [ready, me])

  if (!ready) {
    return (
      <Stack
        alignItems="center"
        justifyContent="center"
        spacing={2}
        sx={{ height: "100dvh" }}
        aria-busy="true"
      >
        <OpenBotMark
          size={40}
          style={{
            animation: "ob-pulse 1.6s ease-in-out infinite",
          }}
        />
        <Box className="ob-skeleton" sx={{ width: 180, height: 10 }} />
        <output className="ob-sr-status">{loginLanguage === "en" ? "Loading open-bot" : "Chargement d’open-bot"}</output>
      </Stack>
    )
  }
  function signedIn(next: Me) {
    setLandingSize(0)
    if (
      !next.mustChangePassword &&
      window.matchMedia("(prefers-reduced-motion: no-preference)").matches
    ) {
      setArrival(me?.mustChangePassword ? "credentials" : "login")
    }
    setMe(next)
  }

  const login = (
    <LoginFrame
      phase={
        arrival ? (setup ? "centering" : "dashboard") : setup ? "setup" : "form"
      }
      language={me?.language ?? loginLanguage}
      traveler={traveler}
      onCenter={finishArrival}
    >
      {me && (me.mustChangePassword || arrival === "credentials") ? (
        <SetCredentials me={me} onSaved={signedIn} />
      ) : me && setup && !arrival ? (
        <SetupWizard
          me={me}
          traveler={traveler}
          landingSize={landingSize}
          onExit={(next, chat, destination) => {
            setLandingSize(0)
            setMe(next)
            replace(
              destination ?? (chat ? `${CHAT_PATH}?welcome=1` : HOME_PATH),
            )
          }}
        />
      ) : (
        <Login onLogin={signedIn} />
      )}
    </LoginFrame>
  )
  if (!me || me.mustChangePassword || setup) return (
    <DashboardTextProvider base={me?.language ?? loginLanguage}>{login}</DashboardTextProvider>
  )

  // One shared, authenticated plugin list for the whole shell: the Apps view,
  // Settings → Plugins, Endpoints, and the chat composer all read this same
  // account-scoped state instead of each fetching (or not fetching) on their
  // own.
  const dashboard = (
    <ConversationsProvider key={me.id} identity={me.id}>
      <QuestionsProvider
        account={me.id}
        lang={me.language === "en" ? "en" : "fr"}
        renderDialog={false}
      >
        <PluginsProvider active={Boolean(me)} identity={me.id}>
          <HandoffProvider key={me.id} desktop={!!me.desktopModeV1 && isDesk(path)} fr={me.language === "fr"}>
            <Shell
              me={me}
              setMe={setMe}
              path={path}
              mobile={mobile}
              go={go}
              goExact={goExact}
              reversed={reversed}
              replace={replace}
              confirmDirty={confirmDirty}
              suppressDirtyNext={() => {
                suppressDirtyRef.current = true
                window.setTimeout(() => {
                  suppressDirtyRef.current = false
                }, 250)
              }}
              onToggleTheme={toggle}
              themeMode={mode}
            />
          </HandoffProvider>
        </PluginsProvider>
      </QuestionsProvider>
    </ConversationsProvider>
  )
  return (
    <>
      {arrival && <DashboardTextProvider base={me.language}>{login}</DashboardTextProvider>}
      <DashboardLanguageProvider key={me.id} account={me.id} base={me.language}>{dashboard}</DashboardLanguageProvider>
    </>
  )
}

function Shell({
  me,
  setMe,
  path,
  mobile,
  go,
  goExact,
  reversed,
  replace,
  confirmDirty,
  suppressDirtyNext,
  onToggleTheme,
  themeMode: mode,
}: {
  me: Me
  setMe: (me: Me | null) => void
  path: string
  mobile: boolean
  go: (next: string, bypassDirty?: boolean) => boolean
  goExact: (next: string, move?: "swap", bypassDirty?: boolean) => boolean
  reversed: boolean
  replace: (next: string) => void
  confirmDirty: () => boolean
  suppressDirtyNext: () => void
  onToggleTheme: () => void
  themeMode: "dark" | "light"
}) {
  const text = useDashboardText()
  const { NAV, tr } = text
  const pluginsState = usePlugins()
  const [navOpen, setNavOpen] = useState(false)
  const [tourActive, setTourActive] = useState(false)
  useEffect(() => {
    function navigation(e: Event) {
      if (mobile) setNavOpen((e as CustomEvent).detail === true)
    }
    window.addEventListener("ob-tour-nav", navigation)
    return () => window.removeEventListener("ob-tour-nav", navigation)
  }, [mobile])
  const [activeNotice, setActiveNotice] = useState<NoticeItem | null>(null)
  const { rail, setRailPersisted } = useRailPreference()
  const navPaperRef = useRef<HTMLDivElement | null>(null)

  // Reset before child effects request usage, and cancel reads on sign-out.
  useLayoutEffect(() => {
    if (!me.id) return
    resetSubscriptionUsageStore()
    return resetSubscriptionUsageStore
  }, [me.id])

  // Shell is keyed by account. Clear the bell and cancel policy work before
  // the next sign-in can render or send requests with a different cookie.
  useLayoutEffect(() => {
    void loadNotifyPolicy(me.id)
    return () => {
      resetNotifyPolicyStore()
      clearNotices()
    }
  }, [me.id])

  const tabs = useMemo(
    () => pluginTabs(pluginsState.plugins),
    [pluginsState.plugins],
  )
  // While the install list has never resolved (first fetch in flight, or a
  // first fetch that FAILED with nothing loaded — an error is not "absent"),
  // a plugin-shaped URL stays pending instead of being redirected to chat.
  // Once a request succeeds — even empty — the route is decided for real.
  const parsed = useMemo(
    () =>
      parseRoute(path, tabs, {
        awaitingPlugins: pluginsAwaitingRoute(pluginsState.status, tabs.length),
      }),
    [path, tabs, pluginsState.status],
  )

  // Canonicalize legacy alias paths so the URL always names the active
  // destination (back/forward and reload then restore the same view).
  // /config without a section is the goal-oriented summary on every size —
  // no automatic hop to a specific section anymore. Pending plugin routes
  // hold their URL until the tabs arrive.
  useEffect(() => {
    const target = parsed.redirect
    if (!target || location.pathname === target) return
    // Canonicalizing the pathname must not drop in-page state (?thread=…).
    replace(target.includes("?") ? target : target + location.search)
  }, [parsed, replace])

  // ---- Global split screen (split.ts) ------------------------------------
  // The second pane's URL rides in ?split= on the primary's address, so a
  // history entry names a pair and Back/Forward/reload restore both
  // panes. Navigation from shell chrome (sidebar, header search, notices)
  // targets the focused pane; each pane's own URL-state (?thread=,
  // ?album=…) stays inside its URL space through PaneNav.
  const locationSearch = useLocationSearch()
  const onDesk = parsed.route.view === "desk"
  const desk = useRef<DesktopApi>(null)
  const [deskThread, setDeskThread] = useState("")
  const secondaryUrl = onDesk ? null : parseSplit(locationSearch)
  const splitOpen = secondaryUrl !== null
  const [focusPane, setFocusPane] = useState<1 | 2>(1)
  const [layoutsOpen, setLayoutsOpen] = useState(false)
  const restoredFocus = useRef<1 | 2 | null>(null)
  const layoutCatalog = useMemo(
    () => ({
      apps: new Set(
        tabs.filter((tab) => tab.kind === "app").map((tab) => tab.key),
      ),
      actions: pluginActionsOf(pluginsState.plugins, tabs),
    }),
    [tabs, pluginsState.plugins],
  )
  const [splitRatio, setSplitRatio] = useState(() => {
    try {
      const raw = localStorage.getItem(SPLIT_RATIO_KEY)
      return clampSplitRatio(raw === null ? Number.NaN : Number(raw))
    } catch {
      return clampSplitRatio(Number.NaN)
    }
  })
  const splitRowRef = useRef<HTMLDivElement | null>(null)
  const splitRatioRef = useRef(splitRatio)
  splitRatioRef.current = splitRatio

  useEffect(() => {
    if (!splitOpen) {
      setFocusPane(1)
      setLayoutsOpen(false)
    }
  }, [splitOpen])

  // Reopening the split restores the last pairing on this device.
  useEffect(() => {
    if (!secondaryUrl) return
    try {
      const { pathname, search } = splitUrl(secondaryUrl)
      localStorage.setItem(
        `${SPLIT_LAST_KEY}:${me.id}`,
        pathname + patchSearch(search, { obshare: null }),
      )
    } catch {
      // session-only pairing is fine
    }
  }, [secondaryUrl, me.id])

  const secondaryParsed = useMemo(
    () =>
      secondaryUrl
        ? parseRoute(splitUrl(secondaryUrl).pathname, tabs, {
            awaitingPlugins: pluginsAwaitingRoute(
              pluginsState.status,
              tabs.length,
            ),
          })
        : null,
    [secondaryUrl, tabs, pluginsState.status],
  )
  const focusedParsed =
    splitOpen && focusPane === 2 && secondaryParsed ? secondaryParsed : parsed
  const focusedPath =
    splitOpen && focusPane === 2 && secondaryUrl
      ? splitUrl(secondaryUrl).pathname
      : path
  const focusedIsWorkspace = focusedParsed.route.view === "workspace" || onDesk

  useEffect(() => {
    if (focusedIsWorkspace) setNoticeFocus({ path: focusedPath })
    else setNoticeFocus({ path: focusedPath, tab: "", sessionId: "" })
  }, [focusedPath, focusedIsWorkspace])

  const currentFullUrl = () => location.pathname + location.search

  // Primary-pane navigation keeps the second pane attached.
  const primaryGoBypass = useCallback(
    (next: string, bypassDirty = false) => {
      const secondary = parseSplit(location.search)
      const dest = secondary ? buildSplitUrl(next, secondary) : next
      return go(dest, bypassDirty)
    },
    [go],
  )
  const primaryGo = useCallback(
    (next: string) => {
      return primaryGoBypass(next, false)
    },
    [primaryGoBypass],
  )

  // Second-pane navigation: the shell `go` rules (the open thread rides
  // across workspace tabs) applied in the pane's own URL space, with the
  // dirty-form guard goExact cannot apply itself (the real pathname
  // does not change when only the second pane moves).
  const secondaryGoBypass = useCallback(
    (next: string, bypassDirty = false) => {
      const currentSecondary = parseSplit(location.search)
      if (!currentSecondary) {
        return go(next, bypassDirty)
      }
      const target = splitUrl(next)
      const here = splitUrl(currentSecondary)
      const workspacePaths = new Set(WORKSPACE_TABS.map(workspacePath))
      let url = next
      if (
        workspacePaths.has(target.pathname) &&
        workspacePaths.has(here.pathname) &&
        !searchParam(target.search, "thread")
      ) {
        const thread = searchParam(here.search, "thread")
        if (thread)
          url = target.pathname + patchSearch(target.search, { thread })
      }
      if (!bypassDirty && splitUrl(url).pathname !== here.pathname && !confirmDirty())
        return false
      const pair = buildSplitUrl(location.pathname + location.search, url)
      if (!parseSplit(splitUrl(pair).search)) return false
      return goExact(pair, undefined, bypassDirty)
    },
    [go, goExact, confirmDirty],
  )
  const secondaryGo = useCallback(
    (next: string) => {
      return secondaryGoBypass(next, false)
    },
    [secondaryGoBypass],
  )

  const uiHostRef = useRef<Parameters<typeof uiController.bindHost>[0] | null>(null)
  const uiHostObj: Parameters<typeof uiController.bindHost>[0] = {
    userId: me.id,
    language: me.language === "fr" ? "fr" : "en",
    mobile,
    splitOpen,
    focusPane,
    setFocusPane,
    navigatePrimary: (next, opts) =>
      primaryGoBypass(next, opts?.bypassDirty === true) !== false,
    navigateSecondary: (next, opts) =>
      secondaryGoBypass(next, opts?.bypassDirty === true) !== false,
    openSplitSecondary: (next, opts) => {
      const ok = goExact(
        buildSplitUrl(location.pathname + location.search, next),
        undefined,
        opts?.bypassDirty === true,
      )
      if (ok) setFocusPane(2)
      return ok
    },
    historyWithBypass: (action, bypassDirty) => {
      if (bypassDirty) suppressDirtyNext()
      if (action === "back") stepBack()
      else history.forward()
    },
    isTourActive: () => Boolean(document.querySelector(".ob-tour")),
  }
  uiHostRef.current = uiHostObj

  useEffect(() => {
    if (onDesk) return
    const proxyHost: Parameters<typeof uiController.bindHost>[0] = {
      get userId() { return uiHostRef.current!.userId },
      get language() { return uiHostRef.current!.language },
      get mobile() { return uiHostRef.current!.mobile },
      get splitOpen() { return uiHostRef.current!.splitOpen },
      get focusPane() { return uiHostRef.current!.focusPane },
      setFocusPane: (p) => uiHostRef.current!.setFocusPane(p),
      navigatePrimary: (n, o) => uiHostRef.current!.navigatePrimary(n, o),
      navigateSecondary: (n, o) => uiHostRef.current!.navigateSecondary(n, o),
      openSplitSecondary: (n, o) => uiHostRef.current!.openSplitSecondary(n, o),
      historyWithBypass: (a, b) => uiHostRef.current!.historyWithBypass(a, b),
      isTourActive: () => uiHostRef.current!.isTourActive(),
    }
    return uiController.bindHost(proxyHost)
  }, [me.id, onDesk])

  useEffect(() => {
    uiController.notifyHostStateChanged()
  }, [mobile, splitOpen, focusPane, me.language])

  useEffect(() => {
    uiController.notifyRouteChanged()
  }, [path, locationSearch])

  const navGo = (next: string): boolean => {
    if (isDesk(splitUrl(next).pathname)) return goExact(DESK_PATH)
    if (onDesk) return desk.current?.navigate(next) ?? false
    return splitOpen && focusPane === 2 ? secondaryGo(next) : primaryGo(next)
  }

  // Sidebar/header navigation: re-tapping the focused pane's current
  // destination is a no-op (app tab behavior), never a duplicate entry.
  const navTo = (next: string) => {
    const herePath =
      splitOpen && focusPane === 2 && secondaryUrl
        ? splitUrl(secondaryUrl).pathname
        : location.pathname
    if (splitUrl(next).pathname !== herePath) navGo(next)
  }

  const primaryPaneNav: PaneNav = {
    pathname: path,
    // Includes ?split= itself; consumers read only their own params and
    // patchSearch preserves the rest, so the pair stays attached.
    search: locationSearch,
    pushSearch: primaryPushSearch,
    backOr: primaryBackOr,
    active: !splitOpen || focusPane === 1,
  }
  const secondaryPaneNav: PaneNav | null = secondaryUrl
    ? buildSecondaryPaneNav(secondaryUrl, focusPane === 2, {
        getUrl: currentFullUrl,
        go: goExact,
        replace,
      })
    : null

  function openSplit() {
    const favorite = registry.commands.find(
      (cmd) =>
        cmd.id === pluginsState.dock?.name &&
        cmd.slots.includes("workspace.dock"),
    )
    if (
      favorite &&
      !("run" in favorite.target) &&
      (!favorite.target.thread || commandThread) &&
      pluginActionUrl(favorite.target, commandThread) !== currentFullUrl()
    ) {
      openDock(favorite)
      return
    }
    let last = HOME_PATH
    try {
      last = localStorage.getItem(`${SPLIT_LAST_KEY}:${me.id}`) || HOME_PATH
      const dest = parseRoute(splitUrl(last).pathname, tabs)
      if (
        dest.route.view === "not-found" ||
        dest.route.view === "plugin-pending" ||
        (searchParam(splitUrl(last).search, "obthread") && !commandThread)
      )
        last = HOME_PATH
    } catch {
      // default pairing is fine
    }
    setFocusPane(2)
    goExact(buildSplitUrl(currentFullUrl(), last))
  }

  /** Close the split, keeping `pane` as the single full-screen page. */
  function maximizePane(pane: 1 | 2) {
    const secondary = parseSplit(location.search)
    if (!secondary) return
    if (pane === 1) {
      // The real pathname stays, so goExact would skip its dirty guard
      // while the second pane (maybe a dirty editor) unmounts.
      if (!confirmDirty()) return
      goExact(stripSplit(currentFullUrl()))
    } else {
      goExact(secondary, "swap")
    }
  }

  function swapPanes() {
    const secondary = parseSplit(location.search)
    if (!secondary) return
    if (
      !goExact(buildSplitUrl(secondary, stripSplit(currentFullUrl())), "swap")
    )
      return
    setFocusPane(focusPane === 1 ? 2 : 1)
  }

  function toggleSplit() {
    if (splitOpen) maximizePane(focusPane)
    else openSplit()
  }

  /** The share of the window `pane` takes (the ratio is the primary's). */
  function setPaneShare(pane: 1 | 2, share: number) {
    const ratio = clampSplitRatio(pane === 1 ? share : 1 - share)
    splitRatioRef.current = ratio
    setSplitRatio(ratio)
  }

  /** A chat action opens a plugin page in the split, beside the chat. */
  function openPluginPane(url: string, width: number | null, from: 1 | 2) {
    if (onDesk) return desk.current?.navigate(url) ?? false
    return launchPluginPanel(url, width, from, {
      currentFullUrl,
      confirmDirty,
      goExact,
      setPaneShare,
      setFocusPane,
    })
  }

  const registry = useMemo(
    () => shellRegistry(pluginsState.plugins, tabs),
    [pluginsState.plugins, tabs],
  )
  const focusedSearch =
    splitOpen && focusPane === 2 && secondaryUrl
      ? splitUrl(secondaryUrl).search
      : locationSearch
  const commandThread = onDesk ? deskThread :
    focusedParsed.route.view === "workspace" &&
    focusedParsed.route.tab === "chat"
      ? searchParam(focusedSearch, "thread")
      : ""
  const commands = useShellCommands(registry, commandThread, (url, width) => {
    openPluginPane(url, width, splitOpen ? focusPane : 1)
  })
  const fr = me.language === "fr"
  const nativeSearch = useDashboardSearch(pluginsState.plugins, fr)
  const searchCommands = useMemo(() => [...commands, ...nativeSearch], [commands, nativeSearch])
  const placements = {
    plugins: pluginsState.plugins, commands: registry.commands, fr, open: navGo,
    windowId: onDesk ? undefined : splitWindowId(splitOpen ? focusPane : 1, reversed),
  }
  const [commandToast, setCommandToast] = useState("")
  useEffect(() => {
    if (!onDesk) return
    if (!me.desktopModeV1) {
      setCommandToast(me.language === "fr" ? "Mode bureau indisponible." : "Desktop Mode unavailable.")
      replace("/apps")
    } else if (locationSearch || path !== DESK_PATH) replace(DESK_PATH)
  }, [onDesk, me.desktopModeV1, me.language, locationSearch, path, replace])
  useEffect(() => {
    function execute(event: Event) {
      const detail = (event as CustomEvent).detail
      if (
        typeof detail?.pluginId !== "string" ||
        typeof detail.command !== "string"
      )
        return
      commands
        .find(
          (entry) =>
            entry.id === `command:${detail.pluginId}:${detail.command}`,
        )
        ?.run?.()
    }
    function notify(event: Event) {
      const message = (event as CustomEvent).detail
      if (typeof message === "string") setCommandToast(message)
    }
    window.addEventListener("ob-plugin-command", execute)
    window.addEventListener("ob-plugin-command-toast", notify)
    return () => {
      window.removeEventListener("ob-plugin-command", execute)
      window.removeEventListener("ob-plugin-command-toast", notify)
    }
  }, [commands])
  const { statuses, publish } = useAppStatus(
    registry.commands,
    pluginsState.plugins,
  )
  function openDock(cmd: (typeof registry.commands)[number]) {
    if ("run" in cmd.target) return cmd.target.run()
    if (cmd.target.thread && !commandThread) return
    const app = pluginActionUrl(cmd.target, commandThread)
    if (onDesk) return desk.current?.navigate(app)
    const primary = stripSplit(currentFullUrl())
    const base =
      secondaryUrl &&
      (primary === app || (focusPane === 2 && secondaryUrl !== app))
        ? secondaryUrl
        : primary
    if (base === app) return
    const pair = dockPair(base, app, pluginsState.layout?.name)
    if (!parseSplit(splitUrl(pair.url).search)) return
    if (
      splitOpen &&
      splitUrl(pair.url).pathname === location.pathname &&
      !confirmDirty()
    )
      return
    const basePane = base === primary ? 1 : 2
    if (!goExact(pair.url, basePane === pair.pane ? "swap" : undefined)) return
    if (currentFullUrl() !== followPluginPanels(pair.url)) return
    setPaneShare(pair.pane, pair.share)
    setFocusPane(pair.pane)
    try {
      localStorage.setItem(SPLIT_RATIO_KEY, String(splitRatioRef.current))
    } catch {}
  }
  function windowHost(pane: 1 | 2): WindowHost {
    return {
      windowId: splitWindowId(pane, reversed),
      focus: () => setFocusPane(pane),
      maximize: splitOpen ? () => maximizePane(pane) : undefined,
      open: (key, launch) => {
        const tab = tabs.find((item) => item.key === key && item.kind === "app")
        if (!tab) return false
        const navigate = pane === 1 ? primaryGoBypass : secondaryGoBypass
        return (
          navigate(
            launch?.path || launch?.params
              ? pluginPanelUrl(tab.key, launch)
              : pluginPath(tab),
            false,
          ) !== false
        )
      },
      openSplit: (url, width) => openPluginPane(url, width, pane),
      openCurrent: (url) => {
        const navigate = pane === 1 ? primaryGoBypass : secondaryGoBypass
        return navigate(url, false) !== false
      },
      publish,
    }
  }

  function onSplitDrag(event: React.PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    const row = splitRowRef.current
    if (!row) return
    document.body.classList.add("ob-preview-dragging")
    const move = (next: PointerEvent) => {
      const rect = row.getBoundingClientRect()
      if (rect.width <= 0) return
      const ratio = clampSplitRatio((next.clientX - rect.left) / rect.width)
      splitRatioRef.current = ratio
      setSplitRatio(ratio)
    }
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      document.body.classList.remove("ob-preview-dragging")
      try {
        localStorage.setItem(SPLIT_RATIO_KEY, String(splitRatioRef.current))
      } catch {
        // session-only ratio is fine
      }
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }

  function nudgeSplit(delta: number) {
    const ratio = clampSplitRatio(splitRatioRef.current + delta)
    splitRatioRef.current = ratio
    setSplitRatio(ratio)
    try {
      localStorage.setItem(SPLIT_RATIO_KEY, String(ratio))
    } catch {
      // session-only ratio is fine
    }
  }

  const makeOpenReply =
    (pane: 1 | 2, paneGo: (next: string) => void) => (sessionId: string) => {
      // Read state agrees with the view: opening the thread clears its
      // notice, wherever the open came from. The thread rides the URL so
      // Back returns to wherever the user was before the notice.
      if (onDesk && !desk.current?.navigate(chatThreadPath(sessionId))) return false
      markNoticesForSession(sessionId)
      if (splitOpen) setFocusPane(pane)
      openNotifiedThread(sessionId)
      if (!onDesk) paneGo(chatThreadPath(sessionId))
      return true
    }

  // "Nouvelle conversation" intent, owned by the shell (not by storage read
  // at a fragile Workspace mount): it survives Workspace remounts and
  // StrictMode's setup/cleanup cycles, and stays active until the user
  // explicitly opens a thread or the first send creates one. A voluntary
  // notification open clears it; a slow history load never can. One ref
  // per pane so a split's two composers never share the intent.
  const blankChatRef = useRef(
    path === CHAT_PATH &&
      new URLSearchParams(location.search).get("welcome") === "1",
  )
  useEffect(() => {
    if (path === CHAT_PATH && location.search === "?welcome=1")
      replace(CHAT_PATH)
  }, [path, replace])
  const blankChatRef2 = useRef(false)
  const makeOpenNewThread =
    (
      pane: 1 | 2,
      paneGo: (next: string) => void,
      blankRef: { current: boolean },
    ) =>
    (seed?: string) => {
      const draftId = createThreadDraftId()
      if (onDesk && !desk.current?.navigate(chatDraftPath(draftId))) return
      blankRef.current = true
      if (seed && me?.id) {
        threadDraftClient(me.id).upsertLocal(
          draftId,
          { text: seed },
          { immediate: true },
        )
        writeLastChatTarget({ kind: "draft", id: draftId })
      } else if (seed) {
        setComposerSeed(seed)
      }
      if (splitOpen) setFocusPane(pane)
      if (!onDesk) paneGo(chatDraftPath(draftId))
    }

  const openReply = makeOpenReply(focusPane, navGo)
  const openNotice = (notice: NoticeItem) => {
    if (!onDesk) markNoticeRead(notice.id)
    if (notice.command) {
      const destination = registry.commands.find(
        (c) =>
          c.id === notice.command &&
          !c.target.thread &&
          pluginsState.plugins.some(
            (p) =>
              p.id === notice.installId &&
              p.enabled &&
              p.pluginId === c.target.pluginId,
          ),
      )
      if (destination) {
        if (onDesk && !("run" in destination.target)) {
          if (!desk.current?.navigate(pluginActionUrl(destination.target, ""))) return
        } else {
          runTarget(destination.target, "", navGo)
        }
        if (onDesk) markNoticeRead(notice.id)
        setActiveNotice(null)
        return
      }
    }
    if (notice.sessionId) {
      setActiveNotice(null)
      if (openReply(notice.sessionId) && onDesk) markNoticeRead(notice.id)
      return
    }
    if (onDesk) markNoticeRead(notice.id)
    setActiveNotice(notice)
  }
  const openNewThread = makeOpenNewThread(
    focusPane,
    navGo,
    focusPane === 2 && splitOpen ? blankChatRef2 : blankChatRef,
  )

  const logout = useCallback(() => {
    if (onDesk && !confirmDirty()) return
    blankChatRef.current = false
    blankChatRef2.current = false
    clearThreadDraftSession(me?.id)
    clearComposerSeed()
    void unsubscribePush()
      .catch(() => {})
      .finally(() => {
        void api("/api/auth/logout", { method: "POST" }).then(() => setMe(null))
      })
  }, [me?.id, setMe, onDesk, confirmDirty])

  const activeKey = navActiveKey(focusedParsed.route)

  // The nav drawer is a temporary overlay sharing the app-wide overlay
  // contract: Escape closes, focus enters the paper and returns to the exact
  // trigger (header hamburger, rail Settings button…) on close, Tab stays
  // confined. The Drawer's Paper already carries role="dialog".
  useOverlayA11y(
    navOpen,
    useCallback(() => setNavOpen(false), []),
    navPaperRef,
  )

  const pluginsViewStatus: PluginsViewStatus = {
    status: pluginsState.status,
    error: pluginsState.error,
    refreshing: pluginsState.refreshing,
    refresh: pluginsState.refresh,
  }

  // The header names the focused pane; the tab title names the pair.
  const NAV_ENTRIES: NavEntry[] = [
    { view: "home", path: HOME_PATH, label: NAV.home, icon: <HomeIcon /> },
    {
      view: "workspace:chat",
      path: CHAT_PATH,
      label: NAV.chat,
      icon: <ChatIcon />,
    },
    { view: "apps", path: "/apps", label: NAV.apps, icon: <AppsIcon /> },
    {
      view: "automations",
      path: "/automations",
      label: NAV.automations,
      icon: <ScheduleIcon />,
    },
    {
      view: "workspace:projects",
      path: "/projects",
      label: NAV.projects,
      icon: <FolderIcon />,
    },
    {
      view: "workspace:media",
      path: "/media",
      label: NAV.media,
      icon: <PhotoLibraryIcon />,
    },
    {
      view: "config",
      path: "/config",
      label: NAV.settings,
      icon: <SettingsIcon />,
      secondary: true,
    },
    {
      view: "help",
      path: HELP_PATH,
      label: NAV.help,
      icon: <HelpIcon />,
      secondary: true,
    },
    {
      view: "admin",
      path: "/admin",
      label: NAV.admin,
      icon: <AdminPanelSettingsIcon />,
      roles: "admin",
      secondary: true,
    },
  ]

  const pageContext = routeContext(focusedParsed.route, text)
  const primaryContext = routeContext(parsed.route, text)
  const secondaryContext = secondaryParsed
    ? routeContext(secondaryParsed.route, text)
    : ""

  // The tab title names the screen — reload and history read like the app.
  useEffect(() => {
    const title =
      splitOpen && secondaryContext
        ? `${primaryContext} | ${secondaryContext}`
        : pageContext
    document.title = title ? `${title} · open-bot` : "open-bot"
  }, [pageContext, primaryContext, secondaryContext, splitOpen])

  // Explicit navigation (go, replace, Back/Forward) moves focus to the
  // content so keyboard and screen-reader users land inside the new view
  // instead of on a stale nav link. Real-time events and in-view state
  // changes never re-path, so they never steal focus. The very first render
  // keeps the browser's default focus position.
  const firstPathRef = useRef(true)
  // Refs only; the trigger is the path itself, not a reactive value inside.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refs only
  useEffect(() => {
    if (restoredFocus.current) return
    if (firstPathRef.current) {
      firstPathRef.current = false
      return
    }
    const main = document.getElementById("ob-main")
    if (
      document.activeElement?.matches(".ob-settings h1") &&
      main?.contains(document.activeElement)
    )
      return
    main?.focus({ preventScroll: true })
  }, [path])

  // Run after the dialog's focus-return cleanup, including same-URL restores.
  useEffect(() => {
    const pane = restoredFocus.current
    if (layoutsOpen || !pane) return
    restoredFocus.current = null
    setFocusPane(pane)
    document
      .getElementById(pane === 1 ? "ob-main" : "ob-main-2")
      ?.focus({ preventScroll: true })
  }, [layoutsOpen])

  const sidebar = (railMode: boolean) => (
    <>
      <nav className="ob-side-nav" aria-label={tr("Main")}>
        {NAV_ENTRIES.filter((entry) => !entry.secondary).map((entry) => (
          <NavLink
            key={entry.view}
            entry={entry}
            rail={railMode}
            active={activeKey === entry.view}
            badge={
              entry.view === "apps" && tabs.length > 0 ? tabs.length : undefined
            }
            onGo={(next) => {
              // Re-tapping the destination already on screen is a no-op
              // (app tab behavior): it must not stack a duplicate history
              // entry or reset in-page state like the open thread. A
              // section entry (Settings) still navigates from a subsection.
              // In a split, "on screen" means the focused pane.
              navTo(next)
              setNavOpen(false)
            }}
          />
        ))}
        <Box Element="hr" className="ob-nav-divider" />
        {NAV_ENTRIES.filter(
          (entry) =>
            entry.secondary && (entry.roles !== "admin" || me.role === "admin"),
        ).map((entry) => (
          <NavLink
            key={entry.view}
            entry={entry}
            rail={railMode}
            active={activeKey === entry.view}
            onGo={(next) => {
              navTo(next)
              setNavOpen(false)
            }}
          />
        ))}
        <DashboardPins key={me.id} {...placements} account={me.id} rail={railMode} close={() => setNavOpen(false)} />
      </nav>
      {railMode ? (
        // Collapsed rail: Settings categories cannot fit, so they stay one
        // explicit tap away — the nav drawer renders the full sidebar
        // (categories included) while Settings is open.
        focusedParsed.route.view === "config" ? (
          <Box className="ob-side-context" sx={{ flex: 1 }}>
            <Tip title={tr("Settings sections")} placement="right">
              <IconButton
                size="small"
                data-ob-nav-sub-trigger="true"
                aria-label={tr("Open Settings sections")}
                aria-haspopup="dialog"
                onClick={() => setNavOpen(true)}
              >
                <SettingsIcon />
              </IconButton>
            </Tip>
          </Box>
        ) : (
          <Box className="ob-side-context" sx={{ flex: 1 }} aria-hidden />
        )
      ) : focusedParsed.route.view === "config" ? (
        <ConfigCategories
          admin={me.role === "admin"}
          active={
            focusedParsed.route.view === "config" ? focusedParsed.route.tab : ""
          }
          onGo={(next) => {
            navGo(next)
            setNavOpen(false)
          }}
        />
      ) : (
        <Box className="ob-side-context" sx={{ flex: 1 }} aria-hidden />
      )}
    </>
  )

  // One renderer for every route, bound to a pane's own navigation: the
  // primary pane renders the real address, the second pane renders the
  // decoded ?split= URL, and every link inside stays in its pane.
  const renderRoute = (
    route: Route,
    paneGo: (next: string) => void,
    paneOpenReply: (sessionId: string) => void,
    paneOpenNewThread: (seed?: string) => void,
    paneBlankRef: { current: boolean },
    pane: 1 | 2,
  ) => {
    if (route.view === "desk") {
      if (!me.desktopModeV1 || pane !== 1) return null
      return (
        <Suspense fallback={<div role="status">…</div>}>
          <Desktop key={me.id} ref={desk} me={me} setMe={setMe} tabs={tabs} mobile={mobile}
            onThread={setDeskThread} signOut={() => setMe(null)} publish={publish} exit={goExact}
            blankChatRef={blankChatRef} />
        </Suspense>
      )
    }
    if (route.view === "admin") {
      return me.role === "admin" ? (
        <Admin key={me.id} meId={me.id} scalingPilot={me.scalingPilot} />
      ) : (
        <Box className="ob-scroll" sx={{ p: 2 }}>
          <Alert severity="error">{tr("Administration réservée aux admins")}</Alert>
        </Box>
      )
    }
    if (route.view === "home")
      return (
        <Dashboard
          me={me}
          widgets={
            <>
            <PlacementButtons slot="home.widget" plugins={pluginsState.plugins} fr={fr}
              windowId={splitWindowId(pane, reversed)} />
            <HomeWidgets
              commands={registry.commands}
              statuses={statuses}
              go={paneGo}
              fr={me.language === "fr"}
            />
            </>
          }
          tabs={tabs}
          go={paneGo}
          onOpenThread={paneOpenReply}
          onNewThread={paneOpenNewThread}
        />
      )
    if (route.view === "help")
      return (
        <Help
          en={me.language === "en"}
          go={paneGo}
          onNewThread={paneOpenNewThread}
          isAdmin={me.role === "admin"}
        />
      )
    if (route.view === "setup")
      return (
        <SetupWizard
          me={me}
          onExit={(next, chat, destination) => {
            setMe(next)
            if (chat) paneOpenNewThread()
            else paneGo(destination ?? HOME_PATH)
          }}
        />
      )
    if (route.view === "not-found") {
      return (
        <Box className="ob-scroll ob-view-enter" sx={{ flex: 1, minHeight: 0 }}>
          <Stack
            spacing={2}
            sx={{ p: { xs: 1.5, sm: 3 }, maxWidth: 640, mx: "auto" }}
          >
            <Typography variant="h5" component="h1">
              {tr("Cette page n’est pas disponible")}
            </Typography>
            <Typography variant="body2" color="textSecondary">
              {tr("L’adresse ")}<Box Element="code">{route.path}</Box>{tr(" ne correspond à aucune page. Le lien est peut-être ancien, ou l’application a été désinstallée.")}
            </Typography>
            <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
              <Button variant="contained" onClick={() => paneGo(HOME_PATH)}>
                {NAV.home}
              </Button>
              <Button variant="outlined" onClick={() => paneGo("/apps")}>
                {NAV.apps}
              </Button>
              <Button variant="text" onClick={stepBack}>
                {tr("Retour")}
              </Button>
            </Stack>
          </Stack>
        </Box>
      )
    }
    // One view for both routes: /apps (the launcher) and /<pluginId>:<tabId>
    // (an open app). The selection lives in the URL, so the launcher, the
    // document title, reload and Back/Forward all agree — picking a tile, a
    // Home shortcut and a search hit land on the same page.
    if (route.view === "apps" || route.view === "plugin")
      return (
        <WindowContext.Provider key={String(reversed)} value={windowHost(pane)}>
          <PluginAppsView
            onDesktop={me.desktopModeV1 ? () => goExact(DESK_PATH) : undefined}
            tabs={tabs}
            plugins={pluginsState.plugins}
            status={pluginsViewStatus}
            selectedKey={route.view === "plugin" ? route.tab.key : ""}
            onOpen={(tab) => paneGo(pluginPath(tab))}
            onSplit={(tab) => openPluginPane(pluginPath(tab), null, pane)}
            onClose={() => paneGo("/apps")}
            onAddPlugin={() => paneGo(pluginsCataloguePath())}
            onManagePlugins={() => paneGo("/config/plugins")}
            meId={me.id}
            onCloseSplit={
              splitOpen ? () => maximizePane(pane === 1 ? 2 : 1) : undefined
            }
            onPaneWidth={
              splitOpen ? (share) => setPaneShare(pane, share) : undefined
            }
          />
        </WindowContext.Provider>
      )
    if (route.view === "plugin-pending") {
      // The URL may name a plugin page. While the install list is in flight
      // the view is a skeleton; if the first load failed, the URL is held
      // with a real error and a retry — never a silent redirect to chat.
      if (pluginsState.status === "error" && tabs.length === 0) {
        return (
          <Box className="ob-scroll" sx={{ p: 2 }}>
            <Stack spacing={2} sx={{ maxWidth: 640, mx: "auto", pt: 4 }}>
              <Alert severity="error">
                <Typography variant="subtitle2" component="h1">
                  {tr("Apps could not load")}
                </Typography>
                <Typography variant="body2" color="textSecondary">
                  {pluginsState.error || tr("The install list is unreachable.")}
                </Typography>
              </Alert>
              <Box>
                <Button
                  variant="contained"
                  startIcon={<RefreshIcon width={18} height={18} />}
                  onClick={() => void pluginsState.refresh()}
                >
                  {tr("Retry")}
                </Button>
              </Box>
              <output className="ob-sr-status">
                {tr("Loading apps failed — retry available")}
              </output>
            </Stack>
          </Box>
        )
      }
      return (
        <Box
          sx={{ height: "100%", p: 2, boxSizing: "border-box" }}
          aria-busy="true"
        >
          <Stack spacing={2} sx={{ maxWidth: 640 }}>
            <Box className="ob-skeleton" sx={{ height: 24, width: 220 }} />
            <Box
              className="ob-skeleton"
              sx={{ height: 200, borderRadius: "12px" }}
            />
            <output className="ob-sr-status">{tr("Loading app")}</output>
          </Stack>
        </Box>
      )
    }
    if (route.view === "automations")
      return (
        <Box className="ob-scroll ob-view-enter">
          <Stack
            spacing={2}
            sx={{ p: 2, maxWidth: 1200, width: "100%", mx: "auto" }}
          >
            <Stack spacing={0.25}>
              <Typography variant="h6" component="h1">
                {NAV.automations}
              </Typography>
              <Typography variant="body2" color="textSecondary">
                {tr("Des tâches exécutées par l’assistant selon un horaire — créez-en une, mettez-la en pause, ou consultez son résultat.")}
              </Typography>
            </Stack>
            <CronView me={me} onOpenThread={paneOpenReply} />
          </Stack>
        </Box>
      )
    if (route.view === "config")
      return (
        <Config
          me={me}
          tab={route.tab}
          onTab={(next) =>
            paneGo(next === "cron" ? "/automations" : configPath(next))
          }
          onChat={paneOpenNewThread}
          onChanged={(profile) => {
            if (profile) return setMe(profile)
            void api<Me>("/api/me")
              .then(setMe)
              .catch(() => {})
          }}
        />
      )
    return (
      <Workspace
        me={me}
        tab={route.view === "workspace" ? route.tab : "chat"}
        onTab={(next) => paneGo(workspacePath(next))}
        onMeRefreshed={setMe}
        blankChatRef={paneBlankRef}
        onOpenPluginPanel={(url, width) => openPluginPane(url, width, pane)}
      />
    )
  }

  const primaryContent = renderRoute(
    parsed.route,
    primaryGo,
    makeOpenReply(1, primaryGo),
    makeOpenNewThread(1, primaryGo, blankChatRef),
    blankChatRef,
    1,
  )
  const secondaryContent =
    secondaryParsed && splitOpen
      ? renderRoute(
          secondaryParsed.route,
          secondaryGo,
          makeOpenReply(2, secondaryGo),
          makeOpenNewThread(2, secondaryGo, blankChatRef2),
          blankChatRef2,
          2,
        )
      : null

  const paneBar = (pane: 1 | 2, title: string) => (
    <Box className="ob-split-bar">
      <Typography variant="caption" className="ob-split-title">
        {mobile ? tr("Affichage") : title || "open-bot"}
      </Typography>
      <Button
        size="small"
        aria-haspopup="dialog"
        onClick={() => setLayoutsOpen(true)}
      >
        {me.language === "fr" ? "Dispositions" : "Layouts"}
      </Button>
      <Tip title={tr("Échanger les panneaux")} placement="bottom">
        <IconButton
          size="small"
          aria-label={tr("Échanger les panneaux")}
          onClick={swapPanes}
        >
          <SwapHorizIcon width={16} height={16} />
        </IconButton>
      </Tip>
      <Tip title={tr("Afficher ce panneau en plein écran")} placement="bottom">
        <IconButton
          size="small"
          aria-label={tr("Afficher {0} en plein écran", title || (tr.fr ? "ce panneau" : "this pane"))}
          onClick={() => maximizePane(pane)}
        >
          <FullscreenIcon width={16} height={16} />
        </IconButton>
      </Tip>
    </Box>
  )

  const dashboardNavigate: DashboardNavigate = async (destination, target, windowId, selection) => {
    const url = dashboardUrl(destination, tabs, selection)
    if (!url || tourActive || document.hidden || !["current", "beside"].includes(target)) return "unavailable"
    if (path + locationSearch !== currentFullUrl()) return "stale_context"
    if (onDesk) {
      if (windowId !== undefined && typeof windowId !== "string") return "stale_context"
      if (!me.desktopModeV1 || !desk.current) return "unavailable"
      if (destination === "chat" && selection && !confirmDirty()) return "dirty_form"
      return desk.current.navigate(url) ? "accepted" : "unavailable"
    }
    if (typeof windowId === "string") return "stale_context"
    const from = windowId ?? splitWindowId(splitOpen ? focusPane : 1, reversed)
    const pair = dashboardPair(currentFullUrl(), url, target, from, reversed)
    if (!pair) return "stale_context"
    const expected = followPluginPanels(pair.url)
    // A search-only change can close a dirty editor in either pane.
    if (currentFullUrl() !== expected && !confirmDirty()) return "dirty_form"
    if (!goExact(pair.url, undefined, true)) return "unavailable"
    setFocusPane(pair.pane)
    return checkArrival(destination, pair.pane, expected, selection)
  }

  const fullUrl = path + locationSearch
  const allowDock = !isProtectedEmbedRoute(
    fullUrl,
    Boolean(me.mustChangePassword),
    { allowDesk: false },
  )
  const allowSearchModal = !isProtectedEmbedRoute(
    fullUrl,
    Boolean(me.mustChangePassword),
    { allowDesk: true },
  )
  const openEmbedFullApp = (tabKey: string, tabPath?: string | null): boolean => {
    const targetTab = tabs.find((t) => t.key === tabKey)
    if (!targetTab) return false
    const url =
      targetTab.kind === "app" && tabPath
        ? pluginPanelUrl(tabKey, { path: tabPath })
        : pluginPath(targetTab)
    return navGo(url)
  }
  const openEmbedInSplit = (
    tabKey: string,
    tabPath?: string | null,
    fromPane?: 1 | 2,
  ): boolean => {
    if (onDesk || mobile) return openEmbedFullApp(tabKey, tabPath)
    const targetTab = tabs.find((t) => t.key === tabKey)
    if (!targetTab) return false
    const url =
      targetTab.kind === "app" && tabPath
        ? pluginPanelUrl(tabKey, { path: tabPath })
        : pluginPath(targetTab)
    return openPluginPane(url, null, fromPane ?? (splitOpen ? focusPane : 1))
  }

  return (
    <AppearanceProvider primary={path + locationSearch} secondary={secondaryUrl}>
    <DashboardHost identity={me.id} plugins={pluginsState.status === "ready" && !pluginsState.error && pluginsState.identityKey === me.id ? pluginsState.plugins : []} fr={fr} navigate={dashboardNavigate} tourActive={tourActive}>
    <PluginEmbedsProvider
      account={me.id}
      tabs={tabs}
      fullUrl={fullUrl}
      mustChangePassword={Boolean(me.mustChangePassword)}
      onDesk={onDesk}
      fr={me.language !== "en"}
      openFullApp={openEmbedFullApp}
      openInSplit={openEmbedInSplit}
    >
    <ResourceProvider commands={registry.commands} open={openPluginPane}>
      <Box className="ob-shell">
        {layoutsOpen && splitOpen && (
          <SavedLayoutsDialog
            account={me.id}
            fr={me.language === "fr"}
            catalog={layoutCatalog}
            url={currentFullUrl()}
            state={{ ratio: splitRatio, focus: focusPane, reversed }}
            onClose={() => setLayoutsOpen(false)}
            onRestore={(layout, url) => {
              const swap = layout.reversed !== windowOrder(history.state)
              // goExact guards path changes; query-only and order changes can
              // replace a dirty secondary pane or remount both windows too.
              if (
                splitUrl(url).pathname === location.pathname &&
                (swap || currentFullUrl() !== url) &&
                !confirmDirty()
              )
                return
              if (
                !goExact(url, swap ? "swap" : undefined) ||
                currentFullUrl() !== url
              )
                return
              setPaneShare(1, layout.ratio)
              try {
                localStorage.setItem(SPLIT_RATIO_KEY, String(layout.ratio))
              } catch {}
              restoredFocus.current = layout.focus
              setFocusPane(layout.focus)
              setLayoutsOpen(false)
            }}
          />
        )}
        {/* One permanent shell header for every authenticated view: brand,
          nav control, page context on the left; Profile · Theme ·
          Notifications · Search on the right (in that exact order). */}
        <Tours
          onActivity={setTourActive}
          key={me.id}
          me={me}
          path={path}
          go={goExact}
          plugins={pluginsState.plugins}
          tabs={tabs}
        />
        <UiControlOverlays language={me.language === "fr" ? "fr" : "en"} />
        <Companion
          account={me.id}
          fr={(me.setup?.assistant?.lang ?? me.language) !== "en"}
          thread={commandThread || null}
          onOpenThread={openReply}
        />
        <UiControlBanner language={me.language === "fr" ? "fr" : "en"} />
        <PluginSurfaces
          account={me.id}
          plugins={onDesk ? [] : pluginsState.plugins}
          fr={me.language === "fr"}
          thread={commandThread || null}
          page={
            focusedParsed.route.view === "workspace"
              ? focusedParsed.route.tab
              : focusedParsed.route.view
          }
        >
          <AppHeader
            me={me}
            mobile={mobile}
            pageContext={pageContext}
            pageActions={<PageCommands key={focusedPath} {...placements} page={dashboardPage(focusedParsed.route)} />}
            themeMode={mode}
            onToggleTheme={onToggleTheme}
            onToggleNav={() => {
              if (mobile) setNavOpen(true)
              else setRailPersisted(!rail)
            }}
            navCollapsed={mobile ? undefined : rail}
            appTabs={tabs}
            commands={[
              ...searchCommands,
              ...(allowDock
                ? [
                    {
                      id: "nav:embed-dock",
                      group: "apps" as const,
                      title:
                        me.language !== "en"
                          ? "Panneau des tableaux de bord"
                          : "Dashboard dock",
                      keywords: [
                        "dock",
                        "embed",
                        "panneau",
                        "tableaux",
                        "dashboard",
                        "widget",
                      ],
                      activate: () =>
                        window.dispatchEvent(
                          new CustomEvent("ob-toggle-embed-dock"),
                        ),
                    },
                  ]
                : []),
              ...(me.desktopModeV1
                ? [
                    {
                      id: "nav:desk",
                      group: "apps" as const,
                      title: onDesk
                        ? me.language === "fr"
                          ? "Changer de fenêtre"
                          : "Switch windows"
                        : me.language === "fr"
                          ? "Mode bureau"
                          : "Desktop Mode",
                      keywords: [
                        "desk",
                        "desktop",
                        "bureau",
                        "windows",
                        "fenêtres",
                      ],
                      run: () =>
                        onDesk ? desk.current?.switcher() : goExact(DESK_PATH),
                    },
                  ]
                : []),
            ]}
            onOpenThread={openReply}
            onOpenNotice={openNotice}
            onNewThread={() => openNewThread()}
            go={navGo}
            onLogout={logout}
            splitOpen={splitOpen}
            onToggleSplit={onDesk ? undefined : toggleSplit}
            allowDock={allowDock}
            allowSearchModal={allowSearchModal}
          />
        </PluginSurfaces>
        <Box className="ob-shell-body">
          {mobile ? null : (
            <aside
              className={`ob-sidebar${rail ? " ob-rail" : ""}`}
              aria-label={tr("Sidebar")}
            >
              {sidebar(rail)}
            </aside>
          )}
          {/* Keyboard escape hatch: first tab stop lands past the chrome. */}
          <a href="#ob-main" className="ob-skip-link">
            {tr("Aller au contenu")}
          </a>
          <div className="ob-split-col">
            {splitOpen && mobile ? (
              // biome-ignore lint/a11y/useSemanticElements: a labelled switcher group, not form controls — fieldset would misdescribe it
              <div
                className="ob-split-switcher"
                role="group"
                aria-label={tr("Écran partagé")}
              >
                {(
                  [
                    [1, primaryContext],
                    [2, secondaryContext],
                  ] as const
                ).map(([pane, title]) => (
                  <button
                    key={pane}
                    type="button"
                    className="ob-split-switch"
                    aria-pressed={focusPane === pane}
                    onClick={() => setFocusPane(pane)}
                  >
                    {title || "open-bot"}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="ob-split-row" ref={splitRowRef}>
              <section
                className="ob-split-pane"
                data-dashboard-window={onDesk ? undefined : splitWindowId(1, reversed)}
                data-focused={splitOpen && focusPane === 1 ? "true" : undefined}
                aria-label={
                  splitOpen ? tr("Panneau 1 : {0}", primaryContext) : undefined
                }
                hidden={splitOpen && mobile && focusPane !== 1}
                style={
                  splitOpen && !mobile
                    ? { flexBasis: `${splitRatio * 100}%` }
                    : undefined
                }
                onPointerDownCapture={() => {
                  if (splitOpen && focusPane !== 1) setFocusPane(1)
                }}
                onFocusCapture={() => {
                  if (splitOpen && focusPane !== 1) setFocusPane(1)
                }}
              >
                {splitOpen ? paneBar(1, primaryContext) : null}
                {/* biome-ignore lint/correctness/useUniqueElementIds: the skip link href must name the same static anchor */}
                <main
                  className="ob-content"
                  key={routeViewKey(parsed.route)}
                  id="ob-main"
                  data-dashboard-page={dashboardPage(parsed.route) ?? undefined}
                  data-ob-tour="page"
                  tabIndex={-1}
                >
                  <PaneNavContext.Provider value={primaryPaneNav}>
                    <ResourcePane.Provider value={1}>
                      {primaryContent}
                    </ResourcePane.Provider>
                  </PaneNavContext.Provider>
                </main>
              </section>
              {splitOpen && !mobile ? (
                // biome-ignore lint/a11y/useSemanticElements: interactive window splitter (focusable separator carrying valuenow), not a thematic break
                <div
                  className="ob-split-divider"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={tr("Redimensionner les panneaux")}
                  aria-valuemin={25}
                  aria-valuemax={75}
                  aria-valuenow={Math.round(splitRatio * 100)}
                  tabIndex={0}
                  onPointerDown={onSplitDrag}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowLeft") {
                      event.preventDefault()
                      nudgeSplit(-0.02)
                    } else if (event.key === "ArrowRight") {
                      event.preventDefault()
                      nudgeSplit(0.02)
                    }
                  }}
                />
              ) : null}
              {splitOpen && secondaryPaneNav ? (
                <section
                  className="ob-split-pane"
                  data-dashboard-window={splitWindowId(2, reversed)}
                  data-focused={focusPane === 2 ? "true" : undefined}
                  aria-label={tr("Panneau 2 : {0}", secondaryContext)}
                  hidden={mobile && focusPane !== 2}
                  style={
                    !mobile
                      ? { flexBasis: `${(1 - splitRatio) * 100}%` }
                      : undefined
                  }
                  onPointerDownCapture={() => {
                    if (focusPane !== 2) setFocusPane(2)
                  }}
                  onFocusCapture={() => {
                    if (focusPane !== 2) setFocusPane(2)
                  }}
                >
                  {paneBar(2, secondaryContext)}
                  {/* The primary pane owns the <main> landmark; this pane is
                    a labelled region so the document keeps one main. */}
                  {/* biome-ignore lint/correctness/useUniqueElementIds: one static anchor per pane, named by shell scroll/focus code */}
                  <div
                    className="ob-content"
                    key={
                      secondaryParsed
                        ? routeViewKey(secondaryParsed.route)
                        : "split"
                    }
                    id="ob-main-2"
                    data-dashboard-page={secondaryParsed && dashboardPage(secondaryParsed.route) || undefined}
                    tabIndex={-1}
                  >
                    <PaneNavContext.Provider value={secondaryPaneNav}>
                      <ResourcePane.Provider value={2}>
                        {secondaryContent}
                      </ResourcePane.Provider>
                    </PaneNavContext.Provider>
                  </div>
                </section>
              ) : null}
            </div>
            {allowDock && (
              <PluginEmbedDock account={me.id} tabs={tabs} edge="bottom" />
            )}
          </div>
          {allowDock && (
            <PluginEmbedDock account={me.id} tabs={tabs} edge="right" />
          )}
        </Box>

        <Drawer
          open={navOpen}
          onClose={() => setNavOpen(false)}
          variant="temporary"
          anchor="left"
          width={300}
          ref={navPaperRef}
          aria-label="Navigation"
        >
          <Box
            sx={{
              p: 1.25,
              display: "flex",
              flexDirection: "column",
              minHeight: "100%",
              boxSizing: "border-box",
            }}
          >
            {sidebar(false)}
          </Box>
        </Drawer>

        <WorkspaceBar
          commands={registry.commands}
          statuses={statuses}
          go={navGo}
          thread={commandThread}
          openDock={openDock}
          fr={me.language === "fr"}
        />
        <AgentNotices onOpenNotice={openNotice} onNavigate={navGo} />
        <Snackbar
          key={commandToast}
          open={!!commandToast}
          position="bottom-right"
          autoHideDuration={4500}
          message={commandToast}
          onClose={() => setCommandToast("")}
        />
        <NoticeDialog
          notice={activeNotice}
          onClose={() => setActiveNotice(null)}
          onNavigate={navGo}
        />
        <NewCronResults onOpenThread={openReply} />

        <ResetApprovals />
        <PluginTrustRequests
          fr={me.language === "fr"}
          onOpenPolicies={() => navGo("/config/plugins?tab=policies")}
        />
      </Box>
    </ResourceProvider>
    <QuestionsDialogHost />
    </PluginEmbedsProvider>
    </DashboardHost>
    </AppearanceProvider>
  )
}
