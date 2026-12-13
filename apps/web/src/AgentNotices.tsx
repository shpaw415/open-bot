import Button from "@shpaw415/mui-lite/Button"
import Snackbar from "@shpaw415/mui-lite/Snackbar"
import { useCallback, useEffect, useRef, useState } from "react"
import { api } from "./api"
import type { ChatMessage } from "./chat-view"
import { useEventStream, useMobile } from "./hooks"
import { CloseIcon, NotificationsIcon } from "./icons"
import {
  type NoticeInput,
  noticeFromHardwareEvent,
  noticeFromPermissionEvent,
  noticeFromPluginEvent,
  noticeFromQuestionEvent,
  noticeFromSecurityEvent,
  pushNotice,
  type QuestionNoticeProps,
} from "./notices"
import {
  armsSession,
  claimNotice,
  freshReply,
  getNoticeFocus,
  idleSessionId,
  noteThreadUnread,
  shouldNotify,
} from "./notify"
import { playNotifySound } from "./notify-sound"

type Toast = {
  id: string
  delivery: string
  title: string
  body: string
  sessionId: string
}

// Several notices of the same kind can arrive in the same millisecond.
let sequence = 0
const TOAST_MS = 6000

function sessionTitle(body: unknown): string {
  if (!body || typeof body !== "object") return "open-bot"
  const title = (body as { title?: unknown }).title
  return typeof title === "string" && title.trim() ? title.trim() : "open-bot"
}

function watching(sessionId: string): boolean {
  const focus = getNoticeFocus()
  return !shouldNotify({
    hidden: document.hidden,
    path: focus.path,
    tab: focus.tab,
    viewingSessionId: focus.sessionId,
    replySessionId: sessionId,
  })
}

function showNative(
  title: string,
  body: string,
  sessionId: string,
  onOpen: (sessionId: string) => void,
) {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return
  try {
    const note = new Notification(title, { body, tag: `ob-${sessionId}` })
    note.onclick = () => {
      window.focus()
      onOpen(sessionId)
      note.close()
    }
  } catch {}
}

/**
 * One delivery path for every notified event: the shared notice store (bell
 * panel), the toast, the notify sound, and the native notification
 * when the user granted it. Dedup stays in claimNotice — every consumer of
 * the same event runs once.
 */
function deliver(
  notice: NoticeInput,
  onOpen: (sessionId: string) => void,
): Toast {
  const stored = pushNotice(notice)
  playNotifySound()
  showNative(stored.title, stored.body, stored.sessionId ?? "open-bot", onOpen)
  return {
    id: stored.id,
    delivery: notice.id,
    title: stored.title,
    body: stored.body,
    sessionId: stored.sessionId ?? "",
  }
}

async function deliverReply(
  sessionId: string,
  armedAt: number,
  onOpen: (sessionId: string) => void,
): Promise<Toast | null> {
  if (watching(sessionId)) return null
  const [messageBody, sessionBody] = await Promise.all([
    api<unknown>(`/api/opencode/session/${sessionId}/message`).catch(
      () => null,
    ),
    api<unknown>(`/api/opencode/session/${sessionId}`).catch(() => null),
  ])
  if (!Array.isArray(messageBody)) return null
  const reply = freshReply(messageBody as ChatMessage[], armedAt)
  if (!reply || watching(sessionId)) return null
  noteThreadUnread(sessionId)
  if (!claimNotice(localStorage, reply.id)) return null
  return deliver(
    {
      id: reply.id,
      kind: "reply",
      title: sessionTitle(sessionBody),
      body: reply.text,
      sessionId,
    },
    onOpen,
  )
}

export function AgentNotices({
  onOpen,
}: {
  onOpen: (sessionId: string) => void
}) {
  const { subscribe } = useEventStream(true)
  const armed = useRef(new Map<string, number>())
  const onOpenRef = useRef(onOpen)
  const [toasts, setToasts] = useState<Toast[]>([])
  const mobile = useMobile()
  const toast = toasts[0]
  const dismiss = useCallback((item: Toast) => {
    setToasts((current) => current.filter((entry) => entry !== item))
  }, [])
  const closeToast = useCallback(() => {
    setToasts((current) => (current[0] === toast ? [] : current))
  }, [toast])
  onOpenRef.current = onOpen

  useEffect(() => {
    function show(next: Toast) {
      // Refresh repeats in place of their old delivery. Bound interruptions
      // during bursts; the bell keeps the full history independently.
      setToasts((current) =>
        mobile
          ? [next, ...current.filter((item) => item.id !== next.id)].slice(0, 6)
          : [next],
      )
    }
    return subscribe((event) => {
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
        show(deliver(noticeFromSecurityEvent(props, id), () => {}))
        return
      }
      if (event.type === "plugin.notice") {
        const props = event.properties as
          | {
              pluginId?: unknown
              name?: unknown
              title?: unknown
              body?: unknown
            }
          | undefined
        const id = `plugin-notice-${++sequence}`
        show(deliver(noticeFromPluginEvent(props, id), () => {}))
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
        show(deliver(noticeFromHardwareEvent(props, id), () => {}))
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
        show(deliver(noticeFromPermissionEvent(props, id), () => {}))
        return
      }
      if (event.type === "question.reminder") {
        // An agent still waiting on the user: opening the notice lands in
        // the conversation where the request is answered.
        const props = event.properties as QuestionNoticeProps | undefined
        const id = `question-reminder-${++sequence}`
        show(
          deliver(noticeFromQuestionEvent(props, id), (sessionId) =>
            onOpenRef.current(sessionId),
          ),
        )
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
      void deliverReply(idleId, armedAt, (id) => onOpenRef.current(id))
        .then((next) => {
          if (next) show(next)
        })
        .catch(() => {})
    })
  }, [mobile, subscribe])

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
            onOpen={onOpen}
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
            <strong>{toast.title}</strong>
            <br />
            {toast.body}
          </span>
        ) : (
          ""
        )
      }
      action={
        toast?.sessionId ? (
          <Button
            size="small"
            variant="text"
            onClick={() => {
              onOpen(toast.sessionId)
              closeToast()
            }}
          >
            Open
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
  onOpen,
}: {
  toast: Toast
  count: number
  front: boolean
  onDismiss: (toast: Toast) => void
  onOpen: (sessionId: string) => void
}) {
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
          <strong className="ob-notice-title-text">{toast.title}</strong>
          {toast.body && <span className="ob-notice-body">{toast.body}</span>}
        </span>
        {toast.sessionId && (
          <button
            type="button"
            onClick={() => {
              setExit("down")
              onOpen(toast.sessionId)
            }}
          >
            Open
          </button>
        )}
        <button
          type="button"
          aria-label="Dismiss notification"
          onClick={() => setExit("down")}
        >
          <CloseIcon width={20} height={20} />
        </button>
      </fieldset>
    </div>
  )
}
