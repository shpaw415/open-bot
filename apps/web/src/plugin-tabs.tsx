import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { flushSync } from "react-dom"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { ApiHttpError, api } from "./api"
import { DevicePermission, captureIssue, type DeviceIssue, type DeviceRequest } from "./DevicePermission"
import { useDashboardFrame } from "./dashboard-frame"
import { coordinatedCapture } from "./dashboard-microphone"
import { openTabStream, validShareOptions } from "./plugin-tab-stream"
import { browserAllowsCapture, MediaRelay } from "./plugin-media"
import { AppPages } from "./app-pages"
import {
  type AppRecent,
  favoriteTabs,
  pushRecent,
  readFavorites,
  readRecents,
  recentTabs,
  toggleFavorite,
  writeFavorites,
  writeRecents,
} from "./apps-grid"
import { useBackLayer, usePaneNav } from "./back-nav"
import { listenFrame, sendToFrame } from "./desktop/frame-transport"
import { desktopMintGeneration, retireFrame, type DesktopGrant } from "./desktop/frame-lease"
import { packEventFilter } from "./desktop/pack-events"
import { useDesktopFrame } from "./desktop/use-desktop-frame"
import { HomeScreen } from "./home-screen"
import { useEventStream, useMobile } from "./hooks"
import {
  AddIcon,
  AppTileIcon,
  ArrowBackIcon,
  CloseIcon,
  ComputerIcon,
  FolderIcon,
  MoreVertIcon,
  SearchIcon,
  SettingsIcon,
  StarBorderIcon,
  StarIcon,
  tileHue,
} from "./icons"
import {
  acquirePluginDb,
  type PluginDbClient,
  PluginDbError,
  PluginDbRequestError,
  releasePluginDb,
} from "./plugin-db"
import { French, Handoff, usePluginHandoff } from "./plugin-handoff"
import { tabExtensions, usePluginAppBridge } from "./plugin-apps"
import { usePluginIntents } from "./plugin-intents"
import {
  type PluginPanelLaunch,
  parsePluginLaunch,
  pluginFrameContext,
  pluginFrameQuery,
  pluginPathShape,
} from "./plugin-panel"
import { useResourceFrame } from "./plugin-resources"
import {
  PluginSettingsDialog,
  pluginHasSettings,
} from "./plugin-settings-dialog"
import { PluginStorageError, pluginStorage, type StorageMessage } from "./plugin-storage"
import { FrameTheme } from "./plugin-theme"
import {
  type InstalledPluginInfo,
  type PluginCardSpec,
  PluginCards,
  type PluginsStatus,
  usePluginUiControlPermission,
  usePluginVaultCreateSlugs,
  usePluginVoicePermission,
} from "./plugin-ui"
import { registerUiFrame, unregisterUiFrame } from "./ui-control/frames"
import { isUiControlBusy, uiController } from "./ui-control/runtime"
import { usePluginVaultDialog } from "./plugin-vault-dialog"
import { usePluginWindow, WindowContext } from "./plugin-window"
import { usePluginEmbedsOptional } from "./plugin-embed-context"
import { isDesk, PARAM_PLUGIN_PATH } from "./routes"
import Stack from "./stack"
import { subscribeThreadInfo, threadInfo } from "./thread-info"

/** What the shell's apps view needs to know about the install-list fetch. */
export type PluginsViewStatus = {
  status: PluginsStatus
  error: string
  refreshing: boolean
  refresh: () => Promise<void>
}

export type PluginTab = {
  key: string
  pluginId: string
  pluginName: string
  /** Plugin manifest description, clamped on the launcher tile. */
  pluginDescription?: string
  tabId: string
  title: string
  // App-tile icon for the mobile home screen: emoji or material icon name.
  icon?: string
  kind: "page" | "iframe" | "app"
  url?: string
  path?: string
  dataUrl?: string
  pollSeconds?: number
  cards?: PluginCardSpec[]
  /** The plugin declares a synced database: its frame gets `openbot.db`. */
  hasDatabase?: boolean
  imageActions?: string[]
  agentActions?: string[]
  resultTypes?: string[]
  installId?: string
  frameRevision?: string
  statusCommands?: string[]
  resources?: string[]
  desktopShare?: boolean
  vaultCreate?: string[]
  /** Lowercase file extensions (e.g. [".pdf", ".csv"]) this app tab can manage. */
  extensions?: string[]
}

export function pluginTabs(plugins: InstalledPluginInfo[]): PluginTab[] {
  return plugins
    .filter((plugin) => plugin.enabled)
    .flatMap((plugin) =>
      (plugin.manifest.dashboard?.tabs ?? []).map((tab) => ({
        key: `${plugin.pluginId}:${tab.id}`,
        pluginId: plugin.pluginId,
        installId: plugin.id,
        ...(plugin.frameRevision && { frameRevision: plugin.frameRevision }),
        resources:plugin.manifest.dashboard?.resources,
        ...(plugin.manifest.permissions?.desktopShare && { desktopShare: true }),
        vaultCreate: plugin.manifest.permissions?.vaultCreate,
        statusCommands: plugin.manifest.dashboard?.contributions?.filter(c => c.slot === "home.widget" || c.slot === "status.tray").map(c => c.command),
        pluginName: plugin.name,
        pluginDescription: plugin.description,
        tabId: tab.id,
        title: tab.title,
        icon: tab.icon,
        kind: tab.kind,
        url: tab.url,
        path: tab.path,
        dataUrl: tab.dataUrl,
        pollSeconds: tab.pollSeconds,
        cards: tab.cards,
        agentActions: plugin.manifest.dashboard?.actions?.filter(a =>
          a.tab === tab.id && a.agentRequests === true && a.context?.includes("thread")).map(a => a.id),
        resultTypes: plugin.manifest.textbox?.renderers?.filter(r => r.commands?.length).map(r => r.type),
        imageActions: plugin.manifest.dashboard?.actions?.filter(a =>
          a.tab === tab.id && a.threadImages && a.context?.includes("thread")).map(a => a.id),
        hasDatabase: Boolean(
          plugin.manifest.dashboard?.database?.tables?.length,
        ),
        extensions: tab.kind === "app" ? tabExtensions(plugin, tab.id) : [],
      })),
    )
}

// Case-insensitive side-list filter on the tab title and plugin name.
export function filterTabs(tabs: PluginTab[], query: string): PluginTab[] {
  const q = query.trim().toLowerCase()
  if (!q) return tabs
  return tabs.filter(
    (tab) =>
      tab.title.toLowerCase().includes(q) ||
      tab.pluginName.toLowerCase().includes(q),
  )
}

// Polls the plugin's page server through the control proxy and feeds the
// result to the tab's `$.`-bound cards. Static tabs keep an empty object.
// The last good payload is kept on poll failures — a flaky refresh must not
// blank a working dashboard; the view shows a quiet "stale" note instead.
export type PageDataState = {
  data: Record<string, unknown>
  loading: boolean
  error: string
  reload: () => void
}

// How soon a failed poll asks again on its own, or null when the failure
// is not one a repeat can fix. The control plane answers a page server that
// is still starting with 503 + retryable + retryAfter: asking again at the
// poll interval would leave the first cards waiting a whole interval for a
// server that came up seconds later. A definite failure keeps the poll.
export function retryableDelay(caught: unknown): number | null {
  if (!(caught instanceof ApiHttpError) || caught.body.retryable !== true)
    return null
  const seconds = Number(caught.body.retryAfter)
  const asked = Number.isFinite(seconds) && seconds > 0 ? seconds : 2
  return Math.max(1_000, asked * 1_000)
}

// What a failed poll does next. `again`: when to ask again on the control
// plane's word (null: the regular poll goes on). `silent`: the answer is a
// start in progress — nothing to show yet, the next answer is worth waiting
// for. A backoff is not silent: the server failed to start and the next
// attempt waits, so the reason is on screen with Retry (it used to read as
// "ask again, show nothing", and a tab whose server could not boot showed
// its skeleton forever); its one retry still asks when the control plane
// said, and the regular poll clears the message once the server is up.
export function pollFailure(caught: unknown): {
  again: number | null
  silent: boolean
} {
  const again = retryableDelay(caught)
  return {
    again,
    silent:
      again !== null &&
      caught instanceof ApiHttpError &&
      caught.body.code === "plugin_page_starting",
  }
}

export function isSafeHttpsIframeUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw) return false
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "https:" && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

function usePageData(
  tab: PluginTab,
  options?: { passive?: boolean; enabled?: boolean },
): PageDataState & { asleep: boolean } {
  const liveText = useDashboardTextRef()
  const passive = options?.passive === true
  const enabled = options?.enabled !== false
  const [data, setData] = useState<Record<string, unknown>>({})
  const [loading, setLoading] = useState(Boolean(tab.dataUrl && enabled))
  const [error, setError] = useState("")
  const [asleep, setAsleep] = useState(false)
  const [nonce, setNonce] = useState(0)
  const pollSeconds = tab.dataUrl
    ? Math.min(3600, Math.max(5, tab.pollSeconds ?? 30))
    : 0
  // biome-ignore lint/correctness/useExhaustiveDependencies: nonce is the manual-retry trigger
  useEffect(() => {
    if (!tab.dataUrl || !enabled) {
      setLoading(false)
      return
    }
    setAsleep(false)
    let alive = true
    let retry: ReturnType<typeof setTimeout> | undefined
    let intervalId: ReturnType<typeof setInterval> | undefined
    const url = `/api/pages/${tab.pluginId}${tab.dataUrl}`
    const tick = () => {
      if (document.visibilityState !== "visible") return
      let waiting = false
      api<Record<string, unknown>>(
        url,
        passive ? { headers: { "x-open-bot-passive": "1" } } : undefined,
      )
        .then((body) => {
          if (!alive) return
          if (body && typeof body === "object") {
            setData(body)
            setError("")
            setAsleep(false)
          }
        })
        .catch((caught) => {
          if (!alive) return
          if (
            passive &&
            caught instanceof ApiHttpError &&
            caught.status === 503 &&
            (caught.body?.error === "desktop_asleep" ||
              caught.body?.code === "desktop_asleep" ||
              caught.body?.code === "plugin_page_desktop")
          ) {
            setAsleep(true)
            setError("")
            if (intervalId) {
              clearInterval(intervalId)
              intervalId = undefined
            }
            return
          }
          const { again, silent } = pollFailure(caught)
          if (again !== null) {
            clearTimeout(retry)
            retry = setTimeout(tick, again)
            if (silent) {
              waiting = true
              return
            }
          }
          setError(
            caught instanceof Error
              ? caught.message
              : liveText.current.tr("could not reach the app's data"),
          )
        })
        .finally(() => {
          if (alive && !waiting) setLoading(false)
        })
    }
    tick()
    if (pollSeconds > 0) {
      intervalId = setInterval(tick, pollSeconds * 1000)
      return () => {
        alive = false
        clearTimeout(retry)
        if (intervalId) clearInterval(intervalId)
      }
    }
    return () => {
      alive = false
      clearTimeout(retry)
    }
  }, [tab.pluginId, tab.dataUrl, pollSeconds, nonce, passive, enabled, liveText])
  const reload = useMemo(
    () => () => {
      setAsleep(false)
      setNonce((n) => n + 1)
    },
    [],
  )
  return { data, loading, error, asleep, reload }
}

function PageTabSkeleton({ fr }: { fr: boolean }) {
  return (
    <Stack spacing={2} aria-busy="true">
      <Box className="ob-skeleton" sx={{ height: 24, width: 220 }} />
      <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap", rowGap: 2 }}>
        {[0, 1, 2].map((i) => (
          <Box
            key={i}
            className="ob-skeleton"
            sx={{ height: 96, width: 200, borderRadius: "12px" }}
          />
        ))}
      </Stack>
      <Box className="ob-skeleton" sx={{ height: 120, borderRadius: "12px" }} />
      <output className="ob-sr-status">{fr ? "Chargement de l’application" : "Loading app"}</output>
    </Stack>
  )
}

export function PageTab({
  tab,
  passive = false,
  embedded = false,
  enabled = true,
  desktopAsleep = false,
  waking = false,
  onWake,
  fr = false,
}: {
  tab: PluginTab
  passive?: boolean
  embedded?: boolean
  enabled?: boolean
  desktopAsleep?: boolean
  waking?: boolean
  onWake?: () => Promise<boolean> | void
  fr?: boolean
}) {
  const blockedBySleep = Boolean(passive && desktopAsleep && tab.dataUrl)
  const { data, loading, error, asleep, reload } = usePageData(tab, {
    passive,
    enabled: enabled && !blockedBySleep,
  })
  const hasData = Object.keys(data).length > 0
  if (blockedBySleep || asleep) {
    return (
      <Stack
        spacing={1.25}
        alignItems="center"
        sx={{
          p: 1.5,
          height: "100%",
          minHeight: 0,
          boxSizing: "border-box",
          justifyContent: "safe center",
          overflowY: "auto",
          textAlign: "center",
        }}
      >
        <Typography variant="body2" color="textSecondary">
          {fr
            ? "Bureau en veille — démarrez-le pour charger ces données."
            : "Desktop is sleeping — wake it to load live data."}
        </Typography>
        {onWake ? (
          <Button
            size="small"
            variant="outlined"
            disabled={waking}
            onClick={(e) => {
              if (!e.isTrusted) return
              void Promise.resolve(onWake()).then((ok) => {
                if (ok !== false) reload()
              })
            }}
          >
            {waking
              ? fr
                ? "Démarrage…"
                : "Waking…"
              : fr
                ? "Démarrer et charger"
                : "Wake & Load"}
          </Button>
        ) : (
          <Button size="small" variant="outlined" onClick={reload}>
            {fr ? "Réessayer" : "Retry"}
          </Button>
        )}
      </Stack>
    )
  }
  // First load fails: full error state with retry. A later poll fails while
  // good data is on screen: the cards stay, the failure is a quiet note.
  return (
    <Box
      className="ob-scroll"
      sx={{
        p: embedded ? 1.5 : 2,
        maxWidth: embedded ? "100%" : 860,
        mx: "auto",
        width: "100%",
        boxSizing: "border-box",
      }}
    >
      <Stack spacing={2}>
        {!embedded && (
          <Typography variant="h6" component="h1">
            {tab.title}
          </Typography>
        )}
        {loading && !hasData ? <PageTabSkeleton fr={fr} /> : null}
        {!loading && error ? (
          <Alert severity={hasData ? "warning" : "error"}>
            {hasData
              ? fr
                ? `Actualisation échouée — dernières données affichées. ${error}`
                : `Refresh failed — showing the last loaded data. ${error}`
              : error}
            <Box sx={{ mt: 1 }}>
              <Button size="small" variant="outlined" onClick={reload}>
                {fr ? "Réessayer" : "Retry"}
              </Button>
            </Box>
          </Alert>
        ) : null}
        {!loading && (hasData || !error) ? (
          <PluginCards spec={tab.cards ?? []} data={data} />
        ) : null}
        {loading && hasData ? (
          <Typography variant="caption" color="textSecondary">
            {fr ? "Actualisation…" : "Refreshing…"}
          </Typography>
        ) : null}
      </Stack>
    </Box>
  )
}

// Dedicated pages origin keeps allow-same-origin (that origin is not the
// dashboard). Same-host frames drop it so plugin JS cannot inherit the session.
export function appTabSandbox(isolated: boolean) {
  return isolated
    ? "allow-scripts allow-forms allow-popups allow-same-origin"
    : "allow-scripts allow-forms allow-popups"
}

// Device permissions delegated to the app frame ('src' = the frame's own
// origin). getUserMedia still needs a secure context, so this only bites in
// isolated mode (OPEN_BOT_PAGES_ORIGIN); the frame shim reports the fallback.
export const APP_TAB_FRAME_ALLOW =
  "microphone 'src'; camera 'src'; autoplay 'src'; geolocation 'src'; midi 'src'; display-capture 'src'"

export function appTabFrameProps(isolated: boolean) {
  return { sandbox: appTabSandbox(isolated), allow: APP_TAB_FRAME_ALLOW }
}

// Media bridge: the frame shim (FRAME_STORAGE_SHIM in control's preview.ts)
// asks the shell to capture, and the shell relays the live tracks over an
// in-page WebRTC loopback, so an opaque-origin frame gets a real MediaStream
// without being a secure context. Location fixes and clipboard writes cross
// the same bridge as plain messages. The shell checks browser grants for
// camera and microphone and remembers explicit choices per app tab and kind.
function mediaConstraints(value: unknown): boolean | MediaTrackConstraints {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as MediaTrackConstraints
  return value === true
}

type MediaAsk = DeviceRequest & {
  reply?: MessagePort
  microphone?: AbortController
  relay?: number
  deadline?: ReturnType<typeof setTimeout>
  geoOpts?: PositionOptions
}
type FrameInbound = StorageMessage & {
  frame?: string
  source?: string
  type?: string
  id?: string
  audio?: boolean | MediaTrackConstraints
  video?: boolean | MediaTrackConstraints
  relay?: number
  display?: boolean
  sysex?: boolean
  kind?: string
  opts?: Record<string, unknown>
  text?: string
  portId?: string
  op?: string
  data?: number[]
  timestamp?: number
  ts?: number
  sdp?: string
  error?: string
  // window.openbot (plugin-frame-bridge.ts in control): what the frame asks
  // its host for — the conversation it follows, its database, its pane.
  path?: unknown
  width?: unknown
  sql?: unknown
  item?: unknown
  params?: unknown
  stmts?: unknown
  limit?: unknown
  packId?: unknown
  dbId?: unknown
  writeSource?: unknown
  active?: unknown
}

