import { sourceText, type Translate } from "./translate"
import { useDashboardText } from "./dashboard-language"
import { isBlockedDashboardRoute } from "@open-bot/nav-dom/routes"
import { flushSync } from "react-dom"
import type { DashboardSearchEntry } from "./dashboard-placements"
import Avatar from "@shpaw415/mui-lite/Avatar"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import ClickAwayListener from "@shpaw415/mui-lite/ClickAwayListener"
import Divider from "@shpaw415/mui-lite/Divider"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Menu from "@shpaw415/mui-lite/Menu"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { NoticeDialog, noticeIcon } from "./AgentNotices"
import { questionListLabel, QuestionsDialog, useQuestions } from "./AgentQuestions"
import { api, ApiHttpError, ensureDesktopReady, type Me } from "./api"
import { AppearanceBrand } from "./AppearanceStage"
import { useBackLayer } from "./back-nav"
import { useOverlayA11y } from "./dialog-a11y"
import {
  AdminPanelSettingsIcon,
  ChatIcon,
  ChevronRightIcon,
  CloseIcon,
  DarkModeIcon,
  DashboardIcon,
  ExtensionIcon,
  FolderIcon,
  FullscreenIcon,
  LightModeIcon,
  LogoutIcon,
  MenuIcon,
  MicIcon,
  NotificationsIcon,
  NotificationsNoneIcon,
  SearchIcon,
  SplitScreenIcon,
  TuneIcon,
} from "./icons"
import { usePluginEmbedsOptional } from "./plugin-embed-context"
import {
  markAllNoticesRead,
  markNoticeRead,
  type NoticeItem,
  readNotices,
  subscribeNotices,
  unreadNoticeCount,
} from "./notices"
import { NativeNoticeToggle, SoundToggleRow } from "./NativeNoticeControls"
import { openProjectById } from "./open-project"
import { ThreadDeletionStatus } from "./thread-deletions"
import { usePluginInbox } from "./plugin-inbox"
import { HOME_PATH, workspacePath } from "./routes"
import {
  flattenSearchGroups,
  initialSearchResults,
  moveSearchSelection,
  runSearch,
  type SearchEntry,
  type SearchGroup,
  searchAppEntries,
  searchNavEntries,
  searchProjectEntries,
  searchThreadEntries,
} from "./search"
import Stack from "./stack"
import { Tip } from "./Tip"
import { formatAgo } from "./time"

// Each open panel owns both requests. Fetch independently so a slow desktop
// cannot hide projects, and only retain the fields the palette can display.
type SearchSession = { id: string; title?: string; parentID?: string }
type SearchProject = { id: string; name: string }
const SESSION_PATH = "/api/opencode/session?passive=1"

type SearchSource = {
  entries: SearchEntry[]
  canCreateShared?: boolean
}
type SourceState =
  | { status: "loading" | "error" | "waking" | "unavailable" | "wake-error" }
  | ({ status: "ready" } & SearchSource)

async function readSessions(signal: AbortSignal, tr = sourceText): Promise<SearchSource> {
  const rows = await api<SearchSession[]>(SESSION_PATH, {
    signal,
    cache: "no-store",
  })
  if (!Array.isArray(rows)) throw new Error("invalid sessions")
  return {
    entries: searchThreadEntries(
      rows.filter(
        (row) =>
          typeof row?.id === "string" &&
          row.id &&
          !row.parentID &&
          (row.title == null ||
            (typeof row.title === "string" &&
              !row.title.startsWith("cron-run:") &&
              !row.title.startsWith("worker:"))),
      ), tr
    ),
  }
}

async function readProjects(signal: AbortSignal, tr = sourceText): Promise<SearchSource> {
  const { projects, canCreateShared } = await api<{
    projects: SearchProject[]
    canCreateShared?: boolean
  }>("/api/projects", { signal, cache: "no-store" })
  if (!Array.isArray(projects)) throw new Error("invalid projects")
  return {
    entries: searchProjectEntries(
      projects.filter(
        (row) =>
          typeof row?.id === "string" && row.id && typeof row.name === "string",
      ), tr
    ),
    canCreateShared: canCreateShared === true,
  }
}

const loading: SourceState = { status: "loading" }

