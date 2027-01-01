import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { ThreadQuestionCards, useQuestions } from "./AgentQuestions"
import { reconcileScrollAfterResize } from "./chat-controls"
import { ChatMarkdown } from "./chat-markdown"
import {
  applyMessageDelta,
  type ChatMessage,
  createStreamingTranscript,
  eventTouchesSession,
  nearBottom,
  type StreamEvent,
  type TranscriptEntry,
  visibleMessages,
} from "./chat-view"
import { useConversations } from "./conversations"
import { isNarrowPane, useElementWidth } from "./hooks"
import {
  CheckCircleIcon,
  ChevronDownIcon,
  CloseIcon,
  ContentCopyIcon,
  FullscreenExitIcon,
  FullscreenIcon,
  GroupsIcon,
  StopIcon,
} from "./icons"
import { createLatestGuard } from "./latest-guard"
import { MediaImage } from "./MediaDownload"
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
import { clampPreviewWidth } from "./PreviewView"
import { PARAM_COUNCIL, PARAM_MEMBER } from "./routes"
import { minPaneWidth } from "./side-panes"
import Stack from "./stack"
import { councilReceipt, WorkLine } from "./thread-timeline"
import { formatWhen } from "./time"
import { type TimelineRow, timelineRows } from "./timeline"

export type CouncilLang = "en" | "fr"

export type CouncilMemberInfo = {
  sessionId: string
  role: string
  briefAt?: number
  title: string
  createdAt: number
  // Creation picks (optional so an older control plane still renders).
  persona?: string
  model?: string
  effort?: string
}

// A task-tool subagent (opencode child session) of one of the members,
// derived by the control plane from the live session list. Optional so an
// older control plane without the field still renders.
export type CouncilSubagentInfo = {
  sessionId: string
  parentId: string
  title: string
  createdAt: number
}

export type CouncilData = {
  id: string
  name: string
  createdAt: number
  members: CouncilMemberInfo[]
  subagents?: CouncilSubagentInfo[]
}

/** One switchable council group, as the viewer header needs it. */
export type CouncilGroupOption = {
  name: string
  members: number
  running: number
  waiting?: number
}

export function councilStrings(lang: CouncilLang) {
  if (lang === "fr") {
    return {
      councilPrefix: "Conseil",
      councilsLabel: "Conseils",
      subagentsLabel: "Sous-agents",
      subagentTag: "Sous-agent",
      subagentOf: (parent: string) => `Sous-agent de ${parent}`,
      jumpToParent: (parent: string) => `Voir le parent : ${parent}`,
      membersCount: (count: number) =>
        count === 1 ? "1 membre" : `${count} membres`,
      workingCount: (count: number) =>
        count === 1 ? "1 actif" : `${count} actifs`,
      waitingCount: (count: number) =>
        count === 1 ? "1 en attente" : `${count} en attente`,
      statusWorking: "En cours",
      statusIdle: "Inactif",
      statusWaiting: "En attente de votre réponse",
      statusWaitingShort: "En attente",
      stopCouncil: "Arrêter le conseil",
      stopCompact: "Arrêter",
      confirmStopCouncil: "Confirmer ?",
      confirmStopCouncilAria: (count: number) =>
        `Confirmer l’arrêt de ${count} ${count === 1 ? "tour en cours" : "tours en cours"}`,
      stopCouncilTip: (count: number) =>
        `Interrompre ${count} ${count === 1 ? "membre actif" : "membres actifs"} (les messages sont conservés)`,
      stopping: "Arrêt…",
      stopMember: "Arrêter",
      stopMemberTip: (name: string) => `Interrompre ${name}`,
      fullscreen: "Plein écran",
      restore: "Restaurer",
      close: "Fermer",
      dismissError: "Fermer l’alerte",
      resizeCouncil: "Redimensionner le panneau du conseil",
      rosterAria: "Membres du conseil",
      groupsAria: "Groupes du conseil",
      noMembers: "Aucun membre dans ce conseil.",
      selectMember: "Sélectionnez un membre pour voir son activité.",
      loadingMessages: "Chargement des messages…",
      loadingOlder: "Chargement des messages plus anciens…",
      loadOlder: "Charger les messages plus anciens",
      olderLoadFailed: "Impossible de charger les messages plus anciens.",
      loadFailed: "Impossible de charger le fil de ce membre.",
      retry: "Réessayer",
      noMessagesTitle: "Aucun message pour l’instant",
      noMessagesBody:
        "Les échanges et les outils de ce membre apparaîtront ici en direct.",
      neverStartedTitle: "Jamais démarré",
      neverStartedBody:
        "Ce membre n’a reçu aucune consigne. Demandez à l’assistant principal de lui envoyer sa consigne ou de le relancer.",
      jumpToLatest: "Aller au plus récent",
      copyMessage: "Copier le message",
      copiedMessage: "Copié",
      briefLabel: "Consigne",
      coordinatorLabel: "Coordinateur",
      councilGroupTip: (
        name: string,
        members: number,
        running: number,
        waiting = 0,
      ) =>
        `${name} — ${members === 1 ? "1 membre" : `${members} membres`}${waiting > 0 ? `, ${waiting} en attente` : ""}${running > 0 ? `, ${running === 1 ? "1 actif" : `${running} actifs`}` : ""}`,
    } as const
  }
  return {
    councilPrefix: "Council",
    councilsLabel: "Councils",
    subagentsLabel: "Subagents",
    subagentTag: "Subagent",
    subagentOf: (parent: string) => `Subagent of ${parent}`,
    jumpToParent: (parent: string) => `Jump to parent: ${parent}`,
    membersCount: (count: number) =>
      count === 1 ? "1 member" : `${count} members`,
    workingCount: (count: number) => `${count} working`,
    waitingCount: (count: number) => `${count} waiting`,
    statusWorking: "Working",
    statusIdle: "Idle",
    statusWaiting: "Waiting for your reply",
    statusWaitingShort: "Waiting",
    stopCouncil: "Stop council",
    stopCompact: "Stop",
    confirmStopCouncil: "Confirm?",
    confirmStopCouncilAria: (count: number) =>
      `Confirm stopping ${count} running ${count === 1 ? "turn" : "turns"}`,
    stopCouncilTip: (count: number) =>
      `Cancel ${count} running ${count === 1 ? "member" : "members"} (transcripts are kept)`,
    stopping: "Stopping…",
    stopMember: "Stop",
    stopMemberTip: (name: string) => `Stop ${name}`,
    fullscreen: "Full screen",
    restore: "Restore",
    close: "Close",
    dismissError: "Dismiss alert",
    resizeCouncil: "Resize council",
    rosterAria: "Council members",
    groupsAria: "Council groups",
    noMembers: "No members in this council.",
    selectMember: "Select a member to see what it is doing.",
    loadingMessages: "Loading messages…",
    loadingOlder: "Loading older messages…",
    loadOlder: "Load older messages",
    olderLoadFailed: "Could not load older messages.",
    loadFailed: "Could not load this member's thread.",
    retry: "Retry",
    noMessagesTitle: "No messages yet",
    noMessagesBody:
      "This member's replies and tool steps will appear here live.",
    neverStartedTitle: "Never started",
    neverStartedBody:
      "No brief was sent to this member. Ask the main assistant to send its brief or relaunch it.",
    jumpToLatest: "Jump to latest",
    copyMessage: "Copy message",
    copiedMessage: "Copied",
    briefLabel: "Brief",
    coordinatorLabel: "Coordinator",
    councilGroupTip: (
      name: string,
      members: number,
      running: number,
      waiting = 0,
    ) =>
      `${name} — ${members} member${members === 1 ? "" : "s"}${waiting > 0 ? `, ${waiting} waiting` : ""}${running > 0 ? `, ${running} working` : ""}`,
  } as const
}