// A bridge request's answer, in the frame's own terms.
function bridgeRefusal(error: unknown): { code: string; message: string } {
  if (error instanceof PluginDbRequestError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof PluginDbError || error instanceof PluginStorageError) {
    return { code: error.code, message: error.message }
  }
  return {
    code: "plugin_db_unavailable",
    message: error instanceof Error ? error.message : "the request failed",
  }
}

// Serialized MIDIPort snapshot for the frame's fake MIDIAccess.
function midiPortInfo(port: MIDIPort) {
  return {
    id: port.id,
    name: port.name,
    manufacturer: port.manufacturer,
    state: port.state,
    connection: port.connection,
    type: port.type,
    version: port.version,
  }
}

// Frame tokens live 10 minutes, sliding only on requests, and die with every
// control restart (in-memory grants). A tab parked open — or across a deploy —
// would otherwise show the frame's plain "unauthorized" body forever. While
// the view is mounted, a periodic HEAD slides the token; a 401 (dead token)
// remints and reloads the frame — the only status that does, since a remint
// destroys the running app. Hidden tabs (background browser tab) skip
// the HEAD so the plugin's page server can idle out; coming back to the tab
// fires an immediate HEAD that revives the frame (and the server) at once.
const APP_TAB_KEEPALIVE_MS = 4 * 60 * 1000

// A keep-alive probe result only justifies a remint (new frame URL = iframe
// reload = the running app destroyed) when the frame token itself is dead:
// 401 means the grant expired or the control plane restarted. Any other
// status — a plugin server 404/500 on the probe, 502 asleep desktop — leaves
// a working frame alone. Web Blueprint lost its page every 4 minutes to a
// HEAD its server 404'd; reminting on that was pure collateral damage.
export function frameProbeNeedsRemint(status: number): boolean {
  return status === 401
}

// sessionStorage key holding the shell build this tab is running (from the
// x-open-bot-build frame header). A drift means a newer web deploy landed —
// the running shell can never swap its own JS, so the tab reloads itself once
// instead of going stale (the trap that silently killed the media bridge).
const UI_BUILD_KEY = "ob.build"

// The frame is blank until its document arrives. A cold start holds that
// navigation for seconds before the control plane answers — the app itself,
// or a "Starting…" notice that reloads into it — so the skeleton covers the
// wait, for at most this long: `load` fires for a page that never finishes
// loading too (a streaming document), and the cover must not outlive the
// app it covers.
const FRAME_SKELETON_MAX_MS = 8_000

// A plugin database mirror is told of changes by the control plane's event
// stream; this is the backstop for a stream that was down or a change made
// by a page server while no event could be delivered.
const PLUGIN_DB_POLL_MS = 30_000

function AppTabSkeleton({ tab }: { tab: PluginTab }) {
  const { tr } = useDashboardText()
  return (
    <Box
      sx={{ height: "100%", width: "100%", p: 2, boxSizing: "border-box" }}
      aria-busy="true"
    >
      <Stack spacing={1.5}>
        <div className="ob-library-row">
          <AppTileIcon icon={tab.icon} name={tab.title} size={24} />
          {tr("Ouverture de ")}{tab.title}…
        </div>
        <Box
          className="ob-skeleton"
          sx={{ height: "70%", minHeight: 260, borderRadius: "12px" }}
        />
        <output className="ob-sr-status">{tr("Opening app")}</output>
      </Stack>
    </Box>
  )
}

function AppTabError({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  const { tr } = useDashboardText()
  return (
    <Stack
      alignItems="center"
      justifyContent="center"
      spacing={1.5}
      sx={{ height: "100%", p: 3, textAlign: "center" }}
    >
      <Typography variant="subtitle1" component="h1">
        {tr("This app did not open")}
      </Typography>
      <Typography variant="body2" color="textSecondary" sx={{ maxWidth: 440 }}>
        {message}
      </Typography>
      <Button variant="outlined" onClick={onRetry}>
        {tr("Retry")}
      </Button>
    </Stack>
  )
}

export type AppTabSurface =
  | {
      kind: "floating"
      id: string
      expanded: boolean
      visible: boolean
      onResize: (size: { width: number; height: number } | "expand" | "collapse" | "hide") => void
    }
  | {
      kind: "modal"
      id: string
      data: unknown
      settle: (status: "submitted" | "dismissed", data?: unknown) => Promise<void>
      onEscape?: () => void
      onDashboardSlots?: (payload: {
        contentHeight: number
        slots: unknown[]
      }) => void
    }
  | {
      kind: "declared-modal"
      id: string
      data: unknown
      settle: (status: "submitted" | "dismissed", data?: unknown) => Promise<void>
    }
  | {
      kind: "dashboard-modal"
      id: string
      onEscape?: () => void
    }
  | {
      kind: "embed"
      id: string
      slot: "home" | "chat" | "chat-inline" | "dock" | "modal-embed"
      onEscape?: () => void
    }

function isRestrictedSurface(surface: AppTabSurface | undefined): boolean {
  return (
    surface?.kind === "embed" ||
    surface?.kind === "dashboard-modal" ||
    surface?.kind === "declared-modal"
  )
}

function pixels(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 4096
}

async function surfaceRequest(pluginId: string, surface: AppTabSurface | undefined, message: FrameInbound, signal: AbortSignal) {
  const { op, opts = {} } = message
  const invalid = new PluginDbError("invalid_request", "Invalid surface request")
  if (!pluginId || !opts || typeof opts !== "object" || Array.isArray(opts)) throw invalid
  const { id, width, height, patch, data, deferred = false, timeout = deferred ? 86400000 : 300000 } = opts
  if (op === "expand" || op === "collapse" || op === "hide" || op === "resize") {
    if (surface?.kind !== "floating") throw invalid
    if (op === "resize") {
      if (!pixels(width) || !pixels(height)) throw invalid
      surface.onResize({ width, height })
    } else surface.onResize(op)
    return true
  }
  if (surface?.kind === "embed" || surface?.kind === "dashboard-modal") {
    throw invalid
  }
  if (op === "getData" || op === "submit" || op === "close") {
    if (surface?.kind !== "modal" && surface?.kind !== "declared-modal") throw invalid
    if (op === "getData") return surface.data
    if (op === "close") return surface.settle("dismissed")
    if (new TextEncoder().encode(JSON.stringify({ data })).length > 16384) throw invalid
    return surface.settle("submitted", data)
  }
  if (surface?.kind === "declared-modal") throw invalid
  if (op === "presence") return api("/api/plugins/interactions", {
    method: "POST", body: JSON.stringify({ op, pluginId }), signal,
  })
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw invalid
  if (op === "update") {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw invalid
    const body = JSON.stringify({ op, pluginId, id, patch })
    if (new TextEncoder().encode(body).length > 16384) throw invalid
    return api("/api/plugins/interactions", { method: "POST", body, signal })
  }
  if (op !== "open" || typeof deferred !== "boolean" || typeof timeout !== "number" ||
    !Number.isInteger(timeout) || timeout < 1 || timeout > 86400000) throw invalid
  const request = { pluginId, id, data, timeout, deferred }
  if (new TextEncoder().encode(JSON.stringify(request)).length > 16384) throw invalid
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: () => void = () => {}
  return new Promise((resolve, reject) => {
    cancel = () => reject(new Error("Frame closed"))
    signal.addEventListener("abort", cancel)
    timer = setTimeout(() => reject(new PluginDbError("timeout", "Modal host did not answer")), timeout + 5000)
    window.dispatchEvent(new CustomEvent("ob-plugin-open-modal", {
      detail: { ...request, resolve, reject },
    }))
  }).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener("abort", cancel)
  })
}

type CompanionSession = { stop(): void; mute(muted: boolean): void; interrupt(): void }

function publicVoiceInfo(info: Record<string, unknown>) {
  const text = (value: unknown) => typeof value === "string" ? value : null
  const number = (value: unknown) => Number.isFinite(value) ? value : null
  return {
    available: info.available === true,
    billing: text(info.billing),
    creditsPerMinute: number(info.creditsPerMinute),
    maxDurationSeconds: number(info.maxDurationSeconds),
    personality: text(info.personality),
    language: text(info.language),
  }
}

// The page transfers a fresh port per request. Neither replies nor controls
// use the WindowProxy after admission: navigation cannot inherit a session.
function useFrameVoice(
  frame: { current: HTMLIFrameElement | null }, src: string, isolated: boolean,
  pluginId: string, allowed: boolean, visible: boolean,
) {
  const busy = useRef(false)
  const seen = useRef(new Set<string>())
  useLayoutEffect(() => {
    const element = frame.current
    if (!src || !element) return
    const url = new URL(src, window.location.href)
    const grant = url.pathname.split("/")[4]?.slice(0, 20)
    const calls = new Set<() => void>()
    const reset = () => { for (const stop of [...calls]) stop() }
    const hidden = () => { if (document.hidden) reset() }
    const receive = (event: MessageEvent<FrameInbound>) => {
      const msg = event.data
      if (!event.source || event.source !== element.contentWindow || frame.current !== element ||
          msg?.source !== "open-bot-frame") return
      if (msg.type === "ob-ready") return reset()
      if (msg.type !== "ob-voice") return
      const port = event.ports?.[0]
      if (!port) return
      const fail = (code: string) => {
        port.postMessage({ type: "error", code })
        port.close()
      }
      const { op, opts, id } = msg
      if (!allowed || !visible || document.hidden || !grant || msg.frame !== grant ||
          event.origin !== (isolated ? url.origin : "null")) return fail("unavailable")
      // Never evict spent requests on a visibility/ready change or end.
      if (!id || typeof id !== "string" || id.length > 128 || seen.current.has(id) ||
          seen.current.size >= 4096 || calls.size >= 8) return fail("invalid_request")
      seen.current.add(id)
      if (op !== "availability" && op !== "start") return fail("invalid_request")
      if (op === "start" && busy.current) return fail("unavailable")
      if (op === "start" && (!opts || typeof opts !== "object" || Array.isArray(opts) ||
          Object.keys(opts).some(key => !["personality", "language", "instructions", "maxDurationSeconds"].includes(key)) ||
          (opts.personality !== undefined && opts.personality !== "user") ||
          (opts.language !== undefined && opts.language !== "auto") ||
          (opts.instructions !== undefined && (typeof opts.instructions !== "string" || opts.instructions.length > 2000)) ||
          (opts.maxDurationSeconds !== undefined && (typeof opts.maxDurationSeconds !== "number" ||
            !Number.isSafeInteger(opts.maxDurationSeconds) || opts.maxDurationSeconds < 1)))) return fail("invalid_request")

      const controller = new AbortController()
      const { signal } = controller
      let session: CompanionSession | undefined
      let closed = false
      const current = () => !closed && !document.hidden && frame.current === element && event.source === element.contentWindow
      const finish = (type: "ended" | "error" | "availability", value?: unknown) => {
        if (closed) return
        closed = true
        clearTimeout(timer)
        calls.delete(stop)
        if (op === "start") busy.current = false
        port.postMessage(type === "error" ? { type, code: "unavailable" } : { type, value })
        port.close()
        controller.abort()
        try { session?.stop() } catch { /* already closed */ }
      }
      const stop = () => finish(session ? "ended" : "error")
      const timer = setTimeout(stop, op === "start" ? 175000 : 25000)
      calls.add(stop)
      port.onmessage = ({ data }) => {
        if (data === "stop" || !current()) return stop()
        if (!session) return
        try {
          if (data === "mute" || data === "unmute") session.mute(data === "mute")
          if (data === "interrupt") session.interrupt()
        } catch { finish("error") }
      }
      if (op === "availability") {
        void api<Record<string, unknown>>(`/api/companion?pluginId=${encodeURIComponent(pluginId)}`, {
          signal, cache: "no-store",
        }).then(info => current() ? finish("availability", publicVoiceInfo(info)) : stop()).catch(stop)
        return
      }
      busy.current = true
      window.dispatchEvent(new CustomEvent("ob-companion-open", { detail: {
        pluginId, signal,
        ...(opts?.instructions !== undefined && { instructions: opts.instructions }),
        ...(opts?.maxDurationSeconds !== undefined && { maxDurationSeconds: opts.maxDurationSeconds }),
        resolve(next: CompanionSession) {
          if (session === next) return
          if (session || !current()) {
            next.stop()
            return
          }
          clearTimeout(timer)
          session = next
          port.postMessage({ type: "started" })
        },
        reject(_error: Error) { if (!session) finish("error") },
        emit(type: string, data?: unknown) {
          if (!current()) return stop()
          if (type === "ended" || type === "error") return finish(type)
          if (!session) return
          if (["listening", "thinking", "speaking", "interrupted"].includes(type)) port.postMessage({ type })
          if (type === "audioLevel" && Number.isFinite(data)) port.postMessage({ type, value: data })
          if (type === "transcript" && data && typeof data === "object") {
            const { role, text } = data as Record<string, unknown>
            if ((role === "user" || role === "assistant") && typeof text === "string")
              port.postMessage({ type, value: { role, text } })
          }
        },
      } }))
    }
    const stopListening = listenFrame(frame, receive)
    window.addEventListener("pagehide", reset)
    document.addEventListener("visibilitychange", hidden)
    element.addEventListener("load", reset)
    return () => {
      stopListening()
      window.removeEventListener("pagehide", reset)
      document.removeEventListener("visibilitychange", hidden)
      element.removeEventListener("load", reset)
      reset()
    }
  }, [frame, src, isolated, pluginId, allowed, visible])
  return busy
}

function sanitizePluginUiParams(
  op: string,
  raw: Record<string, unknown>,
  paneKind: "primary" | "secondary" | "modal" | "widget",
): Record<string, unknown> | null {
  const pane =
    raw.pane === "primary" || raw.pane === "secondary" ? raw.pane : undefined
  if (op === "state" || op === "release") return {}
  if (op === "read") {
    const out: Record<string, unknown> = {
      includeText: raw.includeText !== false,
    }
    if (pane) out.pane = pane
    if (typeof raw.selector === "string") out.selector = raw.selector.slice(0, 200)
    if (typeof raw.name === "string") out.name = raw.name.slice(0, 120)
    return out
  }
  if (op === "wait") {
    const out: Record<string, unknown> = {}
    if (pane) out.pane = pane
    if (typeof raw.selector === "string") out.selector = raw.selector.slice(0, 200)
    if (typeof raw.name === "string") out.name = raw.name.slice(0, 120)
    if (typeof raw.route === "string") out.route = raw.route.slice(0, 512)
    if (typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)) {
      out.timeoutMs = Math.min(30_000, Math.max(500, raw.timeoutMs))
    }
    return out
  }
  if (op === "navigate") {
    if (typeof raw.path !== "string" || !raw.path.trim() || raw.path.length > 512) {
      return null
    }
    const replaceSelf = raw.replaceSelf === true
    let targetPane = pane
    // Prevent self-unmount when an App tab navigates without explicit replaceSelf: true
    if (!replaceSelf) {
      if (paneKind === "primary" && (!targetPane || targetPane === "primary")) {
        targetPane = "secondary"
      } else if (paneKind === "secondary" && (!targetPane || targetPane === "secondary")) {
        targetPane = "primary"
      }
    }
    return {
      path: raw.path.trim(),
      ...(targetPane ? { pane: targetPane } : {}),
    }
  }
  if (op === "act") {
    const rawAct =
      raw.action && typeof raw.action === "object" && !Array.isArray(raw.action)
        ? (raw.action as Record<string, unknown>)
        : null
    if (!rawAct || typeof rawAct.kind !== "string") return null
    let action: Record<string, unknown> | null = null
    if (rawAct.kind === "click" && typeof rawAct.targetId === "string") {
      action = { kind: "click", targetId: rawAct.targetId.slice(0, 32) }
    } else if (
      rawAct.kind === "type" &&
      typeof rawAct.targetId === "string" &&
      typeof rawAct.text === "string"
    ) {
      if (rawAct.text.length > 8192) return null
      action = {
        kind: "type",
        targetId: rawAct.targetId.slice(0, 32),
        text: rawAct.text,
      }
    } else if (
      rawAct.kind === "select" &&
      typeof rawAct.targetId === "string" &&
      typeof rawAct.option === "string"
    ) {
      action = {
        kind: "select",
        targetId: rawAct.targetId.slice(0, 32),
        option: rawAct.option.slice(0, 200),
      }
    } else if (
      rawAct.kind === "scroll" &&
      (rawAct.direction === "up" || rawAct.direction === "down")
    ) {
      action = {
        kind: "scroll",
        direction: rawAct.direction,
        ...(typeof rawAct.pages === "number" && Number.isFinite(rawAct.pages)
          ? { pages: Math.min(5, Math.max(0.25, rawAct.pages)) }
          : {}),
        ...(typeof rawAct.selector === "string"
          ? { selector: rawAct.selector.slice(0, 200) }
          : {}),
      }
    } else if (rawAct.kind === "key" && typeof rawAct.key === "string") {
      action = { kind: "key", key: rawAct.key.slice(0, 32) }
    }
    if (!action) return null
    return {
      ...(pane ? { pane } : {}),
      action,
    }
  }
  return null
}

