import { watch } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { join, relative } from "node:path"

export const RELOAD_PATH = "/__ob/reload"

const RELOAD_SCRIPT = `<script>
(function () {
  var frame = location.pathname.match("^/api/preview/frame/[^/]+/")
  var base = frame ? frame[0] : "/"
  var proto = location.protocol === "https:" ? "wss:" : "ws:"
  var retries = 0
  function connect() {
    var ws = new WebSocket(proto + "//" + location.host + base + "__ob/reload")
    ws.onopen = function () {
      if (retries > 0) location.reload()
    }
    ws.onmessage = function () {
      location.reload()
    }
    ws.onclose = function () {
      retries += 1
      setTimeout(connect, 400)
    }
  }
  connect()
})()
</script>`

export function injectReload(html: string): string {
  if (html.includes("__ob/reload")) return html
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${RELOAD_SCRIPT}</body>`)
  }
  return `${html}${RELOAD_SCRIPT}`
}

export function safePreviewPath(pathname: string): string | null {
  let path = pathname
  try {
    path = decodeURIComponent(pathname.split("?")[0] ?? pathname)
  } catch {
    return null
  }
  if (!path.startsWith("/") || path.includes("\0") || path.includes("\\"))
    return null
  const parts = path.split("/").filter((part) => part && part !== ".")
  if (parts.some((part) => part === "..")) return null
  if (parts.length === 0) return "index.html"
  return parts.join("/")
}

function hidden(path: string) {
  return path.split("/").some((part) => part.startsWith("."))
}

function insideRoot(root: string, file: string) {
  const rel = relative(root, file)
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/"))
  )
}

// A route is a path whose last segment names no file extension.
function isRoute(rel: string): boolean {
  const last = rel.split("/").pop() ?? ""
  return !last.includes(".")
}

type ReloadSocket = { kind: "reload" }
type ProxySocket = { kind: "proxy"; upstream: WebSocket }
type SocketData = ReloadSocket | ProxySocket

const clients = new Set<Bun.ServerWebSocket<SocketData>>()
let reloadTimer: ReturnType<typeof setTimeout> | undefined

function broadcastReload() {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => {
    for (const ws of clients) {
      try {
        ws.send("reload")
      } catch {
        clients.delete(ws)
      }
    }
  }, 80)
}

export async function servePreview(
  root: string,
  pathname: string,
  spa = false,
  publicOnly = false,
) {
  const rel = safePreviewPath(pathname)
  if (!rel) return new Response("bad path", { status: 400 })
  if (publicOnly) {
    // A dev server checkout is private. Only its public/ tree may fill a
    // miss, even for clean routes and the SPA shell.
    if (hidden(rel)) return new Response("not found", { status: 404 })
    root = join(root, "public")
  }
  let file = join(root, rel)
  if (!insideRoot(root, file)) return new Response("bad path", { status: 400 })
  let info = await stat(file).catch(() => null)
  if (info?.isDirectory()) {
    file = join(file, "index.html")
    info = await stat(file).catch(() => null)
  }
  if (!info?.isFile()) {
    // Cloudflare Pages clean routes (#91): /menu serves menu.html in
    // production, so the local preview resolves extensionless paths the
    // same way — real misses still 404 below.
    const htmlFile = `${file}.html`
    const htmlInfo = await stat(htmlFile).catch(() => null)
    if (htmlInfo?.isFile() && insideRoot(root, htmlFile)) {
      file = htmlFile
      info = htmlInfo
    }
  }
  if (spa && !info?.isFile() && isRoute(rel)) {
    // A client-side router owns every extensionless path (#399): the app
    // shell answers, and a real miss (a file name) still 404s below.
    file = join(root, "index.html")
    info = await stat(file).catch(() => null)
  }
  if (!info?.isFile() || !insideRoot(root, file)) {
    return new Response("not found", { status: 404 })
  }
  if (publicOnly) {
    // The CLI canonicalizes DIR. Keep DIR/public literal so a symlink in
    // place of public/ cannot move the boundary to the checkout or beyond.
    const resolved = await realpath(file).catch(() => null)
    if (
      !resolved ||
      !insideRoot(root, resolved) ||
      hidden(relative(root, resolved))
    )
      return new Response("not found", { status: 404 })
    file = resolved
  }
  const blob = Bun.file(file)
  if (file.endsWith(".html") || blob.type.includes("text/html")) {
    return new Response(injectReload(await blob.text()), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      },
    })
  }
  return new Response(blob, { headers: { "cache-control": "no-cache" } })
}

/**
 * The one upstream a preview may proxy to (#399): a dev server already
 * running on this desktop's loopback — `http://127.0.0.1:PORT` or
 * `http://localhost:PORT`, nothing else. No path, no other host, no https:
 * an external server is never put behind the preview's capability-token
 * route. The preview ports themselves (4700-4719) are refused too, a
 * preview proxying a preview would loop on its own port or borrow another
 * session's. Anything else answers null.
 */
export function parsePreviewProxy(
  value: string | undefined | null,
): { origin: string; host: string; port: number } | null {
  const match = /^http:\/\/(127\.0\.0\.1|localhost):([0-9]{1,5})$/.exec(
    value ?? "",
  )
  if (!match) return null
  const port = Number(match[2])
  if (port < 1 || port > 65535) return null
  if (port >= PREVIEW_PORT_MIN && port <= PREVIEW_PORT_MAX) return null
  return {
    origin: `http://${match[1]}:${port}`,
    host: `${match[1]}:${port}`,
    port,
  }
}

const PREVIEW_PORT_MIN = 4700
const PREVIEW_PORT_MAX = 4719

// RFC 9110 §7.6.1, plus whatever the Connection header names.
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]