export function councilRunning(status: { type?: string } | undefined): boolean {
  return Boolean(status && status.type !== "idle")
}

function memberLabel(member: CouncilMemberInfo): string {
  const title = member.title.replace(/^worker:/, "").trim()
  const role = member.role.trim()
  return title || role || member.sessionId.slice(0, 12)
}

/**
 * Secondary rail line: the role (when the title already carries the label
 * slot) plus the member's creation picks — persona, model, effort — so the
 * user sees exactly how each member of the team was configured.
 */
export function memberMetaText(member: CouncilMemberInfo): string {
  const parts: string[] = []
  if (member.title.trim() && member.role.trim()) parts.push(member.role.trim())
  if (member.persona?.trim()) parts.push(member.persona.trim())
  if (member.model?.trim()) parts.push(member.model.trim())
  if (member.effort?.trim()) parts.push(`effort: ${member.effort.trim()}`)
  return parts.join(" · ")
}

function subagentLabel(sub: CouncilSubagentInfo): string {
  const title = sub.title.replace(/^worker:/, "").trim()
  return title || sub.sessionId.slice(0, 12)
}

function CouncilDot({
  live,
  sessionId,
  waiting: waitingProp = false,
  selected = false,
  decorative = false,
  lang,
}: {
  live: boolean
  /** The member or subagent this dot names: one that asked the user waits in amber. */
  sessionId?: string
  /** Explicit waiting flag (e.g. a council group chip with pending questions). */
  waiting?: boolean
  /** High-contrast fill when sitting inside a primary-blue selected button. */
  selected?: boolean
  /** Hide from assistive tech when a sibling badge already states the status. */
  decorative?: boolean
  lang?: CouncilLang
}) {
  const questions = useQuestions()
  const resolvedLang = lang ?? questions.lang
  const t = councilStrings(resolvedLang)
  const waiting =
    waitingProp ||
    questions.pending.some(
      (q) =>
        q.source !== "display" &&
        sessionId !== undefined &&
        q.threadId === sessionId,
    )
  const selectedClass = selected ? " ob-council-dot-selected" : ""
  const kindClass = waiting
    ? "ob-council-dot-waiting"
    : live
      ? "ob-council-dot-live"
      : "ob-council-dot-idle"
  if (decorative || (!waiting && !live)) {
    return (
      <span
        aria-hidden="true"
        className={`ob-council-dot ${kindClass}${selectedClass}`}
      />
    )
  }
  return (
    <span
      role="img"
      aria-label={waiting ? t.statusWaiting : t.statusWorking}
      className="ob-council-dot-wrap"
    >
      <span className={`ob-council-dot ${kindClass}${selectedClass}`} />
    </span>
  )
}

/**
 * Session ids of the council's running members and subagents, members
 * first — the stop button's abort targets.
 */
export function councilRunningIds(
  data: CouncilData,
  statusOf: (sessionId: string) => { type?: string } | undefined,
): string[] {
  return [...data.members, ...(data.subagents ?? [])]
    .filter((member) => councilRunning(statusOf(member.sessionId)))
    .map((member) => member.sessionId)
}

/**
 * Header stop for the whole council: aborts every running member (and
 * subagent) through the caller's `onStop`. Two-click armed confirmation
 * prevents accidental aborts right beside Full screen / Close; sessions
 * and transcripts survive. Uses document-level Escape / outside-pointer
 * listeners while armed so Safari & touch devices disarm reliably too.
 */
function CouncilStopButton({
  runningCount,
  onStop,
  compact = false,
  lang = "en",
}: {
  runningCount: number
  onStop: () => Promise<void>
  compact?: boolean
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const [stopping, setStopping] = useState(false)
  const [armed, setArmed] = useState(false)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const stoppingRef = useRef(false)
  const mountedRef = useRef(true)
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearArm = useCallback(() => {
    if (armTimer.current !== null) {
      clearTimeout(armTimer.current)
      armTimer.current = null
    }
    setArmed(false)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (armTimer.current !== null) {
        clearTimeout(armTimer.current)
        armTimer.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (runningCount === 0) clearArm()
  }, [runningCount, clearArm])

  // Document-level disarm while armed: works even on iOS/macOS Safari where
  // clicking a <button> does not move keyboard focus onto it.
  useEffect(() => {
    if (!armed) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      clearArm()
    }
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && buttonRef.current?.contains(target)) return
      clearArm()
    }
    document.addEventListener("keydown", onKey, true)
    document.addEventListener("pointerdown", onPointer, true)
    return () => {
      document.removeEventListener("keydown", onKey, true)
      document.removeEventListener("pointerdown", onPointer, true)
    }
  }, [armed, clearArm])

  if (runningCount === 0) return null
  const label = stopping
    ? t.stopping
    : armed
      ? t.confirmStopCouncil
      : compact
        ? t.stopCompact
        : t.stopCouncil
  return (
    <>
      <Button
        ref={buttonRef}
        size="small"
        variant={armed ? "contained" : "outlined"}
        color="error"
        startIcon={<StopIcon width={14} height={14} />}
        disabled={stopping}
        title={t.stopCouncilTip(runningCount)}
        aria-label={
          armed ? t.confirmStopCouncilAria(runningCount) : t.stopCouncil
        }
        onBlur={() => {
          if (armed) clearArm()
        }}
        onClick={() => {
          if (stoppingRef.current) return
          if (!armed) {
            setArmed(true)
            if (armTimer.current !== null) clearTimeout(armTimer.current)
            armTimer.current = setTimeout(() => {
              armTimer.current = null
              setArmed(false)
            }, 4000)
            return
          }
          clearArm()
          stoppingRef.current = true
          setStopping(true)
          void onStop().finally(() => {
            stoppingRef.current = false
            if (mountedRef.current) setStopping(false)
          })
        }}
      >
        {label}
      </Button>
      <span className="ob-sr-only" aria-live="polite">
        {armed ? t.confirmStopCouncilAria(runningCount) : ""}
      </span>
    </>
  )
}

