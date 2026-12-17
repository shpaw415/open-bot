import { runDomAction } from "./action"
import { redactDashboardReceipt } from "./privacy"
import { findObnavElement, probeDocument } from "./probe"
import {
  type DashboardAction,
  type DashboardActionKind,
  isAllowedKey,
  unobservedDashboardAction,
} from "./receipts"

type FrameCommand = {
  token?: string
  op?: string
  params?: Record<string, unknown>
  timeoutMs?: number
}

function startFrameUiAgent() {
  if (typeof window === "undefined" || window.parent === window) return
  const boot = (window as unknown as { __openBotBoot?: { grant?: string; voiceFrame?: string } })
    .__openBotBoot
  const pathGrant =
    typeof location !== "undefined" && typeof location.pathname === "string"
      ? (location.pathname.split("/")[4] || "").slice(0, 20)
      : ""
  const grant = boot?.grant || boot?.voiceFrame || pathGrant
  if (!grant) return

  const channel = new MessageChannel()
  const port = channel.port1

  const reply = (token: string, receipt: unknown) => {
    try {
      port.postMessage({
        source: "open-bot-frame",
        type: "ob-ui-frame-reply",
        token,
        receipt: redactDashboardReceipt(receipt),
      })
    } catch {}
  }

  port.onmessage = async (event: MessageEvent<FrameCommand>) => {
    const cmd = event.data
    if (!cmd || typeof cmd !== "object" || typeof cmd.token !== "string") return
    const token = cmd.token
    const params = cmd.params && typeof cmd.params === "object" ? cmd.params : {}
    const timeoutMs =
      typeof cmd.timeoutMs === "number" && Number.isFinite(cmd.timeoutMs)
        ? Math.min(15_000, Math.max(500, cmd.timeoutMs))
        : 6_000
    const localDeadline = performance.now() + timeoutMs

    try {
      if (cmd.op === "read") {
        const view = probeDocument(document, {
          scopeKey: "frame",
          surface: "frame",
          selector: typeof params.selector === "string" ? params.selector : null,
          name: typeof params.name === "string" ? params.name : null,
          includeText: params.includeText !== false,
          includeRects: true,
        })
        reply(token, view)
        return
      }

      if (cmd.op === "rect" && typeof params.targetId === "string") {
        const el = findObnavElement(document, params.targetId, document, "frame")
        if (!el) {
          reply(token, { found: false })
          return
        }
        const r = el.getBoundingClientRect()
        reply(token, {
          found: true,
          rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
          label: (el.getAttribute("aria-label") || (el as HTMLElement).innerText || el.textContent || "").trim().slice(0, 120),
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
        })
        return
      }

      if (cmd.op === "act") {
        const kind = params.kind as DashboardActionKind
        let action: DashboardAction | null = null
        if (kind === "click" && typeof params.targetId === "string") {
          action = { kind: "click", targetId: params.targetId }
        } else if (
          kind === "type" &&
          typeof params.targetId === "string" &&
          typeof params.text === "string"
        ) {
          action = { kind: "type", targetId: params.targetId, text: params.text }
        } else if (
          kind === "select" &&
          typeof params.targetId === "string" &&
          typeof params.option === "string"
        ) {
          action = { kind: "select", targetId: params.targetId, option: params.option }
        } else if (
          kind === "scroll" &&
          (params.direction === "up" || params.direction === "down")
        ) {
          action = {
            kind: "scroll",
            direction: params.direction,
            pages: typeof params.pages === "number" ? params.pages : undefined,
            selector: typeof params.selector === "string" ? params.selector : undefined,
          }
        } else if (kind === "key" && typeof params.key === "string" && isAllowedKey(params.key)) {
          action = { kind: "key", key: params.key }
        }
        if (!action) {
          reply(token, {
            action: unobservedDashboardAction("click", undefined, true, "invalid_request"),
          })
          return
        }
        const targetEl =
          "targetId" in action
            ? findObnavElement(document, action.targetId, document, "frame")
            : null
        const targetRect = targetEl
          ? (() => {
              const r = targetEl.getBoundingClientRect()
              return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
            })()
          : undefined
        const observation = await runDomAction(document, action, {
          scopeRoot: document,
          scopeKey: "frame",
          localDeadline,
        })
        const view = probeDocument(document, {
          scopeKey: "frame",
          surface: "frame",
          includeText: true,
        })
        reply(token, { ...view, action: observation, ...(targetRect ? { targetRect } : {}) })
        return
      }

      reply(token, {
        action: unobservedDashboardAction("click", undefined, true, "invalid_request"),
      })
    } catch {
      reply(token, {
        action: unobservedDashboardAction("click", undefined, false, "observation_unavailable"),
      })
    }
  }

  // Frame-initiated MessageChannel handshake (zero outbound postMessage('*') from shell!).
  // Post on window load (matching plugin-frame-bridge voiceCall) so the parent listener is bound.
  const sendReady = () => {
    try {
      window.parent.postMessage(
        { source: "open-bot-frame", type: "ob-ui-frame-ready", frame: grant },
        "*",
        [channel.port2],
      )
    } catch {}
  }
  // Defer via setTimeout(0) after load so parent iframe `load` listeners settle first.
  const scheduleReady = () => {
    setTimeout(sendReady, 0)
  }
  if (document.readyState === "complete") scheduleReady()
  else window.addEventListener("load", scheduleReady, { once: true })
}

startFrameUiAgent()