function withoutHopByHop(headers: Headers): Headers {
  const out = new Headers(headers)
  for (const name of (headers.get("connection") ?? "").split(",")) {
    if (name.trim()) out.delete(name.trim())
  }
  for (const name of HOP_BY_HOP) out.delete(name)
  return out
}

// `x-open-bot-frame` and `x-open-bot-preview-state` are the control plane's
// own voice — by them the dashboard and `ob-preview relay` tell its answer
// from the preview's — so an upstream never speaks them. The page and owner
// tokens are the plugin page servers' credentials, never a dev server's.
const CONTROL_HEADERS = ["x-open-bot-frame", "x-open-bot-preview-state"]
const PAGE_CREDENTIALS = ["x-open-bot-page-token", "x-open-bot-owner-token"]

export type PreviewProxy = NonNullable<ReturnType<typeof parsePreviewProxy>>

export async function proxyRequest(
  proxy: PreviewProxy,
  req: Request,
): Promise<Response> {
  const url = new URL(req.url)
  const headers = withoutHopByHop(req.headers)
  for (const name of PAGE_CREDENTIALS) headers.delete(name)
  // Bun decodes a compressed answer itself: asking for none keeps the bytes
  // and the headers that describe them in step.
  headers.delete("accept-encoding")
  headers.set("host", proxy.host)
  const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body
  let upstream: Response
  try {
    upstream = await fetch(`${proxy.origin}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      redirect: "manual",
      // Required for a streamed request body.
      duplex: "half",
    } as RequestInit)
  } catch {
    // The preview server's own answer, not the control plane's: it never
    // carries `x-open-bot-frame`, and its code is not the control plane's
    // `preview_upstream_unreachable`.
    return Response.json(
      {
        error: "preview proxy upstream unreachable",
        code: "proxy_upstream_unreachable",
        upstream: proxy.origin,
      },
      { status: 502 },
    )
  }
  const out = withoutHopByHop(upstream.headers)
  for (const name of CONTROL_HEADERS) out.delete(name)
  if (out.has("content-encoding")) {
    out.delete("content-encoding")
    out.delete("content-length")
  }
  // A redirect to the dev server's own origin stays on the preview.
  const location = out.get("location")
  if (location?.startsWith(`${proxy.origin}/`)) {
    out.set("location", location.slice(proxy.origin.length))
  } else if (location === proxy.origin) {
    out.set("location", "/")
  }
  const nullBody = [101, 204, 205, 304].includes(upstream.status)
  return new Response(nullBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  })
}

// TypeScript's DOM lib hides Bun's constructor overload.
const BunWebSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket
}

// Bun otherwise accepts the first offered protocol at upgrade time. Wait
// for the dev server to choose before acknowledging the browser's upgrade.
// This also means the browser cannot send frames before the upstream opens.
function upgradeProxy(
  req: Request,
  server: Bun.Server<SocketData>,
  target: string,
  protocols: string[],
  headers: Record<string, string>,
): Promise<Response | undefined> {
  return new Promise((resolve) => {
    let upstream: WebSocket
    try {
      upstream = new BunWebSocket(target, { headers, protocols })
    } catch {
      resolve(new Response("upstream connect failed", { status: 502 }))
      return
    }
    upstream.binaryType = "arraybuffer"
    const timer = setTimeout(fail, 5000)
    function cleanup() {
      clearTimeout(timer)
      req.signal.removeEventListener("abort", fail)
      upstream.onopen = upstream.onerror = upstream.onclose = null
    }
    function fail() {
      cleanup()
      upstream.close()
      resolve(new Response("upstream upgrade failed", { status: 502 }))
    }
    req.signal.addEventListener("abort", fail)
    upstream.onerror = upstream.onclose = fail
    upstream.onopen = () => {
      const selected = upstream.protocol
      if (protocols.length && !protocols.includes(selected)) return fail()
      cleanup()
      if (
        !server.upgrade(req, {
          headers: selected
            ? { "Sec-WebSocket-Protocol": selected }
            : undefined,
          data: { kind: "proxy", upstream },
        })
      ) {
        upstream.close()
        resolve(new Response("upgrade failed", { status: 400 }))
        return
      }
      resolve(undefined)
    }
  })
}

// Only a code a peer may send on the wire is forwarded; the reserved ones
// (1005, 1006, 1015) make `close()` throw.
function forwardableCloseCode(code: number): number | undefined {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : undefined
}

const websocket: Bun.WebSocketHandler<SocketData> = {
  open(ws) {
    if (ws.data.kind === "reload") {
      clients.add(ws)
      return
    }
    const { upstream } = ws.data
    upstream.onmessage = (event) => {
      if (typeof event.data === "string") ws.send(event.data)
      else if (event.data instanceof ArrayBuffer)
        ws.send(new Uint8Array(event.data))
    }
    upstream.onclose = (event) => {
      const code = forwardableCloseCode(event.code)
      if (code !== undefined) ws.close(code, event.reason)
      else ws.close()
    }
  },
  message(ws, msg) {
    if (ws.data.kind !== "proxy") return
    const { upstream } = ws.data
    if (upstream.readyState === WebSocket.OPEN) upstream.send(msg)
  },
  close(ws, code) {
    if (ws.data.kind === "reload") {
      clients.delete(ws)
      return
    }
    const { upstream } = ws.data
    upstream.onmessage = upstream.onclose = null
    upstream.close(forwardableCloseCode(code))
  },
}

export type PreviewOptions = {
  root: string
  port: number
  hostname: string
  proxy?: PreviewProxy | null
  spa?: boolean
}

export function previewFetch(
  options: Pick<PreviewOptions, "root" | "proxy" | "spa">,
) {
  const { root, proxy = null, spa = false } = options
  return async (
    req: Request,
    server: Bun.Server<SocketData>,
  ): Promise<Response | undefined> => {
    const url = new URL(req.url)
    // The reload socket is the preview's own, proxy or not.
    if (url.pathname === RELOAD_PATH) {
      if (server.upgrade(req, { data: { kind: "reload" } })) return undefined
      return new Response("upgrade required", { status: 426 })
    }
    const get = req.method === "GET" || req.method === "HEAD"
    if (!proxy) {
      if (!get) return new Response("method not allowed", { status: 405 })
      return servePreview(root, url.pathname, spa)
    }
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
      const headers: Record<string, string> = {}
      for (const name of ["cookie", "origin", "authorization", "user-agent"]) {
        const value = req.headers.get(name)
        if (value) headers[name] = value
      }
      // The origin a dev server's own check expects is its own.
      if (headers.origin) headers.origin = proxy.origin
      const target = `ws://${proxy.host}${url.pathname}${url.search}`
      return upgradeProxy(req, server, target, protocols, headers)
    }
    // Long-lived streams (SSE, HMR) outlast Bun's 10 s idle default.
    server.timeout(req, 0)
    const answer = await proxyRequest(proxy, req)
    if (answer.status !== 404 || !get) return answer
    // Preserve the upstream 404, including its body, on any local miss.
    const local = await servePreview(root, url.pathname, spa, true)
    if (local.status !== 200) return answer
    void answer.body?.cancel().catch(() => {})
    return local
  }
}