function useSearchSource(
  open: boolean,
  read: (signal: AbortSignal, tr: Translate) => Promise<SearchSource>,
  close: () => void,
) {
  const { tr } = useDashboardText()
  const [state, setState] = useState<SourceState>(loading)
  const active = useRef<AbortController | null>(null)

  const reload = useCallback(
    async (wake = false) => {
      active.current?.abort()
      const stop = new AbortController()
      active.current = stop
      let waking = wake
      try {
        if (wake) {
          setState({ status: "waking" })
          // The desktop boot is shared. A closed panel must not follow up.
          await ensureDesktopReady()
          if (stop.signal.aborted) return
          waking = false
        }
        setState(loading)
        const signal = AbortSignal.any([
          stop.signal,
          AbortSignal.timeout(15_000),
        ])
        const data = await read(signal, tr)
        signal.throwIfAborted()
        setState({ status: "ready", ...data })
      } catch (error) {
        if (stop.signal.aborted) return
        if (
          error instanceof ApiHttpError &&
          (error.status === 401 || error.status === 403)
        )
          return close()
        if (waking) {
          setState({ status: "wake-error" })
          return
        }
        const asleep =
          read === readSessions &&
          error instanceof ApiHttpError &&
          error.status === 503
        setState({ status: asleep ? "unavailable" : "error" })
      }
    },
    [tr, read, close],
  )

  useEffect(() => {
    if (!open) {
      setState(loading)
      return
    }
    void reload()
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [open, reload])

  return { state, reload }
}

type SearchDataState = {
  sessionsStatus: SourceState["status"]
  projectsStatus: SourceState["status"]
}

// ---- Notifications ----------------------------------------------------------

function useNoticesSnapshot() {
  return useSyncExternalStore(subscribeNotices, readNotices, readNotices)
}

function useUnreadNoticeCount() {
  return useSyncExternalStore(
    subscribeNotices,
    unreadNoticeCount,
    unreadNoticeCount,
  )
}

function NoticeRow({
  notice,
  onOpen,
}: {
  notice: NoticeItem
  onOpen: (notice: NoticeItem) => void
}) {
  const { tr } = useDashboardText()
  return (
    <button
      type="button"
      className={`ob-notice-row${notice.read ? "" : " ob-notice-unread"}`}
      onClick={() => onOpen(notice)}
    >
      <span className="ob-notice-icon" aria-hidden>
        {noticeIcon(notice.kind, 16)}
      </span>
      <span className="ob-notice-main">
        <span className="ob-notice-title">
          {!notice.read ? (
            <span className="ob-unread-dot" role="img" aria-label={tr("Unread")} />
          ) : null}
          <span className="ob-notice-title-text">{notice.title}</span>
        </span>
        {notice.body ? (
          <span className="ob-notice-body">{notice.body}</span>
        ) : null}
        <span className="ob-notice-time">{formatAgo(notice.at, Date.now(), tr.base === "fr")}</span>
        {notice.progress !== undefined && (
          <span>
            <progress
              aria-label={notice.title}
              max={100}
              value={notice.progress}
            />{" "}
            {notice.progress}%
          </span>
        )}
      </span>
    </button>
  )
}


/**
 * Header bell: opens the session notification center. Opening it never
 * requests browser permission and never marks anything read — reading is an
 * explicit act (item click or "Mark all read").
 */
function NoticeBellButton({
  fr,
  onOpenNotice,
  onOpenThread,
  onSettings,
}: {
  fr: boolean
  onOpenNotice: (notice: NoticeItem) => void
  onOpenThread: (sessionId: string) => void
  /** Config → Notifications: which kinds may alert, per type and per conversation. */
  onSettings?: () => void
}) {
  const { tr } = useDashboardText()
  const items = useNoticesSnapshot()
  const unread = useUnreadNoticeCount()
  const questions = useQuestions()
  const hasViews = questions.pending.some((q) => q.source === "display")
  const pluginInbox = usePluginInbox()
  const total = unread + questions.pending.length + pluginInbox.length
  const [open, setOpen] = useState(false)
  const [requestsOpen, setRequestsOpen] = useState(false)
  const [requestsTab, setRequestsTab] = useState<"pending" | "history">(
    "pending",
  )
  const bellRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const close = useCallback(() => setOpen(false), [])
  // Every request in one place. They are read where they stand, so the
  // automatic popup must not stack a second copy over the dialog.
  const openRequests = (tab: "pending" | "history") => {
    close()
    questions.markShown(questions.pending.map((q) => q.id))
    setRequestsTab(tab)
    setRequestsOpen(true)
  }
  useOverlayA11y(open, close, panelRef)
  const badge = total > 9 ? "9+" : total > 0 ? String(total) : ""
  const openNotice = useCallback(
    (notice: NoticeItem) => {
      setOpen(false)
      onOpenNotice(notice)
    },
    [onOpenNotice],
  )

  // The Tip wrapper stays mounted in BOTH states: swapping it out when the
  // panel opens remounts the button, so the click that opened the panel ends
  // on a detached node — ClickAwayListener's document listener then sees a
  // target outside the Box and closes the panel in the same event. While
  // open the tip is suppressed through `disabled` (ToolTip keeps its child
  // mounted and skips its trigger handlers; the open panel covers the bell).
  const bell = (
    <Tip title="Notifications" disabled={open}>
      <IconButton
        ref={bellRef}
        size="medium"
        aria-label={
          pluginInbox.length || hasViews
            ? `Notifications, ${total}`
            : questions.pending.length
              ? tr("Notifications, {0} en attente de réponse", questions.pending.length)
              : unread > 0
                ? tr("Notifications, {0} non lues", unread)
                : "Notifications"
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        {total > 0 ? (
          <NotificationsIcon width={20} height={20} />
        ) : (
          <NotificationsNoneIcon width={20} height={20} />
        )}
      </IconButton>
    </Tip>
  )

  return (
    <ClickAwayListener onClickAway={close}>
      <Box
        sx={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          // The open panel must paint above later header siblings (search).
          zIndex: open ? 60 : "auto",
        }}
      >
        {bell}
        {/* Outside the IconButton: mui-lite's child rule forces font-size on
            direct button children, which bloated the count pill over the bell. */}
        {badge ? (
          <span className="ob-header-badge" aria-hidden="true">
            {badge}
          </span>
        ) : null}
        <QuestionsDialog
          open={requestsOpen}
          tab={requestsTab}
          onClose={() => setRequestsOpen(false)}
          onOpenThread={onOpenThread}
        />
        {open ? (
          <Paper
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Notifications"
            elevation={8}
            className="ob-notice-panel"
            sx={{ outline: "none" }}
          >
            <Stack
              direction="row"
              alignItems="center"
              spacing={1}
              sx={{ px: 1.5, pt: 1.25, pb: 0.75 }}
            >
              <Typography variant="subtitle2" sx={{ flex: 1 }}>
                Notifications
              </Typography>
              <Button
                size="small"
                variant="text"
                disabled={unread === 0}
                onClick={markAllNoticesRead}
              >
                {tr("Tout marquer comme lu")}
              </Button>
              <IconButton
                size="small"
                aria-label={tr("Fermer les notifications")}
                onClick={close}
              >
                <CloseIcon width={16} height={16} />
              </IconButton>
            </Stack>
            <Divider />
            <Box className="ob-notice-list">
              {pluginInbox.map((item) => (
                <Button
                  key={item.id}
                  variant="text"
                  onClick={() => {
                    close()
                    requestAnimationFrame(() => {
                      bellRef.current?.focus()
                      item.open()
                    })
                  }}
                >
                  <span
                    style={{
                      textAlign: "left",
                      flex: 1,
                      overflowWrap: "anywhere",
                    }}
                  >
                    <small
                      style={{ display: "block", color: "var(--ob-text)" }}
                    >
                      {item.plugin}
                    </small>
                    <strong>{item.label}</strong>
                  </span>
                  <span>{item.fr ? "Ouvrir" : "Open"} ›</span>
                </Button>
              ))}
              {questions.pending.length > 0 && (
                <Button onClick={() => openRequests("pending")}>
                  {questionListLabel(questions.pending, tr("À traiter"), tr)}{" "}
                  ({questions.pending.length})
                </Button>
              )}
              <Button onClick={() => openRequests("history")}>
                {tr("Demandes des agents")}
              </Button>
              {items.length === 0 &&
              !questions.pending.length &&
              !pluginInbox.length ? (
                <Typography
                  variant="body2"
                  color="textSecondary"
                  sx={{ p: 2, textAlign: "center" }}
                >
                  {tr("Rien pour l’instant — les réponses et alertes d’extensions arrivent ici.")}
                </Typography>
              ) : (
                items.map((notice) => (
                  <NoticeRow
                    key={notice.id}
                    notice={notice}
                    onOpen={openNotice}
                  />
                ))
              )}
            </Box>
            <Divider />
            <Stack spacing={0.25} sx={{ px: 1, py: 0.75 }}>
              {onSettings ? (
                <Button
                  size="small"
                  variant="text"
                  startIcon={<TuneIcon width={16} height={16} />}
                  onClick={() => {
                    close()
                    onSettings()
                  }}
                  sx={{ justifyContent: "flex-start", textTransform: "none" }}
                >
                  {tr("Réglages des notifications…")}
                </Button>
              ) : null}
              <NativeNoticeToggle fr={fr} />
              <SoundToggleRow />
              <Typography
                variant="caption"
                color="textSecondary"
                sx={{ px: 1 }}
              >
                {tr("L’historique couvre cette session seulement et s’efface à la déconnexion.")}
              </Typography>
            </Stack>
          </Paper>
        ) : null}
      </Box>
    </ClickAwayListener>
  )
}

// ---- Profile ----------------------------------------------------------------

function initialsOf(email: string): string {
  const head = email.split("@")[0] ?? email
  const parts = head.split(/[._-]+/).filter(Boolean)
  const letters = parts
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("")
  return letters || "?"
}

function ProfileButton({
  me,
  go,
  onLogout,
}: {
  me: Me
  go: (path: string) => void
  onLogout: () => void
}) {
  const { NAV, tr } = useDashboardText()
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const closeProfile = useCallback(() => {
    setOpen(false)
    buttonRef.current?.focus()
  }, [])
  useBackLayer(open, closeProfile, { name: "menu" })
  const initials = useMemo(() => initialsOf(me.email), [me.email])
  return (
    <>
      <Tip title={tr("Compte")}>
        <IconButton
          ref={buttonRef}
          size="medium"
          aria-label={tr("Compte — {0}", me.email)}
          data-ob-tour="account"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {/* mui-lite's Avatar is a fixed 40×40 div (its `size` prop is not
              implemented) — an explicit 24px box inside a medium IconButton
              lands the same 40px hit area as the neighboring actions. */}
          <Avatar sx={{ width: 24, height: 24, fontSize: 12 }} alt="">
            {initials}
          </Avatar>
        </IconButton>
      </Tip>
      <Menu
        open={open}
        anchorEl={buttonRef}
        onClose={() => {
          setOpen(false)
          buttonRef.current?.focus()
        }}
      >
        <Box sx={{ px: 1.5, pt: 1, maxWidth: 260 }} data-ob-ui-protected="true">
          <Typography
            variant="caption"
            color="textSecondary"
            sx={{
              display: "block",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {me.email}
            {me.role === "admin" ? " · admin" : ""}
          </Typography>
        </Box>
        <Divider sx={{ my: 0.5 }} />
        <Button
          variant="text"
          data-ob-tour="account.help"
          onClick={() => {
            setOpen(false)
            window.dispatchEvent(new Event("ob-tour"))
          }}
        >
          {me.language === "en" ? "Guided Tours" : "Visites guidées"}
        </Button>
        <Button
          variant="text"
          startIcon={<MicIcon width={16} height={16} />}
          onClick={() => {
            setOpen(false)
            window.dispatchEvent(new CustomEvent("ob-companion-open"))
          }}
          sx={{ width: "100%", justifyContent: "flex-start" }}
        >
          {me.language === "en" ? "Voice assistant" : "Assistant vocal"}
        </Button>
        {me.role === "admin" ? (
          <Button
            variant="text"
            data-ob-ui-protected="true"
            startIcon={<AdminPanelSettingsIcon width={16} height={16} />}
            onClick={() => {
              setOpen(false)
              go("/admin")
            }}
            sx={{ width: "100%", justifyContent: "flex-start" }}
          >
            {NAV.admin}
          </Button>
        ) : null}
        <Button
          variant="text"
          color="error"
          data-ob-ui-protected="true"
          startIcon={<LogoutIcon width={16} height={16} />}
          onClick={() => {
            setOpen(false)
            onLogout()
          }}
          sx={{ width: "100%", justifyContent: "flex-start" }}
        >
          {tr("Se déconnecter")}
        </Button>
      </Menu>
    </>
  )
}

// ---- Search -----------------------------------------------------------------

function searchEntryIcon(entry: SearchEntry): React.ReactNode {
  if (entry.group === "threads") return <ChatIcon width={16} height={16} />
  if (entry.group === "projects") return <FolderIcon width={16} height={16} />
  if (entry.group === "apps") return <ExtensionIcon width={16} height={16} />
  return <ChevronRightIcon width={16} height={16} />
}

const SEARCH_RESULTS_ID = "ob-search-results"

function SearchResults({
  groups,
  flat,
  activeIndex,
  onPickIndex,
  onOpenModalTab,
  onHoverIndex,
  data,
  onRetry,
  onWake,
  query,
  listboxId,
  fr,
}: {
  groups: SearchGroup[]
  flat: SearchEntry[]
  activeIndex: number
  onPickIndex: (index: number, event: Event) => void
  onOpenModalTab?: (tabKey: string) => void
  onHoverIndex: (index: number) => void
  data: SearchDataState
  onRetry: () => void
  onWake: () => void
  query: string
  listboxId: string
  fr: boolean
}) {
  const { SEARCH, STATES, noMatchText, tr } = useDashboardText()
  let flatIndex = -1
  const loading =
    data.sessionsStatus === "loading" || data.projectsStatus === "loading"
  return (
    <Box
      className="ob-search-results"
      role="listbox"
      id={listboxId}
      aria-label={tr("Résultats de recherche")}
    >
      {loading ? (
        <Typography
          variant="caption"
          color="textSecondary"
          sx={{ px: 2, py: 1, display: "block" }}
        >
          {SEARCH.loading}
        </Typography>
      ) : null}
      {groups.map((group) => (
        <Box key={group.id} role="presentation" className="ob-search-group">
          <Typography variant="caption" className="ob-search-group-label">
            {group.label}
          </Typography>
          {group.items.map((entry) => {
            flatIndex += 1
            const index = flatIndex
            const active = index === activeIndex
            const appTabKey =
              onOpenModalTab && entry.id.startsWith("app:")
                ? entry.id.slice(4)
                : null
            const rowButton = (
              <button
                key={appTabKey ? undefined : entry.id}
                type="button"
                id={`${listboxId}-opt-${index}`}
                role="option"
                data-ob-ui-protected={entry.path && isBlockedDashboardRoute(entry.path) ? "true" : undefined}
                aria-selected={active}
                className={`ob-search-row${active ? " ob-search-active" : ""}`}
                onMouseEnter={() => onHoverIndex(index)}
                onClick={event => onPickIndex(index, event.nativeEvent)}
              >
                <span className="ob-search-row-icon" aria-hidden>
                  {searchEntryIcon(entry)}
                </span>
                <span className="ob-search-row-main">
                  <span className="ob-search-row-title">{entry.title}</span>
                  {entry.hint ? (
                    <span className="ob-search-row-hint">{entry.hint}</span>
                  ) : null}
                </span>
              </button>
            )
            if (!appTabKey) return rowButton
            return (
              <div
                key={entry.id}
                role="presentation"
                className="ob-search-row-wrap"
              >
                {rowButton}
                <button
                  type="button"
                  tabIndex={-1}
                  className="ob-search-row-modal-btn"
                  aria-label={
                    fr
                      ? `Ouvrir ${entry.title} en modale`
                      : `Open ${entry.title} in modal`
                  }
                  title={fr ? "Ouvrir en modale" : "Open in modal"}
                  onClick={() => onOpenModalTab?.(appTabKey)}
                >
                  <FullscreenIcon width={14} height={14} />
                </button>
              </div>
            )
          })}
        </Box>
      ))}
      {flat.length === 0 && !loading && query.trim() ? (
        <Typography
          variant="body2"
          color="textSecondary"
          sx={{ p: 2, textAlign: "center" }}
        >
          {noMatchText(query.trim())}
        </Typography>
      ) : null}
      {data.sessionsStatus === "waking" ? (
        <Typography variant="caption" role="status" sx={{ p: 1.5 }}>
          {tr("Démarrage de l’environnement…")}
        </Typography>
      ) : null}
      {data.sessionsStatus === "unavailable" || data.sessionsStatus === "wake-error" ? (
        <Stack
          spacing={0.5}
          sx={{
            px: 1.5,
            py: 1,
            borderTop: "1px solid",
            borderColor: "divider",
          }}
        >
          <Typography variant="caption" color="textSecondary">
            {data.sessionsStatus === "wake-error" ? (
              <span role="alert">{tr("Impossible de démarrer l’environnement.")}</span>
            ) : (
              SEARCH.conversationsAsleep
            )}
          </Typography>
          <Box>
            <Button size="small" variant="outlined" onClick={onWake}>
              {data.sessionsStatus === "wake-error" ? STATES.retry : SEARCH.wake}
            </Button>
          </Box>
        </Stack>
      ) : null}
      {data.sessionsStatus === "error" || data.projectsStatus === "error" ? (
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          sx={{
            px: 1.5,
            py: 1,
            borderTop: "1px solid",
            borderColor: "divider",
          }}
        >
          <Typography variant="caption" color="textSecondary" sx={{ flex: 1 }}>
            {data.sessionsStatus === "error"
              ? `${SEARCH.conversationsUnavailable} `
              : ""}
            {data.projectsStatus === "error" ? SEARCH.projectsUnavailable : ""}
          </Typography>
          <Button size="small" variant="text" onClick={onRetry}>
            {STATES.retry}
          </Button>
        </Stack>
      ) : null}
    </Box>
  )
}

/**
 * The header search: real destinations, apps, conversations and projects.
 * Scope is stated in the placeholder/help — no message-content search
 * exists server-side, so none is promised here.
 */
function SearchControl({
  me,
  appTabs,
  commands,
  onOpenThread,
  onNewThread,
  go,
  mobile,
  allowSearchModal = true,
}: {
  me: Me
  appTabs: { key: string; title: string; pluginName: string }[]
  commands?: SearchEntry[]
  onOpenThread: (sessionId: string) => void
  onNewThread: () => void
  go: (path: string) => void
  mobile: boolean
  allowSearchModal?: boolean
}) {
  const { SEARCH, tr } = useDashboardText()
  const embeds = usePluginEmbedsOptional()
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState<string | undefined>()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const close = useCallback(() => {
    setOpen(false)
    setQuery("")
    setActiveId(undefined)
    triggerRef.current?.focus()
  }, [])

  const sessions = useSearchSource(open, readSessions, close)
  const projects = useSearchSource(open, readProjects, close)
  const data = {
    sessionsStatus: sessions.state.status,
    projectsStatus: projects.state.status,
  }
  const onRetry = () => {
    if (data.sessionsStatus === "error") void sessions.reload()
    if (data.projectsStatus === "error") void projects.reload()
  }
  const wake = () => void sessions.reload(true)

  useOverlayA11y(mobile && open, close, sheetRef)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        setOpen(true)
        inputRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const canCreateShared =
    projects.state.status === "ready" && projects.state.canCreateShared
  const nav = useMemo(
    () => searchNavEntries(me.role, canCreateShared, tr),
    [tr, me.role, canCreateShared],
  )
  const trimmed = useDeferredValue(query).trim()
  const groups = useMemo(() => {
    if (!open) return []
    if (!trimmed) return initialSearchResults(nav, tr)
    return runSearch(trimmed, [
      ...nav,
      ...(commands ?? []),
      ...searchAppEntries(appTabs),
      ...(sessions.state.status === "ready" ? sessions.state.entries : []),
      ...(projects.state.status === "ready" ? projects.state.entries : []),
    ], undefined, tr)
  }, [tr, open, trimmed, nav, commands, appTabs, sessions.state, projects.state])
  const flat = useMemo(() => flattenSearchGroups(groups), [groups])

  // A newly arrived group can shift the highlighted result. Never select a
  // different command just because it inherited the previous row number.
  const activeIndex = activeId
    ? flat.findIndex((entry) => entry.id === activeId)
    : -1
  const setActiveIndex = (index: number) => setActiveId(flat[index]?.id)
  const selected = activeId ? activeIndex : 0
  const destination = flat[selected]?.path
  const protectedResult = !!destination && isBlockedDashboardRoute(destination)

  const pick = useCallback(
    (index: number, event: Event) => {
      if (query.trim() !== trimmed) return
      const entry = flat[index] as DashboardSearchEntry | undefined
      if (!entry) return
      if (entry.activate) {
        flushSync(close)
        return entry.activate(event)
      }
      close()
      if (entry.run) return entry.run()
      if (entry.newThread) {
        // Same shell intent as Home/Help/the thread list: a blank composer,
        // nothing created server-side until the first send.
        onNewThread()
      } else if (entry.sessionId) onOpenThread(entry.sessionId)
      else if (entry.projectId) {
        // A named project opens that project, not just the Projects view.
        go(entry.path ?? workspacePath("projects"))
        openProjectById(entry.projectId)
      } else if (entry.path) go(entry.path)
    },
    [flat, close, go, onOpenThread, onNewThread, query, trimmed],
  )

  const openModalTab = useCallback(
    (tabKey: string) => {
      if (!allowSearchModal || !embeds?.openModal) return
      flushSync(close)
      embeds.openModal({ tabKey })
    },
    [allowSearchModal, embeds, close],
  )
  const onOpenModalTab =
    allowSearchModal && embeds?.openModal ? openModalTab : undefined

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!open || event.nativeEvent.isComposing) return
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex(moveSearchSelection(activeIndex, 1, flat.length))
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex(moveSearchSelection(activeIndex, -1, flat.length))
    } else if (event.key === "Enter") {
      event.preventDefault()
      if (!protectedResult || event.isTrusted) pick(selected, event.nativeEvent)
    } else if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      if (!mobile && query) {
        // First Escape clears the query; the field stays open.
        setQuery("")
        setActiveId(undefined)
      } else {
        close()
      }
    }
  }

  const searchInput = (
    <label
      className={mobile ? "ob-search-box ob-search-box-grow" : "ob-search-box"}
    >
      <SearchIcon width={16} height={16} />
      <input
        ref={inputRef}
        data-ob-ui-protected={protectedResult ? "true" : undefined}
        autoComplete="off"
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value)
          setActiveId(undefined)
          if (!mobile) setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder={mobile ? SEARCH.placeholderMobile : SEARCH.placeholder}
        aria-label={SEARCH.ariaLabel}
        aria-controls={SEARCH_RESULTS_ID}
        aria-activedescendant={
          open && activeIndex >= 0
            ? `${SEARCH_RESULTS_ID}-opt-${activeIndex}`
            : undefined
        }
        role="combobox"
        aria-expanded={open}
      />
      {!mobile && query ? (
        <button
          type="button"
          className="ob-search-clear"
          aria-label={SEARCH.clear}
          onClick={() => {
            setQuery("")
            setActiveId(undefined)
            inputRef.current?.focus()
          }}
        >
          <CloseIcon width={13} height={13} />
        </button>
      ) : null}
    </label>
  )

  const results = (
    <>
      <SearchResults
        groups={groups}
        flat={flat}
        activeIndex={activeIndex}
        onPickIndex={pick}
        onOpenModalTab={onOpenModalTab}
        onHoverIndex={setActiveIndex}
        data={data}
        onRetry={onRetry}
        onWake={wake}
        query={query}
        listboxId={SEARCH_RESULTS_ID}
        fr={me.language !== "en"}
      />
      <Typography
        variant="caption"
        color="textSecondary"
        sx={{ px: 2, py: 1, display: "block" }}
      >
        {SEARCH.scope}
      </Typography>
    </>
  )

  if (mobile) {
    return (
      <>
        <Tip title={tr.label("search.title")}>
          <IconButton
            ref={triggerRef}
            size="medium"
            aria-label={tr.label("search.title")}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            <SearchIcon width={20} height={20} />
          </IconButton>
        </Tip>
        {open ? (
          <Box
            ref={sheetRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={tr.label("search.title")}
            className="ob-search-sheet"
          >
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              className="ob-search-sheet-bar"
            >
              {searchInput}
              <IconButton
                size="small"
                aria-label={tr("Fermer la recherche")}
                onClick={close}
              >
                <CloseIcon width={18} height={18} />
              </IconButton>
            </Stack>
            <Box className="ob-search-sheet-body">{results}</Box>
          </Box>
        ) : null}
      </>
    )
  }

  return (
    <ClickAwayListener onClickAway={close}>
      <Box className="ob-search-root">
        {searchInput}
        {open ? (
          <Paper elevation={8} className="ob-search-pop">
            {results}
          </Paper>
        ) : null}
      </Box>
    </ClickAwayListener>
  )
}