function useFrameUiBridge(
  frame: { current: HTMLIFrameElement | null },
  src: string,
  isolated: boolean,
  pluginId: string,
  pluginName: string,
  uiPerm: { level: false | "read" | "act"; hasMessagesRead: boolean },
  passive: boolean,
  visible: boolean,
  expanded: boolean,
  paneKind: "primary" | "secondary" | "modal" | "widget",
) {
  const { tr } = useDashboardText()
  const seen = useRef(new Set<string>())
  const liveMeta = useRef({
    pluginName,
    uiPerm,
    passive,
    visible,
    expanded,
    paneKind,
  })
  liveMeta.current = { pluginName, uiPerm, passive, visible, expanded, paneKind }

  useEffect(() => {
    const element = frame.current
    if (!element || !src) return
    let url: URL
    try {
      url = new URL(src, location.href)
    } catch {
      return
    }
    const grant = url.pathname.split("/")[4]?.slice(0, 20) || ""
    if (!grant) return
    const frameId = `${pluginId}:${grant}`
    let cleanupFrame: (() => void) | null = null
    let inFlight = 0
    let callAbort = new AbortController()
    const expectedOrigin = isolated ? url.origin : "null"

    const abortCalls = () => {
      callAbort.abort()
      callAbort = new AbortController()
    }

    const reset = () => {
      abortCalls()
      cleanupFrame?.()
      cleanupFrame = null
      unregisterUiFrame(frameId)
    }

    const resolveCurrentPaneKind = (): "primary" | "secondary" | "modal" | "widget" => {
      const metaKind = liveMeta.current.paneKind
      if (metaKind === "modal" || metaKind === "widget") return metaKind
      return element.closest("#ob-main-2") ? "secondary" : "primary"
    }

    const onVisibility = () => {
      if (document.hidden) abortCalls()
    }

    const receive = (event: MessageEvent) => {
      const msg = event.data
      if (
        !event.source ||
        event.source !== element.contentWindow ||
        frame.current !== element ||
        !msg ||
        typeof msg !== "object" ||
        msg.source !== "open-bot-frame"
      ) {
        return
      }
      if (msg.type === "ob-ui-frame-ready") {
        const port = event.ports?.[0]
        if (!port || msg.frame !== grant || event.origin !== expectedOrigin) {
          port?.close()
          return
        }
        cleanupFrame?.()
        cleanupFrame = registerUiFrame({
          id: frameId,
          pluginId,
          title: liveMeta.current.pluginName || pluginId,
          pane: resolveCurrentPaneKind(),
          element,
          port,
          grant,
        })
        return
      }

      if (msg.type !== "ob-ui-api") return
      const port = event.ports?.[0]
      if (!port) return
      const fail = (code: string) => {
        try {
          port.postMessage({ type: "error", code })
          port.close()
        } catch {}
      }
      const meta = liveMeta.current
      if (
        meta.passive ||
        !meta.uiPerm.level ||
        !meta.visible ||
        !meta.expanded ||
        document.hidden ||
        msg.frame !== grant ||
        event.origin !== expectedOrigin
      ) {
        return fail("unavailable")
      }
      if (inFlight >= 2) {
        return fail("tab_busy")
      }
      const id = msg.id
      if (
        typeof id !== "string" ||
        !id ||
        id.length > 128 ||
        seen.current.has(id) ||
        seen.current.size >= 4096
      ) {
        return fail("invalid_request")
      }
      seen.current.add(id)
      const op = typeof msg.op === "string" ? msg.op : ""
      const readOps = new Set(["state", "read", "wait"])
      const actOps = new Set(["navigate", "act", "release"])
      if (!readOps.has(op) && !(meta.uiPerm.level === "act" && actOps.has(op))) {
        return fail("unavailable")
      }
      const rawObj =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {}
      const cleanParams = sanitizePluginUiParams(
        op,
        rawObj,
        resolveCurrentPaneKind(),
      )
      if (!cleanParams) {
        return fail("invalid_request")
      }

      inFlight += 1
      const signal = callAbort.signal
      void uiController
        .runLocal(
          {
            kind: "plugin",
            id: pluginId,
            pluginId,
            label: tr("Plugin · {0}", meta.pluginName || pluginId),
            pluginHasMessagesRead: meta.uiPerm.hasMessagesRead,
          },
          op,
          cleanParams,
          15_000,
          signal,
        )
        .then((value) => {
          try {
            port.postMessage({ type: "result", value })
            port.close()
          } catch {}
        })
        .catch(() => fail("unavailable"))
        .finally(() => {
          inFlight = Math.max(0, inFlight - 1)
        })
    }

    const stopListening = listenFrame(frame, receive)
    window.addEventListener("pagehide", reset)
    document.addEventListener("visibilitychange", onVisibility)
    element.addEventListener("load", reset)
    return () => {
      stopListening()
      window.removeEventListener("pagehide", reset)
      document.removeEventListener("visibilitychange", onVisibility)
      element.removeEventListener("load", reset)
      reset()
    }
  }, [frame, src, isolated, pluginId])
}

// A new owner must never inherit the old document while its grant is minting.
export function AppTab(props: AppTabProps) {
  const { identity, tab, passive, surface } = props
  const host = useContext(WindowContext)
  const desktopKey = host?.desktop && [host.windowId, host.desktop.revision, tab.tabId, tab.path]
  const surfaceSlot = surface?.kind === "embed" ? surface.slot : undefined
  const key = JSON.stringify([desktopKey, identity, tab.pluginId, tab.installId, tab.frameRevision, !!passive, surface?.kind, surface?.id, surfaceSlot])
  return <AppTabFrame key={key} {...props} />
}

export type AppTabProps = {
  tab: PluginTab
  surface?: AppTabSurface
  passive?: boolean
  /** How a chat action opened this page: which conversation it follows. */
  launch?: PluginPanelLaunch | null
  /** The signed-in account — its id names the browser's copy of a database. */
  identity?: string
  /** The page asked to render another of the plugin's paths. */
  onNavigate?: (path: string) => void
  /** The page asked for its pane to close. */
  onClose?: () => void
  /** The page asked for a share of the window (0.25-0.75). */
  onPaneWidth?: (share: number) => void
  /** Optional wake callback when a passive embed hits desktop_asleep (503). */
  onWake?: () => Promise<boolean> | void
  /** True while the host is actively waking the desktop. */
  waking?: boolean
}

const noopPost = () => {}

