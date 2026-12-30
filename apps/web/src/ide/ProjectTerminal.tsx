import { useDashboardText } from "../dashboard-language"
import { useEffect, useMemo, useRef } from "react"
import { useThemeMode } from "../theme"
import { ensureDesktopReady } from "../api"
import { terminalColors } from "../tool-colors"
import { useToolPalette } from "../use-tool-palette"
import { monoFont, terminalTheme } from "./theme"
import type { ProjectInfo } from "./types"

/**
 * One xterm session backed by a PTY in the desktop container, opened in the
 * project directory (/api/projects/<id>/terminal).
 */
export function ProjectTerminal({
  project,
  active = true,
}: {
  project: ProjectInfo
  active?: boolean
}) {
  const { tr } = useDashboardText()
  const tokens = useToolPalette("terminal")
  const { mode } = useThemeMode()
  const hostRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const fitRef = useRef<(() => void) | null>(null)
  const termRef = useRef<import("@xterm/xterm").Terminal | null>(null)
  const theme = useMemo(
    () => (tokens ? terminalColors(tokens) : terminalTheme(mode)),
    [tokens, mode],
  )
  const themeRef = useRef(theme)
  themeRef.current = theme

  useEffect(() => {
    if (active) fitRef.current?.()
  }, [active])

  useEffect(() => {
    const term = termRef.current
    if (term) term.options.theme = theme
  }, [theme])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let term: import("@xterm/xterm").Terminal | null = null
    let fit: { fit: () => void } | null = null
    let ws: WebSocket | null = null
    let disposed = false
    const encoder = new TextEncoder()

    const fitHost = () => {
      if (!activeRef.current) return
      try {
        fit?.fit()
      } catch {
        // host not laid out yet
      }
    }
    fitRef.current = fitHost
    const observer = new ResizeObserver(() => fitHost())
    observer.observe(host)

    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ])
      if (disposed) return
      term = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: monoFont,
        scrollback: 4000,
        theme: themeRef.current,
      })
      const addon = new FitAddon()
      fit = addon
      term.loadAddon(addon)
      term.open(host)
      termRef.current = term
      fitHost()
      term.onData((data) => {
        if (ws?.readyState === WebSocket.OPEN)
          ws.send(encoder.encode(data))
      })
      term.onResize(({ cols, rows }) => {
        if (ws?.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ op: "resize", cols, rows }))
      })

      term.write(tr("Connecting to desktop…\r\n"))
      try {
        await ensureDesktopReady()
      } catch (e) {
        if (!disposed) term.write(tr("Desktop unavailable: {0}\r\nReopen the terminal to retry.\r\n", String(e).replace(/[\x00-\x1f]/g, " ")))
        return
      }
      if (disposed) return
      const proto = location.protocol === "https:" ? "wss:" : "ws:"
      ws = new WebSocket(
        `${proto}//${location.host}/api/projects/${project.id}/terminal?cols=${term.cols || 80}&rows=${term.rows || 24}`,
      )
      ws.binaryType = "arraybuffer"
      ws.onopen = () => {
        fitHost()
        if (activeRef.current) term?.focus()
      }
      ws.onmessage = (event) => {
        if (!term) return
        if (typeof event.data === "string") {
          try {
            const body = JSON.parse(event.data) as {
              op?: string
              code?: number | null
              note?: string
            }
            if (body.op === "exit") {
              if (body.note) term.write(`\r\n${body.note}\r\n`)
              term.write(tr("\r\nshell exited\r\n"))
            }
          } catch {
            // ignore malformed control frames
          }
          return
        }
        const bytes =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : new Uint8Array(0)
        if (bytes.length > 0) term.write(bytes)
      }
      ws.onerror = () => {
        term?.write(tr("\r\nterminal connection failed\r\n"))
      }
      ws.onclose = () => {
        if (!disposed) term?.write(tr("\r\nconnection closed\r\n"))
      }
    })()

    return () => {
      disposed = true
      fitRef.current = null
      observer.disconnect()
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
        ws.close()
      }
      term?.dispose()
      term = null
      fit = null
      termRef.current = null
    }
  }, [project.id])

  return (
    <div
      ref={hostRef}
      style={{
        flex: 1,
        minHeight: 0,
        padding: "4px 8px 8px 8px",
        backgroundColor: theme.background,
      }}
    />
  )
}
