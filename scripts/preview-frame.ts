import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import {
  FRAME_ANSWER_HEADER,
  forwardableCloseCode,
  framePathLeavesOrigin,
  parsePreviewFramePath,
  previewFrameCors,
  previewFrameUrl,
  REDIRECT_STATUSES,
  rewritePageRedirectLocation,
  rewritePreviewBody,
  sanitizePluginRest,
  stripPreviewRequestHeaders,
  stripPreviewResponseHeaders,
} from "../apps/control/src/plugin-frame-proxy"

export type PreviewPowerMode = "awake" | "asleep" | "expired"

export type PreviewSimState = {
  path: string
  viewport: string
  powerMode: PreviewPowerMode
  stageOnly: boolean
}

export type PreviewPluginAuth = {
  page: string
  owner: string
}

export type PreviewFrameOptions = {
  upstreamPort: number
  port?: number
  path?: string
  session?: string
  regFile?: string
  auth?: PreviewPluginAuth | null
  upstreamTimeoutMs?: number
  wsConnectTimeoutMs?: number
}

export type PreviewFrameHandle = {
  url: string
  stageUrl: string
  frameUrl: string
  diagnosticsUrl: string
  controlUrl: string
  eventsUrl: string
  port: number
  upstreamPort: number
  session: string
  path: string
  hasPluginAuth: boolean
  stop: () => void
}

const PREVIEW_PORT_MIN = 4700
const PREVIEW_PORT_MAX = 4719
const SHELL_BODY_MAX = 64 * 1024
const WS_QUEUE_MAX = 32
const WS_QUEUE_BYTES_MAX = 256 * 1024
const WS_ACTIVE_MAX = 16
const WS_CONNECT_TIMEOUT_DEFAULT_MS = 10_000
const UPSTREAM_TIMEOUT_DEFAULT_MS = 30_000
const LOOP_WINDOW_MS = 5_000

const baseHeaders: Record<string, string> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
}

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  )
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => {
    switch (ch) {
      case "<":
        return "\\u003c"
      case ">":
        return "\\u003e"
      case "&":
        return "\\u0026"
      case "\u2028":
        return "\\u2028"
      default:
        return "\\u2029"
    }
  })
}

function shellOriginAllowed(req: Request, host: string): boolean {
  const origin = req.headers.get("origin")
  // Reject opaque ("null") and cross-site origins: the untrusted sandboxed
  // preview iframe runs on Origin: null and must never reach shell/control APIs.
  if (origin === null) return true
  return origin === `http://${host}`
}

function csrfCheckOk(
  req: Request,
  host: string,
  requireJson: boolean,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!shellOriginAllowed(req, host)) {
    return { ok: false, status: 403, error: "forbidden origin" }
  }
  const fetchSite = (req.headers.get("sec-fetch-site") ?? "").toLowerCase()
  if (fetchSite === "cross-site") {
    return { ok: false, status: 403, error: "cross-site request refused" }
  }
  const fetchMode = (req.headers.get("sec-fetch-mode") ?? "").toLowerCase()
  if (fetchMode === "no-cors") {
    return { ok: false, status: 403, error: "no-cors request refused" }
  }
  if (requireJson) {
    const mediaType = (req.headers.get("content-type") ?? "")
      .split(";", 1)[0]!
      .trim()
      .toLowerCase()
    if (mediaType !== "application/json") {
      return {
        ok: false,
        status: 415,
        error: "Content-Type must be application/json",
      }
    }
  }
  return { ok: true }
}

async function readBoundedText(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  if (!req.body) return { ok: true, text: "" }
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {}
        return { ok: false }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(merged) }
}

