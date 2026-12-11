// The host's own Chrome over the DevTools protocol, for the dashboard
// benchmarks and verifiers (scripts/bench-dashboard-load.ts,
// scripts/verify-dashboard-media.ts): a disposable profile per launch,
// page timing observers installed before any document script, and a
// network log with initiators.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms))

export const KIB = 1024
export const fmtKb = (bytes: number) =>
  bytes >= 10 * KIB * KIB
    ? `${(bytes / (KIB * KIB)).toFixed(1)} MB`
    : `${Math.round(bytes / KIB)} KB`

export function chromePath(): string | undefined {
  return (
    process.env.OB_VERIFY_CHROME ??
    ["google-chrome", "chromium", "chromium-browser"].find((name) =>
      Bun.which(name),
    )
  )
}

export type Req = {
  url: string
  type: string
  start: number
  end: number
  status: number
  bytes: number
  mime: string
  protocol: string
  fromCache: boolean
  failed?: string
  frame: string
  initiator: string
}

export function groupOf(pathname: string): string {
  const path = pathname
    .replace(/ses_[A-Za-z0-9]+/g, ":id")
    .replace(/\/[0-9a-f-]{36}/g, "/:uuid")
  if (path.startsWith("/api/workspace/snapshot/")) return "image snapshot"
  if (path === "/api/workspace/image") return "image live"
  if (path === "/api/workspace/video") return "video live"
  if (path === "/api/workspace/model3d") return "model live"
  if (path === "/api/workspace/file") return "workspace file"
  if (/^\/assets\/.*\.(js|mjs)$/.test(path)) return "static js"
  if (/^\/assets\/.*\.css$/.test(path)) return "static css"
  if (/^\/assets\/.*\.(woff2?|ttf)$/.test(path)) return "static font"
  if (
    /^\/assets\/|^\/icons\/|^\/logo|^\/favicon|\.(png|svg|ico|webmanifest|wasm)$/.test(
      path,
    )
  )
    return "static other"
  if (path === "/api/events") return "event socket"
  if (path.startsWith("/api/")) return `api ${path}`
  return path
}

export const isImage = (req: Req) =>
  req.type === "Image" || req.url.startsWith("/api/workspace/")

function initiatorOf(initiator: unknown): string {
  const source = initiator as
    | {
        type?: string
        stack?: {
          callFrames?: {
            url?: string
            lineNumber?: number
            columnNumber?: number
          }[]
          parent?: { callFrames?: { url?: string }[] }
        }
      }
    | undefined
  if (!source) return ""
  const top = source.stack?.callFrames?.[0]
  const name = top
    ? `${(top.url ?? "").split("/").pop()}:${top.lineNumber}:${top.columnNumber}`
    : (source.type ?? "")
  return source.stack?.parent
    ? `${name}>${(source.stack.parent.callFrames?.[0]?.url ?? "").split("/").pop() ?? ""}`
    : name
}

/** Page-side observers: LCP, long tasks, first paint of bubbles and thread rows. */
const INSTALL = `
(() => {
  const b = (window.__obBench = { lcp: 0, longtasks: [], bubbles: [], threads: [], firstBubble: 0, firstThread: 0, frames: 0 });
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) b.lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => { for (const e of list.getEntries()) b.longtasks.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
  } catch {}
  const tick = () => {
    const now = performance.now();
    b.frames += 1;
    const n = document.querySelectorAll(".ob-msg").length;
    const t = document.querySelectorAll(".ob-thread-title").length;
    if (n > 0 && !b.firstBubble) b.firstBubble = now;
    if (t > 0 && !b.firstThread) b.firstThread = now;
    const lastBubble = b.bubbles[b.bubbles.length - 1];
    if (!lastBubble || lastBubble[1] !== n) b.bubbles.push([now, n]);
    const lastThread = b.threads[b.threads.length - 1];
    if (!lastThread || lastThread[1] !== t) b.threads.push([now, t]);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})();
`

/** How long one DevTools call may wait for its answer. */
export const SEND_TIMEOUT_MS = 30_000

export type Session = {
  send: (method: string, params?: object) => Promise<Record<string, any>>
  /** Console errors, exceptions and network log since the last call. */
  takeEvents: () => { method: string; params: Record<string, any> }[]
  close: () => void
}