export function startPreview(options: PreviewOptions) {
  const { root, port, hostname } = options
  watch(root, { recursive: true }, (_event, filename) => {
    const name = String(filename ?? "")
    if (name.includes("node_modules") || name.includes(".git")) return
    broadcastReload()
  })
  return Bun.serve<SocketData>({
    port,
    hostname,
    fetch: previewFetch(options),
    websocket,
  })
}

export function previewDirAllowed(root: string): boolean {
  if (!root || root.includes("\0") || root.includes("..")) return false
  return (
    root === "/home/agent/workspace" ||
    root.startsWith("/home/agent/workspace/") ||
    root === "/home/agent/plugins-create" ||
    root.startsWith("/home/agent/plugins-create/")
  )
}

if (import.meta.main) {
  const root = process.env.PREVIEW_DIR ?? ""
  const port = Number(process.env.PORT)
  const hostname = process.env.HOST || "0.0.0.0"
  if (!previewDirAllowed(root) || !Number.isInteger(port)) {
    console.error("PREVIEW_DIR and PORT are required")
    process.exit(1)
  }
  const proxy = process.env.PREVIEW_PROXY
    ? parsePreviewProxy(process.env.PREVIEW_PROXY)
    : null
  if (process.env.PREVIEW_PROXY && !proxy) {
    console.error(
      "PREVIEW_PROXY must be http://127.0.0.1:PORT or http://localhost:PORT",
    )
    process.exit(1)
  }
  const server = startPreview({
    root,
    port,
    hostname,
    proxy,
    spa: process.env.PREVIEW_SPA === "1",
  })
  console.log(`preview ${server.url}`)
}