function AppTabFrame({ tab, surface, passive = false, launch = null, identity = "", onNavigate, onClose, onPaneWidth, onWake, waking = false }: AppTabProps) {
  const { tr } = useDashboardText()
  const restrictedSurface = isRestrictedSurface(surface)
  const [documentFrame, setDocumentFrame] = useState({ url: "", staticRevision: "", staticTab: "" })
  // Static frames have no bridge URL or frameRef, including after navigation.
  const src = documentFrame.staticRevision ? "" : documentFrame.url
  const [isolated, setIsolated] = useState(false)
  const srcRef = useRef(src)
  srcRef.current = src
  const isolatedRef = useRef(isolated)
  isolatedRef.current = isolated
  const lastModalSlotsRef = useRef<{
    src: string
    payload: {
      contentHeight: number
      slots: unknown[]
    }
  } | null>(null)
  const prevModalSlotsSrcRef = useRef("")
  const modalLoadCountRef = useRef(0)
  const modalReadySinceLoadRef = useRef(false)
  const [phase, setPhase] = useState<"minting" | "ready" | "error">("minting")
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const hasActiveModalHostPromptRef = useRef(false)
  const [error, setError] = useState("")
  const [desktopAsleep, setDesktopAsleep] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [mediaBlocked, setMediaBlocked] = useState(false)
  const [reloading, setReloading] = useState(false)
  // Whether the frame's document arrived for the `src` on screen. It says
  // the document did — never that the app works: readiness is the mint's,
  // and `load` fires for error documents too.
  const [frameLoaded, setFrameLoaded] = useState(false)
  useEffect(() => {
    if (!src) return
    setFrameLoaded(false)
    const cap = setTimeout(() => setFrameLoaded(true), FRAME_SKELETON_MAX_MS)
    return () => clearTimeout(cap)
  }, [src])
  const [mediaDenied, setMediaDenied] = useState<{
    req: MediaAsk
    issue: DeviceIssue
    retry: boolean
  } | null>(null)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const host = useContext(WindowContext)
  const embeds = usePluginEmbedsOptional()
  const desk = host?.desktop
  const fr = useContext(French)
  const desktopRef = useRef(desk)
  desktopRef.current = desk
  const [grant, setGrant] = useState<DesktopGrant>()
  const { peer, blocked, shown } = useDesktopFrame(frameRef, host, grant, !!launch?.actionId || !!launch?.threadId)
  const capturePeer = useRef(peer)
  capturePeer.current = peer
  const voice = usePluginVoicePermission(identity, tab.pluginId, tab.installId)
  const uiPerm = usePluginUiControlPermission(identity, tab.pluginId, tab.installId)
  const { active } = usePaneNav()
  const mobile = useMobile()
  const frameVisible = desk ? shown : (active || !mobile) && (surface?.kind !== "floating" || surface.visible)
  const voiceBusy = useFrameVoice(frameRef, phase === "ready" ? src : "", isolated, tab.pluginId,
    voice, frameVisible && (!desk || desk.active))
  const frameVisibleRef = useRef(frameVisible)
  frameVisibleRef.current = frameVisible && !blocked
  const frameExpanded = surface?.kind !== "floating" || surface.expanded
  const canReuseMediaGrant = useRef(false)
  canReuseMediaGrant.current = !passive && !isolated && frameVisible && frameExpanded && !blocked
  const paneKind: "primary" | "secondary" | "modal" | "widget" =
    surface?.kind === "modal"
      ? "modal"
      : surface?.kind === "floating"
        ? "widget"
        : frameRef.current?.closest("#ob-main-2")
          ? "secondary"
          : "primary"
  useFrameUiBridge(
    frameRef,
    !desk && !restrictedSurface && phase === "ready" ? src : "",
    isolated,
    tab.pluginId,
    tab.pluginName || tab.title || tab.pluginId,
    restrictedSurface ? { level: false, hasMessagesRead: false } : uiPerm,
    passive || restrictedSurface,
    frameVisible,
    frameExpanded,
    paneKind,
  )
  const tabContextIdRef = useRef<string>("")
  const [mediaAsk, setMediaAsk] = useState<MediaAsk | null>(null)
  const askRef = useRef<MediaAsk | null>(null)
  const askQueue = useRef<MediaAsk[]>([])
  // Session memory per mounted tab: one consent covers repeat requests.
  const decisions = useRef<Map<string, boolean>>(new Map())
  const bridges = useRef(new Map<string, MediaRelay>())
  const retryRef = useRef<MediaAsk | null>(null)
  const captureIds = useRef(new Map<string, MediaAsk>())
  const forgetCapture = (req: MediaAsk, retry = false) => {
    clearTimeout(req.deadline)
    // Release the dictation reservation even if the browser is still waiting.
    req.microphone?.abort()
    if (!retry) req.reply?.close()
    if (captureIds.current.get(req.id) === req) captureIds.current.delete(req.id)
    if (retryRef.current === req) retryRef.current = null
  }
  const geoWatches = useRef<Map<string, number>>(new Map())
  const midiBridges = useRef<Map<string, MIDIAccess>>(new Map())
  const postToFrame = useCallback((msg: Record<string, unknown>) => {
    const target = frameRef.current?.contentWindow
    if (target) sendToFrame(target, msg)
  }, [])
  const appWindow = usePluginWindow(
    tab,
    identity,
    restrictedSurface ? null : launch,
    Boolean(onPaneWidth) && !restrictedSurface,
    restrictedSurface ? noopPost : postToFrame,
  )
  const replyMedia = (req: MediaAsk, message: Record<string, unknown>) => {
    const data = { source: "open-bot-shell", id: req.id, ...message }
    if (req.reply) req.reply.postMessage(data)
    else postToFrame(data)
  }
  const denyPost = (req: MediaAsk, error: string) => {
    if (req.kind === "media") replyMedia(req, { type: "media-denied", error })
    forgetCapture(req)
    if (req.kind === "geo") {
      postToFrame({
        source: "open-bot-shell",
        type: "geo-response",
        id: req.id,
        err: { code: 1, message: error },
      })
      return
    }
    if (req.kind === "midi") {
      postToFrame({
        source: "open-bot-shell",
        type: "midi-denied",
        id: req.id,
        error,
      })
      return
    }
  }
  const releaseBridge = (id: string, reason?: string) => {
    const req = captureIds.current.get(id)
    if (req?.kind === "media") {
      if (reason) denyPost(req, reason)
      else forgetCapture(req)
    }
    const bridge = bridges.current.get(id)
    bridges.current.delete(id)
    bridge?.close()
  }
  const cancelMedia = (req: MediaAsk, reason?: string) => {
    if (captureIds.current.get(req.id) !== req) return
    if (askRef.current === req) advanceAsk()
    else {
      askQueue.current = askQueue.current.filter(item => item !== req)
    }
    if (retryRef.current === req) setMediaDenied(null)
    releaseBridge(req.id, reason)
  }
  const dismissFailure = () => {
    if (retryRef.current) cancelMedia(retryRef.current, "permission denied")
    setMediaDenied(null)
  }
  const stopTab = useRef<(() => void) | null>(null)
  const [tabSharing, setTabSharing] = useState(false)
  useLayoutEffect(() => () => stopTab.current?.(), [launch?.threadId, src])
  const captureEpoch = useRef(0)
  const captureAllowed = (epoch: number) => epoch === captureEpoch.current &&
    (!desktopRef.current || !!(desktopRef.current.interactive && capturePeer.current?.active()))
  // Device consent is an inline bar. A portaled host dialog always owns the
  // interaction, even before the shell's MutationObserver has rerendered.
  const mayApproveDevice = () => captureAllowed(captureEpoch.current) &&
    (!desktopRef.current || !document.querySelector('[role="dialog"][aria-modal="true"],dialog[open]'))
  const canAutoCapture = (req: MediaAsk) => {
    const frame = frameRef.current
    if (!frame || (!desktopRef.current && !req.reply) || !canReuseMediaGrant.current ||
        document.hidden || !mayApproveDevice() || frame.closest("[inert], [hidden]")) return false
    if (frame.isConnected && frame.checkVisibility?.({ visibilityProperty: true }) === false) return false
    const dialogs = document.querySelectorAll('[aria-modal="true"],dialog[open]')
    return !dialogs.length || dialogs[dialogs.length - 1]?.contains(frame)
  }
  const startBridge = async (req: MediaAsk, automatic = false) => {
    const epoch = captureEpoch.current
    const current = () => captureAllowed(epoch) && captureIds.current.get(req.id) === req
    if (!current()) return
    let stream: MediaStream | undefined
    try {
      const devices = navigator.mediaDevices
      if (!devices) throw new Error("device capture needs a secure context — open the dashboard over https or localhost")
      if (req.display && !devices.getDisplayMedia) throw new Error("screen capture is unavailable")
      if (!req.display && req.audio) req.microphone = new AbortController()
      stream = req.display
        ? await devices.getDisplayMedia({ video: req.video || true, audio: req.audio })
        : await coordinatedCapture({ audio: req.audio, video: req.video }, false, req.microphone?.signal)
      if (!current() || (automatic && !canAutoCapture(req))) {
        for (const track of stream.getTracks()) track.stop()
        return cancelMedia(req, "unavailable")
      }
      clearTimeout(req.deadline)
      const send = (message: Record<string, unknown>) => {
        if (!current()) return
        if (automatic && message.type === "media-offer" && !canAutoCapture(req))
          return cancelMedia(req, "unavailable")
        replyMedia(req, message)
      }
      const bridge = new MediaRelay(stream, send, () => {
        if (captureIds.current.get(req.id) !== req) return
        send({ type: "media-ended" })
        releaseBridge(req.id)
      })
      bridges.current.set(req.id, bridge)
      await bridge.offer()
    } catch (caught) {
      if (captureIds.current.get(req.id) !== req) return
      if (stream && !bridges.current.has(req.id)) {
        for (const track of stream.getTracks()) track.stop()
      }
      const issue = captureIssue(caught, !!req.display)
      dismissFailure()
      // Keep a retryable promise pending only for frames with cancellation.
      // Older frames forget the request as soon as they hear media-denied.
      const retry = !stream && !req.display && req.relay === 2 && issue === "permission"
      if (retry) {
        retryRef.current = req
        decisions.current.delete(askKey(req))
      } else {
        releaseBridge(req.id, caught instanceof Error ? caught.message : "device capture failed")
      }
      setMediaDenied({ req, issue, retry })
    }
  }
  const startGeo = (req: MediaAsk) => {
    const epoch = captureEpoch.current
    if (!captureAllowed(epoch)) return
    const opts = req.geoOpts ?? {}
    const deliver = (pos: GeolocationPosition) => {
      if (!captureAllowed(epoch)) return
      if (!req.watch) captureIds.current.delete(req.id)
      postToFrame({
        source: "open-bot-shell",
        type: "geo-response",
        id: req.id,
        pos: {
          coords: {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            altitude: pos.coords.altitude,
            altitudeAccuracy: pos.coords.altitudeAccuracy,
            heading: pos.coords.heading,
            speed: pos.coords.speed,
          },
          timestamp: pos.timestamp,
        },
      })
    }
    const fail = (err: GeolocationPositionError) => {
      if (!captureAllowed(epoch)) return
      if (!req.watch) captureIds.current.delete(req.id)
      postToFrame({
        source: "open-bot-shell",
        type: "geo-response",
        id: req.id,
        err: { code: err.code, message: err.message },
      })
    }
    if (req.watch) {
      geoWatches.current.set(
        req.id,
        navigator.geolocation.watchPosition(deliver, fail, opts),
      )
    } else {
      navigator.geolocation.getCurrentPosition(deliver, fail, opts)
    }
  }
  const askKey = (req: MediaAsk) =>
    req.kind === "geo"
      ? `geo:${!!req.watch}`
      : req.kind === "midi"
        ? `midi:${req.sysex ? 1 : 0}`
        : req.display
          ? `screen:${!!req.audio}`
          : `m:${!!req.audio}:${!!req.video}`
  const startMidi = async (req: MediaAsk) => {
    const epoch = captureEpoch.current
    if (!captureAllowed(epoch)) return
    try {
      const access = await navigator.requestMIDIAccess({ sysex: req.sysex })
      if (!captureAllowed(epoch)) return
      midiBridges.current.set(req.id, access)
      access.onstatechange = () => {
        if (!captureAllowed(epoch) || midiBridges.current.get(req.id) !== access) return
        postToFrame({
          source: "open-bot-shell",
          type: "midi-state",
          id: req.id,
          inputs: [...access.inputs.values()].map(midiPortInfo),
          outputs: [...access.outputs.values()].map(midiPortInfo),
        })
      }
      postToFrame({
        source: "open-bot-shell",
        type: "midi-access",
        id: req.id,
        sysexEnabled: access.sysexEnabled,
        inputs: [...access.inputs.values()].map(midiPortInfo),
        outputs: [...access.outputs.values()].map(midiPortInfo),
      })
    } catch (caught) {
      if (!captureAllowed(epoch)) return
      captureIds.current.delete(req.id)
      postToFrame({
        source: "open-bot-shell",
        type: "midi-denied",
        id: req.id,
        error: caught instanceof Error ? caught.message : "MIDI is unavailable",
      })
    }
  }
  const releaseMidi = (id: string) => {
    const access = midiBridges.current.get(id)
    if (!access) return
    midiBridges.current.delete(id)
    captureIds.current.delete(id)
    access.onstatechange = null
    for (const [, input] of access.inputs) input.onmidimessage = null
  }
  const decide = (req: MediaAsk) => {
    if (captureIds.current.has(req.id)) return
    if (!mayApproveDevice()) return denyPost(req, "unavailable")
    if (captureIds.current.size >= 8 || req.id.length > 128) return denyPost(req, "busy")
    setMediaBlocked(false)
    captureIds.current.set(req.id, req)
    if (req.kind === "media") {
      const timeout = req.relay === 2 ? 120_000 : 12_000
      req.deadline = setTimeout(() => cancelMedia(req, "device request expired"), timeout)
      if (req.relay === 2) replyMedia(req, { type: "media-pending" })
    }
    reviewAsk(req)
  }
  const advanceAsk = () => {
    askRef.current = null
    setMediaAsk(null)
    // A choice made while a request was queued can settle it immediately.
    while (!askRef.current && askQueue.current.length) reviewAsk(askQueue.current.shift()!)
  }
  const reviewAsk = (req: MediaAsk) => {
    // The browser's screen picker needs a new user activation every time.
    const prior = decisions.current.get(askKey(req))
    if (prior === false) return denyPost(req, "user denied")
    if (prior === true && !req.display) {
      if (req.kind !== "media") return applyDecision(req, true)
      if (canAutoCapture(req)) return void startBridge(req, true)
    }
    if (askRef.current) {
      if (desktopRef.current) return denyPost(req, "busy")
      askQueue.current.push(req)
      return
    }
    askRef.current = req
    // Reserve the prompt slot during the lookup so cancellation, ordering and
    // Desktop's single-request limit also apply while the browser responds.
    if (req.kind !== "media" || req.display || !canAutoCapture(req)) {
      setMediaAsk(req)
      return
    }
    void browserAllowsCapture(req).then((granted) => {
      if (askRef.current !== req || captureIds.current.get(req.id) !== req) return
      if (!granted || !canAutoCapture(req)) {
        setMediaAsk(req)
        return
      }
      void startBridge(req, true)
      advanceAsk()
    })
  }
  const resolveAsk = (allow: boolean) => {
    const req = askRef.current
    if (!req) return
    decisions.current.set(askKey(req), allow)
    applyDecision(req, allow)
    advanceAsk()
  }
  const applyDecision = (req: MediaAsk, allow: boolean) => {
    if (!allow) {
      denyPost(req, "user denied")
      return
    }
    if (req.kind === "geo") startGeo(req)
    else if (req.kind === "midi") void startMidi(req)
    else void startBridge(req)
  }
  const resetDevices = () => {
    stopTab.current?.()
    captureEpoch.current++
    // Settle outstanding browser prompts immediately. Their callbacks may
    // arrive after the window becomes interactive again.
    for (const req of captureIds.current.values()) denyPost(req, "cancelled")
    decisions.current.clear()
    for (const id of [...bridges.current.keys()]) releaseBridge(id)
    for (const id of [...midiBridges.current.keys()]) releaseMidi(id)
    for (const id of geoWatches.current.values()) navigator.geolocation.clearWatch(id)
    geoWatches.current.clear()
    askRef.current = null
    askQueue.current = []
    setMediaAsk(null)
    setMediaDenied(null)
  }
  const suspended = !!desk && !(shown && desk.active && desk.interactive)
  // biome-ignore lint/correctness/useExhaustiveDependencies: resetDevices reads refs only
  useLayoutEffect(() => {
    if (suspended) resetDevices()
  }, [suspended])
  // biome-ignore lint/correctness/useExhaustiveDependencies: nonce is the retry trigger for a failed frame mint
  useEffect(() => {
    let alive = true
    let current = ""
    let readOnly = false
    let handle = ""
    // #27: one stable, non-secret id per mounted tab, sent on every mint
    // (first, keep-alive remint, retry) so the framed page can tell a
    // remounted self from a different tab. Never an auth credential.
    if (!tabContextIdRef.current) {
      tabContextIdRef.current =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }
    // The launch rides the frame URL: the plugin's page server reads the
    // conversation off its first request, and the bridge seeds
    // `openbot.context` from it before the shell says anything.
    const withLaunch = (frameUrl: string) => {
      if (restrictedSurface) {
        return pluginFrameQuery(
          frameUrl,
          pluginFrameContext(
            tab.pluginId,
            launchRef.current?.params
              ? { actionId: null, threadId: null, path: null, params: launchRef.current.params }
              : null,
            undefined,
          ),
        )
      }
      return pluginFrameQuery(
        frameUrl,
        pluginFrameContext(
          tab.pluginId,
          launchRef.current,
          launchRef.current?.threadId
            ? threadInfo(launchRef.current.threadId)
            : undefined,
        ),
      )
    }
    const mint = async () => {
      const generation = desk ? desktopMintGeneration() : null
      if (desk && generation === null) throw new Error("Desktop session interrupted. Retry this app.")
      if (desk && (!identity || !tab.installId || !desk.revision ||
          tab.frameRevision !== desk.revision || typeof host?.windowId !== "string" || passive || surface))
        throw new Error("Desktop app binding unavailable")
      const curSurface = surfaceRef.current
      const hostSurface =
        curSurface?.kind === "embed" ||
        curSurface?.kind === "dashboard-modal" ||
        curSurface?.kind === "declared-modal"
          ? curSurface.kind
          : undefined
      const embedSlot = curSurface?.kind === "embed" ? curSurface.slot : undefined
      const frameSurface =
        curSurface?.kind === "modal" || curSurface?.kind === "floating"
          ? curSurface.kind
          : undefined
      const effectivePassive = hostSurface === "embed" ? true : passive
      const staticFrame = !desk && !effectivePassive && !surface && !launchRef.current &&
        (tab.path ?? "/") === "/" && tab.installId && tab.frameRevision
        ? { version: 1, installId: tab.installId, frameRevision: tab.frameRevision, tabId: tab.tabId }
        : undefined
      return api<{ frameUrl: string; isolated?: boolean; passive?: boolean; desktop?: DesktopGrant; staticFrame?: number }>("/api/pages/frame", {
        method: "POST",
        body: JSON.stringify({
          pluginId: tab.pluginId,
          path: tab.path ?? "/",
          tabContextId: tabContextIdRef.current,
          staticFrame,
          ...(desk && { desktop: {
            version: 1, installId: tab.installId, frameRevision: desk.revision, tabId: tab.tabId,
          } }),
          ...(hostSurface ? { hostSurface } : {}),
          ...(embedSlot ? { embedSlot } : {}),
          ...(frameSurface ? { frameSurface } : {}),
          passive: effectivePassive,
        }),
      }).then((body) => {
        if (!alive) {
          if (body.desktop?.handle) retireFrame(body.desktop.handle)
          return
        }
        if (desk) {
          const binding = body.desktop
          if (generation !== desktopMintGeneration()) {
            if (binding?.handle) retireFrame(binding.handle)
            throw new Error("Desktop session interrupted. Retry this app.")
          }
          if (binding?.version !== 1 || binding.frameRevision !== desk.revision ||
              !binding.handle || !binding.proof || !Number.isFinite(binding.expiresAt) ||
              binding.expiresAt <= Date.now()) {
            if (binding?.handle) retireFrame(binding.handle)
            throw new Error("Desktop frames unavailable. Open this app in Classic.")
          }
          handle = binding.handle
          setGrant(binding)
        }
        // Older controls silently ignore unknown flags and mint active grants.
        if (effectivePassive && body.passive !== true) throw new Error("Passive frames unavailable")
        if (body.staticFrame !== undefined && (body.staticFrame !== 1 || !staticFrame || body.isolated ||
            !/^\/api\/pages\/_frame\/[a-zA-Z0-9_-]{43}\/$/.test(body.frameUrl)))
          throw new Error("Static plugin frame unavailable")
        readOnly = body.staticFrame === 1
        current = readOnly ? body.frameUrl : withLaunch(body.frameUrl)
        setDocumentFrame({
          url: current,
          staticRevision: readOnly && staticFrame ? staticFrame.frameRevision : "",
          staticTab: readOnly ? tab.tabId : "",
        })
        setIsolated(!desk && !restrictedSurface && Boolean(body.isolated))
        setDesktopAsleep(false)
        setPhase("ready")
        setError("")
        setReconnecting(false)
        setMediaBlocked(false)
        resetDevices()
      })
    }
    // First mint (or an explicit retry) blocks the pane on a skeleton. A
    // keep-alive remint failure keeps the last frame on screen and only
    // raises a soft note — never blank a working app.
    const run = (soft: boolean) => {
      if (!soft) {
        setPhase((prev) => (prev === "ready" ? prev : "minting"))
        setError("")
      }
      return mint().catch((caught) => {
        if (!alive) return
        const isAsleep =
          caught instanceof ApiHttpError &&
          caught.status === 503 &&
          (caught.body?.error === "desktop_asleep" ||
            caught.body?.code === "desktop_asleep" ||
            /asleep/i.test(caught.message))
        const message =
          caught instanceof Error
            ? caught.message
            : (fr ? "Le serveur de l’application n’a pas répondu" : "the app server did not answer")
        if (soft && current) {
          setReconnecting(true)
          return
        }
        resetDevices()
        setDesktopAsleep(isAsleep)
        setPhase("error")
        setError(message)
        desktopRef.current?.onError?.()
      })
    }
    void run(false)
    if (desk) return () => {
      alive = false
      if (handle) retireFrame(handle)
    }
    const check = () => {
      if (!current || document.visibilityState !== "visible") return
      fetch(current, {
        method: "HEAD",
        redirect: "error",
        cache: "no-store",
        credentials: "include",
      })
        .then((res) => {
          if (!alive) return
          const build = res.headers.get("x-open-bot-build")
          if (build && !passive && !surface && !isDesk(window.location.pathname)) {
            const seen = sessionStorage.getItem(UI_BUILD_KEY)
            if (!seen) {
              sessionStorage.setItem(UI_BUILD_KEY, build)
            } else if (seen !== build) {
              const busy =
                voiceBusy.current ||
                isUiControlBusy() ||
                askRef.current !== null ||
                askQueue.current.length > 0 ||
                captureIds.current.size > 0 ||
                midiBridges.current.size > 0 ||
                geoWatches.current.size > 0
              if (!busy) {
                sessionStorage.setItem(UI_BUILD_KEY, build)
                setReloading(true)
                setTimeout(() => { if (!isDesk(window.location.pathname)) window.location.reload() }, 1500)
                return
              }
            }
          }
          if (!frameProbeNeedsRemint(res.status)) return
          void run(!readOnly)
        })
        .catch(() => {})
    }
    const timer = setInterval(check, APP_TAB_KEEPALIVE_MS)
    const onVisibility = () => {
      if (document.visibilityState === "visible") check()
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      alive = false
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [tab.pluginId, tab.path, nonce, passive])
  // ---- window.openbot: what the page asks its host for ---------------------
  // The conversation the pane follows: its id is in the pane's URL; what
  // is known about it (title, persona) comes from the chat's own list and
  // is kept current while the pane is open.
  const launchRef = useRef<PluginPanelLaunch | null>(launch)
  launchRef.current = launch
  const handoffHost = useContext(Handoff)
  const vaultCreateSlugs = usePluginVaultCreateSlugs(
    identity,
    tab.pluginId,
    tab.installId,
  )
  const hasVaultRequest = !passive && !restrictedSurface && vaultCreateSlugs.length > 0
  const uiControlLevel =
    !desk && !passive && !restrictedSurface && frameVisible && frameExpanded ? uiPerm.level : false
  const allowDashboardFrame =
    !passive &&
    frameVisible &&
    frameExpanded &&
    !restrictedSurface &&
    surface?.kind !== "modal"
  const dashboardCaps = useDashboardFrame(
    frameRef,
    phase === "ready" && !restrictedSurface && surface?.kind !== "modal" ? src : "",
    isolated,
    tab,
    identity,
    allowDashboardFrame,
    peer,
    host?.windowId,
  )
  const dashboardKey = dashboardCaps.join(",")
  const bridgeHost = useRef({ tab, identity, host, embeds, handoffHost, voice, hasVaultRequest, uiControlLevel, peer, dashboardCaps })
  bridgeHost.current = { tab, identity, host, embeds, handoffHost, voice, hasVaultRequest, uiControlLevel, peer, dashboardCaps }
  const followedThread = restrictedSurface ? "" : launch?.threadId || ""
  const theme = useContext(FrameTheme)
  const themeRef = useRef(theme)
  const postTheme = useCallback(() => {
    if (themeRef.current)
      postToFrame({
        source: "open-bot-shell",
        type: "ob-theme",
        ...themeRef.current,
      })
  }, [postToFrame])
  useEffect(() => {
    themeRef.current = theme
    postTheme()
  }, [theme, postTheme])
  const readyFrame = useRef<Window | null>(null)
  const surfaceRef = useRef(surface)
  surfaceRef.current = surface
  const surfaceCalls = useRef(new AbortController())
  useEffect(() => {
    readyFrame.current = null
    if (!src) return
    const controller = new AbortController()
    surfaceCalls.current = controller
    return () => {
      readyFrame.current = null
      controller.abort()
    }
  }, [src])
  const postFloating = useCallback(() => {
    const current = surfaceRef.current
    if (current?.kind === "floating") postToFrame({
      source: "open-bot-shell", type: "ob-floating", expanded: current.expanded, visible: current.visible,
    })
  }, [postToFrame])
  const floating = surface?.kind === "floating" ? surface : undefined
  useEffect(() => {
    if (readyFrame.current && floating?.expanded !== undefined && floating.visible !== undefined) postFloating()
  }, [floating?.expanded, floating?.visible, postFloating])
  const postCapabilities = useCallback(() => {
    if (!readyFrame.current || readyFrame.current !== frameRef.current?.contentWindow) return
    const { tab, identity, host, embeds: liveEmbeds, handoffHost } = bridgeHost.current
    const currentSurface = surfaceRef.current
    if (isRestrictedSurface(currentSurface)) {
      const capabilities: string[] = ["packDb"]
      if (identity && tab.installId && tab.pluginId) {
        capabilities.push("storage", "storage.get", "storage.set", "storage.remove", "storage.keys")
        if (currentSurface?.kind === "declared-modal") {
          capabilities.push("modal", "modal.getData", "modal.submit", "modal.close")
        }
        if (currentSurface?.kind === "dashboard-modal") {
          if (!passive) {
            capabilities.push("apps", "apps.list", "ai")
          }
        }
      }
      postToFrame({ source: "open-bot-shell", type: "ob-capabilities", capabilities })
      return
    }
    const thread = launchRef.current?.threadId
    const capabilities: string[] = host?.desktop ? [] : ["modal", "modal.open", "user", "user.presence", "presence", "fab", "fab.update", "fab.hide", "fab.show", "fab.reset"]
    if (currentSurface?.kind === "modal") capabilities.push("modal.getData", "modal.submit", "modal.close")
    if (currentSurface?.kind === "floating") capabilities.push("floating", "floating.expand", "floating.collapse",
      "floating.resize", "floating.hide", "floating.onExpand", "floating.onCollapse", "floating.onVisibilityChange")
    if (identity && tab.installId && tab.pluginId) {
      if (tab.desktopShare && tab.frameRevision && thread && !passive && !currentSurface)
        capabilities.push("desktop", "desktop.share")
      capabilities.push(...bridgeHost.current.dashboardCaps)
      if (bridgeHost.current.voice) capabilities.push("voice", "voice.availability", "voice.start")
      if (bridgeHost.current.uiControlLevel) {
        capabilities.push("ui", "ui.state", "ui.read", "ui.wait")
        if (bridgeHost.current.uiControlLevel === "act") {
          capabilities.push("ui.navigate", "ui.click", "ui.type", "ui.select", "ui.scroll", "ui.key", "ui.release")
        }
      }
      if (bridgeHost.current.hasVaultRequest) capabilities.push("vault", "vault.request")
      capabilities.push("apps", "apps.request", "apps.handle", "apps.intents.v2", "apps.listIntents")
      if (!passive) {
        capabilities.push("apps.list")
        if (host) {
          capabilities.push("apps.open")
          if (liveEmbeds?.openModal && currentSurface?.kind !== "modal") {
            capabilities.push("apps.open.modal")
          }
        }
        if (currentSurface?.kind !== "modal") {
          capabilities.push("apps.embed", "apps.render")
        }
      }
      capabilities.push("storage", "storage.get", "storage.set", "storage.remove", "storage.keys")
      if (host) {
        capabilities.push("window.open", "window.focus", "window.save", "window.restore")
        if (host.desktop) {
          capabilities.push("window.minimize", "window.setDirty", "window.setTitle",
            "window.close", "pane.close", "pane.navigate")
          if (!mobile) capabilities.push("window.snap")
        }
        if (host.maximize) capabilities.push("window.maximize")
        if (tab.statusCommands?.length) capabilities.push("window.status")
      }
    }
    if (onCloseRef.current) capabilities.push("window.close", "pane.close")
    if (onNavigateRef.current && !host?.desktop) capabilities.push("pane.navigate")
    if (onPaneWidthRef.current) capabilities.push("pane.setWidth")
    if (capabilities.some(name => name.startsWith("pane."))) capabilities.push("pane")
    if (imageScopeRef.current) capabilities.push("images", "images.list", "images.read", "images.onChange")
    const action = launchRef.current?.actionId
    if (thread && action && tab.agentActions?.includes(action) && handoffHost?.chat(thread))
      capabilities.push("agent", "agent.request")
    const resources = ["pickFile", "pickFolder", "share"].filter(name => tab.resources?.includes(name))
    if (resources.includes("share")) resources.push("drag")
    if (resources.length) capabilities.push("resources", ...resources.map(name => `resources.${name}`))
    if (!passive) capabilities.push("ai")
    capabilities.push("packDb")
    postToFrame({ source: "open-bot-shell", type: "ob-capabilities", capabilities })
  }, [postToFrame, mobile, passive])
  // biome-ignore lint/correctness/useExhaustiveDependencies: republish when permissions read through bridgeHost.current change
  useEffect(postCapabilities, [postCapabilities, voice, hasVaultRequest, uiControlLevel, dashboardKey, Boolean(embeds?.openModal)])
  const postContext = useCallback(() => {
    const effectiveLaunch = restrictedSurface
      ? surfaceRef.current?.kind === "dashboard-modal" && launchRef.current?.params
        ? { actionId: null, threadId: null, path: null, params: launchRef.current.params }
        : null
      : launchRef.current
    const context = pluginFrameContext(
      tab.pluginId,
      effectiveLaunch,
      followedThread ? threadInfo(followedThread) : undefined,
    )
    postCapabilities()
    postToFrame({ source: "open-bot-shell", type: "ob-context", context })
  }, [postToFrame, tab.pluginId, followedThread, postCapabilities, restrictedSurface])
  const paramsKey = launch?.params ? JSON.stringify(launch.params) : ""
  const prevParamsKeyRef = useRef(paramsKey)
  useEffect(() => {
    const paramsChanged = prevParamsKeyRef.current !== paramsKey
    prevParamsKeyRef.current = paramsKey
    if (!launch || (launch.threadId === null && !paramsKey && !paramsChanged)) {
      if (paramsChanged) postContext()
      return
    }
    postContext()
    if (!restrictedSurface && launch.threadId !== null) return subscribeThreadInfo(postContext)
  }, [launch, paramsKey, postContext, restrictedSurface])
  // Send updated conversation context before any one-shot input for it.
  const activeSrc = blocked ? "" : src
  const review = usePluginHandoff(tab, restrictedSurface ? null : launch, frameRef, restrictedSurface ? "" : activeSrc, peer)
  const intentReview = usePluginIntents(tab, identity, frameRef, phase === "ready" && !restrictedSurface ? activeSrc : "", Boolean(onPaneWidth), peer)
  const appChooser = usePluginAppBridge(
    tab,
    identity,
    frameRef,
    phase === "ready" && (!restrictedSurface || surface?.kind === "dashboard-modal") ? activeSrc : "",
    passive,
    frameVisible,
    theme?.mode ?? null,
    Boolean(onPaneWidth) && !restrictedSurface,
    Boolean(surface),
    readyFrame,
    peer,
    surface?.kind === "dashboard-modal",
  )
  const vaultDialog = usePluginVaultDialog(tab, identity, frameRef, phase === "ready" && !restrictedSurface && (!desk || (shown && desk.active)) ? activeSrc : "", isolated, passive, peer)
  useResourceFrame(tab, frameRef, restrictedSurface ? "" : activeSrc, peer)
  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onPaneWidthRef = useRef(onPaneWidth)
  onPaneWidthRef.current = onPaneWidth

  // The plugin's database: one client per account and plugin, kept while
  // this frame is mounted. Its changes reach the page; the control plane's
  // word (and a periodic pull) keep the browser's copy current.
  const dbRef = useRef<PluginDbClient | null>(null)
  const hasDatabase = Boolean(tab.hasDatabase) && identity !== "" && (!desk || (!!grant && !blocked))
  const dbHandle = grant?.handle
  const polling = !desk || shown
  const pollingRef = useRef(polling)
  pollingRef.current = polling
  const [hasPackDbWatch, setHasPackDbWatch] = useState(false)
  const imageScope = followedThread && launch?.actionId && tab.imageActions?.includes(launch.actionId)
    ? new URLSearchParams({plugin:tab.pluginId, tab:tab.tabId, action:launch.actionId, thread:followedThread}).toString()
    : ""
  const imageScopeRef = useRef(imageScope)
  imageScopeRef.current = imageScope
  const { subscribe, reconnects } = useEventStream(hasDatabase || !!imageScope || hasPackDbWatch)
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh images after missed events on reconnect
  useEffect(() => {
    if (!imageScope || !polling) return
    let version = 0
    let previous: string | undefined
    const refresh = async () => {
      const current = ++version
      try {
        const { peer } = bridgeHost.current
        const handle = peer?.handle()
        if (peer && !handle) return
        const res = await fetch(`/api/plugin-thread-images?${imageScope}`, {
          headers: handle ? { "x-open-bot-desktop-handle": handle } : {},
        })
        if (!res.ok) return
        const snapshot = await res.text()
        if (current !== version || imageScope !== imageScopeRef.current) return
        if (snapshot !== previous) postToFrame({source:"open-bot-shell",type:"images-changed"})
        previous = snapshot
      } catch { /* reconnect refreshes the snapshot */ }
    }
    void refresh()
    const stop = subscribe(event => { if (event.type === "media.changed") void refresh() })
    return () => { version++; stop() }
  }, [imageScope, subscribe, reconnects, postToFrame, polling, dbHandle])
  useEffect(() => {
    if (!hasDatabase) return
    const client = acquirePluginDb({ pluginId: tab.pluginId, identity })
    dbRef.current = client
    void client.ready(dbHandle).catch(() => {})
    const offChange = client.onChange((seq, detail) =>
      postToFrame({
        source: "open-bot-shell",
        type: "db-changed",
        seq,
        tables: detail.tables,
        ...(detail.source ? { changeSource: detail.source } : {}),
      }),
    )
    const timer = setInterval(() => {
      if (pollingRef.current && document.visibilityState === "visible")
        void client.sync(dbHandle).catch(() => {})
    }, PLUGIN_DB_POLL_MS)
    return () => {
      clearInterval(timer)
      offChange()
      dbRef.current = null
      releasePluginDb(client)
    }
  }, [hasDatabase, tab.pluginId, identity, postToFrame, dbHandle])
  useEffect(() => {
    if (!polling || (!hasDatabase && !hasPackDbWatch)) return
    const canNotify = dbHandle ? packEventFilter(tab.pluginId, dbHandle) : undefined
    let stopped = false
    const unsubscribe = subscribe((event) => {
      if (["plugins.changed", "packs.changed", "team.changed"].includes(event.type ?? "")) {
        void dbRef.current?.sync(dbHandle).catch(() => {})
        return
      }
      if (event.type === "pack-db.changed" && hasPackDbWatch) {
        const changed = event.properties as
          | {
              packId?: string
              dbId?: string
              seq?: number
              tables?: string[]
              actor?: string
              source?: string
              at?: number
            }
          | undefined
        if (changed?.packId && changed?.dbId) {
          const deliver = () => postToFrame({
            source: "open-bot-shell",
            type: "pack-db-changed",
            packId: changed.packId,
            dbId: changed.dbId,
            seq: changed.seq,
            tables: Array.isArray(changed.tables) ? changed.tables : [],
            ...(changed.actor ? { actor: changed.actor } : {}),
            ...(changed.source ? { changeSource: changed.source } : {}),
            ...(typeof changed.at === "number" ? { at: changed.at } : {}),
          })
          if (!desktopRef.current) deliver()
          else if (canNotify) void canNotify(changed.packId, changed.dbId).then((allowed) => {
            const { peer } = bridgeHost.current
            if (allowed && !stopped && peer?.shown() && peer.handle() === dbHandle) deliver()
          })
        }
        return
      }
      if (event.type !== "plugin-db.changed" || !hasDatabase) return
      const changed = event.properties as { pluginId?: string } | undefined
      if (changed?.pluginId === tab.pluginId)
        void dbRef.current?.sync(dbHandle).catch(() => {})
    })
    return () => {
      stopped = true
      unsubscribe()
    }
  }, [subscribe, hasDatabase, hasPackDbWatch, tab.pluginId, postToFrame, polling, dbHandle])
  // A stream that came back may have missed a change while it was down.
  useEffect(() => {
    if (polling && (reconnects > 0 || desktopRef.current)) void dbRef.current?.sync(dbHandle).catch(() => {})
  }, [reconnects, polling, dbHandle])

  const answerBridge = (data: FrameInbound, event: MessageEvent) => {
    // These reach the dashboard's own APIs (the database, the split): only
    // this tab's own frame may ask — not another frame on the page posing
    // with the same source tag.
    if (!event.source || event.source !== frameRef.current?.contentWindow) return
    const { tab, identity, host, peer } = bridgeHost.current
    const handle = peer?.handle()
    if (host?.desktop && !handle) return
    const currentSurface = surfaceRef.current
    const isRestricted = isRestrictedSurface(currentSurface)
    const thread = isRestricted ? null : launchRef.current?.threadId || null
    const id = typeof data.id === "string" && data.id.length <= 128 ? data.id : ""
    const recipient = event.source as Window
    const reply = (value: unknown) =>
      sendToFrame(recipient, { source: "open-bot-shell", id, ok: true, value })
    const refuse = (error: unknown) =>
      sendToFrame(recipient, {
        source: "open-bot-shell",
        id,
        ok: false,
        error: bridgeRefusal(error),
      })
    if (data.type === "ob-ready") {
      readyFrame.current = null
      if (!isRestricted) appWindow.announce()
      postTheme()
      postContext()
      readyFrame.current = frameRef.current?.contentWindow ?? null
      postFloating()
      postCapabilities()
      return
    }
    if (data.type === "pack-db-watch") {
      setHasPackDbWatch(data.active === true)
      return
    }
    if (!id) return
    if (data.type === "ai-request") {
      if (
        passive ||
        currentSurface?.kind === "embed" ||
        currentSurface?.kind === "declared-modal" ||
        document.hidden ||
        !identity ||
        !tab.installId ||
        !frameVisible ||
        (host?.desktop && !peer?.active())
      ) {
        refuse(new Error("AI requires an active plugin window"))
        return
      }
      const op = data.op
      if (!op || !["models","usage","chat/completions","responses","embeddings","images/generations","videos/generations","models3d/generations"].includes(op) || data.opts?.stream) {
        refuse(new Error("Invalid AI operation"))
        return
      }
      const {signal}=surfaceCalls.current
      const current=()=>!signal.aborted && event.source===frameRef.current?.contentWindow
      const get=op==="models" || op==="usage"
      void fetch("/api/ai/v1/"+op, {
        method:get?"GET":"POST", cache:"no-store", signal,
        headers:{"content-type":"application/json","x-open-bot-plugin-id":tab.pluginId,
          ...(handle && {"x-open-bot-desktop-handle":handle})},
        body:get?undefined:JSON.stringify(data.opts??{}),
      }).then(async res=>{
        if(!res.ok) throw new Error("AI request failed. Check Config → Providers.")
        return res.json()
      }).then(value=>{if(current())reply(value)},error=>{if(current())refuse(error)})
      return
    }
    if (data.type === "pack-db-list" || data.type === "pack-db-query" || data.type === "pack-db-write") {
      const headers: Record<string, string> = {
        "x-open-bot-plugin-id": tab.pluginId,
        ...(handle && { "x-open-bot-desktop-handle": handle }),
      }
      const runPackDb = async () => {
        if (data.type === "pack-db-list") {
          const res = await fetch("/api/pack-db", { cache: "no-store", headers })
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
          if (!res.ok) throw new PluginDbRequestError(res.status, body)
          return Array.isArray(body.databases) ? body.databases : []
        }
        const packId = typeof data.packId === "string" ? data.packId : ""
        const dbId = typeof data.dbId === "string" ? data.dbId : ""
        if (!packId || !dbId || [packId, dbId].some(id => id === "." || id === "..")) {
          throw new PluginDbError("plugin_db_request", "packId and dbId are required")
        }
        const base = `/api/pack-db/${encodeURIComponent(packId)}/${encodeURIComponent(dbId)}`
        if (data.type === "pack-db-query") {
          const limit = Number(data.limit)
          const res = await fetch(`${base}/query`, {
            method: "POST",
            cache: "no-store",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({
              sql: String(data.sql ?? ""),
              params: Array.isArray(data.params) ? data.params : [],
              ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
            }),
          })
          const body = (await res.json().catch(() => ({}))) as {
            columns?: string[]
            rows?: unknown[][]
            error?: string
            code?: string
          }
          if (!res.ok) throw new PluginDbRequestError(res.status, body as Record<string, unknown>)
          const cols = Array.isArray(body.columns) ? body.columns : []
          const rows = Array.isArray(body.rows) ? body.rows : []
          return rows.map((row) => {
            const obj: Record<string, unknown> = {}
            for (let i = 0; i < cols.length; i++) obj[cols[i]] = row[i]
            return obj
          })
        }
        const res = await fetch(`${base}/exec`, {
          method: "POST",
          cache: "no-store",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            stmts: Array.isArray(data.stmts) ? data.stmts : [],
            ...(typeof data.writeSource === "string" ? { source: data.writeSource } : {}),
          }),
        })
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
        if (!res.ok) throw new PluginDbRequestError(res.status, body)
        return body
      }
      void runPackDb().then(reply, refuse)
      return
    }
    if (data.type === "ob-surface") {
      const { signal } = surfaceCalls.current
      const current = () => !signal.aborted && event.source === frameRef.current?.contentWindow
      void surfaceRequest(tab.pluginId, surfaceRef.current, data, signal).then(
        value => { if (current()) reply(value) },
        error => {
          if (current()) refuse(error instanceof PluginDbError ? error : new PluginDbError(
            "interaction_failed", error instanceof Error ? error.message : "Interaction failed",
          ))
        },
      )
      return
    }
    if (data.type?.startsWith("storage-")) {
      try {
        reply(pluginStorage({
          identity, pluginId: tab.pluginId, installId: tab.installId,
          thread, windowId: host?.windowId,
          desktop: host?.desktop && { revision: host.desktop.revision, tab: tab.tabId },
        }, data))
      } catch (error) {
        refuse(error)
      }
      return
    }
    if (data.type === "images-list" || data.type === "images-read") {
      const denied = new PluginDbError("images_unavailable", "Thread image access unavailable")
      if (isRestricted) return refuse(denied)
      const scope = imageScopeRef.current
      const read = data.type === "images-read"
      if (!scope || (read && typeof data.item !== "string")) return refuse(denied)
      const query = new URLSearchParams(scope)
      if (read) query.set("item", String(data.item))
      void fetch(`/api/plugin-thread-images?${query}`, {
        headers: handle ? { "x-open-bot-desktop-handle": handle } : {},
      }).then(async res => {
        if (!res.ok) throw denied
        const value = read ? await res.blob() : await res.json()
        if (scope !== imageScopeRef.current || event.source !== frameRef.current?.contentWindow) throw denied
        reply(value)
      }).catch(refuse)
      return
    }
    if (isRestricted && data.type?.startsWith("pane-")) {
      refuse(new PluginDbError("pane_refused", "Window controls unavailable in this surface"))
      return
    }
    if (host?.desktop && (data.type === "pane-close" || data.type === "pane-navigate")) {
      const path = typeof data.path === "string" && pluginPathShape(data.path)
      if (!host.desktop.interactive || (data.type === "pane-navigate" && !path))
        return refuse(new PluginDbError("pane_refused", "Window unavailable"))
      const result = data.type === "pane-close" ? host.desktop.close() : host.desktop.navigate(path || "/")
      const finish = (ok: boolean) => ok ? reply(true) :
        refuse(new PluginDbError("cancelled", "Window change cancelled"))
      // For a synchronous guard send the receipt in the same turn, before
      // React commits the host close and disposes this document's port.
      if (typeof result === "boolean") finish(result)
      else void result.then(finish, refuse)
      return
    }
    if (data.type === "pane-navigate") {
      const path = pluginPathShape(String(data.path ?? ""))
      if (!path || !onNavigateRef.current) {
        refuse(new PluginDbError("pane_refused", "not a path of this plugin"))
        return
      }
      onNavigateRef.current(path)
      reply(true)
      return
    }
    if (data.type === "pane-close") {
      if (!onCloseRef.current) {
        refuse(new PluginDbError("pane_refused", "this page is not in a pane"))
        return
      }
      onCloseRef.current()
      reply(true)
      return
    }
    if (data.type === "pane-width") {
      const share = Number(data.width)
      if (!(share >= 0.25 && share <= 0.75) || !onPaneWidthRef.current) {
        refuse(
          new PluginDbError("pane_refused", "a share is between 0.25 and 0.75"),
        )
        return
      }
      onPaneWidthRef.current(share)
      reply(true)
      return
    }
    if (data.type?.startsWith("pane-")) {
      try { reply(appWindow.handle(data)) }
      catch (error) { refuse(new PluginDbError("pane_refused",error instanceof Error ? error.message : "Window unavailable")) }
      return
    }
    const client = dbRef.current
    if (data.type === "db-status") {
      if (!client) {
        refuse(
          new PluginDbError(
            "plugin_db_unavailable",
            "this plugin declares no database",
          ),
        )
        return
      }
      reply({ status: client.status })
      return
    }
    if (!client) {
      refuse(
        new PluginDbError(
          "plugin_db_unavailable",
          "this plugin declares no database",
        ),
      )
      return
    }
    const params = Array.isArray(data.params) ? data.params : []
    const limit = Number(data.limit)
    const run =
      data.type === "db-query"
        ? client.query(
            String(data.sql ?? ""),
            params,
            Number.isFinite(limit) && limit > 0 ? limit : undefined,
            handle,
          )
        : data.type === "db-write"
          ? client.write(
              Array.isArray(data.stmts) ? (data.stmts as never) : [],
              typeof data.writeSource === "string"
                ? { source: data.writeSource }
                : undefined,
              handle,
            )
          : data.type === "db-sync"
            ? client.sync(handle)
            : null
    if (!run) return
    void run.then(reply, refuse)
  }
  // Frame messages: consent asks, WebRTC answers, releases, and the shim's
  // blocked notice (see FRAME_STORAGE_SHIM in control's preview.ts).
  // biome-ignore lint/correctness/useExhaustiveDependencies: the handlers read refs and stable setters only; the listener binds once per mount
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as FrameInbound | null
      if (!data || data.source !== "open-bot-frame" || typeof data.type !== "string") return
      if (!event.source || event.source !== frameRef.current?.contentWindow) return
      if (data.type === "ob-modal-escape") {
        if (phaseRef.current !== "ready" || hasActiveModalHostPromptRef.current) {
          return
        }
        const cur = surfaceRef.current
        const curSrc = srcRef.current
        if (!curSrc) return
        let grantPrefix = ""
        let expectedOrigin = "null"
        try {
          const url = new URL(curSrc, window.location.href)
          grantPrefix = url.pathname.split("/")[4]?.slice(0, 20) ?? ""
          if (cur?.kind === "modal" && isolatedRef.current) {
            expectedOrigin = url.origin
          }
        } catch {
          return
        }
        if (!grantPrefix || data.frame !== grantPrefix) return
        if (
          cur?.kind === "dashboard-modal" ||
          (cur?.kind === "embed" && cur.slot === "modal-embed")
        ) {
          if (event.origin !== "null") return
          cur.onEscape?.()
          return
        }
        if (cur?.kind === "modal") {
          if (event.origin !== expectedOrigin) return
          cur.onEscape?.()
        }
        return
      }
      if (
        data.type === "ai-request" ||
        data.type === "ob-surface" ||
        data.type === "ob-ready" ||
        data.type.startsWith("storage-") ||
        data.type?.startsWith("images-") ||
        data.type?.startsWith("db-") ||
        data.type?.startsWith("pack-db-") ||
        data.type?.startsWith("pane-")
      ) {
        answerBridge(data, event)
        return
      }
      if (isRestrictedSurface(surfaceRef.current)) {
        for (const port of event.ports ?? []) port.close()
        if (data.type === "clip-write" && data.id) {
          postToFrame({
            source: "open-bot-shell",
            type: "clip-result",
            id: String(data.id),
            err: "clipboard unavailable",
          })
        }
        return
      }
      if (data.type === "desktop-share") {
        const { tab, identity, peer } = bridgeHost.current
        const frame = frameRef.current!
        const url = new URL(frame.src, location.href)
        const token = url.pathname.split("/")[4]
        const thread = launchRef.current?.threadId
        const port = event.ports?.[0]
        const epoch = captureEpoch.current
        const handle = peer?.handle()
        const src = srcRef.current
        const current = () => !!thread && launchRef.current?.threadId === thread &&
          frame === frameRef.current && src === srcRef.current && phaseRef.current === "ready" &&
          !surfaceRef.current && captureAllowed(epoch) && frameVisibleRef.current &&
          (!desktopRef.current || (!!handle && capturePeer.current?.handle() === handle)) &&
          !document.hidden && !frame.closest("[inert], [hidden]") &&
          frame.checkVisibility?.({visibilityProperty:true}) !== false
        if (!port || event.ports.length !== 1 || !token || data.frame !== token.slice(0,20) ||
            event.origin !== (isolatedRef.current && !desktopRef.current ? url.origin : "null") ||
            !current() || !identity || !tab.desktopShare || !thread || passive || stopTab.current ||
            !tab.installId || !tab.frameRevision || !data.opts || !validShareOptions(data.opts)) {
          for (const p of event.ports ?? []) { p.postMessage("unavailable"); p.close() }
          return
        }
        setTabSharing(true)
        stopTab.current = openTabStream({
          plugin: tab.pluginId, install: tab.installId, revision: tab.frameRevision,
          thread, frame: token,
        }, data.opts, port, current, () => {
          stopTab.current = null
          setTabSharing(false)
        })
        return
      }
      if (data.type === "media-blocked") {
        setMediaBlocked(true)
        return
      }
      if (!data.id) return
      const id = String(data.id)
      if (data.type === "media-request") {
        // A Classic WindowProxy survives navigation. Only a plugin document
        // with the minted frame tag and its own reply port can reuse grants.
        const reply = event.ports?.[0]
        if (captureIds.current.has(id)) {
          for (const port of event.ports ?? []) port.close()
          return
        }
        if (reply || data.frame !== undefined) {
          const url = new URL(frameRef.current!.src, location.href)
          const tag = url.pathname.split("/")[4]?.slice(0, 20)
          if (desktopRef.current || event.origin !== "null" || !tag || data.frame !== tag ||
              !reply || event.ports.length !== 1 || data.display || data.relay !== 2) {
            for (const port of event.ports) port.close()
            return
          }
        }
        dismissFailure()
        const req: MediaAsk = {
          id,
          reply,
          kind: "media",
          relay: data.relay,
          display: Boolean(data.display),
          audio: mediaConstraints(data.audio),
          video: mediaConstraints(data.video),
        }
        if (reply) reply.onmessage = ({ data }) => {
          if (captureIds.current.get(id) === req && data?.type === "media-answer" &&
              data.id === id && typeof data.sdp === "string") void bridges.current.get(id)?.answer(data.sdp)
        }
        decide(req)
      } else if (data.type === "geo-request") {
        const raw = (data.opts ?? {}) as Record<string, unknown>
        decide({
          id,
          kind: "geo",
          watch: data.kind === "watch",
          geoOpts: {
            enableHighAccuracy: Boolean(raw.enableHighAccuracy),
            timeout: typeof raw.timeout === "number" ? raw.timeout : undefined,
            maximumAge:
              typeof raw.maximumAge === "number" ? raw.maximumAge : undefined,
          },
        })
      } else if (data.type === "geo-clear") {
        const wid = geoWatches.current.get(id)
        if (wid !== undefined) {
          navigator.geolocation.clearWatch(wid)
          geoWatches.current.delete(id)
          captureIds.current.delete(id)
        }
      } else if (data.type === "clip-write") {
        const text = typeof data.text === "string" ? data.text : ""
        navigator.clipboard
          .writeText(text)
          .then(() =>
            postToFrame({ source: "open-bot-shell", type: "clip-result", id }),
          )
          .catch((caught) =>
            postToFrame({
              source: "open-bot-shell",
              type: "clip-result",
              id,
              err:
                caught instanceof Error
                  ? caught.message
                  : "clipboard unavailable",
            }),
          )
      } else if (data.type === "midi-request") {
        decide({ id, kind: "midi", sysex: Boolean(data.sysex) })
      } else if (data.type === "midi-listen" || data.type === "midi-unlisten") {
        const input = midiBridges.current
          .get(id)
          ?.inputs.get(String(data.portId))
        if (!input) return
        if (data.type === "midi-listen") {
          const epoch = captureEpoch.current
          input.onmidimessage = (event: MIDIMessageEvent) => {
            if (!captureAllowed(epoch)) return
            postToFrame({
              source: "open-bot-shell",
              type: "midi-message",
              id,
              portId: String(data.portId),
              data: Array.from(event.data ?? []),
              ts: Math.round(performance.now()),
            })
          }
        } else {
          input.onmidimessage = null
        }
      } else if (data.type === "midi-send") {
        const output = midiBridges.current
          .get(id)
          ?.outputs.get(String(data.portId))
        if (!output || !Array.isArray(data.data)) return
        try {
          if (typeof data.timestamp === "number") {
            output.send(new Uint8Array(data.data), data.timestamp)
          } else {
            output.send(new Uint8Array(data.data))
          }
        } catch {}
      } else if (data.type === "midi-port") {
        const port =
          midiBridges.current.get(id)?.inputs.get(String(data.portId)) ??
          midiBridges.current.get(id)?.outputs.get(String(data.portId))
        if (!port) return
        if (data.op === "open") void port.open()
        else void port.close()
      } else if (data.type === "media-answer") {
        if (!captureIds.current.get(id)?.reply && typeof data.sdp === "string") void bridges.current.get(id)?.answer(data.sdp)
      } else if (data.type === "media-release") {
        const req = captureIds.current.get(id)
        if (req?.kind !== "media") return
        if (data.kind === "audio" || data.kind === "video") bridges.current.get(id)?.release(data.kind)
        else cancelMedia(req)
      }
    }
    const stopListening = listenFrame(frameRef, onMessage)
    return () => {
      captureEpoch.current++
      stopListening()
      stopTab.current?.()
      for (const req of captureIds.current.values()) forgetCapture(req)
      for (const id of [...bridges.current.keys()]) releaseBridge(id)
      for (const wid of geoWatches.current.values()) {
        navigator.geolocation.clearWatch(wid)
      }
      geoWatches.current.clear()
      for (const id of [...midiBridges.current.keys()]) releaseMidi(id)
    }
  }, [])
  const hasActiveModalHostPrompt = Boolean(
    blocked ||
      review ||
      intentReview ||
      appChooser ||
      vaultDialog ||
      mediaAsk ||
      mediaDenied ||
      mediaBlocked,
  )
  hasActiveModalHostPromptRef.current = hasActiveModalHostPrompt
  useEffect(() => {
    return () => {
      lastModalSlotsRef.current = null
      if (surfaceRef.current?.kind === "modal") {
        surfaceRef.current.onDashboardSlots?.({ contentHeight: 0, slots: [] })
      }
    }
  }, [])
  useLayoutEffect(() => {
    const cur = surfaceRef.current
    if (cur?.kind !== "modal" || !cur.onDashboardSlots) {
      if (lastModalSlotsRef.current) {
        lastModalSlotsRef.current = null
      }
      return
    }
    const clearSlots = () => {
      surfaceRef.current?.kind === "modal" &&
        surfaceRef.current.onDashboardSlots?.({ contentHeight: 0, slots: [] })
    }
    if (prevModalSlotsSrcRef.current !== src) {
      prevModalSlotsSrcRef.current = src
      modalLoadCountRef.current = 0
      modalReadySinceLoadRef.current = false
      lastModalSlotsRef.current = null
      clearSlots()
    }
    if (!src || phase !== "ready" || blocked) {
      lastModalSlotsRef.current = null
      clearSlots()
      return
    }
    if (hasActiveModalHostPrompt) {
      clearSlots()
      return
    }
    if (lastModalSlotsRef.current && lastModalSlotsRef.current.src === src) {
      cur.onDashboardSlots(lastModalSlotsRef.current.payload)
    }
    let expectedOrigin = "null"
    let grantPrefix = ""
    try {
      const url = new URL(src, window.location.href)
      expectedOrigin = isolated ? url.origin : "null"
      grantPrefix = url.pathname.split("/")[4]?.slice(0, 20) ?? ""
    } catch {
      return
    }
    let windowStart = Date.now()
    let count = 0
    const onSlotMessage = (event: MessageEvent) => {
      const data = event.data as
        | {
            source?: unknown
            type?: unknown
            frame?: unknown
            contentHeight?: unknown
            slots?: unknown
          }
        | null
      if (
        !data ||
        data.source !== "open-bot-frame" ||
        !event.source ||
        event.source !== frameRef.current?.contentWindow
      ) {
        return
      }
      if (data.type === "ob-ready") {
        modalReadySinceLoadRef.current = true
        lastModalSlotsRef.current = null
        clearSlots()
        return
      }
      if (data.type !== "ob-dashboard-slots") return
      if (event.origin !== expectedOrigin) return
      if (!grantPrefix || data.frame !== grantPrefix) return
      const now = Date.now()
      if (now - windowStart >= 1000) {
        windowStart = now
        count = 0
      }
      if (++count > 60) return
      const payload = {
        contentHeight:
          typeof data.contentHeight === "number" &&
          Number.isFinite(data.contentHeight)
            ? data.contentHeight
            : 0,
        slots: Array.isArray(data.slots) ? data.slots.slice(0, 24) : [],
      }
      lastModalSlotsRef.current = { src, payload }
      if (surfaceRef.current?.kind === "modal") {
        surfaceRef.current.onDashboardSlots?.(payload)
      }
    }
    const stop = listenFrame(frameRef, onSlotMessage)
    return () => {
      stop()
    }
  }, [src, isolated, surface?.kind, phase, blocked, hasActiveModalHostPrompt])

  const compactSurface =
    surface?.kind === "floating" || surface?.kind === "modal"
  if (compactSurface && phase === "minting") return null
  if (compactSurface && (phase === "error" || !src))
    return <button type="button" title={error} onClick={() => setNonce(n => n + 1)}>{fr ? "Réessayer" : "Retry"}</button>
  if (phase === "minting") return <AppTabSkeleton tab={tab} />
  if (desktopAsleep && phase === "error") {
    return (
      <Stack
        spacing={1.25}
        alignItems="center"
        sx={{
          p: 1.5,
          height: "100%",
          minHeight: 0,
          boxSizing: "border-box",
          justifyContent: "safe center",
          overflowY: "auto",
          textAlign: "center",
        }}
      >
        <Typography variant="body2" color="textSecondary">
          {fr
            ? "Bureau en veille — démarrez-le pour charger ce tableau de bord."
            : "Desktop is sleeping — wake it to load this dashboard."}
        </Typography>
        {onWake ? (
          <Button
            size="small"
            variant="outlined"
            disabled={waking}
            onClick={(e) => {
              if (!e.isTrusted) return
              void Promise.resolve(onWake()).then((ok) => {
                if (ok !== false) {
                  setDesktopAsleep(false)
                  setNonce((n) => n + 1)
                }
              })
            }}
          >
            {waking
              ? fr
                ? "Démarrage…"
                : "Waking…"
              : fr
                ? "Démarrer et charger"
                : "Wake & Load"}
          </Button>
        ) : (
          <Button
            size="small"
            variant="outlined"
            onClick={() => setNonce((n) => n + 1)}
          >
            {fr ? "Réessayer" : "Retry"}
          </Button>
        )}
      </Stack>
    )
  }
  if (phase === "ready" && documentFrame.staticRevision && documentFrame.staticRevision === tab.frameRevision &&
      documentFrame.staticTab === tab.tabId && !desk && !surface && !passive && !launch && (tab.path ?? "/") === "/")
    return (
      <iframe
        key={documentFrame.url}
        title={tab.title}
        src={documentFrame.url}
        sandbox=""
        allow="camera 'none'; microphone 'none'; display-capture 'none'; midi 'none'; geolocation 'none'"
        referrerPolicy="no-referrer"
        style={{ display: "block", width: "100%", height: "100%", border: "none" }}
      />
    )
  if (phase === "error" || !src)
    return (
      <AppTabError
        message={error || tr("The app server could not be reached.")}
        onRetry={() => desk ? host.open(tab.key) : setNonce((n) => n + 1)}
      />
    )
  return (
    <Box sx={{ height: "100%", width: "100%", position: "relative" }}>
      {blocked && (
        <div role="alert" data-ob-ui-protected="true" style={{
          position: "absolute", inset: 0, zIndex: 6, padding: 16,
          background: "rgb(var(--bg-surface, 24, 27, 34))",
        }}>
          {blocked === "revoked" ? (fr ? "Accès à l’application révoqué." : "App access has been revoked.") :
            blocked === "expired" ? (fr ? "La session de la fenêtre a expiré." : "The window session expired.") :
              (fr ? "La reconnexion a échoué." : "The app did not reconnect.")}
          {blocked !== "revoked" && <Button onClick={() => host?.open(tab.key)}>
            {fr ? "Rouvrir l’application" : "Reopen app"}
          </Button>}
        </div>
      )}
      {review}
      {intentReview}
      {appChooser}
      {vaultDialog}
      {!blocked && (mediaAsk || mediaDenied || mediaBlocked) && (
        <DevicePermission
          key={mediaAsk ? `ask:${mediaAsk.id}` : mediaDenied ? `error:${mediaDenied.req.id}` : "blocked"}
          app={tab.pluginName || tab.title || tab.pluginId}
          fr={fr}
          desktop={!!desk}
          frame={frameRef}
          request={mediaAsk ?? mediaDenied?.req}
          issue={mediaAsk ? undefined : mediaDenied?.issue ?? "bridge"}
          onDecline={() => {
            if (mediaAsk) {
              if (askRef.current === mediaAsk) resolveAsk(false)
            } else if (mediaDenied) dismissFailure()
            else setMediaBlocked(false)
          }}
          onConfirm={mediaAsk ? () => {
            if (mayApproveDevice() && askRef.current === mediaAsk) resolveAsk(true)
          } : mediaDenied?.retry ? () => {
            const { req } = mediaDenied
            if (!mayApproveDevice() || retryRef.current !== req) return
            forgetCapture(req, true)
            setMediaDenied(null)
            decisions.current.delete(askKey(req))
            decide(req)
          } : undefined}
        />
      )}
      {!surface && reloading ? (
        <Typography
          variant="caption"
          color="textSecondary"
          sx={{
            position: "absolute",
            inset: 0,
            zIndex: 6,
            display: "grid",
            placeItems: "center",
            bgcolor: "rgba(var(--bg-surface, 24, 27, 34), 0.85)",
            pointerEvents: "none",
          }}
        >
          {tr("Dashboard updated — reloading…")}
        </Typography>
      ) : null}
      {!compactSurface && reconnecting ? (
        <Typography
          variant="caption"
          color="textSecondary"
          sx={{
            position: "absolute",
            top: 4,
            right: 8,
            zIndex: 2,
            bgcolor: "rgba(var(--bg-surface, 24, 27, 34), 0.85)",
            px: 1,
            borderRadius: 1,
            pointerEvents: "none",
          }}
        >
          {fr ? "Reconnexion…" : "Reconnecting…"}
        </Typography>
      ) : null}
      {tabSharing && (
        <Box data-ob-ui-protected="true" sx={{
          position: "absolute", top: 8, right: 8, zIndex: 5, bgcolor: "background.paper",
          borderRadius: 2, boxShadow: "0 2px 8px #0003", display: "flex", alignItems: "center", gap: 1, pl: 1.5, pr: .5,
        }}>
          <Typography variant="caption">{fr ? "Onglet partagé par l’agent" : "Agent tab live"}</Typography>
          <Button size="small" onClick={() => stopTab.current?.()}>{fr ? "Arrêter" : "Stop"}</Button>
        </Box>
      )}
      {/* The iframe fires `load` for error pages too, so readiness comes from
          the frame mint above — not from this event. No cross-origin probing
          happens here: the frame's interior is the plugin's business. */}
      <iframe
        key={JSON.stringify([identity, tab.installId, src])}
        data-tour-frame={desk || restrictedSurface ? undefined : tab.pluginId}
        data-tour-tab={desk || restrictedSurface ? undefined : tab.key}
        data-tour-path={desk || restrictedSurface ? undefined : (tab.path ?? "/")}
        ref={frameRef}
        title={tab.title}
        src={src}
        inert={blocked ? true : undefined}
        {...(desk || restrictedSurface
          ? {
              sandbox: appTabSandbox(false),
              allow:
                "camera 'none'; microphone 'none'; display-capture 'none'; midi 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'",
            }
          : appTabFrameProps(isolated))}
        referrerPolicy="no-referrer"
        style={{
          display: "block",
          width: "100%",
          height: "100%",
          border: "none",
          background: "transparent",
          ...(surface?.kind === "modal"
            ? { position: "relative", zIndex: 1 }
            : {}),
        }}
        onLoad={() => {
          stopTab.current?.()
          // New Classic shims request after load. Retire the previous
          // document even if its pagehide message never arrived.
          for (const req of captureIds.current.values()) {
            if (req.reply) cancelMedia(req, "cancelled")
          }
          if (
            modalLoadCountRef.current > 0 &&
            !modalReadySinceLoadRef.current &&
            surfaceRef.current?.kind === "modal"
          ) {
            lastModalSlotsRef.current = null
            surfaceRef.current.onDashboardSlots?.({ contentHeight: 0, slots: [] })
          }
          modalReadySinceLoadRef.current = false
          modalLoadCountRef.current += 1
          setFrameLoaded(true)
          if (!restrictedSurface) appWindow.announce()
          postTheme()
          // The bridge announces itself when its script runs; a document
          // that never asks still gets the conversation it was opened for.
          postContext()
        }}
      />
      {!compactSurface && !frameLoaded ? (
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            zIndex: 5,
            bgcolor: "rgb(var(--bg-surface, 24, 27, 34))",
          }}
        >
          <AppTabSkeleton tab={tab} />
        </Box>
      ) : null}
    </Box>
  )
}