type Pending = {
  resolve: (value: Record<string, any>) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * One DevTools session over an open socket. A call whose answer never comes
 * fails: the socket closing (the page or the browser went away) rejects the
 * calls still waiting, and a call that outlives `timeoutMs` is rejected
 * too — an answer is not waited on forever.
 */
export function devtoolsSession(
  socket: WebSocket,
  timeoutMs: number = SEND_TIMEOUT_MS,
): Session {
  const events: { method: string; params: Record<string, any> }[] = []
  let next = 0
  const pending = new Map<number, Pending>()
  const fail = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id) as Pending
      pending.delete(message.id)
      clearTimeout(entry.timer)
      entry.resolve(message)
      return
    }
    events.push(message)
  }
  socket.onclose = () =>
    fail(new Error("DevTools socket closed: the page or the browser went away"))
  const send = (method: string, params: object = {}) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      const id = ++next
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(
          new Error(
            `${method}: DevTools did not answer within ${timeoutMs / 1000}s`,
          ),
        )
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  return {
    send,
    takeEvents: () => {
      const copy = events.slice()
      events.length = 0
      return copy
    },
    close: () => {
      try {
        socket.close()
      } catch {}
    },
  }
}

export type Browser = Session & {
  evaluate: (expression: string) => Promise<any>
  proc: ReturnType<typeof Bun.spawn>
  profile: string
}

export async function launchBrowser(options: {
  width: number
  height: number
  dpr: number
  latencyMs?: number
  downKbps?: number
}): Promise<Browser> {
  const chrome = chromePath()
  if (!chrome) throw new Error("no Chrome on this host: set OB_VERIFY_CHROME")
  const { width, height, dpr } = options
  const profile = mkdtempSync(join(tmpdir(), "ob-bench-chrome-"))
  const sock = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  })
  const debugPort = sock.port ?? 0
  sock.stop(true)
  const proc = Bun.spawn(
    [
      chrome,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${debugPort}`,
      `--window-size=${width},${height}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  )
  let ws: WebSocket | undefined
  for (let i = 0; i < 120 && !ws; i += 1) {
    await sleep(250)
    try {
      const targets = (await (
        await fetch(`http://127.0.0.1:${debugPort}/json/list`)
      ).json()) as { type: string; webSocketDebuggerUrl: string }[]
      const page = targets.find((item) => item.type === "page")
      if (page) ws = new WebSocket(page.webSocketDebuggerUrl)
    } catch {
      // the browser is still starting
    }
  }
  if (!ws) {
    proc.kill()
    throw new Error("the browser exposed no page target")
  }
  const socket = ws
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("DevTools socket did not open")),
      SEND_TIMEOUT_MS,
    )
    socket.onopen = () => {
      clearTimeout(timer)
      resolve()
    }
    socket.onerror = () => {
      clearTimeout(timer)
      reject(new Error("DevTools socket failed"))
    }
  })
  const session = devtoolsSession(socket)
  const { send } = session
  const evaluate = async (expression: string) => {
    const out = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (out.error || out.result?.exceptionDetails)
      throw new Error(
        JSON.stringify(out.error ?? out.result.exceptionDetails).slice(0, 400),
      )
    return out.result?.result?.value
  }
  await send("Page.enable")
  await send("Network.enable")
  await send("Runtime.enable")
  await send("Log.enable")
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: dpr || 1,
    mobile: width < 900,
  })
  await send("Network.emulateNetworkConditions", {
    offline: false,
    latency: options.latencyMs ?? 0,
    downloadThroughput:
      (options.downKbps ?? 0) > 0 ? (options.downKbps as number) * 1024 : -1,
    uploadThroughput: -1,
  })
  await send("Page.addScriptToEvaluateOnNewDocument", { source: INSTALL })
  return { ...session, send, evaluate, proc, profile }
}

/** Signs into the control plane and returns the session cookie pair. */
export async function sessionCookie(
  origin: string,
): Promise<{ name: string; value: string }> {
  const raw = process.env.OB_BENCH_COOKIE
  if (raw) {
    const [name, ...rest] = raw.split("=")
    return { name, value: rest.join("=") }
  }
  const email = process.env.OB_BENCH_EMAIL
  const password = process.env.OB_BENCH_PASSWORD
  if (!email || !password) {
    console.log("give OB_BENCH_COOKIE or OB_BENCH_EMAIL + OB_BENCH_PASSWORD")
    process.exit(2)
  }
  const res = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  })
  if (!res.ok) throw new Error(`login failed: HTTP ${res.status}`)
  const match = (res.headers.getSetCookie?.()[0] ?? "").match(
    /^(ob_session)=([^;]+)/,
  )
  if (!match) throw new Error("login set no ob_session cookie")
  return { name: match[1], value: match[2] }
}

