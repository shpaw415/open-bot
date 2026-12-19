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
import { QuestionsDialog, useQuestions } from "./AgentQuestions"
import { api, ensureDesktopReady, type Me } from "./api"
import { useBackLayer } from "./back-nav"
import { useOverlayA11y } from "./dialog-a11y"
import {
  AdminPanelSettingsIcon,
  ChatIcon,
  ChevronRightIcon,
  CloseIcon,
  DarkModeIcon,
  ExtensionIcon,
  FolderIcon,
  LightModeIcon,
  LogoutIcon,
  MenuIcon,
  MicIcon,
  NotificationsIcon,
  NotificationsNoneIcon,
  NotificationsOffIcon,
  SearchIcon,
  SplitScreenIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from "./icons"
import {
  markAllNoticesRead,
  markNoticeRead,
  type NoticeItem,
  readNotices,
  subscribeNotices,
  unreadNoticeCount,
} from "./notices"
import { type NativePermission, readNativePermission } from "./notify"
import {
  playNotifySound,
  readNotifySound,
  writeNotifySound,
} from "./notify-sound"
import {
  readNativeSupport,
  sendTestBrowserNotification,
} from "./push"
import { openProjectById } from "./open-project"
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
import { BRAND, NAV, noMatchText, SEARCH, STATES } from "./texts"
import { formatAgo } from "./time"

// ---- Search data: account-scoped, cached per identity ----------------------

type SearchSession = { id: string; title?: string; updatedAt?: number }
type SearchProject = { id: string; name: string }

type SearchDataState = {
  sessions: SearchSession[]
  projects: SearchProject[]
  sessionsStatus:
    | "idle"
    | "loading"
    | "ready"
    | "error"
    /** Desktop asleep: honest unavailability, no wake happened. */
    | "unavailable"
    | "waking"
  projectsStatus: "idle" | "loading" | "ready" | "error"
  sessionsError: string
  projectsError: string
}

const emptySearchData: SearchDataState = {
  sessions: [],
  projects: [],
  sessionsStatus: "idle",
  projectsStatus: "idle",
  sessionsError: "",
  projectsError: "",
}

let searchDataCache: {
  identity: string
  sessions: SearchSession[]
  projects: SearchProject[]
} | null = null

function cacheFor(identity: string): SearchDataState {
  return searchDataCache && searchDataCache.identity === identity
    ? {
        ...emptySearchData,
        sessions: searchDataCache.sessions,
        projects: searchDataCache.projects,
        sessionsStatus: "ready",
        projectsStatus: "ready",
      }
    : { ...emptySearchData }
}

/**
 * Loads conversations + projects for the header search when the panel
 * actually opens, then stale-while-revalidate on every open. Nothing runs
 * on shell mount: both fetches are user-initiated only, and the
 * conversation source is phase-aware — a sleeping desktop is reported as
 * unavailable instead of being woken by a passive search (the session
 * route starts the desktop server-side).
 */
function useSearchData(identity: string) {
  const [state, setState] = useState<SearchDataState>(() => cacheFor(identity))
  const seqRef = useRef(0)
  const inflight = useRef(false)

  useEffect(() => {
    // Account switch: previous user's data must not survive into the panel.
    if (searchDataCache && searchDataCache.identity !== identity)
      searchDataCache = null
    setState(cacheFor(identity))
    return () => {
      seqRef.current++
      inflight.current = false
    }
  }, [identity])

  const load = useCallback(() => {
    if (inflight.current) return
    inflight.current = true
    const seq = ++seqRef.current
    setState((current) => ({
      ...current,
      sessionsStatus:
        current.sessionsStatus === "idle" ||
        current.sessionsStatus === "unavailable"
          ? "loading"
          : current.sessionsStatus === "loading"
            ? "loading"
            : current.sessionsStatus,
      projectsStatus:
        current.projectsStatus === "idle" ? "loading" : current.projectsStatus,
    }))
    // One guaranteed-passive call: the server refuses (503 desktop_asleep)
    // instead of starting anything, so there is no probe→list race where
    // the phase changes between two requests.
    const sessionsPromise = fetch("/api/opencode/session?passive=1")
      .then((res) => {
        if (res.status === 503) throw new SearchUnavailableError("asleep")
        if (!res.ok) throw new Error(`sessions ${res.status}`)
        return res.json()
      })
      .then((list: unknown) =>
        (Array.isArray(list) ? list : [])
          .map((item) => item as SearchSession & { parentID?: string })
          .filter(
            (item) =>
              item.id &&
              !item.parentID &&
              !item.title?.startsWith("cron-run:") &&
              !item.title?.startsWith("worker:"),
          )
          .map((item) => ({
            id: item.id,
            title: item.title,
            updatedAt: item.updatedAt,
          })),
      )
    const projectsPromise = api<{ projects?: SearchProject[] }>(
      "/api/projects",
    ).then((body) => body.projects ?? [])
    void Promise.allSettled([sessionsPromise, projectsPromise]).then(
      ([sessions, projects]) => {
        if (seq !== seqRef.current) return
        inflight.current = false
        setState((current) => {
          const asleep =
            sessions.status === "rejected" &&
            sessions.reason instanceof SearchUnavailableError
          const next: SearchDataState = {
            sessions:
              sessions.status === "fulfilled"
                ? sessions.value
                : current.sessions,
            projects:
              projects.status === "fulfilled"
                ? projects.value
                : current.projects,
            sessionsStatus:
              sessions.status === "fulfilled"
                ? "ready"
                : asleep
                  ? "unavailable"
                  : current.sessions.length
                    ? "ready"
                    : "error",
            projectsStatus:
              projects.status === "fulfilled"
                ? "ready"
                : current.projects.length
                  ? "ready"
                  : "error",
            sessionsError:
              sessions.status === "fulfilled"
                ? ""
                : asleep
                  ? ""
                  : String(
                      (sessions.reason as Error | undefined)?.message ??
                        sessions.reason ??
                        "failed",
                    ),
            projectsError:
              projects.status === "fulfilled"
                ? ""
                : String(projects.reason ?? "failed"),
          }
          if (
            sessions.status === "fulfilled" &&
            projects.status === "fulfilled"
          )
            searchDataCache = {
              identity,
              sessions: next.sessions,
              projects: next.projects,
            }
          return next
        })
      },
    )
  }, [identity])

  const wake = useCallback(async () => {
    if (inflight.current) return
    inflight.current = true
    const seq = ++seqRef.current
    setState((s) => ({ ...s, sessionsStatus: "waking", sessionsError: "" }))
    try {
      await ensureDesktopReady()
    } catch {
      if (seq !== seqRef.current) return
      inflight.current = false
      setState((s) => ({
        ...s,
        sessionsStatus: "unavailable",
        sessionsError: "Impossible de démarrer l’environnement.",
      }))
      return
    }
    if (seq !== seqRef.current) return
    inflight.current = false
    load()
  }, [load])

  return { state, load, wake }
}

/** Marks a sessions failure as "desktop asleep", not a network problem. */
class SearchUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SearchUnavailableError"
  }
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
            <span className="ob-unread-dot" role="img" aria-label="Unread" />
          ) : null}
          <span className="ob-notice-title-text">{notice.title}</span>
        </span>
        {notice.body ? (
          <span className="ob-notice-body">{notice.body}</span>
        ) : null}
        <span className="ob-notice-time">{formatAgo(notice.at)}</span>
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

