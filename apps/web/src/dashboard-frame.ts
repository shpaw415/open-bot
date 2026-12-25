import { useContext, useLayoutEffect, useRef, type RefObject } from "react"
import {
  dashboardCapabilities,
  parseDashboardRequest,
} from "../../../packages/plugin-kit/src/dashboard-actions"
import { DashboardContext, useDashboardPlugin } from "./dashboard-host"
import { listenFrame, sendToFrame } from "./desktop/frame-transport"
import { sameDocument, type DesktopPeer } from "./desktop/peer"
import type { PluginTab } from "./plugin-tabs"
import type { WindowId } from "./plugin-storage"

const safeErrors = new Set([
  "invalid_request",
  "unavailable",
  "busy",
  "denied",
  "rate_limited",
  "timeout",
  "dirty_form",
  "stale_context",
])

export function useDashboardFrame(
  frame: RefObject<HTMLIFrameElement | null>,
  src: string,
  isolated: boolean,
  tab: PluginTab,
  identity: string,
  allowed: boolean,
  peer?: DesktopPeer,
  windowId?: WindowId,
) {
  const host = useContext(DashboardContext)
  const plugin = useDashboardPlugin(
    tab.pluginId,
    tab.installId,
    tab.frameRevision,
  )
  const live = useRef({ peer, allowed, plugin, windowId })
  live.current = { peer, allowed, plugin, windowId }
  const grants = plugin?.manifest.permissions?.dashboardActions
  const accountGrants = plugin?.manifest.permissions?.providerAccounts
  const ready =
    !!host &&
    !!plugin &&
    (!!grants?.length || !!accountGrants?.length) &&
    host.props.identity === identity
  useLayoutEffect(() => {
    const element = frame.current
    if (!ready || !element || !src || !host || !plugin) return
    const url = new URL(src, location.href)
    const grant = url.pathname.split("/")[4]?.slice(0, 20)
    if (!grant) return
    const expected = isolated ? url.origin : "null"
    const seen = new Set<string>()
    let owner = new AbortController()
    const reset = () => {
      owner.abort()
      owner = new AbortController()
      seen.clear()
    }
    const off = listenFrame(frame, (event) => {
      const data = event.data
      if (
        event.origin !== expected ||
        data?.source !== "open-bot-frame" ||
        (data.type !== "dashboard-action" &&
          data.type !== "ob-accounts-request") ||
        !event.source ||
        event.source !== element.contentWindow
      )
        return
      const { id } = data
      const target = element.contentWindow
      const current = owner
      const handle = live.current.peer?.handle()
      const valid = () =>
        !current.signal.aborted &&
        target === frame.current?.contentWindow &&
        sameDocument(live.current.peer, handle) &&
        live.current.plugin?.frameRevision === plugin.frameRevision
      if (
        !target ||
        !valid() ||
        typeof id !== "string" ||
        !id ||
        id.length > 128
      )
        return
      const port = event.ports[0]
      const reply = (body: object) => {
        const message = { source: "open-bot-shell", id, ...body }
        if (valid()) {
          if (port) port.postMessage(message)
          else if (handle) sendToFrame(target, message)
        }
        port?.close()
      }
      const deny = (code: string) =>
        reply({ ok: false, error: { code, message: code } })
      const available = () =>
        valid() &&
        live.current.allowed &&
        (!live.current.peer || live.current.peer.shown())

      if (data.type === "ob-accounts-request") {
        if (
          data.frame !== grant ||
          event.ports.length !== (handle ? 0 : 1) ||
          Object.keys(data).some(
            (k) => !["source", "type", "id", "request", "frame"].includes(k),
          )
        )
          return deny("invalid_request")
        if (seen.has(id) || seen.size >= 4096) return deny("invalid_request")
        seen.add(id)
        if (
          !available() ||
          (live.current.peer && !live.current.peer.active())
        )
          return deny("unavailable")
        void host
          .requestAccounts(
            {
              plugin,
              owner: current,
              signal: current.signal,
              valid: available,
              windowId: live.current.windowId,
            },
            data.request,
          )
          .then(
            (value) => reply({ ok: true, value }),
            (e) =>
              deny(safeErrors.has(e?.message) ? e.message : "unavailable"),
          )
        return
      }

      const request = parseDashboardRequest(data.request)
      if (
        data.frame !== grant ||
        !request ||
        event.ports.length !== (handle ? 0 : 1) ||
        Object.keys(data).some(
          (k) => !["source", "type", "id", "request", "frame"].includes(k),
        )
      )
        return deny("invalid_request")
      const stopping = !!request.op || request.enabled === false
      if (seen.has(id) || (!stopping && seen.size >= 4096))
        return deny("invalid_request")
      if (!stopping) seen.add(id)
      if (
        !stopping &&
        (!available() || (live.current.peer && !live.current.peer.active()))
      )
        return deny("unavailable")
      void host
        .request(
          {
            plugin,
            owner: current,
            signal: current.signal,
            valid: available,
            windowId: live.current.windowId,
          },
          request,
        )
        .then(
          (value) => reply({ ok: true, value }),
          (e) => deny(safeErrors.has(e?.message) ? e.message : "unavailable"),
        )
    })
    element.addEventListener("load", reset)
    return () => {
      off()
      element.removeEventListener("load", reset)
      reset()
    }
  }, [
    frame,
    host,
    src,
    isolated,
    ready,
    tab.frameRevision,
    tab.installId,
    identity,
  ])
  if (!ready || !allowed) return []
  return [
    ...(grants?.length ? dashboardCapabilities(grants) : []),
    ...(accountGrants?.includes("read") ? ["accounts.list"] : []),
    ...(accountGrants?.includes("switch") ? ["accounts.requestSwitch"] : []),
  ]
}