export function PluginTabView({
  tab,
  launch,
  identity,
  onNavigate,
  onClose,
  onPaneWidth,
}: {
  tab: PluginTab
  launch?: PluginPanelLaunch | null
  identity?: string
  onNavigate?: (path: string) => void
  onClose?: () => void
  onPaneWidth?: (share: number) => void
}) {
  const fr = useContext(French)
  if (tab.kind === "app")
    return (
      <AppTab
        tab={tab}
        launch={launch}
        identity={identity}
        onNavigate={onNavigate}
        onClose={onClose}
        onPaneWidth={onPaneWidth}
      />
    )
  if (tab.kind === "iframe") {
    if (!isSafeHttpsIframeUrl(tab.url)) {
      return (
        <Box sx={{ p: 2 }}>
          <Alert severity="error">
            {fr
              ? "URL externe invalide (HTTPS requis)."
              : "Invalid external URL (HTTPS required)."}
          </Alert>
        </Box>
      )
    }
    return (
      <Box sx={{ height: "100%", width: "100%" }}>
        <iframe
          title={tab.title}
          src={tab.url}
          sandbox="allow-scripts allow-forms allow-popups"
          allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; midi 'none'"
          referrerPolicy="no-referrer"
          style={{ width: "100%", height: "100%", border: "none" }}
        />
      </Box>
    )
  }
  return <PageTab tab={tab} fr={fr} />
}