function NativeNoticeToggle({ fr }: { fr: boolean }) {
  const [permission, setPermission] = useState<NativePermission>(() =>
    readNativePermission(),
  )
  const [support] = useState(() => readNativeSupport())
  const [statusNote, setStatusNote] = useState("")
  const [busy, setBusy] = useState(false)

  // Reflect external browser permission changes without requiring a reload.
  useEffect(() => {
    let active = true
    const refresh = () => {
      if (active) setPermission(readNativePermission())
    }
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    let permStatus: PermissionStatus | null = null
    const navPerms =
      typeof navigator !== "undefined" ? navigator.permissions : undefined
    if (navPerms && typeof navPerms.query === "function") {
      void navPerms
        .query({ name: "notifications" as PermissionName })
        .then((status) => {
          if (!active) return
          permStatus = status
          status.addEventListener("change", refresh)
        })
        .catch(() => {})
    }
    return () => {
      active = false
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
      permStatus?.removeEventListener("change", refresh)
    }
  }, [])

  useEffect(() => {
    if (!statusNote) return
    const timer = setTimeout(() => setStatusNote(""), 4000)
    return () => clearTimeout(timer)
  }, [statusNote])

  const unsupportedLabel =
    support === "needs_https"
      ? fr
        ? "Notifications du navigateur nécessitent HTTPS"
        : "Browser notifications require HTTPS"
      : support === "needs_homescreen"
        ? fr
          ? "Ajoutez à l’écran d’accueil pour les notifications"
          : "Add to Home Screen to enable notifications"
        : fr
          ? "Notifications non prises en charge par ce navigateur"
          : "Browser notifications are not supported"

  const label =
    statusNote ||
    (permission === "granted"
      ? fr
        ? "Notifications du navigateur activées (tester)"
        : "Browser notifications enabled (test)"
      : permission === "denied"
        ? fr
          ? "Notifications du navigateur bloquées"
          : "Browser notifications blocked"
        : permission === "unsupported"
          ? unsupportedLabel
          : fr
            ? "Activer les notifications du navigateur"
            : "Enable browser notifications")
  const blocked = permission === "denied" || permission === "unsupported"
  return (
    <Button
      size="small"
      variant="text"
      startIcon={
        permission === "granted" ? (
          <NotificationsIcon width={16} height={16} />
        ) : permission === "default" ? (
          <NotificationsNoneIcon width={16} height={16} />
        ) : (
          <NotificationsOffIcon width={16} height={16} />
        )
      }
      disabled={blocked || busy}
      onClick={() => {
        if (typeof Notification === "undefined") return
        if (permission === "granted") {
          setBusy(true)
          void sendTestBrowserNotification(fr)
            .then((res) => {
              setStatusNote(
                res.ok
                  ? fr
                    ? "Notification de test envoyée"
                    : "Test notification sent"
                  : fr
                    ? "Échec de l’envoi — vérifiez le navigateur ou l’OS"
                    : "Delivery failed — check browser or OS settings",
              )
            })
            .catch(() => {
              setStatusNote(
                fr
                  ? "Échec de l’envoi — vérifiez le navigateur ou l’OS"
                  : "Delivery failed — check browser or OS settings",
              )
            })
            .finally(() => setBusy(false))
          return
        }
        if (permission !== "default") return
        setBusy(true)
        let reqPromise: Promise<NotificationPermission>
        try {
          reqPromise = Promise.resolve(Notification.requestPermission())
        } catch {
          setBusy(false)
          return
        }
        void reqPromise
          .then(async (next) => {
            const resolved: NativePermission =
              next === "granted" || next === "denied" ? next : "default"
            setPermission(resolved)
            if (resolved === "granted") {
              const res = await sendTestBrowserNotification(fr)
              setStatusNote(
                res.ok
                  ? fr
                    ? "Notifications activées — test envoyé"
                    : "Notifications enabled — test sent"
                  : fr
                    ? "Autorisées, mais le test a échoué (vérifiez l’OS)"
                    : "Granted, but test failed (check OS settings)",
              )
            }
          })
          .catch(() => {})
          .finally(() => setBusy(false))
      }}
      sx={{ justifyContent: "flex-start", textTransform: "none" }}
    >
      {label}
    </Button>
  )
}

