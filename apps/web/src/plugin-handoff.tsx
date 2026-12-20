import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import type { RefObject } from "react"
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { AppResource } from "../../../packages/plugin-kit/src/shell"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import type { PluginCardBlock } from "./chat-view"
import { listenFrame, sendToFrame } from "./desktop/frame-transport"
import { type DesktopPeer, sameDocument, soleReview } from "./desktop/peer"
import { overlayDepth } from "./dialog-a11y"
import { MoreVertIcon } from "./icons"
import { pluginActionUrl } from "./plugin-actions"
import type { Command } from "./plugin-commands"
import type { PluginPanelLaunch } from "./plugin-panel"
import type { PluginTab } from "./plugin-tabs"
import { threadInfo } from "./thread-info"

export type PluginInput =
  | { kind: "resource"; mode: "open" | "send"; resource: AppResource }
  | { kind: "message" | "selection"; text: string }
  | { kind: "card"; type: string; data: Record<string, unknown> }

type Delivery = {
  windowId?: string
  document?: string
  chatEpoch?: number
  revision?: string
  path?: string | null
  installId?: string
  id: string
  expires: number
  tab: string
  action: string
  thread: string
  command: string
  input: PluginInput
}

type AgentSend = (text: string) => Promise<"sent" | "queued">

// Classic has one slot. Desktop reserves each launch once, then binds the
// slot to the first authorized document of its selected instance.
export function createHandoff(desktop = false) {
  const pending = new Map<string, Delivery>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const chats = new Map<string, AgentSend>()
  let currentThread = ""
  let chatEpoch = 0
  function discard(id: string) {
    clearTimeout(timers.get(id))
    timers.delete(id)
    pending.delete(id)
  }
  function clear() {
    for (const id of pending.keys()) discard(id)
  }
  function lookup(id: string) {
    const item = pending.get(id)
    if (item && item.expires <= Date.now()) {
      discard(id)
      return
    }
    return item
  }
  function dropDesktop(windowId: string) {
    for (const item of pending.values())
      if (item.windowId === windowId) discard(item.id)
  }
  // A blank composer and a closed Chat have no sender to register. Invalidate
  // immediately on selection changes, including A → blank → A before input-ready.
  function desktopSelection(thread: string) {
    if (!desktop || thread === currentThread) return
    currentThread = thread
    chatEpoch++
    chats.clear()
    for (const item of pending.values()) if (item.thread) discard(item.id)
  }
  return {
    desktop,
    desktopSelection,
    clear,
    discard,
    dropDesktop,
    stage(cmd: Command, thread: string, input: PluginInput) {
      if ("run" in cmd.target) throw new Error("Expected an app destination")
      if (
        input.kind === "resource" &&
        (cmd.target.thread || thread || !cmd.installId)
      )
        throw new Error("Invalid file destination")
      if (desktop && thread && thread !== currentThread) return ""
      if (!desktop) clear()
      // Eight reserved windows and at most one in-flight review.
      if (pending.size >= 9) return ""
      const id = crypto.getRandomValues(new Uint32Array(4)).join("-")
      const command = cmd.id.slice(cmd.target.pluginId.length + 1)
      pending.set(id, {
        id,
        expires: Date.now() + 60_000,
        tab: cmd.target.tabKey,
        action: cmd.target.plainTab
          ? cmd.target.pluginId + ":"
          : cmd.target.key,
        installId:
          desktop || input.kind === "resource" ? cmd.installId : undefined,
        revision: cmd.frameRevision,
        chatEpoch,
        path: cmd.target.path,
        thread,
        command,
        input,
      })
      timers.set(
        id,
        setTimeout(() => discard(id), 60_000),
      )
      const url = pluginActionUrl(cmd.target, thread)
      return `${url}${url.includes("?") ? "&" : "?"}obshare=${id}`
    },
    reserveDesktop(
      id: string,
      windowId: string,
      tab: PluginTab,
      launch: PluginPanelLaunch,
    ) {
      const item = lookup(id)
      if (
        !desktop ||
        !item ||
        item.windowId ||
        !windowId.startsWith("desk:") ||
        id !== launch.shareId ||
        !item.installId ||
        !item.revision ||
        item.installId !== tab.installId ||
        item.revision !== tab.frameRevision ||
        item.tab !== tab.key ||
        item.thread !== (launch.threadId ?? "") ||
        item.action !== tab.pluginId + ":" + (launch.actionId ?? "") ||
        item.path !== launch.path
      )
        return false
      for (const other of pending.values())
        if (other.windowId === windowId && lookup(other.id)) return false
      item.windowId = windowId
      return true
    },
    bindDocument(id: string, windowId: string, handle: string) {
      const item = lookup(id)
      if (!item || !handle || !desktop || item.windowId !== windowId)
        return false
      if (item.document && item.document !== handle) {
        discard(id)
        return false
      }
      item.document = handle
      return true
    },
    take(
      id: string,
      tab: string,
      action: string,
      thread: string,
      installId?: string,
      peer?: DesktopPeer,
      revision?: string,
    ) {
      const item = lookup(id)
      if (
        !item ||
        desktop !== !!peer ||
        (peer &&
          (!item.document ||
            item.document !== peer.handle() ||
            item.windowId !== peer.windowId ||
            item.revision !== revision ||
            !peer.shown())) ||
        (item.installId && item.installId !== installId) ||
        item.tab !== tab ||
        item.action !== action ||
        item.thread !== thread
      )
        return null
      // A recipient may have acquired unsaved changes since selection.
      // Once the conversation changes, never replay into it, even on return.
      if (
        peer?.dirty ||
        (peer && thread && (!chats.has(thread) || item.chatEpoch !== chatEpoch))
      ) {
        discard(id)
        return null
      }
      const { command, input } = item
      discard(id)
      return { command, threadId: thread, ...input }
    },
    get chatEpoch() {
      return chatEpoch
    },
    register(thread: string, send: AgentSend) {
      if (desktop && (!thread || thread !== currentThread)) return () => {}
      chats.set(thread, send)
      return () => {
        if (chats.get(thread) === send) chats.delete(thread)
      }
    },
    chat(thread: string) {
      return chats.get(thread)
    },
  }
}