function AppsLoadState({ status }: { status: PluginsViewStatus }) {
  const { tr } = useDashboardText()
  return (
    <Stack
      spacing={2}
      sx={{ p: 3, maxWidth: 640, width: "100%", mx: "auto" }}
      aria-busy={status.status !== "ready"}
    >
      {status.status === "loading" ? (
        <>
          <output className="ob-sr-status">{tr("Loading apps")}</output>
          <Stack
            direction="row"
            spacing={2}
            sx={{ flexWrap: "wrap", rowGap: 2 }}
          >
            {[0, 1, 2, 3].map((i) => (
              <Stack key={i} spacing={1} sx={{ width: 96 }}>
                <Box
                  className="ob-skeleton"
                  sx={{ width: 96, height: 96, borderRadius: "18px" }}
                />
                <Box className="ob-skeleton" sx={{ height: 10, width: 72 }} />
              </Stack>
            ))}
          </Stack>
        </>
      ) : null}
      {status.status === "error" ? (
        <>
          <Typography variant="subtitle1" component="h1">
            {tr("Apps could not load")}
          </Typography>
          <Typography variant="body2" color="textSecondary">
            {status.error ||
              tr("The installed plugin list did not load. Nothing is broken on this page — the request failed.")}
          </Typography>
          <Box>
            <Button variant="outlined" onClick={() => void status.refresh()}>
              {tr("Retry")}
            </Button>
          </Box>
        </>
      ) : null}
    </Stack>
  )
}

