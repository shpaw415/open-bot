import { WebSocket } from "undici/index.js"
import type { desktopCoordinator } from "./coordinator"
import { serviceClient } from "./service-http"

type Screen = NonNullable<
  ReturnType<ReturnType<typeof desktopCoordinator>["screen"]>
>
type Browser = Pick<
  Bun.ServerWebSocket<unknown>,
  "sendBinary" | "getBufferedAmount" | "terminate"
>
const budget = 2 * 1024 * 1024

// websockify speaks first (the RFB version). No browser data is buffered
// before the assigned sidecar has completed its own WebSocket handshake.
export function screenSocket(
  source: Screen,
  thread: string,
  release: () => void,
) {
  const controller = new AbortController()
  const { signal } = controller
  let browser: Browser | undefined
  let upstream: WebSocket | undefined
  let connection: ReturnType<typeof serviceClient> | undefined

  function close() {
    if (signal.aborted) return
    clearTimeout(deadline)
    clearInterval(poll)
    controller.abort()
    connection?.close()
    release()
    browser?.terminate()
  }

  function current() {
    try {
      return !signal.aborted && source.current()
    } catch {
      return false
    }
  }
  const deadline = setTimeout(close, 15000)
  const poll = setInterval(() => {
    if (!current()) close()
  }, 250)

  async function connect(ws: Browser) {
    const stream = await source.open(signal)
    if (!current()) {
      stream.close()
      return close()
    }
    connection = serviceClient(stream, signal, 16384, current)
    upstream = new WebSocket(`ws://localhost/websockify?token=${thread}`, {
      dispatcher: connection.client,
    })
    upstream.binaryType = "arraybuffer"
    upstream.onopen = () => {
      if (!current()) return close()
      clearTimeout(deadline)
    }
    upstream.onclose = close
    upstream.onerror = close
    upstream.onmessage = ({ data }) => {
      try {
        if (
          !current() ||
          !(data instanceof ArrayBuffer) ||
          ws.getBufferedAmount() + data.byteLength > budget ||
          ws.sendBinary(new Uint8Array(data)) === 0
        )
          close()
      } catch {
        close()
      }
    }
  }
  return {
    kind: "assigned-screen" as const,
    open(ws: Browser) {
      if (!current()) {
        ws.terminate()
        close()
        return
      }
      browser = ws
      void connect(ws).catch(close)
    },
    message(data: string | Uint8Array) {
      try {
        if (
          !current() ||
          typeof data === "string" ||
          !data.byteLength ||
          !upstream ||
          upstream.readyState !== WebSocket.OPEN ||
          upstream.bufferedAmount + data.byteLength > budget
        )
          return close()
        upstream.send(data)
      } catch {
        close()
      }
    },
    close,
  }
}

export type ScreenSocket = ReturnType<typeof screenSocket>