function MemberStopButton({
  sessionId,
  label,
  onStopMember,
  lang = "en",
}: {
  sessionId: string
  label: string
  onStopMember: (sessionId: string) => Promise<void>
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const [stopping, setStopping] = useState(false)
  const activeReqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  return (
    <Button
      size="small"
      variant="outlined"
      color="error"
      startIcon={<StopIcon width={13} height={13} />}
      disabled={stopping}
      title={t.stopMemberTip(label)}
      aria-label={t.stopMemberTip(label)}
      sx={{ flexShrink: 0, textTransform: "none", py: 0.25, px: 1 }}
      onClick={() => {
        if (activeReqRef.current !== 0) return
        const req = Date.now() + Math.random()
        activeReqRef.current = req
        setStopping(true)
        void onStopMember(sessionId).finally(() => {
          if (activeReqRef.current === req) {
            activeReqRef.current = 0
            if (mountedRef.current) setStopping(false)
          }
        })
      }}
    >
      {stopping ? t.stopping : t.stopMember}
    </Button>
  )
}

function CouncilHeader({
  councilKey,
  name,
  data,
  runningCount,
  waitingCount,
  onStop,
  compactStop = false,
  maximized,
  onFullscreen,
  onClose,
  lang = "en",
  isPane,
}: {
  councilKey: string
  name: string
  data: CouncilData | null
  runningCount: number
  waitingCount: number
  onStop?: () => Promise<void>
  compactStop?: boolean
  maximized?: boolean
  onFullscreen?: () => void
  onClose: () => void
  lang?: CouncilLang
  isPane: boolean
}) {
  const t = councilStrings(lang)
  const heading = name ? `${t.councilPrefix} ${name}` : t.councilPrefix
  const memberCount = data?.members.length ?? 0
  return (
    <div
      className={
        isPane ? "ob-preview-bar ob-council-header" : "ob-council-header"
      }
    >
      <div className="ob-council-title-group">
        <GroupsIcon width={16} height={16} className="ob-council-title-icon" />
        <span className="ob-council-title" title={heading}>
          {heading}
        </span>
        {waitingCount > 0 ? (
          <span className="ob-council-badge ob-council-badge-waiting">
            <span
              className="ob-council-dot ob-council-dot-waiting"
              aria-hidden="true"
            />
            {t.waitingCount(waitingCount)}
          </span>
        ) : runningCount > 0 ? (
          <span className="ob-council-badge ob-council-badge-live">
            <span
              className="ob-council-dot ob-council-dot-live"
              aria-hidden="true"
            />
            {t.workingCount(runningCount)}
          </span>
        ) : memberCount > 0 ? (
          <span className="ob-council-badge">
            {t.membersCount(memberCount)}
          </span>
        ) : null}
      </div>
      <div className="ob-council-actions">
        {onStop ? (
          <CouncilStopButton
            key={councilKey}
            runningCount={runningCount}
            onStop={onStop}
            compact={compactStop}
            lang={lang}
          />
        ) : null}
        {onFullscreen ? (
          <IconButton
            size="small"
            title={maximized ? t.restore : t.fullscreen}
            aria-label={maximized ? t.restore : t.fullscreen}
            onClick={onFullscreen}
          >
            {maximized ? (
              <FullscreenExitIcon width={18} height={18} />
            ) : (
              <FullscreenIcon width={18} height={18} />
            )}
          </IconButton>
        ) : null}
        <IconButton
          size="small"
          title={t.close}
          aria-label={t.close}
          onClick={onClose}
        >
          <CloseIcon width={18} height={18} />
        </IconButton>
      </div>
    </div>
  )
}

function CouncilActionAlert({
  error,
  onDismiss,
  lang = "en",
}: {
  error?: string
  onDismiss?: () => void
  lang?: CouncilLang
}) {
  if (!error) return null
  const t = councilStrings(lang)
  return (
    <div className="ob-council-alert" role="alert">
      <span className="ob-council-alert-text">{error}</span>
      {onDismiss ? (
        <IconButton
          size="small"
          title={t.dismissError}
          aria-label={t.dismissError}
          onClick={onDismiss}
        >
          <CloseIcon width={15} height={15} />
        </IconButton>
      ) : null}
    </div>
  )
}

// One transcript bubble, same DOM as the main thread's MessageBubble
// (Workspace): ob-msg wrapper, CSS-only bubble surface, attached images,
// and the quiet meta row underneath (time · copy). The main bubble's
// thread-bound extras — screen handoff, preview embed, read-aloud, send
// marks, plugin cards — stay out: they act on the open dashboard
// thread, not on a member's worker session.
const CouncilBubble = memo(function CouncilBubble({
  entry,
  isFirstUser = false,
  lang = "en",
  workLang,
}: {
  entry: TranscriptEntry
  isFirstUser?: boolean
  lang?: CouncilLang
  workLang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const message = entry.message
  const mine = message.info?.role === "user"
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    },
    [],
  )
  if (mine && !message.images.length) {
    const receipt = councilReceipt(message.text, workLang ?? lang)
    if (receipt) return receipt
  }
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
    // Plain title, not the main bubble's Tip: the tooltip portals, and
    // this read-only transcript is also server-rendered in tests.
    <IconButton
      size="small"
      title={copied ? t.copiedMessage : t.copyMessage}
      aria-label={copied ? t.copiedMessage : t.copyMessage}
      onClick={copyMessage}
    >
      {copied ? (
        <CheckCircleIcon
          width={15}
          height={15}
          style={{ color: "var(--ob-success)" }}
        />
      ) : (
        <ContentCopyIcon width={15} height={15} />
      )}
    </IconButton>
  ) : null
  const timeMark = message.sentAt ? (
    <time
      className="ob-bubble-time"
      dateTime={new Date(message.sentAt).toISOString()}
    >
      {formatWhen(message.sentAt, lang === "fr" ? "fr-CA" : "en-CA")}
    </time>
  ) : null
  return (
    <div className={`ob-msg ${mine ? "ob-msg-user" : "ob-msg-assistant"}`}>
      {mine ? (
        <span className="ob-council-brief-label">
          {isFirstUser ? t.briefLabel : t.coordinatorLabel}
        </span>
      ) : null}
      <Box
        className={`ob-bubble ${mine ? "ob-bubble-user" : "ob-bubble-assistant"}`}
      >
        <div className="ob-md">
          {message.dashboardReply
            ? <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{message.text}</div>
            : message.text.trim() ? <ChatMarkdown text={message.text} /> : null}
          {message.images.map((src) => (
            <MediaImage key={src} src={src} />
          ))}
        </div>
      </Box>
      {mine ? (
        <div className="ob-msg-meta ob-msg-meta-user">
          {timeMark}
          {copyButton}
        </div>
      ) : copyButton || timeMark ? (
        <div className="ob-msg-meta">
          {copyButton}
          {timeMark}
        </div>
      ) : null}
    </div>
  )
})

// The main thread's derived rows for one member: burst-merged bubbles
// (transcriptBubbles, no receipts on a read-only transcript) interleaved
// with one WorkLine per assistant turn — the tool calls a member made,
// previously invisible here. `startUserCount` anchors the lazily loaded
// window exactly like the main log.
function useCouncilTimelineRows(
  messages: ChatMessage[],
  startUserCount: number,
  running: boolean,
  lang: CouncilLang = "en",
): TimelineRow[] {
  const project = useMemo(() => createStreamingTranscript(lang), [lang])
  const entries = useMemo(
    () => project(messages, [], undefined, startUserCount),
    [project, messages, startUserCount],
  )
  return useMemo(
    () => timelineRows(entries, messages, { live: running }),
    [entries, messages, running],
  )
}

const CouncilRows = memo(function CouncilRows({
  rows,
  startUserCount = 0,
  lang,
}: {
  rows: TimelineRow[]
  startUserCount?: number
  lang?: CouncilLang
}) {
  let seenUser = startUserCount
  return (
    <>
      {rows.map((row) => {
        if (row.kind === "work") {
          return <WorkLine key={row.key} work={row.work} lang={lang} />
        }
        const isUser = row.entry.message.info?.role === "user"
        const isFirstUser = isUser && seenUser === 0
        if (isUser) seenUser += 1
        return (
          <CouncilBubble
            key={row.entry.message.info?.id ?? `bubble-${row.index}`}
            entry={row.entry}
            isFirstUser={isFirstUser}
            lang={lang ?? "en"}
            workLang={lang}
          />
        )
      })}
    </>
  )
})

/** A member transcript rendered exactly like the main message thread. */
export function CouncilTimeline({
  messages,
  startUserCount,
  running = false,
  lang,
}: {
  messages: ChatMessage[]
  startUserCount: number
  running?: boolean
  lang?: CouncilLang
}) {
  const rows = useCouncilTimelineRows(messages, startUserCount, running, lang)
  return (
    <CouncilRows rows={rows} startUserCount={startUserCount} lang={lang} />
  )
}