/**
 * Quiet banner shown above the Apps view when a background refresh of the
 * install list fails: the previously loaded tabs stay usable, the failure
 * never replaces them.
 */
function AppsStaleBanner({ status }: { status: PluginsViewStatus }) {
  const { tr } = useDashboardText()
  if (status.status !== "error") return null
  return (
    <Alert severity="warning" sx={{ m: 1 }}>
      {status.error || tr("The installed plugin list could not refresh.")}
      <Box sx={{ mt: 1 }}>
        <Button
          size="small"
          variant="outlined"
          onClick={() => void status.refresh()}
        >
          {tr("Retry")}
        </Button>
      </Box>
    </Alert>
  )
}

function kindLabel(tab: PluginTab, APPS_UI: ReturnType<typeof useDashboardText>["APPS_UI"]): string {
  if (tab.kind === "app") return APPS_UI.kindApp
  if (tab.kind === "iframe") return APPS_UI.kindIframe
  return APPS_UI.kindPage
}

function tileGradient(key: string): string {
  const hue = tileHue(key)
  return `linear-gradient(145deg, hsl(${hue} 62% 56%), hsl(${(hue + 28) % 360} 58% 44%))`
}

function AppTileButton({
  tab,
  onDetails,
  description,
  favorite,
  onOpen,
  onToggleFavorite,
}: {
  tab: PluginTab
  onDetails?: (tab: PluginTab) => void
  description?: string
  favorite: boolean
  onOpen: (tab: PluginTab) => void
  onToggleFavorite: (tab: PluginTab) => void
}) {
  const { APPS_UI, tr } = useDashboardText()
  return (
    <div className="ob-app-tile-wrap">
      <button
        type="button"
        className="ob-app-tile"
        title={`${tab.title} · ${tab.pluginName}`}
        onContextMenu={
          onDetails
            ? (e) => {
                e.preventDefault()
                onDetails(tab)
              }
            : undefined
        }
        onClick={() => onOpen(tab)}
      >
        <Box
          sx={{
            width: 44,
            height: 44,
            flexShrink: 0,
            borderRadius: "12px",
            background: tileGradient(tab.key),
            color: "#fff",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            boxShadow: "0 2px 4px rgba(0,0,0,.12)",
          }}
        >
          <AppTileIcon icon={tab.icon} name={tab.title} size={22} />
        </Box>
        <span className="ob-app-name">
          <strong>{tab.title}</strong>
          <small>
            {tab.pluginName === tab.title ? kindLabel(tab, APPS_UI) : tab.pluginName}
          </small>
        </span>
        {description && (
          <span className="ob-app-description">{description}</span>
        )}
      </button>
      {onDetails && (
        <button
          type="button"
          className="ob-app-fav ob-app-more"
          aria-label={tr("Options de {0}", tab.title)}
          onClick={() => onDetails(tab)}
        >
          <MoreVertIcon width={18} height={18} />
        </button>
      )}
      <button
        type="button"
        className="ob-app-fav"
        data-favorite={favorite ? "true" : "false"}
        aria-pressed={favorite}
        aria-label={
          favorite
            ? APPS_UI.removeFavorite(tab.title)
            : APPS_UI.addFavorite(tab.title)
        }
        onClick={() => onToggleFavorite(tab)}
      >
        {favorite ? (
          <StarIcon width={18} height={18} />
        ) : (
          <StarBorderIcon width={18} height={18} />
        )}
      </button>
    </div>
  )
}

function LauncherSection({
  title,
  tabs,
  favorites,
  onOpen,
  onToggleFavorite,
}: {
  title: string
  tabs: PluginTab[]
  favorites: string[]
  onOpen: (tab: PluginTab) => void
  onToggleFavorite: (tab: PluginTab) => void
}) {
  if (tabs.length === 0) return null
  return (
    <Box>
      <Typography
        variant="subtitle2"
        component="h2"
        sx={{
          // mui-lite restyles any tag-level h2 at the h2 scale; section
          // headers must stay secondary to the page's h1.
          fontSize: "0.875rem",
          fontWeight: 600,
          lineHeight: 1.4,
        }}
      >
        {title}
      </Typography>
      <div className="ob-app-grid ob-shortcuts" style={{ marginTop: 8 }}>
        {tabs.map((tab) => (
          <AppTileButton
            key={tab.key}
            tab={tab}
            favorite={favorites.includes(tab.key)}
            onOpen={onOpen}
            onToggleFavorite={onToggleFavorite}
          />
        ))}
      </div>
    </Box>
  )
}

/**
 * Shared front door for /apps: search, favorites, recents, then every app
 * in one grid. Nothing opens until a tile is picked — the old layout
 * silently opened the first app, so there was never an overview to scan.
 */