export function sanitizePreviewPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return "/"
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`
  if (withSlash.startsWith("//")) return null
  const rawPathOnly = withSlash.split(/[?#]/, 1)[0] ?? ""
  const safeRaw = sanitizePluginRest(rawPathOnly)
  if (!safeRaw) return null
  try {
    const parsed = new URL(withSlash, "http://frame.invalid")
    if (parsed.origin !== "http://frame.invalid") return null
    const safePathname = sanitizePluginRest(parsed.pathname)
    if (!safePathname) return null
    if (framePathLeavesOrigin(safePathname, parsed.search)) return null
    return `${safePathname}${parsed.search}${parsed.hash}`
  } catch {
    return null
  }
}

function parseUuidAuth(
  page: string | undefined,
  owner: string | undefined,
): PreviewPluginAuth | null {
  if (!page || !owner || page === owner) return null
  const re = /^[a-f0-9-]{36}$/i
  if (!re.test(page) || !re.test(owner)) return null
  return { page, owner }
}

function previewRootAllowed(path: string): boolean {
  if (!path.startsWith("/") || path.includes("\0") || path.includes("..")) {
    return false
  }
  return (
    path === "/home/agent/workspace" ||
    path.startsWith("/home/agent/workspace/") ||
    path === "/home/agent/plugins-create" ||
    path.startsWith("/home/agent/plugins-create/")
  )
}

function readRegistrySnapshot(
  regFile: string,
): { port: number; auth: PreviewPluginAuth | null } | null {
  try {
    const lines = readFileSync(regFile, "utf8").split("\n")
    const port = Number((lines[0] ?? "").trim())
    if (
      !Number.isInteger(port) ||
      port < PREVIEW_PORT_MIN ||
      port > PREVIEW_PORT_MAX
    ) {
      return null
    }
    const root = (lines[1] ?? "").trim()
    if (!previewRootAllowed(root)) return null
    const kind = (lines[3] ?? "").trim()
    const entry = (lines[4] ?? "").trim()
    const page = (lines[5] ?? "").trim()
    const owner = (lines[6] ?? "").trim()
    const validPluginEntry =
      kind === "entry" &&
      previewRootAllowed(entry) &&
      entry.startsWith("/home/agent/plugins-create/") &&
      entry.slice(0, entry.lastIndexOf("/")) === root
    const auth = validPluginEntry ? parseUuidAuth(page, owner) : null
    return { port, auth }
  } catch {
    return null
  }
}

type LoopWarning = {
  kind: "http-poll-storm" | "ws-reconnect-storm" | "error-retry-loop"
  target: string
  count: number
  at: number
}

type FrameRequestRecord = {
  method: string
  path: string
  status: number
  ms: number
  at: number
}

type EscapedRequestRecord = {
  method: string
  path: string
  referer: string | null
  at: number
}

type UnrewrittenRedirectRecord = {
  method: string
  path: string
  status: number
  location: string
  at: number
}

class PreviewDiagnostics {
  frameRequests: FrameRequestRecord[] = []
  failedResponses: FrameRequestRecord[] = []
  upstreamErrors: { method: string; path: string; hop: string; at: number }[] =
    []
  unrewrittenRedirects: UnrewrittenRedirectRecord[] = []
  escapedRequests: EscapedRequestRecord[] = []
  loopWarnings: LoopWarning[] = []
  ws = {
    opened: 0,
    closed: 0,
    failed: 0,
    active: 0,
    lastCloseCode: null as number | null,
  }
  private httpHits = new Map<string, number[]>()
  private errorStreaks = new Map<string, number[]>()
  private wsHits = new Map<string, number[]>()
  private warnedKeys = new Set<string>()

  private recordWindow(
    map: Map<string, number[]>,
    key: string,
    now: number,
  ): number {
    const arr = (map.get(key) ?? []).filter((t) => now - t <= LOOP_WINDOW_MS)
    arr.push(now)
    map.set(key, arr)
    return arr.length
  }

  private maybeWarn(
    kind: LoopWarning["kind"],
    target: string,
    count: number,
    now: number,
  ) {
    const dedupeKey = `${kind}:${target}`
    if (this.warnedKeys.has(dedupeKey)) return
    this.warnedKeys.add(dedupeKey)
    this.loopWarnings.push({ kind, target, count, at: now })
    if (this.loopWarnings.length > 50) this.loopWarnings.shift()
  }

  recordFrameRequest(rec: FrameRequestRecord) {
    this.frameRequests.push(rec)
    if (this.frameRequests.length > 200) this.frameRequests.shift()
    const key = `${rec.method} ${rec.path}`
    const hits = this.recordWindow(this.httpHits, key, rec.at)
    if (hits >= 20) this.maybeWarn("http-poll-storm", key, hits, rec.at)
    if (rec.status >= 400) {
      this.failedResponses.push(rec)
      if (this.failedResponses.length > 100) this.failedResponses.shift()
      const errs = this.recordWindow(this.errorStreaks, key, rec.at)
      if (errs >= 8) this.maybeWarn("error-retry-loop", key, errs, rec.at)
    } else {
      this.errorStreaks.delete(key)
    }
  }

  recordUpstreamError(method: string, path: string, hop: string) {
    const at = Date.now()
    this.upstreamErrors.push({ method, path, hop, at })
    if (this.upstreamErrors.length > 50) this.upstreamErrors.shift()
  }

  recordUnrewrittenRedirect(rec: UnrewrittenRedirectRecord) {
    this.unrewrittenRedirects.push(rec)
    if (this.unrewrittenRedirects.length > 50) this.unrewrittenRedirects.shift()
  }

  recordEscaped(rec: EscapedRequestRecord) {
    this.escapedRequests.push(rec)
    if (this.escapedRequests.length > 100) this.escapedRequests.shift()
  }

  recordWsOpen(path: string) {
    this.ws.opened += 1
    this.ws.active += 1
    const now = Date.now()
    const hits = this.recordWindow(this.wsHits, path, now)
    if (hits >= 8) this.maybeWarn("ws-reconnect-storm", path, hits, now)
  }

  recordWsClose(code?: number) {
    this.ws.closed += 1
    this.ws.active = Math.max(0, this.ws.active - 1)
    if (typeof code === "number") this.ws.lastCloseCode = code
  }

  recordWsFail() {
    this.ws.failed += 1
  }

  clear() {
    this.frameRequests = []
    this.failedResponses = []
    this.upstreamErrors = []
    this.unrewrittenRedirects = []
    this.escapedRequests = []
    this.loopWarnings = []
    this.ws.opened = 0
    this.ws.closed = 0
    this.ws.failed = 0
    this.ws.lastCloseCode = null
    this.httpHits.clear()
    this.errorStreaks.clear()
    this.wsHits.clear()
    this.warnedKeys.clear()
  }

  snapshot(upstreamReachable: boolean, state: PreviewSimState) {
    const failedHttpCount =
      this.failedResponses.length + this.upstreamErrors.length
    const escapedCount = this.escapedRequests.length
    const unrewrittenRedirectCount = this.unrewrittenRedirects.length
    const wsFailureCount = this.ws.failed
    const loopWarningCount = this.loopWarnings.length
    return {
      summary: {
        ok:
          upstreamReachable &&
          failedHttpCount === 0 &&
          escapedCount === 0 &&
          unrewrittenRedirectCount === 0 &&
          wsFailureCount === 0 &&
          loopWarningCount === 0,
        upstreamReachable,
        failedHttpCount,
        escapedCount,
        unrewrittenRedirectCount,
        wsFailureCount,
        loopWarningCount,
      },
      state,
      ws: { ...this.ws },
      frameRequests: this.frameRequests,
      failedResponses: this.failedResponses,
      upstreamErrors: this.upstreamErrors,
      unrewrittenRedirects: this.unrewrittenRedirects,
      escapedRequests: this.escapedRequests,
      loopWarnings: this.loopWarnings,
    }
  }
}

function ownAnswer(req: Request, response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set(FRAME_ANSWER_HEADER, "error")
  return previewFrameCors(
    req,
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  )
}

function asleepNoticeHtml(href: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Desktop asleep</title><body style="font:15px/1.5 system-ui,sans-serif;color:#222;padding:24px"><h1 style="font-size:16px;margin:0 0 8px">Desktop asleep</h1><p style="margin:0;color:#555">This preview's desktop is asleep. Wake it, or click a link in the page.</p><p style="margin:12px 0 0"><a href="${escapeHtml(href)}" style="color:#0b57d0">Wake the desktop</a></p></body>`
}

