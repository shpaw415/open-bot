import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import Snackbar from "@shpaw415/mui-lite/Snackbar"
import Typography from "@shpaw415/mui-lite/Typography"
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import type { ChatMessage } from "./chat-view"
import { formatFrWhen } from "./dashboard-data"
import {
  sendEventSocket,
  subscribeEventSocket,
  useEventStream,
  useMobile,
} from "./hooks"
import {
  AdminPanelSettingsIcon,
  ChatIcon,
  CloseIcon,
  ExtensionIcon,
  HelpIcon,
  KeyIcon,
  MemoryIcon,
  NotificationsIcon,
  TimerIcon,
} from "./icons"
import {
  type CronNoticeEventProps,
  type NoticeInput,
  type NoticeItem,
  type NoticeKind,
  noticeFromCronEvent,
  noticeFromHardwareEvent,
  noticeFromNewQuestionEvent,
  noticeFromPermissionEvent,
  noticeFromPluginEvent,
  noticeFromQuestionEvent,
  noticeFromSecurityEvent,
  noticeFromSubscriptionEvent,
  type PluginNoticeProps,
  pushNotice,
  type QuestionNoticeProps,
  readNotices,
  type SubscriptionNoticeProps,
  subscribeNotices,
} from "./notices"
import {
  armsSession,
  claimNotice,
  freshReply,
  getNoticeFocus,
  idleSessionId,
  nativeNoticeTag,
  noteThreadUnread,
  readNativePermission,
  shouldNotify,
  subscribeNoticeFocus,
} from "./notify"
import { playNotifySound } from "./notify-sound"
import {
  NOTIFY_POLICY_EVENT,
  acceptNotifyPolicy,
  nativeAllowed,
} from "./notify-policy"
import {
  resetPushClientState,
  showBrowserNotification,
  subscribeServiceWorkerClicks,
  syncPushSubscription,
} from "./push"
import { configLabels, isConfigTab } from "./routes"
import Stack from "./stack"

type Toast = {
  delivery: string
  notice: NoticeItem
}

const NOTICE_KIND_LABELS: Record<NoticeKind, string> = {
  reply: "Conversation",
  plugin: "Extension",
  security: "Sécurité",
  hardware: "Ressources",
  permission: "Autorisation",
  question: "Demande",
  subscription: "Abonnement",
}

export function noticeIcon(kind: NoticeKind, size = 16): React.ReactNode {
  switch (kind) {
    case "reply":
      return <ChatIcon width={size} height={size} />
    case "plugin":
      return <ExtensionIcon width={size} height={size} />
    case "security":
      return <AdminPanelSettingsIcon width={size} height={size} />
    case "hardware":
      return <MemoryIcon width={size} height={size} />
    case "permission":
      return <KeyIcon width={size} height={size} />
    case "question":
      return <HelpIcon width={size} height={size} />
    case "subscription":
      return <TimerIcon width={size} height={size} />
  }
}