/** Records the network log of one page load (see Network.run). */
export function networkRecorder(
  browser: Pick<Browser, "takeEvents">,
  now: () => number = () => performance.now(),
) {
  const requests = new Map<string, Req>()
  const inflight = new Set<string>()
  const liveIds = new Set<string>()
  const lastEventAt = new Map<string, number>()
  let activityAt = 0
  const touch = (id: string) => {
    if (liveIds.has(id)) return
    if (inflight.has(id)) lastEventAt.set(id, now())
    activityAt = now()
  }
  const collect = (
    batch: {
      method: string
      params: Record<string, any>
    }[],
  ) => {
    for (const { method, params } of batch) {
      if (method === "Network.requestWillBeSent") {
        const parsed = new URL(params.request.url)
        const type = (params.type as string) ?? ""
        const live =
          type === "WebSocket" ||
          type === "EventSource" ||
          parsed.pathname === "/api/events"
        requests.set(params.requestId, {
          url: parsed.pathname + parsed.search,
          type,
          start: params.timestamp * 1000,
          end: 0,
          status: 0,
          bytes: 0,
          mime: "",
          protocol: "",
          fromCache: false,
          frame: String(params.frameId ?? ""),
          initiator: initiatorOf(params.initiator),
        })
        if (live) liveIds.add(params.requestId)
        else inflight.add(params.requestId)
        touch(params.requestId)
      } else if (method === "Network.responseReceived") {
        const req = requests.get(params.requestId)
        if (!req) continue
        req.status = params.response.status
        req.mime = params.response.mimeType
        req.protocol = params.response.protocol
        req.fromCache = Boolean(
          params.response.fromDiskCache ||
            params.response.fromPrefetchCache ||
            params.response.fromServiceWorker,
        )
        touch(params.requestId)
      } else if (method === "Network.dataReceived") {
        if (inflight.has(params.requestId)) touch(params.requestId)
      } else if (method === "Network.loadingFinished") {
        const req = requests.get(params.requestId)
        if (!req) continue
        req.end = params.timestamp * 1000
        req.bytes = params.encodedDataLength
        inflight.delete(params.requestId)
        lastEventAt.delete(params.requestId)
        touch(params.requestId)
      } else if (method === "Network.loadingFailed") {
        const req = requests.get(params.requestId)
        if (!req) continue
        req.end = params.timestamp * 1000
        req.failed = params.errorText
        inflight.delete(params.requestId)
        lastEventAt.delete(params.requestId)
        touch(params.requestId)
      }
    }
  }
  return {
    requests,
    inflight,
    /** `now()` of the last recorded network event; 0 when there was none. Live streams (the event stream, sockets) do not count. */
    lastActivity: () => activityAt,
    /**
     * The in-flight requests a quiet check must still wait for: every one
     * that had an event within the last `windowMs`, and every non-script
     * one however long it has been silent. A script load that has gone
     * silent for that whole window is let go and named by `unreported()`:
     * Chrome announces a dedicated worker's script on the page's session
     * but not always its completion (the load continues on the worker's own
     * session), and waiting for it parks the check until its deadline.
     */
    blocking(windowMs: number): string[] {
      const cutoff = now() - windowMs
      return [...inflight].filter((id) => {
        if (requests.get(id)?.type !== "Script") return true
        return (lastEventAt.get(id) ?? 0) > cutoff
      })
    },
    /** Script loads still in flight that the page session never reported as finished. */
    unreported(): Req[] {
      return [...inflight]
        .filter((id) => requests.get(id)?.type === "Script")
        .map((id) => requests.get(id) as Req)
    },
    /** Drains browser events: the network ones are recorded, the rest returned (console, exceptions). */
    drain(): { method: string; params: Record<string, any> }[] {
      const batch = browser.takeEvents()
      collect(batch)
      return batch.filter((event) => !event.method.startsWith("Network."))
    },
    list(): Req[] {
      return [...requests.entries()]
        .filter(([id]) => !liveIds.has(id))
        .map(([, req]) => req)
    },
  }
}