// ---- Header -----------------------------------------------------------------

export type AppHeaderProps = {
  me: Me
  mobile: boolean
  pageContext: string
  pageActions?: React.ReactNode
  themeMode: "dark" | "light"
  onToggleTheme: () => void
  /** Mobile: open the nav drawer. Desktop: toggle the collapsed rail. */
  onToggleNav: () => void
  /** True when the desktop nav is collapsed (rail). Undefined on mobile. */
  navCollapsed?: boolean
  commands?: SearchEntry[]
  appTabs: { key: string; title: string; pluginName: string }[]
  onOpenThread: (sessionId: string) => void
  onOpenNotice?: (notice: NoticeItem) => void
  /** The shell's "Nouvelle conversation" intent (blank composer). */
  onNewThread: () => void
  go: (path: string) => void
  onLogout: () => void
  /** Global split screen: show two pages side by side. */
  splitOpen?: boolean
  onToggleSplit?: () => void
  /** Show the Global Dock toggle button in .ob-header-left (hidden on /desk & protected routes). */
  allowDock?: boolean
  /** Show inline "Open in modal" action on app search rows (hidden on protected routes). */
  allowSearchModal?: boolean
}

export function AppHeader({
  me,
  mobile,
  pageContext,
  pageActions,
  themeMode,
  onToggleTheme,
  onToggleNav,
  navCollapsed,
  appTabs,
  commands,
  onOpenThread,
  onOpenNotice,
  onNewThread,
  go,
  onLogout,
  splitOpen,
  onToggleSplit,
  allowDock,
  allowSearchModal,
}: AppHeaderProps) {
  const { BRAND, tr } = useDashboardText()
  const embeds = usePluginEmbedsOptional()
  const fr = me.language !== "en"
  const [localNotice, setLocalNotice] = useState<NoticeItem | null>(null)

  useEffect(() => {
    if (!me.id) return
    setLocalNotice(null)
  }, [me.id])

  const handleOpenNotice = useCallback(
    (notice: NoticeItem) => {
      if (onOpenNotice) {
        onOpenNotice(notice)
        return
      }
      markNoticeRead(notice.id)
      if (notice.sessionId) {
        setLocalNotice(null)
        onOpenThread(notice.sessionId)
        return
      }
      setLocalNotice(notice)
    },
    [onOpenNotice, onOpenThread],
  )

  const themeLabel =
    themeMode === "dark" ? tr("Passer en mode clair") : tr("Passer en mode sombre")

  return (
    <>
      <header className="ob-header">
        <Box className="ob-header-left">
          {mobile ? (
            <IconButton
              size="medium"
              data-ob-nav-trigger="true"
              aria-label={tr.label("nav.open")}
              aria-haspopup="dialog"
              onClick={onToggleNav}
            >
              <MenuIcon width={20} height={20} />
            </IconButton>
          ) : (
            <Tip
              title={
                navCollapsed ? tr.label("nav.expand") : tr.label("nav.collapse")
              }
              placement="bottom"
            >
              <IconButton
                size="medium"
                aria-label={
                  navCollapsed
                    ? tr.label("nav.expand")
                    : tr.label("nav.collapse")
                }
                aria-expanded={!navCollapsed}
                onClick={onToggleNav}
              >
                <MenuIcon width={20} height={20} />
              </IconButton>
            </Tip>
          )}
          <a
            className="ob-header-brand"
            href={HOME_PATH}
            aria-label={BRAND.logoLabel}
            onClick={(event) => {
              event.preventDefault()
              go(HOME_PATH)
            }}
          >
            <AppearanceBrand />
          </a>
          {pageContext ? (
            <Typography
              className="ob-header-context"
              component="span"
              variant="body2"
            >
              {pageContext}
            </Typography>
          ) : null}
          {onToggleSplit ? (
            <Tip
              title={
                splitOpen
                  ? tr("Quitter l'écran partagé")
                  : tr("Écran partagé — deux pages côte à côte")
              }
              placement="bottom"
            >
              <IconButton
                size="medium"
                aria-label={
                  splitOpen ? tr("Quitter l'écran partagé") : tr("Écran partagé")
                }
                aria-pressed={Boolean(splitOpen)}
                data-ob-tour="split"
                onClick={onToggleSplit}
              >
                <SplitScreenIcon width={20} height={20} />
              </IconButton>
            </Tip>
          ) : null}
          {allowDock && embeds ? (
            <Tip
              title={
                embeds.dockOpen
                  ? fr
                    ? "Fermer le panneau des tableaux de bord (Ctrl+Shift+.)"
                    : "Close dashboard dock (Ctrl+Shift+.)"
                  : fr
                    ? "Panneau des tableaux de bord (Ctrl+Shift+.)"
                    : "Dashboard dock (Ctrl+Shift+.)"
              }
              placement="bottom"
            >
              <IconButton
                size="medium"
                aria-label={
                  embeds.dockOpen
                    ? fr
                      ? "Fermer le panneau des tableaux de bord"
                      : "Close dashboard dock"
                    : fr
                      ? "Ouvrir le panneau des tableaux de bord"
                      : "Open dashboard dock"
                }
                aria-pressed={embeds.dockOpen}
                onClick={embeds.toggleDock}
              >
                <DashboardIcon width={20} height={20} />
              </IconButton>
            </Tip>
          ) : null}
        </Box>
        <ThreadDeletionStatus fr={me.language !== "en"} />
        {/* Required order, left to right: Profile · Theme · Notifications · Search. */}
        <Box className="ob-header-right">
          {pageActions}
          <ProfileButton me={me} go={go} onLogout={onLogout} />
          <Tip title={themeLabel} placement="bottom">
            <IconButton
              size="medium"
              aria-label={themeLabel}
              onClick={onToggleTheme}
            >
              {themeMode === "dark" ? (
                <LightModeIcon width={20} height={20} />
              ) : (
                <DarkModeIcon width={20} height={20} />
              )}
            </IconButton>
          </Tip>
          <NoticeBellButton
            fr={me.language !== "en"}
            onOpenNotice={handleOpenNotice}
            onOpenThread={onOpenThread}
            onSettings={() => go("/config/notifications")}
          />
          <SearchControl
            key={`${me.id}:${me.role}`}
            me={me}
            appTabs={appTabs}
            commands={commands}
            onOpenThread={onOpenThread}
            onNewThread={onNewThread}
            go={go}
            mobile={mobile}
            allowSearchModal={allowSearchModal}
          />
        </Box>
      </header>
      {!onOpenNotice ? (
        <NoticeDialog
          notice={localNotice}
          onClose={() => setLocalNotice(null)}
          onNavigate={go}
        />
      ) : null}
    </>
  )
}