function noticeDestinationLabel(href: string, tr: ReturnType<typeof useDashboardText>["tr"]): string {
  const { CONFIG_TAB_LABELS } = configLabels(tr)
  const match = href.match(/^\/config\/([^/?#]+)/)
  if (match && isConfigTab(match[1])) {
    return tr("Ouvrir {0}", CONFIG_TAB_LABELS[match[1]])
  }
  return tr("Ouvrir")
}

export function NoticeDialog({
  notice,
  onClose,
  onNavigate,
}: {
  notice: NoticeItem | null
  onClose: () => void
  onNavigate?: (href: string) => void
}) {
  const { STATES, tr } = useDashboardText()
  const titleId = useId()
  const notices = useSyncExternalStore(
    subscribeNotices,
    readNotices,
    readNotices,
  )
  const current = notice
    ? (notices.find((entry) => entry.id === notice.id) ?? notice)
    : null
  const href = current?.href
  return (
    <AccessibleDialog
      open={current != null}
      onClose={onClose}
      aria-labelledby={titleId}
      slotProps={{ paper: { style: { width: "min(560px, 94vw)" } } }}
    >
      {current ? (
        <>
          <DialogTitle id={titleId} className="ob-notice-dialog-title">
            <span className="ob-notice-dialog-icon" aria-hidden>
              {noticeIcon(current.kind, 20)}
            </span>
            <span className="ob-notice-dialog-heading">{current.title}</span>
          </DialogTitle>
          <DialogContent>
            <Stack spacing={1.5} className="ob-notice-dialog-content">
              <Typography variant="caption" color="textSecondary">
                {tr.fr ? NOTICE_KIND_LABELS[current.kind] : ({ reply: "Conversation", plugin: "Plugin", security: "Security", hardware: "Resources", permission: "Permission", question: "Request", subscription: "Subscription" })[current.kind]}
                {current.at ? ` · ${formatFrWhen(current.at, tr)}` : ""}
              </Typography>
              {current.body ? (
                <Typography
                  variant="body2"
                  className="ob-notice-dialog-body"
                  component="p"
                >
                  {current.body}
                </Typography>
              ) : (
                <Typography variant="body2" color="textSecondary" component="p">
                  {tr("Aucun détail supplémentaire.")}
                </Typography>
              )}
              {current.progress !== undefined && (
                <progress
                  aria-label={current.title}
                  value={current.progress}
                  max={100}
                />
              )}
            </Stack>
          </DialogContent>
          <DialogActions>
            {href && onNavigate ? (
              <Button
                variant="outlined"
                onClick={() => {
                  onNavigate(href)
                  onClose()
                }}
              >
                {noticeDestinationLabel(href, tr)}
              </Button>
            ) : null}
            <Button variant="contained" onClick={onClose}>
              {STATES.close}
            </Button>
          </DialogActions>
        </>
      ) : null}
    </AccessibleDialog>
  )
}

// Several notices of the same kind can arrive in the same millisecond.
let sequence = 0
const TOAST_MS = 6000
// Short cross-tab dedupe window for repeatable events (reminders, recurring
// plugin jobs, hardware/permission alerts) so open tabs don't double-chime
// while later repeat occurrences still notify normally.
const REPEATABLE_CLAIM_TTL_MS = 5_000

function sessionTitle(body: unknown): string {
  if (!body || typeof body !== "object") return "open-bot"
  const title = (body as { title?: unknown }).title
  return typeof title === "string" && title.trim() ? title.trim() : "open-bot"
}

function pageFocused(): boolean {
  if (typeof document === "undefined") return true
  if (document.hidden) return false
  return typeof document.hasFocus === "function" ? document.hasFocus() : true
}

function watching(sessionId: string): boolean {
  const focus = getNoticeFocus()
  return !shouldNotify({
    hidden: document.hidden,
    focused: pageFocused(),
    path: focus.path,
    tab: focus.tab,
    viewingSessionId: focus.sessionId,
    replySessionId: sessionId,
  })
}

function showNative(
  notice: NoticeItem,
  onOpenNotice: (notice: NoticeItem) => void,
) {
  void showBrowserNotification(notice, onOpenNotice, { fullNotice: notice })
}

/**
 * One delivery path for every notified event: the shared notice store (bell
 * panel), the toast, and (claimed once across open tabs) the notify sound +
 * native browser notification when granted.
 *
 * The user's notification policy decides the alert alone — the sound and
 * the notification that leaves the page. The bell entry and the toast are
 * what the user sees in the dashboard, and never depend on it.
 */
function deliver(
  notice: NoticeInput,
  onOpenNotice: (notice: NoticeItem) => void,
  opts?: { alreadyClaimed?: boolean; claimTtlMs?: number },
): Toast {
  const stored = pushNotice(notice)
  const alertAllowed =
    notice.channel === undefined ||
    nativeAllowed(notice.channel, stored.sessionId)
  const claimId = notice.dedupeKey ?? nativeNoticeTag(stored)
  if (
    alertAllowed &&
    (opts?.alreadyClaimed ||
      claimNotice(
        localStorage,
        claimId,
        undefined,
        undefined,
        opts?.claimTtlMs,
      ))
  ) {
    playNotifySound(notice.kind)
    showNative(stored, onOpenNotice)
  }
  return {
    delivery: notice.id,
    notice: stored,
  }
}

async function deliverReply(
  sessionId: string,
  armedAt: number,
  signal: AbortSignal,
  onOpenNotice: (notice: NoticeItem) => void,
): Promise<Toast | null> {
  if (watching(sessionId)) return null
  const path = `/api/opencode/session/${encodeURIComponent(sessionId)}`
  const request = { signal, cache: "no-store" } as const
  const sessionBody = await api<unknown>(path, request).catch(() => null)
  if (signal.aborted || watching(sessionId)) return null
  // Fail closed: never notify if session metadata cannot be verified, or for
  // hidden worker/council/cron-run or subagent sessions.
  if (!sessionBody || typeof sessionBody !== "object") return null
  const row = sessionBody as { parentID?: unknown; title?: unknown }
  const title = typeof row.title === "string" ? row.title : ""
  if (row.parentID || title.startsWith("worker:") || title.startsWith("cron-run:"))
    return null
  const messagePage = await api<unknown>(
    `${path}/message?limit=5`,
    request,
  ).catch(() => null)
  if (signal.aborted) return null
  const messageBody = Array.isArray(messagePage)
    ? messagePage
    : messagePage &&
        typeof messagePage === "object" &&
        Array.isArray((messagePage as { messages?: unknown }).messages)
      ? (messagePage as { messages: unknown[] }).messages
      : null
  if (!Array.isArray(messageBody)) return null
  const reply = freshReply(messageBody as ChatMessage[], armedAt)
  if (!reply || watching(sessionId)) return null
  noteThreadUnread(sessionId)
  if (!claimNotice(localStorage, reply.id)) return null
  return deliver(
    {
      id: reply.id,
      kind: "reply",
      channel: "reply",
      title: sessionTitle(sessionBody),
      body: reply.text,
      sessionId,
    },
    onOpenNotice,
    { alreadyClaimed: true },
  )
}

export function AgentNotices({
  onOpenNotice,
  onNavigate,
}: {
  onOpenNotice: (notice: NoticeItem) => void
  onNavigate?: (href: string) => void
}) {
  const { tr } = useDashboardText()
  const { subscribe } = useEventStream(true)
  const armed = useRef(new Map<string, number>())
  const replies = useRef(new Map<string, AbortController>())
  useLayoutEffect(() => {
    resetPushClientState()
    return () => {
      resetPushClientState()
      for (const request of replies.current.values()) request.abort()
      replies.current.clear()
      armed.current.clear()
    }
  }, [])
  const onOpenRef = useRef(onOpenNotice)
  const onNavigateRef = useRef(onNavigate)
  const [toasts, setToasts] = useState<Toast[]>([])
  const mobile = useMobile()
  const toast = toasts[0]
  const dismiss = useCallback((item: Toast) => {
    setToasts((current) => current.filter((entry) => entry !== item))
  }, [])
  const closeToast = useCallback(() => {
    setToasts((current) => (current[0] === toast ? [] : current))
  }, [toast])
  onOpenRef.current = onOpenNotice
  onNavigateRef.current = onNavigate

  // Keep Service Worker + Web Push subscription synced whenever permission is
  // already granted, report live focus/presence to the server (so Web Push
  // skips active foreground views), and route SW notification clicks in-app.
  useEffect(() => {
    const syncPushIfGranted = () => {
      if (readNativePermission() === "granted") {
        void syncPushSubscription().catch(() => {})
      }
    }
    syncPushIfGranted()

    const sendPresence = () => {
      const focus = getNoticeFocus()
      sendEventSocket({
        type: "presence",
        properties: {
          visible: typeof document !== "undefined" ? !document.hidden : false,
          focused: pageFocused(),
          tab: focus.tab,
          sessionId: focus.sessionId,
        },
      })
    }
    sendPresence()
    const unsubSocket = subscribeEventSocket({ onOpen: sendPresence })
    const unsubFocus = subscribeNoticeFocus(sendPresence)
    const onVisibility = () => {
      sendPresence()
      if (!document.hidden) syncPushIfGranted()
    }
    window.addEventListener("focus", sendPresence)
    window.addEventListener("blur", sendPresence)
    document.addEventListener("visibilitychange", onVisibility)

    const unsubClicks = subscribeServiceWorkerClicks((payload) => {
      if (payload.noticeId) {
        const stored = readNotices().find((n) => n.id === payload.noticeId)
        if (stored) {
          onOpenRef.current(stored)
          return
        }
      }
      if (payload.sessionId || (payload.command && payload.installId)) {
        onOpenRef.current({
          id: payload.noticeId ?? `sw-${Date.now()}`,
          kind: payload.command ? "plugin" : "reply",
          title: "open-bot",
          body: "",
          at: Date.now(),
          sessionId: payload.sessionId,
          href: payload.href,
          read: true,
          command: payload.command,
          installId: payload.installId,
        })
        return
      }
      const target = payload.href || payload.url
      if (target && target.startsWith("/") && onNavigateRef.current) {
        onNavigateRef.current(target)
      }
    })
    return () => {
      unsubSocket()
      unsubFocus()
      unsubClicks()
      window.removeEventListener("focus", sendPresence)
      window.removeEventListener("blur", sendPresence)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [])

  useEffect(() => {
    const openFromNative = (notice: NoticeItem) => onOpenRef.current(notice)
    function show(next: Toast) {
      // Refresh repeats in place of their old delivery. Bound interruptions
      // during bursts; the bell keeps the full history independently.
      setToasts((current) =>
        mobile
          ? [
              next,
              ...current.filter((item) => item.notice.id !== next.notice.id),
            ].slice(0, 6)
          : [next],
      )
    }
    return subscribe((event) => {
      if (event.type === NOTIFY_POLICY_EVENT) {
        // The server's echo of an accepted edit — this tab's or another
        // device's. A busy queue remembers it and re-reads when it lands.
        acceptNotifyPolicy(event.properties)
        return
      }
      if (event.type === "security.notice") {
        const props = event.properties as
          | {
              findingId?: unknown
              severity?: unknown
              title?: unknown
              action?: unknown
            }
          | undefined
        const id = `security-notice-${++sequence}`
        show(deliver(noticeFromSecurityEvent(props, id, tr), openFromNative))
        return
      }
      if(event.type==='pack.notice'){
        pushNotice(noticeFromPluginEvent({name:tr.fr ? "Équipe" : "Team",title:tr("Packs synchronisés"),body:(event.properties as {body:string}).body},`packs-${++sequence}`))
        return
      }
      if (event.type === "plugin.notice") {
        const props = event.properties as PluginNoticeProps | undefined
        const id = `plugin-notice-${++sequence}`
        const notice = noticeFromPluginEvent(props, id)
        // Progress ticks refresh the bell silently; completion gets the alert.
        if (notice.progress !== undefined && notice.progress < 100)
          pushNotice(notice)
        else
          show(
            deliver(notice, openFromNative, {
              claimTtlMs: REPEATABLE_CLAIM_TTL_MS,
            }),
          )
        return
      }
      if (event.type === "hardware.notice") {
        const props = event.properties as
          | {
              title?: unknown
              body?: unknown
              percent?: unknown
            }
          | undefined
        const id = `hardware-notice-${++sequence}`
        show(
          deliver(noticeFromHardwareEvent(props, id, tr), openFromNative, {
            claimTtlMs: REPEATABLE_CLAIM_TTL_MS,
          }),
        )
        return
      }
      if (event.type === "subscription.notice") {
        const props = event.properties as SubscriptionNoticeProps | undefined
        const id = `subscription-notice-${++sequence}`
        show(deliver(noticeFromSubscriptionEvent(props, id, Date.now(), tr), openFromNative))
        return
      }
      if (event.type === "permission.notice") {
        const props = event.properties as
          | {
              title?: unknown
              body?: unknown
              sessionId?: unknown
            }
          | undefined
        const id = `permission-notice-${++sequence}`
        show(
          deliver(noticeFromPermissionEvent(props, id, tr), openFromNative, {
            claimTtlMs: REPEATABLE_CLAIM_TTL_MS,
          }),
        )
        return
      }
      if (event.type === "question.reminder") {
        // An agent still waiting on the user: opening the notice lands in
        // the conversation where the request is answered.
        const props = event.properties as QuestionNoticeProps | undefined
        const id = `question-reminder-${++sequence}`
        show(
          deliver(
            noticeFromQuestionEvent(props, id, tr),
            openFromNative,
            { claimTtlMs: REPEATABLE_CLAIM_TTL_MS },
          ),
        )
        return
      }
      if (event.type === "questions.changed") {
        const created = (
          event.properties as { created?: QuestionNoticeProps } | undefined
        )?.created
        if (!created || typeof created !== "object") return
        const qid =
          typeof created.id === "string" && created.id ? created.id : ""
        if (!qid) return
        const targetSession =
          typeof created.coordinator === "string" && created.coordinator
            ? created.coordinator
            : typeof created.threadId === "string" && created.threadId
              ? created.threadId
              : ""
        // If the user is actively focused on that thread, the inline card is
        // right in front of them; claim it so background tabs don't chime too.
        if (targetSession && watching(targetSession)) {
          claimNotice(localStorage, `question:${qid}`)
          return
        }
        if (!targetSession && pageFocused()) {
          claimNotice(localStorage, `question:${qid}`)
          return
        }
        if (!claimNotice(localStorage, `question:${qid}`)) return
        const notice = noticeFromNewQuestionEvent(created, qid, tr)
        show(deliver(notice, openFromNative, { alreadyClaimed: true }))
        return
      }
      if (event.type === "cron.notices") {
        const props = event.properties as CronNoticeEventProps | undefined
        if (props?.viewed) return
        // Bare `{ type: "cron.notices" }` without an id is a refresh signal only.
        const rawId =
          typeof props?.id === "string" && props.id.trim()
            ? props.id.trim()
            : ""
        if (!rawId) return
        // When the tab is focused, NewCronResults pops up the dialog directly;
        // claim the id so background tabs don't also fire a native alert.
        if (pageFocused()) {
          claimNotice(localStorage, `cron:${rawId}`)
          return
        }
        if (!claimNotice(localStorage, `cron:${rawId}`)) return
        const notice = noticeFromCronEvent(props, rawId, tr)
        show(deliver(notice, openFromNative, { alreadyClaimed: true }))
        return
      }
      if (event.type === "reset.request") {
        const props = event.properties as
          | { id?: unknown; kind?: unknown }
          | undefined
        const reqId = typeof props?.id === "string" ? props.id : ""
        if (!reqId) return
        // These two have no bell entry and no toast: the native alert is the
        // whole delivery, so a muted one is simply not shown.
        if (!nativeAllowed("reset")) return
        if (pageFocused()) {
          claimNotice(localStorage, `reset:${reqId}`)
          return
        }
        if (!claimNotice(localStorage, `reset:${reqId}`)) return
        const kind =
          props?.kind === "restore" ? (tr.fr ? "restauration" : "restore") : (tr.fr ? "réinitialisation" : "reset")
        void showBrowserNotification({
          id: `reset:${reqId}`,
          channel: "reset",
          kind: "security",
          title: tr("Approbation requise ({0})", kind),
          body: tr("L’agent demande votre confirmation par mot de passe."),
          dedupeKey: `reset:${reqId}`,
        })
        playNotifySound()
        return
      }
      if (event.type === "plugin.trustRequest") {
        const props = event.properties as
          | { id?: unknown; pluginName?: unknown }
          | undefined
        const reqId = typeof props?.id === "string" ? props.id : ""
        if (!reqId) return
        if (!nativeAllowed("trust")) return
        if (pageFocused()) {
          claimNotice(localStorage, `trust:${reqId}`)
          return
        }
        if (!claimNotice(localStorage, `trust:${reqId}`)) return
        const pluginName =
          typeof props?.pluginName === "string" && props.pluginName.trim()
            ? props.pluginName.trim().slice(0, 80)
            : "Extension"
        void showBrowserNotification({
          id: `trust:${reqId}`,
          channel: "trust",
          kind: "plugin",
          title: tr("Évaluer {0} ?", pluginName),
          body: tr("L’agent vous propose de publier un avis de fiabilité."),
          href: "/config/plugins?tab=policies",
          dedupeKey: `trust:${reqId}`,
        })
        playNotifySound()
        return
      }
      if (event.type === "session.deleted") {
        const props = event.properties as
          | { sessionID?: unknown; info?: { id?: unknown } }
          | undefined
        const id = props?.sessionID ?? props?.info?.id
        if (typeof id === "string") {
          armed.current.delete(id)
          replies.current.get(id)?.abort()
          replies.current.delete(id)
        }
        return
      }
      const armId = armsSession(event)
      if (armId && !armed.current.has(armId)) {
        armed.current.set(armId, Date.now())
      }
      const idleId = idleSessionId(event)
      if (!idleId) return
      const armedAt = armed.current.get(idleId)
      if (armedAt == null) return
      armed.current.delete(idleId)
      // A later idle event supersedes the older lookup for this thread.
      // Keep other threads independent, including across a viewport change.
      replies.current.get(idleId)?.abort()
      const request = new AbortController()
      replies.current.set(idleId, request)
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)])
      void deliverReply(idleId, armedAt, signal, openFromNative)
        .then((next) => {
          if (next && !signal.aborted) show(next)
        })
        .catch(() => {})
        .finally(() => {
          if (replies.current.get(idleId) === request) replies.current.delete(idleId)
        })
    })
  }, [mobile, subscribe, tr])

  if (mobile) {
    return (
      <div className="ob-toast-stack" aria-live="polite" aria-atomic="true">
        {toasts.map((item, index) => (
          <MobileToast
            key={item.delivery}
            toast={item}
            count={toasts.length - index}
            front={index === 0}
            onDismiss={dismiss}
            onOpenNotice={onOpenNotice}
          />
        ))}
      </div>
    )
  }

  return (
    <Snackbar
      key={toast?.delivery ?? "closed"}
      className="ob-reply-snack"
      open={toast != null}
      position="bottom-right"
      autoHideDuration={TOAST_MS}
      onClose={closeToast}
      message={
        toast ? (
          <span>
            <strong>{toast.notice.title}</strong>
            {toast.notice.body ? (
              <>
                <br />
                {toast.notice.body}
              </>
            ) : null}
          </span>
        ) : (
          ""
        )
      }
      action={
        toast ? (
          <Button
            size="small"
            variant="text"
            onClick={() => {
              onOpenNotice(toast.notice)
              closeToast()
            }}
          >
            {tr("Ouvrir")}
          </Button>
        ) : undefined
      }
    />
  )
}

function MobileToast({
  toast,
  count,
  front,
  onDismiss,
  onOpenNotice,
}: {
  toast: Toast
  count: number
  front: boolean
  onDismiss: (toast: Toast) => void
  onOpenNotice: (notice: NoticeItem) => void
}) {
  const { tr } = useDashboardText()
  const start = useRef<{ id: number; x: number; y: number } | null>(null)
  const moved = useRef(false)
  const [drag, setDrag] = useState<number | null>(null)
  const [focused, setFocused] = useState(false)
  const [exit, setExit] = useState<"left" | "right" | "down" | null>(null)

  // A newer delivery can cover the card before pointerup reaches it.
  useEffect(() => {
    if (!front) {
      start.current = null
      setDrag(null)
      setFocused(false)
    }
  }, [front])

  useEffect(() => {
    if (exit) {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
      const timer = setTimeout(
        () => onDismiss(toast),
        reduced.matches ? 0 : 180,
      )
      return () => clearTimeout(timer)
    }
    if (!front || drag !== null || focused) return
    const timer = setTimeout(() => setExit("down"), TOAST_MS)
    return () => clearTimeout(timer)
  }, [drag, exit, focused, front, onDismiss, toast])

  function cancel() {
    start.current = null
    setDrag(null)
  }

  return (
    <div className="ob-toast-layer" inert={!front || !!exit} data-exit={exit}>
      <fieldset
        aria-label="Notification"
        className="ob-toast-card"
        style={
          drag !== null && !exit
            ? {
                transform: `translateX(${drag}px)`,
                opacity: Math.max(0.35, 1 - Math.abs(drag) / 350),
                transition: "none",
              }
            : undefined
        }
        onFocus={(event) => {
          setFocused((event.target as Element).matches(":focus-visible"))
        }}
        onBlur={() => setFocused(false)}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return
          const { pointerId: id, clientX: x, clientY: y } = event
          // Capture on the original target so taps still reach the buttons.
          const target = event.target as Element
          target.setPointerCapture(id)
          start.current = { id, x, y }
          moved.current = false
          setDrag(0)
        }}
        onPointerMove={(event) => {
          const point = start.current
          if (point?.id !== event.pointerId) return
          const dx = event.clientX - point.x
          if (!moved.current) {
            if (Math.abs(dx) < 8) return
            if (Math.abs(event.clientY - point.y) > Math.abs(dx))
              return cancel()
            moved.current = true
          }
          setDrag(dx)
        }}
        onPointerUp={(event) => {
          const point = start.current
          if (point?.id !== event.pointerId) return
          const dx = event.clientX - point.x
          const threshold = Math.min(88, event.currentTarget.clientWidth * 0.24)
          if (moved.current && Math.abs(dx) >= threshold) {
            setExit(dx < 0 ? "left" : "right")
          }
          cancel()
        }}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onClickCapture={(event) => {
          if (moved.current && event.detail) event.stopPropagation()
        }}
      >
        <span className="ob-toast-icon">
          <NotificationsIcon width={20} height={20} />
          {count > 1 && <span className="ob-toast-count">{count}</span>}
        </span>
        <span className="ob-notice-main">
          <strong className="ob-notice-title-text">{toast.notice.title}</strong>
          {toast.notice.body && (
            <span className="ob-notice-body">{toast.notice.body}</span>
          )}
        </span>
        <button
          type="button"
          onClick={() => {
            setExit("down")
            onOpenNotice(toast.notice)
          }}
        >
          {tr("Ouvrir")}
        </button>
        <button
          type="button"
          aria-label={tr("Fermer la notification")}
          onClick={() => setExit("down")}
        >
          <CloseIcon width={20} height={20} />
        </button>
      </fieldset>
    </div>
  )
}