const STALLED_AFTER_MS = 600_000

// Read-only transcript of one council member: the main thread's timeline
// UI (burst-merged bubbles + per-turn work rows with the tool calls),
// fed by the same message route the dashboard polls, live-updated from
// the shared event stream. `running` is the member's own busy state —
// it marks the last turn's work row as still in progress.
function MemberTranscript({
  sessionId,
  subscribe,
  live,
  reconnects,
  running,
  briefAt,
  lang = "en",
}: {
  briefAt?: number
  sessionId: string
  subscribe: (listener: (event: StreamEvent) => void) => () => void
  live: boolean
  /** Stream reconnects since mount (see useEventStream): each one re-syncs. */
  reconnects: number
  running: boolean
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const conversations = useConversations()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const messagesRef = useRef<ChatMessage[]>([])
  // Lazy history like the main chat: newest page first, older pages
  // prepended on scroll, meta describes where the window starts.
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
  const prependScrollRef = useRef<{ height: number; top: number } | null>(null)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  // Stick-to-bottom like the main chat: pin on new content only while the
  // reader is at the bottom, so scrolling up to read history survives
  // streaming deltas and debounced refetches.
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  // Guard: a load for the previous member must not paint after the switch —
  // same race as the main chat's tick.
  const sessionIdRef = useRef(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  const loadGuard = useRef(createLatestGuard())

  const load = useCallback(async () => {
    const id = sessionId
    const seq = loadGuard.current.begin()
    const isCurrent = () =>
      loadGuard.current.isCurrent(seq) && sessionIdRef.current === id
    try {
      await conversations.refresh(
        id,
        () => Math.max(MESSAGE_PAGE_SIZE, messagesRef.current.length),
        (page) => {
          if (!isCurrent()) return
          const merged = mergeTailPage(messagesRef.current, page)
          messagesRef.current = merged.messages
          setMessages(merged.messages)
          applyPageMeta(merged.keptPrefix ? pageMetaRef.current : pageMeta(page))
          setLoading(false)
          setLoadError(false)
        },
      )
    } catch {
      if (!isCurrent()) return
      if (!messagesRef.current.length) setLoadError(true)
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [sessionId, applyPageMeta, conversations])

  useEffect(() => {
    messagesRef.current = []
    setMessages([])
    setLoading(true)
    setLoadError(false)
    applyPageMeta(EMPTY_PAGE_META)
    olderGuard.current.begin()
    olderLoadingRef.current = false
    setOlderLoading(false)
    setOlderError(false)
    prependScrollRef.current = null
    void load()
  }, [load, applyPageMeta])

  // Schedule a single wake-up when a briefless member crosses the stalled
  // threshold while open, so the empty state transitions live.
  useEffect(() => {
    if (!briefAt || !live || running || loading || loadError || messages.length)
      return
    const remaining = briefAt + STALLED_AFTER_MS - Date.now()
    if (remaining <= 0) {
      setNowTick(Date.now())
      return
    }
    const timer = setTimeout(() => setNowTick(Date.now()), remaining + 50)
    return () => clearTimeout(timer)
  }, [briefAt, live, running, loading, loadError, messages.length])

  // Pull one older page in front of the window (see Workspace.loadOlder):
  // tool-only pages render nothing, so the walk continues, bounded,
  // until a visible bubble lands.
  const loadOlder = useCallback(async () => {
    const id = sessionId
    if (olderLoadingRef.current) return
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
        const el = scrollRef.current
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
        setMessages(nextWindow)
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
  }, [sessionId, applyPageMeta, conversations])

  // biome-ignore lint/correctness/useExhaustiveDependencies: messages.length and loading re-observe once the sentinel node (re)mounts
  useEffect(() => {
    const node = topSentinelRef.current
    const root = scrollRef.current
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
  }, [loadOlder, pageMetaState.hasMore, olderError, messages.length, loading])

  // Keep the reader's place when an older page prepends above them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: messages is the trigger — the effect only reads refs and the DOM
  useLayoutEffect(() => {
    const pending = prependScrollRef.current
    if (!pending) return
    prependScrollRef.current = null
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = pending.top + (el.scrollHeight - pending.height)
  }, [messages])

  useEffect(() => {
    if (!live) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const refetch = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void load(), 300)
    }
    const unsubscribe = subscribe((event) => {
      const type = event.type ?? ""
      if (
        (type === "message.updated" ||
          type === "message.part.updated" ||
          type === "message.part.removed") &&
        eventTouchesSession(event, sessionId)
      ) {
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
          setMessages(next)
        } else if (!next) {
          refetch()
        }
        return
      }
      if (
        (type === "message.removed" || type === "session.idle") &&
        eventTouchesSession(event, sessionId)
      ) {
        refetch()
      }
    })
    return () => {
      unsubscribe()
      if (timer) clearTimeout(timer)
    }
  }, [subscribe, live, sessionId, load])

  // Catch up after either socket/upstream reconnection or a suspended tab.
  useEffect(() => {
    if (reconnects) void load()
    const resync = () => {
      if (!document.hidden) void load()
    }
    document.addEventListener("visibilitychange", resync)
    window.addEventListener("online", resync)
    const timer = !live ? setInterval(resync, 30_000) : undefined
    return () => {
      document.removeEventListener("visibilitychange", resync)
      window.removeEventListener("online", resync)
      clearInterval(timer)
    }
  }, [live, reconnects, load])

  useEffect(() => {
    if (loading) return
    observerRef.current?.disconnect()
    observerRef.current = null
    const node = innerRef.current
    const el = scrollRef.current
    if (!node || !el || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      const currentEl = scrollRef.current
      if (!currentEl) return
      const next = reconcileScrollAfterResize({
        scrollHeight: currentEl.scrollHeight,
        scrollTop: currentEl.scrollTop,
        clientHeight: currentEl.clientHeight,
        stick: stickRef.current,
        reading: false,
      })
      if (next.stick !== stickRef.current) {
        stickRef.current = next.stick
        setAtBottom(next.stick)
      }
      if (next.scrollToBottom) {
        currentEl.scrollTop = currentEl.scrollHeight
      }
    })
    observer.observe(node)
    observer.observe(el)
    observerRef.current = observer
    return () => {
      observer.disconnect()
      if (observerRef.current === observer) observerRef.current = null
    }
  }, [loading])

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when the transcript changes
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [messages])

  const rows = useCouncilTimelineRows(
    messages,
    pageMetaState.startUserCount,
    running,
    lang,
  )
  if (loading) {
    return (
      <Stack sx={{ flex: 1, minHeight: 120, p: 1.5 }}>
        <MessageSkeletons rows={4} label={t.loadingMessages} />
      </Stack>
    )
  }
  if (loadError) {
    return (
      <div className="ob-council-empty" role="alert">
        <p className="ob-council-empty-body">{t.loadFailed}</p>
        <Button
          size="small"
          variant="outlined"
          onClick={() => {
            setLoadError(false)
            setLoading(true)
            void load()
          }}
        >
          {t.retry}
        </Button>
      </div>
    )
  }
  const stalled =
    Boolean(briefAt) &&
    live &&
    !running &&
    !loading &&
    !loadError &&
    !messages.length &&
    Math.max(nowTick, Date.now()) - (briefAt ?? 0) >= STALLED_AFTER_MS

  return (
    <Box
      sx={{
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        overscrollBehaviorY: "contain",
      }}
      ref={scrollRef}
      onScroll={() => {
        const el = scrollRef.current
        if (!el) return
        const stick = nearBottom(el.scrollHeight, el.scrollTop, el.clientHeight)
        stickRef.current = stick
        setAtBottom(stick)
      }}
    >
      <Stack spacing={1} sx={{ p: 1.5 }} ref={innerRef}>
        {pageMetaState.hasMore ? (
          <div ref={topSentinelRef} className="ob-load-older">
            {olderLoading ? (
              <MessageSkeletons rows={3} label={t.loadingOlder} />
            ) : olderError ? (
              <Button
                size="small"
                variant="outlined"
                onClick={() => void loadOlder()}
              >
                {`${t.olderLoadFailed} ${t.retry}`}
              </Button>
            ) : (
              <Button
                size="small"
                variant="text"
                onClick={() => void loadOlder()}
              >
                {t.loadOlder}
              </Button>
            )}
          </div>
        ) : null}
        {rows.length === 0 && !pageMetaState.hasMore ? (
          <div className="ob-council-empty">
            <p className="ob-council-empty-title">
              {stalled ? t.neverStartedTitle : t.noMessagesTitle}
            </p>
            <p className="ob-council-empty-body">
              {stalled ? t.neverStartedBody : t.noMessagesBody}
            </p>
            {stalled ? (
              <span className="ob-council-empty-code">
                {sessionId.slice(0, 16)}
              </span>
            ) : null}
          </div>
        ) : rows.length === 0 ? null : (
          <CouncilRows
            rows={rows}
            startUserCount={pageMetaState.startUserCount}
            lang={lang}
          />
        )}
        {/* What this member asked the user, answered here where it works. */}
        <ThreadQuestionCards threadId={sessionId} />
      </Stack>
      {!atBottom && rows.length > 0 ? (
        <div className="ob-jump-wrap">
          <button
            type="button"
            className="ob-jump-latest"
            onClick={() => {
              const el = scrollRef.current
              stickRef.current = true
              setAtBottom(true)
              if (el) el.scrollTop = el.scrollHeight
            }}
          >
            <ChevronDownIcon width={16} height={16} />
            {t.jumpToLatest}
          </button>
        </div>
      ) : null}
    </Box>
  )
}