function asleepAnswer(req: Request, frameHref: string): Response {
  const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html")
  if (wantsHtml) {
    return ownAnswer(
      req,
      new Response(asleepNoticeHtml(frameHref), {
        status: 503,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'",
          "x-open-bot-preview-state": "asleep",
        },
      }),
    )
  }
  return ownAnswer(
    req,
    Response.json(
      {
        error:
          "the desktop is asleep; loading the preview in the dashboard wakes it",
        code: "preview_desktop_asleep",
        retryable: false,
      },
      {
        status: 503,
        headers: { "x-open-bot-preview-state": "asleep" },
      },
    ),
  )
}

function buildShellHtml(cfg: {
  session: string
  framePrefix: string
  controlUrl: string
  eventsUrl: string
  diagnosticsUrl: string
  state: PreviewSimState
  stageOnly: boolean
  hasPluginAuth: boolean
}): string {
  const frameSrc = joinFrameSrc(cfg.framePrefix, cfg.state.path)
  const stageAttr = cfg.stageOnly ? ' data-stage="1"' : ""
  const jsonCfg = safeJsonForScript({
    framePrefix: cfg.framePrefix,
    controlUrl: cfg.controlUrl,
    eventsUrl: cfg.eventsUrl,
    diagnosticsUrl: cfg.diagnosticsUrl,
    state: cfg.state,
  })
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ob-preview frame — ${escapeHtml(cfg.session)}</title>
<style>
  *,*::before,*::after{box-sizing:border-box}
  html,body{margin:0;padding:0;height:100%;font:13px/1.4 system-ui,-apple-system,sans-serif;background:#111418;color:#e5e7eb}
  body{display:flex;flex-direction:column}
  header{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;background:#1b2028;border-bottom:1px solid #2c3340}
  header label{display:flex;align-items:center;gap:4px;font-size:12px;color:#9ca3af}
  header input,header select,header button{background:#111418;color:#e5e7eb;border:1px solid #374151;border-radius:4px;padding:3px 7px;font:12px/1.3 inherit}
  header button{cursor:pointer}
  header button:hover{background:#262d38}
  .tag{font-size:11px;padding:2px 6px;border-radius:999px;background:#263042;color:#93c5fd}
  main{flex:1;display:flex;justify-content:center;align-items:stretch;overflow:auto;padding:12px;background:#0d1014}
  iframe{border:1px solid #2c3340;border-radius:6px;background:#fff;height:100%;width:100%;min-height:320px}
  body[data-stage="1"] header{display:none}
  body[data-stage="1"] main{padding:0;background:#fff}
  body[data-stage="1"] iframe{border:0;border-radius:0;width:100% !important;height:100%}
</style>
</head>
<body${stageAttr}>
<header>
  <strong>ob-preview frame</strong>
  <span class="tag">${escapeHtml(cfg.session)}</span>
  ${cfg.hasPluginAuth ? '<span class="tag">plugin-auth</span>' : ""}
  <label>Path <input id="path" type="text" value="${escapeHtml(cfg.state.path)}" size="20"></label>
  <button id="go" type="button">Go</button>
  <label>Viewport
    <select id="viewport">
      <option value="100%"${cfg.state.viewport === "100%" ? " selected" : ""}>Full (100%)</option>
      <option value="640px"${cfg.state.viewport === "640px" ? " selected" : ""}>Embed (640px)</option>
      <option value="480px"${cfg.state.viewport === "480px" ? " selected" : ""}>Pane (480px)</option>
      <option value="390px"${cfg.state.viewport === "390px" ? " selected" : ""}>Mobile (390px)</option>
    </select>
  </label>
  <label>Power
    <select id="powerMode">
      <option value="awake"${cfg.state.powerMode === "awake" ? " selected" : ""}>Awake</option>
      <option value="asleep"${cfg.state.powerMode === "asleep" ? " selected" : ""}>Asleep (503)</option>
      <option value="expired"${cfg.state.powerMode === "expired" ? " selected" : ""}>Expired (401)</option>
    </select>
  </label>
  <button id="reload" type="button">Reload</button>
  <span id="diag-status" class="tag">sandbox: opaque</span>
</header>
<main>
  <iframe
    id="preview-frame"
    title="preview"
    src="${escapeHtml(frameSrc)}"
    sandbox="allow-scripts allow-forms allow-popups allow-modals"
    referrerpolicy="no-referrer"
    style="width:${escapeHtml(cfg.state.viewport)}"
  ></iframe>
</main>
<script>
(function(){
  const cfg = ${jsonCfg};
  const pathInput = document.getElementById("path");
  const goBtn = document.getElementById("go");
  const viewportSel = document.getElementById("viewport");
  const powerSel = document.getElementById("powerMode");
  const reloadBtn = document.getElementById("reload");
  let frame = document.getElementById("preview-frame");
  let currentPath = cfg.state.path || "/";
  const suppressedEventIds = new Set();
  let nonce = 0;

  function frameSrcFor(path) {
    const clean = path && path.startsWith("/") ? path.slice(1) : (path || "");
    return cfg.framePrefix + clean;
  }

  function reloadFrame() {
    const next = frame.cloneNode(false);
    next.src = frameSrcFor(currentPath);
    frame.replaceWith(next);
    frame = next;
  }

  function pushControl(patch, suppressReload) {
    let clientEventId;
    if (suppressReload) {
      clientEventId = "pf-" + (++nonce) + "-" + Math.random().toString(36).slice(2, 8);
      suppressedEventIds.add(clientEventId);
      if (suppressedEventIds.size > 32) {
        const oldest = suppressedEventIds.values().next().value;
        if (oldest) suppressedEventIds.delete(oldest);
      }
    }
    const payload = clientEventId ? Object.assign({}, patch, { clientEventId }) : patch;
    return fetch(cfg.controlUrl, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then((res) => {
      if (!res.ok && clientEventId) suppressedEventIds.delete(clientEventId);
      return res.ok;
    }).catch(() => {
      if (clientEventId) suppressedEventIds.delete(clientEventId);
      return false;
    });
  }

  function applyState(next) {
    if (!next) return;
    currentPath = next.path || "/";
    if (pathInput && pathInput.value !== currentPath) pathInput.value = currentPath;
    if (viewportSel && next.viewport && viewportSel.value !== next.viewport) {
      viewportSel.value = next.viewport;
    }
    if (next.viewport && frame && frame.style) frame.style.width = next.viewport;
    if (powerSel && next.powerMode && powerSel.value !== next.powerMode) {
      powerSel.value = next.powerMode;
    }
    if (document.body) {
      if (next.stageOnly) document.body.dataset.stage = "1";
      else if (!new URLSearchParams(location.search).has("stage")) {
        delete document.body.dataset.stage;
      }
    }
  }

  if (goBtn) {
    goBtn.onclick = () => {
      const next = (pathInput && pathInput.value) || "/";
      const candidate = next.startsWith("/") ? next : "/" + next;
      pushControl({ path: candidate, reload: true }, true).then((ok) => {
        if (ok) {
          currentPath = candidate;
          reloadFrame();
        }
      });
    };
  }
  if (viewportSel) {
    viewportSel.onchange = () => {
      if (frame && frame.style) frame.style.width = viewportSel.value;
      pushControl({ viewport: viewportSel.value }, false);
    };
  }
  if (powerSel) {
    powerSel.onchange = () => {
      pushControl({ powerMode: powerSel.value, reload: true }, true).then((ok) => {
        if (ok) reloadFrame();
      });
    };
  }
  if (reloadBtn) reloadBtn.onclick = reloadFrame;

  if (typeof EventSource !== "undefined") {
    try {
      const es = new EventSource(cfg.eventsUrl);
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.type === "control-update" && msg.state) {
            const ownEcho = typeof msg.clientEventId === "string" && suppressedEventIds.delete(msg.clientEventId);
            applyState(msg.state);
            if (msg.reload && !ownEcho) reloadFrame();
          }
        } catch {}
      };
    } catch {}
  }
})();
</script>
</body>
</html>`
}

function joinFrameSrc(framePrefix: string, path: string): string {
  const clean = path.startsWith("/") ? path.slice(1) : path
  return `${framePrefix}${clean}`
}

type WsData = {
  target: string
  path: string
  auth: PreviewPluginAuth | null
  upstream: WebSocket | null
  connectTimer: ReturnType<typeof setTimeout> | null
  queue: (string | Uint8Array)[]
  queueBytes: number
  closed: boolean
}

export function startPreviewFrameSimulator(
  options: PreviewFrameOptions,
): PreviewFrameHandle {
  const initialPath = sanitizePreviewPath(options.path ?? "/")
  if (!initialPath) {
    throw new Error(`Invalid preview path: ${options.path}`)
  }
  if (
    !Number.isInteger(options.upstreamPort) ||
    options.upstreamPort < 1 ||
    options.upstreamPort > 65535
  ) {
    throw new Error(`Invalid upstream port: ${options.upstreamPort}`)
  }
  const listenPort = options.port ?? 0
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error(`Invalid listen port: ${listenPort}`)
  }

  let upstreamPort = options.upstreamPort
  let pluginAuth: PreviewPluginAuth | null = options.auth ?? null
  const session = options.session || "dev"
  const regFile = options.regFile
  const upstreamTimeoutMs =
    options.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_DEFAULT_MS
  const wsConnectTimeoutMs =
    options.wsConnectTimeoutMs ?? WS_CONNECT_TIMEOUT_DEFAULT_MS

  const shellSecret = randomBytes(24).toString("hex")
  const frameToken = randomBytes(32).toString("base64url")
  const framePrefix = previewFrameUrl(frameToken)
  const diag = new PreviewDiagnostics()

  const state: PreviewSimState = {
    path: initialPath,
    viewport: "100%",
    powerMode: "awake",
    stageOnly: false,
  }

  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const activeSockets = new Set<Bun.ServerWebSocket<WsData>>()
  const encoder = new TextEncoder()

  const scrub = (value: string): string => {
    let out = value
    for (const secret of [
      shellSecret,
      frameToken,
      pluginAuth?.page,
      pluginAuth?.owner,
    ]) {
      if (secret && secret.length >= 8 && out.includes(secret)) {
        out = out.split(secret).join("[redacted]")
      }
    }
    return out
  }

  const broadcastSse = (payload: Record<string, unknown>) => {
    const chunk = encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
    for (const ctrl of sseClients) {
      try {
        ctrl.enqueue(chunk)
      } catch {
        sseClients.delete(ctrl)
      }
    }
  }

  const clearWsTimer = (ws: Bun.ServerWebSocket<WsData>) => {
    if (ws.data.connectTimer) {
      clearTimeout(ws.data.connectTimer)
      ws.data.connectTimer = null
    }
  }

  const revokeActiveSockets = (code = 1008, reason = "preview expired") => {
    for (const ws of activeSockets) {
      if (ws.data.closed) continue
      ws.data.closed = true
      clearWsTimer(ws)
      ws.data.queue = []
      ws.data.queueBytes = 0
      diag.recordWsClose(code)
      try {
        ws.data.upstream?.close(code, reason)
      } catch {}
      try {
        ws.close(code, reason)
      } catch {}
    }
    activeSockets.clear()
  }

  const refreshFromRegistry = (): boolean => {
    if (!regFile) return false
    const snap = readRegistrySnapshot(regFile)
    if (!snap) return false
    const changed =
      snap.port !== upstreamPort ||
      snap.auth?.page !== pluginAuth?.page ||
      snap.auth?.owner !== pluginAuth?.owner
    upstreamPort = snap.port
    pluginAuth = snap.auth
    return changed
  }

  const probeUpstreamReachable = async (): Promise<boolean> => {
    try {
      const headers = stripPreviewRequestHeaders(new Headers(), pluginAuth)
      const res = await fetch(`http://127.0.0.1:${upstreamPort}/`, {
        method: "HEAD",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(1500),
      })
      try {
        await res.body?.cancel()
      } catch {}
      return true
    } catch {
      if (refreshFromRegistry()) {
        try {
          const headers = stripPreviewRequestHeaders(new Headers(), pluginAuth)
          const res = await fetch(`http://127.0.0.1:${upstreamPort}/`, {
            method: "HEAD",
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(1500),
          })
          try {
            await res.body?.cancel()
          } catch {}
          return true
        } catch {}
      }
      return false
    }
  }

  const fetchUpstreamOnce = async (
    targetPort: number,
    auth: PreviewPluginAuth | null,
    rawPath: string,
    search: string,
    req: Request,
    bufferedBody: ArrayBuffer | undefined,
  ): Promise<
    | { ok: true; response: Response }
    | { ok: false; hop: "upstream_connect" | "upstream_timeout"; error: unknown }
  > => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, upstreamTimeoutMs)
    try {
      const fwdHeaders = stripPreviewRequestHeaders(req.headers, auth)
      const dest = new URL(`${rawPath}${search}`, `http://127.0.0.1:${targetPort}`)
      const head = req.method === "HEAD"
      const response = await fetch(dest, {
        method: head ? "GET" : req.method,
        headers: fwdHeaders,
        redirect: "manual",
        body:
          req.method === "GET" || head
            ? undefined
            : bufferedBody !== undefined
              ? bufferedBody
              : req.body,
        duplex: "half",
        signal: controller.signal,
      } as RequestInit)
      return { ok: true, response }
    } catch (error) {
      return {
        ok: false,
        hop: timedOut ? "upstream_timeout" : "upstream_connect",
        error,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  const server = Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port: listenPort,
    development: false,
    maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(req, listener) {
      const host = `127.0.0.1:${listener.port}`
      if (req.headers.get("host") !== host) {
        return new Response(null, { status: 403 })
      }
      const url = new URL(req.url)
      const pathname = url.pathname

      // 1. Secret-prefixed host shell & control/diagnostics routes (timing-safe)
      const firstSeg = pathname.startsWith("/")
        ? pathname.slice(1).split("/", 1)[0] ?? ""
        : ""
      if (firstSeg.length > 0 && safeTokenEqual(firstSeg, shellSecret)) {
        if (!shellOriginAllowed(req, host)) {
          return new Response(null, { status: 403 })
        }
        const afterSeg = pathname.slice(1 + firstSeg.length)
        const rel = afterSeg.startsWith("/") ? afterSeg.slice(1) : ""

        if (rel === "" && req.method === "GET") {
          const stageOnly =
            url.searchParams.get("stage") === "1" || state.stageOnly
          const html = buildShellHtml({
            session,
            framePrefix,
            controlUrl: `/${shellSecret}/control`,
            eventsUrl: `/${shellSecret}/events`,
            diagnosticsUrl: `/${shellSecret}/diagnostics`,
            state: { ...state, stageOnly },
            stageOnly,
            hasPluginAuth: pluginAuth !== null,
          })
          return new Response(html, {
            status: 200,
            headers: {
              ...baseHeaders,
              "content-type": "text/html; charset=utf-8",
              "content-security-policy":
                "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
            },
          })
        }

        if (rel === "diagnostics" && req.method === "GET") {
          const upstreamReachable = await probeUpstreamReachable()
          return Response.json(diag.snapshot(upstreamReachable, state), {
            headers: baseHeaders,
          })
        }

        if (rel === "diagnostics/clear" && req.method === "POST") {
          const csrf = csrfCheckOk(req, host, false)
          if (!csrf.ok) {
            return Response.json(
              { ok: false, error: csrf.error },
              { status: csrf.status, headers: baseHeaders },
            )
          }
          diag.clear()
          return Response.json({ ok: true }, { headers: baseHeaders })
        }

        if (rel === "control" && req.method === "POST") {
          const csrf = csrfCheckOk(req, host, true)
          if (!csrf.ok) {
            return Response.json(
              { ok: false, error: csrf.error },
              { status: csrf.status, headers: baseHeaders },
            )
          }
          const read = await readBoundedText(req, SHELL_BODY_MAX)
          if (!read.ok) return new Response(null, { status: 413, headers: baseHeaders })
          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(read.text || "{}")
          } catch {
            return Response.json(
              { ok: false, error: "invalid JSON" },
              { status: 400, headers: baseHeaders },
            )
          }
          if (
            !parsedJson ||
            typeof parsedJson !== "object" ||
            Array.isArray(parsedJson)
          ) {
            return Response.json(
              { ok: false, error: "JSON body must be an object" },
              { status: 400, headers: baseHeaders },
            )
          }
          const patch = parsedJson as Record<string, unknown>
          let shouldReload = patch.reload === true
          let nextPath = state.path
          if (patch.path !== undefined) {
            if (typeof patch.path !== "string") {
              return Response.json(
                { ok: false, error: "invalid path" },
                { status: 400, headers: baseHeaders },
              )
            }
            const clean = sanitizePreviewPath(patch.path)
            if (!clean) {
              return Response.json(
                { ok: false, error: "invalid path" },
                { status: 400, headers: baseHeaders },
              )
            }
            if (clean !== state.path) shouldReload = true
            nextPath = clean
          }
          let nextViewport = state.viewport
          if (patch.viewport !== undefined) {
            if (
              typeof patch.viewport !== "string" ||
              !/^(?:\d{2,4}px|\d{1,3}%)$/.test(patch.viewport)
            ) {
              return Response.json(
                { ok: false, error: "invalid viewport" },
                { status: 400, headers: baseHeaders },
              )
            }
            nextViewport = patch.viewport
          }
          let nextPowerMode = state.powerMode
          if (patch.powerMode !== undefined) {
            if (
              patch.powerMode !== "awake" &&
              patch.powerMode !== "asleep" &&
              patch.powerMode !== "expired"
            ) {
              return Response.json(
                { ok: false, error: "invalid powerMode" },
                { status: 400, headers: baseHeaders },
              )
            }
            if (patch.powerMode !== state.powerMode) shouldReload = true
            nextPowerMode = patch.powerMode
          }
          state.path = nextPath
          state.viewport = nextViewport
          state.powerMode = nextPowerMode
          if (nextPowerMode === "expired") {
            revokeActiveSockets(1008, "preview expired")
          } else if (nextPowerMode === "asleep") {
            revokeActiveSockets(1001, "desktop asleep")
          }
          if (typeof patch.stageOnly === "boolean") {
            state.stageOnly = patch.stageOnly
          }
          const clientEventId =
            typeof patch.clientEventId === "string" &&
            patch.clientEventId.length > 0 &&
            patch.clientEventId.length <= 64
              ? patch.clientEventId
              : undefined
          broadcastSse({
            type: "control-update",
            state,
            reload: shouldReload,
            ...(clientEventId ? { clientEventId } : {}),
          })
          return Response.json(
            { ok: true, state, reloaded: shouldReload },
            { headers: baseHeaders },
          )
        }

        if (rel === "events" && req.method === "GET") {
          listener.timeout(req, 0)
          let controllerRef: ReadableStreamDefaultController<Uint8Array> | null =
            null
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerRef = controller
              sseClients.add(controller)
              controller.enqueue(encoder.encode(": connected\n\n"))
            },
            cancel() {
              if (controllerRef) sseClients.delete(controllerRef)
            },
          })
          return new Response(stream, {
            headers: {
              ...baseHeaders,
              "content-type": "text/event-stream",
            },
          })
        }

        return new Response("not found", { status: 404, headers: baseHeaders })
      }

      // 2. Real chat-embed frame proxy (/api/preview/frame/<token>/*)
      if (pathname.startsWith("/api/preview/frame/")) {
        const parsed = parsePreviewFramePath(pathname)
        if (!parsed) {
          return ownAnswer(req, new Response("not found", { status: 404 }))
        }
        if (req.method === "OPTIONS") {
          return previewFrameCors(req, new Response(null, { status: 204 }))
        }
        if (
          !safeTokenEqual(parsed.token, frameToken) ||
          state.powerMode === "expired"
        ) {
          diag.recordFrameRequest({
            method: req.method,
            path: parsed.rest,
            status: 401,
            ms: 0,
            at: Date.now(),
          })
          return ownAnswer(
            req,
            new Response("preview expired", { status: 401 }),
          )
        }
        if (framePathLeavesOrigin(parsed.rest, url.search)) {
          return ownAnswer(req, new Response("not found", { status: 404 }))
        }
        if (state.powerMode === "asleep") {
          diag.recordFrameRequest({
            method: req.method,
            path: parsed.rest,
            status: 503,
            ms: 0,
            at: Date.now(),
          })
          return asleepAnswer(req, `${pathname}${url.search}`)
        }

        const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket"
        if (upgrade) {
          refreshFromRegistry()
          if (activeSockets.size >= WS_ACTIVE_MAX) {
            diag.recordWsFail()
            return ownAnswer(
              req,
              new Response("too many websocket connections", { status: 429 }),
            )
          }
          const ok = listener.upgrade(req, {
            data: {
              target: `ws://127.0.0.1:${upstreamPort}${parsed.raw}${url.search}`,
              path: parsed.rest,
              auth: pluginAuth,
              upstream: null,
              connectTimer: null,
              queue: [],
              queueBytes: 0,
              closed: false,
            },
          })
          if (ok) return undefined
          diag.recordWsFail()
          return ownAnswer(req, new Response("upgrade failed", { status: 400 }))
        }

        // Disable Bun's 10s default idleTimeout so long-lived SSE streams and
        // slow upstreams (up to upstreamTimeoutMs headers) are never cut short.
        listener.timeout(req, 0)

        const started = Date.now()
        // Only buffer small non-GET/HEAD bodies with an explicit finite
        // Content-Length <= 1 MiB when regFile retry is configured; chunked or
        // large bodies stream directly.
        let bufferedBody: ArrayBuffer | undefined
        const rawLen = req.headers.get("content-length")
        const parsedLen = rawLen !== null ? Number(rawLen) : Number.NaN
        if (
          regFile &&
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          Number.isFinite(parsedLen) &&
          parsedLen >= 0 &&
          parsedLen <= 1024 * 1024
        ) {
          try {
            bufferedBody = await req.arrayBuffer()
          } catch {
            return ownAnswer(
              req,
              new Response("failed to read request body", { status: 400 }),
            )
          }
        }

        let attempt = await fetchUpstreamOnce(
          upstreamPort,
          pluginAuth,
          parsed.raw,
          url.search,
          req,
          bufferedBody,
        )
        if (
          !attempt.ok &&
          attempt.hop === "upstream_connect" &&
          (req.method === "GET" ||
            req.method === "HEAD" ||
            bufferedBody !== undefined) &&
          refreshFromRegistry()
        ) {
          attempt = await fetchUpstreamOnce(
            upstreamPort,
            pluginAuth,
            parsed.raw,
            url.search,
            req,
            bufferedBody,
          )
        } else if (
          attempt.ok &&
          (attempt.response.status === 401 || attempt.response.status === 403) &&
          (req.method === "GET" || req.method === "HEAD") &&
          refreshFromRegistry()
        ) {
          void attempt.response.body?.cancel().catch(() => {})
          attempt = await fetchUpstreamOnce(
            upstreamPort,
            pluginAuth,
            parsed.raw,
            url.search,
            req,
            bufferedBody,
          )
        }
        if (!attempt.ok) {
          diag.recordUpstreamError(req.method, parsed.rest, attempt.hop)
          return ownAnswer(
            req,
            Response.json(
              {
                error: "preview upstream unreachable",
                code: "preview_upstream_unreachable",
                port: upstreamPort,
                hop: attempt.hop,
              },
              { status: 502 },
            ),
          )
        }

        const upstream = attempt.response
        const ms = Date.now() - started
        diag.recordFrameRequest({
          method: req.method,
          path: parsed.rest,
          status: upstream.status,
          ms,
          at: Date.now(),
        })

        // Detect 3xx Location headers that escape the frame prefix (root-absolute
        // paths are rewritten into framePrefix by rewritePreviewBody, matching
        // production preview.ts; record if the final header still escapes).
        const rewrittenLocation = REDIRECT_STATUSES.has(upstream.status)
          ? rewritePageRedirectLocation(
              upstream.headers.get("location"),
              framePrefix,
            )
          : null
        if (REDIRECT_STATUSES.has(upstream.status)) {
          const finalLoc = rewrittenLocation ?? upstream.headers.get("location")
          if (
            finalLoc &&
            finalLoc.startsWith("/") &&
            !finalLoc.startsWith("//") &&
            !finalLoc.startsWith(framePrefix)
          ) {
            diag.recordUnrewrittenRedirect({
              method: req.method,
              path: parsed.rest,
              status: upstream.status,
              location: scrub(finalLoc),
              at: Date.now(),
            })
          }
        }

        if (req.method === "HEAD") {
          try {
            await upstream.body?.cancel()
          } catch {}
          return previewFrameCors(
            req,
            new Response(null, {
              status: upstream.status,
              statusText: upstream.statusText,
              headers: stripPreviewResponseHeaders(
                upstream.headers,
                rewrittenLocation,
              ),
            }),
          )
        }

        try {
          return previewFrameCors(
            req,
            await rewritePreviewBody(upstream, framePrefix),
          )
        } catch {
          diag.recordUpstreamError(req.method, parsed.rest, "upstream_body")
          return ownAnswer(
            req,
            Response.json(
              {
                error: "preview upstream unreachable",
                code: "preview_upstream_unreachable",
                port: upstreamPort,
                hop: "upstream_body",
              },
              { status: 502 },
            ),
          )
        }
      }

      // 3. Anything else on this loopback host is an escaped request (e.g.,
      // root-absolute fetch("/api/...") or WebSocket("/ws") or unrewritten redirect).
      if (pathname !== "/favicon.ico") {
        const rawRef = req.headers.get("referer")
        diag.recordEscaped({
          method: req.method,
          path: scrub(`${pathname}${url.search}`),
          referer: rawRef ? scrub(rawRef) : null,
          at: Date.now(),
        })
      }
      return new Response("not found (escaped preview frame prefix)", {
        status: 404,
        headers: baseHeaders,
      })
    },
    websocket: {
      open(ws) {
        activeSockets.add(ws)
        diag.recordWsOpen(ws.data.path)
        const headers: Record<string, string> = {}
        if (ws.data.auth) {
          headers["x-open-bot-page-token"] = ws.data.auth.page
          headers["x-open-bot-owner-token"] = ws.data.auth.owner
        }
        let upstream: WebSocket
        try {
          upstream = new WebSocket(ws.data.target, { headers } as never)
        } catch {
          ws.data.closed = true
          activeSockets.delete(ws)
          diag.recordWsFail()
          diag.recordWsClose(1011)
          try {
            ws.close(1011, "upstream connect failed")
          } catch {}
          return
        }
        ws.data.upstream = upstream
        upstream.binaryType = "arraybuffer"
        ws.data.connectTimer = setTimeout(() => {
          if (ws.data.closed) return
          ws.data.closed = true
          ws.data.connectTimer = null
          ws.data.queue = []
          ws.data.queueBytes = 0
          activeSockets.delete(ws)
          diag.recordWsFail()
          diag.recordWsClose(1011)
          try {
            upstream.close(1011, "upstream connect timeout")
          } catch {}
          try {
            ws.close(1011, "upstream connect timeout")
          } catch {}
        }, wsConnectTimeoutMs)
        upstream.addEventListener("open", () => {
          clearWsTimer(ws)
          if (ws.data.closed || state.powerMode !== "awake") {
            const code = state.powerMode === "asleep" ? 1001 : 1008
            try {
              upstream.close(code)
            } catch {}
            return
          }
          for (const frame of ws.data.queue) {
            try {
              upstream.send(frame)
            } catch {}
          }
          ws.data.queue = []
          ws.data.queueBytes = 0
        })
        upstream.addEventListener("message", (event) => {
          if (ws.data.closed) return
          try {
            if (typeof event.data === "string") ws.send(event.data)
            else if (event.data instanceof ArrayBuffer)
              ws.send(new Uint8Array(event.data))
          } catch {}
        })
        upstream.addEventListener("error", () => {
          if (ws.data.closed) return
          clearWsTimer(ws)
          diag.recordWsFail()
        })
        upstream.addEventListener("close", (event) => {
          clearWsTimer(ws)
          if (ws.data.closed) return
          ws.data.closed = true
          ws.data.queue = []
          ws.data.queueBytes = 0
          activeSockets.delete(ws)
          const code = forwardableCloseCode(event.code)
          diag.recordWsClose(code)
          try {
            if (code !== undefined) ws.close(code, event.reason)
            else ws.close()
          } catch {}
        })
      },
      message(ws, msg) {
        if (ws.data.closed) return
        const up = ws.data.upstream
        if (up && up.readyState === WebSocket.OPEN) {
          const payload =
            typeof msg === "string"
              ? msg
              : new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength)
          try {
            up.send(payload)
          } catch {}
          return
        }
        // Copy binary payloads before queueing to avoid pooled-buffer aliasing.
        const queued = typeof msg === "string" ? msg : new Uint8Array(msg)
        const size =
          typeof queued === "string"
            ? Buffer.byteLength(queued)
            : queued.byteLength
        if (
          ws.data.queue.length >= WS_QUEUE_MAX ||
          ws.data.queueBytes + size > WS_QUEUE_BYTES_MAX
        ) {
          clearWsTimer(ws)
          ws.data.closed = true
          ws.data.queue = []
          ws.data.queueBytes = 0
          activeSockets.delete(ws)
          diag.recordWsFail()
          diag.recordWsClose(1009)
          try {
            up?.close(1009, "queue overflow")
          } catch {}
          try {
            ws.close(1009, "queue overflow")
          } catch {}
          return
        }
        ws.data.queue.push(queued)
        ws.data.queueBytes += size
      },
      close(ws, code, reason) {
        clearWsTimer(ws)
        if (ws.data.closed) return
        ws.data.closed = true
        ws.data.queue = []
        ws.data.queueBytes = 0
        activeSockets.delete(ws)
        const fwd = forwardableCloseCode(code)
        diag.recordWsClose(fwd)
        try {
          if (fwd !== undefined) ws.data.upstream?.close(fwd, reason)
          else ws.data.upstream?.close()
        } catch {}
      },
    },
  })

  const boundPort = server.port ?? listenPort
  const base = `http://127.0.0.1:${boundPort}/${shellSecret}/`
  const stop = () => {
    revokeActiveSockets()
    for (const ctrl of sseClients) {
      try {
        ctrl.close()
      } catch {}
    }
    sseClients.clear()
    server.stop(true)
  }

  return {
    url: base,
    stageUrl: `${base}?stage=1`,
    frameUrl: `http://127.0.0.1:${boundPort}${framePrefix}`,
    diagnosticsUrl: `${base}diagnostics`,
    controlUrl: `${base}control`,
    eventsUrl: `${base}events`,
    port: boundPort,
    upstreamPort,
    session,
    path: initialPath,
    hasPluginAuth: pluginAuth !== null,
    stop,
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      strict: true,
      allowPositionals: false,
      options: {
        "upstream-port": { type: "string" },
        port: { type: "string", default: "0" },
        path: { type: "string", default: "/" },
        session: { type: "string", default: "dev" },
        "reg-file": { type: "string" },
      },
    })
    const upstreamPort = Number(values["upstream-port"])
    const port = Number(values.port ?? "0")
    const auth = parseUuidAuth(
      process.env.OB_PREVIEW_PAGE_TOKEN,
      process.env.OB_PREVIEW_OWNER_TOKEN,
    )
    const handle = startPreviewFrameSimulator({
      upstreamPort,
      port,
      path: values.path ?? "/",
      session: values.session ?? "dev",
      regFile: values["reg-file"],
      auth,
    })
    process.once("SIGINT", () => {
      handle.stop()
      process.exit(0)
    })
    process.once("SIGTERM", () => {
      handle.stop()
      process.exit(0)
    })
    console.log(
      JSON.stringify({
        url: handle.url,
        stageUrl: handle.stageUrl,
        frameUrl: handle.frameUrl,
        diagnosticsUrl: handle.diagnosticsUrl,
        controlUrl: handle.controlUrl,
        port: handle.port,
        upstreamPort: handle.upstreamPort,
        session: handle.session,
        path: handle.path,
        hasPluginAuth: handle.hasPluginAuth,
      }),
    )
  } catch (error) {
    console.log(
      JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    process.exit(1)
  }
}