function AppsLauncher({
  tabs,
  onSplit,
  status,
  favorites,
  recents,
  onOpen,
  onToggleFavorite,
  onAddPlugin,
  onManagePlugins,
  onDesktop,
}: {
  tabs: PluginTab[]
  status: PluginsViewStatus
  favorites: string[]
  recents: AppRecent[]
  onSplit?: (tab: PluginTab) => void
  onOpen: (tab: PluginTab) => void
  onToggleFavorite: (tab: PluginTab) => void
  onAddPlugin: () => void
  onManagePlugins: () => void
  onDesktop?: () => void
}) {
  const { APPS_UI, tr } = useDashboardText()
  const [query, setQuery] = useState("")
  const desktopLabel = useContext(French) ? "Mode bureau" : "Desktop Mode"
  const [folderId, setFolderId] = useState<string | null>(null)
  const [details, setDetails] = useState<PluginTab | null>(null)
  const titleId = useId()
  const embeds = usePluginEmbedsOptional()
  useBackLayer(folderId !== null, () => setFolderId(null), { name: "folder" })
  const [order, setOrder] = useState("custom")
  const mobile = useMobile()
  const [panel, setPanel] = useState<"search" | "options" | null>(null)
  const field = useRef<HTMLInputElement>(null)
  const closePanel = () => {
    setPanel(null)
    setQuery("")
  }
  useBackLayer(mobile && panel !== null, closePanel, { name: "launcher-tools" })
  const tools = !mobile || panel === "options"
  const showSearch = !mobile || panel === "search" || query.length > 0
  useEffect(() => {
    if (mobile && panel === "search") field.current?.focus()
  }, [mobile, panel])
  const [list, setList] = useState(() => {
    try {
      return localStorage.getItem("ob-apps-view") === "list"
    } catch {
      return false
    }
  })
  const byKey = new Map(tabs.map((tab) => [tab.key, tab]))
  const counts = new Map<string, number>()
  for (const tab of tabs)
    counts.set(tab.pluginId, (counts.get(tab.pluginId) ?? 0) + 1)
  const searching = query.trim().length > 0
  const favoritesShown = useMemo(
    () => favoriteTabs(tabs, favorites),
    [tabs, favorites],
  )
  const recentsShown = useMemo(() => recentTabs(tabs, recents), [tabs, recents])
  return (
    <HomeScreen
      tabs={tabs}
      onOpen={(key) => {
        const tab = byKey.get(key)
        if (tab) onOpen(tab)
      }}
    >
      {(items, organize) => {
        const folder = items.find(
          (item) => item.type === "folder" && item.id === folderId,
        )
        const current = folder?.type === "folder" ? folder : null
        const entries = searching
          ? filterTabs(tabs, query).map((tab) => ({
              type: "app" as const,
              key: tab.key,
            }))
          : [...(current?.items ?? items)]
        const label = (item: (typeof entries)[number]) =>
          item.type === "app"
            ? (byKey.get(item.key)?.title ?? "")
            : item.name || tr("Dossier")
        if (order === "name")
          entries.sort((a, b) =>
            label(a).localeCompare(label(b), tr.locale, { numeric: true }),
          )
        if (order === "recent") {
          const dates = new Map(recents.map((r) => [r.key, r.at]))
          const time = (item: (typeof entries)[number]) =>
            item.type === "app"
              ? (dates.get(item.key) ?? 0)
              : Math.max(0, ...item.items.map((i) => dates.get(i.key) ?? 0))
          entries.sort((a, b) => time(b) - time(a))
        }
        const first = entries[0]
        const edit = organize
          ? () => {
              setOrder("custom")
              setPanel(null)
              setFolderId(null)
              setQuery("")
              organize()
            }
          : undefined
        return (
          <div className="ob-scroll ob-library">
            <div
              className="ob-library-body"
              data-paged={mobile && !list && !tools && !showSearch}
              data-quiet={mobile && !tools && !list}
              data-view={list ? "list" : "grid"}
            >
              <AppsStaleBanner status={status} />
              <div className="ob-library-row">
                <h1>{tr.label("nav.apps")}</h1>
                {onDesktop && (
                  <button type="button" onClick={onDesktop} aria-label={desktopLabel} title={desktopLabel}>
                    <ComputerIcon width={21} height={21} />
                    {!mobile && <span>{desktopLabel}</span>}
                  </button>
                )}
                {mobile ? (
                  <>
                    <button
                      type="button"
                      aria-label={
                        showSearch ? tr("Fermer la recherche") : APPS_UI.filter
                      }
                      aria-expanded={showSearch}
                      onClick={() =>
                        showSearch ? closePanel() : setPanel("search")
                      }
                    >
                      {showSearch ? (
                        <CloseIcon width={21} height={21} />
                      ) : (
                        <SearchIcon width={21} height={21} />
                      )}
                    </button>
                    <button
                      type="button"
                      aria-label={tr("Options des applications")}
                      aria-expanded={tools}
                      onClick={() => {
                        setQuery("")
                        setPanel(tools ? null : "options")
                      }}
                    >
                      <MoreVertIcon width={22} height={22} />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="ob-library-count">
                      {searching
                        ? `${entries.length}/${tabs.length}`
                        : tabs.length}
                    </span>
                    <button
                      type="button"
                      className="ob-library-manage"
                      title={APPS_UI.manageExtensions}
                      aria-label={APPS_UI.manageExtensions}
                      onClick={onManagePlugins}
                    >
                      <SettingsIcon width={20} height={20} />
                      <span>{APPS_UI.manageExtensions}</span>
                    </button>
                    <button
                      type="button"
                      className="ob-library-add"
                      aria-label={APPS_UI.addApp}
                      onClick={onAddPlugin}
                    >
                      <AddIcon width={20} height={20} />
                      <span>{APPS_UI.addApp}</span>
                    </button>
                  </>
                )}
              </div>
              {(showSearch || tools) && (
                <div className="ob-library-row">
                  {/* Native field like the threads filter: mui-lite hides
            ::placeholder, so a label-less TextField shows nothing. Enter
            opens the first match. */}
                  {showSearch && (
                    <label className="ob-filter-field">
                      <SearchIcon width={16} height={16} />
                      <input
                        data-ob-tour="apps.search"
                        ref={field}
                        value={query}
                        onChange={(event) =>
                          setQuery(event.currentTarget.value)
                        }
                        onKeyDown={(event) => {
                          if (
                            event.key === "Enter" &&
                            first &&
                            !event.nativeEvent.isComposing
                          ) {
                            if (first.type === "folder") setFolderId(first.id)
                            else {
                              const tab = byKey.get(first.key)
                              if (tab) onOpen(tab)
                            }
                          }
                          if (event.key === "Escape") closePanel()
                        }}
                        placeholder={APPS_UI.filter}
                        aria-label={APPS_UI.filter}
                        type="search"
                        autoComplete="off"
                      />
                      {query ? (
                        <button
                          type="button"
                          className="ob-filter-clear"
                          aria-label={APPS_UI.clearFilter}
                          onClick={() => setQuery("")}
                        >
                          <CloseIcon width={13} height={13} />
                        </button>
                      ) : null}
                    </label>
                  )}
                  {tools && (
                    <>
                      <select
                        aria-label={tr("Trier les applications")}
                        value={order}
                        onChange={(e) => setOrder(e.target.value)}
                      >
                        <option value="custom">{tr("Mon ordre")}</option>
                        <option value="name">{tr("Nom A–Z")}</option>
                        <option value="recent">{tr("Récentes")}</option>
                      </select>
                      <button
                        type="button"
                        aria-pressed={list}
                        onClick={() => {
                          setList(!list)
                          try {
                            localStorage.setItem(
                              "ob-apps-view",
                              list ? "grid" : "list",
                            )
                          } catch {}
                        }}
                      >
                        {tr("Liste")}
                      </button>
                      <button type="button" disabled={!edit} onClick={edit}>
                        {tr("Organiser")}
                      </button>
                      {mobile && (
                        <button type="button" onClick={onManagePlugins}>
                          {APPS_UI.manageExtensions}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
              {searching && entries.length === 0 && (
                <Typography variant="body2" color="textSecondary">
                  {APPS_UI.noMatch(query.trim())}
                </Typography>
              )}
              {tools && !searching && !current && (
                <>
                  <LauncherSection
                    title={APPS_UI.favorites}
                    tabs={favoritesShown}
                    favorites={favorites}
                    onOpen={onOpen}
                    onToggleFavorite={onToggleFavorite}
                  />
                  <LauncherSection
                    title={APPS_UI.recents}
                    tabs={recentsShown.filter(
                      (t) => !favorites.includes(t.key),
                    )}
                    favorites={favorites}
                    onOpen={onOpen}
                    onToggleFavorite={onToggleFavorite}
                  />
                </>
              )}
              <section>
                {!searching && (tools || current) && (
                  <div className="ob-library-row">
                    {current && (
                      <button
                        type="button"
                        aria-label={APPS_UI.backToApps}
                        onClick={() => setFolderId(null)}
                      >
                        <ArrowBackIcon width={20} height={20} />
                      </button>
                    )}
                    <h2>
                      {current ? current.name || tr("Dossier") : APPS_UI.allApps}
                    </h2>
                  </div>
                )}
                <AppPages
                  key={current?.id ?? ""}
                  enabled={mobile && !list && !tools && !showSearch}
                >
                  {entries.map((item) => {
                    if (item.type === "folder")
                      return (
                        <button
                          type="button"
                          className="ob-app-tile"
                          key={`folder-${item.id}`}
                          onClick={() => {
                            setPanel(null)
                            setFolderId(item.id)
                          }}
                        >
                          <FolderIcon width={44} height={44} />
                          <span className="ob-app-name">
                            <strong>{label(item)}</strong>
                            <small>{item.items.length}{tr(" applications")}</small>
                          </span>
                        </button>
                      )
                    const tab = byKey.get(item.key)
                    return (
                      tab && (
                        <AppTileButton
                          key={tab.key}
                          tab={tab}
                          description={
                            counts.get(tab.pluginId) === 1
                              ? tab.pluginDescription
                              : undefined
                          }
                          favorite={favorites.includes(tab.key)}
                          onOpen={onOpen}
                          onDetails={setDetails}
                          onToggleFavorite={onToggleFavorite}
                        />
                      )
                    )
                  })}
                  {!searching && !current && (
                    <button
                      type="button"
                      className="ob-app-tile ob-add-tile"
                      onClick={onAddPlugin}
                    >
                      <AddIcon width={32} height={32} />
                      {tr("Ajouter")}
                    </button>
                  )}
                </AppPages>
              </section>
              {details && (
                <AccessibleDialog
                  open
                  onClose={() => setDetails(null)}
                  aria-labelledby={titleId}
                >
                  <DialogTitle id={titleId}>{details.title}</DialogTitle>
                  <DialogContent>
                    <div className="ob-library-options">
                      <strong>
                        {details.pluginName} · {kindLabel(details, APPS_UI)}
                      </strong>
                      {details.pluginDescription}
                      <Button
                        variant="contained"
                        onClick={() => {
                          setDetails(null)
                          onOpen(details)
                        }}
                      >
                        {tr("Ouvrir")}
                      </Button>
                      {embeds?.openModal && (
                        <Button
                          onClick={() => {
                            const key = details.key
                            flushSync(() => setDetails(null))
                            embeds.openModal({ tabKey: key })
                          }}
                        >
                          {embeds.fr ? "Ouvrir en modale" : "Open in modal"}
                        </Button>
                      )}
                      {onSplit && (
                        <Button
                          onClick={() => {
                            setDetails(null)
                            onSplit(details)
                          }}
                        >
                          {tr("Ouvrir en écran partagé")}
                        </Button>
                      )}
                      <Button
                        onClick={() => {
                          onToggleFavorite(details)
                          setDetails(null)
                        }}
                      >
                        {favorites.includes(details.key)
                          ? tr("Retirer des favoris")
                          : tr("Ajouter aux favoris")}
                      </Button>
                      {edit && (
                        <Button
                          onClick={() => {
                            setDetails(null)
                            edit()
                          }}
                        >
                          {tr("Organiser les dossiers")}
                        </Button>
                      )}
                      <Button
                        onClick={() => {
                          setDetails(null)
                          onManagePlugins()
                        }}
                      >
                        {APPS_UI.manageExtensions}
                      </Button>
                    </div>
                  </DialogContent>
                  <DialogActions>
                    <Button onClick={() => setDetails(null)}>{tr("Fermer")}</Button>
                  </DialogActions>
                </AccessibleDialog>
              )}
              {status.refreshing ? (
                <Typography variant="caption" color="textSecondary">
                  {tr("Actualisation…")}
                </Typography>
              ) : null}
            </div>
          </div>
        )
      }}
    </HomeScreen>
  )
}

/** Header over an open app: back to the launcher + favorite toggle. */
function OpenAppHeader({
  tab,
  favorite,
  onClose,
  onToggleFavorite,
  onOpenConfig,
}: {
  tab: PluginTab
  favorite: boolean
  onClose: () => void
  onToggleFavorite: (tab: PluginTab) => void
  onOpenConfig?: () => void
}) {
  const { APPS_UI } = useDashboardText()
  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      sx={{ px: 1, py: 0.75, flexShrink: 0 }}
    >
      <IconButton
        aria-label={APPS_UI.backToApps}
        onClick={onClose}
        size="small"
      >
        <ArrowBackIcon width={20} height={20} />
      </IconButton>
      <Box
        sx={{
          width: 30,
          height: 30,
          flexShrink: 0,
          borderRadius: "9px",
          background: tileGradient(tab.key),
          color: "#fff",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <AppTileIcon icon={tab.icon} name={tab.title} size={16} />
      </Box>
      <Box sx={{ minWidth: 0 }}>
        <Typography
          variant="subtitle2"
          sx={{
            lineHeight: 1.2,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {tab.title}
        </Typography>
        <Typography
          variant="caption"
          color="textSecondary"
          sx={{ lineHeight: 1.2 }}
        >
          {tab.pluginName} · {kindLabel(tab, APPS_UI)}
        </Typography>
      </Box>
      <Box sx={{ flex: 1 }} />
      {onOpenConfig ? (
        <IconButton
          aria-label={APPS_UI.configurePlugin(tab.pluginName)}
          title={APPS_UI.configurePlugin(tab.pluginName)}
          onClick={onOpenConfig}
          size="small"
        >
          <SettingsIcon width={20} height={20} />
        </IconButton>
      ) : null}
      <IconButton
        aria-label={
          favorite
            ? APPS_UI.removeFavorite(tab.title)
            : APPS_UI.addFavorite(tab.title)
        }
        aria-pressed={favorite}
        onClick={() => onToggleFavorite(tab)}
        size="small"
      >
        {favorite ? (
          <StarIcon width={20} height={20} />
        ) : (
          <StarBorderIcon width={20} height={20} />
        )}
      </IconButton>
    </Stack>
  )
}

// The main navigation's Apps view. Desktop opens on the launcher grid
// and gives an open app the full pane; mobile renders a phone-style
// home screen (apps, swipe pages, long-press to move, drop on an entry
// to create a folder).
//
// The selection lives in the URL, not in local state: opening an app
// navigates to its canonical /<pluginId>:<tabId> route, so reload, a
// copied link and Back/Forward all restore the same identity, and the
// document title names the open app. selectedKey "" (the /apps route)
// shows the launcher grid on desktop and the home screen on mobile;
// an open app gets the full pane under OpenAppHeader either way — except
// the page a chat action opens beside the conversation in the split.
export function PluginAppsView({
  tabs,
  plugins = [],
  status,
  selectedKey,
  onSplit,
  onOpen,
  onClose,
  onAddPlugin,
  onManagePlugins,
  onDesktop,
  meId = "",
  onCloseSplit,
  onPaneWidth,
}: {
  tabs: PluginTab[]
  plugins?: InstalledPluginInfo[]
  status: PluginsViewStatus
  /** Key of the route-selected tab ("" when none — the /apps route). */
  selectedKey: string
  onSplit?: (tab: PluginTab) => void
  onOpen: (tab: PluginTab) => void
  onClose: () => void
  /** Where "Ajouter une application" leads (the extensions manager). */
  onAddPlugin: () => void
  onManagePlugins: () => void
  onDesktop?: () => void
  /** The signed-in account: names the browser's copy of a plugin database. */
  meId?: string
  /** Close the split pane this app fills (a page asked for it). */
  onCloseSplit?: () => void
  /** Resize the split around this pane (a page asked for a share). */
  onPaneWidth?: (share: number) => void
}) {
  const { tr } = useDashboardText()
  const [favorites, setFavorites] = useState<string[]>(() => readFavorites())
  const [recents, setRecents] = useState<AppRecent[]>(() => readRecents())
  const [configOpenFor, setConfigOpenFor] = useState<string | null>(null)
  const active = useMemo(
    () => tabs.find((tab) => tab.key === selectedKey) ?? null,
    [tabs, selectedKey],
  )
  const activePlugin = useMemo(
    () =>
      active
        ? (plugins.find((plugin) => plugin.pluginId === active.pluginId) ??
          null)
        : null,
    [plugins, active],
  )
  const canConfigure = Boolean(activePlugin && pluginHasSettings(activePlugin))
  // A chat action opened this page: the pane's URL says which other path
  // to render and which conversation the page is told about.
  const paneNav = usePaneNav()
  const paneSearch = paneNav.search
  const launch = useMemo(
    () => (active ? parsePluginLaunch(paneSearch) : null),
    [active, paneSearch],
  )
  const shown = useMemo(
    () => (active && launch?.path ? { ...active, path: launch.path } : active),
    [active, launch?.path],
  )
  // A chat action opened this page beside the conversation, and it is
  // still a split pane: no app header. The split's own bar (the switcher
  // on phones) leaves or closes it, and "back to the apps" has no meaning
  // for a page bound to the chat — the header would only spend the pane's
  // height. Maximized out of the split, the page is an ordinary app page
  // again and the header returns.
  const quickActionPane =
    launch !== null &&
    (launch.actionId !== null || launch.threadId !== null) &&
    onCloseSplit !== undefined
  // The page asked for another of the plugin's paths: the pane's own URL
  // changes (a reload of the frame), not the pair's history.
  const navigate = useCallback(
    (path: string) => {
      paneNav.pushSearch({ [PARAM_PLUGIN_PATH]: path }, { replace: true })
    },
    [paneNav],
  )
  // Opening an app (tile, deep link, search hit) makes it the newest
  // recent; the launcher reads the same list. Guarded on the head entry so
  // re-renders and refreshes never churn storage.
  const activeKey = active?.key
  useEffect(() => {
    if (!activeKey || recents[0]?.key === activeKey) return
    const next = pushRecent(recents, activeKey, Date.now())
    setRecents(next)
    writeRecents(next)
  }, [activeKey, recents])
  const activePluginId = active?.pluginId ?? null
  useEffect(() => {
    setConfigOpenFor((current) =>
      current !== null && current !== activePluginId ? null : current,
    )
  }, [activePluginId])
  const onToggleFavorite = (tab: PluginTab) => {
    const next = toggleFavorite(favorites, tab.key)
    setFavorites(next)
    writeFavorites(next)
  }

  // Full-screen load/error states only when there is nothing to show yet.
  // A failed refresh (or a loading one) with tabs already on screen keeps
  // the view: the tabs are the last good data, the state becomes a banner.
  if (tabs.length === 0 && status.status !== "ready") {
    return (
      <Box
        className="ob-scroll"
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          p: 3,
          height: "100%",
          boxSizing: "border-box",
        }}
      >
        <AppsLoadState status={status} />
      </Box>
    )
  }
  if (tabs.length === 0) {
    return (
      <Box
        className="ob-scroll"
        sx={{ p: 3, maxWidth: 640, mx: "auto", width: "100%" }}
      >
        <Stack spacing={1.5}>
          <Typography variant="body2" color="textSecondary">
            {tr("Aucune application pour l’instant. Les extensions qui livrent une page de tableau de bord apparaissent ici une fois installées et activées; certaines extensions fonctionnent directement dans les conversations, sans interface.")}
          </Typography>
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
            <Button
              variant="contained"
              startIcon={<AddIcon width={18} height={18} />}
              onClick={() => onAddPlugin()}
            >
              {tr("Ajouter une application")}
            </Button>
            <Button variant="outlined" onClick={() => onManagePlugins()}>
              {tr("Gérer les extensions")}
            </Button>
          </Stack>
          {status.refreshing ? (
            <Typography variant="caption" color="textSecondary">
              {tr("Actualisation…")}
            </Typography>
          ) : null}
        </Stack>
      </Box>
    )
  }
  const closePane = onCloseSplit ?? onClose
  const openApp = (tab: PluginTab | null) =>
    tab ? (
      <>
        {quickActionPane ? null : (
          <OpenAppHeader
            tab={tab}
            favorite={favorites.includes(tab.key)}
            onClose={onClose}
            onToggleFavorite={onToggleFavorite}
            onOpenConfig={
              canConfigure && activePlugin
                ? () => setConfigOpenFor(activePlugin.pluginId)
                : undefined
            }
          />
        )}
        <AppsStaleBanner status={status} />
        <Box sx={{ flex: 1, minHeight: 0, minWidth: 0 }}>
          <PluginTabView
            key={JSON.stringify([tab.installId, tab.key, tab.path])}
            tab={tab}
            launch={launch}
            identity={meId}
            onNavigate={navigate}
            onClose={closePane}
            onPaneWidth={onPaneWidth}
          />
        </Box>
        {canConfigure &&
        activePlugin &&
        configOpenFor === activePlugin.pluginId ? (
          <PluginSettingsDialog
            key={activePlugin.pluginId}
            plugin={activePlugin}
            onRefresh={status.refresh}
            onClose={() => setConfigOpenFor(null)}
          />
        ) : null}
      </>
    ) : null
  if (!active) {
    return (
      <AppsLauncher
        onDesktop={onDesktop}
        onSplit={onSplit}
        tabs={tabs}
        status={status}
        favorites={favorites}
        recents={recents}
        onOpen={onOpen}
        onToggleFavorite={onToggleFavorite}
        onAddPlugin={onAddPlugin}
        onManagePlugins={onManagePlugins}
      />
    )
  }
  return <Stack sx={{ height: "100%", minHeight: 0 }}>{openApp(shown)}</Stack>
}