function parentLabelMap(data: CouncilData): Map<string, string> {
  const map = new Map<string, string>()
  for (const member of data.members) {
    map.set(member.sessionId, memberLabel(member))
  }
  for (const sub of data.subagents ?? []) {
    map.set(sub.sessionId, subagentLabel(sub))
  }
  return map
}

function handleRosterArrows(
  event: KeyboardEvent<HTMLElement>,
  orientation: "vertical" | "horizontal",
) {
  const prevKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft"
  const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight"
  if (
    event.key !== prevKey &&
    event.key !== nextKey &&
    event.key !== "Home" &&
    event.key !== "End"
  )
    return
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      "button:not(:disabled)",
    ),
  )
  if (buttons.length === 0) return
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  if (index < 0) return
  let targetIndex = index
  if (event.key === nextKey) targetIndex = (index + 1) % buttons.length
  else if (event.key === prevKey)
    targetIndex = (index - 1 + buttons.length) % buttons.length
  else if (event.key === "Home") targetIndex = 0
  else if (event.key === "End") targetIndex = buttons.length - 1
  event.preventDefault()
  buttons[targetIndex]?.focus()
}

export function CouncilRail({
  data,
  selectedId,
  statusOf,
  onSelect,
  lang,
}: {
  data: CouncilData
  selectedId: string
  statusOf: (sessionId: string) => { type?: string } | undefined
  onSelect: (sessionId: string) => void
  lang?: CouncilLang
}) {
  const t = councilStrings(lang ?? "en")
  const subagents = data.subagents ?? []
  const parents = useMemo(() => parentLabelMap(data), [data])
  const questions = useQuestions()
  const railRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!selectedId) return
    railRef.current
      ?.querySelector('[aria-pressed="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }, [selectedId])

  const statusLabelFor = (sessionId: string, live: boolean) =>
    questions.pending.some(
      (q) => q.source !== "display" && q.threadId === sessionId,
    )
      ? t.statusWaiting
      : live
        ? t.statusWorking
        : t.statusIdle

  return (
    <Stack
      ref={railRef}
      spacing={0.5}
      className="ob-council-rail"
      role="group"
      aria-label={t.rosterAria}
      onKeyDown={(event) => handleRosterArrows(event, "vertical")}
      sx={{
        flexShrink: 0,
        minWidth: 184,
        maxWidth: 236,
        minHeight: 0,
        overflowY: "auto",
      }}
    >
      {data.members.length === 0 && subagents.length === 0 ? (
        <Typography variant="body2" color="textSecondary" sx={{ p: 1 }}>
          {t.noMembers}
        </Typography>
      ) : (
        data.members.map((member) => {
          const selected = member.sessionId === selectedId
          const live = councilRunning(statusOf(member.sessionId))
          const label = memberLabel(member)
          const meta = memberMetaText(member)
          const tip = [label, meta, statusLabelFor(member.sessionId, live)]
            .filter(Boolean)
            .join(" — ")
          return (
            <Button
              key={member.sessionId}
              size="small"
              variant={selected ? "contained" : "text"}
              aria-pressed={selected}
              title={tip}
              onClick={() => onSelect(member.sessionId)}
              sx={{
                justifyContent: "flex-start",
                textTransform: "none",
                px: 1,
                minWidth: 0,
              }}
              startIcon={
                <CouncilDot
                  live={live}
                  sessionId={member.sessionId}
                  selected={selected}
                  lang={lang}
                />
              }
            >
              <Box
                sx={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  textAlign: "left",
                }}
              >
                {label}
                {meta ? (
                  <Typography
                    variant="caption"
                    component="div"
                    color={selected ? undefined : "textSecondary"}
                    sx={{
                      opacity: selected ? 0.9 : 1,
                      textTransform: "none",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {meta}
                  </Typography>
                ) : null}
              </Box>
            </Button>
          )
        })
      )}
      {subagents.length > 0 ? (
        <>
          <div className="ob-council-section-label">{t.subagentsLabel}</div>
          {subagents.map((sub) => {
            const selected = sub.sessionId === selectedId
            const live = councilRunning(statusOf(sub.sessionId))
            const label = subagentLabel(sub)
            const parentName = parents.get(sub.parentId)
            const tip = [
              label,
              parentName ? t.subagentOf(parentName) : t.subagentTag,
              statusLabelFor(sub.sessionId, live),
            ]
              .filter(Boolean)
              .join(" — ")
            return (
              <Button
                key={sub.sessionId}
                size="small"
                variant={selected ? "contained" : "text"}
                aria-pressed={selected}
                title={tip}
                onClick={() => onSelect(sub.sessionId)}
                sx={{
                  justifyContent: "flex-start",
                  textTransform: "none",
                  px: 1,
                  minWidth: 0,
                }}
                startIcon={
                  <CouncilDot
                    live={live}
                    sessionId={sub.sessionId}
                    selected={selected}
                    lang={lang}
                  />
                }
              >
                <Box
                  sx={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    textAlign: "left",
                  }}
                >
                  {label}
                  {parentName ? (
                    <Typography
                      variant="caption"
                      component="div"
                      color={selected ? undefined : "textSecondary"}
                      sx={{
                        opacity: selected ? 0.9 : 1,
                        textTransform: "none",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {`↳ ${parentName}`}
                    </Typography>
                  ) : null}
                </Box>
              </Button>
            )
          })}
        </>
      ) : null}
    </Stack>
  )
}

// Compact / mobile member picker: one horizontally scrollable chip row above
// the transcript — the desktop rail's sidebar would leave a narrow pane with
// almost no transcript width. Chips keep the live/waiting dot and tooltips;
// subagents trail with parent hints.
export function CouncilStrip({
  data,
  selectedId,
  statusOf,
  onSelect,
  lang,
}: {
  data: CouncilData
  selectedId: string
  statusOf: (sessionId: string) => { type?: string } | undefined
  onSelect: (sessionId: string) => void
  lang?: CouncilLang
}) {
  const t = councilStrings(lang ?? "en")
  const subagents = data.subagents ?? []
  const parents = useMemo(() => parentLabelMap(data), [data])
  const questions = useQuestions()
  const stripRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!selectedId) return
    stripRef.current
      ?.querySelector('[aria-pressed="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }, [selectedId])

  const statusLabelFor = (sessionId: string, live: boolean) =>
    questions.pending.some(
      (q) => q.source !== "display" && q.threadId === sessionId,
    )
      ? t.statusWaiting
      : live
        ? t.statusWorking
        : t.statusIdle

  if (data.members.length === 0 && subagents.length === 0) {
    return (
      <Typography
        variant="body2"
        color="textSecondary"
        sx={{ flexShrink: 0, px: 1.5, py: 1 }}
      >
        {t.noMembers}
      </Typography>
    )
  }
  return (
    <Stack
      direction="row"
      spacing={0.5}
      alignItems="center"
      className="ob-council-strip"
      role="group"
      aria-label={t.rosterAria}
      ref={stripRef}
      onKeyDown={(event) => handleRosterArrows(event, "horizontal")}
      sx={{ flexShrink: 0, minWidth: 0 }}
    >
      {data.members.map((member) => {
        const selected = member.sessionId === selectedId
        const live = councilRunning(statusOf(member.sessionId))
        const label = memberLabel(member)
        const meta = memberMetaText(member)
        const tip = [label, meta, statusLabelFor(member.sessionId, live)]
          .filter(Boolean)
          .join(" — ")
        return (
          <ChipButton
            key={member.sessionId}
            label={label}
            sessionId={member.sessionId}
            selected={selected}
            pressed={selected}
            live={live}
            title={tip}
            lang={lang}
            onClick={() => onSelect(member.sessionId)}
          />
        )
      })}
      {subagents.length > 0 ? (
        <Typography
          variant="caption"
          color="textSecondary"
          sx={{ flexShrink: 0, px: 0.5, fontWeight: 600 }}
        >
          {t.subagentsLabel}
        </Typography>
      ) : null}
      {subagents.map((sub) => {
        const selected = sub.sessionId === selectedId
        const live = councilRunning(statusOf(sub.sessionId))
        const label = subagentLabel(sub)
        const parentName = parents.get(sub.parentId)
        const tip = [
          label,
          parentName ? t.subagentOf(parentName) : t.subagentTag,
          statusLabelFor(sub.sessionId, live),
        ]
          .filter(Boolean)
          .join(" — ")
        return (
          <ChipButton
            key={sub.sessionId}
            label={parentName ? `↳ ${label}` : label}
            sessionId={sub.sessionId}
            selected={selected}
            pressed={selected}
            live={live}
            title={tip}
            lang={lang}
            onClick={() => onSelect(sub.sessionId)}
          />
        )
      })}
    </Stack>
  )
}

function ChipButton({
  label,
  sessionId,
  selected,
  live,
  waiting = false,
  onClick,
  pressed,
  title,
  lang,
}: {
  label: string
  /** The member or subagent this chip names, for its waiting mark. */
  sessionId?: string
  selected: boolean
  live: boolean
  waiting?: boolean
  onClick: () => void
  pressed?: boolean
  title?: string
  lang?: CouncilLang
}) {
  return (
    <Button
      size="small"
      variant={selected ? "contained" : "outlined"}
      aria-pressed={pressed}
      title={title}
      onClick={onClick}
      sx={{
        flexShrink: 0,
        textTransform: "none",
        px: 1,
        minWidth: 0,
      }}
      startIcon={
        <CouncilDot
          live={live}
          sessionId={sessionId}
          waiting={waiting}
          selected={selected}
          lang={lang}
        />
      }
    >
      <Box
        sx={{
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          maxWidth: 160,
        }}
      >
        {label}
      </Box>
    </Button>
  )
}

/**
 * URL patch for an in-viewer group switch. The workspace syncs the open
 * council from `?council=`, so the switch must write the new name there
 * (and drop the previous council's `?member=`) or the sync reverts it.
 */
export function councilSwitchPatch(
  name: string,
): Record<string, string | null> {
  return { [PARAM_COUNCIL]: name, [PARAM_MEMBER]: null }
}

// Council group switcher: one chip per council of the thread, rendered
// above the member group so switching teams never means closing the
// viewer and hunting for the floating Councils button. A thread with a
// single council has nothing to switch between — the row stays hidden.
export function CouncilGroupSwitcher({
  councils,
  selectedName,
  onSelect,
  lang = "en",
}: {
  councils: readonly CouncilGroupOption[]
  selectedName: string
  onSelect: (name: string) => void
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const rootRef = useRef<HTMLDivElement>(null)
  // Keep the open council's chip in view when the row overflows.
  useEffect(() => {
    if (!selectedName) return
    rootRef.current
      ?.querySelector('[aria-pressed="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }, [selectedName])
  if (councils.length <= 1) return null
  const selected = selectedName.toLowerCase()
  return (
    <Stack
      direction="row"
      spacing={0.5}
      alignItems="center"
      className="ob-council-strip ob-council-groups"
      role="group"
      aria-label={t.groupsAria}
      onKeyDown={(event) => handleRosterArrows(event, "horizontal")}
      sx={{ flexShrink: 0, minWidth: 0 }}
      ref={rootRef}
    >
      <Typography
        variant="caption"
        color="textSecondary"
        sx={{ flexShrink: 0, px: 0.5, fontWeight: 600 }}
      >
        {t.councilsLabel}
      </Typography>
      {councils.map((council) => {
        const open = council.name.toLowerCase() === selected
        return (
          <ChipButton
            key={council.name}
            label={
              council.members > 0
                ? `${council.name} · ${council.members}`
                : council.name
            }
            title={t.councilGroupTip(
              council.name,
              council.members,
              council.running,
              council.waiting ?? 0,
            )}
            selected={open}
            pressed={open}
            live={council.running > 0}
            waiting={(council.waiting ?? 0) > 0}
            lang={lang}
            onClick={() => onSelect(council.name)}
          />
        )
      })}
    </Stack>
  )
}

function SelectedMemberBar({
  member,
  parentInfo,
  live,
  onSelectParent,
  onStopMember,
  lang = "en",
}: {
  member: CouncilMemberInfo | CouncilSubagentInfo
  parentInfo?: { sessionId: string; label: string }
  live: boolean
  onSelectParent?: () => void
  onStopMember?: (sessionId: string) => Promise<void>
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const questions = useQuestions()
  const waiting = questions.pending.some(
    (q) => q.source !== "display" && q.threadId === member.sessionId,
  )
  const isMember = "role" in member
  const label = isMember ? memberLabel(member) : subagentLabel(member)
  const meta = isMember ? memberMetaText(member) : ""
  return (
    <div className="ob-council-member-bar">
      <div className="ob-council-member-info">
        <div className="ob-council-member-heading">
          <CouncilDot
            live={live}
            sessionId={member.sessionId}
            decorative
            lang={lang}
          />
          <span className="ob-council-member-name" title={label}>
            {label}
          </span>
          {waiting ? (
            <span className="ob-council-badge ob-council-badge-waiting">
              {t.statusWaitingShort}
            </span>
          ) : live ? (
            <span className="ob-council-badge ob-council-badge-live">
              {t.statusWorking}
            </span>
          ) : (
            <span className="ob-council-badge">{t.statusIdle}</span>
          )}
          {!isMember && parentInfo && onSelectParent ? (
            <button
              type="button"
              className="ob-council-parent-link"
              title={t.jumpToParent(parentInfo.label)}
              onClick={onSelectParent}
            >
              {`↳ ${t.subagentOf(parentInfo.label)}`}
            </button>
          ) : !isMember ? (
            <span className="ob-council-badge">{t.subagentTag}</span>
          ) : null}
        </div>
        {meta ? <div className="ob-council-member-meta">{meta}</div> : null}
      </div>
      {live && onStopMember ? (
        <MemberStopButton
          key={member.sessionId}
          sessionId={member.sessionId}
          label={label}
          onStopMember={onStopMember}
          lang={lang}
        />
      ) : null}
    </div>
  )
}

function CouncilBody({
  data,
  selectedId,
  statusOf,
  onSelect,
  onStopMember,
  subscribe,
  live,
  reconnects,
  compact,
  switcher = null,
  lang = "en",
}: {
  data: CouncilData
  selectedId: string
  statusOf: (sessionId: string) => { type?: string } | undefined
  onSelect: (sessionId: string) => void
  onStopMember?: (sessionId: string) => Promise<void>
  subscribe: (listener: (event: StreamEvent) => void) => () => void
  live: boolean
  reconnects: number
  compact: boolean
  switcher?: ReactNode
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const member =
    data.members.find((item) => item.sessionId === selectedId) ??
    (data.subagents ?? []).find((item) => item.sessionId === selectedId)
  const parentInfo = useMemo(() => {
    if (!member || "role" in member) return undefined
    const parentMember = data.members.find(
      (item) => item.sessionId === member.parentId,
    )
    if (parentMember) {
      return {
        sessionId: parentMember.sessionId,
        label: memberLabel(parentMember),
      }
    }
    const parentSub = (data.subagents ?? []).find(
      (item) => item.sessionId === member.parentId,
    )
    if (parentSub) {
      return {
        sessionId: parentSub.sessionId,
        label: subagentLabel(parentSub),
      }
    }
    return undefined
  }, [member, data])
  const memberLive = member ? councilRunning(statusOf(member.sessionId)) : false

  const transcript = member ? (
    <div className="ob-council-transcript-col">
      <SelectedMemberBar
        member={member}
        parentInfo={parentInfo}
        live={memberLive}
        onSelectParent={
          parentInfo ? () => onSelect(parentInfo.sessionId) : undefined
        }
        onStopMember={onStopMember}
        lang={lang}
      />
      <MemberTranscript
        key={member.sessionId}
        sessionId={member.sessionId}
        subscribe={subscribe}
        live={live}
        reconnects={reconnects}
        running={memberLive}
        briefAt={
          "role" in member ? (member.briefAt ?? member.createdAt) : undefined
        }
        lang={lang}
      />
    </div>
  ) : (
    <div className="ob-council-empty">
      <Typography variant="body2" color="textSecondary">
        {t.selectMember}
      </Typography>
    </div>
  )
  // One tree for both formats: only the roster slot changes (rail or chip
  // strip) and the transcript keeps its place, so a resize across the
  // breakpoint never remounts it — that would drop its loaded pages.
  return (
    <div className="ob-council-body">
      {switcher}
      <div
        className={`ob-council-main ${compact ? "ob-council-main-col" : "ob-council-main-row"}`}
      >
        {compact ? (
          <CouncilStrip
            data={data}
            selectedId={selectedId}
            statusOf={statusOf}
            onSelect={onSelect}
            lang={lang}
          />
        ) : (
          <CouncilRail
            data={data}
            selectedId={selectedId}
            statusOf={statusOf}
            onSelect={onSelect}
            lang={lang}
          />
        )}
        {transcript}
      </div>
    </div>
  )
}

function useCouncilWaitingCount(data: CouncilData | null): number {
  const { pending } = useQuestions()
  return useMemo(() => {
    if (!data || pending.length === 0) return 0
    const ids = new Set<string>()
    for (const m of data.members) ids.add(m.sessionId)
    for (const s of data.subagents ?? []) ids.add(s.sessionId)
    const waitingSessions = new Set<string>()
    for (const q of pending) {
      if (q.source !== "display" && ids.has(q.threadId))
        waitingSessions.add(q.threadId)
    }
    return waitingSessions.size
  }, [data, pending])
}

/** Focus a modal dialog container on activation, trap Tab focus inside it,
 *  and restore focus on exit without interfering with Workspace back-nav. */
function useDialogFocus(
  active: boolean,
  nodeRef: React.RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!active) return
    const previous = document.activeElement as HTMLElement | null
    const target = nodeRef.current
    if (target && !target.contains(document.activeElement)) {
      target.focus({ preventScroll: true })
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Tab") return
      const root = nodeRef.current
      if (!root) return
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement)
      if (focusables.length === 0) {
        event.preventDefault()
        root.focus({ preventScroll: true })
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const current = document.activeElement as HTMLElement | null
      if (event.shiftKey) {
        if (!current || current === root || current === first || !root.contains(current)) {
          event.preventDefault()
          last?.focus()
        }
      } else if (!current || current === last || !root.contains(current)) {
        event.preventDefault()
        first?.focus()
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      if (previous?.isConnected && typeof previous.focus === "function") {
        previous.focus({ preventScroll: true })
      }
    }
  }, [active, nodeRef])
}

export function CouncilPane({
  data,
  placeholder,
  maximized,
  onResize,
  maxWidth,
  selectedId,
  statusOf,
  width,
  paneRef,
  onClose,
  onFullscreen,
  onDrag,
  onSelect,
  subscribe,
  live,
  reconnects = 0,
  mobile,
  councils,
  selectedCouncilName,
  onSelectCouncil,
  onStop,
  onStopMember,
  actionError,
  onDismissActionError,
  lang = "en",
}: {
  data: CouncilData | null
  placeholder?: ReactNode
  maximized?: boolean
  onResize?: (width: number) => void
  maxWidth?: number
  selectedId: string
  statusOf: (sessionId: string) => { type?: string } | undefined
  width: number
  paneRef: React.Ref<HTMLDivElement>
  onClose: () => void
  onFullscreen: () => void
  onDrag: (event: React.PointerEvent<HTMLDivElement>) => void
  onSelect: (sessionId: string) => void
  subscribe: (listener: (event: StreamEvent) => void) => () => void
  live: boolean
  /** Stream reconnects since mount (see useEventStream): each one re-syncs. */
  reconnects?: number
  mobile: boolean
  councils?: readonly CouncilGroupOption[]
  selectedCouncilName?: string
  onSelectCouncil?: (name: string) => void
  /** Aborts every running member/subagent turn (see CouncilStopButton). */
  onStop?: () => Promise<void>
  /** Aborts one selected member/subagent turn. */
  onStopMember?: (sessionId: string) => Promise<void>
  /** Error banner shown inside the pane (survives fullscreen/overlay). */
  actionError?: string
  onDismissActionError?: () => void
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const displayName = data?.name ?? selectedCouncilName ?? ""
  const heading = displayName
    ? `${t.councilPrefix} ${displayName}`
    : t.councilPrefix
  const runningCount = data ? councilRunningIds(data, statusOf).length : 0
  const waitingCount = useCouncilWaitingCount(data)
  const localPaneRef = useRef<HTMLDivElement | null>(null)
  const attachPaneRef = useCallback(
    (node: HTMLDivElement | null) => {
      localPaneRef.current = node
      if (typeof paneRef === "function") paneRef(node)
      else if (paneRef && "current" in paneRef)
        (paneRef as React.MutableRefObject<HTMLDivElement | null>).current =
          node
    },
    [paneRef],
  )
  useDialogFocus(Boolean(maximized), localPaneRef)

  // The pane's format follows the pane's own width, like any split pane:
  // dragged small it folds its member rail into the chip strip. Seeded
  // with the styled width so the first render is already right; the live
  // measurement takes over from there (and covers fullscreen, where the
  // styled width no longer applies).
  const [bodyRef, paneWidth] = useElementWidth<HTMLDivElement>(width)
  const compact = mobile || isNarrowPane(paneWidth)
  const compactStop = !maximized && paneWidth > 0 && paneWidth < 400
  const paneA11yProps = maximized
    ? {
        role: "dialog" as const,
        "aria-modal": true as const,
        "aria-label": heading,
        tabIndex: -1,
      }
    : {
        role: "region" as const,
        "aria-label": heading,
      }
  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: interactive window splitter, not a thematic break */}
      <div
        className="ob-preview-split ob-council-split"
        onPointerDown={onDrag}
        role="separator"
        aria-orientation="vertical"
        aria-label={t.resizeCouncil}
        aria-valuemin={minPaneWidth}
        aria-valuenow={width}
        aria-valuemax={Number.isFinite(maxWidth) ? maxWidth : undefined}
        tabIndex={maximized ? -1 : 0}
        onKeyDown={(event) => {
          if (!onResize || !maxWidth || !Number.isFinite(maxWidth)) return
          const next = {
            ArrowLeft: width + 20,
            ArrowRight: width - 20,
            Home: minPaneWidth,
            End: maxWidth,
          }[event.key]
          if (typeof next !== "number") return
          event.preventDefault()
          onResize(Math.max(minPaneWidth, Math.min(next, maxWidth)))
        }}
      />
      <div
        ref={attachPaneRef}
        {...paneA11yProps}
        className={`ob-preview-pane ob-council-pane${compact ? " ob-council-narrow" : ""}${maximized ? " ob-preview-overlay" : ""}`}
        style={{ width: maximized ? undefined : width }}
      >
        <CouncilHeader
          councilKey={data?.id ?? displayName}
          name={displayName}
          data={data}
          runningCount={runningCount}
          waitingCount={waitingCount}
          onStop={onStop}
          compactStop={compactStop}
          maximized={maximized}
          onFullscreen={onFullscreen}
          onClose={onClose}
          lang={lang}
          isPane
        />
        <CouncilActionAlert
          error={actionError}
          onDismiss={onDismissActionError}
          lang={lang}
        />
        <div ref={bodyRef} className="ob-council-content">
          {data ? (
            <CouncilBody
              data={data}
              selectedId={selectedId}
              statusOf={statusOf}
              onSelect={onSelect}
              onStopMember={onStopMember}
              subscribe={subscribe}
              live={live}
              reconnects={reconnects}
              compact={compact}
              lang={lang}
              switcher={
                onSelectCouncil ? (
                  <CouncilGroupSwitcher
                    councils={councils ?? []}
                    selectedName={selectedCouncilName ?? data.name}
                    onSelect={onSelectCouncil}
                    lang={lang}
                  />
                ) : null
              }
            />
          ) : (
            <>
              {onSelectCouncil && (
                <CouncilGroupSwitcher
                  councils={councils ?? []}
                  selectedName={selectedCouncilName ?? ""}
                  onSelect={onSelectCouncil}
                  lang={lang}
                />
              )}
              {placeholder}
            </>
          )}
        </div>
      </div>
    </>
  )
}

export function CouncilOverlay({
  data,
  placeholder,
  selectedId,
  statusOf,
  onClose,
  onSelect,
  subscribe,
  live,
  reconnects = 0,
  mobile,
  councils,
  selectedCouncilName,
  onSelectCouncil,
  onStop,
  onStopMember,
  actionError,
  onDismissActionError,
  lang = "en",
}: {
  data: CouncilData | null
  placeholder?: ReactNode
  selectedId: string
  statusOf: (sessionId: string) => { type?: string } | undefined
  onClose: () => void
  onSelect: (sessionId: string) => void
  subscribe: (listener: (event: StreamEvent) => void) => () => void
  live: boolean
  /** Stream reconnects since mount (see useEventStream): each one re-syncs. */
  reconnects?: number
  mobile: boolean
  councils?: readonly CouncilGroupOption[]
  selectedCouncilName?: string
  onSelectCouncil?: (name: string) => void
  /** Aborts every running member/subagent turn (see CouncilStopButton). */
  onStop?: () => Promise<void>
  /** Aborts one selected member/subagent turn. */
  onStopMember?: (sessionId: string) => Promise<void>
  /** Error banner shown inside the overlay. */
  actionError?: string
  onDismissActionError?: () => void
  lang?: CouncilLang
}) {
  const t = councilStrings(lang)
  const displayName = data?.name ?? selectedCouncilName ?? ""
  const heading = displayName
    ? `${t.councilPrefix} ${displayName}`
    : t.councilPrefix
  const runningCount = data ? councilRunningIds(data, statusOf).length : 0
  const waitingCount = useCouncilWaitingCount(data)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  useDialogFocus(true, overlayRef)

  return (
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={heading}
      tabIndex={-1}
      className={`ob-preview-overlay ob-council-overlay${mobile ? " ob-council-narrow" : ""}`}
    >
      <CouncilHeader
        councilKey={data?.id ?? displayName}
        name={displayName}
        data={data}
        runningCount={runningCount}
        waitingCount={waitingCount}
        onStop={onStop}
        compactStop={mobile}
        onClose={onClose}
        lang={lang}
        isPane={false}
      />
      <CouncilActionAlert
        error={actionError}
        onDismiss={onDismissActionError}
        lang={lang}
      />
      <div className="ob-council-content">
        {data ? (
          <CouncilBody
            data={data}
            selectedId={selectedId}
            statusOf={statusOf}
            onSelect={onSelect}
            onStopMember={onStopMember}
            subscribe={subscribe}
            live={live}
            reconnects={reconnects}
            compact={mobile}
            lang={lang}
            switcher={
              onSelectCouncil ? (
                <CouncilGroupSwitcher
                  councils={councils ?? []}
                  selectedName={selectedCouncilName ?? data.name}
                  onSelect={onSelectCouncil}
                  lang={lang}
                />
              ) : null
            }
          />
        ) : (
          <>
            {onSelectCouncil && (
              <CouncilGroupSwitcher
                councils={councils ?? []}
                selectedName={selectedCouncilName ?? ""}
                onSelect={onSelectCouncil}
                lang={lang}
              />
            )}
            {placeholder}
          </>
        )}
      </div>
    </div>
  )
}

export { clampPreviewWidth as clampCouncilWidth }