function SoundToggleRow() {
  const [on, setOn] = useState(() => readNotifySound())
  return (
    <Button
      size="small"
      variant="text"
      startIcon={
        on ? (
          <VolumeUpIcon width={16} height={16} />
        ) : (
          <VolumeOffIcon width={16} height={16} />
        )
      }
      onClick={() => {
        const next = !on
        writeNotifySound(next)
        setOn(next)
        if (next) playNotifySound()
      }}
      sx={{ justifyContent: "flex-start", textTransform: "none" }}
    >
      {on ? "Son de réponse activé" : "Son de réponse désactivé"}
    </Button>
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
}: {
  fr: boolean
  onOpenNotice: (notice: NoticeItem) => void
  onOpenThread: (sessionId: string) => void
}) {
  const items = useNoticesSnapshot()
  const unread = useUnreadNoticeCount()
  const questions = useQuestions()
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
          pluginInbox.length
            ? `Notifications, ${total}`
            : questions.pending.length
              ? `Notifications, ${questions.pending.length} en attente de réponse`
              : unread > 0
                ? `Notifications, ${unread} non lues`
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
                Tout marquer comme lu
              </Button>
              <IconButton
                size="small"
                aria-label="Fermer les notifications"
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
                  À traiter ({questions.pending.length})
                </Button>
              )}
              <Button onClick={() => openRequests("history")}>
                Demandes des agents
              </Button>
              {items.length === 0 &&
              !questions.pending.length &&
              !pluginInbox.length ? (
                <Typography
                  variant="body2"
                  color="textSecondary"
                  sx={{ p: 2, textAlign: "center" }}
                >
                  Rien pour l’instant — les réponses et alertes d’extensions
                  arrivent ici.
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
              <NativeNoticeToggle fr={fr} />
              <SoundToggleRow />
              <Typography
                variant="caption"
                color="textSecondary"
                sx={{ px: 1 }}
              >
                L’historique couvre cette session seulement et s’efface à la
                déconnexion.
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
      <Tip title="Compte">
        <IconButton
          ref={buttonRef}
          size="medium"
          aria-label={`Compte — ${me.email}`}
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
          Se déconnecter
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
  onHoverIndex,
  data,
  onRetry,
  onWake,
  query,
  listboxId,
}: {
  groups: SearchGroup[]
  flat: SearchEntry[]
  activeIndex: number
  onPickIndex: (index: number) => void
  onHoverIndex: (index: number) => void
  data: SearchDataState
  onRetry: () => void
  onWake: () => void
  query: string
  listboxId: string
}) {
  let flatIndex = -1
  const loading =
    data.sessionsStatus === "loading" || data.projectsStatus === "loading"
  return (
    <Box
      className="ob-search-results"
      role="listbox"
      id={listboxId}
      aria-label="Résultats de recherche"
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
            return (
              <button
                key={entry.id}
                type="button"
                id={`${listboxId}-opt-${index}`}
                role="option"
                aria-selected={active}
                className={`ob-search-row${active ? " ob-search-active" : ""}`}
                onMouseEnter={() => onHoverIndex(index)}
                onClick={() => onPickIndex(index)}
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
          Démarrage de l’environnement…
        </Typography>
      ) : null}
      {data.sessionsStatus === "unavailable" ? (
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
            {data.sessionsError ? (
              <span role="alert">{data.sessionsError}</span>
            ) : (
              SEARCH.conversationsAsleep
            )}
          </Typography>
          <Box>
            <Button size="small" variant="outlined" onClick={onWake}>
              {data.sessionsError ? STATES.retry : SEARCH.wake}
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

function useSearchEntries(
  me: Me,
  appTabs: { key: string; title: string; pluginName: string }[],
  data: SearchDataState,
  commands?: SearchEntry[],
): SearchEntry[] {
  return useMemo(() => {
    const nav = searchNavEntries(me.role)
    const apps = searchAppEntries(appTabs)
    const threads = searchThreadEntries(data.sessions)
    const projects = searchProjectEntries(data.projects)
    return [...nav, ...(commands ?? []), ...apps, ...threads, ...projects]
  }, [me.role, commands, appTabs, data.sessions, data.projects])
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
  data,
  onRetry,
  onWake: wake,
  onOpenThread,
  onNewThread,
  go,
  mobile,
  open: forcedOpen,
  onOpenChange,
  triggerRef,
}: {
  me: Me
  appTabs: { key: string; title: string; pluginName: string }[]
  commands?: SearchEntry[]
  data: SearchDataState
  onRetry: () => void
  onWake: () => void
  onOpenThread: (sessionId: string) => void
  onNewThread: () => void
  go: (path: string) => void
  mobile: boolean
  /** Mobile: the shell owns the sheet state (button / Ctrl+K). */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  triggerRef?: React.RefObject<HTMLElement | null>
}) {
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const isOpen = mobile ? Boolean(forcedOpen) : open

  const close = useCallback(() => {
    setOpen(false)
    onOpenChange?.(false)
    triggerRef?.current?.focus?.()
  }, [onOpenChange, triggerRef])

  useOverlayA11y(mobile && isOpen, close, sheetRef)

  useEffect(() => {
    if (isOpen) {
      // Opening the panel is the user action that justifies the data load —
      // the shell never preloads it on mount (a sleeping desktop must not
      // be woken by a passive search).
      onRetry()
      const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
      return () => window.clearTimeout(timer)
    }
    setQuery("")
    setActiveIndex(-1)
  }, [isOpen, onRetry])

  const entries = useSearchEntries(me, appTabs, data, commands)
  // Search off the critical path: the input stays live, runSearch recomputes
  // at a lower priority so a large entry set can never block typing.
  const deferredQuery = useDeferredValue(query)
  const trimmed = deferredQuery.trim()
  const groups = useMemo(
    () =>
      trimmed ? runSearch(trimmed, entries) : initialSearchResults(entries),
    [trimmed, entries],
  )
  const flat = useMemo(() => flattenSearchGroups(groups), [groups])

  const pick = useCallback(
    (index: number) => {
      const entry = flat[index]
      if (!entry) return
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
    [flat, close, go, onOpenThread, onNewThread],
  )

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((index) => moveSearchSelection(index, 1, flat.length))
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((index) => moveSearchSelection(index, -1, flat.length))
    } else if (event.key === "Enter") {
      event.preventDefault()
      pick(activeIndex >= 0 ? activeIndex : 0)
    } else if (event.key === "Escape") {
      if (!isOpen) return
      event.preventDefault()
      event.stopPropagation()
      if (!mobile && trimmed) {
        // First Escape clears the query; the field stays open.
        setQuery("")
        setActiveIndex(-1)
      } else {
        close()
      }
    }
  }

  const searchInput = (ariaExpanded: boolean) => (
    <label className="ob-search-box ob-search-box-grow">
      <SearchIcon width={16} height={16} />
      <input
        ref={inputRef}
        autoComplete="off"
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value)
          setActiveIndex(-1)
          if (!mobile) setOpen(true)
        }}
        onFocus={() => {
          if (!mobile) setOpen(true)
        }}
        onKeyDown={onKeyDown}
        placeholder={mobile ? SEARCH.placeholderMobile : SEARCH.placeholder}
        aria-label={SEARCH.ariaLabel}
        aria-controls={SEARCH_RESULTS_ID}
        aria-activedescendant={
          activeIndex >= 0
            ? `${SEARCH_RESULTS_ID}-opt-${activeIndex}`
            : undefined
        }
        role="combobox"
        aria-expanded={ariaExpanded}
      />
    </label>
  )

  if (mobile) {
    return (
      <>
        <Tip title="Recherche">
          <IconButton
            ref={triggerRef as React.RefObject<HTMLButtonElement | null>}
            size="medium"
            aria-label="Recherche"
            aria-haspopup="dialog"
            aria-expanded={Boolean(forcedOpen)}
            onClick={() => onOpenChange?.(true)}
          >
            <SearchIcon width={20} height={20} />
          </IconButton>
        </Tip>
        {forcedOpen ? (
          <Box
            ref={sheetRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Recherche"
            className="ob-search-sheet"
          >
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              className="ob-search-sheet-bar"
            >
              {searchInput(true)}
              <IconButton
                size="small"
                aria-label="Fermer la recherche"
                onClick={close}
              >
                <CloseIcon width={18} height={18} />
              </IconButton>
            </Stack>
            <Box className="ob-search-sheet-body">
              <SearchResults
                groups={groups}
                flat={flat}
                activeIndex={activeIndex}
                onPickIndex={pick}
                onHoverIndex={setActiveIndex}
                data={data}
                onRetry={onRetry}
                onWake={wake}
                query={query}
                listboxId={SEARCH_RESULTS_ID}
              />
              <Typography
                variant="caption"
                color="textSecondary"
                sx={{ px: 2, py: 1, display: "block" }}
              >
                {SEARCH.scope}
              </Typography>
            </Box>
          </Box>
        ) : null}
      </>
    )
  }

  return (
    <ClickAwayListener
      onClickAway={() => {
        setOpen(false)
        setActiveIndex(-1)
      }}
    >
      <Box className="ob-search-root">
        <label className="ob-search-box">
          <SearchIcon width={16} height={16} />
          <input
            ref={inputRef}
            autoComplete="off"
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value)
              setActiveIndex(-1)
              setOpen(true)
            }}
            onFocus={() => setOpen(true)}
            onKeyDown={onKeyDown}
            placeholder={SEARCH.placeholder}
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
          {query ? (
            <button
              type="button"
              className="ob-search-clear"
              aria-label={SEARCH.clear}
              onClick={() => {
                setQuery("")
                setActiveIndex(-1)
                inputRef.current?.focus()
              }}
            >
              <CloseIcon width={13} height={13} />
            </button>
          ) : null}
        </label>
        {open ? (
          <Paper elevation={8} className="ob-search-pop">
            <SearchResults
              groups={groups}
              flat={flat}
              activeIndex={activeIndex}
              onPickIndex={pick}
              onHoverIndex={setActiveIndex}
              data={data}
              onRetry={onRetry}
              onWake={wake}
              query={query}
              listboxId={SEARCH_RESULTS_ID}
            />
            <Typography
              variant="caption"
              color="textSecondary"
              sx={{ px: 2, py: 1, display: "block" }}
            >
              {SEARCH.scope}
            </Typography>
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
}

export function AppHeader({
  me,
  mobile,
  pageContext,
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
}: AppHeaderProps) {
  const { state: data, load, wake } = useSearchData(me.id)
  const [searchOpen, setSearchOpen] = useState(false)
  const [localNotice, setLocalNotice] = useState<NoticeItem | null>(null)
  const searchTriggerRef = useRef<HTMLButtonElement | null>(null)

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

  // Ctrl/Cmd+K opens search from anywhere in the shell.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        if (mobile) setSearchOpen(true)
        else
          document
            .querySelector<HTMLInputElement>(".ob-search-box input")
            ?.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [mobile])

  const themeLabel =
    themeMode === "dark" ? "Passer en mode clair" : "Passer en mode sombre"

  return (
    <>
      <header className="ob-header">
        <Box className="ob-header-left">
          {mobile ? (
            <IconButton
              size="medium"
              data-ob-nav-trigger="true"
              aria-label="Ouvrir la navigation"
              aria-haspopup="dialog"
              onClick={onToggleNav}
            >
              <MenuIcon width={20} height={20} />
            </IconButton>
          ) : (
            <Tip
              title={
                navCollapsed ? "Déplier la navigation" : "Replier la navigation"
              }
              placement="bottom"
            >
              <IconButton
                size="medium"
                aria-label={
                  navCollapsed
                    ? "Déplier la navigation"
                    : "Replier la navigation"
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
            <img src="/logo-mark.png" alt="" width={30} height={30} />
            <span className="ob-header-name">open-bot</span>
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
                  ? "Quitter l'écran partagé"
                  : "Écran partagé — deux pages côte à côte"
              }
              placement="bottom"
            >
              <IconButton
                size="medium"
                aria-label={
                  splitOpen ? "Quitter l'écran partagé" : "Écran partagé"
                }
                aria-pressed={Boolean(splitOpen)}
                data-ob-tour="split"
                onClick={onToggleSplit}
              >
                <SplitScreenIcon width={20} height={20} />
              </IconButton>
            </Tip>
          ) : null}
        </Box>
        {/* Required order, left to right: Profile · Theme · Notifications · Search. */}
        <Box className="ob-header-right">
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
          />
          <SearchControl
            me={me}
            appTabs={appTabs}
            commands={commands}
            data={data}
            onRetry={load}
            onWake={wake}
            onOpenThread={onOpenThread}
            onNewThread={onNewThread}
            go={go}
            mobile={mobile}
            open={searchOpen}
            onOpenChange={setSearchOpen}
            triggerRef={searchTriggerRef}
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
