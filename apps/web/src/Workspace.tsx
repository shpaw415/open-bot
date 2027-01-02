import { sourceText } from "./translate"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import ClickAwayListener from "@shpaw415/mui-lite/ClickAwayListener"
import Divider from "@shpaw415/mui-lite/Divider"
import Drawer from "@shpaw415/mui-lite/Drawer"
import IconButton from "@shpaw415/mui-lite/IconButton"
import { List, ListItemButton, ListItemText } from "@shpaw415/mui-lite/List"
import Menu from "@shpaw415/mui-lite/Menu"
import Paper from "@shpaw415/mui-lite/Paper"
import { CircularProgress } from "@shpaw415/mui-lite/Progress"
import Select from "@shpaw415/mui-lite/Select"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  memo,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"
import { createPortal, flushSync } from "react-dom"
import { guideName } from "../../../packages/ai/src/guide-names"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { DashboardButtons, useDashboardChat } from "./dashboard-host"
import { ChatSpeech, cancellable, eligibleReply, type DashboardChat, type DashboardComposer } from "./dashboard-chat"
import { coordinatedCapture, microphoneAvailable } from "./dashboard-microphone"
import { verifyDashboardSpeech } from "./dashboard-speech"
import { soleReview } from "./desktop/peer"
import AgentOrb from "./AgentOrb"
import { ThinkingIndicator } from "./AppearanceStage"
import {
  ThreadPlanReceipts,
  ThreadQuestionCards,
  ThreadQuestions,
  ThreadWaitingMark,
  useQuestions,
} from "./AgentQuestions"
import {
  ApiHttpError,
  api,
  clientId,
  type DesktopStatus,
  fetchThreadVikingProject,
  fetchUserThreadVikingProjects,
  fetchUserVikingProjects,
  getJson,
  isTeamLockedError,
  type Me,
  type ThreadProjectKind,
  type ThreadVikingProjectBinding,
  type UserVikingProject,
  waitForDesktop,
} from "./api"
import { type AppEntry, filterApps } from "./app-launcher"
import {
  paneSyncAction,
  patchSearch,
  searchParam,
  useBackLayer,
  useClosingPane,
  usePaneNav,
} from "./back-nav"
import {
  type CouncilData,
  CouncilOverlay,
  CouncilPane,
  councilRunning,
  councilRunningIds,
  councilSwitchPatch,
} from "./CouncilView"
import { type ComposerModel as Model, useComposerCatalogs } from "./composer-catalogs"
import type { CronJobInfo } from "./CronView"
import {
  chatActivityLabel,
  composerPrimaryActions,
  composerSlim,
  estimateReadingChromeShrinkPx,
  nextReadingMode,
  orbSizePx,
  orbState,
  READING_ENTER_PX,
  reconcileScrollAfterResize,
  shouldStopRecordingOnKeyDown,
  showWelcomeScreen,
  STOP_GUARD_MS,
  voiceMicLabel,
} from "./chat-controls"
import { ChatRenderers } from "./chat-renderers"
import { ChatMarkdown } from "./chat-markdown"
import {
  applyMessageDelta,
  type ChatMessage,
  chatLinkUrl,
  createStreamingTranscript,
  eventTouchesSession,
  isPendingTurn,
  lastHandoffStamp,
  type MediaMap,
  modelActivity,
  nearBottom,
  type PluginCardBlock,
  previewFrameSrc,
  readScreenOutcome,
  removeScreenOutcome,
  resolveScreenOutcome,
  RESUME_PROMPT,
  SCREEN_DONE_PROMPT,
  saveScreenOutcome,
  type ScreenOutcomeKind,
  type ScreenOutcomeRecord,
  type SendReceipt,
  type SendStatus,
  STALE_TURN_MS,
  screenCardState,
  screenHoldActions,
  showLivePreview,
  splitPluginCards,
  type TranscriptEntry,
  turnError,
  userMessageCount,
  visibleMessages,
  visibleText,
} from "./chat-view"
import { Chip } from "./chip"
import { chatContext, type ChatContext } from "./chat-context"
import { ContextMeter, ContextStatus } from "./ContextMeter"
import { ComposerPickers } from "./composer-controls"
import { SubscriptionUsagePill } from "./SubscriptionUsage"
import {
  activeProviderUsage,
  useProviderAccounts,
  useSubscriptionUsage,
} from "./subscription-usage"
import { useConversationExport } from "./conversation-export"
import { useConversations } from "./conversations"
import { useThreadDeletions } from "./thread-deletions"
import {
  clearComposerSeed,
  consumeComposerSeed,
  formatFrAgo,
  peekComposerSeed,
} from "./dashboard-data"
import {
  type CouncilSummary,
  type DelegationWatch,
  parseCouncilSummaries,
  parseDelegationWatches,
  threadCouncils,
} from "./delegations"
import { overlayDepth, useOverlayA11y } from "./dialog-a11y"
import { readDraft, writeDraft } from "./draft"
import { FilePreviewOverlay, FilePreviewPane } from "./FileView"
import { FilePreviewContext, filePathFromSrc } from "./file-view"
import {
  chatColumnWidth,
  isNarrowPane,
  useDebounced,
  useElementWidth,
  useEventStream,
  useMobile,
  useUnreadThreads,
  useViewportBelow,
} from "./hooks"
import {
  AddIcon,
  AttachFileIcon,
  BlockIcon,
  ChatIcon,
  CheckCircleIcon,
  CheckIcon,
  ChecklistIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ComputerIcon,
  ContentCopyIcon,
  DeleteIcon,
  DownloadIcon,
  EditIcon,
  FolderIcon,
  FolderOpenIcon,
  ForkRightIcon,
  GroupsIcon,
  MemoryIcon,
  MicIcon,
  MoreVertIcon,
  NotificationsIcon,
  DashboardIcon,
  PauseIcon,
  PlayArrowIcon,
  RefreshIcon,
  SearchIcon,
  SendIcon,
  StopIcon,
  TimerIcon,
  TuneIcon,
  VolumeOffIcon,
  VolumeUpIcon,
} from "./icons"
import { Projects } from "./ide/Projects"
import {
  type JoinedFile,
  pickJoinableFiles,
  promptParts,
  readJoinedFile,
} from "./join-file"
import { JoinedFiles } from "./joined-files"
import { createLatestGuard } from "./latest-guard"
import { MediaImage, MediaScopeProvider, type MediaSize } from "./MediaDownload"
import { MediaVault } from "./MediaVault"
import {
  forgetManifest,
  type MediaEntry,
  manifestEntries,
  mediaMapOf,
  mediaRefs,
  mediaSizesOf,
  mediaSourcesOf,
  readManifest,
  writeManifest,
} from "./media-manifest"
import {
  EMPTY_PAGE_META,
  infoPredatesWindow,
  MESSAGE_PAGE_SIZE,
  type MessagePageMeta,
  mergeOlderPage,
  mergeTailPage,
  pageMeta,
} from "./message-page"
import { MessageSkeletons } from "./message-skeletons"
import { useMessageReview } from "./middleware-review"
import {
  createSettingsSaver,
  type MeLike,
  type SettingsSaver,
} from "./model-effort"
import {
  idleSessionId,
  OPEN_THREAD_EVENT,
  seenThread,
  setNoticeFocus,
} from "./notify"
import {
  notifyPolicyUnsupported,
  type ThreadNotifyRule,
  setThreadRule,
  threadRule,
  useNotifyPolicy,
} from "./notify-policy"
import { OpenBotMark } from "./OpenBotMark"
import type { PersonaInfo } from "./Personalities"
import {
  clampPreviewWidth,
  PreviewEmbed,
  PreviewOverlay,
  PreviewPane,
  usePreviewPower,
} from "./PreviewView"
import { Providers } from "./Providers"
import { PlacementButtons } from "./dashboard-placements"
import { SelectedDestination } from "./dashboard-arrival"
import { PluginActionRow, runTarget } from "./plugin-actions"
import { usePluginEmbedsOptional } from "./plugin-embed-context"
import { ChatEmbeddedDrawer } from "./plugin-embeds"
import { type Command, shellRegistry } from "./plugin-commands"
import {
  CardActions,
  ChatSharing,
  Handoff,
  useMessageSharing,
} from "./plugin-handoff"
import { usePreferredViewer } from "./plugin-resources"
import { pluginTabs } from "./plugin-tabs"
import { type PluginCardSpec, PluginCards, usePlugins } from "./plugin-ui"
import { ProjectRefsContext } from "./project-refs"
import ReferenceOverlay from "./ReferenceOverlay"
import {
  collectPluginCommands,
  collectPluginMentionSources,
  detectMention,
  disambiguateRefItems,
  mentionSuggestions,
  type PluginMentionSource,
  type RefItemView,
  type RefSectionView,
  type SkillSummary,
  type Suggestion,
} from "./references"
import {
  PARAM_COUNCIL,
  PARAM_DRAFT,
  PARAM_FILEVIEW,
  PARAM_MEMBER,
  PARAM_PREVIEW,
  PARAM_SCREEN,
  PARAM_THREAD,
  type WorkspaceTab,
} from "./routes"
import {
  ScreenCard,
  ScreenOverlay,
  ScreenPane,
  ScreenStage,
} from "./ScreenView"
import { useMobileControl } from "./mobile-vnc/control"
import { ChromeProfilePicker } from "./ChromeProfilePicker"
import { viewerPathMatches } from "./chrome-profiles"
import { useViewerChoice } from "./mobile-vnc/choice"
import { Viewer } from "./mobile-vnc/Viewer"
import { PasswordRequest } from "./password-manager/PasswordManager"
import { PluginDelivery } from "./PluginDelivery"
import { CreatorCapabilities } from "./CreatorCapabilities"
import { SecretDock } from "./SecretDock"
import {
  mergeSandboxSessions,
  type SandboxProfileEntry,
  type SandboxThreadInfo,
  sandboxExpiryLabel,
} from "./sandbox"
import { fitSidePanes, minPaneWidth, type SidePane } from "./side-panes"
import Stack from "./stack"
import { TeachDialog } from "./TeachDialog"
import { TeachSuggestion } from "./TeachSuggestion"
import TextField from "./TextField"
import {
  compactHomePath,
  isLocalProjectRef,
  localProjectRef,
  ThreadProjectPicker,
} from "./ThreadProjectPicker"
import { ThreadRelayDialog } from "./ThreadRelayDialog"
import { Tip } from "./Tip"
import { chatLesson, type Demonstration, repeatedRequest } from "./teach"
import { THREADS_UI } from "./texts"
import {
  createThreadDraftId,
  defaultThreadDraftFields,
  isThreadDraftId,
  readLastChatTarget,
  type ThreadDraft,
  type ThreadDraftPatch,
  threadDraftClient,
  threadDraftTitle,
  writeLastChatTarget,
} from "./thread-draft-sync"
import {
  applySessionStatusEvent,
  computeThreadBusySince,
  mergeSessionStatusSnapshot,
  removeSessionStatus,
  type SessionStatus,
  ThreadBusyIndicator,
} from "./thread-busy"
import {
  expandFolder,
  groupThreads,
  parseCollapsedFolders,
} from "./thread-folders"
import { publishThreadInfos } from "./thread-info"
import { dropQueueItem, isQueueItemGone, reviewedMessage } from "./thread-queue"
import {
  councilReceipt,
  QueueDock,
  type ThreadQueueFileView,
  type ThreadQueueItemView,
  WorkLine,
} from "./thread-timeline"
import { timelineRows } from "./timeline"
import { startVoiceStream } from "./voice-stream-client"

// the IDE keeps its own state; memo keeps workspace renders (streaming ticks,
// status polls) from re-rendering its whole tree
const MemoProjects = memo(Projects)

const BUILTIN_PERSONA_NAMES: Record<string, string> = {
  assistant: "Assistant",
  "plugin-creator": "Open-bot Plugin Creator",
}

// GET /api/thread-model: effective values for the picker plus the explicit
// per-thread pick (null halves follow the desktop default).
type ThreadModelPayload = {
  model?: {
    providerID?: string | null
    modelID?: string | null
    thinkingEffort?: string | null
  }
  thread?: {
    providerID?: string | null
    modelID?: string | null
    thinkingEffort?: string | null
  } | null
}
type ProjectMention = {
  id: string
  name: string
  path: string
  category?: "shared" | "plugins" | "general"
  shared?: boolean
  createdAt?: number
}
type PackReferenceBundle = {
  packs: RefItemView[]
  docs: RefItemView[]
  mcp: RefItemView[]
  tours: RefItemView[]
}
const emptyPackRefs: PackReferenceBundle = {
  packs: [],
  docs: [],
  mcp: [],
  tours: [],
}
type ReportMention = {
  plugin: string
  open: number
  total: number
}
type PluginMention = {
  pluginId: string
  name: string
  description: string
  enabled: boolean
}
type SessionInfo = {
  id: string
  title?: string
  parentID?: string
  time?: { created?: number; updated?: number }
}
type ThreadDirInfo = {
  id: string
  name: string
  createdAt: number
  /** Local or team project this folder's threads are about (absent on older planes). */
  project?: {
    id: string
    slug: string
    name: string
    archived?: boolean
    kind?: ThreadProjectKind
    path?: string
  } | null
}
const FOLDERS_COLLAPSED_KEY = "ob-thread-folders-collapsed"
/** The manifest request is small; a control plane that cannot answer must not hold images back for long. */
const MEDIA_REQUEST_MS = 4000

type Phase = "starting" | "running" | "sleeping"
type LocalReceipt = SendReceipt & { sessionId: string }

function SendMark({ mark }: { mark: SendStatus }) {
  const { THREADS_UI, tr } = useDashboardText()
  const label =
    mark === "sending"
      ? "Sending"
      : mark === "sent"
        ? "Sent"
        : mark === "queued"
          ? THREADS_UI.queued
          : tr("Not sent")
  return (
    <span
      className={`ob-send-mark${mark === "sent" ? " ob-send-mark-sent" : ""}${mark === "failed" ? " ob-send-mark-failed" : ""}`}
      role="img"
      title={label}
      aria-label={label}
    >
      {mark === "sending" ? (
        <CircularProgress size={1} />
      ) : mark === "sent" ? (
        <CheckCircleIcon width={16} height={16} />
      ) : mark === "queued" ? (
        <TimerIcon width={16} height={16} />
      ) : (
        <BlockIcon width={16} height={16} />
      )}
    </span>
  )
}

function messageKey(
  message: ChatMessage & { sentAt?: number | null },
  index: number,
): string {
  const id = message.info?.id
  if (id) return id
  const role = message.info?.role ?? "m"
  if (message.sentAt != null) return `${index}:${role}:${message.sentAt}`
  return `${index}:${role}:${visibleText(message).slice(0, 48)}`
}

function AppLauncher({
  sessionId,
  disabled,
  onError,
  canLaunch,
  fr = true,
}: {
  sessionId: string
  disabled: boolean
  onError: (message: string) => void
  canLaunch?: () => boolean
  fr?: boolean
}) {
  const { tr } = useDashboardText()
  const [query, setQuery] = useState("")
  const [apps, setApps] = useState<AppEntry[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const loadedAtRef = useRef(0)
  const anchorRef = useRef<HTMLDivElement | null>(null)

  const load = useCallback(
    async (force: boolean) => {
      if (!force && Date.now() - loadedAtRef.current < 30_000) return
      try {
        const body = await api<{ apps: AppEntry[] }>("/api/desktop/apps")
        setApps(body.apps)
        loadedAtRef.current = Date.now()
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err))
      }
    },
    [onError],
  )

  const suggestions = useMemo(() => filterApps(apps, query), [apps, query])

  const launch = useCallback(
    async (app: AppEntry) => {
      if (busy || disabled || (canLaunch && !canLaunch())) return
      setOpen(false)
      setBusy(true)
      try {
        await api("/api/desktop/apps/launch", {
          method: "POST",
          body: JSON.stringify({ sessionId, appId: app.id }),
        })
        setQuery("")
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [sessionId, onError, busy, disabled, canLaunch],
  )

  return (
    <Box
      ref={anchorRef}
      sx={{ display: "flex", gap: 0.5, alignItems: "center", flexWrap: canLaunch ? "wrap" : "nowrap" }}
    >
      <TextField
        placeholder={fr ? "Ouvrir une application…" : "Open an application…"}
        aria-label={fr ? "Ouvrir l’application" : "Open application"}
        value={query}
        disabled={disabled || busy}
        sx={{ width: 170 }}
        onFocus={() => {
          setOpen(true)
          void load(false)
        }}
        onChange={(event) => {
          setQuery(event.currentTarget.value)
          setOpen(true)
          void load(false)
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false)
          if (event.key === "ArrowDown") setOpen(true)
          if (event.key === "Enter" && suggestions[0] && !busy) {
            void launch(suggestions[0])
          }
        }}
      />
      {canLaunch ? (
        <div className="ob-mvnc-actions" style={{width:"100%"}}>
          {open && suggestions.map(app => (
            <button type="button" key={app.id} disabled={busy || disabled} onClick={() => void launch(app)}>
              {app.name}
            </button>
          ))}
        </div>
      ) : <>
      <Tip
        title={
          suggestions[0]
            ? tr("Launch {0}", suggestions[0].name)
            : tr("Tapez pour choisir une application")
        }
      >
        <Button
          size="small"
          variant="text"
          startIcon={busy ? <CircularProgress size={1} /> : <PlayArrowIcon />}
          disabled={disabled || busy || !suggestions[0]}
          onClick={() => {
            const app = suggestions[0]
            if (app) void launch(app)
          }}
        >
          {tr("Launch")}
        </Button>
      </Tip>
      <Menu
        open={open && suggestions.length > 0}
        anchorEl={anchorRef}
        onClose={() => setOpen(false)}
      >
        {suggestions.map((app) => (
          <ListItemButton key={app.id} onClick={() => void launch(app)}>
            <PlayArrowIcon />
            <ListItemText
              primary={app.name}
              secondary={app.name === app.id ? undefined : app.id}
            />
          </ListItemButton>
        ))}
      </Menu>
      </>}
    </Box>
  )
}

type PluginRenderer = {
  title: string
  spec: PluginCardSpec[]
  commands: Command[]
}

function PluginCardBlockView({
  block,
  renderers,
}: {
  block: PluginCardBlock
  renderers: Map<string, PluginRenderer>
}) {
  const renderer = renderers.get(
    block.plugin ? `${block.plugin}:${block.type}` : block.type,
  )
  if (renderer) {
    return (
      <>
        <PluginCards spec={renderer.spec} data={block.data} />
        <CardActions block={block} commands={renderer.commands} />
      </>
    )
  }
  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Typography variant="caption" color="textSecondary">
        {block.plugin || "plugin"}
        {block.type ? ` · ${block.type}` : ""}
      </Typography>
      <Typography
        variant="body2"
        component="pre"
        sx={{
          whiteSpace: "pre-wrap",
          m: 0,
          fontSize: 13,
          maxHeight: 260,
          overflowY: "auto",
        }}
      >
        {JSON.stringify(block.data, null, 2).slice(0, 4000)}
      </Typography>
    </Paper>
  )
}

const PluginSegments = memo(function PluginSegments({
  assistantStreaming,
  messageId,
  text,
  renderers,
}: {
  text: string
  messageId?: string
  assistantStreaming?: boolean
  renderers: Map<string, PluginRenderer>
}) {
  const segments = splitPluginCards(text)
  if (segments.length === 1 && segments[0]?.kind === "text") {
    return (
      <ChatMarkdown
        assistantStreaming={assistantStreaming}
        messageId={messageId}
        segmentIndex={0}
        text={(segments[0].text ?? "").trim()}
      />
    )
  }
  const parts = segments.map((segment, index) => ({
    id:
      segment.kind === "text"
        ? `text-${index}`
        : `card-${segment.block.plugin}-${segment.block.type}-${index}`,
    index,
    segment,
  }))
  return (
    <>
      {parts.map((part) =>
        part.segment.kind === "text" ? (
          part.segment.text.trim() ? (
            <ChatMarkdown
              assistantStreaming={assistantStreaming}
              messageId={messageId}
              segmentIndex={part.index}
              key={part.id}
              text={part.segment.text.trim()}
            />
          ) : null
        ) : (
          <PluginCardBlockView
            key={part.id}
            block={part.segment.block}
            renderers={renderers}
          />
        ),
      )}
    </>
  )
})

function threadTime(session: SessionInfo): number {
  return session.time?.updated ?? session.time?.created ?? 0
}

function threadCreated(session: SessionInfo): number {
  return session.time?.created ?? 0
}

function threadTitle(session: SessionInfo, tr = sourceText): string {
  return session.title?.trim() || tr.label("chat.new")
}

/** Sleep ends the whole environment; name the cost before cutting live work. */
function sleepBusyConfirmText(count: number, tr = sourceText): string {
  if (!tr.fr) return `The entire environment will go to sleep. ${count} ${count === 1 ? "conversation is" : "conversations are"} still running. Continue?`
  return tr("L’environnement complet sera mis en veille. {0} conversation{1} en cours de traitement — mettre en veille quand même?", count, count > 1 ? "s sont" : " est")
}

function Dock({
  target,
  children,
}: {
  target: HTMLElement | null
  children: ReactNode
}) {
  if (target) return createPortal(children, target)
  return children
}

function IdeThreadBar({
  sessions,
  sessionId,
  drafts,
  activeDraftId,
  actionBusy,
  onSelect,
  onOpenDraft,
  onCreate,
}: {
  sessions: SessionInfo[]
  sessionId: string
  drafts: ThreadDraft[]
  activeDraftId: string
  actionBusy: boolean
  onSelect: (id: string) => void
  onOpenDraft: (id: string) => void
  onCreate: () => void
}) {
  const { THREAD, THREADS_UI, tr } = useDashboardText()
  const activeDraft = !sessionId
    ? drafts.find((item) => item.id === activeDraftId) ?? null
    : null
  const selectValue = sessionId
    ? sessionId
    : activeDraft
      ? `draft:${activeDraft.id}`
      : ""
  return (
    <Stack
      direction="row"
      spacing={0.5}
      alignItems="center"
      sx={{
        px: 1,
        py: 0.5,
        flexShrink: 0,
        borderBottom: "1px solid",
        borderColor: "divider",
        bgcolor: "background.paper",
      }}
    >
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Select
          name="ide-thread"
          label={tr("Thread")}
          value={selectValue}
          disabled={actionBusy || (sessions.length === 0 && drafts.length === 0)}
          onSelect={(value) => {
            if (!value) return
            if (value.startsWith("draft:")) onOpenDraft(value.slice(6))
            else onSelect(value)
          }}
        >
          {[
            <option key="none" value="">
              {sessions.length === 0 && drafts.length === 0
                ? tr.label("chat.empty")
                : tr.label("chat.select")}
            </option>,
            ...drafts.map((item) => (
              <option key={`draft:${item.id}`} value={`draft:${item.id}`}>
                {`${THREADS_UI.draftBadge} · ${threadDraftTitle(item) || THREAD.untitled}`}
              </option>
            )),
            ...sessions.map((item) => (
              <option key={item.id} value={item.id}>
                {threadTitle(item, tr)}
              </option>
            )),
          ]}
        </Select>
      </Box>
      <Tip title={tr.label("chat.new")}>
        <IconButton
          size="small"
          aria-label={tr.label("chat.new")}
          disabled={actionBusy}
          onClick={onCreate}
        >
          <AddIcon width={18} height={18} />
        </IconButton>
      </Tip>
    </Stack>
  )
}

function threadSubtitle(label: string, ts: number, tr = sourceText) {
  const ago = formatFrAgo(ts, undefined, tr)
  return (
    <span className="ob-thread-subtitle">
      <span className="ob-thread-context" title={label}>
        {label}
      </span>
      {ago && <span> · {ago}</span>}
    </span>
  )
}

function formatWhen(ts: number | null, tr = sourceText): string {
  if (!ts) return "—"
  return new Date(ts).toLocaleString(tr.locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function cronSchedule(job: CronJobInfo, tr = sourceText): string {
  if (job.kind === "cron") return job.cronExpr ?? ""
  if (job.kind === "every") {
    const seconds = job.everySeconds ?? 0
    if (seconds >= 86400 && seconds % 86400 === 0)
      return tr("tous les {0} j", seconds / 86400)
    if (seconds >= 3600 && seconds % 3600 === 0)
      return tr("toutes les {0} h", seconds / 3600)
    if (seconds >= 60 && seconds % 60 === 0)
      return tr("toutes les {0} min", seconds / 60)
    return tr("toutes les {0} s", seconds)
  }
  return tr("une fois, le {0}", formatWhen(job.atMs, tr))
}

type BubbleViewProps = {
  dashboardChat: DashboardChat | null
  streaming: boolean
  entry: TranscriptEntry
  tourThread?: string
  displayOverride?: {text: string | null; sources: string[]}
  tourFr?: boolean
  index: number
  bubbleKey: string
  speechKey: string | null
  speechLoading: string | null
  lastHandoff: number
  held: boolean
  lastHandoffOutcome: "none" | ScreenOutcomeKind
  touchScreen: boolean
  onTouchScreen?: () => void
  screenLive: boolean
  screenPath: string
  screenError: string
  screenOpened: boolean
  screenReloadKey: number
  running: boolean
  sending: boolean
  stopping: boolean
  controlBusy: boolean
  renderers: Map<string, PluginRenderer>
  onTakeControl: () => void
  onScreenDone: () => void
  onReleaseSilent: () => void
  onScreenLater: () => void
  onScreenResume: () => void
  onOpenScreen: () => void
  onCloseScreen: () => void
  onScreenRetry: () => void
  onStartDesktop: () => void
  onOpenPreview: () => void
  onOpenCouncil: (name: string) => void
  previewLive: boolean
  previewOpened: boolean
  previewSrc: string
  previewError: string
  /** Name of the council currently open in the viewer ("" = none). */
  openedCouncil: string
  onSpeak: (key: string, text: string) => void
  onStopSpeak: () => void
  onSplit: (messageId: string) => void
  onTeach?: (messageId: string) => void
  teachLabel: string
  /** This bubble's split is copying right now (its icon spins). */
  splitting: boolean
  /** A split is in flight somewhere, or a turn is being sent/stopped. */
  splitDisabled: boolean
}

const MessageBubble = memo(function MessageBubble({
  dashboardChat,
  streaming,
  displayOverride,
  tourThread,
  tourFr,
  entry,
  index,
  bubbleKey,
  speechKey,
  speechLoading,
  lastHandoff,
  held,
  lastHandoffOutcome,
  screenLive,
  touchScreen,
  onTouchScreen,
  screenPath,
  screenError,
  screenOpened,
  screenReloadKey,
  running,
  sending,
  stopping,
  controlBusy,
  renderers,
  onTakeControl,
  onScreenDone,
  onReleaseSilent,
  onScreenLater,
  onScreenResume,
  onOpenScreen,
  onCloseScreen,
  onScreenRetry,
  onStartDesktop,
  onOpenPreview,
  onOpenCouncil,
  previewLive,
  previewOpened,
  previewSrc,
  previewError,
  openedCouncil,
  onSpeak,
  onStopSpeak,
  onSplit,
  onTeach,
  teachLabel,
  splitting,
  splitDisabled,
}: BubbleViewProps) {
  const { THREADS_UI, tr } = useDashboardText()
  const message = entry.message
  const reading = speechKey === bubbleKey || speechKey === message.lastMessageId
  const role = message.info?.role ?? "message"
  const visit = role==='assistant' && message.text.trim().match(/\[\[ob-tour:([a-z0-9.-]+)(?:\/([a-z0-9-]+))?(?::(highlight|continue))?\]\]$/)
  const mine = role === "user"
  const cardState = screenCardState({
    isLast: index === lastHandoff,
    held,
    outcome: index === lastHandoff ? lastHandoffOutcome : "none",
    running,
    screenLive,
    screenError,
    opened: screenOpened,
  })
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const receipt =
    mine && !message.images.length && !entry.pendingId && !entry.mark
      ? councilReceipt(message.text, tourFr ? "fr" : "en")
      : null
  const sharing = useMessageSharing(
    message.text,
    Boolean(
      !receipt &&
        message.text.trim() &&
        !entry.pendingId &&
        message.lastMessageId,
    ),
  )
  if (receipt) return receipt
  const copyMessage = () => {
    navigator.clipboard
      ?.writeText(message.text)
      .then(() => {
        setCopied(true)
        if (copyTimer.current !== null) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => setCopied(false), 2000)
      })
      .catch(() => {})
  }
  const copyButton = message.text.trim() ? (
    <Tip title={copied ? THREADS_UI.copiedMessage : THREADS_UI.copyMessage}>
      <IconButton
        size="small"
        aria-label={THREADS_UI.copyMessage}
        onClick={copyMessage}
      >
        {copied ? (
          <CheckCircleIcon width={15} height={15} />
        ) : (
          <ContentCopyIcon width={15} height={15} />
        )}
      </IconButton>
    </Tip>
  ) : null
  // Split ("new thread up to this message"): only on bubbles backed by a
  // real raw message — pending receipts have no server-side message yet.
  const splitButton =
    message.lastMessageId && !entry.pendingId ? (
      <Tip
        title={splitting ? THREADS_UI.splittingThread : THREADS_UI.splitThread}
      >
        <span>
          <IconButton
            size="small"
            aria-label={THREADS_UI.splitThread}
            disabled={splitDisabled}
            onClick={() => onSplit(message.lastMessageId)}
          >
            {splitting ? (
              <CircularProgress size={1.1} />
            ) : (
              <ForkRightIcon width={15} height={15} />
            )}
          </IconButton>
        </span>
      </Tip>
    ) : null
  const timeMark = message.sentAt ? (
    <time
      className="ob-bubble-time"
      dateTime={new Date(message.sentAt).toISOString()}
    >
      {formatWhen(message.sentAt, tr)}
    </time>
  ) : null
  return (
    <div className={`ob-msg ${mine ? "ob-msg-user" : "ob-msg-assistant"}`}>
      <Box
        title={mine ? tr("You") : "Agent"}
        className={`ob-bubble ${mine ? "ob-bubble-user" : "ob-bubble-assistant"}`}
      >
        <Box
          className="ob-md"
          ref={sharing.content}
          onContextMenu={(event) => {
            if (
              event.shiftKey ||
              (event.target instanceof Element &&
                event.target.closest("a,button,input,textarea,img,video,audio"))
            )
              return
            if (sharing.show?.()) event.preventDefault()
          }}
        >
          {message.keyHandoffBlocked ? (
            <div data-ob-ui-protected="true">
              {tr("Key verification cannot continue on the shared screen. If the key request is still active, cancel it. Ask for a new private entry card to continue.")}
            </div>
          ) : displayOverride && role === "assistant" ? <>
            <small>{displayOverride.text === null ? (tourFr ? "Masqué par" : "Hidden by") : (tourFr ? "Modifié par" : "Changed by")} {displayOverride.sources.join(", ")}</small>
            <div style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere"}}>{displayOverride.text}</div>
            <details><summary>{tourFr ? "Voir l’original" : "Show original"}</summary>
              <div style={{whiteSpace:"pre-wrap"}}>{message.text}</div>
            </details>
          </> : message.dashboardReply ? (
            <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{message.text}</div>
          ) : message.text.trim() ? (
            <PluginSegments
              assistantStreaming={role === "assistant" && !message.rendererExcluded ? streaming : undefined}
              messageId={message.lastMessageId}
              text={visit ? message.text.trim().slice(0, -visit[0].length) : message.text}
              renderers={renderers}
            />
          ) : null}
          {visit&&<button className="tour-entry" onClick={()=>window.dispatchEvent(new CustomEvent('ob-tour',{detail:{id:visit[1],step:visit[2],highlight:visit[3]==='highlight',thread:visit[3]==='continue'?tourThread:undefined}}))}>▷ {tourFr?'Montre-moi':'Show me'}</button>}
          {message.images.map((src) => (
            <MediaImage key={src} src={src} />
          ))}
          {message.handoff ? (
            <ScreenCard
              touch={touchScreen}
              fr={tourFr}
              onTouch={onTouchScreen}
              state={cardState}
              path={screenPath}
              error={screenError}
              timeLabel={message.sentAt ? formatWhen(message.sentAt, tr) : ""}
              reloadKey={screenReloadKey}
              takeDisabled={!running || sending || stopping || controlBusy}
              doneDisabled={!running || sending || stopping || controlBusy}
              onTakeControl={onTakeControl}
              onDone={onScreenDone}
              onReleaseSilent={onReleaseSilent}
              onLater={onScreenLater}
              onResume={onScreenResume}
              onOpenStage={onOpenScreen}
              onCloseStage={onCloseScreen}
              onRetry={onScreenRetry}
              onStartDesktop={onStartDesktop}
            />
          ) : null}
          {message.preview ? (
            <div className="ob-preview-note">
              {!previewLive ? (
                <Typography variant="body2" color="textSecondary">
                  {tr("Preview is in a later reply.")}
                </Typography>
              ) : previewOpened ? (
                <Typography variant="body2" color="textSecondary">
                  {tr("Preview is open.")}
                </Typography>
              ) : !running ? (
                <Typography variant="body2" color="textSecondary">
                  {tr("Start the desktop to view this preview.")}
                </Typography>
              ) : previewSrc ? (
                <PreviewEmbed src={previewSrc} onOpen={onOpenPreview} />
              ) : (
                <Typography variant="body2" color="textSecondary">
                  {previewError || tr("Opening preview…")}
                </Typography>
              )}
            </div>
          ) : null}
          {(message.councils.length > 0
            ? message.councils
            : message.council
              ? [message.council]
              : []
          ).map((slug) => (
            <div className="ob-preview-note" key={slug}>
              {openedCouncil === slug ? (
                <Typography variant="body2" color="textSecondary">
                  {tourFr ? "Conseil ouvert." : "Council is open."}
                </Typography>
              ) : !running ? (
                <Typography variant="body2" color="textSecondary">
                  {tourFr
                    ? "Démarrez l’environnement pour consulter ce conseil."
                    : "Start the desktop to view this council."}
                </Typography>
              ) : (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => onOpenCouncil(slug)}
                >
                  {message.councils.length > 1 || openedCouncil
                    ? tourFr
                      ? `Ouvrir le conseil : ${slug}`
                      : `Open council: ${slug}`
                    : tourFr
                      ? "Ouvrir le conseil"
                      : "Open council"}
                </Button>
              )}
            </div>
          ))}
        </Box>
      </Box>
      {mine ? (
        <div className="ob-msg-meta ob-msg-meta-user">
          {entry.mark ? <SendMark mark={entry.mark} /> : null}
          {timeMark}
          {copyButton}
          {sharing.button}
          {splitButton}
        </div>
      ) : message.text.trim() ? (
        <div className="ob-msg-meta">
          {copyButton}
          {sharing.button}
          {splitButton}
          {onTeach && message.lastMessageId && !entry.pendingId && !message.keyHandoffBlocked && (
            <Tip title={teachLabel}>
              <IconButton
                size="small"
                aria-label={teachLabel}
                onClick={() => onTeach(message.lastMessageId)}
              >
                <TimerIcon width={15} height={15} />
              </IconButton>
            </Tip>
          )}
          {dashboardChat && <DashboardButtons slot="chat.message.controls" chat={dashboardChat} message={message.lastMessageId} />}
          <Tip title={reading ? tr("Stop reading") : tr("Read out loud")}>
            <span>
              <IconButton
                size="small"
                aria-label={reading ? tr("Stop reading") : tr("Read out loud")}
                disabled={
                  !reading && (sending || stopping || speechLoading !== null)
                }
                onClick={() => {
                  if (reading) {
                    onStopSpeak()
                    return
                  }
                  onSpeak(message.lastMessageId || bubbleKey, message.text)
                }}
              >
                {reading && speechLoading ? (
                  <CircularProgress size={1.1} />
                ) : reading ? (
                  <StopIcon width={15} height={15} />
                ) : (
                  <VolumeUpIcon width={15} height={15} />
                )}
              </IconButton>
            </span>
          </Tip>
          {timeMark}
        </div>
      ) : timeMark || splitButton ? (
        <div className="ob-msg-meta">
          {splitButton}
          {timeMark}
        </div>
      ) : null}
    </div>
  )
})

function ThreadDeleteConfirmation({
  targets,
  cancel,
  confirm,
}: {
  targets: SessionInfo[]
  cancel: () => void
  confirm: () => void
}) {
  const { THREADS_UI, tr } = useDashboardText()
  const single = targets.length === 1
  return (
    <ClickAwayListener
      mouseEvent="onMouseDown"
      touchEvent="onTouchStart"
      onClickAway={cancel}
    >
      <fieldset
        className="ob-thread-delete-confirm"
        aria-label={
          single
            ? THREADS_UI.deleteTitle
            : THREADS_UI.deleteManyTitle(targets.length)
        }
        onKeyDown={(event) => {
          if (event.key === "Escape") cancel()
        }}
      >
        <p>
          {single
            ? THREADS_UI.deleteBody(threadTitle(targets[0], tr))
            : THREADS_UI.deleteManyBody(targets.length)}
        </p>
        <Button autoFocus size="small" variant="text" onClick={cancel}>
          {tr("Annuler")}
        </Button>
        <Button size="small" color="error" onClick={confirm}>
          {THREADS_UI.delete}
        </Button>
      </fieldset>
    </ClickAwayListener>
  )
}

const ThreadsPanel = memo(function ThreadsPanel({
  sessions,
  sessionId,
  loading,
  loadError,
  onRetryLoad,
  mobile,
  mid,
  open,
  personaLabel,
  personaName,
  drafts,
  activeDraftId,
  isDraftPendingSync,
  sandboxBySession,
  busySince,
  unread,
  actionBusy,
  selectMode,
  selectedIds,
  deleteConfirmation,
  dirs,
  threadDirMap,
  openMenuThreadId,
  openFolderMenuId,
  notifyFocus,
  actions,
}: {
  sessions: SessionInfo[]
  sessionId: string
  loading: boolean
  /** Last load failure; a failed load never renders as "no threads". */
  loadError: string
  onRetryLoad: () => void
  /** Phone: the history takes the full width. */
  mobile: boolean
  /** Mid-width desktop, or a chat column squeezed by side panes: overlay
   *  panel with a capped width. */
  mid?: boolean
  open: boolean
  personaLabel: (id: string) => string
  personaName: (id: string | undefined) => string
  drafts: ThreadDraft[]
  activeDraftId: string
  isDraftPendingSync: (id: string) => boolean
  sandboxBySession: ReadonlyMap<string, SandboxThreadInfo>
  busySince: ReadonlyMap<string, number | undefined>
  unread: ReadonlySet<string>
  actionBusy: boolean
  selectMode: boolean
  selectedIds: ReadonlySet<string>
  deleteConfirmation: ReactNode
  dirs: ThreadDirInfo[]
  threadDirMap: Record<string, string>
  openMenuThreadId?: string | null
  openFolderMenuId?: string | null
  notifyFocus: { sessionId: string; seq: number }
  actions: {
    select: (id: string) => void
    openDraft: (id: string) => void
    discardDraft: (id: string) => void
    menu: (item: SessionInfo, anchor: HTMLElement) => void
    create: () => void
    newFolder: () => void
    createIn: (dirId: string) => void
    folderMenu: (dir: ThreadDirInfo, anchor: HTMLElement) => void
    move: (sessionId: string, dirId: string | null) => void
    toggleSelectMode: () => void
    toggleSelect: (id: string) => void
    selectAll: () => void
    requestBatchDelete: () => void
  }
}) {
  const { THREAD, THREADS_UI, tr } = useDashboardText()
  const allSelected = sessions.length > 0 && selectedIds.size >= sessions.length
  const panelVisible = !((mobile || mid) && !open)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() =>
    parseCollapsedFolders(localStorage.getItem(FOLDERS_COLLAPSED_KEY)),
  )
  const [dragOver, setDragOver] = useState<string | null>(null)
  const [threadQuery, setThreadQuery] = useState("")
  // Filter off the critical path: the input stays live, the thread list
  // recomputes at a lower priority so a big list can never block typing.
  const deferredThreadQuery = useDeferredValue(threadQuery)
  const query = deferredThreadQuery.trim().toLowerCase()
  const groups = useMemo(
    () => groupThreads(sessions, dirs, threadDirMap, THREADS_UI.listTitle),
    [THREADS_UI, sessions, dirs, threadDirMap],
  )
  const visibleGroups = useMemo(() => {
    const all = Array.from(groups.values())
    if (!query) return all
    return all.flatMap((group) => {
      const items = group.items.filter(
        (item) =>
          threadTitle(item, tr).toLowerCase().includes(query) ||
          personaLabel(item.id).toLowerCase().includes(query),
      )
      return items.length ? [{ ...group, items }] : []
    })
  }, [tr, groups, query, personaLabel])
  const visibleDrafts = useMemo(() => {
    if (!query) return drafts
    return drafts.filter((item) => {
      const title = (threadDraftTitle(item) || THREAD.untitled).toLowerCase()
      const persona = personaName(item.personaId).toLowerCase()
      const dirName = item.dirId
        ? (groups.get(item.dirId)?.label ?? "").toLowerCase()
        : ""
      return (
        title.includes(query) ||
        persona.includes(query) ||
        dirName.includes(query)
      )
    })
  }, [THREAD, drafts, query, personaName, groups])
  // Folder activity includes threads hidden by the current search.
  const groupActivity = useMemo(() => {
    type Activity = { unread: number; busy: number; busySince?: number }
    const counts = new Map<string, Activity>()
    for (const group of groups.values()) {
      const entry: Activity = { unread: 0, busy: 0 }
      counts.set(group.key, entry)
      for (const item of group.items) {
        if (unread.has(item.id) && !(item.id === sessionId && !document.hidden))
          entry.unread += 1
        if (busySince.has(item.id)) {
          entry.busy += 1
          const since = busySince.get(item.id)
          if (
            since !== undefined &&
            (entry.busySince === undefined || since < entry.busySince)
          ) {
            entry.busySince = since
          }
        }
      }
    }
    return counts
  }, [groups, unread, busySince, sessionId])
  const toggleCollapsed = (key: string) => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      localStorage.setItem(FOLDERS_COLLAPSED_KEY, JSON.stringify([...next]))
      return next
    })
  }
  // Only notification navigation reopens a collapsed folder (the notified
  // thread may sit inside one); collapsing the active thread's folder by hand
  // sticks across refreshes and thread switches. `seq` re-triggers per notice.
  const appliedFocusRef = useRef(0)
  useEffect(() => {
    if (!notifyFocus.seq || notifyFocus.seq === appliedFocusRef.current) return
    appliedFocusRef.current = notifyFocus.seq
    setCollapsed((current) => {
      const dirId = threadDirMap[notifyFocus.sessionId] ?? ""
      const next = expandFolder(current, dirId)
      if (next === current) return current
      localStorage.setItem(FOLDERS_COLLAPSED_KEY, JSON.stringify([...next]))
      return next
    })
  }, [notifyFocus, threadDirMap])
  const dropToGroup = (key: string) => (event: React.DragEvent) => {
    event.preventDefault()
    const id =
      event.dataTransfer.getData("application/x-ob-thread") ||
      event.dataTransfer.getData("text/plain")
    setDragOver(null)
    if (id) actions.move(id, key || null)
  }
  const overGroup = (key: string) => (event: React.DragEvent) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = "move"
    if (dragOver !== key) setDragOver(key)
  }
  const renderRow = (item: SessionInfo) => (
    <Box
      key={item.id}
      className={`ob-thread-row${openMenuThreadId === item.id ? " is-menu-open" : ""}`}
      draggable={!selectMode}
      onContextMenu={(event) => {
        if (selectMode) return
        event.preventDefault()
        actions.menu(item, event.currentTarget)
      }}
      onDragStart={(event) => {
        event.dataTransfer.setData("application/x-ob-thread", item.id)
        event.dataTransfer.setData("text/plain", item.id)
        event.dataTransfer.effectAllowed = "move"
      }}
      onDragEnd={() => setDragOver(null)}
      sx={{
        position: "relative",
        display: "flex",
        alignItems: "center",
      }}
    >
      {selectMode ? (
        <CheckBox
          checked={selectedIds.has(item.id)}
          aria-label={tr("Sélectionner {0}", threadTitle(item, tr))}
          onClick={(event) => event.stopPropagation()}
          onChange={() => actions.toggleSelect(item.id)}
          sx={{ ml: 1.25, mr: 0.25 }}
        />
      ) : null}
      <ListItemButton
        className={`ob-thread-row-btn${selectMode ? " is-select" : ""}`}
        selected={!selectMode && item.id === sessionId}
        onClick={() =>
          selectMode ? actions.toggleSelect(item.id) : actions.select(item.id)
        }
        sx={{ flex: 1, minWidth: 0 }}
      >
        <ListItemText
          primary={
            <span className="ob-thread-label">
              {unread.has(item.id) &&
              !(item.id === sessionId && !document.hidden) ? (
                <span
                  className="ob-unread-dot"
                  role="img"
                  aria-label={tr("Non lu")}
                />
              ) : null}
              <ThreadWaitingMark threadId={item.id} />
              <span className="ob-thread-title">{threadTitle(item, tr)}</span>
              {sandboxBySession.get(item.id) ? (
                <Chip
                  label={tr("Bac à sable")}
                  size="small"
                  variant="outlined"
                  title={`${sandboxBySession.get(item.id)?.profile} · ${sandboxExpiryLabel(sandboxBySession.get(item.id)?.expiresAt ?? 0, Date.now(), tr.fr)}`}
                />
              ) : null}
            </span>
          }
          secondary={threadSubtitle(personaLabel(item.id), threadTime(item), tr)}
          SlotProps={{
            primary: {
              className: "ob-thread-primary",
            } as never,
          }}
        />
        {busySince.has(item.id) ? (
          <ThreadBusyIndicator
            since={busySince.get(item.id)}
            active={panelVisible}
          />
        ) : null}
      </ListItemButton>
      {selectMode ? null : (
        <IconButton
          className="ob-thread-row-menu"
          size="small"
          aria-label={THREADS_UI.actionsFor(threadTitle(item, tr))}
          onClick={(event) => {
            event.stopPropagation()
            actions.menu(item, event.currentTarget)
          }}
          sx={{
            position: "absolute",
            right: 4,
            top: "50%",
            transform: "translateY(-50%)",
          }}
        >
          <MoreVertIcon width={18} height={18} />
        </IconButton>
      )}
    </Box>
  )

  return (
    <Paper
      className="ob-history-panel"
      variant="outlined"
      sx={{
        // Give the chat room on small laptops: below 1200px the history is a
        // swap-in overlay, never a second permanent column.
        width: mobile
          ? "100%"
          : mid
            ? "min(360px, 100%)"
            : "clamp(240px, 19vw, 264px)",
        flexShrink: 0,
        minHeight: 0,
        display: (mobile || mid) && !open ? "none" : "flex",
        flexDirection: "column",
      }}
    >
      <Stack
        direction="row"
        spacing={0.5}
        alignItems="center"
        sx={{ px: 1.5, py: 0.75 }}
      >
        {deleteConfirmation ?? (selectMode ? (
          <>
            <CheckBox
              checked={allSelected}
              aria-label={tr("Tout sélectionner")}
              onChange={() => actions.selectAll()}
              sx={{ p: 0.5, mr: 0.5 }}
            />
            <Typography variant="subtitle2" component="p" sx={{ flex: 1 }}>
              {THREADS_UI.selectedCount(selectedIds.size)}
            </Typography>
            <Tip title={tr("Supprimer la sélection")}>
              <IconButton
                size="small"
                aria-label={tr("Supprimer la sélection")}
                color="error"
                disabled={selectedIds.size === 0}
                onClick={actions.requestBatchDelete}
              >
                <DeleteIcon width={18} height={18} />
              </IconButton>
            </Tip>
            <Tip title={tr("Annuler la sélection")}>
              <IconButton
                size="small"
                aria-label={tr("Annuler la sélection")}
                onClick={actions.toggleSelectMode}
              >
                <CloseIcon width={18} height={18} />
              </IconButton>
            </Tip>
          </>
        ) : (
          <>
            <Typography
              variant="subtitle2"
              component="h2"
              sx={{ flex: 1, fontSize: "17px", fontWeight: 600 }}
            >
              {tr("Historique")}
            </Typography>
            <Tip title={tr("Sélectionner les conversations")}>
              <IconButton
                size="small"
                aria-label={tr("Sélectionner les conversations")}
                disabled={actionBusy || sessions.length === 0}
                onClick={actions.toggleSelectMode}
              >
                <ChecklistIcon width={18} height={18} />
              </IconButton>
            </Tip>
            <Tip title={tr("Nouveau dossier")}>
              <IconButton
                size="small"
                aria-label={tr("Nouveau dossier")}
                disabled={actionBusy}
                onClick={actions.newFolder}
              >
                <FolderIcon width={18} height={18} />
              </IconButton>
            </Tip>
          </>
        ))}
      </Stack>
      {/* Search + new thread live under the header so they are identifiable
          controls, not small icon-only affordances. The filter is a compact
          native field (real placeholder + aria-label): mui-lite's floating
          label geometry broke below the input edge at this height. It
          filters the threads already loaded on this device; it is not a
          server search. */}
      {selectMode || deleteConfirmation ? null : (
        <Box sx={{ px: 1, pt: 0.75, pb: 0.5 }}>
          <Stack spacing={0.75}>
            <label className="ob-filter-field">
              <SearchIcon width={14} height={14} />
              <input
                value={threadQuery}
                onChange={(event) => setThreadQuery(event.currentTarget.value)}
                placeholder={tr("Filtrer l’historique")}
                aria-label={tr.label("chat.filter")}
                type="search"
                autoComplete="off"
              />
              {threadQuery ? (
                <button
                  type="button"
                  className="ob-filter-clear"
                  aria-label={tr.label("chat.clearFilter")}
                  onClick={() => setThreadQuery("")}
                >
                  <CloseIcon width={13} height={13} />
                </button>
              ) : null}
            </label>
            <Button
              size="small"
              variant="contained"
              startIcon={<AddIcon width={16} height={16} />}
              disabled={actionBusy}
              onClick={actions.create}
              sx={{ minHeight: 40, borderRadius: "10px", boxShadow: "none" }}
            >
              {THREADS_UI.newThread}
            </Button>
          </Stack>
        </Box>
      )}
      <Divider />
      <Box sx={{ flex: 1, overflowY: "auto", overflowX: "clip", minHeight: 0 }}>
        {visibleDrafts.length > 0 && !selectMode ? (
          <List dense disablePadding>
            <Box className="ob-drafts-section" data-testid="ob-drafts-section">
              <div className="ob-drafts-heading">
                <span>{THREADS_UI.draftsSection}</span>
                <span className="ob-folder-count" aria-hidden>
                  {visibleDrafts.length}
                </span>
              </div>
              {visibleDrafts.map((item) => {
                const title = threadDraftTitle(item) || THREAD.untitled
                const dirLabel = item.dirId ? groups.get(item.dirId)?.label : ""
                const pending = isDraftPendingSync(item.id)
                const draftContext = [
                  personaName(item.personaId),
                  ...(dirLabel && !item.sandboxProfile ? [dirLabel] : []),
                ].join(" · ")
                return (
                  <Box
                    key={`draft:${item.id}`}
                    className="ob-thread-row ob-draft-row"
                    sx={{
                      position: "relative",
                      display: "flex",
                      alignItems: "center",
                    }}
                  >
                    <ListItemButton
                      className="ob-thread-row-btn"
                      selected={!sessionId && item.id === activeDraftId}
                      onClick={() => actions.openDraft(item.id)}
                      sx={{ flex: 1, minWidth: 0 }}
                    >
                      <ListItemText
                        primary={
                          <span className="ob-thread-label">
                            {pending ? (
                              <span
                                className="ob-draft-sync-dot"
                                role="img"
                                title={THREADS_UI.draftPendingSync}
                                aria-label={THREADS_UI.draftPendingSync}
                              />
                            ) : null}
                            <span className="ob-thread-title">{title}</span>
                            <Chip
                              label={THREADS_UI.draftBadge}
                              size="small"
                              variant="outlined"
                            />
                            {item.sandboxProfile ? (
                              <Chip
                                label={tr("Bac à sable")}
                                size="small"
                                variant="outlined"
                                title={item.sandboxProfile}
                              />
                            ) : null}
                          </span>
                        }
                        secondary={threadSubtitle(draftContext, item.updatedAt, tr)}
                        SlotProps={{
                          primary: {
                            className: "ob-thread-primary",
                          } as never,
                        }}
                      />
                    </ListItemButton>
                    <Tip title={THREADS_UI.discardDraft}>
                      <IconButton
                        className="ob-thread-row-menu"
                        size="small"
                        aria-label={THREADS_UI.discardDraftFor(title)}
                        onClick={(event) => {
                          event.stopPropagation()
                          actions.discardDraft(item.id)
                        }}
                        sx={{
                          position: "absolute",
                          right: 4,
                          top: "50%",
                          transform: "translateY(-50%)",
                        }}
                      >
                        <CloseIcon width={16} height={16} />
                      </IconButton>
                    </Tip>
                  </Box>
                )
              })}
            </Box>
          </List>
        ) : null}
        {loading && sessions.length === 0 ? (
          <Stack spacing={1} sx={{ p: 1 }}>
            <Skeleton height={36} />
            <Skeleton height={36} />
            <Skeleton height={36} />
          </Stack>
        ) : loadError && sessions.length === 0 ? (
          <Stack spacing={1} sx={{ p: 1.5 }}>
            <Typography variant="body2" color="textSecondary">
              {tr("Impossible de charger vos conversations. Vos échanges n’ont pas été supprimés. Réessayez dans un instant.")}
            </Typography>
            <Button size="small" variant="outlined" onClick={onRetryLoad}>
              {tr("Réessayer")}
            </Button>
          </Stack>
        ) : sessions.length === 0 && drafts.length === 0 ? (
          <Typography variant="body2" color="textSecondary" sx={{ p: 1.5 }}>
            {tr("Aucune conversation pour l’instant — envoyez un message ou créez-en une.")}
          </Typography>
        ) : (
          <List dense disablePadding>
            {sessions.length > 0 &&
              visibleGroups.map((group) => {
              const isCollapsed = collapsed.has(group.key)
              const dir = group.dir
              const activity = groupActivity.get(group.key)
              const project = dir?.project ?? null
              const projectIsLocal = Boolean(
                project &&
                  (project.kind === "local" || isLocalProjectRef(project.slug)),
              )
              const projectSameName = Boolean(
                dir &&
                  project &&
                  dir.name.trim().toLowerCase() ===
                    project.name.trim().toLowerCase(),
              )
              const projectPrimaryText = project
                ? projectSameName
                  ? projectIsLocal
                    ? project.path
                      ? compactHomePath(project.path)
                      : tr("Projet local")
                    : tr("Projet d’équipe")
                  : project.name
                : ""
              const projectKindTag = project
                ? project.archived
                  ? tr("Archivé")
                  : projectIsLocal
                    ? "Local"
                    : tr.fr ? "Équipe" : "Team"
                : ""
              const projectTooltip = project
                ? projectIsLocal
                  ? tr("Projet local : {0}{1}", project.name, project.path ? ` (${compactHomePath(project.path)})` : "")
                  : project.archived
                    ? tr("Projet d’équipe : {0} (archivé · lecture seule)", project.name)
                    : tr("Projet d’équipe (mémoire partagée) : {0}", project.name)
                : ""
              const countLabel = `${group.items.length} conversation${group.items.length > 1 ? "s" : ""}`
              const toggleAriaLabel = `${isCollapsed ? tr("Déplier") : tr("Replier")} ${group.label} (${countLabel}${projectTooltip ? ` · ${projectTooltip}` : ""})`
              const renderedItems = isCollapsed
                ? null
                : group.items.map(renderRow)
              return (
                <Box
                  key={group.key || "unfiled"}
                  className={`ob-folder-group${dragOver === group.key ? " ob-folder-dragover" : ""}`}
                  onDragOver={overGroup(group.key)}
                  onDragLeave={(event: React.DragEvent) => {
                    if (
                      event.currentTarget.contains(
                        event.relatedTarget as Node | null,
                      )
                    ) {
                      return
                    }
                    setDragOver((current) =>
                      current === group.key ? null : current,
                    )
                  }}
                  onDrop={dropToGroup(group.key)}
                >
                  <div
                    className={`ob-folder-header${openFolderMenuId === dir?.id && dir ? " is-menu-open" : ""}`}
                  >
                    <button
                      type="button"
                      className="ob-folder-toggle"
                      aria-expanded={!isCollapsed}
                      aria-label={toggleAriaLabel}
                      onClick={() => toggleCollapsed(group.key)}
                    >
                      <span className="ob-folder-top">
                        <span className="ob-folder-chevron" aria-hidden>
                          {isCollapsed ? (
                            <ChevronRightIcon width={14} height={14} />
                          ) : (
                            <ChevronDownIcon width={14} height={14} />
                          )}
                        </span>
                        {dir ? (
                          <span className="ob-folder-icon" aria-hidden>
                            {isCollapsed ? (
                              <FolderIcon width={14} height={14} />
                            ) : (
                              <FolderOpenIcon width={14} height={14} />
                            )}
                          </span>
                        ) : null}
                        <span className="ob-folder-name" title={group.label}>
                          {group.label}
                        </span>
                        <span className="ob-folder-count" aria-hidden>
                          {group.items.length}
                        </span>
                      </span>
                      {project ? (
                        <span
                          className={`ob-folder-project-sub${projectIsLocal ? " is-local" : " is-team"}${project.archived ? " is-archived" : ""}`}
                          title={projectTooltip}
                        >
                          {projectIsLocal ? (
                            <ComputerIcon width={12} height={12} aria-hidden />
                          ) : (
                            <MemoryIcon width={12} height={12} aria-hidden />
                          )}
                          <span className="ob-folder-project-name">
                            {projectPrimaryText}
                          </span>
                          {!(
                            projectSameName &&
                            !project.archived &&
                            ((projectIsLocal && !project.path) ||
                              !projectIsLocal)
                          ) ? (
                            <span className="ob-folder-project-kind">
                              {projectKindTag}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </button>
                    {isCollapsed &&
                    activity &&
                    (activity.unread > 0 || activity.busy > 0) ? (
                      <div className="ob-folder-status">
                        {activity.unread > 0 ? (
                          <>
                            <span
                              className="ob-unread-dot"
                              role="img"
                              aria-label={tr.fr ? `${activity.unread} non lu${activity.unread > 1 ? "s" : ""}` : `${activity.unread} unread`}
                            />
                            <Typography
                              variant="caption"
                              color="primary"
                              sx={{
                                flexShrink: 0,
                                fontWeight: 600,
                                fontSize: 11,
                              }}
                            >
                              {activity.unread}
                            </Typography>
                          </>
                        ) : null}
                        {activity.busy > 0 ? (
                          <ThreadBusyIndicator
                            since={activity.busySince}
                            showElapsed={false}
                            busyCount={activity.busy}
                            active={panelVisible}
                          />
                        ) : null}
                      </div>
                    ) : null}
                    {dir ? (
                      <div className="ob-folder-actions">
                        <Tip title={THREADS_UI.newThreadIn(dir.name)}>
                          <IconButton
                            size="small"
                            aria-label={THREADS_UI.newThreadIn(dir.name)}
                            disabled={actionBusy}
                            onClick={() => actions.createIn(dir.id)}
                            sx={{ p: 0.5 }}
                          >
                            <AddIcon width={14} height={14} />
                          </IconButton>
                        </Tip>
                        <Tip title={THREADS_UI.actionsForFolder(dir.name)}>
                          <IconButton
                            size="small"
                            aria-label={THREADS_UI.actionsForFolder(dir.name)}
                            onClick={(event) =>
                              actions.folderMenu(dir, event.currentTarget)
                            }
                            sx={{ p: 0.5 }}
                          >
                            <MoreVertIcon width={14} height={14} />
                          </IconButton>
                        </Tip>
                      </div>
                    ) : null}
                  </div>
                  {renderedItems ? (
                    dir ? (
                      <div className="ob-folder-items">{renderedItems}</div>
                    ) : (
                      renderedItems
                    )
                  ) : null}
                </Box>
              )
            })}
            {query &&
            visibleDrafts.length === 0 &&
            visibleGroups.length === 0 ? (
              <Typography variant="body2" color="textSecondary" sx={{ p: 1.5 }}>
                {tr("Aucune conversation chargée ne correspond à « ")}{threadQuery.trim()} ».
              </Typography>
            ) : null}
          </List>
        )}
      </Box>
    </Paper>
  )
})

type ComposerCommand = {
  plugin: string
  command: string
  title: string
  template: string
}

type ComposerButton = {
  plugin: string
  id: string
  label: string
  template: string
}

type ComposerValidator = {
  plugin: string
  pattern: string
  message: string
}

function validationMessage(text: string, validators: ComposerValidator[]) {
  for (const validator of validators) {
    try {
      if (new RegExp(validator.pattern).test(text)) return validator.message
    } catch {
      // Ignore malformed legacy plugin patterns.
    }
  }
  return null
}

const DRAFT_WRITE_DELAY = 400

/** The three states a conversation's ⋯ → Notifications natives… menu offers. */
const NOTIFY_RULE_CHOICES: [
  ThreadNotifyRule | null,
  keyof typeof THREADS_UI.nativeNotifyChoice,
][] = [
  [null, "inherit"],
  ["allow", "allow"],
  ["mute", "mute"],
]

function threadNotifyState(rule: ThreadNotifyRule | null, fr: boolean): string {
  return THREADS_UI.nativeNotifyState[rule ?? "inherit"](fr)
}

const READ_ALOUD_KEY = "ob-read-aloud"
// Click-to-talk limits: recordings below the floor cancel silently (guards
// accidental double-clicks), and the recorder force-stops at the ceiling to
// stay well under the upload cap.
const MIN_RECORD_MS = 250
const MAX_RECORD_MS = 180_000
// The recorder should acknowledge locally. Give batch uploads and provider
// processing their own budget beyond the built-in providers' 60s timeout.
const RECORDER_STOP_MS = 5_000
const BATCH_TRANSCRIPTION_MS = 120_000

// After a provider disconnect, auto-resume once per interrupted turn.
// Further retries use the banner's Resume button.
const RESUME_BLOCK_MS = 3 * 60_000
const RESUME_DELAY_MS = 6_000

// Keep the arrow-key highlighted popup row inside the scrollable popup view.
function scrollRowIntoView(list: HTMLElement | null, index: number) {
  if (!list) return
  const el = list.querySelectorAll("button")[index]
  if (!(el instanceof HTMLElement)) return
  const top = el.offsetTop
  const bottom = top + el.offsetHeight
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight)
    list.scrollTop = bottom - list.clientHeight
}

// Owns the composer draft and mention/slash popup state so every keystroke
// re-renders only this subtree, not the whole workspace.
function Composer({
  pendingRequest,
  context,
  sandboxWaiting,
  dashboardChat,
  dashboardComposer,
  quickAction,
  starterRef,
  sessionId,
  running,
  sending,
  reviewing,
  stopping,
  stopBusy,
  stopGuarded,
  canStop,
  fr,
  mobile,
  compact,
  reading,
  activityOrb,
  activityLabel,
  joined,
  rememberJoined,
  onError,
  onSubmit,
  onStop,
  baseSections,
  pluginButtons,
  pluginCommands,
  pluginValidators,
  pluginAccept,
  readAloud,
  onToggleReadAloud,
  sharedDraftRef,
  clearAcceptedRef,
  migrateDraft,
  skills,
  onEnsureSkills,
  packRefs,
  onEnsurePackRefs,
  projects,
  onEnsureProjects,
  reports,
  onEnsureReports,
  plugins,
  pluginMentionSources,
  models,
  model,
  onModel,
  effort,
  effortSaving,
  onEffort,
  userId,
  modelsError,
  connectAccount,
  onManageProviders,
  onReloadModels,
  deadThreadsRef,
  draftId,
  initialDraftText,
  externalDraftText,
  onDraftTextChange,
  onDraftTextFlush,
}: {
  sessionId: string
  dashboardChat: DashboardChat | null
  dashboardComposer: { current: DashboardComposer | null }
  draftId?: string
  initialDraftText?: string
  externalDraftText?: string
  onDraftTextChange?: (draftId: string, text: string) => void
  onDraftTextFlush?: (draftId: string) => void
  running: boolean
  sending: boolean
  reviewing: boolean
  stopping: boolean
  stopBusy: boolean
  stopGuarded: boolean
  canStop: boolean
  context: ChatContext
  sandboxWaiting: boolean
  fr: boolean
  mobile: boolean
  /** Narrow chat column (phone, or chat docked beside the IDE): the
      model/effort pickers move to their own designed second row. */
  compact: boolean
  /** The reader scrolled well up into history: slim to a one-line pill
      unless composing (focus, draft, attachments, voice). */
  reading: boolean
  /** Live turn phase for the mini orb inside the reading pill, with its
      factual label; null when no turn is running. At the bottom the
      parent renders the full-size orb row instead. */
  activityOrb: "thinking" | "working" | null
  activityLabel: string
  joined: JoinedFile[]
  rememberJoined: (next: JoinedFile[]) => void
  onError: (message: string) => void
  onSubmit: (text: string, files: JoinedFile[]) => Promise<boolean>
  pendingRequest?: { label: string; focus: () => void }
  onStop: () => void
  baseSections: RefSectionView[]
  pluginButtons: ComposerButton[]
  pluginCommands: ComposerCommand[]
  pluginValidators: ComposerValidator[]
  pluginAccept: string
  readAloud: boolean
  onToggleReadAloud: () => void
  starterRef: { current: ((text: string) => void) | null }
  quickAction: ReactNode
  sharedDraftRef: { current: string }
  clearAcceptedRef: { current: ((expected: string) => void) | null }
  migrateDraft: string
  skills: SkillSummary[]
  onEnsureSkills: () => void
  packRefs: PackReferenceBundle
  onEnsurePackRefs: () => void
  projects: ProjectMention[]
  onEnsureProjects: () => void
  reports: ReportMention[]
  onEnsureReports: () => void
  plugins: PluginMention[]
  pluginMentionSources: PluginMentionSource[]
  models: Model[]
  model: string
  onModel: (value: string) => void
  effort: string
  effortSaving: boolean
  onEffort: (value: string) => void
  userId: string
  modelsError: string
  connectAccount: ReactNode
  onManageProviders?: () => void
  onReloadModels: () => void
  deadThreadsRef?: { current: Set<string> }
}) {
  const { THREADS_UI, tr } = useDashboardText()
  // An example chosen while a draft exists must never silently replace it:
  // the seed stays staged until the user picks "replace" or "keep" — the
  // hint below the composer. Peeking (not consuming) keeps that choice
  // stable across the composer's remounts.
  const [skippedSeed, setSkippedSeed] = useState(() => {
    if (sessionId) return ""
    const seed = peekComposerSeed()
    const stored = readDraft(localStorage, sessionId) || initialDraftText || ""
    return stored && seed ? seed : ""
  })
  const seededInitRef = useRef("")
  const [draft, setDraft] = useState(() => {
    const stored =
      readDraft(localStorage, sessionId) || (!sessionId ? initialDraftText || "" : "")
    if (stored) return stored
    // adopt a draft typed before this thread existed
    if (sessionId && migrateDraft) {
      writeDraft(localStorage, sessionId, migrateDraft)
      return migrateDraft
    }
    // a blank conversation can be seeded by an example chosen on Home —
    // consumed once, and never over a draft the user already has
    if (!sessionId) {
      const seed = consumeComposerSeed()
      if (seed) {
        seededInitRef.current = seed
        return seed
      }
    }
    return ""
  })
  const lastExternalTextRef = useRef(externalDraftText ?? draft)
  const onDraftTextChangeRef = useRef(onDraftTextChange)
  onDraftTextChangeRef.current = onDraftTextChange
  const onDraftTextFlushRef = useRef(onDraftTextFlush)
  onDraftTextFlushRef.current = onDraftTextFlush
  // If initialized from a fallback composerSeed, sync it into the draft store.
  useEffect(() => {
    const seeded = seededInitRef.current
    if (!seeded || sessionId || !draftId) return
    seededInitRef.current = ""
    lastExternalTextRef.current = seeded
    onDraftTextChangeRef.current?.(draftId, seeded)
  }, [sessionId, draftId])
  const [caret, setCaret] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionHidden, setMentionHidden] = useState(false)
  const [slashHidden, setSlashHidden] = useState(false)
  const [slashIndex, setSlashIndex] = useState(0)
  const subUsage = useSubscriptionUsage(true)
  const providerAccounts = useProviderAccounts(true)
  const activeSubUsage = activeProviderUsage(subUsage.items, model)
  const activeProviderId = model?.split("/")[0]?.trim() ?? ""
  const hasTeamOpenAiAccounts =
    activeProviderId === "openai" &&
    (activeSubUsage?.scope === "team" ||
      providerAccounts.accounts.some(
        (a) => a.provider === "openai" && a.scope === "team",
      ))
  const activeProviderScope: "personal" | "team" = hasTeamOpenAiAccounts
    ? "team"
    : (activeSubUsage?.scope ?? "personal")
  const activeProviderAccounts = providerAccounts.accounts.filter(
    (a) =>
      a.provider === activeProviderId && a.scope === activeProviderScope,
  )
  const activePendingSwitchId =
    providerAccounts.pendingSwitches[
      `${activeProviderScope}:${activeProviderId}`
    ] ?? null
  const [joinOpen, setJoinOpen] = useState(false)
  useBackLayer(joinOpen, () => setJoinOpen(false), { name: "menu" })
  const draftRef = useRef(draft)
  const draftVersion = useRef(0)
  const sendVersion = useRef(0)
  const [appendReview, setAppendReview] = useState<{
    text: string; answer: (allow: boolean) => void
  } | null>(null)
  type ReviewedTake = {
    token: string
    version: number
    sent: number
    finish: () => void
  }
  const reviewedTake = useRef<ReviewedTake | null>(null)
  const canEdit = useRef(false)
  useLayoutEffect(() => {
    canEdit.current = !!dashboardChat && running && !sending && !stopping
    if (sending) sendVersion.current++
    return () => { canEdit.current = false }
  }, [dashboardChat, running, sending, stopping])
  const writeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const joinAnchor = useRef<HTMLElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const messageInputRef = useRef<HTMLInputElement | null>(null)
  const pendingCaretRef = useRef<number | null>(null)
  const [fieldFocused, setFieldFocused] = useState(false)
  const [recording, setRecording] = useState(false)
  const [recordMs, setRecordMs] = useState(0)
  const [transcribing, setTranscribing] = useState(false)
  const takeRef = useRef<{ abort(): void; stop(): void } | null>(null)
  const [partial, setPartial] = useState("")
  const spoken = partial ? `${draft && !/\s$/.test(draft) ? " " : ""}${partial}` : ""
  useLayoutEffect(() => {
    const input = messageInputRef.current
    if (input && partial) input.scrollTop = input.scrollHeight
  }, [partial])
  const clearSpaceKeyUpRef = useRef<(() => void) | null>(null)

  // release the microphone if the composer goes away mid-recording
  useLayoutEffect(() => {
    const cancel = () => takeRef.current?.abort()
    window.addEventListener("pagehide", cancel)
    return () => {
      window.removeEventListener("pagehide", cancel)
      clearSpaceKeyUpRef.current?.()
      clearSpaceKeyUpRef.current = null
      cancel()
    }
  }, [])

  // An explicit "Nouvelle conversation" lands ready to type: the blank view
  // focuses the composer (desktop only — a phone would pop the virtual
  // keyboard over the view it just reached).
  useEffect(() => {
    if (sessionId || mobile || running === false) return
    const timer = window.setTimeout(() => messageInputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [sessionId, mobile, running])

  async function batchTranscript(chunks: Blob[], signal: AbortSignal, token?: string) {
    if (!chunks.length) return ""
    const mime = chunks[0]?.type || "audio/webm"
    const blob = new Blob(chunks, { type: mime })
    const form = new FormData()
    form.append("audio", blob, mime.includes("mp4") ? "speech.mp4" : "speech.webm")
    const upload = AbortSignal.any([signal, AbortSignal.timeout(BATCH_TRANSCRIPTION_MS)])
    const response = await fetch("/api/stt", {
      method: "POST", body: form, signal: upload,
      headers: token ? { "x-ob-speech-approval": token } : undefined,
    })
    const body = await response.json().catch(() => null)
    upload.throwIfAborted()
    if (!response.ok) {
      throw new Error(body?.error || tr("transcription failed (HTTP {0})", response.status))
    }
    return (body?.text ?? "").trim()
  }

  async function finishRecording(take: AbortController, chunks: Blob[], live: ReturnType<typeof startVoiceStream>) {
    if (take.signal.aborted) return
    const review = reviewedTake.current
    try {
      const final = await live.finish()
      if (take.signal.aborted) return
      if (final === null && review && (!await verifyDashboardSpeech(review.token, take.signal) || take.signal.aborted)) return
      const transcript = final?.trim() ?? await batchTranscript(chunks, take.signal, review?.token)
      if (take.signal.aborted) return
      if (!transcript) {
        onError(
          fr
            ? "Rien d’audible n’a été capté — cliquez sur le micro et parlez"
            : "Nothing audible was picked up — click the mic and speak",
        )
        return
      }
      if (review) {
        const current = () => !take.signal.aborted && reviewedTake.current === review &&
          canEdit.current && review.sent === sendVersion.current
        if (!current()) return
        const version = draftVersion.current
        if (version !== review.version) {
          const allowed = await new Promise<boolean>((resolve) => {
            function discard() { answer(false) }
            function answer(allow: boolean) {
              take.signal.removeEventListener("abort", discard)
              setAppendReview(null)
              resolve(allow)
            }
            take.signal.addEventListener("abort", discard, { once: true })
            setAppendReview({ text: transcript, answer })
          })
          if (!allowed || !current()) return
        }
        if (!await verifyDashboardSpeech(review.token, take.signal) || !current() || version !== draftVersion.current) return
      }
      appendText(transcript)
    } catch (caught) {
      if (take.signal.aborted) return
      onError(
        caught instanceof TypeError
          ? tr("could not reach the server — check your connection and try again")
          : caught instanceof Error
            ? caught.message
            : tr("transcription failed"),
      )
    } finally {
      if (!take.signal.aborted) {
        live.cancel()
        review?.finish()
        reviewedTake.current = null
        takeRef.current = null
        setPartial("")
        setTranscribing(false)
      }
    }
  }

  function appendText(text: string) {
    const base = draftRef.current
    updateDraft(base + (base && !/\s$/.test(base) ? " " : "") + text)
    messageInputRef.current?.focus()
  }

  useLayoutEffect(() => {
    if (!dashboardChat) return
    const adapter: DashboardComposer = {
      prepare(request) {
        const version = draftVersion.current
        const sent = sendVersion.current
        const valid = () => dashboardComposer.current === adapter && canEdit.current &&
          version === draftVersion.current && sent === sendVersion.current && !takeRef.current
        if (!valid()) throw Error("busy")
        return {
          valid,
          start: (signal, token) => {
            if (!valid() || signal.aborted) throw Error("stale_context")
            if (request.action === "chat.insertDraft" && request.text) {
              appendText(request.text)
              return { done: Promise.resolve(), stop() {} }
            }
            if (request.action !== "chat.dictate" || !token) throw Error("unavailable")
            if (!microphoneAvailable(true)) throw Error("busy")
            const op = cancellable(signal, () => {
              if (reviewedTake.current === review) takeRef.current?.abort()
            })
            const review = { token, version, sent, finish: op.finish }
            reviewedTake.current = review
            void startRecording(review)
            return {
              done: op.done,
              stop() { if (reviewedTake.current === review) takeRef.current?.stop() },
            }
          },
        }
      },
    }
    dashboardComposer.current = adapter
    return () => {
      if (reviewedTake.current) takeRef.current?.abort()
      dashboardComposer.current = null
    }
  }, [dashboardChat, dashboardComposer])

  async function startRecording(review?: ReviewedTake) {
    if (takeRef.current) return
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement === messageInputRef.current
    ) {
      document.activeElement.blur()
    }
    const take = new AbortController()
    const abort = () => take.abort()
    // Stop during permission or provider verification discards the take.
    // Each take owns its resources so a late event can't stop its successor.
    const active = { abort, stop: abort }
    takeRef.current = active
    let stream: MediaStream | undefined
    let recorder: MediaRecorder | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    function releaseCapture() {
      clearInterval(timer)
      const current = recorder
      const input = stream
      recorder = undefined
      stream = undefined
      try {
        if (current && current.state !== "inactive") current.stop()
      } catch {
        abort()
      } finally {
        for (const track of input?.getTracks() ?? []) {
          track.onended = null
          track.stop()
        }
      }
    }
    take.signal.addEventListener("abort", () => {
      if (takeRef.current !== active) return
      clearTimeout(stopTimer)
      reviewedTake.current = null
      review?.finish()
      takeRef.current = null
      releaseCapture()
      setRecording(false)
      setTranscribing(false)
      setPartial("")
    }, { once: true })
    setRecording(true)
    setRecordMs(0)
    try {
      stream = await coordinatedCapture({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      }, !!review, take.signal)
      if (take.signal.aborted) return releaseCapture()
      for (const track of stream.getTracks()) {
        if (track.readyState === "ended") return abort()
        track.onended = abort
      }
      if (review) {
        const valid = await verifyDashboardSpeech(review.token, take.signal)
        if (!valid || take.signal.aborted || !canEdit.current || review.sent !== sendVersion.current) {
          take.abort()
          return
        }
      }
      const chunks: Blob[] = []
      const mimeType = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4",
      ].find((type) => MediaRecorder.isTypeSupported(type))
      recorder = new MediaRecorder(
        stream,
        mimeType ? { mimeType, audioBitsPerSecond: 64000 } : undefined,
      )
      recorder.addEventListener("dataavailable", (event) => {
        if (!take.signal.aborted && event.data.size > 0) chunks.push(event.data)
      })
      const live = startVoiceStream(stream, (text) => {
        if (!take.signal.aborted) setPartial(text.trim())
      }, review?.token)
      take.signal.addEventListener("abort", live.cancel, { once: true })
      let requested = false
      recorder.addEventListener("error", abort, { once: true })
      recorder.addEventListener("stop", () => {
        clearTimeout(stopTimer)
        // The browser can stop the recorder on device or permission loss
        // before the track's ended event. Never upload that recording.
        if (!requested) return abort()
        void finishRecording(take, chunks, live)
      }, { once: true })
      recorder.start()
      const started = performance.now()
      active.stop = () => {
        if (requested || take.signal.aborted) return
        if (
          recorder?.state !== "recording" ||
          stream?.getTracks().some(track => track.readyState === "ended") ||
          performance.now() - started < MIN_RECORD_MS
        ) return abort()
        requested = true
        setRecording(false)
        setTranscribing(true)
        stopTimer = setTimeout(abort, RECORDER_STOP_MS)
        releaseCapture()
      }
      timer = setInterval(() => {
        const ms = performance.now() - started
        setRecordMs(ms)
        if (ms >= MAX_RECORD_MS) active.stop()
      }, 200)
    } catch {
      if (take.signal.aborted) return
      take.abort()
      onError(tr("microphone unavailable — allow mic access for this page"))
    }
  }

  function toggleRecording() {
    if (takeRef.current) takeRef.current.stop()
    else void startRecording()
  }

  // While dictating, pressing Space (outside editable fields and overlays)
  // stops recording. Suppress the matching keyup so a focused mic button does
  // not activate a synthetic click and immediately restart recording.
  useEffect(() => {
    if (!recording) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (overlayDepth() || !shouldStopRecordingOnKeyDown(event)) return
      event.preventDefault()
      event.stopPropagation()
      clearSpaceKeyUpRef.current?.()
      const clearKeyUp = () => {
        window.removeEventListener("keyup", onKeyUp, true)
        window.removeEventListener("blur", clearKeyUp)
        if (clearSpaceKeyUpRef.current === clearKeyUp) {
          clearSpaceKeyUpRef.current = null
        }
      }
      const onKeyUp = (upEvent: KeyboardEvent) => {
        if (upEvent.key !== " " && upEvent.code !== "Space") return
        upEvent.preventDefault()
        upEvent.stopPropagation()
        clearKeyUp()
      }
      clearSpaceKeyUpRef.current = clearKeyUp
      window.addEventListener("keyup", onKeyUp, true)
      window.addEventListener("blur", clearKeyUp)
      takeRef.current?.stop()
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [recording])

  // Live WS sync: when another tab or device edits this open draft, apply its
  // text directly without disturbing local typing echoes.
  useEffect(() => {
    if (sessionId || externalDraftText === undefined) return
    if (externalDraftText === lastExternalTextRef.current) return
    lastExternalTextRef.current = externalDraftText
    if (externalDraftText === draftRef.current) return
    draftRef.current = externalDraftText
    sharedDraftRef.current = externalDraftText
    setDraft(externalDraftText)
  }, [sessionId, externalDraftText, sharedDraftRef])

  function persistDraftNow(text: string) {
    if (writeTimer.current) {
      clearTimeout(writeTimer.current)
      writeTimer.current = null
    }
    if (sessionId) {
      writeDraft(localStorage, sessionId, text)
    } else if (draftId) {
      lastExternalTextRef.current = text
      onDraftTextChangeRef.current?.(draftId, text)
      onDraftTextFlushRef.current?.(draftId)
    }
  }

  function updateDraft(text: string) {
    draftVersion.current++
    draftRef.current = text
    sharedDraftRef.current = text
    setDraft(text)
    if (!sessionId && draftId) {
      lastExternalTextRef.current = text
      onDraftTextChangeRef.current?.(draftId, text)
      return
    }
    if (writeTimer.current) clearTimeout(writeTimer.current)
    const target = sessionId
    writeTimer.current = setTimeout(() => {
      writeTimer.current = null
      if (target) writeDraft(localStorage, target, text)
    }, DRAFT_WRITE_DELAY)
  }

  // flush a pending draft write when leaving the thread — or when the
  // document goes away. React cleanups never run on a full-page navigation,
  // reload or tab close, so the debounced write would die with the timer:
  // pagehide is the last reliable hook.
  useEffect(() => {
    const flush = () => {
      if (writeTimer.current) {
        clearTimeout(writeTimer.current)
        writeTimer.current = null
        if (sessionId) {
          if (!deadThreadsRef?.current.has(sessionId))
            writeDraft(localStorage, sessionId, draftRef.current)
        }
      }
      if (!sessionId && draftId) {
        onDraftTextFlushRef.current?.(draftId)
      }
    }
    window.addEventListener("pagehide", flush)
    return () => {
      window.removeEventListener("pagehide", flush)
      flush()
    }
  }, [sessionId, draftId, userId])

  const [pluginMentionItems, setPluginMentionItems] = useState<
    Record<string, RefItemView[]>
  >({})
  const pluginMentionFetchedAt = useRef<Record<string, number>>({})
  useEffect(() => {
    pluginMentionFetchedAt.current = Object.fromEntries(
      pluginMentionSources.map(({ section }) => [section, 0]),
    )
    setPluginMentionItems({})
  }, [pluginMentionSources])

  function ensurePluginMentions() {
    const now = Date.now()
    const generation = pluginMentionFetchedAt.current
    for (const source of pluginMentionSources) {
      const at = pluginMentionFetchedAt.current[source.section] ?? 0
      if (now - at < 30_000) continue
      pluginMentionFetchedAt.current[source.section] = now
      const path = `/api/pages/${encodeURIComponent(source.pluginId)}${source.path}`
      api<{
        items?: { name?: unknown; description?: unknown; aliases?: unknown }[]
      }>(path)
        .then((body) => {
          if (generation !== pluginMentionFetchedAt.current) return
          const items = (Array.isArray(body.items) ? body.items : [])
            .slice(0, 100)
            .flatMap((entry): RefItemView[] => {
              if (typeof entry.name !== "string") return []
              const name = entry.name.replace(/\s+/g, " ").trim().slice(0, 80)
              if (!name) return []
              const aliases = (
                Array.isArray(entry.aliases) ? entry.aliases : []
              )
                .filter((alias): alias is string => typeof alias === "string")
                .map((alias) => alias.replace(/\s+/g, " ").trim().slice(0, 40))
                .filter(Boolean)
                .slice(0, 5)
              return [
                {
                  id: name,
                  name,
                  description:
                    typeof entry.description === "string"
                      ? entry.description
                          .replace(/\s+/g, " ")
                          .trim()
                          .slice(0, 200)
                      : undefined,
                  aliases: aliases.length ? aliases : undefined,
                },
              ]
            })
          setPluginMentionItems((prev) => ({
            ...prev,
            [source.section]: items,
          }))
        })
        .catch(() => {
          generation[source.section] = 0
        })
    }
  }

  const mentionSections = useMemo<RefSectionView[]>(
    () => [
      ...baseSections,
      ...(skills.length
        ? [
            {
              key: "skills",
              label: tr("Skills"),
              items: disambiguateRefItems(
                skills.map(
                  (skill): RefItemView => ({
                    id:
                      skill.runtimeName ??
                      `${skill.scope ?? "personal"}:${skill.projectSlug ?? ""}:${skill.name}`,
                    name: skill.name,
                    description: skill.teamPack
                      ? tr("Team pack · {0}{1}", skill.teamPack.name, skill.description ? ` — ${skill.description}` : "")
                      : skill.description,
                    aliases: skill.aliases,
                  }),
                ),
              ),
            },
          ]
        : []),
      ...(projects.length
        ? [
            {
              key: "projects",
              label: tr("Projects"),
              items: projects.map(
                (project): RefItemView => ({
                  id: project.id,
                  name: project.name,
                  description: project.path,
                  path: project.path,
                }),
              ),
            },
          ]
        : []),
      ...(reports.length
        ? [
            {
              key: "reports",
              label: tr("Plugin reports"),
              items: reports.map(
                (report): RefItemView => ({
                  id: report.plugin,
                  name: report.plugin,
                  description:
                    report.open === report.total
                      ? tr("{0} open report{1}", report.open, report.open === 1 ? "" : "s")
                      : tr("{0} open / {1} total", report.open, report.total),
                }),
              ),
            },
          ]
        : []),
      ...(plugins.length
        ? [
            {
              key: "plugins",
              label: tr("Plugins"),
              items: plugins.map(
                (plugin): RefItemView => ({
                  id: plugin.pluginId,
                  name: plugin.name,
                  description: plugin.enabled
                    ? plugin.description
                    : tr("disabled · {0}", plugin.description),
                }),
              ),
            },
          ]
        : []),
      ...(packRefs.packs.length
        ? [
            {
              key: "packs",
              label: tr("Team packs"),
              items: disambiguateRefItems(packRefs.packs),
            },
          ]
        : []),
      ...(packRefs.docs.length
        ? [
            {
              key: "docs",
              label: tr("Team documents"),
              items: disambiguateRefItems(packRefs.docs),
            },
          ]
        : []),
      ...(packRefs.mcp.length
        ? [
            {
              key: "mcp",
              label: tr("MCP servers"),
              items: disambiguateRefItems(packRefs.mcp),
            },
          ]
        : []),
      ...(packRefs.tours.length
        ? [
            {
              key: "tours",
              label: tr("Guided tours"),
              items: disambiguateRefItems(packRefs.tours),
            },
          ]
        : []),
      ...pluginMentionSources.map((source) => ({
        key: source.section,
        label: source.label,
        items: pluginMentionItems[source.section] ?? [],
      })),
    ],
    [tr,
      baseSections,
      skills,
      projects,
      reports,
      plugins,
      packRefs,
      pluginMentionSources,
      pluginMentionItems,
    ],
  )
  const mention = useMemo(
    () => detectMention(draft, caret, mentionSections),
    [draft, caret, mentionSections],
  )
  const suggestions = useMemo(
    () => (mention ? mentionSuggestions(mention, mentionSections) : []),
    [mention, mentionSections],
  )
  const slashActive = useMemo(() => {
    if (!draft.startsWith("/") || draft.includes(" ") || draft.includes("\n")) {
      return null
    }
    const typed = draft.slice(1).toLowerCase()
    const matches = pluginCommands
      .filter((command) => command.command.startsWith(typed))
      .sort((a, b) => Number(b.command === typed) - Number(a.command === typed))
    return matches.length > 0 ? matches : null
  }, [draft, pluginCommands])
  const mentionListRef = useRef<HTMLDivElement | null>(null)
  const slashListRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    scrollRowIntoView(
      mentionListRef.current,
      Math.min(mentionIndex, suggestions.length - 1),
    )
  }, [mentionIndex, suggestions])
  useEffect(() => {
    scrollRowIntoView(
      slashListRef.current,
      Math.min(slashIndex, (slashActive?.length ?? 0) - 1),
    )
  }, [slashIndex, slashActive])

  function rememberDraft(text: string) {
    setMentionIndex(0)
    updateDraft(text)
  }

  function restoreCaret() {
    requestAnimationFrame(() => {
      const pos = pendingCaretRef.current
      if (pos === null) return
      pendingCaretRef.current = null
      const el = messageInputRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(pos, pos)
      }
      setCaret(pos)
    })
  }

  function acceptSuggestion(suggestion: Suggestion) {
    const el = messageInputRef.current
    const pos = el?.selectionStart ?? draftRef.current.length
    const active = detectMention(draftRef.current, pos, mentionSections)
    if (!active) return
    const next =
      draftRef.current.slice(0, active.start) +
      suggestion.complete +
      draftRef.current.slice(pos)
    pendingCaretRef.current = active.start + suggestion.complete.length
    setMentionHidden(false)
    onEnsureSkills()
    onEnsurePackRefs()
    onEnsureProjects()
    onEnsureReports()
    ensurePluginMentions()
    rememberDraft(next)
    restoreCaret()
  }

  function acceptCommand(command: {
    command: string
    title: string
    template: string
  }) {
    setSlashHidden(false)
    const marker = "{input}"
    const at = command.template.indexOf(marker)
    if (at === -1) {
      void submitFlow(command.template)
      return
    }
    const rendered = command.template.replace(marker, "")
    rememberDraft(rendered)
    pendingCaretRef.current = at
    restoreCaret()
  }

  // When the blank composer creates its first session mid-send, Composer stays
  // mounted so the margin transition and spinner never snap; mirror the live
  // draft under the newly minted thread id in case the send fails or reloads.
  const prevComposerSessionRef = useRef(sessionId)
  useEffect(() => {
    const prev = prevComposerSessionRef.current
    prevComposerSessionRef.current = sessionId
    if (!prev && sessionId && draftRef.current) {
      writeDraft(localStorage, sessionId, draftRef.current)
    }
  }, [sessionId])

  useImperativeHandle(clearAcceptedRef, () => (expected: string) => {
    if (draftRef.current !== expected) return
    sendVersion.current++
    rememberDraft("")
    persistDraftNow("")
  })

  async function submitFlow(textOverride?: string) {
    if (takeRef.current || sending) return
    if (pendingRequest) return pendingRequest.focus()
    const text = (textOverride ?? draft).trim()
    if (!text && joined.length === 0) return
    const issue = validationMessage(text, pluginValidators)
    if (issue !== null) return onError(issue)
    sharedDraftRef.current = draft
    if (sessionId) {
      persistDraftNow(draft)
    } else if (draftId) {
      // Write locally synchronously without firing a WS drafts.upsert right
      // before HTTP session creation consumes draftId (avoids first-send race).
      lastExternalTextRef.current = draft
      onDraftTextChangeRef.current?.(draftId, draft)
    }
    if (await onSubmit(text, joined)) {
      clearAcceptedRef.current?.(draft)
    } else {
      requestAnimationFrame(() => {
        if (!document.activeElement?.closest(".ob-thread-questions")) messageInputRef.current?.focus()
      })
    }
  }

  async function addJoined(list: FileList | File[] | null) {
    // The input's FileList is a live view: clearing the input below would
    // empty it mid-loop, so snapshot before the first await.
    const { accepted, errors } = pickJoinableFiles(
      Array.from(list ?? []),
      joined.length,
    )
    for (const message of errors) onError(message)
    if (!accepted.length) return
    const next = [...joined]
    for (const file of accepted) {
      try {
        next.push(await readJoinedFile(file))
      } catch (caught) {
        onError(
          caught instanceof Error ? caught.message : tr("could not read that file"),
        )
        break
      }
    }
    rememberJoined(next)
  }

  // Reading pill: while the reader is up in history the mini orb and its
  // status label move inside this surface, on the field's own line — one
  // bar instead of a floating mini row, a divider, and a slim box. Not
  // composing → the toolbar rows also drop away (slim) and Stop rides
  // the pill; composing (focus, draft, attachments, voice) keeps the
  // full toolbar below, with the orb staying put on the field line so
  // expanding never makes it jump. The field stays mounted throughout,
  // so focus and caret survive every toggle.
  const slim = composerSlim({
    reading,
    focused: fieldFocused,
    hasDraft: draft.length > 0,
    hasAttachments: joined.length > 0,
    voiceBusy: recording || transcribing,
  })
  const inlineOrb = reading && activityOrb ? activityOrb : null

  // While a turn is running and nothing is ready to send, Send switches
  // in-place to Stop instead of sitting disabled beside Stop. Typing a
  // follow-up draft re-enables Send beside Stop so messages can be queued.
  useImperativeHandle(starterRef, () => (text: string) => {
    if (!running || sending || stopping) return
    const current = draftRef.current
    rememberDraft(current ? `${current}\n${text}` : text)
    messageInputRef.current?.focus()
  })
  const meter = <ContextMeter value={context} fr={fr} />
  const sendDisabled =
    sandboxWaiting ||
    recording || transcribing ||
    !running || sending || stopping || (!draft.trim() && joined.length === 0)
  const { showSend, showStop, stopDisabled } = composerPrimaryActions({
    canStop,
    sendDisabled,
    stopping,
    stopBusy,
    sending,
    stopGuarded,
  })
  const sendingActive = sending && !reviewing
  const sendLabel = reviewing
    ? fr
      ? "Validation…"
      : "Review…"
    : sendingActive
      ? fr
        ? "Envoi…"
        : "Sending…"
      : fr
        ? "Envoyer"
        : "Send"
  const sendAriaLabel = reviewing
    ? fr
      ? "Validation requise…"
      : "Awaiting approval…"
    : sendingActive
      ? fr
        ? "Envoi en cours…"
        : "Sending…"
      : canStop
        ? THREADS_UI.queuedHint
        : fr
          ? "Envoyer le message"
          : "Send message"
  const sendButton = mobile ? (
    <IconButton
      size="medium"
      aria-label={sendAriaLabel}
      disabled={sendDisabled}
      onClick={() => void submitFlow()}
      sx={{
        flexShrink: 0,
        bgcolor: sendDisabled ? "var(--ob-border)" : "primary.main",
        color: sendDisabled ? "var(--ob-muted)" : "primary.contrastText",
      }}
    >
      {sendingActive ? <CircularProgress size={1} /> : <SendIcon />}
    </IconButton>
  ) : (
    <Button
      variant="contained"
      startIcon={sendingActive ? <CircularProgress size={1} /> : <SendIcon />}
      onClick={() => void submitFlow()}
      disabled={sendDisabled}
      sx={{ flexShrink: 0 }}
    >
      {sendLabel}
    </Button>
  )

  return (
    <>
      <Stack
        spacing={1}
        aria-busy={sendingActive || undefined}
        data-ob-recording={recording || undefined}
        className={[
          "ob-input-row",
          "ob-composer",
          slim ? "ob-composer-slim" : "",
          sending ? "ob-composer-sending" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        sx={{ p: slim ? 0.5 : mobile ? 0.75 : 1 }}
      >
        <ContextStatus state={context.state} fr={fr} />
        {sandboxWaiting && (draft.trim() || joined.length > 0) && (
          <Typography variant="caption" color="textSecondary">
            {fr ? "Vous pourrez envoyer ce brouillon quand le bac à sable sera libre."
              : "You can send this draft when the sandbox is idle."}
          </Typography>
        )}
        {appendReview && (
          <AccessibleDialog open uiProtected aria-label={fr ? "Brouillon modifié" : "Draft changed"}
            onClose={() => appendReview.answer(false)}>
            <DialogTitle>{fr ? "Ajouter la transcription au brouillon modifié ?" : "Append to the changed draft?"}</DialogTitle>
            <DialogContent><p style={{ whiteSpace: "pre-wrap" }}>{appendReview.text}</p></DialogContent>
            <DialogActions>
              <Button onClick={() => appendReview.answer(false)}>{fr ? "Ignorer" : "Discard"}</Button>
              <Button onClick={event => { if (event.nativeEvent.isTrusted && soleReview(event.currentTarget)) appendReview.answer(true) }}>{fr ? "Ajouter" : "Append"}</Button>
            </DialogActions>
          </AccessibleDialog>
        )}
        {connectAccount ||
          (modelsError ? (
            <Stack
              direction="row"
              spacing={0.5}
              alignItems="center"
              sx={{ flexWrap: "wrap", rowGap: 0.5 }}
            >
              <Typography variant="caption" color="error" sx={{ flex: 1 }}>
                {modelsError}
              </Typography>
              {running ? (
                <Button
                  size="small"
                  variant="text"
                  startIcon={<RefreshIcon width={16} height={16} />}
                  onClick={onReloadModels}
                >
                  {tr("Reload")}
                </Button>
              ) : null}
            </Stack>
          ) : null)}
        {pendingRequest && (
          <Button size="small" variant="outlined" onClick={pendingRequest.focus} data-ob-ui-protected="true">
            {pendingRequest.label}
          </Button>
        )}
        <JoinedFiles
          files={joined}
          disabled={!running || sending || stopping}
          onRemove={(id) =>
            rememberJoined(joined.filter((item) => item.id !== id))
          }
        />
        {pluginButtons.length > 0 && running && !sending ? (
          <Stack
            direction="row"
            spacing={0.5}
            sx={{ flexWrap: "wrap", rowGap: 0.5 }}
          >
            {pluginButtons.map((button) => (
              <Chip
                key={`${button.plugin}:${button.id}`}
                label={button.label}
                size="small"
                variant="outlined"
                disabled={!running || sending || stopping}
                onClick={() => {
                  const template = button.template.replace(/\{input\}/g, "")
                  void submitFlow(template)
                }}
              />
            ))}
          </Stack>
        ) : null}
        {!sessionId && skippedSeed ? (
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            className="ob-status-row"
            sx={{ flexWrap: "wrap", rowGap: 0.5 }}
          >
            <Typography
              variant="caption"
              color="textSecondary"
              sx={{ flex: 1, minWidth: 160 }}
            >
              {tr("L’exemple a été ignoré pour préserver votre brouillon.")}
            </Typography>
            <Button
              size="small"
              variant="text"
              onClick={() => {
                updateDraft(skippedSeed)
                clearComposerSeed()
                setSkippedSeed("")
                messageInputRef.current?.focus()
              }}
            >
              {tr("Remplacer par l’exemple")}
            </Button>
            <Button
              size="small"
              variant="text"
              onClick={() => {
                clearComposerSeed()
                setSkippedSeed("")
              }}
            >
              {tr("Garder mon brouillon")}
            </Button>
          </Stack>
        ) : null}
        <Box
          className={
            inlineOrb || slim ? "ob-composer-fieldrow" : undefined
          }
        >
          {inlineOrb ? (
            <>
              <ThinkingIndicator
                state={inlineOrb}
                size={orbSizePx(mobile, true)}
                className="ob-composer-inline-orb"
              />
              <Typography
                variant="caption"
                color="textSecondary"
                role="status"
                className="ob-composer-inline-status"
                sx={{ fontWeight: 600 }}
              >
                {activityLabel}
              </Typography>
            </>
          ) : null}
          <Box
            data-ob-tour="chat.write"
            className="ob-composer-field"
            sx={{ position: "relative", width: "100%" }}
          >
            <ReferenceOverlay
              text={draft}
              sections={mentionSections}
              inputRef={messageInputRef}
            />
            {!draft && !spoken ? (
              <div className="ob-composer-placeholder" aria-hidden="true">
                {running ? tr("Écrire à Open-bot…") : tr("Envoi indisponible")}
              </div>
            ) : null}
            <TextField
              aria-label="Message"
              value={draft + spoken}
              variant="standard"
              multiline={{ minRows: slim || mobile ? 1 : 2, maxRows: 10 }}
              ref={messageInputRef}
              disabled={!running || sending || stopping}
              onFocus={() => {
                setFieldFocused(true)
                onEnsureSkills()
                onEnsurePackRefs()
                onEnsureProjects()
                onEnsureReports()
                ensurePluginMentions()
              }}
              onBlur={() => setFieldFocused(false)}
              onChange={(event) => {
                const el = event.currentTarget
                // Interim words are a replaceable suffix, never a saved draft.
                const editingSpeech = spoken && !el.value.endsWith(spoken)
                if (editingSpeech) {
                  // Editing recognized words takes ownership of the displayed
                  // text. Stop dictation so a late correction can't undo it.
                  takeRef.current?.abort()
                }
                setMentionHidden(false)
                setSlashHidden(false)
                if (slashIndex !== 0) setSlashIndex(0)
                if (mentionIndex !== 0) setMentionIndex(0)
                if (el.value.includes("@")) {
                  onEnsureSkills()
                  onEnsurePackRefs()
                  onEnsureProjects()
                  onEnsureReports()
                  ensurePluginMentions()
                }
                rememberDraft(spoken && !editingSpeech ? el.value.slice(0, -spoken.length) : el.value)
                setCaret(el.selectionStart ?? el.value.length)
              }}
              onClick={(event) =>
                setCaret(event.currentTarget.selectionStart ?? 0)
              }
              onPaste={(event) => {
                const files = event.clipboardData?.files
                if (!files?.length) return
                event.preventDefault()
                void addJoined(files)
              }}
              onKeyUp={(event) =>
                setCaret(event.currentTarget.selectionStart ?? 0)
              }
              onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>) => {
                if (slashActive && !slashHidden) {
                  const last = slashActive.length - 1
                  if (event.key === "ArrowDown") {
                    event.preventDefault()
                    setSlashIndex((index) => (index + 1 > last ? 0 : index + 1))
                    return
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault()
                    setSlashIndex((index) => (index - 1 < 0 ? last : index - 1))
                    return
                  }
                  if (event.key === "Tab" || event.key === "Enter") {
                    event.preventDefault()
                    const picked = slashActive[Math.min(slashIndex, last)]
                    if (picked) acceptCommand(picked)
                    return
                  }
                  if (event.key === "Escape") {
                    event.preventDefault()
                    setSlashHidden(true)
                    return
                  }
                }
                if (mention && !mentionHidden && suggestions.length) {
                  const last = suggestions.length - 1
                  if (event.key === "ArrowDown") {
                    event.preventDefault()
                    setMentionIndex((index) =>
                      index + 1 > last ? 0 : index + 1,
                    )
                    return
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault()
                    setMentionIndex((index) =>
                      index - 1 < 0 ? last : index - 1,
                    )
                    return
                  }
                  if (event.key === "Tab" || event.key === "Enter") {
                    event.preventDefault()
                    const picked = suggestions[Math.min(mentionIndex, last)]
                    if (picked) acceptSuggestion(picked)
                    return
                  }
                  if (event.key === "Escape") {
                    event.preventDefault()
                    setMentionHidden(true)
                    return
                  }
                }
                if (
                  event.key === "Enter" &&
                  !event.repeat &&
                  !event.shiftKey &&
                  // An IME composition confirms with Enter — never submit then.
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault()
                  // A running turn no longer hijacks Enter: the message joins
                  // the waiting list. Stopping stays on the Stop button.
                  void submitFlow()
                }
              }}
              sx={{ width: "100%" }}
            />
            {mention && !mentionHidden && !sending && !stopping ? (
              <Paper
                elevation={8}
                ref={mentionListRef}
                sx={{
                  position: "absolute",
                  bottom: "calc(100% + 8px)",
                  left: 0,
                  right: 0,
                  maxHeight: 264,
                  overflowY: "auto",
                  zIndex: 3,
                }}
              >
                <List dense disablePadding>
                  {suggestions.length ? (
                    suggestions.map((suggestion, index) => (
                      <ListItemButton
                        key={suggestion.key}
                        selected={index === mentionIndex}
                        onClick={() => acceptSuggestion(suggestion)}
                      >
                        <ListItemText
                          primary={suggestion.primary}
                          secondary={suggestion.secondary}
                        />
                      </ListItemButton>
                    ))
                  ) : (
                    <ListItemButton disabled>
                      <ListItemText
                        primary={
                          mention.stage === "name"
                            ? tr("No {0} match", mention.section)
                            : tr("Aucune section correspondante")
                        }
                      />
                    </ListItemButton>
                  )}
                </List>
              </Paper>
            ) : null}
            {slashActive && !slashHidden && !sending && !stopping ? (
              <Paper
                elevation={8}
                ref={slashListRef}
                sx={{
                  position: "absolute",
                  bottom: "calc(100% + 8px)",
                  left: 0,
                  right: 0,
                  maxHeight: 264,
                  overflowY: "auto",
                  zIndex: 3,
                }}
              >
                <List dense disablePadding>
                  {slashActive.map((command, index) => (
                    <ListItemButton
                      key={`${command.plugin}:${command.command}`}
                      selected={index === slashIndex}
                      onClick={() => acceptCommand(command)}
                    >
                      <ListItemText
                        primary={`/${command.command}`}
                        secondary={`${command.title} — ${command.plugin}`}
                      />
                    </ListItemButton>
                  ))}
                </List>
              </Paper>
            ) : null}
          </Box>
          {slim && meter}
          {slim && showStop ? (
            <IconButton
              size="small"
              className="ob-composer-inline-stop ob-composer-stop"
              aria-label={THREADS_UI.stopReplyAria}
              disabled={stopDisabled}
              onClick={onStop}
              sx={{
                flexShrink: 0,
                bgcolor: "error.main",
                color: "common.white",
              }}
            >
              <StopIcon />
            </IconButton>
          ) : null}
        </Box>
        {/* Always mounted: slim folds the toolbar away with a grid-row
            animation (app.css) rather than unmounting it at full height.
            inert + aria-hidden keep the folded controls unreachable. */}
        <div
          className={
            slim
              ? "ob-composer-actions-wrap ob-composer-actions-slim"
              : "ob-composer-actions-wrap"
          }
          inert={slim}
          aria-hidden={slim}
        >
          <Box className="ob-composer-actions">
            {/* Row 1 — designed, never wrapped by accident: secondary tools on
              the left, Send/Stop pinned to the right edge of the same row.
              Wide desks keep the pickers inline between the two. */}
            <Box className="ob-composer-row" data-ob-tour="chat.tools">
              <IconButton
                size="medium"
                data-ob-tour="chat.attach"
                aria-label={tr("Ajouter un contexte")}
                disabled={!running || sending || stopping}
                onClick={(event) => {
                  joinAnchor.current = event.currentTarget
                  setJoinOpen(true)
                }}
                sx={{ flexShrink: 0 }}
              >
                <AttachFileIcon />
              </IconButton>
              {quickAction}
              {dashboardChat && <DashboardButtons slot="chat.composer.actions" chat={dashboardChat} />}
              <Tip title={voiceMicLabel({ recording, mobile, fr })}>
                <IconButton
                  size="medium"
                  aria-label={voiceMicLabel({ recording, mobile, fr })}
                  aria-pressed={recording}
                  disabled={
                    transcribing ||
                    (!recording && (!running || sending || stopping))
                  }
                  sx={{
                    flexShrink: 0,
                    ...(recording
                      ? {
                          bgcolor: "error.main",
                          color: "common.white",
                          animation: "ob-pulse 1.2s ease-in-out infinite",
                        }
                      : {}),
                  }}
                  onClick={toggleRecording}
                >
                  {transcribing ? (
                    <CircularProgress size={1.1} />
                  ) : recording ? (
                    <StopIcon />
                  ) : (
                    <MicIcon />
                  )}
                </IconButton>
              </Tip>
              {recording ? (
                <>
                  <Typography
                    variant="caption"
                    color="error"
                    sx={{ flexShrink: 0, fontVariantNumeric: "tabular-nums" }}
                  >
                    {Math.floor(recordMs / 1000)}s
                  </Typography>
                  {!mobile ? (
                    <Typography
                      variant="caption"
                      color="textSecondary"
                      sx={{
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {fr ? "· Espace pour arrêter" : "· Space to stop"}
                    </Typography>
                  ) : null}
                </>
              ) : null}
              <Tip
                title={
                  readAloud
                    ? tr("Lire les réponses à voix haute : activé")
                    : tr("Lire les réponses à voix haute : désactivé")
                }
              >
                <IconButton
                  size="medium"
                  aria-label={tr("Lire les réponses à voix haute")}
                  aria-pressed={readAloud}
                  disabled={!running && !readAloud}
                  onClick={() => {
                    onToggleReadAloud()
                  }}
                  sx={{
                    flexShrink: 0,
                    ...(readAloud
                      ? {
                          bgcolor: "primary.main",
                          color: "primary.contrastText",
                        }
                      : {}),
                  }}
                >
                  {readAloud ? <VolumeUpIcon /> : <VolumeOffIcon />}
                </IconButton>
              </Tip>
              <span className="ob-composer-row-space" style={{ flex: 1 }} />
              {compact ? null : (
                <>
                  <SubscriptionUsagePill
                    item={activeSubUsage}
                    accounts={activeProviderAccounts}
                    pendingSwitchId={activePendingSwitchId}
                    switchingId={providerAccounts.switchingId}
                    notice={providerAccounts.notice}
                    switchError={providerAccounts.error}
                    threshold={subUsage.thresholdPercent}
                    refreshing={subUsage.refreshing || providerAccounts.refreshing}
                    error={subUsage.error}
                    disabled={slim}
                    onRefresh={() => {
                      subUsage.refresh()
                    }}
                    onSwitchAccount={(accountId) =>
                      void providerAccounts.switchAccount(accountId, { fr })
                    }
                    onManage={onManageProviders}
                    fr={fr}
                  />
                  {!slim && meter}
                  <ComposerPickers
                    mobile={mobile}
                    models={models}
                    model={model}
                    onModel={onModel}
                    effort={effort}
                    effortSaving={effortSaving}
                    onEffort={onEffort}
                    userId={userId}
                    disabled={!running || sending || stopping}
                    modelButtonId="ob-composer-model"
                  />
                </>
              )}
              {showStop ? (
                mobile ? (
                  <IconButton
                    size="medium"
                    className="ob-composer-stop"
                    aria-label={THREADS_UI.stopReplyAria}
                    disabled={stopDisabled}
                    onClick={onStop}
                    sx={{
                      flexShrink: 0,
                      bgcolor: "error.main",
                      color: "common.white",
                    }}
                  >
                    <StopIcon />
                  </IconButton>
                ) : (
                  <Button
                    variant="contained"
                    color="error"
                    className="ob-composer-stop"
                    startIcon={<StopIcon />}
                    disabled={stopDisabled}
                    onClick={onStop}
                    sx={{ flexShrink: 0 }}
                  >
                    {THREADS_UI.stopReply}
                  </Button>
                )
              ) : null}
              {showSend && !pendingRequest ? (
                canStop ? (
                  <Tip title={THREADS_UI.queuedHint}>{sendButton}</Tip>
                ) : (
                  sendButton
                )
              ) : null}
            </Box>
            {/* Row 2 — only when the chat column is compact (phones, chat
              docked beside the IDE): model + effort get their own stable
              row instead of being squeezed into row 1. */}
            {compact ? (
              <Box className="ob-composer-row ob-composer-row-pickers ob-mobile-model">
                <SubscriptionUsagePill
                  item={activeSubUsage}
                  accounts={activeProviderAccounts}
                  pendingSwitchId={activePendingSwitchId}
                  switchingId={providerAccounts.switchingId}
                  notice={providerAccounts.notice}
                  switchError={providerAccounts.error}
                  threshold={subUsage.thresholdPercent}
                  refreshing={subUsage.refreshing || providerAccounts.refreshing}
                  error={subUsage.error}
                  compact
                  disabled={slim}
                  onRefresh={() => {
                    subUsage.refresh()
                  }}
                  onSwitchAccount={(accountId) =>
                    void providerAccounts.switchAccount(accountId, { fr })
                  }
                  onManage={onManageProviders}
                  fr={fr}
                />
                {!slim && meter}
                <ComposerPickers
                  mobile={mobile}
                  models={models}
                  model={model}
                  onModel={onModel}
                  effort={effort}
                  effortSaving={effortSaving}
                  onEffort={onEffort}
                  userId={userId}
                  disabled={!running || sending || stopping}
                  modelButtonId="ob-composer-model"
                />
              </Box>
            ) : null}
          </Box>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          accept={pluginAccept || undefined}
          onChange={(event) => {
            void addJoined(event.currentTarget.files)
            event.currentTarget.value = ""
          }}
        />
      </Stack>
      <Menu
        open={joinOpen}
        anchorEl={joinAnchor}
        onClose={() => setJoinOpen(false)}
      >
        <ListItemButton
          onClick={() => {
            setJoinOpen(false)
            fileInputRef.current?.click()
          }}
        >
          <AttachFileIcon />
          <ListItemText primary={tr("Joindre un fichier")} />
        </ListItemButton>
        <ListItemButton
          onClick={() => {
            setJoinOpen(false)
            // Reuses the existing @mention contract: insert the trigger and
            // hand the pickers back to the composer, no new binding.
            const at =
              caret >= 0 && caret <= draft.length ? caret : draft.length
            const next = `${draft.slice(0, at)}@${draft.slice(at)}`
            updateDraft(next)
            const pos = at + 1
            setCaret(pos)
            window.setTimeout(() => {
              messageInputRef.current?.focus()
              messageInputRef.current?.setSelectionRange(pos, pos)
            }, 0)
          }}
        >
          <ListItemText
            primary={tr("Ouvrir le sélecteur de contexte (@)")}
            secondary={tr("Liste les projets, fichiers et applications référençables — tapez ensuite pour filtrer")}
          />
        </ListItemButton>
      </Menu>
    </>
  )
}

export function Workspace({
  desktopMode = false,
  me,
  tab,
  onTab,
  onMeRefreshed,
  blankChatRef,
  onOpenPluginPanel,
}: {
  me: Me
  /** Active workspace view, owned by the shell's route. */
  tab: WorkspaceTab
  /** Move to another workspace view (the shell syncs the URL). */
  onTab: (next: WorkspaceTab) => void
  desktopMode?: boolean
  /** Push a refreshed profile up so Config and the shell stay in sync. */
  onMeRefreshed?: (me: Me) => void
  /** A plugin's chat action opened its page: the shell puts it in the split
   * beside this chat (`width` is the share it asked for, if any). */
  onOpenPluginPanel?: (url: string, width: number | null) => void
  /**
   * Shell-owned "open a blank conversation" intent (R02). True from the
   * moment a "Nouvelle conversation" CTA is used until the user explicitly
   * opens a thread or the first send creates one; never cleared by a slow
   * history load or a phase transition. Survives StrictMode remounts
   * because the shell owns it, not storage consumed at mount time.
   */
  blankChatRef: { current: boolean }
}) {
  const liveText = useDashboardTextRef()
  const { STATES, THREAD, THREADS_UI, tr } = useDashboardText()
  const conversations = useConversations()
  // Mid widths: the threads history becomes a temporary swap-in instead of a
  // second permanent column squeezing the composer (1024px laptops).
  const midWidth = useViewportBelow(1199)
  // Accessible dialog names: useId keeps ids unique if two instances ever
  // render side by side.
  const dialogIdBase = useId()
  const dialogIds = {
    renameThread: `${dialogIdBase}-rename-thread`,
    folder: `${dialogIdBase}-folder`,
    folderDelete: `${dialogIdBase}-folder-delete`,
    threadProject: `${dialogIdBase}-thread-project`,
  }
  const [phase, setPhase] = useState<Phase>(me.desktop ?? "sleeping")
  const [stopping, setStopping] = useState(false)
  const [threadDock, setThreadDock] = useState<HTMLDivElement | null>(null)
  const onThreadDock = useCallback((el: HTMLDivElement | null) => {
    setThreadDock((current) => (current === el ? current : el))
  }, [])
  const [error, setError] = useState("")
  // Raw message id a split ("new thread up to this message") is copying
  // right now; "" = no split in flight. Blocks duplicate splits and spins
  // only the bubble that started it.
  const [splittingId, setSplittingId] = useState("")
  const [projectList, setProjectList] = useState<ProjectMention[]>([])
  const projectsRequestedRef = useRef(false)
  const [reportList, setReportList] = useState<ReportMention[]>([])
  const reportsRequestedRef = useRef(false)
  const [skillList, setSkillList] = useState<SkillSummary[]>([])
  const skillsRequestedRef = useRef(false)
  const skillsSeqRef = useRef(0)
  const [packRefs, setPackRefs] = useState<PackReferenceBundle>(emptyPackRefs)
  const packRefsRequestedRef = useRef(false)
  const packRefsSeqRef = useRef(0)
  // The open thread rides the URL (?thread=) like every app screen: a
  // deep link or reload starts on it, Back/Forward walk the threads the
  // user actually opened. localStorage stays only as the "last thread"
  // memory for bare /chat visits (initial restore below).
  const paneNav = usePaneNav()
  const { pushSearch, backOr } = paneNav
  const paneNavRef = useRef(paneNav)
  paneNavRef.current = paneNav
  const locationSearch = paneNav.search
  const threadParam = searchParam(locationSearch, PARAM_THREAD)
  const draftParam = searchParam(locationSearch, PARAM_DRAFT)
  const [sessionId, setSessionId] = useState(() =>
    searchParam(locationSearch, PARAM_THREAD),
  )
  const draftClient = useMemo(() => threadDraftClient(me.id), [me.id])
  const [drafts, setDrafts] = useState<ThreadDraft[]>(() => draftClient.list())
  const [draftSyncError, setDraftSyncError] = useState(() =>
    draftClient.getLastError(),
  )
  const [activeDraftId, setActiveDraftId] = useState<string>(() => {
    if (searchParam(locationSearch, PARAM_THREAD)) return ""
    const fromUrl = searchParam(locationSearch, PARAM_DRAFT)
    if (isThreadDraftId(fromUrl)) return fromUrl
    const last = paneNav.active ? readLastChatTarget() : null
    if (
      !blankChatRef.current &&
      last?.kind === "draft" &&
      draftClient.get(last.id)
    ) {
      return last.id
    }
    return createThreadDraftId()
  })
  const activeDraftIdRef = useRef(activeDraftId)
  activeDraftIdRef.current = activeDraftId
  const rotatingDraftRef = useRef("")
  const consumedDraftsRef = useRef(new Set<string>())
  const initialDraft = useMemo(
    () => (!sessionId && activeDraftId ? draftClient.get(activeDraftId) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  // Shared across panes and remounts so Back cannot resurrect a deleted chat.
  const { job, deleted: deadThreadsRef, enqueue } = useThreadDeletions()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [lesson, setLesson] = useState<
    (Demonstration & { sessionId: string }) | null
  >(null)
  const fr = me.language !== "en"
  const conversationExport = useConversationExport(me.id, sessionId, fr, setError)
  const councilLang: "en" | "fr" = fr ? "fr" : "en"
  const councilLangRef = useRef(councilLang)
  councilLangRef.current = councilLang
  const { pending: pendingQuestions, refresh: refreshQuestions, open: openQuestions } = useQuestions()
  const questionRef = useRef<HTMLDivElement>(null)
  const teachLabel = fr
    ? "Transformer en automatisation"
    : "Turn into automation"
  useEffect(() => {
    setLesson((old) => (old?.sessionId === sessionId ? old : null))
  }, [sessionId])
  const [messagesLoading, setMessagesLoading] = useState(Boolean(sessionId))
  const [messagesError, setMessagesError] = useState(false)
  // Lazy history: `messages` is a window (newest page first, older pages
  // prepended on scroll), and this meta says where the window starts —
  // the cursor for the next older page and the user-message count it
  // skipped. The ref mirrors the state for async loaders.
  const [pageMetaState, setPageMetaState] =
    useState<MessagePageMeta>(EMPTY_PAGE_META)
  const pageMetaRef = useRef<MessagePageMeta>(EMPTY_PAGE_META)
  const applyPageMeta = useCallback((meta: MessagePageMeta) => {
    pageMetaRef.current = meta
    setPageMetaState(meta)
  }, [])
  const [olderLoading, setOlderLoading] = useState(false)
  const [olderError, setOlderError] = useState(false)
  const olderLoadingRef = useRef(false)
  const olderGuard = useRef(createLatestGuard())
  // Scroll anchor captured just before an older page prepends, applied
  // in a layout effect so the reader's place does not jump.
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)
  const [mediaMap, setMediaMap] = useState<MediaMap>(new Map())
  // Pixel size by snapshot URL (the manifest carries it) and whether this
  // thread's manifest has settled: an image must not start on a live URL
  // that its snapshot is about to replace — that downloaded each one twice.
  const [mediaSizes, setMediaSizes] = useState<Map<string, MediaSize>>(
    () => new Map(),
  )
  const [mediaThumbs, setMediaThumbs] = useState<Map<string, string>>(
    () => new Map(),
  )
  const applyMedia = useCallback((entries: ReadonlyMap<string, MediaEntry>) => {
    setMediaMap(mediaMapOf(entries))
    setMediaSizes(mediaSizesOf(entries))
    const thumbs = new Map<string, string>()
    for (const [thumb, source] of mediaSourcesOf(entries))
      thumbs.set(source, thumb)
    setMediaThumbs(thumbs)
  }, [])
  const [mediaReady, setMediaReady] = useState(true)
  const mediaAskedRef = useRef("")
  const brokenMediaRef = useRef(new Set<string>())
  const draftRef = useRef("")
  const draftSessionRef = useRef("")
  const joinedStore = useRef(new Map<string, JoinedFile[]>())
  const joinedSessionRef = useRef("")
  const joinedRef = useRef<JoinedFile[]>([])
  const [joined, setJoined] = useState<JoinedFile[]>([])
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const migratingFromBlankRef = useRef("")
  const threadsGuard = useRef(createLatestGuard())
  const statusEventAtRef = useRef(new Map<string, number>())
  const promptRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  )
  useEffect(
    () => () => {
      if (promptRefreshTimerRef.current) {
        clearTimeout(promptRefreshTimerRef.current)
        promptRefreshTimerRef.current = null
      }
    },
    [],
  )
  const [stopBusy, setStopBusy] = useState(false)
  const [stopGuarded, setStopGuarded] = useState(false)
  const stopGuardUntilRef = useRef(0)
  const stopGuardTimerRef = useRef<number | null>(null)
  const armStopGuard = useCallback((ms = STOP_GUARD_MS) => {
    const until = Date.now() + ms
    if (until > stopGuardUntilRef.current) stopGuardUntilRef.current = until
    setStopGuarded(true)
    if (stopGuardTimerRef.current !== null) {
      window.clearTimeout(stopGuardTimerRef.current)
    }
    stopGuardTimerRef.current = window.setTimeout(() => {
      stopGuardTimerRef.current = null
      if (Date.now() >= stopGuardUntilRef.current) {
        setStopGuarded(false)
      }
    }, Math.max(0, stopGuardUntilRef.current - Date.now()))
  }, [])
  useEffect(
    () => () => {
      if (stopGuardTimerRef.current !== null) {
        window.clearTimeout(stopGuardTimerRef.current)
        stopGuardTimerRef.current = null
      }
    },
    [],
  )
  const [receipts, setReceipts] = useState<LocalReceipt[]>([])
  // The persisted waiting list of the open thread (server-owned,
  // /api/thread-queue): messages typed while a turn runs. The control
  // plane flushes them in order on session idle; this state only
  // mirrors it for the dock, refreshed on open and on queue.changed.
  const [queueItems, setQueueItems] = useState<ThreadQueueItemView[]>([])
  const [queueBusyId, setQueueBusyId] = useState("")
  const [queueDeferredId, setQueueDeferredId] = useState("")
  const [loadedSessions, setSessions] = useState<SessionInfo[]>([])
  // Hide queued rows immediately, including during an older history refresh.
  // Failed rows reappear when the queue drains.
  const sessions = useMemo(() => {
    const queued = new Set(job.ids)
    return loadedSessions.filter(
      (item) => !queued.has(item.id) && !deadThreadsRef.current.has(item.id),
    )
  }, [loadedSessions, job.ids, deadThreadsRef])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [threadsError, setThreadsError] = useState("")
  const [sessionStatus, setSessionStatus] = useState<
    Record<string, SessionStatus>
  >({})
  const [historyRequested, setThreadsOpen] = useState(false)
  const [historyInCouncil, setHistoryInCouncil] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const drawerPaperRef = useRef<HTMLDivElement | null>(null)
  // The model/desktop drawer shares the app-wide overlay contract: Escape
  // closes (top overlay only), focus enters the panel and returns to the
  // exact trigger, Tab stays confined. The Drawer's Paper is the dialog.
  useOverlayA11y(
    drawerOpen,
    useCallback(() => setDrawerOpen(false), []),
    drawerPaperRef,
  )
  const [personas, setPersonas] = useState<PersonaInfo[]>([])
  const [personasLoaded, setPersonasLoaded] = useState(false)
  const [threadPersona, setThreadPersona] = useState<Record<string, string>>({})
  const personaName = useMemo(() => {
    const names = new Map<string, string>()
    // The first entry wins, as in the persona picker (built-ins come first).
    for (const { id, name } of personas) {
      if (!names.has(id)) names.set(id, name)
    }
    return (id: string | undefined) =>
      !id || id === "assistant"
        ? "Assistant"
        : names.get(id) ?? BUILTIN_PERSONA_NAMES[id] ?? id
  }, [personas])
  const personaLabel = useCallback(
    (id: string) => personaName(threadPersona[id]),
    [threadPersona, personaName],
  )
  const [newPersonaId, setNewPersonaId] = useState(
    () => initialDraft?.personaId || "assistant",
  )
  const [optionsOpen, setOptionsOpen] = useState(false)
  const starterRef = useRef<((text: string) => void) | null>(null)
  const clearAcceptedRef = useRef<((expected: string) => void) | null>(null)
  const [menuThread, setMenuThread] = useState<SessionInfo | null>(null)
  const [dirs, setDirs] = useState<ThreadDirInfo[]>([])
  const [dirsLoaded, setDirsLoaded] = useState(false)
  const [threadDirMap, setThreadDirMap] = useState<Record<string, string>>({})
  // Delegation watches (GET /api/delegations): creator → subject pairs so a
  // hidden member's busy state (council `worker:` threads the list filters
  // out) can show as the owner thread's spinner.
  const [delegations, setDelegations] = useState<DelegationWatch[]>([])
  // Every council of the user (GET /api/councils), for the floating
  // Councils button in the open thread. Null until the first good load so
  // `threadCouncils` can tell "unknown yet" from "council was closed".
  const [councilList, setCouncilList] = useState<CouncilSummary[] | null>(null)
  // set when a notice (bell or native) opens a thread; `seq` distinguishes
  // repeat notices for the same thread so the panel re-expands its folder
  const [notifyFocus, setNotifyFocus] = useState<{
    sessionId: string
    seq: number
  }>({ sessionId: "", seq: 0 })
  const [folderDialog, setFolderDialog] = useState<{
    mode: "create" | "rename"
    dir?: ThreadDirInfo
  } | null>(null)
  const [folderName, setFolderName] = useState("")
  const [folderProject, setFolderProject] = useState("")
  const [folderDeleteTarget, setFolderDeleteTarget] =
    useState<ThreadDirInfo | null>(null)
  const [folderMenuDir, setFolderMenuDir] = useState<ThreadDirInfo | null>(null)
  const [moveMenuThread, setMoveMenuThread] = useState<SessionInfo | null>(null)
  // The conversation's notification rule (⋯ → Notifications natives…).
  const [notifyMenuThread, setNotifyMenuThread] =
    useState<SessionInfo | null>(null)
  // The policy store, so the menu's mark follows a rule changed elsewhere.
  useNotifyPolicy()
  const [newThreadDir, setNewThreadDir] = useState(
    () => initialDraft?.dirId ?? "",
  )
  // Team project memory: the blank composer's project pick (applied when the
  // first send creates the session), the accessible catalog, and the thread
  // whose binding the thread-menu dialog edits.
  const [newThreadProject, setNewThreadProject] = useState(
    () => initialDraft?.projectId ?? "",
  )
  const [vikingShared, setVikingShared] = useState(false)
  const [vikingProjects, setVikingProjects] = useState<UserVikingProject[]>([])
  const [threadProjectMap, setThreadProjectMap] = useState<
    Record<string, ThreadVikingProjectBinding["project"]>
  >({})
  const [projectThread, setProjectThread] = useState<SessionInfo | null>(null)
  const [openThreadProject, setOpenThreadProject] = useState<{
    name: string
    slug: string
    kind: ThreadProjectKind
    path?: string
    archived?: boolean
    inherited: boolean
    folderName?: string
  } | null>(null)
  const openThreadProjectSeq = useRef(0)
  // Blank-composer pick: bind the new session to the no-step-cap agent so a
  // long coordinating turn is never cut at the default step guard (512).
  const [newUnlimitedSteps, setNewUnlimitedSteps] = useState(
    () => Boolean(initialDraft?.unlimitedSteps),
  )
  // Sandbox threads: live rows by session id (badge/bar/merge) and the
  // blank composer's profile pick.
  const [sandboxBySession, setSandboxBySession] = useState<
    Map<string, SandboxThreadInfo>
  >(() => new Map())
  const sandboxBySessionRef = useRef(sandboxBySession)
  sandboxBySessionRef.current = sandboxBySession
  const [sandboxProfiles, setSandboxProfiles] = useState<SandboxProfileEntry[]>(
    [],
  )
  const [sandboxProfilesLoaded, setSandboxProfilesLoaded] = useState(false)
  const [newSandboxProfile, setNewSandboxProfile] = useState(
    () => initialDraft?.sandboxProfile ?? "",
  )
  const [renameTarget, setRenameTarget] = useState<SessionInfo | null>(null)
  const [relayTarget, setRelayTarget] = useState<SessionInfo | null>(null)
  const [renameTitle, setRenameTitle] = useState("")
  const [deleteTargets, setDeleteTargets] = useState<SessionInfo[]>([])
  const [actionBusy, setActionBusy] = useState(false)
  const [threadSelectMode, setThreadSelectMode] = useState(false)
  const [selectedThreads, setSelectedThreads] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [setupOpen, setSetupOpen] = useState(false)
  const setupLabel =
    me.language === "fr" ? "Connecter un compte IA" : "Connect an AI account"
  const [model, setModel] = useState(
    () =>
      initialDraft?.modelKey ||
      (me.model?.providerID && me.model.modelID
        ? `${me.model.providerID}/${me.model.modelID}`
        : ""),
  )
  // Saved thinking effort for the current model; "" means model default.
  const [effort, setEffort] = useState(
    () => initialDraft?.effort || me.model?.thinkingEffort || "",
  )
  const [effortSaving, setEffortSaving] = useState(false)
  // Per-thread picker scoping: the model/effort state above always belongs
  // to one thread — modelForRef names it ("" = the blank composer). A pick
  // made here is stored on that thread only (PUT with sessionId); the
  // desktop default on /api/me is just the fallback for threads without a
  // pick. Config and owner-approved CLI changes update that default.
  const activeSessionRef = useRef(sessionId)
  activeSessionRef.current = sessionId
  const modelForRef = useRef("")
  const pickExplicitRef = useRef({ model: false, effort: false })
  const pickSeqRef = useRef(0)
  // Blank composer pick, synchronized with the active thread draft until the
  // first send creates the thread and stores it as that thread's own pick.
  const blankPickRef = useRef<{ modelKey?: string; effort?: string } | null>(
    initialDraft && (initialDraft.modelKey || initialDraft.effort)
      ? {
          ...(initialDraft.modelKey ? { modelKey: initialDraft.modelKey } : {}),
          ...(initialDraft.effort ? { effort: initialDraft.effort } : {}),
        }
      : null,
  )
  const threadModelGuard = useRef(createLatestGuard())
  // Model/effort writes are coordinated (serialized, per-channel staleness)
  // by the shared saver — see model-effort.ts for the contract.
  const settingsSaverRef = useRef<SettingsSaver | null>(null)
  const onMeRefreshedRef = useRef(onMeRefreshed)
  onMeRefreshedRef.current = onMeRefreshed
  if (!settingsSaverRef.current) {
    settingsSaverRef.current = createSettingsSaver({
      putModel: (key, sessionId) =>
        api("/api/model", {
          method: "PUT",
          body: JSON.stringify({
            providerID: key.slice(0, key.indexOf("/")),
            modelID: key.slice(key.indexOf("/") + 1),
            ...(sessionId ? { sessionId } : {}),
          }),
        }),
      putThinking: (value, sessionId) =>
        api("/api/thinking", {
          method: "PUT",
          body: JSON.stringify({
            effort: value,
            ...(sessionId ? { sessionId } : {}),
          }),
        }),
      // Per-thread saves reconcile against that thread's effective pick,
      // never the desktop-wide /api/me — the two must not overwrite each
      // other (that cross-talk was the bug).
      fetchMe: (sessionId) =>
        sessionId
          ? api<MeLike>(
              `/api/thread-model?sessionId=${encodeURIComponent(sessionId)}`,
            )
          : api<MeLike>("/api/me"),
      adoptServer: (next, sessionId) => {
        if (!sessionId) onMeRefreshedRef.current?.(next as Me)
        // A save for a thread the user already left must not paint the
        // newly opened thread's picker.
        if (sessionId && activeSessionRef.current !== sessionId) return
        if (sessionId) {
          const payload = next as ThreadModelPayload
          if (payload.thread !== undefined) {
            pickExplicitRef.current = {
              model: Boolean(
                payload.thread?.providerID && payload.thread?.modelID,
              ),
              effort: Boolean(payload.thread?.thinkingEffort),
            }
            modelForRef.current = sessionId
          }
        }
        const info = next.model
        if (info?.providerID && info.modelID) {
          const key = `${info.providerID}/${info.modelID}`
          setModel((current) => (current === key ? current : key))
        }
        // While an effort save is still queued we keep the optimistic
        // value — the older snapshot must not clobber a pick the queue
        // has not written yet.
        if (!settingsSaverRef.current?.effortPending()) {
          const serverEffort = info?.thinkingEffort ?? ""
          setEffort((current) =>
            current === serverEffort ? current : serverEffort,
          )
        }
      },
      revertModel: (previous, sessionId) => {
        if (!sessionId || activeSessionRef.current === sessionId)
          setModel(previous)
      },
      revertEffort: (previous, sessionId) => {
        if (!sessionId || activeSessionRef.current === sessionId)
          setEffort(previous)
      },
      setEffortSaving,
      onError: setError,
      isTeamLocked: isTeamLockedError,
    })
  }
  const settingsSaver = settingsSaverRef.current
  const [desktopKey, setDesktopKey] = useState(0)
  const [screen, setScreen] = useState<{
    sessionId: string
    requested?: string
    path: string
  } | null>(null)
  const [screenError, setScreenError] = useState("")
  const [classicHeld, setHeld] = useState(false)
  const [classicOrigin, setHoldOrigin] = useState<"desktop" | "chat">("chat")
  const [screenOutcome, setScreenOutcome] = useState<ScreenOutcomeRecord | null>(
    () => {
      if (!sessionId) return null
      const synced = conversations.peekOutcome(sessionId)
      return synced !== undefined ? synced : readScreenOutcome(sessionId)
    },
  )
  useLayoutEffect(() => {
    if (!sessionId) {
      setScreenOutcome(null)
      return
    }
    const synced = conversations.peekOutcome(sessionId)
    setScreenOutcome(
      synced !== undefined ? synced : readScreenOutcome(sessionId),
    )
    return conversations.subscribeOutcome(sessionId, (next) => {
      setScreenOutcome(next)
      if (next) saveScreenOutcome(sessionId, next)
      else removeScreenOutcome(sessionId)
    })
  }, [sessionId, conversations])
  useEffect(() => {
    if (!sessionId) return
    void conversations.loadOutcome(sessionId)
  }, [sessionId, conversations])
  const [previewMode, setPreviewMode] = useState<"closed" | "pane" | "overlay">(
    () =>
      searchParam(locationSearch, PARAM_PREVIEW) === "1"
        ? typeof window !== "undefined" && window.innerWidth <= 899
          ? "overlay"
          : "pane"
        : "closed",
  )
  const [previewWidth, setPreviewWidth] = useState(() => {
    const raw = Number(sessionStorage.getItem("ob-preview-width"))
    return Number.isFinite(raw) && raw >= 280 ? raw : 520
  })
  const [previewFrame, setPreviewFrame] = useState<{ frameUrl: string } | null>(
    null,
  )
  const [previewError, setPreviewError] = useState("")
  // Bumped by the pane's "Wake": the mint effect runs again, and the
  // dashboard's mint is what brings a sleeping desktop up.
  const [previewRemint, setPreviewRemint] = useState(0)
  // The pane row and the box holding its side panes are both measured:
  // their difference is the width the split leaves to the chat.
  const [previewRowRef, paneRowWidth] = useElementWidth<HTMLDivElement>()
  const [sidePanesRef, sidePanesWidth] = useElementWidth<HTMLDivElement>()
  const previewPaneRef = useRef<HTMLDivElement>(null)
  /** Which side pane opened last — Escape dismisses in Back's order. */
  const [chosenPane, choosePane] = useState<SidePane | "">("")
  // The pane whose UI close is still travelling through history: the URL
  // keeps naming it until the traversal lands, and the URL-sync effects
  // must follow the user, not re-open what was just dismissed.
  const closingPaneRef = useClosingPane()
  const widthRef = useRef(previewWidth)
  const [councilMode, setCouncilMode] = useState<"closed" | "pane" | "overlay">(
    () =>
      searchParam(locationSearch, PARAM_COUNCIL)
        ? typeof window !== "undefined" && window.innerWidth <= 899
          ? "overlay"
          : "pane"
        : "closed",
  )
  const [councilWidth, setCouncilWidth] = useState(() => {
    const raw = Number(sessionStorage.getItem("ob-council-width"))
    return Number.isFinite(raw) && raw >= 280 ? raw : 420
  })
  const councilWidthRef = useRef(councilWidth)
  const councilPaneRef = useRef<HTMLDivElement>(null)
  const [councilMaximized, setCouncilMaximized] = useState(false)
  useEffect(() => {
    if (councilMode !== "pane") {
      setCouncilMaximized(false)
      return
    }
    const sync = () =>
      setCouncilMaximized(
        Boolean(
          document.fullscreenElement &&
            document.fullscreenElement === councilPaneRef.current,
        ),
      )
    document.addEventListener("fullscreenchange", sync)
    return () => document.removeEventListener("fullscreenchange", sync)
  }, [councilMode])
  const [councilName, setCouncilName] = useState(() =>
    searchParam(locationSearch, PARAM_COUNCIL),
  )
  const [councilData, setCouncilData] = useState<CouncilData | null>(null)
  const [councilError, setCouncilError] = useState("")
  const [councilActionError, setCouncilActionError] = useState("")
  const councilContextRef = useRef({ mode: councilMode, name: councilName })
  councilContextRef.current = { mode: councilMode, name: councilName }
  const [councilMemberId, setCouncilMemberId] = useState(() =>
    searchParam(locationSearch, PARAM_MEMBER),
  )
  const [fileMode, setFileMode] = useState<"closed" | "pane" | "overlay">(() =>
    searchParam(locationSearch, PARAM_FILEVIEW)
      ? typeof window !== "undefined" && window.innerWidth <= 899
        ? "overlay"
        : "pane"
      : "closed",
  )
  const [fileWidth, setFileWidth] = useState(() => {
    const raw = Number(sessionStorage.getItem("ob-file-width"))
    return Number.isFinite(raw) && raw >= 280 ? raw : 520
  })
  const fileWidthRef = useRef(fileWidth)
  const filePaneRef = useRef<HTMLDivElement>(null)
  const [screenMode, setScreenMode] = useState<"closed" | "pane" | "overlay">(
    () =>
      searchParam(locationSearch, PARAM_SCREEN) === "1"
        ? typeof window !== "undefined" && window.innerWidth <= 899
          ? "overlay"
          : "pane"
        : "closed",
  )
  const [screenWidth, setScreenWidth] = useState(() => {
    const raw = Number(sessionStorage.getItem("ob-screen-width"))
    return Number.isFinite(raw) && raw >= 280 ? raw : 560
  })
  const screenWidthRef = useRef(screenWidth)
  const screenPaneRef = useRef<HTMLDivElement>(null)
  const [filePath, setFilePath] = useState(() =>
    searchParam(locationSearch, PARAM_FILEVIEW),
  )
  // Latest-wins guard for council loads: fast group switching must never
  // let a slow fetch for the previous council paint over the new one.
  const councilLoadGuard = useRef(createLatestGuard())
  const [classicBusy, setControlBusy] = useState(false)
  const viewer = useViewerChoice()
  const touch = !desktopMode && viewer.enabled
  const offerTouch = viewer.available && !desktopMode && !touch && !classicBusy && !classicHeld
  const showTouch = useCallback(() => viewer.select(true), [viewer.select])
  const viewportMobile = useMobile()
  // Small-screen layout is space-driven: in the global split screen this
  // workspace may sit in a phone-narrow pane while the window stays wide,
  // so its own measured width (root ref below) flips it to the mobile
  // layout exactly like a narrow viewport does. Until the first
  // measurement lands (width 0), the viewport flag alone decides.
  const [workspaceRef, workspaceWidth] = useElementWidth<HTMLDivElement>()
  const narrowPane = isNarrowPane(workspaceWidth)
  const mobile = viewportMobile || narrowPane
  // The chat column is sized by the split, not by the workspace: side
  // panes (council, preview, file, screen) share its row, so dragging the
  // council pane large leaves the chat phone-narrow in a wide window.
  // The chat's own format (chatMobile) follows that width. What places
  // the panes — pane vs overlay — and the workspace chrome (top bar,
  // padding) keep following `mobile`: keyed on the chat's width, a pane
  // squeezing the chat would turn itself into an overlay and free the
  // space that made it one. The flag is therefore measured from the row
  // and the side-panes box, never from the chat paper, whose width
  // depends on it (the history column collapses when it flips).
  const chatNarrow = isNarrowPane(chatColumnWidth(paneRowWidth, sidePanesWidth))
  const chatMobile = mobile || chatNarrow
  // Threads history behavior: swap-in overlay on phones AND mid-width
  // desktops (single permanent history column only ≥1200px) AND wherever
  // side panes leave the chat too little room for a second column.
  const threadsOverlay = chatMobile || midWidth
  const threadsOpen =
    historyRequested && (councilMode === "closed" || historyInCouncil)
  useLayoutEffect(() => {
    if (councilMode === "closed") setHistoryInCouncil(false)
  }, [councilMode])

  // Preview/council panes are URL screens (?preview=1, ?council=name,
  // ?member=id): opening pushes, Back/Forward and reload restore them,
  // member switches replace. The mode itself (pane vs overlay) stays a
  // layout-width concern below; the URL only carries open/closed + identity.
  const previewParam = searchParam(locationSearch, PARAM_PREVIEW) === "1"
  const screenParam = searchParam(locationSearch, PARAM_SCREEN) === "1"
  const councilParam = searchParam(locationSearch, PARAM_COUNCIL)
  const memberParam = searchParam(locationSearch, PARAM_MEMBER)
  const fileParam = searchParam(locationSearch, PARAM_FILEVIEW)
  // biome-ignore lint/correctness/useExhaustiveDependencies: closingPaneRef is a ref, read live on purpose — a close never re-triggers the URL sync
  useEffect(() => {
    const action = paneSyncAction(
      previewParam,
      previewMode,
      closingPaneRef.current === "preview",
    )
    if (action === "open") {
      choosePane("preview")
      setPreviewMode(mobile ? "overlay" : "pane")
    } else if (action === "close") {
      if (document.fullscreenElement) void document.exitFullscreen()
      setPreviewMode("closed")
    }
  }, [previewParam, previewMode, mobile])
  // biome-ignore lint/correctness/useExhaustiveDependencies: closingPaneRef is a ref, read live on purpose — a close never re-triggers the URL sync
  useEffect(() => {
    const action = paneSyncAction(
      screenParam,
      screenMode,
      closingPaneRef.current === "screen",
    )
    if (action === "open") {
      choosePane("screen")
      setScreenMode(mobile || touch ? "overlay" : "pane")
    } else if (action === "close") {
      if (document.fullscreenElement) void document.exitFullscreen()
      setScreenMode("closed")
    }
  }, [screenParam, screenMode, mobile, touch])
  // biome-ignore lint/correctness/useExhaustiveDependencies: closingPaneRef is a ref, read live on purpose — a close never re-triggers the URL sync
  useEffect(() => {
    if (
      councilParam &&
      councilParam.toLowerCase() !== councilName.toLowerCase()
    ) {
      councilLoadGuard.current.begin()
      setCouncilData(null)
      setCouncilError("")
      setCouncilActionError("")
      setCouncilName(councilParam)
    }
    const action = paneSyncAction(
      Boolean(councilParam),
      councilMode,
      closingPaneRef.current === "council",
    )
    if (action === "open") {
      choosePane("council")
      setCouncilMode(mobile ? "overlay" : "pane")
    } else if (action === "close") {
      if (document.fullscreenElement) void document.exitFullscreen()
      setCouncilMode("closed")
    }
  }, [councilParam, councilName, councilMode, mobile])
  useEffect(() => {
    if (memberParam !== councilMemberId) setCouncilMemberId(memberParam)
  }, [memberParam, councilMemberId])
  // biome-ignore lint/correctness/useExhaustiveDependencies: closingPaneRef is a ref, read live on purpose — a close never re-triggers the URL sync
  useEffect(() => {
    const shown = Boolean(fileParam && chatLinkUrl(fileParam))
    if (shown && fileParam !== filePath) setFilePath(fileParam)
    const action = paneSyncAction(
      shown,
      fileMode,
      closingPaneRef.current === "file",
    )
    if (action === "open") {
      choosePane("file")
      setFileMode(mobile ? "overlay" : "pane")
    } else if (action === "close") {
      if (document.fullscreenElement) void document.exitFullscreen()
      setFileMode("closed")
    }
  }, [fileParam, filePath, fileMode, mobile])

  // Chat file links land here (FilePreviewContext): a click on a served
  // desktop file opens it in the split previewer instead of a new tab.
  // First open pushes a history entry (Back closes); following another
  // file link inside the pane swaps it in place.
  const openPreferred = usePreferredViewer()
  const previewChatFile = useCallback(
    (src: string) => {
      const path = filePathFromSrc(src)
      if (!path) return
      if (fileMode === "closed") {
        choosePane("file")
        setFilePath(path)
        setFileMode(mobile ? "overlay" : "pane")
        pushSearch({ [PARAM_FILEVIEW]: path })
      } else if (path !== filePath) {
        setFilePath(path)
        pushSearch({ [PARAM_FILEVIEW]: path }, { replace: true })
      }
    },
    [fileMode, filePath, mobile, pushSearch],
  )
  const fileSrc = filePath ? (chatLinkUrl(filePath) ?? "") : ""
  const openChatFile = useCallback(
    (src: string) => {
      const path = filePathFromSrc(src)
      if (path && !openPreferred(path, () => previewChatFile(src)))
        previewChatFile(src)
    },
    [openPreferred, previewChatFile],
  )

  const selectCouncilMember = useCallback(
    (id: string) => {
      setCouncilMemberId(id)
      pushSearch({ [PARAM_MEMBER]: id || null }, { replace: true })
    },
    [pushSearch],
  )

  // Back-dismiss layers for the workspace's transient surfaces: the
  // swap-in thread history (overlay widths only — the permanent column
  // is not dismissible) and the action menus. Dialogs and the views
  // drawer get theirs from AccessibleDialog/useOverlayA11y.
  const closeThreadsPanel = useCallback(() => setThreadsOpen(false), [])
  useBackLayer(threadsOpen, closeThreadsPanel, {
    name: "threads",
    enabled: threadsOverlay,
  })
  useBackLayer(Boolean(menuThread), () => setMenuThread(null), {
    name: "menu",
  })
  useBackLayer(Boolean(moveMenuThread), () => setMoveMenuThread(null), {
    name: "menu",
  })
  useBackLayer(Boolean(folderMenuDir), () => setFolderMenuDir(null), {
    name: "menu",
  })
  // Batch-select is a mode screen on phones: Back leaves it (and drops
  // the selection) before it can leave the thread.
  const exitSelectMode = useCallback(() => {
    setDeleteTargets([])
    setThreadSelectMode(false)
    setSelectedThreads(new Set())
  }, [])
  useBackLayer(threadSelectMode, exitSelectMode, { name: "select-mode" })

  // skills power @skills/ mentions in the composer (including team pack skills)
  const loadSkills = useCallback(() => {
    skillsRequestedRef.current = true
    const seq = ++skillsSeqRef.current
    api<{ skills?: SkillSummary[] }>("/api/skills")
      .then((body) => {
        if (seq !== skillsSeqRef.current) return
        setSkillList(body.skills ?? [])
      })
      .catch(() => {
        if (seq === skillsSeqRef.current) skillsRequestedRef.current = false
      })
  }, [])
  const ensureSkills = useCallback(() => {
    if (skillsRequestedRef.current) return
    loadSkills()
  }, [loadSkills])
  // team pack references power @packs/, @docs/, @mcp/, and @tours/ mentions
  const loadPackRefs = useCallback(() => {
    packRefsRequestedRef.current = true
    const seq = ++packRefsSeqRef.current
    api<Partial<PackReferenceBundle>>("/api/team-packs/references")
      .then((body) => {
        if (seq !== packRefsSeqRef.current) return
        setPackRefs({
          packs: Array.isArray(body.packs) ? body.packs : [],
          docs: Array.isArray(body.docs) ? body.docs : [],
          mcp: Array.isArray(body.mcp) ? body.mcp : [],
          tours: Array.isArray(body.tours) ? body.tours : [],
        })
      })
      .catch(() => {
        if (seq === packRefsSeqRef.current) packRefsRequestedRef.current = false
      })
  }, [])
  const ensurePackRefs = useCallback(() => {
    if (packRefsRequestedRef.current) return
    loadPackRefs()
  }, [loadPackRefs])
  // projects power @project(s)/ mentions and local-project linking on folders/threads
  const [projectsLoaded, setProjectsLoaded] = useState(false)
  const loadProjects = useCallback(async () => {
    projectsRequestedRef.current = true
    try {
      const body = await api<{ projects?: ProjectMention[] }>("/api/projects")
      setProjectList(body.projects ?? [])
      setProjectsLoaded(true)
    } catch {
      // Keep the last good catalog: a hiccup must not wipe a valid pick.
    }
  }, [])
  const ensureProjects = useCallback(() => {
    if (projectsRequestedRef.current) return
    void loadProjects()
  }, [loadProjects])
  useEffect(() => {
    void loadProjects()
  }, [loadProjects])
  const localProjects = useMemo(
    () =>
      projectList.filter(
        (project) => !project.shared && project.category !== "shared",
      ),
    [projectList],
  )
  // plugins with reports power @reports/ mentions in the composer
  const ensureReports = useCallback(() => {
    if (reportsRequestedRef.current) return
    reportsRequestedRef.current = true
    api<{ plugins?: ReportMention[] }>("/api/reports?status=all")
      .then((body) => setReportList(body.plugins ?? []))
      .catch(() => setReportList([]))
  }, [])
  const { plugins: installedPlugins } = usePlugins()
  const embeds = usePluginEmbedsOptional()
  const [chatEmbedsOpen, setChatEmbedsOpen] = useState(false)
  const installedPluginTabs = useMemo(
    () => pluginTabs(installedPlugins),
    [installedPlugins],
  )
  // Plugins' chat actions (dashboard.actions): each opens a page of its own
  // in the split beside the conversation.
  const {
    toolbar: pluginActions,
    menu: threadCommands,
    commands: shellCommands,
  } = useMemo(
    () => shellRegistry(installedPlugins, installedPluginTabs),
    [installedPlugins, installedPluginTabs],
  )
  // What a plugin page opened beside this chat is told about the open
  // conversation: its title, persona, folder, active team project (own
  // binding or inherited from its folder) and whether a turn runs.
  useEffect(() => {
    const dirById = new Map(dirs.map((d) => [d.id, d] as const))
    publishThreadInfos(
      sessions.map((item) => {
        const dirId = threadDirMap[item.id]
        const dir = dirId ? (dirById.get(dirId) ?? null) : null
        const folder = dir ? { id: dir.id, name: dir.name } : null
        const eligible = !sandboxBySession.has(item.id) && !item.parentID
        const own = eligible ? threadProjectMap[item.id] : undefined
        const fromFolder = eligible ? (dir?.project ?? null) : null
        const project = own
          ? { id: own.id, slug: own.slug, name: own.name, inherited: false }
          : fromFolder
            ? {
                id: fromFolder.id,
                slug: fromFolder.slug,
                name: fromFolder.name,
                inherited: true,
              }
            : null
        return {
          id: item.id,
          title: item.title?.trim() || "",
          persona: threadPersona[item.id]
            ? personaName(threadPersona[item.id])
            : null,
          busy: councilRunning(sessionStatus[item.id]),
          folder,
          project,
        }
      }),
    )
  }, [
    sessions,
    threadPersona,
    sessionStatus,
    personaName,
    dirs,
    threadDirMap,
    threadProjectMap,
    sandboxBySession,
  ])
  const pluginRenderers = useMemo(() => {
    const map = new Map<string, PluginRenderer>()
    for (const plugin of installedPlugins) {
      if (!plugin.enabled) continue
      for (const renderer of plugin.manifest.textbox?.renderers ?? []) {
        const commands = (renderer.commands ?? []).flatMap((id) =>
          shellCommands.filter(
            (cmd) => cmd.id === `${plugin.pluginId}:${id}` && cmd.target.thread,
          ),
        )
        const view = { title: renderer.title, spec: renderer.spec, commands }
        map.set(`${plugin.pluginId}:${renderer.type}`, view)
        // Legacy fences without a plugin id keep their display-only renderer.
        map.set(renderer.type, view)
      }
    }
    return map
  }, [installedPlugins, shellCommands])
  const pluginCommands = useMemo(
    () => collectPluginCommands(installedPlugins),
    [installedPlugins],
  )
  const pluginButtons = useMemo(
    () =>
      installedPlugins
        .filter((plugin) => plugin.enabled)
        .flatMap((plugin) =>
          (plugin.manifest.textbox?.buttons ?? []).map((button) => ({
            plugin: plugin.pluginId,
            ...button,
          })),
        ),
    [installedPlugins],
  )
  const pluginValidators = useMemo(
    () =>
      installedPlugins
        .filter((plugin) => plugin.enabled)
        .flatMap((plugin) =>
          (plugin.manifest.textbox?.validators ?? []).map((validator) => ({
            plugin: plugin.pluginId,
            ...validator,
          })),
        ),
    [installedPlugins],
  )
  const pluginAccept = useMemo(() => {
    for (const plugin of installedPlugins) {
      if (!plugin.enabled) continue
      const accept = plugin.manifest.textbox?.attachments?.accept ?? []
      if (accept.length > 0) return accept.join(",")
    }
    return ""
  }, [installedPlugins])
  // installed plugins power @plugins/ mentions in the composer
  const pluginMentions = useMemo<PluginMention[]>(
    () =>
      installedPlugins.map((plugin) => ({
        pluginId: plugin.pluginId,
        name: plugin.name || plugin.pluginId,
        description: plugin.description,
        enabled: plugin.enabled,
      })),
    [installedPlugins],
  )
  const pluginMentionSources = useMemo(
    () => collectPluginMentionSources(installedPlugins),
    [installedPlugins],
  )
  const unread = useUnreadThreads()
  const outputRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  // Mirror of stickRef for rendering: the "jump to latest" pill shows while
  // the reader scrolled away from the bottom.
  const [atBottom, setAtBottom] = useState(true)
  // Reading mode: the reader scrolled well up into history, so the orb row
  // shrinks to a mini status line and the composer slims to its bare field.
  // Hysteresis via nextReadingMode — the shrink frees log height, which
  // would otherwise flip the mode back and forth near one threshold.
  const [readingMode, setReadingMode] = useState(false)
  const readingModeRef = useRef(false)
  readingModeRef.current = readingMode
  // The full orb row stays mounted briefly after reading mode starts so
  // it can morph down (canvas size + row height, CSS in app.css) instead
  // of vanishing the instant the mini orb appears in the composer pill.
  // Keep in sync with the ob-orb-row transition durations.
  const [orbRowLeaving, setOrbRowLeaving] = useState(false)
  useEffect(() => {
    if (!readingMode) {
      setOrbRowLeaving(false)
      return
    }
    setOrbRowLeaving(true)
    const timer = window.setTimeout(() => setOrbRowLeaving(false), 300)
    return () => window.clearTimeout(timer)
  }, [readingMode])
  const messagesJsonRef = useRef("")
  const messagesRef = useRef<ChatMessage[]>([])
  // Current-thread mirror for async guards: a tick or media load started for
  // one thread must never paint after the user switched to another — the
  // classic race shows the previous (often busy) thread's transcript under
  // the newly selected one.
  const sessionIdRef = useRef(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  // Separate guards per resource: a message tick must not invalidate an
  // in-flight media load (both fire together on session.idle), only a
  // newer load of the same kind does.
  const tickGuard = useRef(createLatestGuard())
  const mediaGuard = useRef(createLatestGuard())
  const menuAnchor = useRef<HTMLElement | null>(null)
  const restoredRef = useRef(false)
  // Set once the first history load COMPLETES (success or failure). The
  // restore decision must never run against a list that simply has not
  // arrived yet: sessionsLoading starts false, so gating on it alone let
  // the restore mark itself done against an empty list and never run again.
  const sessionsLoadedRef = useRef(false)
  const stoppingRef = useRef(false)

  const running = phase === "running"
  const { live, reconnects, subscribe } = useEventStream(running)
  const { models, modelsError, loadModels, cronJobs, loadCron } =
    useComposerCatalogs(running ? me.id : null, messagesLoading, { subscribe, reconnects })
  const [overrides, setOverrides] = useState(new Map<string, {text:string | null; sources:string[]}>())
  useEffect(() => {
    setOverrides(new Map())
    return subscribe(event => {
      if (event.type !== "middleware.display") return
      const value = event.properties as {thread:string; id:string; text:string|null; sources:string[]}
      if (value?.thread !== sessionId || !Array.isArray(value.sources)) return
      setOverrides(previous => {
        const next = new Map(previous)
        next.set(value.id, value)
        if (next.size > 50) next.delete(next.keys().next().value!)
        return next
      })
    })
  }, [subscribe, sessionId])
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<WorkspaceTab>>(
    () => new Set(tab === "chat" || tab === "desktop" ? [] : [tab]),
  )
  useEffect(() => {
    setMountedTabs((current) =>
      current.has(tab) ? current : new Set([...current, tab]),
    )
  }, [tab])

  useEffect(() => {
    return subscribe((event) => {
      if (
        event.type === "projects.changed" ||
        (event.type === "team.changed" && projectsRequestedRef.current)
      ) {
        void loadProjects()
      }
      if (
        event.type === "catalog.changed" ||
        event.type === "team.changed" ||
        event.type === "pack.notice"
      ) {
        if (skillsRequestedRef.current) loadSkills()
        if (packRefsRequestedRef.current) loadPackRefs()
      }
      if (
        event.type === "personas.changed" ||
        event.type === "team.changed" ||
        event.type === "pack.notice"
      ) {
        api<{ personas?: PersonaInfo[] }>("/api/personas")
          .then((body) => {
            if (body.personas) setPersonas(body.personas)
          })
          .catch(() => {})
      }
    })
  }, [subscribe, loadSkills, loadPackRefs])
  // The team project memory catalog feeds the blank composer's pick, the
  // thread-menu binding dialog and the context-bar summary.
  const [vikingLoaded, setVikingLoaded] = useState(false)
  const vikingProjectsSeq = useRef(0)
  const loadVikingProjects = useCallback(async () => {
    const seq = ++vikingProjectsSeq.current
    try {
      const body = await fetchUserVikingProjects()
      if (seq !== vikingProjectsSeq.current) return
      setVikingShared(body.shared)
      setVikingProjects(body.projects)
      setVikingLoaded(true)
    } catch {
      // Keep the last good catalog: a hiccup must not wipe a valid pick.
    }
  }, [])
  useEffect(() => {
    void loadVikingProjects()
  }, [loadVikingProjects])
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "team.changed") void loadVikingProjects()
    })
  }, [subscribe, loadVikingProjects])
  // A pick that left the catalog (team mode off, project deleted, access
  // lost) must not survive to the first send or the folder save. Judged only
  // on real catalog answers, never on a failed refresh.
  useEffect(() => {
    if (!vikingLoaded || !projectsLoaded) return
    const known = (ref: string) => {
      if (isLocalProjectRef(ref)) {
        return localProjects.some((p) => localProjectRef(p.id) === ref)
      }
      return vikingShared && vikingProjects.some((p) => p.slug === ref)
    }
    if (folderDialog && folderProject && !known(folderProject)) {
      // Preserve a stored project that is already on this folder (e.g. an
      // archived team project or a deleted local project) so the picker shows
      // it honestly and lets the user explicitly unlink or replace it instead
      // of silently wiping it during a plain rename.
      const isStoredOnFolder = folderDialog.dir?.project?.slug === folderProject
      if (!isStoredOnFolder && (isLocalProjectRef(folderProject) || vikingShared)) {
        setFolderProject("")
      }
    }
    if (
      !vikingShared &&
      localProjects.length === 0 &&
      projectThread &&
      !threadProjectMap[projectThread.id]
    ) {
      setProjectThread(null)
    }
  }, [
    vikingLoaded,
    projectsLoaded,
    vikingShared,
    vikingProjects,
    localProjects,
    folderProject,
    folderDialog,
    projectThread,
    threadProjectMap,
  ])
  const hasActiveVikingProjects =
    vikingShared && vikingProjects.some((p) => !p.archived)
  const hasSelectableProjects =
    hasActiveVikingProjects || localProjects.length > 0
  const openSessionIsSandbox = Boolean(
    sessionId && sandboxBySession.has(sessionId),
  )
  const openSessionIsChild = Boolean(
    sessionId && sessions.find((s) => s.id === sessionId)?.parentID,
  )
  const loadOpenThreadProject = useCallback(async () => {
    const seq = ++openThreadProjectSeq.current
    if (!sessionId || openSessionIsSandbox || openSessionIsChild) {
      setOpenThreadProject(null)
      return
    }
    try {
      const body = await fetchThreadVikingProject(sessionId)
      if (seq !== openThreadProjectSeq.current) return
      setOpenThreadProject(
        body.project
          ? {
              name: body.project.name,
              slug: body.project.slug,
              kind:
                body.project.kind ??
                (isLocalProjectRef(body.project.slug) ? "local" : "team"),
              path: body.project.path,
              archived: Boolean(body.project.archived),
              inherited: Boolean(body.inherited),
              folderName: body.folder?.name,
            }
          : null,
      )
    } catch {
      if (seq === openThreadProjectSeq.current) setOpenThreadProject(null)
    }
  }, [sessionId, openSessionIsSandbox, openSessionIsChild])
  useEffect(() => {
    // Clear immediately on thread/mode change so the previous thread's badge
    // never flashes on the next thread while its binding loads.
    openThreadProjectSeq.current += 1
    setOpenThreadProject(null)
    void loadOpenThreadProject()
  }, [loadOpenThreadProject])
  useEffect(() => {
    if (!sessionId || openSessionIsSandbox || openSessionIsChild) return
    return subscribe((event) => {
      if (
        event.type === "team.changed" ||
        event.type === "threads.changed" ||
        event.type === "projects.changed"
      ) {
        void loadOpenThreadProject()
      }
    })
  }, [
    subscribe,
    loadOpenThreadProject,
    sessionId,
    openSessionIsSandbox,
    openSessionIsChild,
  ])
  // The folder the blank composer will file its new thread in may already
  // carry a project: the thread inherits it at creation, so the draft shows
  // it even though it sends nothing.
  const blankFolderProject = newThreadDir
    ? (dirs.find((dir) => dir.id === newThreadDir)?.project ?? null)
    : null
  const blankProjectSelectedLocal = newThreadProject
    ? (localProjects.find((p) => localProjectRef(p.id) === newThreadProject) ??
      null)
    : null
  const blankProjectSelectedTeam =
    newThreadProject && vikingShared
      ? (vikingProjects.find((p) => p.slug === newThreadProject) ?? null)
      : null
  const blankProjectName = newThreadProject
    ? (blankProjectSelectedLocal?.name ??
      blankProjectSelectedTeam?.name ??
      newThreadProject)
    : (blankFolderProject?.name ?? "")
  const blankProjectKind: ThreadProjectKind | null = newThreadProject
    ? isLocalProjectRef(newThreadProject)
      ? "local"
      : "team"
    : blankFolderProject
      ? (blankFolderProject.kind ??
        (isLocalProjectRef(blankFolderProject.slug) ? "local" : "team"))
      : null
  const baseSections = useMemo<RefSectionView[]>(
    () => [
      {
        key: "personas",
        label: tr("Personas"),
        items: personas.map(
          (persona): RefItemView => ({
            id: persona.id,
            name: persona.name,
            description: persona.teamPack
              ? tr("Team pack · {0}", persona.teamPack)
              : persona.builtin
                ? tr("built-in persona")
                : tr("custom persona"),
          }),
        ),
      },
      {
        key: "automatisation",
        label: tr.label("nav.automations"),
        items: disambiguateRefItems(
          cronJobs.map(
            (job): RefItemView => ({
              id: job.id,
              name: job.name,
              aliases: job.aliases,
              description: `${job.teamPack ? tr("Team pack · {0} · ", job.teamPack) : ""}${job.enabled ? "" : tr("en pause · ")}${cronSchedule(job, tr)}`,
            }),
          ),
        ),
      },
    ],
    [tr, personas, cronJobs],
  )
  const activeThread = sessions.find((item) => item.id === sessionId)
  const showUnread = (id: string) =>
    unread.has(id) && !(tab === "chat" && id === sessionId && !document.hidden)
  const transcriptBubbles = useMemo(() => createStreamingTranscript(fr ? "fr" : "en"), [fr])
  const shown = useMemo(
    () =>
      transcriptBubbles(
        messages,
        receipts.filter((item) => item.sessionId === sessionId),
        mediaMap,
        pageMetaState.startUserCount,
      ),
    [transcriptBubbles, messages, receipts, sessionId, mediaMap, pageMetaState.startUserCount],
  )
  // Councils this thread created or announced — the floating Councils
  // button's list. A thread can run several teams at once; membership and
  // running counts join through the delegation watches and /api/councils,
  // markers in the rendered replies cover councils whose wake never armed.
  const threadCouncilRows = useMemo(
    () =>
      threadCouncils({
        councils: councilList,
        watches: delegations,
        markerNames: shown.flatMap((entry) =>
          entry.message.councils.length > 0
            ? entry.message.councils
            : entry.message.council
              ? [entry.message.council]
              : [],
        ),
        creatorId: sessionId,
        isBusy: (id) => councilRunning(sessionStatus[id]),
      }),
    [councilList, delegations, shown, sessionId, sessionStatus],
  )
  const councilsRunning = threadCouncilRows.reduce(
    (count, row) => count + row.running,
    0,
  )
  // Groups for the viewer's in-pane switcher: the open council always has
  // a chip, even when the thread list above no longer carries it (closed
  // elsewhere, marker scrolled out of the rendered window).
  const councilSwitcherRows = useMemo(() => {
    const waitingSet = new Set(
      pendingQuestions
        .filter((q) => q.source !== "display")
        .map((q) => q.threadId),
    )
    const waitingByCouncilId = new Map<string, Set<string>>()
    for (const watch of delegations) {
      if (
        watch.kind === "council" &&
        watch.councilId &&
        waitingSet.has(watch.subject)
      ) {
        const set = waitingByCouncilId.get(watch.councilId) ?? new Set<string>()
        set.add(watch.subject)
        waitingByCouncilId.set(watch.councilId, set)
      }
    }
    const openWaiting = new Set<string>()
    if (councilData) {
      for (const m of councilData.members) {
        if (waitingSet.has(m.sessionId)) openWaiting.add(m.sessionId)
      }
      for (const s of councilData.subagents ?? []) {
        if (waitingSet.has(s.sessionId)) openWaiting.add(s.sessionId)
      }
    }
    const base =
      !councilName ||
      threadCouncilRows.some(
        (row) => row.name.toLowerCase() === councilName.toLowerCase(),
      )
        ? threadCouncilRows
        : [
            {
              id: councilData?.id ?? "",
              name: councilName,
              members: councilData?.members.length ?? 0,
              running: 0,
            },
            ...threadCouncilRows,
          ]
    return base.map((row) => {
      const fromWatches = row.id ? (waitingByCouncilId.get(row.id)?.size ?? 0) : 0
      const isOpen =
        Boolean(councilData) &&
        row.name.toLowerCase() === councilName.toLowerCase()
      return {
        ...row,
        waiting: isOpen ? Math.max(fromWatches, openWaiting.size) : fromWatches,
      }
    })
  }, [threadCouncilRows, councilName, councilData, delegations, pendingQuestions])
  const [councilMenuOpen, setCouncilMenuOpen] = useState(false)
  useBackLayer(councilMenuOpen, () => setCouncilMenuOpen(false), {
    name: "menu",
  })
  const councilFabRef = useRef<HTMLDivElement | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the deps are the trigger — close the menu when the thread or the open council changes
  useEffect(() => {
    setCouncilMenuOpen(false)
  }, [sessionId, councilMode])
  const turnIssue = useMemo(() => turnError(messages), [messages])
  const [dismissedTurnId, setDismissedTurnId] = useState("")
  const turnIssueKey = turnIssue ? turnIssue.messageId || turnIssue.detail : ""
  const visibleTurnIssue =
    turnIssue && turnIssueKey !== dismissedTurnId ? turnIssue : null
  const [pendingTick, setPendingTick] = useState(0)
  let pendingSentAt: number | null = null
  for (let i = shown.length - 1; i >= 0; i--) {
    const entry = shown[i]
    if (entry?.pendingId && entry.mark === "sent") {
      pendingSentAt = entry.message.sentAt ?? null
      break
    }
  }
  const nowForPending = pendingTick >= 0 ? Date.now() : Date.now()
  const pendingTurn = isPendingTurn(pendingSentAt, nowForPending)
  const activity = modelActivity({
    phase: stopping ? "sleeping" : phase,
    sending,
    status: sessionId ? sessionStatus[sessionId] : undefined,
    messages,
    pendingSentAt,
    now: nowForPending,
  })

  // Read-aloud: the browser fetches synthesized speech from the control plane
  // and plays it locally; the desktop never hears any of this.
  const [readAloud, setReadAloud] = useState(
    () => localStorage.getItem(READ_ALOUD_KEY) === "1",
  )
  const [speakingKey, setSpeakingKey] = useState<string | null>(null)
  const [speechLoadingKey, setSpeechLoadingKey] = useState<string | null>(null)
  const dashboardComposer = useRef<DashboardComposer | null>(null)
  const [leaseUntil, setLeaseUntil] = useState(0)
  const speaker = useMemo(() => new ChatSpeech((key, loading) => {
    setSpeakingKey(key)
    setSpeechLoadingKey(loading ? key : null)
  }, setLeaseUntil, setError), [sessionId, me.id])
  const stopSpeaking = speaker.stop
  const speakText = speaker.native
  useLayoutEffect(() => stopSpeaking, [stopSpeaking])
  const toggleReadAloud = useCallback(() => {
    setReadAloud((current) => {
      const next = !current
      localStorage.setItem(READ_ALOUD_KEY, next ? "1" : "0")
      if (!next) stopSpeaking()
      return next
    })
  }, [stopSpeaking])
  const lastSpokenRef = useRef<string | null>(null)
  useEffect(() => {
    if (!readAloud) return
    let found: { id: string; text: string; completed: number } | null = null
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if ((message.info?.role ?? "") !== "assistant") continue
      const completed = message.info?.time?.completed
      if (!completed) continue
      found = {
        id: message.info?.id ?? `i${i}`,
        text: visibleText(message, fr ? "fr" : "en", messages),
        completed,
      }
      break
    }
    if (!found) return
    if (lastSpokenRef.current === found.id) return
    lastSpokenRef.current = found.id
    // opening an old thread must not replay history
    if (Date.now() - found.completed > 30_000) return
    speakText(found.id, found.text, true)
  }, [messages, readAloud, speakText, fr])

  const threadBusy = useCallback(
    (id: string) => {
      const status = sessionStatus[id]
      return Boolean(status && status.type !== "idle")
    },
    [sessionStatus],
  )
  const activeThreadBusy = Boolean(sessionId && threadBusy(sessionId))
  useEffect(() => {
    if (pendingSentAt == null || activeThreadBusy) return
    const remaining = STALE_TURN_MS - (Date.now() - pendingSentAt)
    if (remaining <= 0) return
    const timer = setTimeout(() => setPendingTick((n) => n + 1), remaining + 20)
    return () => clearTimeout(timer)
  }, [pendingSentAt, activeThreadBusy])
  const canStop = Boolean(
    sessionId && running && !stopping && (activeThreadBusy || pendingTurn),
  )
  const sandboxWaiting =
    openSessionIsSandbox && (canStop || messagesLoading || messagesError || stopping)
  const sandboxThread = sandboxBySession.get(sessionId)
  const selectedContextModel =
    sandboxThread || modelForRef.current !== sessionId ? "" : model
  const context = useMemo(
    () => chatContext(
      messages,
      sandboxThread ? sandboxThread.contextModels ?? [] : models,
      selectedContextModel,
      activeThreadBusy,
      !sessionId || (running && !messagesLoading && !messagesError && (!activeThreadBusy || live)),
    ),
    [sessionId, messages, sandboxThread, models, selectedContextModel, activeThreadBusy, running, messagesLoading, messagesError, live],
  )
  const canTeach =
    !!sessionId &&
    !sandboxBySession.has(sessionId) &&
    running &&
    !sending &&
    !canStop &&
    !stopping
  const teachFromChat = useCallback(
    (id: string) => {
      const demo = chatLesson(messagesRef.current, id)
      if (demo) setLesson({ ...demo, sessionId })
      else setError(fr ? "Réponse indisponible" : "Reply unavailable")
    },
    [sessionId, fr],
  )
  const teaching = {
    fr,
    onTeach: canTeach
      ? (demo: Demonstration) => setLesson({ ...demo, sessionId })
      : undefined,
  }
  const latestMessage = shown.at(-1)?.message
  const suggestLesson = useMemo(
    () => canTeach && repeatedRequest(messages),
    [canTeach, messages],
  )
  // The waiting list is flushed by the control plane now (on session
  // idle, holding behind an errored turn like this client flush used
  // to); the dock only mirrors it. Loaded per thread and refreshed on
  // every queue.changed for the open thread (see the stream effect).
  const queueSessionRef = useRef("")
  const queueGuard = useRef(createLatestGuard())
  const loadQueue = useCallback(async (id: string) => {
    const seq = queueGuard.current.begin()
    if (!id) {
      setQueueItems([])
      return
    }
    try {
      const data = await api<{ items?: ThreadQueueItemView[] }>(
        `/api/thread-queue/${encodeURIComponent(id)}`,
      )
      // Latest load wins: overlapping refreshes (queue.changed, a
      // reconnect, a visibility resync) must not let a slower older
      // response repaint items a newer one already dropped.
      if (queueGuard.current.isCurrent(seq) && queueSessionRef.current === id)
        setQueueItems(Array.isArray(data.items) ? data.items : [])
    } catch {
      // A failed queue read shows an empty dock, never a broken thread;
      // the next queue.changed or thread switch retries.
    }
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: live re-runs the load after a reconnect
  useEffect(() => {
    // Only a thread switch clears the dock; a reconnect refresh keeps
    // the painted rows until the authoritative list lands. The reload
    // on live matters: while a phone screen is off the socket drops,
    // queue.changed events for messages flushed (sent) meanwhile are
    // lost, and without this the dock keeps offering ghost rows.
    if (queueSessionRef.current !== sessionId) {
      queueSessionRef.current = sessionId
      setQueueDeferredId("")
      setQueueItems([])
    }
    void loadQueue(sessionId)
  }, [sessionId, loadQueue, reconnects])
  // Screen back on: the page may have been frozen with the socket
  // still nominally open, so no reconnect (no live toggle) ever
  // signals the missed queue.changed events. Resync the dock on
  // becoming visible again.
  useEffect(() => {
    const resync = () => {
      if (document.hidden || !queueSessionRef.current) return
      void loadQueue(queueSessionRef.current)
    }
    document.addEventListener("visibilitychange", resync)
    window.addEventListener("online", resync)
    return () => {
      document.removeEventListener("visibilitychange", resync)
      window.removeEventListener("online", resync)
    }
  }, [loadQueue])
  // Derived timeline rows: bubbles interleaved with one work-summary
  // row per assistant turn (see timeline.ts).
  const timeline = useMemo(
    () =>
      timelineRows(shown, messages, {
        live: Boolean(sessionId && threadBusy(sessionId)),
      }),
    [shown, messages, sessionId, threadBusy],
  )
  // Auto-resume: only when a turn dies from a dropped connection. Provider
  // rejections (quota, spend caps) stay on the banner with their own text.
  // One automatic attempt per dead turn, throttled so a long outage cannot
  // create a retry loop; the banner keeps a manual Resume button.
  const resumeTriedRef = useRef<string | null>(null)
  const resumeBlockRef = useRef(0)
  const resumePromptRef = useRef<((text: string) => Promise<boolean>) | null>(
    null,
  )
  useEffect(() => {
    if (!turnIssue?.retryable || !turnIssue.messageId) return
    if (turnIssueKey === dismissedTurnId) return
    if (!sessionId || !running || sending || stopping) return
    if (threadBusy(sessionId)) return
    if (resumeTriedRef.current === turnIssue.messageId) return
    if (Date.now() < resumeBlockRef.current) return
    const messageId = turnIssue.messageId
    const timer = setTimeout(() => {
      if (resumeTriedRef.current === messageId) return
      if (Date.now() < resumeBlockRef.current) return
      resumeTriedRef.current = messageId
      resumeBlockRef.current = Date.now() + RESUME_BLOCK_MS
      void resumePromptRef.current?.(RESUME_PROMPT)
    }, RESUME_DELAY_MS)
    return () => clearTimeout(timer)
  }, [
    turnIssue?.messageId,
    turnIssue?.retryable,
    turnIssueKey,
    dismissedTurnId,
    sessionId,
    running,
    sending,
    stopping,
    threadBusy,
  ])
  const busySince = useMemo(
    () => computeThreadBusySince(sessions, sessionStatus, delegations),
    [sessions, sessionStatus, delegations],
  )
  const busyIds = useMemo(() => new Set(busySince.keys()), [busySince])
  const bubbleKeys = useMemo(
    () =>
      shown.map(
        (entry, index) => entry.pendingId ?? messageKey(entry.message, index),
      ),
    [shown],
  )
  const lastHandoff = useMemo(
    () =>
      shown.reduce(
        (at, item, index) => (item.message.handoff ? index : at),
        -1,
      ),
    [shown],
  )
  const lastPreview = useMemo(
    () =>
      shown.reduce(
        (at, item, index) => (item.message.preview ? index : at),
        -1,
      ),
    [shown],
  )
  const previewSrc =
    previewFrame && lastPreview >= 0
      ? previewFrameSrc(
          previewFrame.frameUrl,
          shown[lastPreview]?.message.previewPath || "/",
        )
      : ""
  const lastHandoffOutcome = useMemo(
    () =>
      resolveScreenOutcome({
        bubbles: shown,
        index: lastHandoff,
        lastHandoff,
        stored: screenOutcome,
      }),
    [shown, lastHandoff, screenOutcome],
  )
  const touchOverlay = touch && tab !== "desktop" && screenMode !== "closed" &&
    (tab === "chat" || (tab === "projects" && !!threadDock))
  const control = useMobileControl({
    account: me.id,
    sessionId,
    enabled: touch && running && !stopping,
    active: paneNav.active && !lesson && (touchOverlay || tab === "desktop"),
    origin: tab === "desktop" ? "desktop" : "chat",
    stamp: lastHandoffStamp(shown),
    fr,
    onTaken: () => {
      if (tab !== "desktop" && lastHandoffOutcome === "later") clearScreenOutcome()
    },
    onReturned: (notify, stamp) => {
      if (stamp && (notify || lastHandoffOutcome !== "done"))
        writeScreenOutcome(sessionId, stamp, notify ? "done" : "later")
      if (notify) void prompt(SCREEN_DONE_PROMPT).then((result) => {
        if (!result) setError(fr
          ? "Contrôle rendu. Message non confirmé."
          : "Control returned. Message unconfirmed.")
      })
    },
  })
  const held = touch ? control.held : classicHeld
  const controlBusy = touch ? control.busy : classicBusy
  const holdOrigin = touch ? control.origin : classicOrigin
  const screenLive = !!sessionId && !!screen?.path && (touch
    ? screen.requested === sessionId && !!control.root && screen.sessionId === control.root &&
      viewerPathMatches(screen.path, control.root)
    : screen.sessionId === sessionId)
  // The agent still waits on a postponed share of this thread.
  const screenWaiting = lastHandoffOutcome === "later"
  const { detachedHold, notifyOnReturn } = screenHoldActions({
    bubbles: shown, lastHandoff, outcome: lastHandoffOutcome, held,
    fromChat: holdOrigin === "chat",
  })
  const showHoldActions = (held && touch) || detachedHold
  const screenTitle =
    sessions.find((item) => item.id === sessionId)?.title || THREAD.untitled
  const screenRoot =
    (touch && control.root) ||
    (screen?.requested === sessionId ? screen.sessionId : sessionId)
  const chromeProfiles =
    running && sessionId && screenRoot ? (
      <ChromeProfilePicker
        key={screenRoot}
        root={screenRoot}
        title={screenTitle}
        fr={fr}
        held={held}
        onReturn={() => releaseControl(false)}
        onBinding={(data) => {
          if (
            activeSessionRef.current !== sessionId ||
            data.sessionId !== screenRoot
          )
            return
          const paused =
            data.selected === "paused" ||
            data.profiles.some(
              (p) => p.id === data.selected && p.state !== "ready",
            )
          if (!data.path && !paused) return
          const message = fr
            ? "Choisissez un profil Chrome."
            : "Choose a Chrome profile."
          if (touch && !held)
            control.profileChanged(screenRoot, data.path ?? "", message)
          setScreen({
            sessionId: screenRoot,
            requested: sessionId,
            path: paused ? "" : (data.path ?? ""),
          })
          setScreenError(paused ? message : "")
        }}
      />
    ) : undefined
  const screenApps = sessionId ? (
    <AppLauncher
      sessionId={sessionId}
      fr={touch ? fr : true}
      canLaunch={touch ? control.canSend : undefined}
      disabled={touch ? !control.driving : !screenLive}
      onError={setError}
    />
  ) : undefined
  // a draft typed before any thread existed, handed to the composer on mount
  // only when the blank composer actually created this thread on first send
  const migrateDraft =
    sessionId &&
    migratingFromBlankRef.current === sessionId &&
    !draftSessionRef.current
      ? draftRef.current
      : ""

  // stable identities so memoized bubbles skip re-renders while the
  // underlying handlers stay fresh
  const bubbleActionsRef = useRef({
    takeControl: () => {},
    screenDone: () => {},
    releaseSilent: () => {},
    screenLater: () => {},
    screenResume: () => {},
    openScreen: () => {},
    closeScreen: () => {},
    screenRetry: () => {},
    startDesktop: () => {},
    openPreview: () => {},
    openCouncil: (_name: string) => {},
    splitThread: (_messageId: string) => {},
  })
  const bubbleActions = useMemo(
    () => ({
      takeControl: () => bubbleActionsRef.current.takeControl(),
      screenDone: () => bubbleActionsRef.current.screenDone(),
      releaseSilent: () => bubbleActionsRef.current.releaseSilent(),
      screenLater: () => bubbleActionsRef.current.screenLater(),
      screenResume: () => bubbleActionsRef.current.screenResume(),
      openScreen: () => bubbleActionsRef.current.openScreen(),
      closeScreen: () => bubbleActionsRef.current.closeScreen(),
      screenRetry: () => bubbleActionsRef.current.screenRetry(),
      startDesktop: () => bubbleActionsRef.current.startDesktop(),
      openPreview: () => bubbleActionsRef.current.openPreview(),
      openCouncil: (name: string) => bubbleActionsRef.current.openCouncil(name),
      splitThread: (messageId: string) =>
        bubbleActionsRef.current.splitThread(messageId),
    }),
    [],
  )
  const threadActionsRef = useRef({
    select: (_id: string) => {},
    openDraft: (_id: string) => {},
    discardDraft: (_id: string) => {},
    menu: (_item: SessionInfo, _anchor: HTMLElement) => {},
    create: () => {},
    newFolder: () => {},
    createIn: (_dirId: string) => {},
    folderMenu: (_dir: ThreadDirInfo, _anchor: HTMLElement) => {},
    move: (_sessionId: string, _dirId: string | null) => {},
    toggleSelectMode: () => {},
    toggleSelect: (_id: string) => {},
    selectAll: () => {},
    requestBatchDelete: () => {},
  })
  const threadActions = useMemo(
    () => ({
      select: (id: string) => threadActionsRef.current.select(id),
      openDraft: (id: string) => threadActionsRef.current.openDraft(id),
      discardDraft: (id: string) => threadActionsRef.current.discardDraft(id),
      menu: (item: SessionInfo, anchor: HTMLElement) =>
        threadActionsRef.current.menu(item, anchor),
      create: () => threadActionsRef.current.create(),
      newFolder: () => threadActionsRef.current.newFolder(),
      createIn: (dirId: string) => threadActionsRef.current.createIn(dirId),
      folderMenu: (dir: ThreadDirInfo, anchor: HTMLElement) =>
        threadActionsRef.current.folderMenu(dir, anchor),
      move: (sessionId: string, dirId: string | null) =>
        threadActionsRef.current.move(sessionId, dirId),
      toggleSelectMode: () => threadActionsRef.current.toggleSelectMode(),
      toggleSelect: (id: string) => threadActionsRef.current.toggleSelect(id),
      selectAll: () => threadActionsRef.current.selectAll(),
      requestBatchDelete: () => threadActionsRef.current.requestBatchDelete(),
    }),
    [],
  )
  bubbleActionsRef.current = {
    takeControl: () => {
      if (!touch) return void takeControl()
      bubbleActionsRef.current.openScreen()
      control.take()
    },
    screenDone: () => {
      if (held) void releaseControl(true)
      else {
        stampScreenOutcome("done")
        void prompt(SCREEN_DONE_PROMPT)
      }
    },
    releaseSilent: () => void releaseControl(false),
    screenLater: () => stampScreenOutcome("later"),
    screenResume: () => clearScreenOutcome(),
    openScreen: () => {
      const parent = previewRowRef.current?.clientWidth ?? window.innerWidth
      const next = clampPreviewWidth(screenWidthRef.current, parent)
      screenWidthRef.current = next
      setScreenWidth(next)
      setScreenMode(mobile || touch ? "overlay" : "pane")
      choosePane("screen")
      pushSearch({ [PARAM_SCREEN]: "1" })
    },
    closeScreen: () => closeScreenStage(),
    screenRetry: () => {
      if (touch) control.refresh()
      setDesktopKey((key) => key + 1)
    },
    startDesktop: () => void start(),
    openPreview: () => {
      const parent = previewRowRef.current?.clientWidth ?? window.innerWidth
      const next = clampPreviewWidth(widthRef.current, parent)
      widthRef.current = next
      setPreviewWidth(next)
      setPreviewMode(mobile ? "overlay" : "pane")
      choosePane("preview")
      pushSearch({ [PARAM_PREVIEW]: "1" })
    },
    openCouncil: (name: string) => {
      choosePane("council")
      setHistoryInCouncil(false)
      if (name.toLowerCase() !== councilName.toLowerCase()) {
        councilLoadGuard.current.begin()
        setCouncilData(null)
        setCouncilError("")
        setCouncilActionError("")
        setCouncilMemberId("")
      }
      setCouncilName(name)
      setCouncilMode(mobile ? "overlay" : "pane")
      pushSearch({ [PARAM_COUNCIL]: name, [PARAM_MEMBER]: null })
    },
    splitThread: (messageId: string) => void splitThreadAt(messageId),
  }
  threadActionsRef.current = {
    select: selectThread,
    openDraft,
    discardDraft,
    menu: (item, anchor) => {
      menuAnchor.current = anchor
      setMenuThread(item)
    },
    create: () => startBlankThread(),
    newFolder: () => {
      setFolderName("")
      setFolderProject("")
      setFolderDialog({ mode: "create" })
    },
    createIn: (dirId) => startBlankThread(dirId),
    folderMenu: (dir, anchor) => {
      menuAnchor.current = anchor
      setFolderMenuDir(dir)
    },
    move: (id, dirId) => void moveThread(id, dirId),
    toggleSelectMode: () => {
      setThreadSelectMode((open) => !open)
      setSelectedThreads(new Set())
    },
    toggleSelect: (id) => {
      setDeleteTargets([])
      setSelectedThreads((current) => {
        const next = new Set(current)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    selectAll: () => {
      setSelectedThreads((current) =>
        current.size >= sessions.length
          ? new Set()
          : new Set(sessions.map((item) => item.id)),
      )
    },
    requestBatchDelete: () => {
      setDeleteTargets(sessions.filter((item) => selectedThreads.has(item.id)))
    },
  }

  const mergeStatusSnapshot = useCallback(
    (
      current: Record<string, SessionStatus>,
      snapshot: Record<string, SessionStatus> | null,
      startedAt: number,
      sandboxThreads?: SandboxThreadInfo[] | null,
      sandboxServerNow?: number,
    ): Record<string, SessionStatus> =>
      mergeSessionStatusSnapshot(
        current,
        snapshot,
        statusEventAtRef.current,
        startedAt,
        sandboxThreads,
        sandboxBySessionRef.current,
        sandboxServerNow,
      ),
    [],
  )

  const loadThreads = useCallback(async () => {
    const seq = threadsGuard.current.begin()
    const startedAt = Date.now()
    setThreadsError("")
    try {
      const [
        list,
        status,
        personaBody,
        assignmentBody,
        dirsBody,
        dirAssignBody,
        delegationBody,
        councilBody,
        sandboxBody,
        sandboxProfilesBody,
        threadProjectsBody,
      ] = await Promise.all([
        // The desktop routes start the desktop server-side (ensure), so a
        // failed poll here means "unavailable right now" — never an empty
        // list. The status is kept per-source and surfaced with a retry.
        getJson("/api/opencode/session"),
        getJson("/api/opencode/session/status"),
        // Auxiliary sources fail soft but NOT to empty: null keeps the last
        // good data on screen instead of wiping folders/personas/assignments
        // because one auxiliary request hiccuped.
        api<{ personas?: PersonaInfo[] }>("/api/personas").catch(() => null),
        api<{ threads?: { sessionId: string; personaId: string }[] }>(
          "/api/personas/threads",
        ).catch(() => null),
        api<{ dirs?: ThreadDirInfo[] }>("/api/thread-dirs").catch(() => null),
        api<{ threads?: { sessionId: string; dirId: string }[] }>(
          "/api/thread-dirs/assignments",
        ).catch(() => null),
        api<unknown>("/api/delegations").catch(() => null),
        api<unknown>("/api/councils").catch(() => null),
        api<{ threads?: SandboxThreadInfo[]; serverNow?: number }>(
          "/api/sandbox-threads",
        ).catch(() => null),
        api<{ profiles?: SandboxProfileEntry[] }>(
          "/api/sandbox-profiles",
        ).catch(() => null),
        fetchUserThreadVikingProjects().catch(() => null),
      ])
      if (!threadsGuard.current.isCurrent(seq)) return
      if (sandboxBody?.threads)
        setSandboxBySession(
          new Map(
            sandboxBody.threads.map((row) => [row.sessionId, row] as const),
          ),
        )
      if (sandboxProfilesBody?.profiles) {
        setSandboxProfiles(sandboxProfilesBody.profiles)
        setSandboxProfilesLoaded(true)
      }
      const merged = mergeSandboxSessions(
        (Array.isArray(list) ? (list as SessionInfo[]) : []).filter(
          (item) =>
            !item.parentID &&
            !item.title?.startsWith("cron-run:") &&
            !item.title?.startsWith("worker:"),
        ),
        (sandboxBody?.threads ?? []).filter(
          (row) =>
            !row.title?.startsWith("cron-run:") &&
            !row.title?.startsWith("worker:"),
        ),
      )
      setSessions(
        merged.sessions.sort((a, b) => threadCreated(b) - threadCreated(a)),
      )
      setSessionStatus((current) =>
        mergeStatusSnapshot(
          current,
          status && typeof status === "object"
            ? (status as Record<string, SessionStatus>)
            : null,
          startedAt,
          sandboxBody?.threads ?? null,
          sandboxBody?.serverNow,
        ),
      )
      if (personaBody) {
        setPersonas(personaBody.personas ?? [])
        setPersonasLoaded(true)
      }
      if (assignmentBody) {
        const assigned: Record<string, string> = {}
        for (const row of assignmentBody.threads ?? []) {
          if (row.sessionId && row.personaId)
            assigned[row.sessionId] = row.personaId
        }
        setThreadPersona(assigned)
      }
      if (dirsBody) {
        setDirs(dirsBody.dirs ?? [])
        setDirsLoaded(true)
      }
      if (dirAssignBody) {
        const dirAssigned: Record<string, string> = {}
        for (const row of dirAssignBody.threads ?? []) {
          if (row.sessionId && row.dirId) dirAssigned[row.sessionId] = row.dirId
        }
        setThreadDirMap(dirAssigned)
      }
      if (threadProjectsBody) {
        const projectAssigned: Record<
          string,
          ThreadVikingProjectBinding["project"]
        > = {}
        for (const row of threadProjectsBody.threads ?? []) {
          if (row.sessionId && row.project?.slug) {
            projectAssigned[row.sessionId] = row.project
          }
        }
        setThreadProjectMap(projectAssigned)
      }
      if (delegationBody) setDelegations(parseDelegationWatches(delegationBody))
      if (councilBody) setCouncilList(parseCouncilSummaries(councilBody))
    } catch (caught) {
      // desktop may have gone to sleep; the next tick retries — but the
      // failure is never rendered as "no conversations".
      setThreadsError(
        caught instanceof Error ? caught.message : liveText.current.tr("chargement impossible"),
      )
    } finally {
      sessionsLoadedRef.current = true
      setSessionsLoading(false)
    }
  }, [liveText])

  const startingRef = useRef(false)
  async function start() {
    if (startingRef.current || stoppingRef.current) return
    startingRef.current = true
    setError("")
    setPhase("starting")
    try {
      try {
        await api("/api/desktop/start", { method: "POST" })
      } catch (caught) {
        // A lost acknowledgement is not a failed boot. Reconcile without replaying the POST.
        if (!(caught instanceof TypeError)) throw caught
        const status = await api<DesktopStatus>("/api/desktop")
        if (status.phase === "sleeping" || status.error) throw caught
      }
      await waitForDesktop()
      setPhase("running")
    } catch (caught) {
      setPhase("sleeping")
      setError(
        caught instanceof Error && !(caught instanceof TypeError)
          ? caught.message
          : tr("Démarrage non confirmé. Vérifiez la connexion et réessayez."),
      )
    } finally {
      startingRef.current = false
    }
  }

  async function sleep() {
    if (stoppingRef.current) return
    // Sleep stops the whole desktop — a busy conversation would be cut
    // mid-task. The scope is stated and confirmed only when work is live.
    if (busyIds.size > 0 && !window.confirm(sleepBusyConfirmText(busyIds.size, tr)))
      return
    stoppingRef.current = true
    setStopping(true)
    setError("")
    try {
      await api("/api/desktop/stop", { method: "POST" })
      setPhase("sleeping")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("Échec de l’arrêt"))
    } finally {
      stoppingRef.current = false
      setStopping(false)
    }
  }

  // A remount (e.g. Workspace → Apps → Workspace) re-seeds the phase from the
  // page-load snapshot in me.desktop, which can be stale. Correct it once;
  // never clobber a start the user just clicked.
  useEffect(() => {
    let cancelled = false
    void api<DesktopStatus>("/api/desktop")
      .then((status) => {
        if (cancelled || status.error) return
        setPhase((current) => (current === "starting" ? current : status.phase))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (phase === "running" || startingRef.current) return
    let cancelled = false
    // Poll while starting, while sleeping (a cron or webhook can wake the
    // desktop behind our back), and on the Projects tab where IDE API calls
    // wake it too. `/api/desktop` never wakes the desktop itself.
    const timer = setInterval(
      () => {
        void api<DesktopStatus>("/api/desktop")
          .then((status) => {
            if (cancelled || startingRef.current) return
            if (status.error) {
              if (phase === "starting") {
                setPhase("sleeping")
                setError(status.error)
              }
            } else if (status.phase !== phase) {
              setPhase(status.phase)
            }
          })
          .catch(() => {})
      },
      phase === "starting" ? 2000 : 10_000,
    )
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [phase])

  // event-driven refresh: the socket announces changes, we refetch lazily.
  // Keep the cached window for live deltas and receipt baselines, but don't
  // show its old tail before the server has checked it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the refs reset when the thread or desktop changes
  useLayoutEffect(() => {
    const cached = sessionId ? conversations.peek(sessionId) : undefined
    messagesJsonRef.current = ""
    setMessages([])
    messagesRef.current = cached?.messages ?? []
    // The cached window's paging meta paints with it; a fresh thread
    // starts windowless and any in-flight older-page load for the
    // previous thread is invalidated.
    applyPageMeta(cached?.page ?? EMPTY_PAGE_META)
    olderGuard.current.begin()
    olderLoadingRef.current = false
    setOlderLoading(false)
    setOlderError(false)
    prependScrollRef.current = null
    stickRef.current = true
    setAtBottom(true)
    readingModeRef.current = false
    setReadingMode(false)
    // A manifest kept from an earlier visit pins and sizes every image at
    // once; this visit's answer (still to come) is what lets the rest load.
    const stored = sessionId ? readManifest(sessionId) : null
    applyMedia(stored ?? new Map())
    setMediaReady(!sessionId)
    mediaAskedRef.current = ""
    brokenMediaRef.current = new Set()
    setMessagesError(false)
    // Creating a session mid-send from the blank composer starts empty;
    // avoid flashing 5 message skeletons while prompt_async is still in flight.
    const migratingBlank = Boolean(
      sessionId && migratingFromBlankRef.current === sessionId,
    )
    setMessagesLoading(Boolean(sessionId && running && !migratingBlank))
    const guard = tickGuard.current
    return () => {
      guard.begin()
    }
  }, [sessionId, running, conversations])

  const loadMedia = useCallback(async () => {
    const id = sessionId
    if (!id || !running) {
      applyMedia(new Map())
      setMediaReady(true)
      return
    }
    const seq = mediaGuard.current.begin()
    try {
      // One round trip: the thread's snapshots come back, and the media
      // without one (an older thread's images) is copied into the store in
      // the background — served from there, yearly cached, from then on.
      const body = await api<{ media?: unknown }>("/api/workspace/snapshots", {
        method: "POST",
        body: JSON.stringify({
          sessionId: id,
          media: mediaRefs(messagesRef.current),
        }),
        signal: AbortSignal.timeout(MEDIA_REQUEST_MS),
      }).catch(async (caught: unknown) => {
        // A control plane without the adoption route still lists snapshots.
        if (caught instanceof ApiHttpError && caught.status === 404)
          return api<{ media?: unknown }>(
            `/api/workspace/snapshots?sessionId=${encodeURIComponent(id)}`,
            { signal: AbortSignal.timeout(MEDIA_REQUEST_MS) },
          )
        throw caught
      })
      // A late response for the previous thread must not replace the
      // current thread's media map.
      if (!mediaGuard.current.isCurrent(seq) || sessionIdRef.current !== id)
        return
      const entries = manifestEntries(body)
      for (const url of brokenMediaRef.current)
        for (const [key, entry] of entries)
          if (entry.url === url) entries.delete(key)
      writeManifest(id, entries)
      applyMedia(entries)
    } catch {
      // keep the previous map; live paths still render
    } finally {
      if (mediaGuard.current.isCurrent(seq) && sessionIdRef.current === id)
        setMediaReady(true)
    }
  }, [sessionId, running, applyMedia])

  useEffect(() => {
    if (reconnects) void loadMedia()
  }, [loadMedia, reconnects])

  const scheduleMediaLoad = useDebounced(() => void loadMedia(), 500)

  // The media the loaded window shows: a new set (first paint of a cold
  // thread, an older page, a reply with new images) asks for its manifest.
  const mediaSignature = useMemo(
    () =>
      mediaRefs(messages)
        .map((ref) => `${ref.messageId}\n${ref.path}`)
        .join("\n"),
    [messages],
  )
  useEffect(() => {
    if (!sessionId || !running) return
    // An empty window has not loaded yet: nothing is "ready" until its
    // messages say whether they show media.
    if (!mediaSignature) {
      if (messages.length > 0) setMediaReady(true)
      return
    }
    if (mediaAskedRef.current === mediaSignature) return
    mediaAskedRef.current = mediaSignature
    void loadMedia()
  }, [mediaSignature, sessionId, running, loadMedia, messages.length])

  const reportBrokenMedia = useCallback(
    (src: string) => {
      // A stored snapshot is gone (pruned under the cap): this visit falls
      // back to the live path, and the control plane snapshots it anew.
      const id = sessionIdRef.current
      if (!id) return
      brokenMediaRef.current.add(src)
      forgetManifest(id)
      setMediaMap((current) => {
        if (![...current.values()].includes(src)) return current
        const next = new Map(current)
        for (const [key, url] of current) if (url === src) next.delete(key)
        return next
      })
      setMediaSizes((current) => {
        if (!current.has(src)) return current
        const next = new Map(current)
        next.delete(src)
        return next
      })
      mediaAskedRef.current = ""
      scheduleMediaLoad()
    },
    [scheduleMediaLoad],
  )

  const mediaScope = useMemo(
    () => ({
      ready: mediaReady,
      sizeOf: (src: string) => mediaSizes.get(src) ?? null,
      thumbOf: (src: string) => mediaThumbs.get(src) ?? null,
      reportBroken: reportBrokenMedia,
    }),
    [mediaReady, mediaSizes, mediaThumbs, reportBrokenMedia],
  )

  const tick = useCallback(async () => {
    const id = sessionId
    if (!id || !running) return
    const seq = tickGuard.current.begin()
    const startedAt = Date.now()
    const isCurrent = () =>
      tickGuard.current.isCurrent(seq) && sessionIdRef.current === id
    // Status must not wait behind a large first-time history backfill.
    void getJson("/api/opencode/session/status")
      .then((status) => {
        if (isCurrent() && status && typeof status === "object")
          setSessionStatus((current) =>
            mergeStatusSnapshot(
              current,
              status as Record<string, SessionStatus>,
              startedAt,
            ),
          )
      })
      .catch(() => {})
    try {
      await conversations.refresh(
        id,
        () => Math.max(MESSAGE_PAGE_SIZE, messagesRef.current.length),
        (page) => {
          if (!isCurrent()) return
          const merged = mergeTailPage(messagesRef.current, page)
          const nextMeta = merged.keptPrefix ? pageMetaRef.current : pageMeta(page)
          const payload = JSON.stringify(merged.messages)
          if (payload !== messagesJsonRef.current) {
            messagesJsonRef.current = payload
            messagesRef.current = merged.messages
            setMessages(merged.messages)
          }
          applyPageMeta(nextMeta)
          conversations.paint(id, merged.messages, nextMeta, payload)
          setMessagesError(false)
          setMessagesLoading(false)
        },
      )
    } catch {
      if (isCurrent()) {
        if (messagesRef.current.length > 0) setMessages(messagesRef.current)
        setMessagesError(true)
      }
      return
    } finally {
      if (isCurrent()) setMessagesLoading(false)
    }
  }, [sessionId, running, applyPageMeta, conversations, mergeStatusSnapshot])

  // initial load plus catch-up whenever the stream comes back
  // biome-ignore lint/correctness/useExhaustiveDependencies: live re-runs the load after a reconnect
  useEffect(() => {
    void tick()
  }, [tick, reconnects])

  const scheduleTick = useDebounced(() => void tick(), 250)

  useEffect(() => {
    const resync = () => {
      if (!document.hidden) scheduleTick()
    }
    document.addEventListener("visibilitychange", resync)
    window.addEventListener("online", resync)
    return () => {
      document.removeEventListener("visibilitychange", resync)
      window.removeEventListener("online", resync)
    }
  }, [scheduleTick])

  // Pull one older page in front of the window. Triggered by the top
  // sentinel (and its button fallback); a page of tool-only steps renders
  // no bubble, so the walk continues — bounded per trigger — until
  // something visible lands or history runs out.
  const loadOlder = useCallback(async () => {
    const id = sessionId
    if (!id || !running || olderLoadingRef.current) return
    if (!pageMetaRef.current.hasMore || !pageMetaRef.current.nextBefore) return
    olderLoadingRef.current = true
    setOlderLoading(true)
    setOlderError(false)
    const seq = olderGuard.current.begin()
    const isCurrent = () =>
      olderGuard.current.isCurrent(seq) && sessionIdRef.current === id
    try {
      let older: ChatMessage[] = []
      let nextMeta = pageMetaRef.current
      let addedVisible = 0
      for (let hop = 0; hop < 5; hop++) {
        if (!nextMeta.hasMore || !nextMeta.nextBefore) break
        const page = await conversations.older(id, nextMeta.nextBefore)
        if (!isCurrent()) return
        if (page.messages.length === 0) {
          nextMeta = pageMeta(page)
          break
        }
        older = mergeOlderPage(older, page)
        addedVisible += visibleMessages(page.messages).length
        nextMeta = pageMeta(page)
        if (addedVisible > 0) break
      }
      if (!isCurrent()) return
      if (older.length > 0) {
        // Merge against the live window at landing time so deltas that
        // arrived during the fetch are not rolled back, and anchor the
        // scroll so the prepend does not move what the reader is reading.
        const el = outputRef.current
        if (el)
          prependScrollRef.current = {
            height: el.scrollHeight,
            top: el.scrollTop,
          }
        const nextWindow = mergeOlderPage(messagesRef.current, {
          messages: older,
          ...EMPTY_PAGE_META,
        })
        messagesRef.current = nextWindow
        const payload = JSON.stringify(nextWindow)
        messagesJsonRef.current = payload
        setMessages(nextWindow)
        conversations.paint(id, nextWindow, nextMeta, payload)
      }
      applyPageMeta(nextMeta)
    } catch {
      if (isCurrent()) setOlderError(true)
    } finally {
      if (isCurrent()) {
        olderLoadingRef.current = false
        setOlderLoading(false)
      }
    }
  }, [sessionId, running, applyPageMeta, conversations])

  // Scroll-up trigger: the sentinel at the top of the log loads the next
  // older page as it approaches. After a failure auto-loading stops —
  // the sentinel row's retry button is the way back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: messages.length and tab re-observe once the sentinel node (re)mounts
  useEffect(() => {
    const node = topSentinelRef.current
    const root = outputRef.current
    if (!node || !root) return
    if (!pageMetaState.hasMore || olderError) return
    if (typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadOlder()
      },
      { root, rootMargin: "400px 0px 0px 0px" },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [loadOlder, pageMetaState.hasMore, olderError, messages.length, messagesLoading, tab])

  const clearDeletedThread = useCallback((id: string) => {
    joinedStore.current.delete(id)
    setReceipts((prev) =>
      prev.some((item) => item.sessionId === id)
        ? prev.filter((item) => item.sessionId !== id)
        : prev,
    )
    if (sessionIdRef.current !== id) return
    sessionIdRef.current = ""
    setQueueItems([])
    const freshDraftId = createThreadDraftId()
    activeDraftIdRef.current = freshDraftId
    setActiveDraftId(freshDraftId)
    setSessionId("")
    setMessages([])
    setMessagesLoading(false)
    const last = readLastChatTarget()
    if (last?.kind === "thread" && last.id === id) writeLastChatTarget(null)
    paneNavRef.current.pushSearch(
      {
        [PARAM_THREAD]: null,
        [PARAM_DRAFT]: null,
        [PARAM_PREVIEW]: null,
        [PARAM_SCREEN]: null,
        [PARAM_COUNCIL]: null,
        [PARAM_MEMBER]: null,
        [PARAM_FILEVIEW]: null,
      },
      { replace: true },
    )
  }, [])

  useEffect(() => {
    for (const id of job.removed) clearDeletedThread(id)
  }, [job.removed, clearDeletedThread])

  useEffect(() => {
    if (sessionId && deadThreadsRef.current.has(sessionId))
      clearDeletedThread(sessionId)
  }, [sessionId, deadThreadsRef, clearDeletedThread])

  useEffect(() => {
    if (!running) return
    return subscribe((event) => {
      const type = event.type ?? ""
      if (type === "session.stuck") {
        const props = event.properties as
          | { sessionID?: unknown; message?: unknown }
          | undefined
        const id = typeof props?.sessionID === "string" ? props.sessionID : ""
        if (id && id === sessionId) {
          setError(
            typeof props?.message === "string"
              ? props.message
              : tr("stopped a stuck command; the agent will wrap up."),
          )
        }
        return
      }
      if (type === "session.status") {
        const props = event.properties as
          | { sessionID?: unknown; status?: unknown }
          | undefined
        const id = typeof props?.sessionID === "string" ? props.sessionID : ""
        if (
          id &&
          props?.status &&
          typeof props.status === "object" &&
          !Array.isArray(props.status)
        ) {
          statusEventAtRef.current.set(id, Date.now())
          setSessionStatus((prev) =>
            applySessionStatusEvent(prev, id, props.status as SessionStatus),
          )
        }
        return
      }
      if (type === "session.deleted" && eventTouchesSession(event, sessionId)) {
        deadThreadsRef.current.add(sessionId)
        writeDraft(localStorage, sessionId, "")
        removeScreenOutcome(sessionId)
        void conversations.remove(sessionId)
        forgetManifest(sessionId)
        clearDeletedThread(sessionId)
        return
      }
      // Live deltas replace the per-event full refetch: message/part events
      // upsert in place, anything uncertain falls back to a full tick.
      if (
        (type === "message.updated" ||
          type === "message.part.updated" ||
          type === "message.part.removed") &&
        eventTouchesSession(event, sessionId)
      ) {
        // An update to a message older than the loaded window must not
        // append as if new; the next older-page load or tick reconciles.
        const deltaInfo = (
          event.properties as
            | { info?: { id?: unknown; time?: { created?: unknown } } }
            | undefined
        )?.info
        if (
          pageMetaRef.current.hasMore &&
          infoPredatesWindow(messagesRef.current, deltaInfo)
        ) {
          return
        }
        const next = applyMessageDelta(messagesRef.current, event)
        if (next && next !== messagesRef.current) {
          messagesRef.current = next
          // Persisted once by the shared socket; avoid stringifying the
          // entire transcript for every streamed token/tool update.
          messagesJsonRef.current = ""
          conversations.paint(sessionId, next, pageMetaRef.current)
          setMessages(next)
        } else if (!next) {
          scheduleTick()
        }
        return
      }
      if (type === "message.removed" && eventTouchesSession(event, sessionId)) {
        scheduleTick()
        return
      }
      if (type === "session.idle") {
        const idleId = idleSessionId(event)
        if (idleId) {
          statusEventAtRef.current.set(idleId, Date.now())
          setSessionStatus((prev) =>
            applySessionStatusEvent(prev, idleId, { type: "idle" }),
          )
        }
        if (eventTouchesSession(event, sessionId)) {
          window.dispatchEvent(
            new CustomEvent("ob-tour-idle", { detail: sessionId }),
          )
          scheduleTick()
          scheduleMediaLoad()
        }
      }
    })
  }, [
    running,
    subscribe,
    sessionId,
    scheduleTick,
    scheduleMediaLoad,
    clearDeletedThread,
    deadThreadsRef,
    conversations,
  ])

  // biome-ignore lint/correctness/useExhaustiveDependencies: live re-runs the load after a reconnect
  useEffect(() => {
    if (!running) {
      restoredRef.current = false
      setThreadsOpen(false)
      setSessionStatus({})
      statusEventAtRef.current.clear()
      return
    }
    setSessionsLoading(true)
    void loadThreads()
  }, [running, loadThreads, reconnects])

  const scheduleThreads = useDebounced(() => void loadThreads(), 300)
  const wasDeleting = useRef(false)
  useEffect(() => {
    if (running && wasDeleting.current && !job.ids.length) scheduleThreads()
    wasDeleting.current = job.ids.length > 0
  }, [job.ids, running, scheduleThreads])

  useEffect(() => {
    if (!running) return
    const resync = () => {
      if (!document.hidden) scheduleThreads()
    }
    document.addEventListener("visibilitychange", resync)
    window.addEventListener("online", resync)
    return () => {
      document.removeEventListener("visibilitychange", resync)
      window.removeEventListener("online", resync)
    }
  }, [running, scheduleThreads])

  useEffect(() => {
    if (!running) return
    return subscribe((event) => {
      const type = event.type ?? ""
      if (type === "session.deleted") {
        const props = event.properties as
          | { sessionID?: unknown; info?: { id?: unknown } }
          | undefined
        const id =
          typeof props?.info?.id === "string"
            ? props.info.id
            : typeof props?.sessionID === "string"
              ? props.sessionID
              : ""
        if (id) {
          writeDraft(localStorage, id, "")
          removeScreenOutcome(id)
          statusEventAtRef.current.set(id, Date.now())
          setSessionStatus((prev) => removeSessionStatus(prev, id))
        }
      }
      if (
        type === "session.created" ||
        type === "session.updated" ||
        type === "session.deleted" ||
        type === "threads.changed" ||
        type === "councils.changed" ||
        // A team change moves folders' project names and visibility too.
        type === "team.changed"
      ) {
        scheduleThreads()
      }
      if (type === "queue.changed") {
        const props = event.properties as { sessionId?: unknown } | undefined
        if (
          typeof props?.sessionId === "string" &&
          props.sessionId === queueSessionRef.current
        ) {
          void loadQueue(props.sessionId)
        }
      }
    })
  }, [running, subscribe, scheduleThreads, loadQueue])

  const applyDraftFieldsToState = useCallback((draft: ThreadDraft | null) => {
    const next = draft ?? defaultThreadDraftFields()
    setNewPersonaId(next.personaId || "assistant")
    setNewThreadDir(next.dirId)
    setNewThreadProject(next.projectId)
    setNewUnlimitedSteps(Boolean(next.unlimitedSteps))
    setNewSandboxProfile(next.sandboxProfile)
    blankPickRef.current =
      next.modelKey || next.effort
        ? {
            ...(next.modelKey ? { modelKey: next.modelKey } : {}),
            ...(next.effort ? { effort: next.effort } : {}),
          }
        : null
    if (!activeSessionRef.current) {
      modelForRef.current = ""
      pickExplicitRef.current = {
        model: Boolean(next.modelKey),
        effort: Boolean(next.effort),
      }
      setModel(next.modelKey || serverModelKeyRef.current)
      setEffort(next.effort || serverEffortRef.current)
    }
  }, [])

  const patchActiveDraft = useCallback(
    (patch: ThreadDraftPatch, opts?: { immediate?: boolean }) => {
      if (activeSessionRef.current) return
      let id = activeDraftIdRef.current
      if (!isThreadDraftId(id) || draftClient.isConsumed(id)) {
        // Previous draft ID was tombstoned (e.g. cleared to empty after syncing
        // to the server): rotate seamlessly to a fresh ID without remounting Composer.
        const prevId = id
        id = createThreadDraftId()
        const staged = joinedStore.current.get(`draft:${prevId}`)
        if (staged?.length) {
          joinedStore.current.set(`draft:${id}`, staged)
          joinedStore.current.delete(`draft:${prevId}`)
        }
        rotatingDraftRef.current = id
        activeDraftIdRef.current = id
        setActiveDraftId(id)
      }
      if (patch.personaId !== undefined)
        setNewPersonaId(patch.personaId || "assistant")
      if (patch.dirId !== undefined) setNewThreadDir(patch.dirId)
      if (patch.projectId !== undefined) setNewThreadProject(patch.projectId)
      if (patch.unlimitedSteps !== undefined)
        setNewUnlimitedSteps(Boolean(patch.unlimitedSteps))
      if (patch.sandboxProfile !== undefined)
        setNewSandboxProfile(patch.sandboxProfile)
      if (patch.modelKey !== undefined || patch.effort !== undefined) {
        const current = blankPickRef.current ?? {}
        const nextModel =
          patch.modelKey !== undefined ? patch.modelKey : (current.modelKey ?? "")
        const nextEffort =
          patch.effort !== undefined ? patch.effort : (current.effort ?? "")
        blankPickRef.current =
          nextModel || nextEffort
            ? {
                ...(nextModel ? { modelKey: nextModel } : {}),
                ...(nextEffort ? { effort: nextEffort } : {}),
              }
            : null
      }
      const saved = draftClient.upsertLocal(id, patch, opts)
      if (saved) {
        writeLastChatTarget({ kind: "draft", id })
        if (searchParam(paneNavRef.current.search, PARAM_DRAFT) !== id) {
          pushSearch({ [PARAM_DRAFT]: id, [PARAM_THREAD]: null }, { replace: true })
        }
      } else {
        const last = readLastChatTarget()
        if (last?.kind === "draft" && last.id === id) {
          writeLastChatTarget(null)
        }
      }
    },
    [draftClient, pushSearch],
  )

  useEffect(() => {
    draftClient.setActiveDraftId(sessionId ? "" : activeDraftId)
  }, [draftClient, sessionId, activeDraftId])

  // Live WS subscription: keep sidebar drafts & active open draft in lockstep
  // with server pushes (multi-tab, multi-device, and server-side cascades)
  // while skipping full-Workspace re-renders on local text-only keystrokes.
  useEffect(() => {
    const unsubChange = draftClient.subscribe((change) => {
      if (change.kind === "local-text") return
      setDrafts(draftClient.list())
      setDraftSyncError(draftClient.getLastError())
      if (
        (change.kind === "remote" || change.kind === "sync") &&
        !activeSessionRef.current &&
        activeDraftIdRef.current
      ) {
        const live = draftClient.get(activeDraftIdRef.current)
        if (live) {
          applyDraftFieldsToState(live)
        }
      }
    })
    const unsubRemoteDelete = draftClient.subscribeRemoteDelete((deletedId) => {
      if (deletedId !== "*") {
        consumedDraftsRef.current.add(deletedId)
        joinedStore.current.delete(`draft:${deletedId}`)
      }
      const last = readLastChatTarget()
      if (
        last?.kind === "draft" &&
        (deletedId === "*" || last.id === deletedId)
      ) {
        writeLastChatTarget(null)
      }
      if (
        !activeSessionRef.current &&
        activeDraftIdRef.current &&
        (deletedId === "*" || deletedId === activeDraftIdRef.current)
      ) {
        const freshId = createThreadDraftId()
        activeDraftIdRef.current = freshId
        setActiveDraftId(freshId)
        applyDraftFieldsToState(null)
        setOptionsOpen(false)
        pushSearch(
          { [PARAM_DRAFT]: freshId, [PARAM_THREAD]: null },
          { replace: true },
        )
      }
    })
    setDrafts(draftClient.list())
    setDraftSyncError(draftClient.getLastError())
    return () => {
      unsubChange()
      unsubRemoteDelete()
    }
  }, [draftClient, applyDraftFieldsToState, pushSearch])

  // Re-hydrate blank composer options whenever the active draft id changes.
  useEffect(() => {
    if (sessionId) return
    applyDraftFieldsToState(activeDraftId ? draftClient.get(activeDraftId) : null)
  }, [sessionId, activeDraftId, draftClient, applyDraftFieldsToState])

  // Reconcile stale draft references once each catalog finishes loading.
  useEffect(() => {
    if (sessionId || !personasLoaded) return
    if (
      newPersonaId &&
      newPersonaId !== "assistant" &&
      !personas.some((item) => item.id === newPersonaId) &&
      !(newPersonaId in BUILTIN_PERSONA_NAMES)
    ) {
      patchActiveDraft({ personaId: "assistant" }, { immediate: true })
    }
  }, [sessionId, personasLoaded, personas, newPersonaId, patchActiveDraft])

  useEffect(() => {
    if (sessionId || !dirsLoaded) return
    if (newThreadDir && !dirs.some((dir) => dir.id === newThreadDir)) {
      patchActiveDraft({ dirId: "" }, { immediate: true })
    }
  }, [sessionId, dirsLoaded, dirs, newThreadDir, patchActiveDraft])

  useEffect(() => {
    if (sessionId || !vikingLoaded || !projectsLoaded || !newThreadProject)
      return
    const known = isLocalProjectRef(newThreadProject)
      ? localProjects.some((p) => localProjectRef(p.id) === newThreadProject)
      : vikingShared && vikingProjects.some((p) => p.slug === newThreadProject)
    if (!known) {
      patchActiveDraft({ projectId: "" }, { immediate: true })
    }
  }, [
    sessionId,
    vikingLoaded,
    projectsLoaded,
    vikingShared,
    vikingProjects,
    localProjects,
    newThreadProject,
    patchActiveDraft,
  ])

  useEffect(() => {
    if (sessionId || !sandboxProfilesLoaded) return
    if (
      newSandboxProfile &&
      !sandboxProfiles.some((entry) => entry.name === newSandboxProfile)
    ) {
      patchActiveDraft({ sandboxProfile: "" }, { immediate: true })
    }
  }, [
    sessionId,
    sandboxProfilesLoaded,
    sandboxProfiles,
    newSandboxProfile,
    patchActiveDraft,
  ])

  // Restore a saved draft immediately on bare /chat without waiting for the
  // desktop session list, so navigating back from Config/Home/Projects
  // resumes the draft with zero flicker even when the desktop is sleeping.
  const draftRestoredRef = useRef(false)
  useEffect(() => {
    if (draftRestoredRef.current) return
    draftRestoredRef.current = true
    if (!paneNav.active || sessionId || draftParam || blankChatRef.current)
      return
    const last = readLastChatTarget()
    if (last?.kind === "draft" && draftClient.get(last.id)) {
      setActiveDraftId(last.id)
      pushSearch({ [PARAM_DRAFT]: last.id }, { replace: true })
    }
  }, [paneNav.active, sessionId, draftParam, blankChatRef, draftClient, pushSearch])

  useEffect(() => {
    if (!running || restoredRef.current || !sessionsLoadedRef.current) return
    restoredRef.current = true
    // An explicit "Nouvelle conversation" intent or an open ?draft= URL wins
    // over automatic thread restore until the user picks a thread or sends.
    if (
      (blankChatRef.current || Boolean(draftParam)) &&
      !sessionId
    ) {
      return
    }
    if (sessionId) {
      if (sessions.some((item) => item.id === sessionId))
        writeLastChatTarget({ kind: "thread", id: sessionId })
      return
    }
    if (!paneNav.active) return
    const last = readLastChatTarget()
    if (last?.kind === "draft" && draftClient.get(last.id)) {
      setActiveDraftId(last.id)
      pushSearch({ [PARAM_DRAFT]: last.id }, { replace: true })
      return
    }
    if (
      last?.kind === "thread" &&
      sessions.some((item) => item.id === last.id)
    ) {
      setSessionId(last.id)
      setMessagesLoading(true)
      pushSearch({ [PARAM_THREAD]: last.id, [PARAM_DRAFT]: null }, { replace: true })
    }
  }, [paneNav.active, running, sessions, sessionId, draftParam, blankChatRef, draftClient, pushSearch])

  // History traversal (Back/Forward, shell navigation) moves ?thread= / ?draft=;
  // the view follows the URL. User picks push the param themselves and
  // land here already in sync, so this only fires for traversals.
  const appliedThreadParamRef = useRef(threadParam)
  const appliedDraftParamRef = useRef(draftParam)
  useEffect(() => {
    const threadChanged = appliedThreadParamRef.current !== threadParam
    const draftChanged = appliedDraftParamRef.current !== draftParam
    if (!threadChanged && !draftChanged) return
    appliedThreadParamRef.current = threadParam
    appliedDraftParamRef.current = draftParam
    if (threadParam) {
      if (deadThreadsRef.current.has(threadParam)) {
        const freshId = createThreadDraftId()
        activeDraftIdRef.current = freshId
        setSessionId("")
        setActiveDraftId(freshId)
        setMessages([])
        setMessagesLoading(false)
        pushSearch({ [PARAM_THREAD]: null, [PARAM_DRAFT]: null }, { replace: true })
        return
      }
      blankChatRef.current = false
      if (threadParam !== sessionId) {
        setSessionId(threadParam)
        activeDraftIdRef.current = ""
        setActiveDraftId("")
        setMessages([])
        setMessagesLoading(true)
      }
      writeLastChatTarget({ kind: "thread", id: threadParam })
      return
    }
    if (sessionId) {
      setSessionId("")
      setMessages([])
      setMessagesLoading(false)
    }
    if (draftParam) {
      if (
        !isThreadDraftId(draftParam) ||
        consumedDraftsRef.current.has(draftParam)
      ) {
        const freshId = createThreadDraftId()
        activeDraftIdRef.current = freshId
        setActiveDraftId(freshId)
        pushSearch({ [PARAM_DRAFT]: null }, { replace: true })
        return
      }
      activeDraftIdRef.current = draftParam
      setActiveDraftId(draftParam)
      if (draftClient.get(draftParam)) {
        writeLastChatTarget({ kind: "draft", id: draftParam })
      }
      return
    }
    // Popped back to bare /chat from a ?draft= or ?thread= entry: start fresh.
    if (draftChanged || !activeDraftIdRef.current) {
      const freshId = createThreadDraftId()
      activeDraftIdRef.current = freshId
      setActiveDraftId(freshId)
    }
  }, [threadParam, draftParam, sessionId, blankChatRef, draftClient, pushSearch, deadThreadsRef])

  // The intent arrives while this Workspace instance stays mounted (the
  // Home detour is a tab switch, not an unmount): landing on the chat tab
  // with the intent active clears the view to a blank composer. Idempotent
  // under StrictMode; skip pushing a duplicate entry if ?draft= already rides
  // the URL from makeOpenNewThread.
  useEffect(() => {
    if (tab !== "chat" || !blankChatRef.current || !sessionId) return
    const nextDraftId = isThreadDraftId(draftParam)
      ? draftParam
      : createThreadDraftId()
    activeDraftIdRef.current = nextDraftId
    setSessionId("")
    setActiveDraftId(nextDraftId)
    setMessages([])
    setMessagesLoading(false)
    if (!draftParam) {
      pushSearch({ [PARAM_THREAD]: null, [PARAM_DRAFT]: nextDraftId })
    }
  }, [tab, sessionId, draftParam, blankChatRef, pushSearch])

  useEffect(() => {
    // In a split, only the active (focused) pane owns the global
    // notice focus — the other pane must not claim "already looking".
    if (paneNav.active) setNoticeFocus({ tab, sessionId })
    else if (desktopMode) setNoticeFocus({ tab: "", sessionId: "" })
  }, [tab, sessionId, paneNav.active, desktopMode])

  useEffect(() => {
    const markSeen = () => {
      if (tab !== "chat" || !sessionId || document.hidden || (desktopMode && !paneNav.active)) return
      seenThread(sessionId)
    }
    markSeen()
    document.addEventListener("visibilitychange", markSeen)
    return () => document.removeEventListener("visibilitychange", markSeen)
  }, [tab, sessionId, desktopMode, paneNav.active])

  useEffect(() => {
    return () => {
      if (paneNavRef.current.active) setNoticeFocus({ tab: "", sessionId: "" })
    }
  }, [])

  useEffect(() => {
    const onOpen = (event: Event) => {
      // Split panes each mount a Workspace; only the active pane
      // answers the global open-thread event.
      if (!paneNavRef.current.active) return
      const id = (event as CustomEvent<{ sessionId?: string }>).detail
        ?.sessionId
      if (!id) return
      // A voluntary open of a specific thread ends the blank intent.
      blankChatRef.current = false
      if (id === sessionId) {
        // Refresh in place: the visible thread may be ahead of the cache.
        stickRef.current = true
        setAtBottom(true)
        readingModeRef.current = false
        setReadingMode(false)
        setMessagesError(false)
        scheduleTick()
      } else {
        setSessionId(id)
        activeDraftIdRef.current = ""
        setActiveDraftId("")
        setMessages([])
        setMessagesLoading(true)
        // Same last-open memory as an explicit list pick: a reload restores
        // the thread the user actually opened last, whatever the path.
        writeLastChatTarget({ kind: "thread", id })
        pushSearch({
          [PARAM_THREAD]: id,
          [PARAM_DRAFT]: null,
          [PARAM_PREVIEW]: null,
          [PARAM_SCREEN]: null,
          [PARAM_COUNCIL]: null,
          [PARAM_MEMBER]: null,
          [PARAM_FILEVIEW]: null,
        })
      }
      setNotifyFocus((current) => ({ sessionId: id, seq: current.seq + 1 }))
      onTab("chat")
      if (mobile) setThreadsOpen(false)
    }
    window.addEventListener(OPEN_THREAD_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_THREAD_EVENT, onOpen)
  }, [
    sessionId,
    mobile,
    onTab,
    blankChatRef,
    scheduleTick,
    applyPageMeta,
    conversations,
    pushSearch,
  ])

  // the composer owns the draft text; track which thread it belongs to so a
  // draft typed before a thread exists can migrate to the first thread
  useEffect(() => {
    draftSessionRef.current = sessionId
  }, [sessionId])

  const joinedBucketKey = sessionId || `draft:${activeDraftId}`
  useEffect(() => {
    if (joinedSessionRef.current === joinedBucketKey) return
    const previous = joinedSessionRef.current
    joinedSessionRef.current = joinedBucketKey
    if (!deadThreadsRef.current.has(previous))
      joinedStore.current.set(previous, joinedRef.current)
    if (
      previous.startsWith("draft:") &&
      sessionId &&
      migratingFromBlankRef.current === sessionId &&
      joinedRef.current.length > 0 &&
      !joinedStore.current.has(sessionId)
    ) {
      migratingFromBlankRef.current = ""
      joinedStore.current.set(sessionId, joinedRef.current)
      joinedStore.current.delete(previous)
      return
    }
    if (migratingFromBlankRef.current === sessionId) {
      migratingFromBlankRef.current = ""
    }
    const next = joinedStore.current.get(joinedBucketKey) ?? []
    joinedRef.current = next
    setJoined(next)
  }, [sessionId, joinedBucketKey, deadThreadsRef])

  // biome-ignore lint/correctness/useExhaustiveDependencies: desktopKey reloads the screen
  useEffect(() => {
    if (!paneNav.active || touch || tab !== "desktop" || !running || !sessionId) return
    let cancelled = false
    const load = async (quiet: boolean) => {
      if (!quiet) setScreenError("")
      try {
        const next = await api<{ sessionId: string; path: string }>(
          "/api/desktop/screen",
          {
            method: "POST",
            body: JSON.stringify({ sessionId, observe: quiet }),
          },
        )
        if (cancelled) return
        if (!quiet || next.path) setScreen({ ...next, requested: sessionId })
        setScreenError("")
      } catch (caught) {
        if (cancelled || quiet) return
        setScreen(null)
        setScreenError(
          caught instanceof Error
            ? caught.message
            : tr("could not open the screen"),
        )
      }
    }
    void load(false)
    const timer = setInterval(() => void load(true), 15000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [tab, running, sessionId, desktopKey, touch, paneNav.active])

  const needsScreen =
    held || (lastHandoff >= 0 && lastHandoffOutcome === "none")
  // Panes themselves now follow the URL (thread picks strip their
  // params; traversals restore them) — only per-thread fetched data
  // resets when the thread changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset pane data when the thread changes
  useEffect(() => {
    setPreviewFrame(null)
    setPreviewError("")
    setCouncilData(null)
    setCouncilError("")
  }, [sessionId])
  useEffect(() => {
    if (previewMode === "pane" && mobile) setPreviewMode("overlay")
    if (previewMode === "overlay" && !mobile) setPreviewMode("pane")
    if (councilMode === "pane" && mobile) setCouncilMode("overlay")
    if (councilMode === "overlay" && !mobile) setCouncilMode("pane")
    if (fileMode === "pane" && mobile) setFileMode("overlay")
    if (fileMode === "overlay" && !mobile) setFileMode("pane")
    if (screenMode === "pane" && (mobile || touch)) setScreenMode("overlay")
    if (screenMode === "overlay" && !mobile && !touch) setScreenMode("pane")
  }, [mobile, touch, previewMode, councilMode, fileMode, screenMode])
  // biome-ignore lint/correctness/useExhaustiveDependencies: mode-keyed Escape subscription; the close handlers are render-fresh closures over refs and the identity-stable pane nav
  useEffect(() => {
    if (
      previewMode === "closed" &&
      councilMode === "closed" &&
      fileMode === "closed" &&
      screenMode === "closed"
    )
      return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.fullscreenElement || overlayDepth()) return
      if (councilMaximized) {
        setCouncilMaximized(false)
        return
      }
      // One pane at a time, topmost first — the same order Back uses.
      if (chosenPane === "file" && fileMode !== "closed") closeFilePane()
      else if (chosenPane === "screen" && screenMode !== "closed")
        closeScreenStage()
      else if (chosenPane === "council" && councilMode !== "closed")
        closeCouncilPane()
      else if (previewMode !== "closed") closePreview()
      else if (screenMode !== "closed") closeScreenStage()
      else if (councilMode !== "closed") closeCouncilPane()
      else if (fileMode !== "closed") closeFilePane()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [
    previewMode,
    councilMode,
    fileMode,
    screenMode,
    councilMaximized,
    chosenPane,
  ])
  // biome-ignore lint/correctness/useExhaustiveDependencies: previewRemint is the pane's wake trigger
  useEffect(() => {
    if (!running || !sessionId || lastPreview < 0) {
      setPreviewFrame(null)
      return
    }
    if (tab !== "chat") return
    let cancelled = false
    let attempt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      try {
        const next = await api<{ frameUrl: string }>("/api/preview/frame", {
          method: "POST",
          body: JSON.stringify({ sessionId }),
        })
        if (cancelled) return
        setPreviewFrame(next)
        setPreviewError("")
      } catch (caught) {
        if (cancelled) return
        attempt += 1
        if (attempt < 5) {
          timer = setTimeout(() => void load(), 1000)
          return
        }
        setPreviewFrame(null)
        setPreviewError(
          caught instanceof Error
            ? caught.message
            : tr("could not open the preview"),
        )
      }
    }
    void load()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [running, sessionId, lastPreview, tab, previewRemint])
  // Only the embed's own navigation may wake a sleeping desktop (#182): the
  // token's keep-alive HEADs run while this tab is visible, a hidden tab
  // asks for nothing, and "Desktop asleep" offers the click that loads the
  // preview again through a fresh mint.
  const { power: previewPower, wake: markPreviewWaking } =
    usePreviewPower(previewSrc)
  const wakePreview = useCallback(() => {
    markPreviewWaking()
    setPreviewRemint((count) => count + 1)
  }, [markPreviewWaking])

  // Council viewer: fetch membership for the open council and keep the rail
  // fresh as members appear or the council is closed by the agent.
  const loadCouncil = useCallback(async () => {
    if (!councilName) return
    const seq = councilLoadGuard.current.begin()
    try {
      const next = await api<CouncilData>(
        `/api/councils/${encodeURIComponent(councilName)}`,
      )
      if (!councilLoadGuard.current.isCurrent(seq)) return
      setCouncilData(next)
      setCouncilError("")
      setCouncilMemberId((current) =>
        next.members.some((member) => member.sessionId === current) ||
        (next.subagents ?? []).some((sub) => sub.sessionId === current)
          ? current
          : (next.members[0]?.sessionId ?? ""),
      )
    } catch (caught) {
      if (!councilLoadGuard.current.isCurrent(seq)) return
      setCouncilData(null)
      setCouncilError(
        caught instanceof Error
          ? caught.message
          : councilLangRef.current === "fr"
            ? "Impossible d’ouvrir le conseil."
            : "Could not open the council.",
      )
    }
  }, [councilName])
  useEffect(() => {
    if (councilMode === "closed" || !running || !councilName) {
      setCouncilData(null)
      return
    }
    void loadCouncil()
  }, [councilMode, running, councilName, loadCouncil])
  const scheduleCouncilLoad = useDebounced(() => void loadCouncil(), 300)
  useEffect(() => {
    if (councilMode === "closed" || !councilName) return
    return subscribe((event) => {
      const type = event.type ?? ""
      if (
        type === "councils.changed" ||
        type === "session.created" ||
        type === "session.deleted"
      ) {
        scheduleCouncilLoad()
      }
    })
  }, [councilMode, councilName, subscribe, scheduleCouncilLoad])
  const councilStatusOf = useCallback(
    (id: string) => sessionStatus[id],
    [sessionStatus],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: desktopKey is the manual screen reload
  useEffect(() => {
    if (
      !paneNav.active ||
      tab === "desktop" ||
      !running ||
      !sessionId ||
      (touch && screenMode !== "closed") ||
      (!needsScreen && screenMode === "closed")
    )
      return
    let cancelled = false
    const load = async () => {
      try {
        const next = await api<{ sessionId: string; path: string }>(
          "/api/desktop/screen",
          {
            method: "POST",
            body: JSON.stringify({ sessionId, observe: screenMode === "closed" }),
          },
        )
        if (cancelled) return
        setScreen({ ...next, requested: sessionId })
        setScreenError("")
      } catch (caught) {
        if (cancelled) return
        if (touch) setScreen(null)
        setScreenError(
          caught instanceof Error
            ? caught.message
            : tr("could not open the screen"),
        )
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [tab, running, sessionId, needsScreen, screenMode, desktopKey, touch, paneNav.active])

  useEffect(() => {
    setHeld(false)
    if (touch || !running || !sessionId) return
    let cancelled = false
    void (async () => {
      try {
        const body = await api<{ held: boolean }>(
          `/api/desktop/screen/hold?sessionId=${encodeURIComponent(sessionId)}`,
        )
        if (cancelled || !body.held) return
        setHeld(true)
        const next = await api<{ sessionId: string; path: string }>(
          "/api/desktop/screen",
          {
            method: "POST",
            body: JSON.stringify({ sessionId, observe: true }),
          },
        )
        if (!cancelled) setScreen(next)
      } catch {
        // desktop may still be opening
      }
    })()
    return () => {
      cancelled = true
    }
  }, [running, sessionId, touch])

  // A Desktop-tab hold ends on its own: leaving the tab or switching threads
  // hands the screen back silently, without a message to the thread.
  useEffect(() => {
    if (touch || !held || holdOrigin !== "desktop" || controlBusy) return
    const holdSession = screen?.sessionId
    if (!holdSession) return
    if (tab === "desktop" && holdSession === sessionId) return
    let cancelled = false
    void (async () => {
      try {
        await api("/api/desktop/screen/hold", {
          method: "DELETE",
          body: JSON.stringify({ sessionId: holdSession }),
        })
      } catch {
        // control plane may be restarting; local state still resets below
      }
      if (cancelled) return
      setHeld(false)
      if (holdSession === sessionId) {
        const stamp = lastHandoffStamp(shown)
        const storedOutcome =
          conversations.peekOutcome(sessionId) ?? readScreenOutcome(sessionId)
        const currentOutcome = resolveScreenOutcome({
          bubbles: shown,
          index: lastHandoff,
          lastHandoff,
          stored: storedOutcome,
        })
        if (stamp && currentOutcome !== "done") {
          const next = { stamp, kind: "later" as const }
          saveScreenOutcome(sessionId, next)
          setScreenOutcome(next)
          void conversations.setOutcome(sessionId, next)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    tab,
    touch,
    held,
    holdOrigin,
    sessionId,
    screen,
    shown,
    lastHandoff,
    controlBusy,
    conversations,
  ])

  // An older-page prepend grows the log upward: shift the scroll by the
  // added height before paint so the reader stays on the same bubble.
  // biome-ignore lint/correctness/useExhaustiveDependencies: messages is the trigger — the effect only reads refs and the DOM
  useLayoutEffect(() => {
    const pending = prependScrollRef.current
    if (!pending) return
    prependScrollRef.current = null
    const el = outputRef.current
    if (!el) return
    el.scrollTop = pending.top + (el.scrollHeight - pending.height)
  }, [messages])

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when the transcript changes
  useLayoutEffect(() => {
    if (tab !== "chat" || !stickRef.current) return
    const el = outputRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [shown, tab, messagesLoading])

  // Leaving reading mode re-expands the bottom chrome, which shrinks the
  // log viewport and would strand the newest lines below the fold while
  // the reader is stuck to the bottom — re-pin after that layout lands.
  // Entering needs no adjustment: the log only grows downward from the
  // reader's current scroll position.
  useLayoutEffect(() => {
    if (readingMode || tab !== "chat" || !stickRef.current) return
    const el = outputRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [readingMode, tab])

  // Keep the jump honest: images, media, the screen/preview iframes, and
  // content-visibility layout estimates all change the transcript height
  // after the scroll above ran. While the reader stays at the bottom, re-pin.
  const logObserverRef = useRef<ResizeObserver | null>(null)
  const attachLogInner = useCallback((node: HTMLDivElement | null) => {
    logObserverRef.current?.disconnect()
    logObserverRef.current = null
    const el = outputRef.current
    if (!node || !el || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      const next = reconcileScrollAfterResize({
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        stick: stickRef.current,
        reading: readingModeRef.current,
      })
      if (next.stick !== stickRef.current) {
        stickRef.current = next.stick
        setAtBottom(next.stick)
      }
      if (next.reading !== readingModeRef.current) {
        readingModeRef.current = next.reading
        setReadingMode(next.reading)
      }
      if (next.scrollToBottom) {
        el.scrollTop = el.scrollHeight
      }
    })
    observer.observe(node)
    // Also watch the log box itself: the reading-mode chrome animates its
    // height (orb row morph, toolbar collapse), which resizes the
    // viewport without changing the inner content — re-pin through the
    // whole animation, not just at its end.
    observer.observe(el)
    logObserverRef.current = observer
  }, [])

  function rememberJoined(next: JoinedFile[]) {
    joinedRef.current = next
    joinedStore.current.set(
      draftSessionRef.current || `draft:${activeDraftIdRef.current}`,
      next,
    )
    setJoined(next)
  }

  const messageReview = useMessageReview(
    sessionId,
    (text) => validationMessage(text, pluginValidators),
    fr,
  )

  const pendingRequest = pendingQuestions.find(q =>
    q.source === "thread" && q.threadId === sessionId && !q.spec.ui?.displayOnly,
  )
  function focusRequest() {
    const card = questionRef.current
    if (!card) return openQuestions(sessionId)
    card.focus({ preventScroll: true })
    card.scrollIntoView?.({ block: "center" })
  }
  function handlePendingRequest(caught: unknown, target: string) {
    if (!(caught instanceof ApiHttpError && caught.status === 409 && caught.body.code === "question_pending"))
      return false
    // Refresh after a race with filing. A just-answered card may already be
    // gone while control is still delivering the decision.
    void refreshQuestions().catch(() => {}).finally(() => {
      requestAnimationFrame(() => {
        if (target !== sessionIdRef.current) return
        if (questionRef.current) focusRequest()
        else setError(fr
          ? "Une demande est en cours. Votre brouillon est conservé. Réessayez après la reprise."
          : "A request is in progress. Your draft is saved. Try again when the agent resumes.")
      })
    })
    return true
  }

  async function prompt(
    text: string,
    files: JoinedFile[] = [],
  ): Promise<"sent" | "queued" | false> {
    if ((!text && files.length === 0) || sending || sendingRef.current)
      return false
    let guard = messageReview.guard()
    if (!guard.current()) return false
    if (!running || stopping) {
      setError(
        stopping
          ? tr("L’environnement se met en veille. Attendez, puis renvoyez.")
          : tr("L’environnement n’est pas prêt. Attendez qu’il fonctionne, puis renvoyez."),
      )
      return false
    }
    const issue = guard.validate(text)
    if (issue !== null) {
      setError(issue)
      return false
    }
    let id = sessionId
    const baseline = id
      ? pageMetaRef.current.startUserCount +
        userMessageCount(messagesRef.current)
      : 0
    setError("")
    stickRef.current = true
    setAtBottom(true)
    readingModeRef.current = false
    setReadingMode(false)
    sendingRef.current = true
    setSending(true)
    // Only a pick that belongs to this thread may ride the prompt; while
    // a thread switch is still loading its pick the model is omitted and
    // the server stamps the stored one.
    let promptModelKey = model
    const sendingDraftId = !id ? activeDraftIdRef.current : ""
    if (sendingDraftId) draftClient.pausePush(sendingDraftId)
    let draftConsumed = false
    try {
      if (!id) {
        // A sandbox pick creates the thread through /api/threads (the
        // container launch), without a message: the normal first-prompt
        // flow below sends it through the sandbox-routed proxy.
        const created = newSandboxProfile
          ? await api<{ id: string }>("/api/threads", {
              method: "POST",
              body: JSON.stringify({
                title:
                  text
                    .split("\n")
                    .map((line) => line.trim())
                    .find(Boolean)
                    ?.slice(0, 80) || tr("Bac à sable"),
                display: true,
                sandbox: newSandboxProfile,
                ...(newPersonaId && newPersonaId !== "assistant"
                  ? { persona: newPersonaId }
                  : {}),
                ...(sendingDraftId ? { draftId: sendingDraftId } : {}),
              }),
            })
          : await api<{ id: string }>("/api/opencode/session", {
              method: "POST",
              // The blank composer's Assistant/Folder picks ride the same
              // session-create contract the old dialog used; "assistant"/no
              // folder send an empty body like before.
              body: blankSessionBody(sendingDraftId),
            })
        id = created.id
        // Mark the draft consumed IMMEDIATELY once the server session exists,
        // before any optional follow-up fetch, so an early return can never
        // call resumePush() on an already-consumed draft.
        if (sendingDraftId) {
          consumedDraftsRef.current.add(sendingDraftId)
          draftClient.markConsumed(sendingDraftId)
          draftConsumed = true
        }
        if (!guard.current()) return false
        // The blank model/effort pick rode the create body and is now the
        // new thread's own pick. Re-read the stored truth before the
        // first prompt: the server drops a pick it cannot honor (team
        // lock, unknown model) instead of blocking creation.
        const hadBlankPick = Boolean(
          !newSandboxProfile &&
            (blankPickRef.current?.modelKey || blankPickRef.current?.effort),
        )
        blankPickRef.current = null
        modelForRef.current = id
        if (hadBlankPick) {
          const payload = await api<ThreadModelPayload>(
            `/api/thread-model?sessionId=${encodeURIComponent(id)}`,
          ).catch(() => null)
          if (!guard.current()) return false
          const info = payload?.model
          if (payload && info) {
            pickExplicitRef.current = {
              model: Boolean(
                payload.thread?.providerID && payload.thread?.modelID,
              ),
              effort: Boolean(payload.thread?.thinkingEffort),
            }
            promptModelKey =
              info.providerID && info.modelID
                ? `${info.providerID}/${info.modelID}`
                : ""
            setModel(promptModelKey)
            setEffort(info.thinkingEffort ?? "")
          }
        }
        // First accepted send: the blank intent ends exactly once, with the
        // session the composer text migrates into. Only this draft is consumed.
        blankChatRef.current = false
        setNewPersonaId("assistant")
        setNewThreadDir("")
        setNewThreadProject("")
        setNewUnlimitedSteps(false)
        setNewSandboxProfile("")
        clearComposerSeed()
        writeLastChatTarget({ kind: "thread", id })
        // The created thread replaces the draft entry: Back leaves to the
        // previous page, not to a draft that has already been sent.
        // Commit the draft → thread transition before binding the review.
        migratingFromBlankRef.current = id
        flushSync(() => {
          setSessionId(id)
          setActiveDraftId("")
          pushSearch({ [PARAM_THREAD]: id, [PARAM_DRAFT]: null }, { replace: true })
        })
        guard = messageReview.guard(id)
        void loadThreads()
      }
      if (modelForRef.current !== id) promptModelKey = ""
      const split = promptModelKey.indexOf("/")
      const providerID = split > 0 ? promptModelKey.slice(0, split) : ""
      const modelID = split > 0 ? promptModelKey.slice(split + 1) : ""
      const isSandbox = sandboxBySessionRef.current.has(id)
      let accepted: { data: unknown; text: string } | null = null
      try {
        accepted = await reviewedMessage(
          `/api/opencode/session/${id}/prompt_async`,
          {
            method: "POST",
            headers: isSandbox
              ? undefined
              : { "x-open-bot-queue-if-busy": "1" },
            body: JSON.stringify({
              model: providerID && modelID ? { providerID, modelID } : undefined,
              parts: promptParts(text, files),
            }),
          },
          text,
          guard,
        )
      } catch (caught) {
        if (
          !isSandbox &&
          caught instanceof ApiHttpError &&
          caught.status === 409 &&
          caught.body.code === "thread_busy"
        ) {
          // A council wake or turn started concurrently on the server:
          // queue cleanly behind it instead of racing into prompt_async.
          const queued = await reviewedMessage(
            `/api/thread-queue/${encodeURIComponent(id)}`,
            {
              method: "POST",
              body: JSON.stringify({ text, files }),
            },
            text,
            guard,
          )
          if (!queued) return false
          if (!guard.current()) {
            writeDraft(localStorage, id, "")
            joinedStore.current.delete(id)
            return false
          }
          void loadQueue(id)
          return "queued"
        }
        throw caught
      }
      if (!accepted) return false
      if (!guard.current()) {
        writeDraft(localStorage, id, "")
        joinedStore.current.delete(id)
        return false
      }
      if (turnIssue) setDismissedTurnId(turnIssue.messageId || turnIssue.detail)
      const receipt: LocalReceipt = {
        id: clientId(),
        sessionId: id,
        text: accepted.text,
        files: files.map((file) => file.name),
        status: "sent",
        sentAt: Date.now(),
        baseline,
      }
      setReceipts((prev) => {
        const forSession = prev.filter((item) => item.sessionId === id)
        const trimmed =
          forSession.length >= 50
            ? prev.filter((item) => item.id !== forSession[0]!.id)
            : prev
        return [...trimmed, receipt]
      })
      const title = accepted.text
        .split("\n")
        .map((item) => item.trim())
        .find(Boolean)
      if (title) {
        setSessions((prev) =>
          prev.map((item) =>
            item.id === id &&
            (!item.title?.trim() || /^New session\b/i.test(item.title))
              ? { ...item, title: title.slice(0, 80) }
              : item,
          ),
        )
      }
      if (promptRefreshTimerRef.current)
        clearTimeout(promptRefreshTimerRef.current)
      promptRefreshTimerRef.current = setTimeout(() => {
        promptRefreshTimerRef.current = null
        void loadThreads()
      }, 800)
      return "sent"
    } catch (caught) {
      if (sendingDraftId && !draftConsumed) {
        draftClient.resumePush(sendingDraftId)
      }
      if (guard.current()) {
        if (handlePendingRequest(caught, id)) return false
        if (caught instanceof ApiHttpError && caught.body.code === "sandbox_busy") {
          void loadThreads()
          setError(fr ? "Bac à sable occupé ou indisponible. Réessayez quand il sera libre."
            : "Sandbox busy or unavailable. Try again when idle.")
        } else setError(caught instanceof Error ? caught.message : tr("send failed"))
      }
      return false
    } finally {
      if (sendingDraftId && !draftConsumed) {
        draftClient.resumePush(sendingDraftId)
      }
      sendingRef.current = false
      setSending(false)
    }
  }

  // Keep the draft and attachments until the server accepts this request.
  async function submitDetailed(
    text: string,
    files: JoinedFile[],
    fromApp = false,
  ): Promise<"sent" | "queued" | false> {
    if (sending || sendingRef.current || sandboxWaiting) return false
    if (pendingRequest) {
      if (!fromApp) focusRequest()
      return false
    }
    armStopGuard()
    // A running turn or any non-empty persisted queue routes through
    // /api/thread-queue so user messages never jump ahead of a pending
    // council wake or race with flushThreadQueue.
    if (sessionId && !openSessionIsSandbox && (canStop || queueItems.length > 0)) {
      const targetId = sessionId
      const guard = messageReview.guard()
      setError("")
      sendingRef.current = true
      setSending(true)
      try {
        const accepted = await reviewedMessage(
          `/api/thread-queue/${encodeURIComponent(targetId)}`,
          {
            method: "POST",
            body: JSON.stringify({ text, files }),
          },
          text,
          guard,
        )
        if (!accepted) return false
        if (!guard.current()) {
          writeDraft(localStorage, targetId, "")
          joinedStore.current.delete(targetId)
          return false
        }
      } catch (caught) {
        if (guard.current() && !handlePendingRequest(caught, targetId))
          setError(caught instanceof Error ? caught.message : tr("queue failed"))
        return false
      } finally {
        sendingRef.current = false
        setSending(false)
      }
      armStopGuard()
      void loadQueue(targetId)
      if (!fromApp && files === joinedRef.current) rememberJoined([])
      return "queued"
    }
    const outcome = await prompt(text, files)
    if (!outcome) return false
    armStopGuard()
    if (!fromApp && files === joinedRef.current) rememberJoined([])
    return outcome
  }

  async function submit(
    text: string,
    files: JoinedFile[],
    fromApp = false,
  ): Promise<boolean> {
    return Boolean(await submitDetailed(text, files, fromApp))
  }
  resumePromptRef.current = (text: string) => submit(text, [], true)

  // Both panes stay mounted on mobile. Only an actual paired chat can
  // accept a reviewed request, with the same model, queue and validators.
  const handoff = useContext(Handoff)
  const shareThread =
    tab === "chat" &&
    threadParam === sessionId &&
    !sandboxBySession.has(sessionId) &&
    sessions.some((s) => s.id === sessionId && !s.parentID)
      ? sessionId
      : ""
  useLayoutEffect(() => {
    if (
      !handoff ||
      !shareThread ||
      !running ||
      stopping ||
      pendingQuestions.some(
        (q) => q.source !== "display" && q.threadId === shareThread,
      )
    )
      return
    return handoff.register(shareThread, async (text) => {
      const issue = validationMessage(text, pluginValidators)
      if (issue !== null) {
        setError(issue)
        throw new Error("validation")
      }
      const outcome = await submitDetailed(text, [], true)
      if (!outcome) throw new Error("unconfirmed")
      return outcome
    })
  })

  /**
   * Every "Nouvelle conversation" entry (thread list, drawer, folder "+",
   * search) lands on the same blank composer the Home/Help CTAs open through
   * the shell intent: a view, never a server-side row — the session is
   * created by the first send, which then carries the assistant/folder
   * picks. Idempotent: running it twice leaves the same blank view.
   */
  function startBlankThread(dirId = "") {
    blankChatRef.current = true
    if (!sessionId && activeDraftIdRef.current) {
      draftClient.flush(activeDraftIdRef.current)
    }
    const existingUntouched =
      !sessionId &&
      Boolean(activeDraftIdRef.current) &&
      !draftClient.get(activeDraftIdRef.current) &&
      !dirId
    const nextId = existingUntouched
      ? activeDraftIdRef.current
      : createThreadDraftId()
    activeDraftIdRef.current = nextId
    setActiveDraftId(nextId)
    blankPickRef.current = null
    setNewPersonaId("assistant")
    setNewThreadDir(dirId)
    setNewThreadProject("")
    setNewUnlimitedSteps(false)
    setNewSandboxProfile("")
    if (dirId) {
      draftClient.upsertLocal(nextId, { dirId }, { immediate: true })
      writeLastChatTarget({ kind: "draft", id: nextId })
    }
    if (sessionId) {
      setSessionId("")
      setMessages([])
      setMessagesLoading(false)
    }
    setError("")
    setThreadsOpen(false)
    setDrawerOpen(false)
    onTab("chat")
    // The draft composer is its own history entry (Back returns to the
    // thread that was open); panes of the previous thread do not follow.
    pushSearch({
      [PARAM_THREAD]: null,
      [PARAM_DRAFT]: nextId,
      [PARAM_PREVIEW]: null,
      [PARAM_SCREEN]: null,
      [PARAM_COUNCIL]: null,
      [PARAM_MEMBER]: null,
      [PARAM_FILEVIEW]: null,
    })
  }

  function openDraft(id: string) {
    const found = draftClient.get(id)
    if (!found) return
    if (!sessionId && activeDraftIdRef.current && activeDraftIdRef.current !== id) {
      draftClient.flush(activeDraftIdRef.current)
    }
    blankChatRef.current = true
    activeDraftIdRef.current = id
    setActiveDraftId(id)
    applyDraftFieldsToState(found)
    if (sessionId) {
      setSessionId("")
      setMessages([])
      setMessagesLoading(false)
    }
    setError("")
    writeLastChatTarget({ kind: "draft", id })
    onTab("chat")
    if (mobile) setThreadsOpen(false)
    setDrawerOpen(false)
    pushSearch({
      [PARAM_THREAD]: null,
      [PARAM_DRAFT]: id,
      [PARAM_PREVIEW]: null,
      [PARAM_SCREEN]: null,
      [PARAM_COUNCIL]: null,
      [PARAM_MEMBER]: null,
      [PARAM_FILEVIEW]: null,
    })
  }

  function discardDraft(id: string) {
    consumedDraftsRef.current.add(id)
    draftClient.deleteLocal(id)
    joinedStore.current.delete(`draft:${id}`)
    const last = readLastChatTarget()
    if (last?.kind === "draft" && last.id === id) {
      writeLastChatTarget(null)
    }
    if (!sessionId && activeDraftIdRef.current === id) {
      const nextId = createThreadDraftId()
      activeDraftIdRef.current = nextId
      setActiveDraftId(nextId)
      applyDraftFieldsToState(null)
      setOptionsOpen(false)
      pushSearch({ [PARAM_DRAFT]: nextId, [PARAM_THREAD]: null }, { replace: true })
    }
  }

  function selectThread(id: string) {
    if (!sessionId && activeDraftIdRef.current) {
      draftClient.flush(activeDraftIdRef.current)
    }
    if (id !== sessionId) {
      // An explicit pick from the history ends the blank intent.
      blankChatRef.current = false
      setSessionId(id)
      activeDraftIdRef.current = ""
      setActiveDraftId("")
      setMessages([])
      setMessagesLoading(true)
      writeLastChatTarget({ kind: "thread", id })
      pushSearch({
        [PARAM_THREAD]: id,
        [PARAM_DRAFT]: null,
        [PARAM_PREVIEW]: null,
        [PARAM_SCREEN]: null,
        [PARAM_COUNCIL]: null,
        [PARAM_MEMBER]: null,
        [PARAM_FILEVIEW]: null,
      })
    } else {
      // Re-clicking the visible thread refreshes in place — the
      // sessionId effects never re-run for the same id.
      scheduleTick()
    }
    if (mobile) setThreadsOpen(false)
  }

  /**
   * "New thread up to this message": the server forks the open thread so
   * the selected message is the new thread's last one (everything older
   * rides along, the source thread is untouched), then we open the branch
   * like any explicit thread pick.
   */
  async function splitThreadAt(messageId: string) {
    if (!sessionId || !messageId || splittingId) return
    setSplittingId(messageId)
    setError("")
    try {
      const created = await api<{ id: string }>(
        `/api/opencode/session/${encodeURIComponent(sessionId)}/split`,
        { method: "POST", body: JSON.stringify({ messageId }) },
      )
      if (!created.id) throw new Error(THREADS_UI.splitThreadFailed)
      void loadThreads()
      selectThread(created.id)
    } catch (caught) {
      setError(
        caught instanceof ApiHttpError && caught.body.code === "thread_busy"
          ? THREADS_UI.splitThreadBusy
          : caught instanceof Error && caught.message
            ? caught.message
            : THREADS_UI.splitThreadFailed,
      )
    } finally {
      setSplittingId("")
    }
  }

  function goTab(next: WorkspaceTab) {
    onTab(next)
    setDrawerOpen(false)
  }

  function selectModel(value: string) {
    setModel(value)
    pickSeqRef.current += 1
    pickExplicitRef.current = { ...pickExplicitRef.current, model: true }
    if (sessionId) {
      modelForRef.current = sessionId
      settingsSaver.selectModel({ value, previous: model, sessionId })
    } else {
      // No thread yet: persist on the active thread draft (never rewrites the
      // desktop default).
      patchActiveDraft({ modelKey: value }, { immediate: true })
    }
  }

  function selectEffort(value: string) {
    setEffort(value)
    pickSeqRef.current += 1
    pickExplicitRef.current = {
      ...pickExplicitRef.current,
      effort: value !== "",
    }
    if (sessionId) {
      modelForRef.current = sessionId
      settingsSaver.selectEffort({ value, previous: effort, sessionId })
    } else {
      patchActiveDraft({ effort: value }, { immediate: true })
    }
  }

  // Follow server-side model/effort changes (Config page saves, admin
  // overlays) while no local save is queued or settling — otherwise the
  // optimistic picker state wins until its own response arrives. Only
  // halves without an explicit per-thread pick follow the desktop
  // default; a pinned half is this thread's alone.
  const serverModelKey =
    me.model?.providerID && me.model.modelID
      ? `${me.model.providerID}/${me.model.modelID}`
      : ""
  const serverEffort = me.model?.thinkingEffort ?? ""
  const serverModelKeyRef = useRef(serverModelKey)
  serverModelKeyRef.current = serverModelKey
  const serverEffortRef = useRef(serverEffort)
  serverEffortRef.current = serverEffort
  useEffect(() => {
    if (settingsSaver.busy()) return
    if (modelForRef.current !== sessionId) return
    if (!pickExplicitRef.current.model)
      setModel((current) =>
        !serverModelKey || current === serverModelKey
          ? current
          : serverModelKey,
      )
    if (!pickExplicitRef.current.effort)
      setEffort((current) =>
        current === serverEffort ? current : serverEffort,
      )
  }, [serverModelKey, serverEffort, settingsSaver, sessionId])

  // An approved CLI switch also changes the next prompt in an open tab.
  // Omit stale composer values until the authoritative thread pick arrives.
  const [chatPickRevision, refreshChatPick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => subscribe((event) => {
    if (event.type !== "chat.model.changed" || !sessionId) return
    const target = (event.properties as { sessionId?: string })?.sessionId
    if (target && sessionId !== target) return
    if (!target && pickExplicitRef.current.model) return
    modelForRef.current = ""
    refreshChatPick()
  }), [subscribe, sessionId])

  // On thread switch the picker reloads that thread's effective pick.
  // Until it lands, modelForRef still names the previous thread, so a
  // prompt sent in that window omits the model and the server stamps the
  // stored pick — the previous thread's model can never leak in.
  useEffect(() => {
    if (!sessionId) {
      modelForRef.current = ""
      const pending = blankPickRef.current
      pickExplicitRef.current = {
        model: Boolean(pending?.modelKey),
        effort: Boolean(pending?.effort),
      }
      setModel(pending?.modelKey || serverModelKeyRef.current)
      setEffort(pending?.effort ?? serverEffortRef.current)
      return
    }
    blankPickRef.current = null
    const token = threadModelGuard.current.begin()
    const pickSeq = pickSeqRef.current
    void api<ThreadModelPayload>(
      `/api/thread-model?sessionId=${encodeURIComponent(sessionId)}`,
    )
      .then((payload) => {
        if (!threadModelGuard.current.isCurrent(token)) return
        if (activeSessionRef.current !== sessionId) return
        // The user already picked on this thread while loading — their
        // optimistic pick (and its save) owns the picker now.
        if (pickSeqRef.current !== pickSeq) return
        pickExplicitRef.current = {
          model: Boolean(payload.thread?.providerID && payload.thread?.modelID),
          effort: Boolean(payload.thread?.thinkingEffort),
        }
        modelForRef.current = sessionId
        const info = payload.model
        setModel(
          info?.providerID && info.modelID
            ? `${info.providerID}/${info.modelID}`
            : "",
        )
        setEffort(info?.thinkingEffort ?? "")
      })
      .catch(() => {
        // Leave modelForRef on the previous thread: prompts omit the
        // model and the server stamps this thread's stored pick.
      })
  }, [sessionId, chatPickRevision, reconnects])

  /**
   * The blank composer's secondary picks (Assistant / Dossier), applied when
   * the first send creates the session — the same server contract the old
   * new-thread dialog used, but nothing exists server-side before an
   * explicit send.
   */
  function blankSessionBody(draftId = ""): string {
    const pending = blankPickRef.current
    const split = pending?.modelKey ? pending.modelKey.indexOf("/") : -1
    return JSON.stringify({
      ...(draftId ? { draftId } : {}),
      ...(newPersonaId && newPersonaId !== "assistant"
        ? { personaId: newPersonaId }
        : {}),
      ...(newThreadDir ? { dirId: newThreadDir } : {}),
      ...(newThreadProject ? { projectId: newThreadProject } : {}),
      ...(newUnlimitedSteps ? { steps: "unlimited" } : {}),
      // The blank composer's model/effort pick becomes the new thread's
      // own pick on the server — never the desktop default.
      ...(pending?.modelKey && split > 0
        ? {
            model: {
              providerID: pending.modelKey.slice(0, split),
              modelID: pending.modelKey.slice(split + 1),
            },
          }
        : {}),
      ...(pending?.effort ? { thinkingEffort: pending.effort } : {}),
    })
  }

  async function moveThread(id: string, dirId: string | null) {
    setError("")
    try {
      await api("/api/thread-dirs/assign", {
        method: "PUT",
        body: JSON.stringify({ sessionId: id, dirId }),
      })
      setThreadDirMap((current) => {
        const next = { ...current }
        if (dirId) next[id] = dirId
        else delete next[id]
        return next
      })
      await loadThreads()
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : tr("Échec du déplacement"),
      )
    }
  }

  async function setThreadNotifyRule(
    id: string,
    rule: ThreadNotifyRule | null,
  ) {
    setError("")
    try {
      await setThreadRule(id, rule)
    } catch (caught) {
      setError(
        notifyPolicyUnsupported(caught)
          ? fr
            ? "Le serveur open-bot doit être mis à jour avant ce réglage."
            : "The open-bot server must be updated before this setting."
          : caught instanceof Error
            ? caught.message
            : fr
              ? "Échec du réglage des notifications"
              : "Could not set the notification rule",
      )
    }
  }

  async function saveFolder() {
    const name = folderName.trim()
    if (!folderDialog || !name || actionBusy) return
    setError("")
    setActionBusy(true)
    try {
      const changed =
        folderDialog.mode === "create" ||
        (folderDialog.dir?.project?.slug ?? "") !== folderProject
      const canSendProject =
        hasSelectableProjects ||
        Boolean(folderDialog.dir?.project) ||
        Boolean(folderProject)
      const sentProject =
        canSendProject && changed ? folderProject || null : undefined
      const body = JSON.stringify({
        name,
        ...(sentProject !== undefined ? { projectId: sentProject } : {}),
      })
      let saved: ThreadDirInfo | null = null
      if (folderDialog.mode === "create") {
        saved = await api<ThreadDirInfo>("/api/thread-dirs", {
          method: "POST",
          body,
        })
      } else if (folderDialog.dir) {
        // Only a changed pick is written: a plain rename must not revert a
        // re-point made in another tab meanwhile.
        saved = await api<ThreadDirInfo>(
          `/api/thread-dirs/${folderDialog.dir.id}`,
          { method: "PUT", body },
        )
      }
      setFolderDialog(null)
      await loadThreads()
      // An older control plane ignores projectId: say it instead of
      // pretending the folder carries a project it does not.
      if (sentProject && saved && !saved.project)
        setError(
          tr("Le projet n’a pas été enregistré sur le dossier (plan de contrôle plus ancien ?)."),
        )
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : tr("Échec de l’enregistrement du dossier"),
      )
    } finally {
      setActionBusy(false)
    }
  }

  async function removeFolder() {
    const dir = folderDeleteTarget
    if (!dir || actionBusy) return
    setError("")
    setActionBusy(true)
    try {
      await api(`/api/thread-dirs/${dir.id}`, { method: "DELETE" })
      setFolderDeleteTarget(null)
      await loadThreads()
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : tr("Échec de la suppression du dossier"),
      )
    } finally {
      setActionBusy(false)
    }
  }

  async function saveRename() {
    const target = renameTarget
    const title = renameTitle.trim()
    if (!target || !title || actionBusy) return
    setActionBusy(true)
    try {
      await api(`/api/opencode/session/${target.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      })
      setRenameTarget(null)
      await loadThreads()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("Échec du renommage"))
    } finally {
      setActionBusy(false)
    }
  }

  function confirmDelete() {
    const ids = deleteTargets.map((item) => item.id)
    enqueue(ids)
    if (ids.includes(sessionId)) startBlankThread()
    exitSelectMode()
    closeThreadsPanel()
  }

  async function stopThread() {
    if (!sessionId || stopBusy || sendingRef.current) return
    if (Date.now() < stopGuardUntilRef.current) return
    setStopBusy(true)
    setError("")
    try {
      await api(`/api/opencode/session/${sessionId}/abort`, { method: "POST" })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("Échec de l’arrêt"))
    } finally {
      setStopBusy(false)
    }
  }

  // Stop council: abort every running member/subagent turn of the open
  // council through the same per-session abort as the main thread's Stop.
  // Turns cancel in place — sessions, transcripts, and the council
  // itself stay (closing/deleting is ob-thread council close).
  async function stopCouncil() {
    if (!councilData) return
    const ids = councilRunningIds(councilData, councilStatusOf)
    if (ids.length === 0) return
    const targetName = councilData.name.toLowerCase()
    setCouncilActionError("")
    const results = await Promise.allSettled(
      ids.map((id) =>
        api(`/api/opencode/session/${encodeURIComponent(id)}/abort`, {
          method: "POST",
        }),
      ),
    )
    const liveCtx = councilContextRef.current
    if (
      liveCtx.mode === "closed" ||
      liveCtx.name.toLowerCase() !== targetName
    ) {
      return
    }
    const failed = results.filter((result) => result.status === "rejected")
    if (failed.length > 0) {
      const first = failed[0]
      const detail =
        first?.status === "rejected" && first.reason instanceof Error
          ? first.reason.message
          : ""
      setCouncilActionError(
        councilLang === "fr"
          ? `Impossible d’arrêter ${failed.length} sur ${ids.length} membres du conseil${detail ? ` : ${detail}` : ""}`
          : `Could not stop ${failed.length} of ${ids.length} council members${detail ? `: ${detail}` : ""}`,
      )
    }
  }

  async function stopCouncilMember(memberSessionId: string) {
    if (!memberSessionId) return
    const targetName = councilName.toLowerCase()
    setCouncilActionError("")
    try {
      await api(
        `/api/opencode/session/${encodeURIComponent(memberSessionId)}/abort`,
        { method: "POST" },
      )
    } catch (caught) {
      const liveCtx = councilContextRef.current
      if (
        liveCtx.mode === "closed" ||
        liveCtx.name.toLowerCase() !== targetName
      ) {
        return
      }
      const detail = caught instanceof Error ? caught.message : ""
      setCouncilActionError(
        councilLang === "fr"
          ? `Impossible d’arrêter ce membre${detail ? ` : ${detail}` : ""}`
          : `Could not stop this member${detail ? `: ${detail}` : ""}`,
      )
    }
  }

  // Force-send: jump the queue and interrupt the running turn; the idle
  // transition flushes the promoted message right away.
  // Send-now: the server promotes the item to the head and interrupts
  // the running turn (or sends at once when idle). A dead-turn banner
  // holds the queue for the resume flow; forcing a send is an
  // explicit user decision that steps over it, here and server-side.
  async function sendNowQueued(itemId: string) {
    if (!sessionId || queueBusyId) return
    setQueueDeferredId("")
    setQueueBusyId(itemId)
    try {
      const receipt = await api<{ sent: boolean; deferred?: boolean }>(
        `/api/thread-queue/${encodeURIComponent(sessionId)}/${encodeURIComponent(itemId)}/send-now`,
        { method: "POST" },
      )
      if (queueSessionRef.current !== sessionId) return
      if (receipt.deferred) setQueueDeferredId(itemId)
      if (receipt.sent && turnIssue)
        setDismissedTurnId(turnIssue.messageId || turnIssue.detail)
    } catch (caught) {
      // Gone server-side (already sent while this client was away):
      // the finally resync drops the ghost row; no banner for it.
      if (!isQueueItemGone(caught))
        setError(caught instanceof Error ? caught.message : tr("send-now failed"))
    } finally {
      setQueueBusyId("")
      if (queueSessionRef.current === sessionId) void loadQueue(sessionId)
    }
  }

  async function removeQueuedMessage(itemId: string) {
    const targetId = sessionId
    if (!targetId || queueBusyId) return
    setQueueBusyId(itemId)
    try {
      await api(
        `/api/thread-queue/${encodeURIComponent(targetId)}/${encodeURIComponent(itemId)}`,
        { method: "DELETE" },
      )
      if (queueSessionRef.current === targetId)
        setQueueItems((prev) => dropQueueItem(prev, itemId))
    } catch (caught) {
      // Already gone (flushed/sent while this client was away, older
      // server still 404ing the DELETE): removing it is the goal —
      // drop the ghost row instead of erroring and keeping it.
      if (queueSessionRef.current === targetId) {
        if (isQueueItemGone(caught)) {
          setQueueItems((prev) => dropQueueItem(prev, itemId))
        } else {
          setError(caught instanceof Error ? caught.message : tr("remove failed"))
        }
      }
    } finally {
      setQueueBusyId("")
      if (queueSessionRef.current === targetId) void loadQueue(targetId)
    }
  }

  async function saveQueuedEdit(
    item: ThreadQueueItemView,
    text: string,
    files: ThreadQueueFileView[],
  ): Promise<boolean> {
    if (!sessionId || queueBusyId) return false
    const guard = messageReview.guard()
    setError("")
    setQueueBusyId(item.id)
    try {
      const accepted = await reviewedMessage<{ item?: ThreadQueueItemView }>(
        `/api/thread-queue/${encodeURIComponent(sessionId)}/${encodeURIComponent(item.id)}`,
        { method: "PATCH", body: JSON.stringify({ text, files }) },
        text, guard,
      )
      if (!accepted || !guard.current()) return false
      const { data } = accepted
      if (data.item)
        setQueueItems((prev) =>
          prev.map((row) =>
            row.id === item.id && data.item ? data.item : row,
          ),
        )
      return true
    } catch (caught) {
      if (!guard.current()) return false
      // Gone server-side (already sent while this client was away):
      // close the editor and resync instead of keeping a ghost row
      // behind a "not found" banner.
      if (isQueueItemGone(caught)) {
        setQueueItems((prev) => dropQueueItem(prev, item.id))
        return true
      }
      setError(caught instanceof Error ? caught.message : tr("edit failed"))
      return false
    } finally {
      setQueueBusyId("")
      if (guard.current()) void loadQueue(sessionId)
    }
  }

  async function abortThread(id: string) {
    setMenuThread(null)
    setError("")
    try {
      await api(`/api/opencode/session/${id}/abort`, { method: "POST" })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("abort failed"))
    }
    setTimeout(() => void loadThreads(), 600)
  }

  function writeScreenOutcome(
    id: string,
    stamp: string,
    kind: ScreenOutcomeKind,
  ) {
    const next = { stamp, kind }
    saveScreenOutcome(id, next)
    setScreenOutcome(next)
    void conversations.setOutcome(id, next)
  }

  function stampScreenOutcome(kind: ScreenOutcomeKind) {
    if (!sessionId) return
    const stamp = lastHandoffStamp(shown)
    if (!stamp) return
    writeScreenOutcome(sessionId, stamp, kind)
  }

  function clearScreenOutcome() {
    if (sessionId) {
      removeScreenOutcome(sessionId)
      void conversations.setOutcome(sessionId, null)
    }
    setScreenOutcome(null)
  }

  async function takeControl() {
    if (!sessionId || !running || stopping || controlBusy || held) return
    setControlBusy(true)
    setError("")
    try {
      const next = await api<{ sessionId: string; path: string }>(
        "/api/desktop/screen/hold",
        {
          method: "POST",
          body: JSON.stringify({ sessionId }),
        },
      )
      setScreen(next)
      setHoldOrigin(tab === "desktop" ? "desktop" : "chat")
      setHeld(true)
      if (tab !== "desktop" && screenOutcome?.kind === "later") {
        clearScreenOutcome()
      }
      await api(`/api/opencode/session/${sessionId}/abort`, {
        method: "POST",
      }).catch(() => {})
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : tr("could not take control"),
      )
    } finally {
      setControlBusy(false)
    }
  }

  async function releaseControl(notify = true) {
    if (touch) {
      if (control.origin === "restored" && !window.confirm(fr
        ? "Un autre appareil peut utiliser cet écran. Rendre la main sans message ?"
        : "Another device may be using this screen. Return control silently?")) return
      await control.release(notify)
      return
    }
    if (!sessionId || controlBusy) return
    const stamp = lastHandoffStamp(shown)
    const alreadyDone = lastHandoffOutcome === "done"
    setControlBusy(true)
    setError("")
    try {
      await api("/api/desktop/screen/hold", {
        method: "DELETE",
        body: JSON.stringify({ sessionId }),
      })
      setHeld(false)
      if (stamp && (notify || !alreadyDone)) {
        writeScreenOutcome(sessionId, stamp, notify ? "done" : "later")
      }
      if (notify) {
        void prompt(SCREEN_DONE_PROMPT)
      }
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : tr("could not return control"),
      )
    } finally {
      setControlBusy(false)
    }
  }

  // slow safety net while the event stream is down
  useEffect(() => {
    if (!running || live) return
    const timer = setInterval(() => {
      void tick()
      void loadThreads()
      loadCron()
      void loadQueue(sessionId)
    }, 30_000)
    return () => clearInterval(timer)
  }, [running, live, tick, loadThreads, loadCron, loadQueue, sessionId])

  function onPreviewDrag(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault()
    const startX = event.clientX
    const startW = panes.widths.preview
    const parent = previewRowRef.current?.clientWidth ?? window.innerWidth
    document.body.classList.add("ob-preview-dragging")
    const move = (next: PointerEvent) => {
      const width = clampPreviewWidth(startW - (next.clientX - startX), parent)
      widthRef.current = width
      setPreviewWidth(width)
    }
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      document.body.classList.remove("ob-preview-dragging")
      sessionStorage.setItem("ob-preview-width", String(widthRef.current))
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }

  function openPreviewFullscreen() {
    const el = previewPaneRef.current
    if (!el?.requestFullscreen) {
      setPreviewMode("overlay")
      return
    }
    void el.requestFullscreen().catch(() => setPreviewMode("overlay"))
  }

  function closePreview() {
    if (document.fullscreenElement) void document.exitFullscreen()
    closingPaneRef.current = "preview"
    setPreviewMode("closed")
    // Topmost pane closes by traversing Back; with the council also open
    // this pane may not be the top entry, so strip its param in place.
    if (councilParam || fileParam || screenParam)
      pushSearch({ [PARAM_PREVIEW]: null }, { replace: true })
    else
      backOr(
        paneNavRef.current.pathname +
          patchSearch(paneNavRef.current.search, { [PARAM_PREVIEW]: null }),
      )
  }

  function onCouncilDrag(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault()
    const startX = event.clientX
    const startW = panes.widths.council
    document.body.classList.add("ob-preview-dragging")
    const move = (next: PointerEvent) => {
      const width = Math.max(
        minPaneWidth,
        Math.min(panes.limits.council, startW - (next.clientX - startX)),
      )
      councilWidthRef.current = width
      setCouncilWidth(width)
    }
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", up)
      document.body.classList.remove("ob-preview-dragging")
      sessionStorage.setItem(
        "ob-council-width",
        String(councilWidthRef.current),
      )
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", up)
  }

  function openCouncilFullscreen() {
    const el = councilPaneRef.current
    if (!el) return
    if (councilMaximized) {
      if (document.fullscreenElement === el) void document.exitFullscreen()
      else setCouncilMaximized(false)
      return
    }
    const fallback = () => {
      if (el === councilPaneRef.current) setCouncilMaximized(true)
    }
    if (!el.requestFullscreen) fallback()
    else void el.requestFullscreen().catch(fallback)
  }

  function closeCouncilPane() {
    if (document.fullscreenElement) void document.exitFullscreen()
    closingPaneRef.current = "council"
    setCouncilActionError("")
    setCouncilMode("closed")
    if (previewParam || fileParam || screenParam)
      pushSearch(
        { [PARAM_COUNCIL]: null, [PARAM_MEMBER]: null },
        { replace: true },
      )
    else
      backOr(
        paneNavRef.current.pathname +
          patchSearch(paneNavRef.current.search, {
            [PARAM_COUNCIL]: null,
            [PARAM_MEMBER]: null,
          }),
      )
  }

  // In-viewer group switch: swap the open council in place, keeping the
  // pane/overlay mode (and any fullscreen) instead of closing back to
  // the floating Councils button.
  function switchCouncil(name: string) {
    if (!name || name.toLowerCase() === councilName.toLowerCase()) return
    councilLoadGuard.current.begin()
    setCouncilData(null)
    setCouncilError("")
    setCouncilActionError("")
    setCouncilMemberId("")
    setCouncilName(name)
    // The open council syncs from ?council= (see the effect above), so
    // the switch must land there too — a state-only change is reverted
    // to the council still named in the URL. Replace, like member
    // switches: Back still closes the viewer instead of stepping
    // through every council the user flipped through.
    pushSearch(councilSwitchPatch(name), { replace: true })
  }

  function onFileDrag(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault()
    const startX = event.clientX
    const startW = panes.widths.file
    const parent = previewRowRef.current?.clientWidth ?? window.innerWidth
    document.body.classList.add("ob-preview-dragging")
    const move = (next: PointerEvent) => {
      const width = clampPreviewWidth(startW - (next.clientX - startX), parent)
      fileWidthRef.current = width
      setFileWidth(width)
    }
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      document.body.classList.remove("ob-preview-dragging")
      sessionStorage.setItem("ob-file-width", String(fileWidthRef.current))
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }

  function openFileFullscreen() {
    const el = filePaneRef.current
    if (!el?.requestFullscreen) {
      setFileMode("overlay")
      return
    }
    void el.requestFullscreen().catch(() => setFileMode("overlay"))
  }

  function closeFilePane() {
    if (document.fullscreenElement) void document.exitFullscreen()
    closingPaneRef.current = "file"
    setFileMode("closed")
    if (previewParam || councilParam || screenParam)
      pushSearch({ [PARAM_FILEVIEW]: null }, { replace: true })
    else
      backOr(
        paneNavRef.current.pathname +
          patchSearch(paneNavRef.current.search, {
            [PARAM_FILEVIEW]: null,
          }),
      )
  }

  function onScreenDrag(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault()
    const startX = event.clientX
    const startW = panes.widths.screen
    const parent = previewRowRef.current?.clientWidth ?? window.innerWidth
    document.body.classList.add("ob-preview-dragging")
    const move = (next: PointerEvent) => {
      const width = clampPreviewWidth(startW - (next.clientX - startX), parent)
      screenWidthRef.current = width
      setScreenWidth(width)
    }
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      document.body.classList.remove("ob-preview-dragging")
      sessionStorage.setItem("ob-screen-width", String(screenWidthRef.current))
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }

  function openScreenFullscreen() {
    const el = screenPaneRef.current
    if (!el?.requestFullscreen) {
      setScreenMode("overlay")
      return
    }
    void el.requestFullscreen().catch(() => setScreenMode("overlay"))
  }

  function closeScreenStage() {
    if (document.fullscreenElement) void document.exitFullscreen()
    closingPaneRef.current = "screen"
    setScreenMode("closed")
    if (previewParam || councilParam || fileParam)
      pushSearch({ [PARAM_SCREEN]: null }, { replace: true })
    else
      backOr(
        paneNavRef.current.pathname +
          patchSearch(paneNavRef.current.search, { [PARAM_SCREEN]: null }),
      )
  }

  // Stage (pane/overlay) hand-back tells the agent when the hold began
  // in the chat; a Desktop-tab hold stays silent, as before.
  function toggleStageControl() {
    if (held) void releaseControl(notifyOnReturn)
    else void takeControl()
  }

  const phaseColor = stopping
    ? "warning"
    : phase === "running"
      ? "success"
      : phase === "starting"
        ? "warning"
        : undefined
  // Activity is only shown while it explains something: starting up or a
  // turn in flight. The completed state is the chat itself — a permanent
  // "Done" chip said nothing.
  const activeActivity = activity && activity !== "done" ? activity : null
  // Orb phase for the active turn: presentation only. Booting the desktop or
  // an accepted send waiting for events reads as "thinking"; live turn
  // activity reads as "working". The label stays the factual activity name.
  const orb = orbState(activeActivity, sending)
  const dashboardThread = running && !stopping && !messagesLoading && !messagesError &&
    !pendingQuestions.some(q => q.source !== "display" && q.threadId === shareThread)
    ? shareThread : ""
  const hasSpeechCommands = installedPlugins.some(plugin => plugin.enabled &&
    plugin.manifest.permissions?.dashboardActions?.some(action => action === "chat.readMessage" || action === "chat.autoRead"))
  const eligibleReplies = useMemo(() => {
    if (!dashboardThread || !hasSpeechCommands) return []
    return shown.flatMap((entry, i) => {
      if (activeThreadBusy && i === shown.length - 1) return []
      const reply = eligibleReply(entry, overrides)
      return reply ? [reply] : []
    })
  }, [shown, activeThreadBusy, overrides, dashboardThread, hasSpeechCommands])
  const readable = useMemo(() => new Set(eligibleReplies.map(r => r.id)), [eligibleReplies])
  useLayoutEffect(() => {
    speaker.update(eligibleReplies, !!dashboardThread, !sending && !stopping, readAloud)
  }, [speaker, eligibleReplies, dashboardThread, sending, stopping, readAloud])
  const dashboardChat = useMemo<DashboardChat | null>(() => {
    if (!dashboardThread) return null
    return {
      thread: dashboardThread,
      element: () => workspaceRef.current,
      messages: () => speaker.messages(),
      prepare(request, message) {
        if (request.action === "chat.dictate" || request.action === "chat.insertDraft") {
          if (!dashboardComposer.current) throw Error("unavailable")
          return dashboardComposer.current.prepare(request)
        }
        return speaker.prepare(request, message)
      },
    }
  }, [speaker, dashboardThread, workspaceRef])
  useDashboardChat(dashboardChat)
  const actionRow =
    tab === "chat" && onOpenPluginPanel && pluginActions.length > 0 ? (
      <PluginActionRow
        key={me.id}
        active={paneNav.active}
        userId={me.id}
        actions={pluginActions}
        subscribe={subscribe}
        threadId={sessionId}
        onOpen={onOpenPluginPanel}
      />
    ) : null
  const activityLabel = chatActivityLabel({
    activeActivity,
    sending,
    reviewing: messageReview.reviewing,
    threadBusy: activeThreadBusy,
    startingSandbox: !sessionId && Boolean(newSandboxProfile),
    fr,
  })
  const showWelcome = !pendingRequest && showWelcomeScreen({
    shownCount: shown.length,
    hasMore: pageMetaState.hasMore,
    sending,
    activeActivity,
    threadBusy: activeThreadBusy,
  })
  const centerOrb = Boolean(
    !pendingRequest && running &&
      orb &&
      shown.length === 0 &&
      !pageMetaState.hasMore &&
      !messagesLoading &&
      !messagesError &&
      !showWelcome,
  )
  // Keep Composer mounted across draft -> created-session migration AND across
  // consumed-empty draft rotation so focus and caret never jump, while
  // switching between two distinct drafts remounts Composer cleanly.
  const composerTarget = sessionId || `draft:${activeDraftId}`
  const composerKeyRef = useRef<{ target: string; key: string }>({
    target: composerTarget,
    key: composerTarget,
  })
  if (composerKeyRef.current.target !== composerTarget) {
    const migratingToSession =
      composerKeyRef.current.target.startsWith("draft:") &&
      Boolean(sessionId) &&
      migratingFromBlankRef.current === sessionId
    const rotatingConsumedDraft =
      composerKeyRef.current.target.startsWith("draft:") &&
      !sessionId &&
      Boolean(activeDraftId) &&
      rotatingDraftRef.current === activeDraftId
    if (rotatingConsumedDraft) rotatingDraftRef.current = ""
    composerKeyRef.current = {
      target: composerTarget,
      key:
        migratingToSession || rotatingConsumedDraft
          ? composerKeyRef.current.key
          : composerTarget,
    }
  }
  const composerKey = composerKeyRef.current.key
  const activeSavedDraft = !sessionId
    ? (drafts.find((item) => item.id === activeDraftId) ?? null)
    : null
  const handleDraftTextChange = useCallback(
    (id: string, text: string) => {
      if (activeSessionRef.current) return
      let targetId = id
      if (!isThreadDraftId(targetId) || draftClient.isConsumed(targetId)) {
        if (!text.trim()) return
        const prevId = targetId
        targetId = createThreadDraftId()
        const staged = joinedStore.current.get(`draft:${prevId}`)
        if (staged?.length) {
          joinedStore.current.set(`draft:${targetId}`, staged)
          joinedStore.current.delete(`draft:${prevId}`)
        }
        rotatingDraftRef.current = targetId
        activeDraftIdRef.current = targetId
        setActiveDraftId(targetId)
      }
      const saved = draftClient.upsertLocal(targetId, { text })
      if (saved) {
        writeLastChatTarget({ kind: "draft", id: targetId })
        if (searchParam(paneNavRef.current.search, PARAM_DRAFT) !== targetId) {
          pushSearch(
            { [PARAM_DRAFT]: targetId, [PARAM_THREAD]: null },
            { replace: true },
          )
        }
      } else {
        const last = readLastChatTarget()
        if (last?.kind === "draft" && last.id === targetId) {
          writeLastChatTarget(null)
        }
      }
    },
    [draftClient, pushSearch],
  )
  const handleDraftTextFlush = useCallback(
    (id: string) => {
      draftClient.flush(id)
    },
    [draftClient],
  )
  const isDraftPendingSync = useCallback(
    (id: string) => draftClient.isPendingSync(id),
    [draftClient],
  )
  const threadBar = useMemo(
    () => (
      <IdeThreadBar
        sessions={sessions}
        sessionId={sessionId}
        drafts={drafts}
        activeDraftId={activeDraftId}
        actionBusy={actionBusy}
        onSelect={threadActions.select}
        onOpenDraft={threadActions.openDraft}
        onCreate={threadActions.create}
      />
    ),
    [actionBusy, activeDraftId, drafts, sessionId, sessions, threadActions],
  )
  const chatDocked = tab === "projects" && threadDock !== null
  const panes = fitSidePanes(
    paneRowWidth,
    {
      preview: previewMode === "pane" && previewSrc ? previewWidth : 0,
      council: councilMode === "pane" ? councilWidth : 0,
      file: fileMode === "pane" && fileSrc ? fileWidth : 0,
      screen: !touch && screenMode === "pane" ? screenWidth : 0,
    },
    councilMaximized ? "council" : chosenPane,
  )
  const sidePaneOpen = panes.open.length > 0
  const councilPlaceholder = !running ? (
    <div className="ob-council-empty">
      <p className="ob-council-empty-title">
        {councilLang === "fr"
          ? tr("L’environnement est en veille")
          : "Desktop is asleep"}
      </p>
      <p className="ob-council-empty-body">
        {councilLang === "fr"
          ? "Démarrez l’environnement pour consulter ce conseil."
          : "Start the desktop to view this council."}
      </p>
      <Button
        size="small"
        variant="contained"
        startIcon={<PlayArrowIcon width={16} height={16} />}
        onClick={() => void start()}
      >
        {councilLang === "fr" ? THREADS_UI.startDesktop : "Start desktop"}
      </Button>
    </div>
  ) : councilError ? (
    <div className="ob-council-empty" role="alert">
      <p className="ob-council-empty-body">{councilError}</p>
      <Button
        size="small"
        variant="outlined"
        onClick={() => {
          setCouncilError("")
          void loadCouncil()
        }}
      >
        {councilLang === "fr" ? THREADS_UI.retry : tr("Retry")}
      </Button>
    </div>
  ) : (
    <Stack sx={{ flex: 1, minHeight: 120, p: 1.5 }}>
      <MessageSkeletons
        rows={4}
        label={
          councilLang === "fr" ? "Ouverture du conseil…" : "Opening council…"
        }
      />
    </Stack>
  )

  return (
    <ProjectRefsContext.Provider value={projectList}>
      <FilePreviewContext.Provider value={openChatFile}>
        <Stack
          ref={workspaceRef}
          className={
            narrowPane || chatNarrow
              ? "ob-workspace ob-workspace-narrow"
              : "ob-workspace"
          }
          sx={{ height: "100%", minHeight: 0, p: mobile ? 0.5 : 1 }}
          spacing={mobile ? 0.5 : 0.75}
        >
          {tab === "chat" && running && !messagesLoading && !messagesError &&
            <SelectedDestination page="chat" id={dashboardThread} />}
          {error ? (
            <Alert severity="error" onClose={() => setError("")}>
              {error}
            </Alert>
          ) : null}
          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            className="ob-mobile-bar ob-workspace-top"
            sx={{ minHeight: 40, flexShrink: 0, pr: 0.5 }}
          >
            {mobile && running && tab === "chat" && (
              <IconButton
                aria-label={threadsOpen ? THREADS_UI.hideThreads : tr("Historique")}
                aria-expanded={threadsOpen}
                onClick={() => {
                  setHistoryInCouncil(councilMode !== "closed")
                  setThreadsOpen(!threadsOpen)
                }}
              >
                {threadsOpen ? <CloseIcon /> : <ChatIcon />}
                {!threadsOpen &&
                  sessions.some((item) => showUnread(item.id)) && (
                    <span
                      className="ob-unread-dot"
                      role="img"
                      aria-label={tr("Unread")}
                    />
                  )}
              </IconButton>
            )}
            {/* The view's one heading. On the chat tab it always names the
              current context (thread, blank composer, or the view), so the
              outline never depends on a conversation being open — and it is
              never an empty heading on Desktop/Projects/Media, where each
              view carries its own title. Compact look, real h1/p element. */}
            <Typography
              variant="subtitle2"
              component={tab === "chat" ? "h1" : "p"}
              sx={{
                fontSize: mobile ? "17px" : "20px",
                fontWeight: 600,
                flex: 1,
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {/* Thread context only — Desktop/Projects/Media page names are
                already announced by the shell header; saying them here too
                repeated the page title at two levels. */}
              {tab === "chat"
                ? activeThread
                  ? threadTitle(activeThread, tr)
                  : sessionId
                    ? THREAD.untitled
                    : activeSavedDraft
                      ? threadDraftTitle(activeSavedDraft) ||
                        (mobile
                          ? THREADS_UI.draftBadge
                          : `${THREADS_UI.draftBadge} · ${THREAD.untitled}`)
                      : running
                        ? mobile
                          ? tr("Nouveau fil")
                          : tr.label("chat.new")
                        : tr("Chat")
                : ""}
            </Typography>
            {tab === "chat" && running && sessionId && (
              <Tip title={`${conversationExport.label} · ${conversationExport.hint}`}>
                <IconButton
                  size="small"
                  aria-label={conversationExport.label}
                  aria-busy={conversationExport.exporting}
                  disabled={conversationExport.exporting}
                  onClick={() => conversationExport.choose(sessionId, screenTitle)}
                >
                  {conversationExport.exporting ? <CircularProgress size={1.2} /> : <DownloadIcon />}
                </IconButton>
              </Tip>
            )}
            {tab === "chat" && embeds && installedPluginTabs.length > 0 && (() => {
              const pinnedCount = embeds.layout.entries.filter(
                (e) =>
                  e.slot === "chat" &&
                  (!e.threadId || (sessionId && e.threadId === sessionId)) &&
                  installedPluginTabs.some((t) => t.key === e.tabKey),
              ).length
              return (
                <Tip
                  title={
                    fr
                      ? "Tableaux de bord intégrés au chat"
                      : "Embedded chat dashboards"
                  }
                >
                  <Button
                    size="small"
                    variant={chatEmbedsOpen ? "contained" : "outlined"}
                    data-ob-ui-protected="true"
                    aria-expanded={chatEmbedsOpen}
                    aria-label={
                      fr
                        ? "Tableaux de bord intégrés au chat"
                        : "Embedded chat dashboards"
                    }
                    onClick={() => setChatEmbedsOpen((o) => !o)}
                  >
                    <DashboardIcon width={15} height={15} />
                    {pinnedCount > 0 ? ` ${pinnedCount}` : ""}
                  </Button>
                </Tip>
              )
            })()}
            {tab === "chat" && <DashboardButtons slot="chat.header.actions" chat={dashboardChat} />}
            {tab === "chat" && onOpenPluginPanel && <PlacementButtons slot="chat.header.actions"
              plugins={installedPlugins} commands={shellCommands} fr={fr} ordinaryOnly
              open={onOpenPluginPanel} thread={sessionId} />}
            {leaseUntil > 0 && (
              <Button size="small" onClick={stopSpeaking} aria-live="polite">
                {fr ? "Arrêter la lecture" : "Stop auto-read"} · {new Date(leaseUntil).toLocaleTimeString(fr ? "fr" : "en", { hour: "2-digit", minute: "2-digit" })}
              </Button>
            )}
            {mobile || (tab === "chat" && !running) ? null : running ? (
              <Button
                size="small"
                variant="outlined"
                startIcon={
                  stopping ? <CircularProgress size={1.2} /> : <PauseIcon />
                }
                disabled={stopping}
                aria-busy={stopping}
                onClick={() => void sleep()}
              >
                {stopping ? tr("Mise en veille…") : tr("Mettre en veille")}
              </Button>
            ) : (
              <Button
                size="small"
                variant="outlined"
                startIcon={<PlayArrowIcon />}
                disabled={phase === "starting"}
                onClick={() => void start()}
              >
                {tr("Démarrer")}
              </Button>
            )}
            {mobile && tab === "chat" ? null : (
              <IconButton
                size="small"
                data-ob-nav-tab={tab !== "desktop" ? "desktop" : undefined}
                aria-label={tab === "desktop" ? tr("Back to chat") : tr("Desktop")}
                color={tab === "desktop" ? "primary" : undefined}
                onClick={() => goTab(tab === "desktop" ? "chat" : "desktop")}
              >
                {tab === "desktop" ? <ChatIcon /> : <ComputerIcon />}
              </IconButton>
            )}
            {mobile ? (
              <IconButton
                size="small"
                aria-label={THREADS_UI.desktopOptions}
                aria-haspopup="dialog"
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen(true)}
              >
                <TuneIcon />
              </IconButton>
            ) : null}
            <span
              className="ob-phase"
              data-phase={stopping ? "stopping" : phase}
            >
              {stopping
                ? tr("mise en veille…")
                : phase === "starting"
                  ? tr("démarrage…")
                  : phase === "running"
                    ? tr("prêt")
                    : tr("en veille")}
            </span>
          </Stack>
          {tab === "chat" && sessionId ? (
            <ThreadQuestions threadId={sessionId} />
          ) : null}

          {/* Chat */}
          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              display: tab === "chat" ? "flex" : "none",
              flexDirection: "column",
              gap: mobile ? 0.5 : 1,
            }}
          >
            {tab === "chat" && (
              <ChatEmbeddedDrawer
                account={me.id}
                tabs={installedPluginTabs}
                threadId={sessionId}
                open={chatEmbedsOpen}
                onClose={() => setChatEmbedsOpen(false)}
              />
            )}
            {running && threadsOverlay && !mobile ? (
              <Stack
                direction="row"
                spacing={1}
                alignItems="center"
                className="ob-threads-bar"
                sx={{ px: 0.25 }}
              >
                <Button
                  size="small"
                  variant="text"
                  aria-expanded={threadsOpen}
                  startIcon={chatMobile ? undefined : <ChatIcon />}
                  onClick={() => {
                    setHistoryInCouncil(councilMode !== "closed")
                    setThreadsOpen(!threadsOpen)
                  }}
                >
                  {threadsOpen ? THREADS_UI.hideThreads : tr("Historique")}
                </Button>
                {!threadsOpen &&
                sessions.some((item) => showUnread(item.id)) ? (
                  <span
                    className="ob-unread-dot"
                    role="img"
                    aria-label={tr("Unread")}
                  />
                ) : null}
              </Stack>
            ) : null}
            {panes.stacked ? (
              <Stack
                direction="row"
                spacing={1}
                sx={{ flexShrink: 0, overflowX: "auto" }}
              >
                {panes.open.map((key) => {
                  const labels: Record<SidePane, string> =
                    councilLang === "fr"
                      ? {
                          preview: "Aperçu",
                          council: "Conseil",
                          file: "Fichier",
                          screen: "Écran",
                        }
                      : {
                          preview: "Preview",
                          council: "Council",
                          file: "File",
                          screen: "Screen",
                        }
                  return (
                    <Button
                      key={key}
                      size="small"
                      aria-pressed={key === panes.active}
                      variant={key === panes.active ? "contained" : "text"}
                      onClick={() => {
                        choosePane(key)
                      }}
                    >
                      {labels[key]}
                    </Button>
                  )
                })}
              </Stack>
            ) : null}
            <Box
              ref={previewRowRef}
              sx={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: "row",
                gap: 1,
              }}
            >
              {running ? (
                <ThreadsPanel
                  sessions={sessions}
                  sessionId={sessionId}
                  loading={sessionsLoading}
                  loadError={threadsError}
                  onRetryLoad={loadThreads}
                  mobile={mobile}
                  mid={(midWidth || chatNarrow) && !mobile}
                  open={threadsOpen}
                  personaLabel={personaLabel}
                  personaName={personaName}
                  drafts={drafts}
                  activeDraftId={activeDraftId}
                  isDraftPendingSync={isDraftPendingSync}
                  sandboxBySession={sandboxBySession}
                  busySince={busySince}
                  unread={unread}
                  actionBusy={actionBusy}
                  selectMode={threadSelectMode}
                  selectedIds={selectedThreads}
                  deleteConfirmation={
                    deleteTargets.length ? (
                      <ThreadDeleteConfirmation
                        targets={deleteTargets}
                        cancel={() => setDeleteTargets([])}
                        confirm={confirmDelete}
                      />
                    ) : null
                  }
                  dirs={dirs}
                  threadDirMap={threadDirMap}
                  openMenuThreadId={menuThread?.id ?? null}
                  openFolderMenuId={folderMenuDir?.id ?? null}
                  notifyFocus={notifyFocus}
                  actions={threadActions}
                />
              ) : null}
              <Dock target={chatDocked ? threadDock : null}>
                <Paper
                  className={
                    chatDocked
                      ? "ob-chat-paper ob-chat-docked"
                      : "ob-chat-paper"
                  }
                  variant="outlined"
                  sx={{
                    flex: 1,
                    minWidth: 0,
                    minHeight: 0,
                    height: chatDocked ? "100%" : undefined,
                    borderRadius: chatDocked ? 0 : undefined,
                    border: chatDocked ? "none" : undefined,
                    display: chatDocked
                      ? "flex"
                      : threadsOverlay && running && threadsOpen
                        ? "none"
                        : "flex",
                    flexDirection: "column",
                    overflow: chatDocked ? "hidden" : undefined,
                  }}
                >
                  {sessionId ? (
                    <Stack
                      className="ob-creator-header"
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      flexWrap="wrap"
                      sx={{ px: 1.5, pt: 0.75 }}
                    >
                      {!chatMobile ||
                      personaName(threadPersona[sessionId]) !== "Assistant" ? (
                        <Typography variant="caption" color="textSecondary">
                          {personaName(threadPersona[sessionId])}
                        </Typography>
                      ) : null}
                      {openThreadProject ? (
                        <button
                          type="button"
                          className={`ob-thread-project-btn${openThreadProject.kind === "local" ? " is-local" : " is-team"}${openThreadProject.archived ? " is-archived" : ""}`}
                          aria-label={
                            openThreadProject.inherited &&
                            openThreadProject.folderName
                              ? tr("Projet {0}hérité du dossier {1} : {2}{3}", openThreadProject.kind === "local" ? "local " : tr.fr ? "d’équipe " : "team ", openThreadProject.folderName, openThreadProject.name, openThreadProject.archived ? tr.fr ? " (archivé)" : " (archived)" : "")
                              : tr("Projet {0}actif : {1}{2}", openThreadProject.kind === "local" ? "local " : tr.fr ? "d’équipe " : "team ", openThreadProject.name, openThreadProject.archived ? tr.fr ? " (archivé)" : " (archived)" : "")
                          }
                          title={
                            openThreadProject.inherited &&
                            openThreadProject.folderName
                              ? tr("Projet {0}hérité du dossier « {1} »{2}{3} — cliquer pour modifier", openThreadProject.kind === "local" ? "local " : tr.fr ? "d’équipe " : "team ", openThreadProject.folderName, openThreadProject.path ? ` (${compactHomePath(openThreadProject.path)})` : "", openThreadProject.archived ? tr.fr ? " · archivé" : " · archived" : "")
                              : tr("Projet {0}actif sur ce fil{1}{2} — cliquer pour modifier", openThreadProject.kind === "local" ? "local " : tr.fr ? "d’équipe " : "team ", openThreadProject.path ? ` (${compactHomePath(openThreadProject.path)})` : "", openThreadProject.archived ? tr.fr ? " · archivé" : " · archived" : "")
                          }
                          onClick={() =>
                            setProjectThread(
                              sessions.find((s) => s.id === sessionId) ?? {
                                id: sessionId,
                              },
                            )
                          }
                          style={{
                            minHeight: chatMobile ? 44 : 28,
                          }}
                        >
                          {openThreadProject.kind === "local" ? (
                            <ComputerIcon width={13} height={13} aria-hidden />
                          ) : (
                            <MemoryIcon width={13} height={13} aria-hidden />
                          )}
                          <span className="ob-thread-project-btn-name">
                            {openThreadProject.name}
                          </span>
                          {openThreadProject.archived ? (
                            <span className="ob-thread-project-btn-tag">
                              {tr("· archivé")}
                            </span>
                          ) : openThreadProject.inherited ? (
                            <span className="ob-thread-project-btn-tag">
                              {tr("· dossier")}
                            </span>
                          ) : null}
                        </button>
                      ) : null}
                      {(tab === "chat" || chatDocked) && !sandboxThread && (
                        <CreatorCapabilities
                          key={`${me.id}:${sessionId}`}
                          account={me.id}
                          session={sessionId}
                          desktop={desktopMode}
                          live={live}
                          reconnects={reconnects}
                          subscribe={subscribe}
                        />
                      )}
                    </Stack>
                  ) : null}
                  {/* Saved drafts appear in the sidebar on wide screens; when
                    the history panel is collapsed (mobile/overlay) or the
                    desktop is sleeping, keep a one-tap resume bar. */}
                  {sessionId &&
                  drafts.length > 0 &&
                  (mobile || threadsOverlay || !running) ? (
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      className="ob-status-row"
                      sx={{ px: chatMobile ? 1 : 1.5, py: 0.5 }}
                    >
                      <Typography
                        variant="caption"
                        color="textSecondary"
                        sx={{ flex: 1, minWidth: 0 }}
                      >
                        {THREADS_UI.draftSavedBanner(
                          personaName(drafts[0]?.personaId),
                          drafts.length,
                        )}
                      </Typography>
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => {
                          if (drafts[0]) openDraft(drafts[0].id)
                        }}
                      >
                        {THREADS_UI.resumeDraft}
                      </Button>
                    </Stack>
                  ) : null}
                  {/* The blank view's secondary picks — available even while
                    the desktop is sleeping (only sending requires running). */}
                  {!sessionId ? (
                    (() => {
                      const blankDirName = newThreadDir
                        ? (dirs.find((dir) => dir.id === newThreadDir)?.name ??
                          "")
                        : ""
                      const foldProjectIntoDir = Boolean(
                        blankDirName &&
                          blankProjectName &&
                          blankDirName.trim().toLowerCase() ===
                            blankProjectName.trim().toLowerCase(),
                      )
                      const contextSummary = [
                        tr("Assistant : {0}", personaName(newPersonaId)),
                        ...(newSandboxProfile
                          ? [tr("Bac à sable : {0}", newSandboxProfile)]
                          : [
                              ...(blankDirName
                                ? [tr("Dossier : {0}", blankDirName)]
                                : []),
                              ...(blankProjectName
                                ? [tr("Projet : {0}", blankProjectName)]
                                : []),
                              ...(newUnlimitedSteps
                                ? [tr("Sans limite d’étapes")]
                                : []),
                            ]),
                        tr("Options du fil"),
                      ].join(" · ")
                      return (
                        <div className="ob-context-bar">
                          <button
                            type="button"
                            aria-haspopup="dialog"
                            aria-expanded={optionsOpen}
                            aria-label={contextSummary}
                            onClick={() => setOptionsOpen(true)}
                          >
                            <TuneIcon width={18} height={18} aria-hidden />
                            <span className="ob-context-item">
                              <span className="ob-context-item-text">
                                {personaName(newPersonaId)}
                              </span>
                            </span>
                            {newSandboxProfile ? (
                              <strong>{tr("Bac à sable : ")}{newSandboxProfile}</strong>
                            ) : (
                              <>
                                {blankDirName ? (
                                  <span
                                    className={`ob-context-item${foldProjectIntoDir && blankProjectKind === "team" ? " is-team" : ""}`}
                                  >
                                    {foldProjectIntoDir ? (
                                      blankProjectKind === "local" ? (
                                        <ComputerIcon
                                          width={14}
                                          height={14}
                                          aria-hidden
                                        />
                                      ) : (
                                        <MemoryIcon
                                          width={14}
                                          height={14}
                                          aria-hidden
                                        />
                                      )
                                    ) : null}
                                    <span className="ob-context-item-text">
                                      {blankDirName}
                                    </span>
                                  </span>
                                ) : null}
                                {blankProjectName && !foldProjectIntoDir ? (
                                  <span
                                    className={`ob-context-item${blankProjectKind === "team" ? " is-team" : ""}`}
                                  >
                                    {blankProjectKind === "local" ? (
                                      <ComputerIcon
                                        width={14}
                                        height={14}
                                        aria-hidden
                                      />
                                    ) : (
                                      <MemoryIcon
                                        width={14}
                                        height={14}
                                        aria-hidden
                                      />
                                    )}
                                    <span className="ob-context-item-text">
                                      {blankProjectName}
                                    </span>
                                  </span>
                                ) : null}
                                {newUnlimitedSteps && (
                                  <strong>{tr("Sans limite")}</strong>
                                )}
                              </>
                            )}
                            Options
                          </button>
                        </div>
                      )
                    })()
                  ) : null}
                  {optionsOpen && !sessionId ? (
                    <AccessibleDialog
                      open
                      aria-label={tr("Options du fil")}
                      onClose={() => setOptionsOpen(false)}
                    >
                      <DialogTitle>{tr("Options du fil")}</DialogTitle>
                      <DialogContent>
                        <Box className="ob-blank-picks ob-thread-settings">
                          <div className="ob-blank-pick">
                            <label
                              htmlFor="ob-blank-persona"
                              className="ob-blank-pick-label"
                            >
                              Assistant
                            </label>
                            <select
                              id="ob-blank-persona"
                              name="blank-persona"
                              value={newPersonaId}
                              disabled={actionBusy}
                              onChange={(event) =>
                                patchActiveDraft(
                                  { personaId: event.currentTarget.value },
                                  { immediate: true },
                                )
                              }
                            >
                              {(personas.length
                                ? personas
                                : [
                                    {
                                      id: "assistant",
                                      name: "Assistant",
                                      instruction: "",
                                      builtin: true,
                                    },
                                  ]
                              ).map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.id === "assistant" && me.setup?.assistant ? guideName(me.setup.assistant.guide, me.setup.assistant.variant) : item.name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="ob-blank-pick">
                            <label
                              htmlFor="ob-blank-folder"
                              className="ob-blank-pick-label"
                            >
                              {tr("Dossier")}
                            </label>
                            <select
                              id="ob-blank-folder"
                              name="blank-folder"
                              value={newSandboxProfile ? "" : newThreadDir}
                              disabled={
                                actionBusy || Boolean(newSandboxProfile)
                              }
                              onChange={(event) => {
                                const nextDir = event.currentTarget.value
                                const inheritedSlug =
                                  dirs.find((dir) => dir.id === nextDir)
                                    ?.project?.slug ?? ""
                                patchActiveDraft(
                                  {
                                    dirId: nextDir,
                                    ...(inheritedSlug &&
                                    inheritedSlug === newThreadProject
                                      ? { projectId: "" }
                                      : {}),
                                  },
                                  { immediate: true },
                                )
                              }}
                            >
                              {[
                                <option key="none" value="">
                                  {tr("Aucun dossier")}
                                </option>,
                                ...dirs.map((dir) => (
                                  <option key={dir.id} value={dir.id}>
                                    {dir.name}
                                  </option>
                                )),
                              ]}
                            </select>
                          </div>
                          <ThreadProjectPicker
                            shared={vikingShared}
                            projects={vikingProjects}
                            localProjects={localProjects}
                            draftValue={newSandboxProfile ? "" : newThreadProject}
                            onDraftChange={(nextProject) =>
                              patchActiveDraft(
                                { projectId: nextProject },
                                { immediate: true },
                              )
                            }
                            folderDefault={
                              newSandboxProfile ? null : blankFolderProject
                            }
                            disabled={actionBusy || Boolean(newSandboxProfile)}
                            subscribe={subscribe}
                          />
                          <label
                            className={`ob-blank-pick ob-blank-pick-toggle${
                              newUnlimitedSteps && !newSandboxProfile
                                ? " ob-blank-pick-on"
                                : ""
                            }`}
                          >
                            <CheckBox
                              checked={
                                newSandboxProfile ? false : newUnlimitedSteps
                              }
                              aria-label={tr("Sans limite d'étapes")}
                              disabled={
                                actionBusy || Boolean(newSandboxProfile)
                              }
                              onChange={() =>
                                patchActiveDraft(
                                  { unlimitedSteps: !newUnlimitedSteps },
                                  { immediate: true },
                                )
                              }
                              sx={chatMobile ? { flexShrink: 0 } : undefined}
                            />
                            <span
                              className="ob-blank-pick-label"
                              title={tr("Sans la limite d'étapes par tour (512 par défaut, réglable dans Config → Chat) — pour les longues tâches (conseils, gros builds)")}
                            >
                              {tr("Sans limite d'étapes")}
                            </span>
                          </label>
                          <div className="ob-blank-pick">
                            <label
                              htmlFor="ob-blank-sandbox"
                              className="ob-blank-pick-label"
                              title={tr("Exécute ce fil dans un conteneur jetable, isolé du bureau — pour un prompt non fiable (texte collé, instructions inconnues). Profils dans Config → Bac à sable.")}
                            >
                              {tr("Bac à sable")}
                            </label>
                            <select
                              id="ob-blank-sandbox"
                              name="blank-sandbox"
                              value={newSandboxProfile}
                              disabled={actionBusy}
                              onChange={(event) =>
                                patchActiveDraft(
                                  { sandboxProfile: event.currentTarget.value },
                                  { immediate: true },
                                )
                              }
                            >
                              {[
                                <option key="none" value="">
                                  {tr("Aucun")}
                                </option>,
                                ...sandboxProfiles.map((entry) => (
                                  <option key={entry.id} value={entry.name}>
                                    {entry.name}
                                  </option>
                                )),
                              ]}
                            </select>
                          </div>
                        </Box>
                        <Typography variant="body2">
                          {tr("Le bac à sable isole ce fil du bureau. Son profil fixe la limite d’étapes et désactive le classement par dossier ainsi que le projet associé.")}
                        </Typography>
                      </DialogContent>
                      <DialogActions>
                        {activeSavedDraft ? (
                          <Button
                            color="error"
                            variant="text"
                            onClick={() => discardDraft(activeSavedDraft.id)}
                          >
                            {THREADS_UI.discardDraft}
                          </Button>
                        ) : null}
                        <Button
                          variant="contained"
                          onClick={() => setOptionsOpen(false)}
                        >
                          {tr("Terminé")}
                        </Button>
                      </DialogActions>
                    </AccessibleDialog>
                  ) : null}
                  {!sessionId && draftSyncError ? (
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      className="ob-status-row"
                      role="alert"
                      sx={{ px: chatMobile ? 1 : 1.5, py: 0.5 }}
                    >
                      <Typography
                        variant="caption"
                        color="error"
                        sx={{ flex: 1, minWidth: 0 }}
                      >
                        {draftSyncError}
                      </Typography>
                      <IconButton
                        size="small"
                        aria-label={STATES.close}
                        onClick={() => draftClient.clearLastError()}
                      >
                        <CloseIcon width={14} height={14} />
                      </IconButton>
                    </Stack>
                  ) : null}
                  {stopping ? (
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      className="ob-status-row"
                      sx={{
                        px: chatMobile ? 1 : 1.5,
                        py: chatMobile ? 0.25 : 0.75,
                      }}
                    >
                      <CircularProgress size={1.2} />
                      <Typography variant="caption" color="textSecondary">
                        {THREADS_UI.sleepStopping}
                      </Typography>
                    </Stack>
                  ) : null}
                  {stopping ? <Divider /> : null}
                  {/* Opening a thread with a cached transcript paints it
                    instantly; while the catch-up fetch reconciles against
                    opencode, skeleton bubbles at the end of the log (in
                    the timeline branch below) say newer messages may
                    still land — no status row above the log. */}
                  <Box
                    className="ob-chat-log"
                    data-ob-speaking={!!speakingKey || undefined}
                    ref={outputRef}
                    onScroll={() => {
                      const el = outputRef.current
                      if (!el || el.clientHeight <= 0) return
                      const stick = nearBottom(
                        el.scrollHeight,
                        el.scrollTop,
                        el.clientHeight,
                      )
                      stickRef.current = stick
                      setAtBottom(stick)
                      const gap =
                        el.scrollHeight - el.scrollTop - el.clientHeight
                      let chromeShrinkPx = 0
                      if (!readingModeRef.current && gap > READING_ENTER_PX) {
                        const container = el.parentElement
                        const orbEl =
                          container?.querySelector<HTMLElement>(".ob-orb-row")
                        const actionsEl =
                          container?.querySelector<HTMLElement>(
                            ".ob-composer-actions",
                          )
                        const fieldEl = !chatMobile
                          ? container?.querySelector<HTMLElement>(
                              ".ob-composer-field textarea",
                            )
                          : null
                        chromeShrinkPx = estimateReadingChromeShrinkPx({
                          hasOrbRow: Boolean(running && orb && !centerOrb),
                          mobile: chatMobile,
                          compact: chatMobile || chatDocked,
                          orbRowHeightPx: orbEl?.getBoundingClientRect().height,
                          actionsHeightPx: actionsEl?.scrollHeight,
                          fieldRowHeightPx: fieldEl
                            ? Number.parseFloat(
                                getComputedStyle(fieldEl).lineHeight,
                              )
                            : undefined,
                        })
                      }
                      const nextReading = nextReadingMode(
                        gap,
                        readingModeRef.current,
                        chromeShrinkPx,
                      )
                      if (nextReading !== readingModeRef.current) {
                        readingModeRef.current = nextReading
                        setReadingMode(nextReading)
                      }
                    }}
                  >
                    {phase === "starting" ? (
                      <div className="ob-welcome">
                        <AgentOrb state="working" size={80} />
                        <output>{tr("Préparation de votre environnement…")}</output>
                      </div>
                    ) : phase === "sleeping" ? (
                      <Stack
                        alignItems="center"
                        justifyContent="center"
                        sx={{ flex: 1, minHeight: 160, textAlign: "center" }}
                        spacing={1}
                      >
                        <OpenBotMark size={52} className="ob-welcome-logo" />
                        <Typography variant="subtitle1" component="p">
                          {THREADS_UI.screenAsleep}
                        </Typography>
                        <Typography variant="body2" color="textSecondary">
                          {tr("Démarrez votre bureau pour retrouver vos conversations.")}
                        </Typography>
                        <Button
                          variant="contained"
                          startIcon={<PlayArrowIcon />}
                          onClick={() => void start()}
                          sx={{ mt: 1 }}
                        >
                          {tr("Démarrer l’environnement")}
                        </Button>
                      </Stack>
                    ) : messagesLoading && sessionId ? (
                      <Stack
                        alignItems="center"
                        justifyContent="center"
                        sx={{ flex: 1, minHeight: 160 }}
                        spacing={1}
                      >
                        <Stack spacing={1} sx={{ width: "min(620px, 100%)" }}>
                          <MessageSkeletons
                            rows={5}
                            label={THREADS_UI.loadingMessages}
                          />
                        </Stack>
                      </Stack>
                    ) : messagesError && shown.length === 0 ? (
                      <Stack
                        alignItems="center"
                        justifyContent="center"
                        sx={{ flex: 1, minHeight: 160, textAlign: "center" }}
                        spacing={1}
                      >
                        <Typography variant="subtitle1" component="p">
                          {THREADS_UI.messagesLoadFailed}
                        </Typography>
                        <Button
                          size="small"
                          variant="outlined"
                          onClick={() => {
                            setMessagesLoading(true)
                            scheduleTick()
                          }}
                        >
                          {THREADS_UI.retry}
                        </Button>
                      </Stack>
                    ) : showWelcome ? (
                      <div className="ob-welcome">
                        <OpenBotMark size={56} className="ob-welcome-logo" />
                        <h2>{tr("Que souhaitez-vous faire ?")}</h2>
                        {model ? (
                          <div className="ob-starter-block">
                            <p>{tr("Choisissez un exemple à personnaliser.")}</p>
                            <div className="ob-starters">
                              {[
                                [
                                  tr("Résumer un texte en 5 points"),
                                  tr("Résume ce texte en cinq points et relève les décisions à prendre : "),
                                ],
                                [
                                  tr("Comparer deux devis en tableau"),
                                  tr("Compare ces deux devis dans un tableau : prix, délais et prestations incluses. Voici les devis : "),
                                ],
                                [
                                  tr("Planifier un projet en 3 étapes"),
                                  tr("Propose un plan en trois étapes pour ce projet, avec un livrable par étape : "),
                                ],
                              ].map(([label, text]) => (
                                <button
                                  key={label}
                                  type="button"
                                  disabled={sending || stopping}
                                  onClick={() => starterRef.current?.(text)}
                                >
                                  {label}
                                  <span aria-hidden="true">↓</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <Button
                            size="small"
                            variant="contained"
                            onClick={() => {
                              workspaceRef.current
                                ?.querySelector<HTMLElement>(
                                  "#ob-composer-model",
                                )
                                ?.focus()
                            }}
                          >
                            {tr("Choisir un modèle")}
                          </Button>
                        )}
                      </div>
                    ) : centerOrb && orb ? (
                      <div className="ob-welcome ob-welcome-sending">
                        <ThinkingIndicator
                          state={orb}
                          size={orbSizePx(chatMobile, false)}
                        />
                        <Typography
                          variant="caption"
                          color="textSecondary"
                          role="status"
                        >
                          {activityLabel}
                        </Typography>
                      </div>
                    ) : (
                      <MediaScopeProvider value={mediaScope}>
                        <div className="ob-chat-log-inner" ref={attachLogInner}>
                          {pageMetaState.hasMore ? (
                            <div ref={topSentinelRef} className="ob-load-older">
                              {olderLoading ? (
                                <MessageSkeletons
                                  rows={3}
                                  label={THREADS_UI.loadingOlder}
                                />
                              ) : olderError ? (
                                <Button
                                  size="small"
                                  variant="outlined"
                                  onClick={() => void loadOlder()}
                                >
                                  {`${THREADS_UI.olderLoadFailed} ${THREADS_UI.retry}`}
                                </Button>
                              ) : (
                                <Button
                                  size="small"
                                  variant="text"
                                  onClick={() => void loadOlder()}
                                >
                                  {THREADS_UI.loadOlder}
                                </Button>
                              )}
                            </div>
                          ) : null}
                          <ChatRenderers thread={sessionId} fr={fr}>
                          <ChatSharing
                            thread={shareThread}
                            commands={shellCommands}
                            open={onOpenPluginPanel}
                          >
                            {timeline.map((row) =>
                              row.kind === "work" ? (
                                <WorkLine
                                  key={row.key}
                                  work={row.work}
                                  lang={councilLang}
                                />
                              ) : (
                                <MessageBubble
                                  dashboardChat={readable.has(row.entry.message.lastMessageId) ? dashboardChat : null}
                                  streaming={activeThreadBusy && row.index === shown.length - 1}
                                  displayOverride={overrides.get(row.entry.message.lastMessageId)}
                                  tourThread={sessionId}
                                  tourFr={fr}
                                  key={bubbleKeys[row.index]}
                                  entry={row.entry}
                                  index={row.index}
                                  bubbleKey={bubbleKeys[row.index] ?? ""}
                                  speechKey={speakingKey}
                                  speechLoading={speechLoadingKey}
                                  lastHandoff={lastHandoff}
                                  held={held && !detachedHold}
                                  lastHandoffOutcome={lastHandoffOutcome}
                                  screenLive={screenLive}
                                  touchScreen={touch}
                                  onTouchScreen={offerTouch ? showTouch : undefined}
                                  screenPath={screenLive ? screen.path : ""}
                                  screenError={touch ? control.error || screenError : screenError}
                                  screenOpened={screenMode !== "closed"}
                                  screenReloadKey={desktopKey}
                                  running={running}
                                  sending={sending}
                                  stopping={stopping}
                                  controlBusy={controlBusy}
                                  renderers={pluginRenderers}
                                  onTakeControl={bubbleActions.takeControl}
                                  onScreenDone={bubbleActions.screenDone}
                                  onReleaseSilent={bubbleActions.releaseSilent}
                                  onScreenLater={bubbleActions.screenLater}
                                  onScreenResume={bubbleActions.screenResume}
                                  onOpenScreen={bubbleActions.openScreen}
                                  onCloseScreen={bubbleActions.closeScreen}
                                  onScreenRetry={bubbleActions.screenRetry}
                                  onStartDesktop={bubbleActions.startDesktop}
                                  onOpenPreview={bubbleActions.openPreview}
                                  onOpenCouncil={bubbleActions.openCouncil}
                                  openedCouncil={
                                    councilMode !== "closed" ? councilName : ""
                                  }
                                  previewLive={showLivePreview({
                                    preview: Boolean(row.entry.message.preview),
                                    isLast: row.index === lastPreview,
                                  })}
                                  previewOpened={previewMode !== "closed"}
                                  previewSrc={previewSrc}
                                  previewError={previewError}
                                  onSpeak={speakText}
                                  onStopSpeak={stopSpeaking}
                                  onSplit={bubbleActions.splitThread}
                                  teachLabel={teachLabel}
                                  onTeach={canTeach ? teachFromChat : undefined}
                                  splitting={
                                    splittingId !== "" &&
                                    splittingId ===
                                      row.entry.message.lastMessageId
                                  }
                                  splitDisabled={
                                    splittingId !== "" || sending || stopping
                                  }
                                />
                              ),
                            )}
                          </ChatSharing>
                          </ChatRenderers>
                          {messagesError ? (
                            <div role="status">
                              {fr ? "Des messages récents peuvent manquer." : "Recent messages may be missing."}
                              <Button size="small" onClick={() => void tick()}>
                                {fr ? THREADS_UI.retry : "Retry"}
                              </Button>
                            </div>
                          ) : null}
                          {sessionId && !openSessionIsSandbox && (
                            <ThreadPlanReceipts key={`${me.id}:${sessionId}`} threadId={sessionId} />
                          )}
                          {sessionId ? (
                            <ThreadQuestionCards
                              pendingRef={questionRef}
                              threadId={sessionId}
                              onOpenThread={selectThread}
                            />
                          ) : null}
                          {queueItems.some(
                            (item) => item.id === queueDeferredId,
                          ) && (
                            <output>
                              {fr
                                ? "Envoi différé : le message reste en file d’attente."
                                : "Send deferred: message remains queued."}
                            </output>
                          )}
                          <QueueDock
                            key={sessionId}
                            interrupting={canStop}
                            items={queueItems}
                            busyId={queueBusyId}
                            lang={fr ? "fr" : "en"}
                            onSendNow={(id) => void sendNowQueued(id)}
                            onRemove={(id) => void removeQueuedMessage(id)}
                            onSaveEdit={saveQueuedEdit}
                          />
                        </div>
                      </MediaScopeProvider>
                    )}
                    {suggestLesson && latestMessage?.info?.role === "assistant" && (
                      <TeachSuggestion
                        account={me.id}
                        sessionId={sessionId}
                        replyId={latestMessage.lastMessageId}
                        fr={fr}
                        onTeach={teachFromChat}
                      />
                    )}
                    {!atBottom && shown.length > 0 ? (
                      <div className="ob-jump-wrap">
                        <button
                          type="button"
                          className="ob-jump-latest"
                          onClick={() => {
                            const el = outputRef.current
                            stickRef.current = true
                            setAtBottom(true)
                            readingModeRef.current = false
                            setReadingMode(false)
                            if (el) el.scrollTop = el.scrollHeight
                          }}
                        >
                          <ChevronDownIcon width={16} height={16} />
                          {tr("Jump to latest")}
                        </button>
                      </div>
                    ) : null}
                    {councilMode === "closed" &&
                    threadCouncilRows.length > 0 ? (
                      <div className="ob-councils-fab-wrap">
                        <div ref={councilFabRef}>
                          <button
                            type="button"
                            className="ob-councils-fab"
                            aria-haspopup="menu"
                            aria-expanded={councilMenuOpen}
                            onClick={() => setCouncilMenuOpen((open) => !open)}
                          >
                            <GroupsIcon width={16} height={16} />
                            {councilLang === "fr" ? "Conseils" : "Councils"} (
                            {threadCouncilRows.length})
                            {councilsRunning > 0 ? (
                              <span
                                className="ob-councils-fab-dot"
                                aria-hidden="true"
                              />
                            ) : null}
                          </button>
                          <Menu
                            open={councilMenuOpen}
                            anchorEl={councilFabRef}
                            placement="top"
                            closeOnScroll={false}
                            onClose={() => setCouncilMenuOpen(false)}
                          >
                            {threadCouncilRows.map((row) => (
                              <ListItemButton
                                key={row.id || row.name}
                                onClick={() => {
                                  setCouncilMenuOpen(false)
                                  bubbleActions.openCouncil(row.name)
                                }}
                              >
                                <ListItemText
                                  primary={row.name}
                                  secondary={
                                    row.members > 0
                                      ? councilLang === "fr"
                                        ? `${row.members} membre${row.members === 1 ? "" : "s"}${row.running > 0 ? ` · ${row.running} actif${row.running === 1 ? "" : "s"}` : ""}`
                                        : `${row.members} member${row.members === 1 ? "" : "s"}${row.running > 0 ? ` · ${row.running} working` : ""}`
                                      : undefined
                                  }
                                />
                              </ListItemButton>
                            ))}
                          </Menu>
                        </div>
                      </div>
                    ) : null}
                    {(screenWaiting || showHoldActions ||
                      (held && holdOrigin === "chat" && !atBottom)) &&
                    screenMode === "closed" ? (
                      <div className="ob-screen-fab-wrap">
                        <button
                          type="button"
                          className="ob-screen-fab"
                          onClick={() => {
                            if (showHoldActions) {
                              bubbleActions.openScreen()
                              return
                            }
                            if (screenWaiting) bubbleActions.screenResume()
                            const el = outputRef.current
                            stickRef.current = true
                            setAtBottom(true)
                            readingModeRef.current = false
                            setReadingMode(false)
                            if (el) el.scrollTop = el.scrollHeight
                          }}
                        >
                          <ComputerIcon width={16} height={16} />
                          {showHoldActions
                            ? (fr ? "Écran en pause · Reprendre" : "Control held · Resume")
                            : held && holdOrigin === "chat"
                            ? THREADS_UI.screenYouDriveShort
                            : THREADS_UI.screenWaitingPill}
                          <span className="ob-councils-fab-dot" />
                        </button>
                        {showHoldActions && <button type="button" className="ob-screen-fab" disabled={controlBusy}
                          onClick={() => void releaseControl(false)}>
                          {fr ? "Rendre en silence" : "Return silently"}
                        </button>}
                      </div>
                    ) : null}
                  </Box>
                  {visibleTurnIssue && (tab === "chat" || chatDocked) ? (
                    <Alert
                      severity={
                        visibleTurnIssue.retryable ? "warning" : "error"
                      }
                      sx={{ flexShrink: 0 }}
                      action={
                        <Stack
                          direction="row"
                          spacing={0.5}
                          alignItems="center"
                        >
                          <Button
                            size="small"
                            variant="outlined"
                            disabled={sending || stopping}
                            onClick={() => void prompt(RESUME_PROMPT)}
                          >
                            {tr("Resume")}
                          </Button>
                          <IconButton
                            size="small"
                            aria-label={tr("Close")}
                            onClick={() => setDismissedTurnId(turnIssueKey)}
                          >
                            <CloseIcon width={18} height={18} />
                          </IconButton>
                        </Stack>
                      }
                    >
                      {visibleTurnIssue.retryable
                        ? tr("Connection dropped mid-reply. OpenBot will retry automatically; you can also resume now.")
                        : tr("Reply failed: {0}", visibleTurnIssue.detail)}
                    </Alert>
                  ) : null}
                  {/* The held screen lives in its handoff card now (ScreenCard);
                      the old takeover block pinned above the composer is gone. */}
                  {/* Full-size orb at the bottom only. In reading mode the
                    same animation lives inside the composer pill (mini
                    orb + status on the field line) — one surface, no
                    separate row or divider competing with it. */}
                  {running &&
                  orb &&
                  !centerOrb &&
                  (!readingMode || orbRowLeaving) ? (
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      className={
                        readingMode
                          ? "ob-orb-row ob-orb-row-leave"
                          : "ob-orb-row"
                      }
                      sx={{
                        px: chatMobile ? 1 : 2,
                        pt: 0.5,
                        flexShrink: 0,
                        alignSelf: "center",
                      }}
                    >
                      {/* Same canvas across the switch: the size prop flips
                          and CSS transitions its box, so the sphere itself
                          shrinks instead of one orb popping out and another
                          popping in. While leaving, the pill's own status
                          owns the live announcement. */}
                      <ThinkingIndicator
                        state={orb}
                        size={orbSizePx(chatMobile, readingMode)}
                      />
                      <Typography
                        variant="caption"
                        color="textSecondary"
                        role={readingMode ? undefined : "status"}
                      >
                        {activityLabel}
                      </Typography>
                    </Stack>
                  ) : null}
                  {sessionId && (
                    <PasswordRequest key={`passwords:${me.id}:${sessionId}`} owner={me.id}
                      fr={fr} sessionId={sessionId} title={screenTitle} subscribe={subscribe} reconnects={reconnects} />
                  )}
                  {sessionId && <PluginDelivery key={me.id+":"+sessionId} fr={fr} sessionId={sessionId} subscribe={subscribe} reconnects={reconnects} />}
                  {sessionId && (
                    <SecretDock
                      key={`secret:${sessionId}`}
                      sessionId={sessionId}
                      subscribe={subscribe}
                      reconnects={reconnects}
                    />
                  )}
                  <Composer
                    pendingRequest={pendingRequest ? {
                      label: pendingRequest.spec.pluginPlan
                        ? fr ? "Voir le plan avant de continuer" : "Review the plan to continue"
                        : fr ? "Répondre à la demande pour continuer" : "Answer the request to continue",
                      focus: focusRequest,
                    } : undefined}
                    dashboardChat={dashboardChat}
                    dashboardComposer={dashboardComposer}
                    quickAction={<>
                      <DashboardButtons slot="chat.toolbar" chat={dashboardChat} />
                      {actionRow}
                    </>}
                    key={composerKey}
                    sessionId={sessionId}
                    draftId={sessionId ? undefined : activeDraftId}
                    initialDraftText={
                      sessionId
                        ? undefined
                        : (activeDraftId
                            ? (draftClient.get(activeDraftId)?.text ?? "")
                            : "")
                    }
                    externalDraftText={
                      sessionId
                        ? undefined
                        : (activeSavedDraft?.text ?? "")
                    }
                    onDraftTextChange={handleDraftTextChange}
                    onDraftTextFlush={handleDraftTextFlush}
                    running={running}
                    sending={sending}
                    reviewing={messageReview.reviewing}
                    stopping={stopping}
                    stopBusy={stopBusy}
                    stopGuarded={stopGuarded}
                    canStop={canStop}
                    context={context}
                    sandboxWaiting={sandboxWaiting}
                    fr={fr}
                    mobile={chatMobile}
                    compact={chatMobile || chatDocked}
                    reading={readingMode}
                    activityOrb={orb}
                    activityLabel={activityLabel}
                    joined={joined}
                    rememberJoined={rememberJoined}
                    onError={setError}
                    onSubmit={submit}
                    onStop={() => void stopThread()}
                    baseSections={baseSections}
                    pluginButtons={pluginButtons}
                    pluginCommands={pluginCommands}
                    pluginValidators={pluginValidators}
                    pluginAccept={pluginAccept}
                    readAloud={readAloud}
                    onToggleReadAloud={toggleReadAloud}
                    sharedDraftRef={draftRef}
                    clearAcceptedRef={clearAcceptedRef}
                    starterRef={starterRef}
                    migrateDraft={migrateDraft}
                    skills={skillList}
                    onEnsureSkills={ensureSkills}
                    packRefs={packRefs}
                    onEnsurePackRefs={ensurePackRefs}
                    projects={projectList}
                    onEnsureProjects={ensureProjects}
                    reports={reportList}
                    onEnsureReports={ensureReports}
                    plugins={pluginMentions}
                    pluginMentionSources={pluginMentionSources}
                    models={models}
                    model={model}
                    onModel={selectModel}
                    effort={effort}
                    effortSaving={effortSaving}
                    onEffort={selectEffort}
                    userId={me.id}
                    modelsError={modelsError}
                    connectAccount={
                      modelsError === "no-accounts" && running ? (
                        <Button
                          variant="contained"
                          onClick={() => setSetupOpen(true)}
                        >
                          {setupLabel}
                        </Button>
                      ) : null
                    }
                    onManageProviders={() => setSetupOpen(true)}
                    onReloadModels={() => loadModels()}
                    deadThreadsRef={deadThreadsRef}
                  />
                </Paper>
              </Dock>
              {/* The side panes travel in one box so the chat can measure
                  what they take (chatColumnWidth). Content-sized like the
                  panes themselves — nothing here ever shrinks — and hidden
                  while empty so a closed pane leaves no gap behind. */}
              <Box
                ref={sidePanesRef}
                sx={{
                  display: sidePaneOpen ? "flex" : "none",
                  flexDirection: "row",
                  gap: 1,
                  flex: "0 0 auto",
                  minHeight: 0,
                }}
              >
                {panes.widths.preview && previewSrc ? (
                  <PreviewPane
                    src={previewSrc}
                    width={panes.widths.preview}
                    paneRef={previewPaneRef}
                    onClose={closePreview}
                    onFullscreen={openPreviewFullscreen}
                    onDrag={onPreviewDrag}
                    power={previewPower}
                    onWake={wakePreview}
                  />
                ) : null}
                {panes.widths.council > 0 ? (
                  <CouncilPane
                    data={councilData}
                    selectedId={councilMemberId}
                    statusOf={councilStatusOf}
                    width={panes.widths.council}
                    maxWidth={panes.limits.council}
                    onResize={(width) => {
                      councilWidthRef.current = width
                      setCouncilWidth(width)
                      sessionStorage.setItem("ob-council-width", String(width))
                    }}
                    maximized={councilMaximized}
                    placeholder={councilPlaceholder}
                    paneRef={councilPaneRef}
                    onClose={closeCouncilPane}
                    onFullscreen={openCouncilFullscreen}
                    onDrag={onCouncilDrag}
                    onSelect={selectCouncilMember}
                    subscribe={subscribe}
                    live={live}
                    reconnects={reconnects}
                    mobile={mobile}
                    councils={councilSwitcherRows}
                    selectedCouncilName={councilName}
                    onSelectCouncil={switchCouncil}
                    onStop={stopCouncil}
                    onStopMember={stopCouncilMember}
                    actionError={councilActionError}
                    onDismissActionError={() => setCouncilActionError("")}
                    lang={councilLang}
                  />
                ) : null}
                {panes.widths.file && fileSrc ? (
                  <FilePreviewPane
                    path={filePath}
                    src={fileSrc}
                    width={panes.widths.file}
                    paneRef={filePaneRef}
                    onClose={closeFilePane}
                    onFullscreen={openFileFullscreen}
                    onDrag={onFileDrag}
                  />
                ) : null}
                {panes.widths.screen ? (
                  <ScreenPane
                    {...teaching}
                    onTouch={offerTouch ? showTouch : undefined}
                    title={screenTitle}
                    path={screen?.sessionId === screenRoot ? screen.path : ""}
                    error={screenError}
                    held={held}
                    reloadKey={desktopKey}
                    controlDisabled={
                      !running || sending || stopping || controlBusy
                    }
                    onToggleControl={toggleStageControl}
                    onReload={() => setDesktopKey((key) => key + 1)}
                    chromeProfiles={chromeProfiles}
                    apps={screenApps}
                    width={panes.widths.screen}
                    paneRef={screenPaneRef}
                    onClose={closeScreenStage}
                    onFullscreen={openScreenFullscreen}
                    onDrag={onScreenDrag}
                  />
                ) : null}
              </Box>
            </Box>
          </Box>
          {previewMode === "overlay" && previewSrc ? (
            <PreviewOverlay
              src={previewSrc}
              onClose={closePreview}
              power={previewPower}
              onWake={wakePreview}
            />
          ) : null}
          {touchOverlay && !lesson ? (
            <Viewer
              key={sessionId}
              {...teaching}
              control={control}
              title={screenTitle}
              disabled={!running || sending || stopping}
              chromeProfiles={chromeProfiles}
              apps={screenApps}
              notify={notifyOnReturn}
              classic={() => viewer.select(false)}
              onClose={closeScreenStage}
            />
          ) : !touch && screenMode === "overlay" && !lesson ? (
            <ScreenOverlay
              {...teaching}
              onTouch={offerTouch ? showTouch : undefined}
              title={screenTitle}
              path={screen?.sessionId === screenRoot ? screen.path : ""}
              error={screenError}
              held={held}
              reloadKey={desktopKey}
              controlDisabled={!running || sending || stopping || controlBusy}
              onToggleControl={toggleStageControl}
              onReload={() => setDesktopKey((key) => key + 1)}
              chromeProfiles={chromeProfiles}
              apps={screenApps}
              onClose={closeScreenStage}
            />
          ) : null}
          {councilMode === "overlay" ? (
            <CouncilOverlay
              data={councilData}
              placeholder={councilPlaceholder}
              selectedId={councilMemberId}
              statusOf={councilStatusOf}
              onClose={closeCouncilPane}
              onSelect={selectCouncilMember}
              subscribe={subscribe}
              live={live}
              reconnects={reconnects}
              mobile={mobile}
              councils={councilSwitcherRows}
              selectedCouncilName={councilName}
              onSelectCouncil={switchCouncil}
              onStop={stopCouncil}
              onStopMember={stopCouncilMember}
              actionError={councilActionError}
              onDismissActionError={() => setCouncilActionError("")}
              lang={councilLang}
            />
          ) : null}
          {fileMode === "overlay" && fileSrc ? (
            <FilePreviewOverlay
              path={filePath}
              src={fileSrc}
              onClose={closeFilePane}
            />
          ) : null}

          {/* Desktop — keep alive while running so VNC state survives tab switches */}
          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              display: tab === "desktop" ? "flex" : "none",
              flexDirection: "column",
              gap: 1,
            }}
          >
            {!running ? (
              <Paper variant="outlined" sx={{ p: 3, textAlign: "center" }}>
                <Typography variant="subtitle1" component="p">
                  {THREADS_UI.screenAsleep}
                </Typography>
                <Typography variant="body2" color="textSecondary">
                  {THREADS_UI.screenAsleepBody}
                </Typography>
              </Paper>
            ) : !sessionId ? (
              <Paper variant="outlined" sx={{ p: 3, textAlign: "center" }}>
                <Typography variant="subtitle1" component="p">
                  {THREADS_UI.noThreadSelected}
                </Typography>
                <Typography variant="body2" color="textSecondary">
                  {THREADS_UI.noThreadSelectedBody}
                </Typography>
              </Paper>
            ) : touch ? (
              tab === "desktop" && (
                <Viewer
                  key={sessionId}
                  {...teaching}
                  title={screenTitle}
                  control={control}
                  disabled={stopping}
                  chromeProfiles={chromeProfiles}
                  apps={screenApps}
                  notify={notifyOnReturn}
                  classic={() => viewer.select(false)}
                />
              )
            ) : (
              <ScreenStage
                {...teaching}
                onTouch={offerTouch ? showTouch : undefined}
                title={screenTitle}
                path={screen?.sessionId === screenRoot ? screen.path : ""}
                error={screenError}
                held={held}
                reloadKey={desktopKey}
                controlDisabled={!running || stopping || controlBusy}
                onToggleControl={() =>
                  void (held ? releaseControl(false) : takeControl())
                }
                onReload={() => setDesktopKey((key) => key + 1)}
                chromeProfiles={tab === "desktop" ? chromeProfiles : undefined}
                apps={screenApps}
              />
            )}
          </Box>

          {/* Projects and Media mount on first use and stay mounted after:
              a hidden view must not load — the vault alone fetched every
              album cover, full size, on each dashboard open. */}
          {/* Projects */}
          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              display: tab === "projects" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            {mountedTabs.has("projects") ? (
              <MemoProjects
                subscribe={subscribe}
                threadBar={threadBar}
                onThreadDock={onThreadDock}
              />
            ) : null}
          </Box>

          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              display: tab === "media" ? "flex" : "none",
              flexDirection: "column",
            }}
          >
            {mountedTabs.has("media") ? (
              <MediaVault
                visible={tab === "media"}
                subscribe={subscribe}
                onOpenChat={() => onTab("chat")}
              />
            ) : null}
          </Box>

          <Drawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            variant="temporary"
            anchor="left"
            width={300}
            ref={drawerPaperRef}
            aria-label={THREADS_UI.desktopOptions}
          >
            <Box
              sx={{
                p: 1.5,
                display: "flex",
                flexDirection: "column",
                gap: 1,
              }}
            >
              <Stack direction="row" spacing={1} alignItems="center">
                <Typography variant="subtitle2" component="h2" sx={{ flex: 1 }}>
                  {THREADS_UI.desktopDrawer}
                </Typography>
                <Chip size="small" color={phaseColor}>
                  {stopping
                    ? tr("mise en veille…")
                    : phase === "starting"
                      ? tr("démarrage…")
                      : phase === "running"
                        ? tr("prêt")
                        : tr("en veille")}
                </Chip>
              </Stack>
              {tab === "chat" && (
                <Button
                  startIcon={<ComputerIcon />}
                  onClick={() => {
                    setDrawerOpen(false)
                    goTab("desktop")
                  }}
                >
                  {tr("Ouvrir le bureau")}
                </Button>
              )}
              {running ? (
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={
                    stopping ? <CircularProgress size={1.2} /> : <PauseIcon />
                  }
                  onClick={() => void sleep()}
                  disabled={stopping}
                  aria-busy={stopping}
                >
                  {stopping ? tr("Mise en veille…") : tr("Mettre en veille")}
                </Button>
              ) : (
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<PlayArrowIcon />}
                  onClick={() => void start()}
                  disabled={phase === "starting"}
                >
                  {THREADS_UI.startDesktopShort}
                </Button>
              )}
              <Divider />
              {running ? (
                <Button
                  size="small"
                  variant="text"
                  startIcon={<AddIcon />}
                  disabled={actionBusy}
                  onClick={() => startBlankThread()}
                >
                  {THREADS_UI.newThread}
                </Button>
              ) : null}
              <Typography variant="caption" color="textSecondary">
                {THREADS_UI.desktopDrawerHint}
              </Typography>
            </Box>
          </Drawer>

          <Menu
            open={Boolean(menuThread)}
            anchorEl={menuAnchor}
            onClose={() => setMenuThread(null)}
          >
            {menuThread ? (
              <>
                <ListItemButton
                  onClick={() => {
                    setRenameTarget(menuThread)
                    setRenameTitle(menuThread.title?.trim() || "")
                    setMenuThread(null)
                  }}
                >
                  <EditIcon />
                  <ListItemText primary={THREADS_UI.rename} />
                </ListItemButton>
                <ListItemButton
                  onClick={() => {
                    setMoveMenuThread(menuThread)
                    setMenuThread(null)
                  }}
                >
                  <FolderIcon />
                  <ListItemText primary={THREADS_UI.moveToFolder} />
                </ListItemButton>
                <ListItemButton
                  disabled={!running || conversationExport.exporting}
                  onClick={() => {
                    setMenuThread(null)
                    conversationExport.choose(menuThread.id, threadTitle(menuThread, tr))
                  }}
                >
                  <DownloadIcon />
                  <ListItemText
                    primary={conversationExport.label}
                    secondary={conversationExport.hint}
                  />
                </ListItemButton>
                <ListItemButton
                  onClick={() => {
                    setNotifyMenuThread(menuThread)
                    setMenuThread(null)
                  }}
                >
                  <NotificationsIcon />
                  <ListItemText
                    primary={THREADS_UI.nativeNotify}
                    secondary={threadNotifyState(threadRule(menuThread.id), fr)}
                  />
                </ListItemButton>
                {!menuThread.parentID &&
                !sandboxBySession.has(menuThread.id) ? (
                  <ListItemButton
                    disabled={phase !== "running"}
                    onClick={() => {
                      setRelayTarget(menuThread)
                      setMenuThread(null)
                    }}
                  >
                    <MicIcon />
                    <ListItemText primary={THREADS_UI.voiceRelay} />
                  </ListItemButton>
                ) : null}
                {(hasSelectableProjects ||
                  Boolean(threadProjectMap[menuThread.id]) ||
                  Boolean(
                    dirs.find((d) => d.id === threadDirMap[menuThread.id])
                      ?.project,
                  )) &&
                !menuThread.parentID &&
                !sandboxBySession.has(menuThread.id)
                  ? (() => {
                      const own = threadProjectMap[menuThread.id]
                      const fromDir = dirs.find(
                        (d) => d.id === threadDirMap[menuThread.id],
                      )?.project
                      const active = own ?? fromDir ?? null
                      const activeIsLocal = active
                        ? active.kind === "local" ||
                          isLocalProjectRef(active.slug)
                        : !hasActiveVikingProjects && localProjects.length > 0
                      return (
                        <ListItemButton
                          onClick={() => {
                            setProjectThread(menuThread)
                            setMenuThread(null)
                          }}
                        >
                          {activeIsLocal ? <ComputerIcon /> : <MemoryIcon />}
                          <ListItemText
                            primary={tr.fr ? "Projet" : "Project"}
                            secondary={
                              active
                                ? `${active.name}${!own && fromDir ? tr.fr ? " (dossier)" : " (folder)" : ""}`
                                : undefined
                            }
                          />
                        </ListItemButton>
                      )
                    })()
                  : null}
                <PlacementButtons slot="thread.contextMenu" plugins={installedPlugins} fr={fr}
                  menuThread={{id: menuThread.id, title: menuThread.title?.trim() || ""}}
                  onClose={() => setMenuThread(null)} />
                {onOpenPluginPanel && threadCommands.length > 0 ? (
                  <Box sx={{ maxHeight: "32vh", overflowY: "auto" }}>
                    {threadCommands.map((cmd) => (
                      <ListItemButton
                        key={cmd.id}
                        onClick={() => {
                          setMenuThread(null)
                          runTarget(cmd.target, menuThread.id, (url, width) => {
                            selectThread(menuThread.id)
                            onOpenPluginPanel(url, width)
                          })
                        }}
                      >
                        <ListItemText
                          primary={cmd.title}
                          secondary={[cmd.target.pluginName, cmd.shortcut]
                            .filter(Boolean)
                            .join(" · ")}
                        />
                      </ListItemButton>
                    ))}
                  </Box>
                ) : null}
                {threadBusy(menuThread.id) ? (
                  <ListItemButton
                    onClick={() => void abortThread(menuThread.id)}
                  >
                    <StopIcon />
                    <ListItemText primary={THREADS_UI.abort} />
                  </ListItemButton>
                ) : null}
                <ListItemButton
                  onClick={() => {
                    setDeleteTargets([menuThread])
                    setMenuThread(null)
                  }}
                >
                  <DeleteIcon />
                  <ListItemText primary={THREADS_UI.delete} />
                </ListItemButton>
              </>
            ) : null}
          </Menu>

          <Menu
            open={Boolean(moveMenuThread)}
            anchorEl={menuAnchor}
            onClose={() => setMoveMenuThread(null)}
          >
            <ListItemButton
              onClick={() => {
                const id = moveMenuThread?.id
                setMoveMenuThread(null)
                if (id) void moveThread(id, null)
              }}
            >
              {moveMenuThread && !threadDirMap[moveMenuThread.id] ? (
                <CheckCircleIcon />
              ) : (
                <span style={{ width: 18, display: "inline-flex" }} />
              )}
              <ListItemText primary={THREADS_UI.noFolder} />
            </ListItemButton>
            {dirs.map((dir) => (
              <ListItemButton
                key={dir.id}
                onClick={() => {
                  setMoveMenuThread(null)
                  void moveThread(moveMenuThread?.id ?? "", dir.id)
                }}
              >
                {moveMenuThread &&
                threadDirMap[moveMenuThread.id] === dir.id ? (
                  <CheckCircleIcon />
                ) : (
                  <span style={{ width: 18, display: "inline-flex" }} />
                )}
                <ListItemText primary={dir.name} />
              </ListItemButton>
            ))}
            {dirs.length === 0 ? (
              <ListItemButton
                disabled
                onClick={() => {
                  setMoveMenuThread(null)
                  threadActions.newFolder()
                }}
              >
                <ListItemText primary={THREADS_UI.noFoldersYet} />
              </ListItemButton>
            ) : null}
          </Menu>

          <Menu
            open={Boolean(notifyMenuThread)}
            anchorEl={menuAnchor}
            onClose={() => setNotifyMenuThread(null)}
          >
            {NOTIFY_RULE_CHOICES.map(([rule, key]) => (
              <ListItemButton
                key={key}
                onClick={() => {
                  const id = notifyMenuThread?.id
                  setNotifyMenuThread(null)
                  if (id) void setThreadNotifyRule(id, rule)
                }}
              >
                {notifyMenuThread && threadRule(notifyMenuThread.id) === rule ? (
                  <CheckIcon />
                ) : (
                  <span style={{ width: 18, display: "inline-flex" }} />
                )}
                <ListItemText
                  primary={THREADS_UI.nativeNotifyChoice[key](fr)}
                  secondary={THREADS_UI.nativeNotifyDetail[key](fr)}
                />
              </ListItemButton>
            ))}
          </Menu>

          <Menu
            open={Boolean(folderMenuDir)}
            anchorEl={menuAnchor}
            onClose={() => setFolderMenuDir(null)}
          >
            {folderMenuDir ? (
              <>
                <ListItemButton
                  onClick={() => {
                    setFolderName(folderMenuDir.name)
                    setFolderProject(folderMenuDir.project?.slug ?? "")
                    setFolderDialog({ mode: "rename", dir: folderMenuDir })
                    setFolderMenuDir(null)
                  }}
                >
                  <EditIcon />
                  <ListItemText
                    primary={
                      hasSelectableProjects || Boolean(folderMenuDir.project)
                        ? tr("Modifier le dossier")
                        : THREADS_UI.renameFolder
                    }
                  />
                </ListItemButton>
                <ListItemButton
                  onClick={() => {
                    setFolderDeleteTarget(folderMenuDir)
                    setFolderMenuDir(null)
                  }}
                >
                  <DeleteIcon />
                  <ListItemText primary={THREADS_UI.deleteFolder} />
                </ListItemButton>
              </>
            ) : null}
          </Menu>

          {conversationExport.target && (
            <AccessibleDialog open uiProtected aria-label={conversationExport.label}
              onClose={conversationExport.close}>
              <DialogTitle>{conversationExport.label}</DialogTitle>
              <DialogContent>
                <strong style={{ overflowWrap: "anywhere" }}>{conversationExport.target.title}</strong>
                <p>{fr
                  ? "Le fichier JSON contient les messages et l’activité des outils. Les instructions système et les souvenirs ajoutés en arrière-plan sont exclus. Relisez les messages avant de les partager."
                  : "The JSON contains messages and tool activity. System instructions and injected memories are excluded. Review messages before sharing."}</p>
                <label>
                  <input type="checkbox" checked={conversationExport.diagnostics}
                    onChange={(e) => conversationExport.setDiagnostics(e.currentTarget.checked)} />{" "}
                  {fr ? "Inclure les résultats et pièces jointes des outils pour le diagnostic"
                    : "Include tool results and attachments for diagnostics"}
                </label>
                <p>{fr
                  ? "Ces données peuvent contenir des mots de passe, des clés ou des fichiers privés."
                  : "These can contain passwords, keys or private files."}</p>
              </DialogContent>
              <DialogActions>
                <Button onClick={conversationExport.close}>{fr ? "Annuler" : "Cancel"}</Button>
                <Button variant="contained" onClick={(event) => {
                  if (event.isTrusted) void conversationExport.downloadConversation()
                }}>
                  {conversationExport.diagnostics
                    ? (fr ? "Télécharger le diagnostic" : "Download diagnostics")
                    : (fr ? "Télécharger les messages" : "Download messages")}
                </Button>
              </DialogActions>
            </AccessibleDialog>
          )}
          <ThreadRelayDialog
            target={
              relayTarget
                ? { id: relayTarget.id, title: threadTitle(relayTarget, tr) }
                : null
            }
            onClose={() => setRelayTarget(null)}
          />

          {projectThread ? (
            <AccessibleDialog
              open
              onClose={() => setProjectThread(null)}
              aria-labelledby={dialogIds.threadProject}
            >
              <DialogTitle id={dialogIds.threadProject}>
                {tr("Projet du fil")}
              </DialogTitle>
              <DialogContent>
                <Typography
                  variant="caption"
                  color="textSecondary"
                  sx={{ display: "block", mb: 1 }}
                >
                  {threadTitle(projectThread, tr)}
                </Typography>
                <Box className="ob-blank-picks ob-thread-settings">
                  <ThreadProjectPicker
                    sessionId={projectThread.id}
                    shared={vikingShared}
                    projects={vikingProjects}
                    localProjects={localProjects}
                    keepWhenEmpty
                    subscribe={subscribe}
                  />
                </Box>
                <Typography variant="body2" sx={{ mt: 1 }}>
                  {tr("Le projet choisi oriente l’agent sur ce fil : un projet local pointe vers son répertoire sur le bureau, tandis qu’un projet d’équipe associe aussi sa mémoire partagée.")}
                </Typography>
              </DialogContent>
              <DialogActions>
                <Button
                  variant="contained"
                  onClick={() => setProjectThread(null)}
                >
                  {tr("Terminé")}
                </Button>
              </DialogActions>
            </AccessibleDialog>
          ) : null}

          {lesson && lesson.sessionId === sessionId && (
            <TeachDialog
              account={me.id}
              demo={lesson}
              sessionId={sessionId}
              fr={fr}
              onClose={() => setLesson(null)}
              onRelease={
                held && !controlBusy ? () => releaseControl(false) : undefined
              }
              onRun={
                canTeach && !held
                  ? (text) => submit(text, [], true)
                  : undefined
              }
            />
          )}
          {messageReview.dialog}
          {setupOpen && (
            <AccessibleDialog
              open
              aria-label={setupLabel}
              onClose={() => setSetupOpen(false)}
            >
              <DialogTitle>{setupLabel}</DialogTitle>
              <DialogContent>
                <Providers
                  language={me.language}
                  onPick={(key) => {
                    selectModel(key)
                    setSetupOpen(false)
                    loadModels()
                  }}
                />
              </DialogContent>
              <DialogActions>
                <Button onClick={() => setSetupOpen(false)}>
                  {me.language === "fr" ? "Fermer" : "Close"}
                </Button>
              </DialogActions>
            </AccessibleDialog>
          )}
          {renameTarget ? (
            <AccessibleDialog
              open
              onClose={() => setRenameTarget(null)}
              aria-labelledby={dialogIds.renameThread}
            >
              <DialogTitle id={dialogIds.renameThread}>
                {THREADS_UI.renameTitle}
              </DialogTitle>
              <DialogContent>
                <TextField
                  label={THREADS_UI.titleLabel}
                  value={renameTitle}
                  autoFocus
                  sx={{ width: "100%", mt: 1 }}
                  disabled={actionBusy}
                  onChange={(event) =>
                    setRenameTitle(event.currentTarget.value)
                  }
                  onKeyDown={(event: React.KeyboardEvent) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void saveRename()
                    }
                  }}
                />
              </DialogContent>
              <DialogActions>
                <Button variant="text" onClick={() => setRenameTarget(null)}>
                  {tr("Cancel")}
                </Button>
                <Button
                  variant="contained"
                  disabled={actionBusy || !renameTitle.trim()}
                  onClick={() => void saveRename()}
                >
                  {tr("Save")}
                </Button>
              </DialogActions>
            </AccessibleDialog>
          ) : null}

          {folderDialog ? (
            <AccessibleDialog
              open
              onClose={() => setFolderDialog(null)}
              aria-labelledby={dialogIds.folder}
            >
              <DialogTitle id={dialogIds.folder}>
                {folderDialog.mode === "create"
                  ? THREADS_UI.newFolderTitle
                  : hasSelectableProjects || Boolean(folderDialog.dir?.project)
                    ? tr("Modifier le dossier")
                    : THREADS_UI.renameFolderTitle}
              </DialogTitle>
              <DialogContent>
                <Typography
                  variant="body2"
                  color="textSecondary"
                  sx={{ mb: 1 }}
                >
                  {THREADS_UI.folderHint}
                </Typography>
                <TextField
                  label={THREADS_UI.folderNameLabel}
                  value={folderName}
                  autoFocus
                  sx={{ width: "100%" }}
                  disabled={actionBusy}
                  onChange={(event) => setFolderName(event.currentTarget.value)}
                  onKeyDown={(event: React.KeyboardEvent) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void saveFolder()
                    }
                  }}
                />
                {hasSelectableProjects ||
                Boolean(folderProject) ||
                Boolean(folderDialog.dir?.project) ? (
                  <>
                    <Box
                      className="ob-blank-picks ob-thread-settings"
                      sx={{ mt: 1, mb: 0.75 }}
                    >
                      <ThreadProjectPicker
                        shared={vikingShared}
                        projects={vikingProjects}
                        localProjects={localProjects}
                        draftValue={folderProject}
                        draftFallbackName={folderDialog.dir?.project?.name}
                        onDraftChange={setFolderProject}
                        emptyLabel={tr("Aucun projet")}
                        keepWhenEmpty={Boolean(folderDialog.dir?.project)}
                        disabled={actionBusy}
                        subscribe={subscribe}
                      />
                    </Box>
                    <Typography
                      variant="caption"
                      color="textSecondary"
                      sx={{ display: "block" }}
                    >
                      {tr("Les conversations placées dans ce dossier héritent automatiquement de ce projet.")}
                    </Typography>
                  </>
                ) : null}
              </DialogContent>
              <DialogActions>
                <Button variant="text" onClick={() => setFolderDialog(null)}>
                  {STATES.cancel}
                </Button>
                <Button
                  variant="contained"
                  disabled={actionBusy || !folderName.trim()}
                  onClick={() => void saveFolder()}
                >
                  {folderDialog.mode === "create"
                    ? THREADS_UI.create
                    : STATES.save}
                </Button>
              </DialogActions>
            </AccessibleDialog>
          ) : null}

          {folderDeleteTarget ? (
            <AccessibleDialog
              open
              onClose={() => setFolderDeleteTarget(null)}
              aria-labelledby={dialogIds.folderDelete}
            >
              <DialogTitle id={dialogIds.folderDelete}>
                {THREADS_UI.folderDeleteTitle(folderDeleteTarget.name)}
              </DialogTitle>
              <DialogContent>
                <Typography variant="body2">
                  {THREADS_UI.folderDeleteBody}
                </Typography>
              </DialogContent>
              <DialogActions>
                <Button
                  variant="text"
                  onClick={() => setFolderDeleteTarget(null)}
                >
                  {STATES.cancel}
                </Button>
                <Button
                  color="error"
                  variant="contained"
                  disabled={actionBusy}
                  startIcon={<DeleteIcon />}
                  onClick={() => void removeFolder()}
                >
                  {THREADS_UI.deleteFolder}
                </Button>
              </DialogActions>
            </AccessibleDialog>
          ) : null}
        </Stack>
      </FilePreviewContext.Provider>
    </ProjectRefsContext.Provider>
  )
}
