import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react"
import type { WindowHost } from "../plugin-window"
import {
  type DesktopGrant,
  desktopFramesFrozen,
  retireFrame,
  watchLease,
} from "./frame-lease"
import { bindDesktopFrame, sendToFrame } from "./frame-transport"
import type { DesktopPeer } from "./peer"

type Blocked = "expired" | "revoked" | "timeout" | "navigated"
const quiet =
  /^(input-ready$|input-closed$|storage-|db-|pack-db-|pane-(save|restore|status|dirty|title)$|apps-(register|unregister|result)$|media-release$|geo-clear$)/
const validFields: Record<string, string[]> = {
  "pane-close": [],
  "pane-focus": [],
  "pane-minimize": [],
  "pane-maximize": [],
  "pane-navigate": ["path"],
  "pane-snap": ["placement"],
  "pane-dirty": ["dirty"],
  "pane-title": ["title"],
  "pane-save": ["thread", "value"],
  "pane-restore": ["thread"],
  "pane-status": ["command", "label", "progress"],
  "pane-open": ["tab", "params", "path"],
}

export function useDesktopFrame(
  frame: RefObject<HTMLIFrameElement | null>,
  host: WindowHost | null,
  grant: DesktopGrant | undefined,
  bound: boolean,
) {
  const desktop = host?.desktop
  const state = useRef(desktop)
  state.current = desktop
  const live = useRef<DesktopGrant | undefined>(undefined)
  const [blocked, setBlocked] = useState<Blocked>()
  const [hidden, setHidden] = useState(
    () => typeof document !== "undefined" && !!document.hidden,
  )
  const shown = !!desktop?.shown && !hidden && !blocked
  const peer = useMemo<DesktopPeer | undefined>(() => {
    if (!desktop || typeof host?.windowId !== "string") return
    const handle = () =>
      !desktopFramesFrozen() &&
      grant &&
      grant === live.current &&
      grant.expiresAt > Date.now()
        ? grant.handle
        : undefined
    return {
      windowId: host.windowId,
      label: desktop.label ?? desktop.revision.slice(0, 4),
      visible: shown,
      focused: desktop.active,
      dirty: desktop.dirty,
      bound,
      handle,
      shown: () => !!handle() && !!state.current?.shown && !document.hidden,
      active: () =>
        !!handle() &&
        !!state.current?.shown &&
        !!state.current.active &&
        !document.hidden,
    }
  }, [
    host?.windowId,
    desktop?.label,
    desktop?.revision,
    desktop?.active,
    desktop?.dirty,
    shown,
    grant,
    bound,
  ])

  useLayoutEffect(() => {
    if (!state.current) return
    const visibility = () => setHidden(document.hidden)
    document.addEventListener("visibilitychange", visibility)
    return () => document.removeEventListener("visibilitychange", visibility)
  }, [])

  useLayoutEffect(() => {
    if (!grant || !frame.current) return
    const element = frame.current
    let ready = false
    let loaded = false
    let disposed = false
    live.current = grant
    setBlocked(undefined)
    const timeout = setTimeout(() => invalidate("timeout"), 90_000)
    const onLoad = () => {
      // A new document cannot inherit the old port, even if its URL is identical.
      if (loaded && ready) invalidate("navigated")
      loaded = true
    }
    const unwatch = watchLease(grant, invalidate)
    const unbind = bindDesktopFrame(frame, grant.proof, (raw) => {
      const current = state.current
      if (
        desktopFramesFrozen() ||
        !current ||
        live.current !== grant ||
        grant.expiresAt <= Date.now()
      )
        return false
      const data = raw as { type: string }
      if (data.type === "ob-ready") {
        if (ready) return false
        ready = true
        clearTimeout(timeout)
        current.onReady?.(true)
        return true
      }
      if (
        !ready ||
        data.type === "ob-ui-api" ||
        data.type === "ob-surface" ||
        data.type === "clip-write"
      )
        return false
      if (data.type.startsWith("pane-")) {
        const allowed = validFields[data.type]
        if (
          !allowed ||
          Object.keys(data).some(
            (key) => !["type", "id", "source", ...allowed].includes(key),
          )
        )
          return false
      }
      return (
        quiet.test(data.type) ||
        (!!current.shown && !!current.interactive && !document.hidden)
      )
    })
    element.addEventListener("load", onLoad)
    function dispose() {
      if (disposed) return
      disposed = true
      clearTimeout(timeout)
      live.current = undefined
      element.removeEventListener("load", onLoad)
      unbind()
      unwatch()
    }
    function invalidate(reason: Blocked) {
      if (disposed) return
      if (element.contentWindow)
        sendToFrame(element.contentWindow, {
          source: "open-bot-shell",
          type: "ob-window",
          state: {
            mode: "desktop",
            active: false,
            visible: false,
            split: false,
          },
        })
      dispose()
      retireFrame(grant!.handle)
      setBlocked(reason)
      state.current?.onError?.()
    }
    return dispose
  }, [frame, grant])

  return { peer, blocked, shown }
}
