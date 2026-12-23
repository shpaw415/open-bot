import { parseDashboardRequest } from "../../../../packages/plugin-kit/src/dashboard-actions"
import { desktopFramesFrozen } from "./frame-lease"
// A WindowProxy survives navigation. For Desktop it must never fall back to
// postMessage after its private port is retired (including late async replies).
type FrameRef = { current: HTMLIFrameElement | null }
type Listener = (event: MessageEvent) => void
type Endpoint = {
  port: MessagePort | null
  accept: (data: unknown) => boolean
  pending: Set<string>
}
const endpoints = new WeakMap<Window, Endpoint | null>()
const listeners = new WeakMap<FrameRef, Set<Listener>>()

export function listenFrame(frame: FrameRef, listener: Listener) {
  let set = listeners.get(frame)
  if (!set) {
    set = new Set()
    listeners.set(frame, set)
  }
  set.add(listener)
  function receive(event: MessageEvent) {
    const source = frame.current?.contentWindow
    if (source && event.source === source && !endpoints.has(source))
      listener(event)
  }
  window.addEventListener("message", receive)
  return () => {
    set.delete(listener)
    window.removeEventListener("message", receive)
  }
}

export function sendToFrame(
  target: Window,
  message: unknown,
  targetOrigin = "*",
) {
  const endpoint = endpoints.get(target)
  if (endpoint === undefined) {
    target.postMessage(message, targetOrigin)
    return
  }
  if (!endpoint?.port || desktopFramesFrozen()) return
  const data = message as { id?: string; ok?: boolean }
  if (data.id && typeof data.ok === "boolean") endpoint.pending.delete(data.id)
  endpoint.port.postMessage(message)
}

export function bindDesktopFrame(
  frame: FrameRef,
  proof: string,
  accept: Endpoint["accept"],
) {
  const peer = frame.current?.contentWindow
  if (!peer || !proof) throw new Error("Missing desktop frame")
  const endpoint: Endpoint = { port: null, accept, pending: new Set() }
  endpoints.set(peer, endpoint)
  let resetAt = 0
  let count = 0
  function bootstrap(event: MessageEvent) {
    if (
      !peer ||
      event.source !== peer ||
      peer !== frame.current?.contentWindow ||
      event.origin !== "null" ||
      event.data?.type !== "ob-desk-connect" ||
      event.data?.proof !== proof ||
      event.ports.length !== 1 ||
      endpoint.port
    )
      return
    const port = event.ports[0]
    endpoint.port = port
    window.removeEventListener("message", bootstrap)
    port.onmessage = (request) => {
      if (
        desktopFramesFrozen() ||
        frame.current?.contentWindow !== peer ||
        endpoints.get(peer) !== endpoint
      )
        return
      const data = request.data
      if (
        !data ||
        data.source !== "open-bot-frame" ||
        typeof data.type !== "string"
      )
        return
      const now = Date.now()
      if (now >= resetAt) {
        count = 0
        resetAt = now + 1000
      }
      const id =
        typeof data.id === "string" && data.id.length <= 128 ? data.id : ""
      const call =
        id &&
        /^(pane-|db-|ai-request$|pack-db-|storage-|images-|ob-surface$|agent-request$|resource-(share|pickFolder|pickFile)$|apps-(list|list-intents|open|embed|verify-files|request)$|vault-request$)/.test(
          data.type,
        )
      if (call && endpoint.pending.has(id)) return
      // A stop can arrive during a burst of input or telemetry. Dropping a
      // partial release would leave its source live on the sibling's peer.
      // The dashboard coordinator owns its single pending review and replay
      // cache. Never reserve a generic pending slot before its frame checks.
      const dashboard = data.type === "dashboard-action" && id && !request.ports.length
        ? parseDashboardRequest(data.request) : null
      const stopDashboard = dashboard && (dashboard.op || dashboard.enabled === false)
      const release =
        data.type === "media-release" &&
        id &&
        !request.ports.length &&
        (data.kind === undefined ||
          data.kind === "audio" ||
          data.kind === "video") &&
        Object.keys(data).every((key) =>
          ["source", "type", "id", "kind"].includes(key),
        )
      if (
        (++count > 256 && !release && !stopDashboard) ||
        !endpoint.accept(data) ||
        (call && endpoint.pending.size >= 64)
      ) {
        for (const p of request.ports) p.close()
        if (id && count <= 257)
          port.postMessage({
            source: "open-bot-shell",
            id,
            ok: false,
            error: {
              code: count > 256 ? "rate_limited" : "unavailable",
              message: "Desktop window unavailable",
            },
          })
        return
      }
      if (call) endpoint.pending.add(id)
      const delivery = {
        data,
        source: peer,
        origin: "null",
        ports: request.ports,
      } as MessageEvent
      for (const listener of [...(listeners.get(frame) ?? [])])
        listener(delivery)
    }
  }
  window.addEventListener("message", bootstrap)
  return () => {
    window.removeEventListener("message", bootstrap)
    endpoint.port?.close()
    if (endpoints.get(peer) === endpoint) endpoints.set(peer, null)
  }
}