export const Handoff = createContext<ReturnType<typeof createHandoff> | null>(
  null,
)
export function HandoffProvider({
  children,
  fr,
  desktop = false,
}: {
  desktop?: boolean
  children: ReactNode
  fr: boolean
}) {
  const host = useMemo(() => createHandoff(desktop), [desktop])
  useEffect(() => host.clear, [host])
  return (
    <Handoff.Provider value={host}>
      <French.Provider value={fr}>{children}</French.Provider>
    </Handoff.Provider>
  )
}
export const French = createContext(false)

type Review = {
  handle?: string
  chatEpoch?: number
  id: string
  text: string
  thread: string
  action: string
  src: string
  resultType?: string
  expires: number
}

export function usePluginHandoff(
  tab: PluginTab,
  launch: PluginPanelLaunch | null,
  frame: RefObject<HTMLIFrameElement | null>,
  src: string,
  peer?: DesktopPeer,
) {
  const currentPeer = useRef(peer)
  currentPeer.current = peer
  const host = useContext(Handoff)
  const fr = useContext(French)
  const [request, setRequest] = useState<Review | null>(null)
  const [busy, setBusy] = useState(false)
  const current = useRef<Review | null>(null)
  const sending = useRef(false)
  const inputReady = useRef("")
  const action = launch?.actionId ?? ""
  const thread = launch?.threadId ?? ""
  const allowed = Boolean(
    thread && action && tab.agentActions?.includes(action),
  )
  const active =
    request &&
    request.src === src &&
    sameDocument(peer, request.handle) &&
    (!peer || request.chatEpoch === host?.chatEpoch) &&
    (!peer || peer.active()) &&
    request.thread === thread &&
    request.action === action &&
    allowed &&
    (!request.resultType || tab.resultTypes?.includes(request.resultType))
  const reply = useCallback(
    (id: string, result: object) => {
      const target = frame.current?.contentWindow
      if (target)
        sendToFrame(target, { source: "open-bot-shell", id, ...result })
    },
    [frame],
  )
  const finish = useCallback(
    (item: Review, result: object) => {
      if (current.current !== item) return
      current.current = null
      sending.current = false
      setRequest(null)
      setBusy(false)
      if (sameDocument(currentPeer.current, item.handle)) reply(item.id, result)
    },
    [reply],
  )
  const cancel = useCallback(
    (item: Review) => {
      finish(item, {
        ok: false,
        error: { code: "cancelled", message: "Request cancelled or expired" },
      })
    },
    [finish],
  )
  useEffect(() => {
    if (!request || busy) return
    if (!active) {
      cancel(request)
      return
    }
    const timer = setTimeout(
      () => cancel(request),
      Math.max(0, request.expires - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [request, active, busy, cancel])
  useEffect(() => {
    if (!host || !src) return
    function bind() {
      const owner = currentPeer.current
      const handle = owner?.handle()
      if (owner && handle && launch?.shareId)
        host?.bindDocument(launch.shareId, owner.windowId, handle)
    }
    function deliver() {
      bind()
      if (
        !host ||
        !launch?.shareId ||
        inputReady.current !== src ||
        peer?.visible === false
      )
        return
      const target = frame.current?.contentWindow
      if (!target) return
      const input = host.take(
        launch.shareId,
        tab.key,
        `${tab.pluginId}:${action}`,
        thread,
        tab.installId,
        currentPeer.current,
        tab.frameRevision,
      )
      if (input)
        sendToFrame(target, {
          source: "open-bot-shell",
          type: "ob-input",
          input,
        })
    }
    function receive(event: MessageEvent) {
      if (!event.source || event.source !== frame.current?.contentWindow) return
      const data = event.data
      if (data?.source !== "open-bot-frame") return
      if (data.type === "ob-ready" || data.type === "input-closed") {
        bind()
        inputReady.current = ""
        return
      }
      if (data.type === "input-ready") {
        inputReady.current = src
        deliver()
        return
      }
      if (
        data.type !== "agent-request" ||
        typeof data.id !== "string" ||
        !data.id
      )
        return
      const { id, text, resultType } = data
      const deny = (code: string) =>
        reply(id, { ok: false, error: { code, message: code } })
      if (
        !allowed ||
        (currentPeer.current && !currentPeer.current.active()) ||
        thread !== data.thread ||
        !host?.chat(thread) ||
        frame.current?.closest("[hidden]") ||
        document.hidden
      )
        return deny("unavailable")
      if (current.current || overlayDepth()) return deny("busy")
      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.length > 8000 ||
        (resultType !== undefined &&
          (typeof resultType !== "string" ||
            !tab.resultTypes?.includes(resultType)))
      )
        return deny("invalid_request")
      const item = {
        handle: currentPeer.current?.handle(),
        chatEpoch: host.chatEpoch,
        id,
        text,
        thread,
        action,
        src,
        resultType,
        expires: Date.now() + 120000,
      }
      current.current = item
      setRequest(item)
    }
    const off = listenFrame(frame, receive)
    deliver()
    return off
  }, [
    host,
    thread,
    action,
    allowed,
    frame,
    launch?.shareId,
    peer?.visible,
    tab.frameRevision,
    src,
    tab.key,
    tab.installId,
    tab.pluginId,
    tab.resultTypes,
    reply,
  ])
  if (!request || !active) return null
  const suffix = request.resultType
    ? `\n\nReturn the result as a fenced block labelled plugin-card with this JSON shape: ${JSON.stringify({ plugin: tab.pluginId, type: request.resultType, data: {} })}. Fill data with the result fields.`
    : ""
  async function send(item: Review) {
    if (current.current !== item || sending.current) return
    const chat = host?.chat(item.thread)
    if (
      !chat ||
      Date.now() >= item.expires ||
      (peer &&
        (document.hidden ||
          !peer.active() ||
          !sameDocument(peer, item.handle) ||
          item.chatEpoch !== host?.chatEpoch))
    )
      return cancel(item)
    sending.current = true
    setBusy(true)
    try {
      const status = await chat(item.text.trim() + suffix)
      finish(item, { ok: true, value: { status } })
    } catch {
      finish(item, {
        ok: false,
        error: {
          code: "unconfirmed",
          message: "Check the conversation before retrying",
        },
      })
    }
  }
  const title = fr ? "Envoyer à l’assistant ?" : "Send to assistant?"
  return (
    <AccessibleDialog
      open
      uiProtected
      aria-label={title}
      suspendEscape={busy}
      onClose={() => {
        if (!busy) cancel(request)
      }}
    >
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <p>
          {tab.pluginName} →{" "}
          {threadInfo(thread)?.title ||
            (fr ? "Conversation ouverte" : "Open conversation")}
        </p>
        <textarea
          aria-label={fr ? "Message" : "Message to send"}
          disabled={busy}
          rows={6}
          maxLength={8000}
          style={{
            width: "100%",
            minWidth: "min(65vw,360px)",
            boxSizing: "border-box",
            font: "inherit",
            background: "var(--ob-app-bg)",
            color: "var(--ob-text)",
            border: "1px solid var(--ob-border)",
            borderRadius: 8,
            padding: 10,
          }}
          value={request.text}
          onChange={(event) => {
            const item = { ...request, text: event.target.value }
            current.current = item
            setRequest(item)
          }}
        />
        {suffix && (
          <details>
            <summary>
              {fr
                ? "Réponse sous forme de carte dans la conversation"
                : "Show the reply as a card in chat"}
            </summary>
            <small style={{ overflowWrap: "anywhere" }}>{suffix}</small>
          </details>
        )}
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={() => cancel(request)}>
          {fr ? "Annuler" : "Cancel"}
        </Button>
        <Button
          variant="contained"
          disabled={busy || !request.text.trim()}
          onClick={(e) => {
            if (!e.isTrusted || (peer && !soleReview(e.currentTarget))) return
            void send(request)
          }}
        >
          {fr ? "Envoyer" : "Send"}
        </Button>
      </DialogActions>
    </AccessibleDialog>
  )
}

type Share = {
  input: Exclude<PluginInput, { kind: "resource" }>
  commands: Command[]
}
type ShareContext = {
  message: Command[]
  selection: Command[]
  review: (item: Share) => void
}
const Sharing = createContext<ShareContext | null>(null)

export function ChatSharing({
  thread,
  commands,
  open,
  children,
}: {
  thread: string
  commands: Command[]
  open?: (url: string, width: number | null) => void
  children: ReactNode
}) {
  const host = useContext(Handoff)
  const fr = useContext(French)
  const [share, review] = useState<(Share & { thread: string }) | null>(null)
  const enabled = Boolean(host && open && thread)
  const value = useMemo(
    () =>
      enabled
        ? {
            message: commands.filter(
              (c) => c.target.thread && c.slots.includes("message.actions"),
            ),
            selection: commands.filter(
              (c) => c.target.thread && c.slots.includes("selection.actions"),
            ),
            review: (item: Share) => review({ ...item, thread }),
          }
        : null,
    [commands, enabled, thread],
  )
  // A different conversation, install revision or disabled plugin cancels review.
  const current =
    share &&
    share.thread === thread &&
    enabled &&
    share.commands.every((c) => commands.includes(c))
      ? share
      : null
  useEffect(() => {
    if (share && !current) review(null)
  }, [share, current])
  const input = current?.input
  const preview = useMemo(() => {
    if (input?.kind !== "card") return input?.text ?? ""
    try {
      return JSON.stringify(input.data)
    } catch {
      return null
    }
  }, [input])
  const title =
    input?.kind === "selection"
      ? fr
        ? "Partager la sélection"
        : "Share selection"
      : input?.kind === "card"
        ? fr
          ? "Partager le résultat"
          : "Share result"
        : fr
          ? "Partager le message"
          : "Share message"
  return (
    <Sharing.Provider value={value}>
      {children}
      {current && input && (
        <AccessibleDialog
          open
          uiProtected
          aria-label={title}
          onClose={() => review(null)}
        >
          <DialogTitle>{title}</DialogTitle>
          <DialogContent>
            {!current.commands.length && (
              <p>
                {fr
                  ? "Sélectionnez un passage du message à partager."
                  : "Select some text in the message to share it."}
              </p>
            )}
            {preview === null || preview.length > 16000 ? (
              <p role="alert">
                {fr
                  ? "Contenu trop long. Sélectionnez un passage plus court."
                  : "Too much to share. Select a shorter excerpt."}
              </p>
            ) : (
              <>
                <div
                  style={{
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                    maxHeight: "30vh",
                    overflowY: "auto",
                    marginBottom: 16,
                  }}
                >
                  {input.kind === "card"
                    ? Object.entries(input.data).map(([key, value]) => (
                        <p key={key}>
                          <strong>{key}: </strong>
                          {typeof value === "string"
                            ? value
                            : JSON.stringify(value)}
                        </p>
                      ))
                    : preview}
                </div>
                {current.commands.map((cmd) => (
                  <Button
                    key={cmd.id}
                    variant="outlined"
                    sx={{ display: "block", my: 1 }}
                    onClick={(e) => {
                      if (!e.isTrusted) return
                      if (
                        !host ||
                        !open ||
                        (host.desktop && !soleReview(e.currentTarget))
                      )
                        return
                      review(null)
                      const url = host.stage(cmd, thread, input)
                      if (url) open(url, cmd.target.width)
                    }}
                  >
                    {fr ? "Envoyer à" : "Send to"} {cmd.target.pluginName} ·{" "}
                    {cmd.title}
                  </Button>
                ))}
              </>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => review(null)}>
              {fr ? "Annuler" : "Cancel"}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </Sharing.Provider>
  )
}

export function selectedText(root: HTMLElement | null) {
  const selection = window.getSelection()
  if (
    !root ||
    !selection ||
    selection.isCollapsed ||
    !root.contains(selection.anchorNode) ||
    !root.contains(selection.focusNode)
  )
    return ""
  return selection.toString().trim()
}

export function useMessageSharing(text: string, enabled: boolean) {
  const share = useContext(Sharing)
  const fr = useContext(French)
  const content = useRef<HTMLDivElement>(null)
  if (!enabled || !share || (!share.message.length && !share.selection.length))
    return { content, show: undefined, button: null }
  function show() {
    if (!share) return false
    const selection = selectedText(content.current)
    if (selection) {
      if (!share.selection.length) return false
      share.review({
        commands: share.selection,
        input: { kind: "selection", text: selection },
      })
    } else {
      if (!share.message.length) return false
      share.review({
        commands: share.message,
        input: { kind: "message", text },
      })
    }
    return true
  }
  const label = fr ? "Partager avec une application" : "Share with an app"
  return {
    content,
    show,
    button: (
      <IconButton
        size="small"
        title={label}
        aria-label={label}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (!show()) {
            if (share.message.length)
              share.review({
                commands: share.message,
                input: { kind: "message", text },
              })
            else
              share.review({
                commands: [],
                input: { kind: "selection", text: "" },
              })
          }
        }}
      >
        <MoreVertIcon width={16} height={16} />
      </IconButton>
    ),
  }
}

export function CardActions({
  block,
  commands,
}: {
  block: PluginCardBlock
  commands: Command[]
}) {
  const share = useContext(Sharing)
  if (!share || !block.plugin || !commands.length) return null
  return (
    <>
      {commands
        .filter(
          (cmd) => cmd.target.pluginId === block.plugin && cmd.target.thread,
        )
        .map((cmd) => (
          <Button
            key={cmd.id}
            size="small"
            variant="outlined"
            onClick={() =>
              share.review({
                commands: [cmd],
                input: { kind: "card", type: block.type, data: block.data },
              })
            }
          >
            {cmd.title} · {cmd.target.pluginName}
          </Button>
        ))}
    </>
  )
}
