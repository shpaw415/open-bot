import { flushSync } from "react-dom"
import {
  type Ref,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  AccessibleDialog,
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import { ApiHttpError, api, type Me } from "../api"
import {
  type PaneNav,
  PaneNavContext,
  patchSearch,
  searchParam,
  splitUrl,
} from "../back-nav"
import { AppearanceWallpaper } from "../AppearanceStage"
import { dirtyForms } from "../dirty-form"
import { AppTileIcon } from "../icons"
import { usePluginEmbedsOptional } from "../plugin-embed-context"
import { pluginActionsOf } from "../plugin-actions"
import { Handoff } from "../plugin-handoff"
import {
  type PluginPanelLaunch,
  parsePluginLaunch,
  pluginPanelUrl,
} from "../plugin-panel"
import { clearDesktopStorage, sweepDesktopStorage } from "../plugin-storage"
import { AppTab, type PluginTab } from "../plugin-tabs"
import { usePlugins } from "../plugin-ui"
import { WindowContext, type WindowHost } from "../plugin-window"
import { CHAT_PATH, parseRoute, pluginPath, workspacePath } from "../routes"
import { Workspace } from "../Workspace"
import { mountDesktopLeases, revalidateDesktopLeases } from "./frame-lease"
import {
  create,
  currentTab,
  type Desk,
  dismiss,
  empty,
  fits,
  focus,
  type Id,
  type Item,
  journal,
  patch,
  pinsFrom,
  pinsKey,
  placed,
  placements,
  restore,
  same,
  schedule,
  shownWindows,
  snapshot,
  space,
  type Target,
  target,
} from "./model"
import { soleReview } from "./peer"
import { DeskWindow } from "./Window"
import "./desktop.css"

export type DesktopApi = {
  navigate: (url: string) => boolean
  switcher: () => void
}
type Props = {
  signOut: () => void
  ref: Ref<DesktopApi>
  me: Me
  setMe: (me: Me) => void
  tabs: PluginTab[]
  mobile: boolean
  onThread: (thread: string) => void
  publish: WindowHost["publish"]
  exit: (url: string) => boolean
  blankChatRef: { current: boolean }
}
type Choice = { url: string; ids: Map<Id, number>; shareId: string }
const chat: Target = { kind: "chat" }
const keyOf = (w: Item) => (w.target.kind === "app" ? w.target.key : "chat")
const threadOf = (w?: Item) => searchParam(w?.search ?? "", "thread")
function read(account: string) {
  try {
    return {
      desk: restore(sessionStorage.getItem(journal(account))),
      warn: false,
    }
  } catch {
    return { desk: empty, warn: true }
  }
}
function matches(w: Item, t: Target, l: PluginPanelLaunch | null) {
  return (
    same(w.target, t) &&
    !l?.params &&
    !w.launch?.params &&
    (w.launch?.threadId ?? null) === (l?.threadId ?? null) &&
    (w.launch?.actionId ?? null) === (l?.actionId ?? null) &&
    (w.launch?.path ?? null) === (l?.path ?? null)
  )
}
export default function Desktop({
  ref,
  signOut,
  me,
  setMe,
  tabs,
  mobile,
  onThread,
  publish,
  exit,
  blankChatRef,
}: Props) {
  useLayoutEffect(() => mountDesktopLeases(), [])
  const store = usePlugins()
  const handoff = useContext(Handoff)
  const embeds = usePluginEmbedsOptional()
  const actions = useMemo(
    () => pluginActionsOf(store.plugins, tabs),
    [store.plugins, tabs],
  )
  const fr = me.language === "fr"
  const t = (en: string, frText: string) => (fr ? frText : en)
  const [initial] = useState(() => read(me.id))
  const [d, setD] = useState(initial.desk)
  const live = useRef(d)
  const [warn, setWarn] = useState(initial.warn)
  const [notice, setNotice] = useState("")
  const [dragging, setDragging] = useState<Id | null>(null)
  const [suspended, setSuspended] = useState(false)
  const [offline, setOffline] = useState(false)
  const verifyEpoch = useRef(0)
  const [hidden, setHidden] = useState(document.hidden)
  const [blocked, setBlocked] = useState(false)
  const [query, setQuery] = useState("")
  const [panel, setPanel] = useState<"apps" | "switch" | Choice | null>(null)
  const dismissRef = useRef(dismissPanel)
  dismissRef.current = dismissPanel
  const [pins, setPins] = useState(() => {
    try {
      return pinsFrom(localStorage.getItem(pinsKey(me.id)))
    } catch {
      return []
    }
  })
  const [bounds, setBounds] = useState({ width: 1000, height: 720 })
  const stage = useRef<HTMLDivElement>(null)
  const taskbar = useRef<HTMLButtonElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const roving = useRef<HTMLButtonElement | null>(null)
  function rove(button: HTMLButtonElement | null) {
    if (!bar.current) return
    const target =
      button && bar.current.contains(button) ? button : taskbar.current
    for (const candidate of bar.current.querySelectorAll("button"))
      candidate.tabIndex = candidate === target ? 0 : -1
    roving.current = target
  }
  useLayoutEffect(() => rove(roving.current))
  const showSet = useRef<{ ids: Id[]; focus: Id | null } | null>(null)
  const dirty = useRef(new Map<Id, symbol>())
  const alive = useRef(true)
  const chatWindow = d.items.find((w) => w.target.kind === "chat")
  const active = d.items.find((w) => w.id === d.focus)
  const selectedThread =
    chatWindow?.phase === "ready" ? threadOf(chatWindow) : ""
  const shownIds = shownWindows(d, bounds, mobile)
  const busyText = t(
    "This window is busy or unavailable.",
    "Cette fenêtre est occupée ou indisponible.",
  )
  const limit = t(
    "Window limit reached. Close a window or switch to an open one.",
    "Limite atteinte. Fermez une fenêtre ou passez à une fenêtre ouverte.",
  )
  const fail = (message = busyText) => {
    setNotice(message)
    return false
  }
  const recheck = useRef(async () => {})
  recheck.current = async () => {
    const epoch = ++verifyEpoch.current
    const current = () => alive.current && verifyEpoch.current === epoch
    setOffline(false)
    try {
      const user = await api<Me>("/api/me", {
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
      })
      if (!current()) return
      if (user.id !== me.id || !user.desktopModeV1 || user.mustChangePassword) {
        signOut()
        return
      }
      if (!(await store.refreshChecked(AbortSignal.timeout(12000))))
        throw Error()
      if (!current()) return
      if (!(await revalidateDesktopLeases())) throw Error()
      if (current()) setSuspended(false)
    } catch (error) {
      if (!current()) return
      if (error instanceof ApiHttpError && [401, 403].includes(error.status))
        signOut()
      else setOffline(true)
    }
  }
  function commit(next: Desk) {
    if (!alive.current || live.current === next) return
    if (dragging && !next.items.some((w) => w.id === dragging))
      setDragging(null)
    const prior = live.current.focus
    const readyChat = (state: Desk) =>
      state.items.find((w) => w.target.kind === "chat" && w.phase === "ready")
    const before = readyChat(live.current)
    const after = readyChat(next)
    if (before?.id !== after?.id || threadOf(before) !== threadOf(after))
      handoff?.desktopSelection(threadOf(after))
    live.current = schedule(next)
    if (
      prior &&
      prior !== next.focus &&
      !next.items.some((w) => w.id === prior && !w.minimized)
    ) {
      requestAnimationFrame(() => {
        if (
          !alive.current ||
          document.querySelector('[role="dialog"][aria-modal="true"]')
        )
          return
        const current = live.current.focus
        const dest = current
          ? stage.current?.querySelector<HTMLElement>(
              `[data-desk-id="${current}"] .desk-name`,
            )
          : taskbar.current
        dest?.focus({ preventScroll: true })
      })
    }
    setD(live.current)
  }
  const lookup = (id: Id) => live.current.items.find((w) => w.id === id)
  function update(w: Item, delta: Partial<Item>) {
    const current = lookup(w.id)
    if (
      !current ||
      current.epoch !== w.epoch ||
      Object.entries(delta).every(([k, v]) => current[k as keyof Item] === v)
    )
      return
    commit(patch(live.current, w.id, delta))
  }
  function forget(id: Id) {
    handoff?.dropDesktop(id)
    clearDesktopStorage(me.id, id)
  }
  function close(id: Id) {
    const w = lookup(id)
    if (!w || !discard(w)) return false
    forget(id)
    commit(dismiss(live.current, id, true))
    return true
  }
  function discard(w: Item) {
    return (
      !w.dirty ||
      window.confirm(
        t(
          "Discard unsaved changes in this window?",
          "Ignorer les modifications non enregistrées dans cette fenêtre ?",
        ),
      )
    )
  }
  function reset() {
    if (
      live.current.items.some((w) => w.dirty) &&
      !window.confirm(
        t("Discard all unsaved changes?", "Ignorer toutes les modifications ?"),
      )
    )
      return
    for (const w of live.current.items) forget(w.id)
    clearDesktopStorage(me.id)
    showSet.current = null
    commit({ ...empty })
    setPanel(null)
    try {
      sessionStorage.removeItem(journal(me.id))
      setWarn(false)
    } catch {
      setWarn(true)
    }
  }
  function savePins(next: string[]) {
    if (next.length > 24)
      return fail(t("Up to 24 pins.", "24 épingles maximum."))
    setPins(next)
    try {
      localStorage.setItem(pinsKey(me.id), JSON.stringify(next))
    } catch {
      setWarn(true)
    }
  }
  useLayoutEffect(() => {
    alive.current = true
    const element = stage.current
    if (!element) return
    const measure = () => {
      if (element.clientWidth && element.clientHeight)
        setBounds({ width: element.clientWidth, height: element.clientHeight })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    const changed = () => setHidden(document.hidden)
    const modal = () =>
      setBlocked(
        Boolean(
          document.querySelector(
            '[role="dialog"][aria-modal="true"],dialog[open]',
          ),
        ),
      )
    const overlays = new MutationObserver(modal)
    overlays.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-modal", "open"],
    })
    modal()
    document.addEventListener("visibilitychange", changed)
    const suspend = (e: PageTransitionEvent) => {
      if (!e.persisted) return
      verifyEpoch.current++
      element.inert = true
      element.style.visibility = "hidden"
      dismissRef.current()
      setSuspended(true)
    }
    function restorePage(e: PageTransitionEvent) {
      if (e.persisted) void recheck.current()
    }
    window.addEventListener("pagehide", suspend)
    window.addEventListener("pageshow", restorePage)
    return () => {
      alive.current = false
      observer.disconnect()
      overlays.disconnect()
      document.removeEventListener("visibilitychange", changed)
      window.removeEventListener("pagehide", suspend)
      window.removeEventListener("pageshow", restorePage)
      for (const key of dirty.current.values()) dirtyForms.clear(key)
      dirty.current.clear()
      onThread("")
    }
  }, [onThread])
  useLayoutEffect(() => {
    const el = stage.current
    if (!el) return
    el.inert = suspended
    el.style.visibility = suspended ? "hidden" : ""
  }, [suspended])
  useEffect(() => {
    if (!panel || typeof panel !== "object") return
    const timer = setTimeout(() => {
      handoff?.discard(panel.shareId)
      setPanel(null)
    }, 60000)
    return () => clearTimeout(timer)
  }, [panel, handoff])
  useLayoutEffect(() => {
    for (const [id, key] of dirty.current)
      if (!d.items.some((w) => w.id === id && w.dirty)) {
        dirtyForms.clear(key)
        dirty.current.delete(id)
      }
    for (const w of d.items)
      if (w.dirty && !dirty.current.has(w.id)) {
        const key = Symbol()
        dirty.current.set(w.id, key)
        dirtyForms.mark(key)
      }
    onThread(
      active?.target.kind === "chat" &&
        active.phase === "ready" &&
        !hidden &&
        !suspended
        ? selectedThread
        : "",
    )
  }, [d, active, hidden, suspended, selectedThread, onThread])
  // A failed refresh is not evidence of uninstall. Only a successful list may prune.
  const prune = useRef(() => {})
  prune.current = () => {
    if (store.status !== "ready") return
    let next = live.current
    for (const w of next.items) {
      if (w.target.kind === "app" && !currentTab(w.target, tabs)) {
        forget(w.id)
        next = dismiss(next, w.id, true)
        setNotice(
          t(
            "An application changed or is no longer available. Reopen it from Apps.",
            "Une application a changé ou est indisponible. Rouvrez-la depuis Applications.",
          ),
        )
      }
    }
    sweepDesktopStorage(me.id, new Set(next.items.map((w) => w.id)))
    commit(next)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a catalog transition may reconcile installed windows
  useLayoutEffect(() => prune.current(), [store.status, tabs, me.id])
  const serialized = useMemo(() => snapshot(d), [d])
  useLayoutEffect(() => {
    if (d === initial.desk) return
    try {
      sessionStorage.setItem(journal(me.id), serialized)
    } catch {
      setWarn(true)
    }
  }, [serialized, me.id, initial.desk, d])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(""), 5500)
    return () => clearTimeout(timer)
  }, [notice])
  function raise(id: Id) {
    showSet.current = null
    if (live.current.focus !== id) commit(focus(live.current, id))
  }
  function activate(id: Id) {
    raise(id)
    setPanel(null)
    requestAnimationFrame(() => {
      if (live.current.focus === id)
        stage.current
          ?.querySelector<HTMLElement>(`[data-desk-id="${id}"] .desk-name`)
          ?.focus()
    })
  }
  function showDesktop() {
    const previous = showSet.current
    const state = live.current
    if (previous) {
      const next = {
        ...state,
        items: state.items.map((w) =>
          previous.ids.includes(w.id) ? { ...w, minimized: false } : w,
        ),
      }
      commit(
        previous.focus && lookup(previous.focus)
          ? focus(next, previous.focus)
          : {
              ...next,
              focus:
                next.order
                  .slice()
                  .reverse()
                  .find((id) =>
                    next.items.some((w) => w.id === id && !w.minimized),
                  ) ?? null,
            },
      )
      showSet.current = null
    } else {
      if (!state.focus) return
      showSet.current = {
        ids: state.items.filter((w) => !w.minimized).map((w) => w.id),
        focus: state.focus,
      }
      commit({
        ...state,
        focus: null,
        items: state.items.map((w) => ({ ...w, minimized: true })),
      })
    }
  }
  async function resume(w: Item) {
    if (w.target.kind === "chat" && threadOf(w)) {
      const id = threadOf(w)
      try {
        const info = await api<{ id: string }>(
          `/api/opencode/session/${encodeURIComponent(id)}`,
        )
        if (info.id !== id) throw Error()
      } catch {
        return fail(
          t(
            "Conversation unavailable. Retry or close this window.",
            "Conversation indisponible. Réessayez ou fermez cette fenêtre.",
          ),
        )
      }
      if (
        !alive.current ||
        lookup(w.id)?.phase !== "parked" ||
        threadOf(lookup(w.id)) !== id
      )
        return
    }
    if (
      w.target.kind === "app" &&
      (store.status !== "ready" || !currentTab(w.target, tabs))
    )
      return fail()
    if (w.target.kind === "chat") blankChatRef.current = !threadOf(w)
    update(w, { phase: w.target.kind === "chat" ? "ready" : "queued" })
    activate(w.id)
  }
  function chatTo(search: string) {
    const state = live.current
    const existing = state.items.find((w) => w.target.kind === "chat")
    if (!existing && !space(state, chat)) return fail(limit)
    const w = existing ?? create(chat, state.items.length)
    if (!existing || search) {
      const item = { ...w, search, phase: "ready" as const }
      if (search) blankChatRef.current = !!searchParam(search, "draft")
      commit(
        focus(
          {
            ...state,
            items: existing
              ? state.items.map((win) => (win.id === w.id ? item : win))
              : [...state.items, item],
          },
          w.id,
        ),
      )
    }
    activate(w.id)
    return true
  }
  function dismissPanel() {
    if (panel && typeof panel === "object") handoff?.discard(panel.shareId)
    setPanel(null)
  }
  function open(
    url: string,
    options: { fresh?: boolean; replace?: Id; chosen?: Id } = {},
  ): boolean {
    if (!alive.current || suspended) return false
    const state = live.current
    const { pathname, search } = splitUrl(url)
    const { route } = parseRoute(pathname, tabs)
    if (route.view === "workspace" && route.tab === "chat")
      return chatTo(search)
    if (route.view !== "plugin" || route.tab.kind !== "app") {
      if (
        options.replace ||
        options.fresh ||
        !url.startsWith("/") ||
        url.startsWith("//") ||
        route.view === "not-found"
      )
        return fail()
      if (
        !dirtyForms.hasDirty() &&
        !window.confirm(
          t(
            "Open this page in Classic?",
            "Ouvrir cette page en mode classique ?",
          ),
        )
      )
        return false
      return exit(url)
    }
    const tab = route.tab
    const dest = target(tab)
    const launch = parsePluginLaunch(search)
    if (!dest || store.status !== "ready") return fail()
    if (launch?.actionId) {
      const act = actions.find(
        (a) =>
          a.tabKey === tab.key &&
          a.key === `${tab.pluginId}:${launch.actionId}`,
      )
      if (
        !act ||
        act.path !== launch.path ||
        act.thread !== (launch.threadId !== null)
      )
        return fail()
    }
    if (
      launch?.threadId != null &&
      (!launch.actionId ||
        !launch.threadId ||
        launch.threadId !==
          threadOf(
            state.items.find(
              (w) => w.target.kind === "chat" && w.phase === "ready",
            ),
          ))
    )
      return fail()
    const candidates = [...state.order].reverse().flatMap((id) => {
      const w = lookup(id)
      return w &&
        matches(w, dest, launch) &&
        (!launch?.shareId ||
          (w.phase === "ready" && shownIds.has(w.id) && !w.dirty))
        ? [w]
        : []
    })
    if (
      !options.chosen &&
      !options.fresh &&
      !options.replace &&
      launch?.shareId &&
      candidates.length > 1
    ) {
      if (panel && typeof panel === "object") return fail()
      setPanel({
        url,
        ids: new Map(candidates.map((w) => [w.id, w.epoch])),
        shareId: launch.shareId,
      })
      return true
    }
    const existing = options.replace
      ? lookup(options.replace)
      : options.fresh
        ? undefined
        : options.chosen
          ? candidates.find((w) => w.id === options.chosen)
          : (candidates.find((w) => w.phase !== "parked") ?? candidates[0])
    if ((options.chosen || options.replace) && !existing) return fail()
    if (options.replace && existing && !discard(existing)) return false
    const base = options.replace ? dismiss(state, options.replace, true) : state
    const newWindow = !existing || !!options.replace
    if (newWindow && !space(base, dest)) return fail(limit)
    const win =
      !existing || options.replace ? create(dest, base.items.length) : existing
    if (
      launch?.shareId &&
      !handoff?.reserveDesktop(launch.shareId, win.id, tab, launch)
    )
      return fail()
    if (options.replace && existing) {
      win.placement = existing.placement
      win.free = existing.free
      win.beforeMax = existing.beforeMax
      forget(existing.id)
    }
    if (newWindow) {
      win.launch = launch
      commit(focus({ ...base, items: [...base.items, win] }, win.id))
    } else if (launch?.shareId) update(win, { launch })
    activate(win.id)
    return true
  }
  useImperativeHandle(ref, () => ({
    navigate: open,
    switcher: () => {
      if (!suspended) showSwitcher()
    },
  }))
  const names = (w: Item) => {
    const tab = currentTab(w.target, tabs)
    const ordinal =
      d.items
        .filter((x) => same(x.target, w.target))
        .findIndex((x) => x.id === w.id) + 1
    return w.target.kind === "chat"
      ? t("Chat", "Conversation")
      : `${tab?.pluginId ?? w.target.key} / ${tab?.title ?? w.target.key} · ${ordinal}`
  }
  function content(w: Item, shown: boolean) {
    const tab = currentTab(w.target, tabs)
    if (w.phase === "parked")
      return (
        <div className="desk-placeholder">
          <strong>{names(w)}</strong>
          <small>
            {t(
              "Only saved state can return. Launch details and unsaved edits are lost on reload.",
              "Seul l’état enregistré peut revenir. Les détails du lancement et les modifications non enregistrées sont perdus au rechargement.",
            )}
          </small>
          <button
            type="button"
            disabled={w.target.kind === "app" && !tab}
            onClick={() => void resume(w)}
          >
            {t("Resume", "Reprendre")}
          </button>
        </div>
      )
    const owner = w.id === d.focus && shown && !hidden && !suspended
    if (w.target.kind === "chat") {
      const nav: PaneNav = {
        active: owner,
        pathname: CHAT_PATH,
        search: w.search,
        pushSearch: (p, opts) => {
          const current = lookup(w.id)
          if (!current) return false
          const search = patchSearch(current.search, p)
          if (opts?.pathname && opts.pathname !== CHAT_PATH)
            return open(opts.pathname + search)
          if (current.search === search) return false
          update(current, { search })
          return true
        },
        backOr: (url) => open(url),
      }
      return (
        <PaneNavContext.Provider value={nav}>
          <Workspace
            desktopMode
            me={me}
            tab="chat"
            onMeRefreshed={setMe}
            blankChatRef={blankChatRef}
            onTab={(tab) => open(workspacePath(tab))}
            onOpenPluginPanel={(url) => open(url)}
          />
        </PaneNavContext.Provider>
      )
    }
    if (!tab || w.phase === "queued")
      return <output className="desk-placeholder">…</output>
    const id = w.id
    const bound = w.launch?.threadId
    const connected =
      bound == null ||
      (!!bound && selectedThread === bound && chatWindow?.phase === "ready")
    const enabled = owner && !blocked && !panel && connected && !dragging
    const current = () =>
      !dragging &&
      enabled &&
      live.current.focus === id &&
      lookup(id)?.epoch === w.epoch &&
      !document.hidden
    const host: WindowHost = {
      windowId: id,
      publish,
      focus: () => {
        if (current()) raise(id)
      },
      maximize: mobile
        ? undefined
        : () => {
            if (current()) update(w, placed(w, "maximized"))
          },
      open: (key, opts) =>
        current() &&
        tabs.some(
          (other) =>
            other.kind === "app" &&
            other.pluginId === tab.pluginId &&
            other.key === key,
        ) &&
        open(pluginPanelUrl(key, opts ?? {}), { replace: id }),
      openCurrent: (url) => current() && open(url, { replace: id }),
      openReviewed: (url, _width, mode) =>
        owner &&
        !dragging &&
        lookup(id)?.epoch === w.epoch &&
        connected &&
        !panel &&
        !document.hidden &&
        live.current.focus === id &&
        open(url, mode === "current" ? { replace: id } : { fresh: true }),
      openSplit: (url) => current() && open(url, { fresh: true }),
      desktop: {
        revision: w.target.revision,
        label: names(w),
        active: owner,
        shown: shown && !hidden && !suspended && connected,
        interactive: enabled,
        minimized: w.minimized,
        placement: w.placement,
        dirty: w.dirty,
        minimize: () => {
          if (!current()) return false
          commit(dismiss(live.current, id, false))
          return true
        },
        snap: (p) => {
          const preset = placements.find((v) => v === p)
          if (!current() || mobile || !preset || !fits(preset, bounds))
            return false
          update(w, placed(w, preset))
          return true
        },
        markContextual: () => update(w, { contextual: true }),
        setDirty: (dirty) => update(w, { dirty }),
        setTitle: (value) => update(w, { title: value ?? "" }),
        close: () => current() && close(id),
        navigate: (path) =>
          current() && open(pluginPanelUrl(tab.key, { path }), { replace: id }),
        onReady: (ready) => {
          if (ready) update(w, { phase: "ready" })
        },
        onError: () => {
          handoff?.dropDesktop(id)
          update(w, { phase: "failed", epoch: w.epoch + 1 })
        },
      },
    }
    return (
      <WindowContext.Provider value={host}>
        <div className="desk-document" hidden={!connected}>
          <AppTab
            identity={me.id}
            tab={w.launch?.path ? { ...tab, path: w.launch.path } : tab}
            launch={w.launch}
          />
        </div>
        {!connected && (
          <div className="desk-placeholder">
            {t(
              "Return to the original conversation to continue.",
              "Revenez à la conversation d’origine pour continuer.",
            )}
          </div>
        )}
      </WindowContext.Provider>
    )
  }
  const recent = [...d.order]
    .reverse()
    .flatMap((id) => d.items.filter((w) => w.id === id))
  const groups = [...new Set([...pins, ...d.items.map(keyOf)])]
  const apps = tabs.filter((tab) =>
    `${tab.title} ${tab.pluginName}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  )
  const chooser = panel && typeof panel === "object" ? panel : null
  function showSwitcher() {
    setQuery("")
    setPanel("switch")
  }
  const showApps = () => {
    setQuery("")
    setPanel("apps")
  }
  const pin = (key: string) =>
    savePins(
      pins.includes(key) ? pins.filter((k) => k !== key) : [...pins, key],
    )
  function tile(tab: PluginTab) {
    return (
      <button
        key={tab.key}
        type="button"
        className="desk-tile"
        onClick={() => open(pluginPath(tab))}
      >
        <AppTileIcon icon={tab.icon} name={tab.title} size={32} />
        <strong>
          <bdi>{tab.title}</bdi>
        </strong>
        <small>
          {tab.kind === "app"
            ? tab.pluginName
            : t("Open in Classic", "Mode classique")}
        </small>
      </button>
    )
  }
  function reorder(key: string, delta: number) {
    const next = pins.slice(),
      idx = next.indexOf(key)
    if (idx + delta < 0 || idx + delta >= next.length) return
    next.splice(idx, 1)
    next.splice(idx + delta, 0, key)
    savePins(next)
  }
  return (
    <div
      className="desk-root"
      data-ob-ui-protected="true"
      lang={fr ? "fr" : "en"}
    >
      {suspended && (
        <output className="desk-alert">
          {offline ? (
            <button type="button" onClick={() => void recheck.current()}>
              {t("Reconnect", "Reconnecter")}
            </button>
          ) : (
            t("Checking session…", "Vérification de la session…")
          )}
        </output>
      )}
      <div className="desk-stage" ref={stage}>
        <AppearanceWallpaper />
        {(!active || !d.items.length) && (
          <div className="desk-start">
            <div className="desk-intro">
              <h1>{t("Desktop", "Bureau")}</h1>
              {d.items.length > 0 && (
                <button type="button" onClick={showSwitcher}>
                  {t("Open windows", "Fenêtres ouvertes")} · {d.items.length}
                </button>
              )}
            </div>
            <div className="desk-grid">
              <button
                type="button"
                className="desk-tile"
                onClick={() => chatTo("")}
              >
                <AppTileIcon icon="chat" name="Chat" size={32} />
                <strong>{t("Chat", "Conversation")}</strong>
                <small>open-bot</small>
              </button>
              {tabs.filter((tab) => tab.kind === "app").map(tile)}
            </div>
          </div>
        )}
        {d.items.map((w) => {
          const shown = shownIds.has(w.id)
          const title = names(w)
          return (
            <DeskWindow
              key={w.id}
              item={w}
              title={title}
              icon={
                <AppTileIcon
                  icon={
                    w.target.kind === "chat"
                      ? "chat"
                      : currentTab(w.target, tabs)?.icon
                  }
                  name={title}
                  size={17}
                />
              }
              active={w.id === d.focus}
              shown={shown}
              mobile={mobile}
              onDrag={(value) =>
                setDragging((prev) =>
                  value ? w.id : prev === w.id ? null : prev,
                )
              }
              z={d.order.indexOf(w.id) + 2}
              bounds={bounds}
              fr={fr}
              focus={() => raise(w.id)}
              change={(delta) => update(w, delta)}
              minimize={() => commit(dismiss(live.current, w.id, false))}
              close={() => close(w.id)}
            >
              {content(w, shown)}
            </DeskWindow>
          )
        })}
        {notice && <output className="desk-alert">{notice}</output>}
        {store.status === "error" && (
          <div className="desk-alert" role="alert">
            {t("Apps unavailable", "Applications indisponibles")}{" "}
            <button type="button" onClick={() => void store.refresh()}>
              {t("Retry", "Réessayer")}
            </button>
          </div>
        )}
        {warn && (
          <div className="desk-alert">
            {t(
              "Layout storage unavailable or damaged.",
              "Disposition inaccessible ou endommagée.",
            )}{" "}
            <button type="button" onClick={reset}>
              {t("Reset layout", "Réinitialiser")}
            </button>
          </div>
        )}
      </div>
      <div
        className="desk-bar"
        ref={bar}
        onFocus={(event) => {
          if (event.target instanceof HTMLButtonElement) rove(event.target)
        }}
        inert={suspended}
        role="toolbar"
        aria-label={t("Taskbar", "Barre des tâches")}
        onKeyDown={(e) => {
          if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key))
            return
          const buttons = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>(
              "button:enabled",
            ),
          )
          const index = buttons.indexOf(e.target as HTMLButtonElement)
          e.preventDefault()
          buttons[
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? buttons.length - 1
                : (index + buttons.length + (e.key === "ArrowRight" ? 1 : -1)) %
                  buttons.length
          ]?.focus()
        }}
      >
        <button
          type="button"
          ref={taskbar}
          className="desk-launch"
          aria-label={t("Apps", "Applications")}
          onClick={showApps}
        >
          <span aria-hidden="true">▦</span> {t("Apps", "Applications")}
        </button>
        <button
          type="button"
          aria-label={t("Switch windows", "Changer de fenêtre")}
          onClick={showSwitcher}
        >
          <span aria-hidden="true">❐</span> {d.items.length}
        </button>
        <div className="desk-running">
          {groups.map((key) => {
            const tabsHere = recent.filter((w) => keyOf(w) === key)
            const tab = tabs.find((tab) => tab.key === key)
            const title =
              key === "chat" ? t("Chat", "Conversation") : (tab?.title ?? key)
            return (
              <button
                key={key}
                type="button"
                title={title}
                aria-label={title}
                data-running={tabsHere.length > 0}
                aria-pressed={!!active && keyOf(active) === key}
                onClick={() => {
                  if (tabsHere.length === 1) activate(tabsHere[0].id)
                  else if (tabsHere.length || !tab) showSwitcher()
                  else open(pluginPath(tab))
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  showSwitcher()
                }}
              >
                <AppTileIcon icon={tab?.icon} name={title} size={18} />
                <span>{title}</span>
                {tabsHere.length > 1 && <strong>{tabsHere.length}</strong>}
                {tabsHere.some((w) => w.dirty) && "●"}
              </button>
            )
          })}
        </div>
        {!mobile && (
          <button type="button" onClick={showDesktop}>
            {showSet.current
              ? t("Restore windows", "Restaurer")
              : t("Show desktop", "Voir le bureau")}
          </button>
        )}
        <button type="button" onClick={() => exit("/apps")}>
          {t("Classic", "Classique")} ↗
        </button>
      </div>
      {!suspended && panel && (
        <AccessibleDialog
          open
          uiProtected
          onClose={dismissPanel}
          aria-label={
            panel === "apps"
              ? t("Apps", "Applications")
              : t("Windows", "Fenêtres")
          }
        >
          <DialogTitle>
            {chooser
              ? t("Choose a window", "Choisir une fenêtre")
              : panel === "apps"
                ? t("Apps", "Applications")
                : t("Windows", "Fenêtres")}
          </DialogTitle>
          <DialogContent>
            <div className="desk-dialog">
              {panel === "apps" ? (
                <>
                  <input
                    type="search"
                    placeholder={t("Search apps", "Rechercher")}
                    aria-label={t("Search apps", "Rechercher")}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {!query && (
                    <button type="button" onClick={() => chatTo("")}>
                      {t("Chat", "Conversation")}
                    </button>
                  )}
                  {apps.map((tab) => (
                    <div className="desk-row" key={tab.key}>
                      <button
                        type="button"
                        onClick={() => open(pluginPath(tab))}
                      >
                        <AppTileIcon
                          name={tab.title}
                          icon={tab.icon}
                          size={22}
                        />
                        {tab.title}
                        {tab.kind !== "app" && " ↗"}
                      </button>
                      {embeds?.openModal && (
                        <button
                          type="button"
                          onClick={() => {
                            flushSync(dismissPanel)
                            embeds.openModal({ tabKey: tab.key })
                          }}
                        >
                          {t("Modal", "Modale")}
                        </button>
                      )}
                      {tab.kind === "app" && (
                        <>
                          <button type="button" onClick={() => pin(tab.key)}>
                            {pins.includes(tab.key)
                              ? t("Unpin", "Détacher")
                              : t("Pin", "Épingler")}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              open(pluginPath(tab), { fresh: true })
                            }
                          >
                            {t("New window", "Nouvelle fenêtre")}
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                  {!apps.length && query && (
                    <p>{t("No results", "Aucun résultat")}</p>
                  )}
                </>
              ) : (
                <>
                  {!chooser && (
                    <input
                      type="search"
                      placeholder={t(
                        "Search windows",
                        "Rechercher une fenêtre",
                      )}
                      aria-label={t("Search windows", "Rechercher une fenêtre")}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  )}
                  {recent
                    .filter((w) =>
                      chooser
                        ? chooser.ids.get(w.id) === w.epoch
                        : `${names(w)} ${w.title}`
                            .toLocaleLowerCase()
                            .includes(query.trim().toLocaleLowerCase()),
                    )
                    .map((w) => (
                      <div key={w.id} className="desk-row">
                        <button
                          type="button"
                          onClick={(event) => {
                            if (!chooser) return activate(w.id)
                            if (
                              event.isTrusted &&
                              soleReview(event.currentTarget) &&
                              !open(chooser.url, { chosen: w.id })
                            )
                              dismissPanel()
                          }}
                        >
                          <bdi>
                            {names(w)}
                            {w.title && ` · ${w.title}`}
                          </bdi>
                          {w.dirty && " ●"}
                          {w.phase === "failed"
                            ? t("Unavailable", "Indisponible")
                            : w.phase === "parked"
                              ? t("Paused", "En pause")
                              : w.minimized
                                ? t("Minimized", "Réduite")
                                : w.phase !== "ready"
                                  ? "…"
                                  : ""}
                        </button>
                        {!chooser && currentTab(w.target, tabs) && (
                          <button
                            type="button"
                            onClick={() =>
                              open(`/${keyOf(w)}`, { fresh: true })
                            }
                          >
                            {t("New window", "Nouvelle fenêtre")}
                          </button>
                        )}
                        {!chooser && (
                          <button type="button" onClick={() => close(w.id)}>
                            {t("Close", "Fermer")}
                          </button>
                        )}
                      </div>
                    ))}
                  {chooser ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        if (
                          event.isTrusted &&
                          soleReview(event.currentTarget) &&
                          !open(chooser.url, { fresh: true })
                        )
                          dismissPanel()
                      }}
                    >
                      {t("New window", "Nouvelle fenêtre")}
                    </button>
                  ) : (
                    <>
                      {!recent.length && (
                        <p>{t("No open windows", "Aucune fenêtre ouverte")}</p>
                      )}
                      {pins.length > 0 && (
                        <strong>{t("Pinned", "Épinglées")}</strong>
                      )}
                      {pins.map((key, i) => (
                        <div className="desk-row" key={key}>
                          <span>
                            {tabs.find((tab) => tab.key === key)?.title ?? key}
                          </span>
                          <button
                            type="button"
                            aria-label={t("Move left", "Décaler à gauche")}
                            disabled={!i}
                            onClick={() => reorder(key, -1)}
                          >
                            ←
                          </button>
                          <button
                            type="button"
                            aria-label={t("Move right", "Décaler à droite")}
                            disabled={i === pins.length - 1}
                            onClick={() => reorder(key, 1)}
                          >
                            →
                          </button>
                          <button type="button" onClick={() => pin(key)}>
                            {t("Unpin", "Détacher")}
                          </button>
                        </div>
                      ))}
                    </>
                  )}
                </>
              )}
              {notice && <output>{notice}</output>}
            </div>
          </DialogContent>
          <DialogActions>
            <div className="desk-dialog-actions">
              {panel === "switch" && (
                <button type="button" onClick={reset}>
                  {t("Reset layout", "Réinitialiser")}
                </button>
              )}
              {panel === "switch" && !!pins.length && (
                <button type="button" onClick={() => savePins([])}>
                  {t("Clear pins", "Détacher tout")}
                </button>
              )}
              <button type="button" onClick={dismissPanel}>
                {t("Done", "Terminé")}
              </button>
            </div>
          </DialogActions>
        </AccessibleDialog>
      )}
    </div>
  )
}
