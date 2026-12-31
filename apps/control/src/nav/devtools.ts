// DevTools recorder for ob-chrome screens.
//
// Console messages, uncaught exceptions and network traffic only flow while a
// CDP session has the domains enabled — every ob-chrome/ob-page call opens and
// closes its socket, so events between calls are lost. This recorder holds one
// page socket open per screen, follows the active tab the same way the CLIs
// pick it (.tab file + pickPageTarget), and buffers everything as JSONL under
// ~/.open-bot/devtools/<session>/events.jsonl. `ob-chrome console|network`
// read that buffer; `network N --body` and `metrics` attach live instead.
//
// The process is passive and loopback-only: apart from applying the
// `ob-chrome viewport` emulation (below), it never drives the page, and it
// exits on its own after 2 minutes of an unreachable CDP endpoint (stopped
// screen), so lazy spawns cannot leak.

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  CdpProtocolError,
  type CdpSocket,
  evaluate,
  fetchBrowserEpoch,
  listPageTargets,
  openSocket,
  type PageTarget,
  pickPageTarget,
  readActiveTabId,
} from "./cdp"
import {
  applyEmulatedMediaToSession,
  readActiveMediaScheme,
  syncMedia,
} from "./media"
import {
  type DialogRecord,
  newDialogRecord,
  observeDialog,
  type PageBinding,
  readDialogRecord,
  writeDialogRecord,
} from "./page-dialogs"
import { BrowserOperationError, PageSession } from "./page-state"
import {
  redactBrowserHeaders,
  redactBrowserText,
  redactBrowserUrl,
} from "./privacy"
import {
  emulationAction,
  metricsOverride,
  shapeSpec,
  userAgentOverride,
  type ViewportSpec,
  viewportSignature,
} from "./viewport"
import { serveViewportRestore, sweepRestoreResults } from "./viewport-restore"

const MAX_LOG_BYTES = 2_000_000
const SWEEP_MS = 5000
const OPEN_STALE_MS = 10_000
const DEAD_SCREEN_MS = 120_000
const POLL_MS = 1000
export const DIALOG_ANSWER_TIMEOUT_MS = 4000

export type RequestEvent = {
  ts: number
  kind: "request"
  id: string
  sessionId?: string
  frame?: "main" | "child"
  method: string
  url: string
  type: string
  status?: number
  mime?: string
  bytes?: number
  ms?: number
  fail?: string
  redirects?: number
  flushed?: boolean
  requestHeaders?: Record<string, string>
  responseHeaders?: Record<string, string>
}

export type DevEvent =
  | {
      ts: number
      kind: "console"
      frame?: "main" | "child"
      level: string
      text: string
      url: string
    }
  | {
      ts: number
      kind: "error"
      frame?: "main" | "child"
      text: string
      url: string
    }
  | {
      ts: number
      kind: "log"
      frame?: "main" | "child"
      level: string
      source: string
      text: string
      url: string
    }
  | RequestEvent

function homeDir() {
  return process.env.HOME || "/home/agent"
}

export function eventsDir(session: string) {
  return join(homeDir(), ".open-bot/devtools", session)
}

export function eventsFile(session: string) {
  return join(eventsDir(session), "events.jsonl")
}

// ---- recorder-mediated body fetch ----
//
// Network.getResponseBody only answers in the CDP session that saw the
// request, so the CLI cannot fetch bodies with its own socket. It drops a
// one-shot request file and the recorder (which holds the live session)
// answers it. The nonce lets a late CLI ignore stale results.

export type BodyRequest = {
  nonce: string
  requestId: string
  sessionId?: string
}

function netKey(requestId: string, sessionId?: string): string {
  return sessionId ? `${sessionId}:${requestId}` : requestId
}

export type BodyResult = {
  nonce: string
  ok: boolean
  body?: string
  base64?: boolean
  error?: string
}

const BODY_RESULT_MAX = 1_000_000

// Chrome evicts a response body from the network stack the moment the page
// consumes it (fetch().then(r => r.json())), so a CLI ask seconds later gets
// "No resource found". The recorder therefore snapshots small textual bodies
// in memory at loadingFinished — never on disk, never auto-printed — and the
// handshake serves them when the live lookup has already been evicted.
const SNAPSHOT_RAW_MAX = 64_000
const SNAPSHOT_KEEP = 32
const SNAPSHOTABLE =
  /json|text|html|xml|javascript|urlencoded|form|csv|event-stream/i

type BodySnapshot = { body: string; base64: boolean }

function bodyRequestFile(dir: string) {
  return join(dir, "body.json")
}

function bodyResultFile(dir: string) {
  return join(dir, "body-result.json")
}

export function writeBodyRequest(dir: string, request: BodyRequest) {
  try {
    unlinkSync(bodyResultFile(dir))
  } catch {}
  writeFileSync(bodyRequestFile(dir), JSON.stringify(request))
}

// Returns the matching result or null while nothing has arrived yet.
export function readBodyResult(dir: string, nonce: string): BodyResult | null {
  let raw = ""
  try {
    raw = readFileSync(bodyResultFile(dir), "utf8")
  } catch {
    return null
  }
  let result: BodyResult
  try {
    result = JSON.parse(raw) as BodyResult
  } catch {
    return null
  }
  if (result.nonce !== nonce) return null
  try {
    unlinkSync(bodyResultFile(dir))
  } catch {}
  return result
}

export async function serveBodyRequest(
  socket: CdpSocket,
  dir: string,
  snapshots: Map<string, BodySnapshot>,
  canRecord = () => true,
) {
  let raw = ""
  try {
    raw = readFileSync(bodyRequestFile(dir), "utf8")
  } catch {
    return
  }
  let request: BodyRequest
  try {
    request = JSON.parse(raw) as BodyRequest
  } catch {
    try {
      unlinkSync(bodyRequestFile(dir))
    } catch {}
    return
  }
  try {
    unlinkSync(bodyRequestFile(dir))
  } catch {}
  if (!request.requestId || !request.nonce) return
  let result: BodyResult
  try {
    const response = (await socket.call(
      "Network.getResponseBody",
      { requestId: request.requestId },
      request.sessionId ? { sessionId: request.sessionId } : undefined,
    )) as { body?: string; base64Encoded?: boolean }
    const body = response.body ?? ""
    result = {
      nonce: request.nonce,
      ok: true,
      body: body.slice(0, BODY_RESULT_MAX),
      base64: response.base64Encoded,
    }
  } catch {
    // Only fall back to bare requestId when request.sessionId is absent, so an
    // evicted OOPIF body never collides with a main-frame snapshot of the same id.
    const snapshot = request.sessionId
      ? snapshots.get(netKey(request.requestId, request.sessionId))
      : snapshots.get(request.requestId)
    result = snapshot
      ? {
          nonce: request.nonce,
          ok: true,
          body: snapshot.body.slice(0, BODY_RESULT_MAX),
          base64: snapshot.base64,
        }
      : {
          nonce: request.nonce,
          ok: false,
          error: "No resource with given identifier found",
        }
  }
  if (!canRecord()) return
  try {
    writeFileSync(bodyResultFile(dir), JSON.stringify(result))
  } catch {}
}

async function snapshotBody(
  socket: CdpSocket,
  requestId: string,
  snapshots: Map<string, BodySnapshot>,
  sessionId?: string,
) {
  try {
    const response = (await socket.call(
      "Network.getResponseBody",
      { requestId },
      sessionId ? { sessionId } : undefined,
    )) as { body?: string; base64Encoded?: boolean }
    const body = response.body ?? ""
    if (body.length === 0 || body.length > SNAPSHOT_RAW_MAX) return
    snapshots.set(netKey(requestId, sessionId), {
      body,
      base64: Boolean(response.base64Encoded),
    })
    while (snapshots.size > SNAPSHOT_KEEP) {
      const oldest = snapshots.keys().next().value
      if (oldest === undefined) break
      snapshots.delete(oldest)
    }
  } catch {}
}

// ---- recorder-held viewport emulation ----
//
// CDP emulation overrides die with the socket that set them, and every CLI
// call closes its own — so the recorder (the one socket that stays open)
// holds the `ob-chrome viewport` override. The CLI writes the desired spec
// to viewport.json beside the body handshake files; the recorder applies
// or clears it on its poll loop and on every (re)attach, and reports what
// it applied in viewport-applied.json for the CLI to wait on. Deleting the
// desired file is "off".

function viewportFile(dir: string) {
  return join(dir, "viewport.json")
}

function viewportAppliedFile(dir: string) {
  return join(dir, "viewport-applied.json")
}

export function writeDesiredViewport(dir: string, spec: ViewportSpec | null) {
  mkdirSync(dir, { recursive: true })
  if (!spec) {
    try {
      unlinkSync(viewportFile(dir))
    } catch {}
    return
  }
  writeFileSync(viewportFile(dir), JSON.stringify(spec))
}

export function readDesiredViewport(dir: string): ViewportSpec | null {
  let raw = ""
  try {
    raw = readFileSync(viewportFile(dir), "utf8")
  } catch {
    return null
  }
  try {
    return shapeSpec(JSON.parse(raw))
  } catch {
    return null
  }
}

export function readAppliedSignature(dir: string): string {
  try {
    const row = JSON.parse(readFileSync(viewportAppliedFile(dir), "utf8")) as {
      signature?: unknown
    }
    return typeof row.signature === "string" ? row.signature : "off"
  } catch {
    return "off"
  }
}

function writeAppliedSignature(
  dir: string,
  signature: string,
  targetId: string,
) {
  try {
    writeFileSync(
      viewportAppliedFile(dir),
      JSON.stringify({ signature, targetId, at: Date.now() }),
    )
  } catch {}
}

// Applies or clears the override to match the desired file; returns the
// signature now in effect on this socket. Each CDP call is best-effort: a
// browser that rejects the UA metadata still gets its metrics, and the
// metrics call is the one that decides success — on its failure the old
// signature stands, so the next poll retries.
async function syncViewport(
  socket: CdpSocket,
  dir: string,
  appliedSignature: string,
  targetId: string,
): Promise<string> {
  const desired = readDesiredViewport(dir)
  const action = emulationAction(appliedSignature, desired)
  if (action === "none") return appliedSignature
  if (action === "clear") {
    await socket
      .call("Emulation.clearDeviceMetricsOverride")
      .catch(() => undefined)
    await socket
      .call("Emulation.setUserAgentOverride", { userAgent: "" })
      .catch(() => undefined)
    await socket
      .call("Emulation.setTouchEmulationEnabled", { enabled: false })
      .catch(() => undefined)
    writeAppliedSignature(dir, "off", targetId)
    return "off"
  }
  if (!desired) return appliedSignature
  try {
    await socket.call(
      "Emulation.setDeviceMetricsOverride",
      metricsOverride(desired),
    )
  } catch {
    return appliedSignature
  }
  await socket
    .call("Emulation.setUserAgentOverride", userAgentOverride(desired))
    .catch(() => undefined)
  await socket
    .call("Emulation.setTouchEmulationEnabled", {
      enabled: desired.mobile,
      ...(desired.mobile ? { maxTouchPoints: 5 } : {}),
    })
    .catch(() => undefined)
  const signature = viewportSignature(desired)
  writeAppliedSignature(dir, signature, targetId)
  return signature
}

function cdpPort(session: string): number {
  try {
    return Number(
      readFileSync(join(homeDir(), ".open-bot/cdp", session), "utf8").trim(),
    )
  } catch {
    return 0
  }
}

// ---- pure shaping (unit-tested) ----

// Per-entry text cap on the rotating events journal (#211): 400 hid the
// diagnostic suffix of long errors (an inlined SVG CSP report was unreadable);
// 2000 keeps the cause while the ~2MB rotation still bounds the file. A
// clipped entry carries an explicit marker instead of ending mid-word.
const EVENT_TEXT_CAP = 2000

function clipBrowserText(text: string): string {
  const clean = redactBrowserText(text).replace(/\s+/g, " ").trim()
  return clean.length > EVENT_TEXT_CAP
    ? `${clean.slice(0, EVENT_TEXT_CAP)}…[truncated]`
    : clean
}

// consoleAPICalled args are RemoteObjects: primitives carry `value`, objects
// only a `description` preview. Join and cap — the agent needs the message,
// not the whole object graph.
export function consoleText(args: unknown): string {
  const list = Array.isArray(args) ? args : []
  const parts = list.map((item) => {
    const row = (item ?? {}) as {
      value?: unknown
      description?: string
    }
    if (typeof row.value === "string") return row.value
    if (row.value !== undefined) {
      const text = JSON.stringify(row.value)
      return text === undefined ? String(row.value) : text
    }
    if (row.description) return row.description
    return "?"
  })
  return clipBrowserText(parts.join(" "))
}

export function shapeConsole(params: Record<string, unknown>): DevEvent {
  const stack = params.stackTrace as
    | { callFrames?: { url?: string }[] }
    | undefined
  return {
    ts: Date.now(),
    kind: "console",
    level: String(params.type ?? "log"),
    text: consoleText(params.args),
    url: redactBrowserUrl(String(stack?.callFrames?.[0]?.url ?? "")),
  }
}

export function shapeException(params: Record<string, unknown>): DevEvent {
  const details = (params.exceptionDetails ?? {}) as {
    text?: string
    url?: string
    exception?: { description?: string; className?: string }
  }
  const raw =
    details.exception?.description ||
    details.exception?.className ||
    details.text ||
    "exception"
  return {
    ts: Date.now(),
    kind: "error",
    text: clipBrowserText(raw),
    url: redactBrowserUrl(String(details.url ?? "")),
  }
}

// Log.entryAdded nests the fields under `entry` ({source, level, text, url}).
export function shapeLogEntry(params: Record<string, unknown>): DevEvent {
  const entry = (params.entry ?? {}) as Record<string, unknown>
  return {
    ts: Date.now(),
    kind: "log",
    level: String(entry.level ?? params.level ?? "info"),
    source: String(entry.source ?? ""),
    text: clipBrowserText(String(entry.text ?? "")),
    url: redactBrowserUrl(String(entry.url ?? params.url ?? "")),
  }
}

export type NetMap = Map<string, RequestEvent>

// Merges Network domain events into one record per request id. Returns the
// record when it is final (loadingFinished/loadingFailed) so the caller can
// write it exactly once; everything else stays in the map until then, or
// until staleRequests flushes a hung request.
export function mergeNetworkEvent(
  map: NetMap,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
  frame?: "main" | "child",
): DevEvent | null {
  if (method === "Network.requestWillBeSent") {
    const id = String(params.requestId ?? "")
    if (!id) return null
    const key = netKey(id, sessionId)
    const existing = map.get(key)
    if (existing) {
      // A redirect reuses the request id: fold the interim response in and
      // count the hop.
      if (params.redirectResponse) {
        const redirect = params.redirectResponse as Record<string, unknown>
        existing.status = Number(redirect.status) || existing.status
        existing.mime = String(redirect.mimeType ?? existing.mime ?? "")
        existing.redirects = (existing.redirects ?? 0) + 1
      }
      return null
    }
    const request = (params.request ?? {}) as Record<string, unknown>
    map.set(key, {
      ts: Date.now(),
      kind: "request",
      id,
      ...(sessionId ? { sessionId } : {}),
      ...(frame ? { frame } : {}),
      method: String(request.method ?? ""),
      url: redactBrowserUrl(String(request.url ?? "")),
      type: String(params.type ?? ""),
      requestHeaders: redactBrowserHeaders(request.headers),
    })
    return null
  }
  const id = String(params.requestId ?? "")
  const key = netKey(id, sessionId)
  const record = map.get(key)
  if (!record) return null
  if (method === "Network.responseReceived") {
    const response = (params.response ?? {}) as Record<string, unknown>
    record.status = Number(response.status) || record.status
    record.mime = String(response.mimeType ?? record.mime ?? "")
    record.responseHeaders = redactBrowserHeaders(response.headers)
    return null
  }
  if (method === "Network.loadingFinished") {
    record.bytes = Number(params.encodedDataLength ?? 0) || undefined
    record.ms = Date.now() - record.ts
    map.delete(key)
    return record
  }
  if (method === "Network.loadingFailed") {
    record.fail = redactBrowserText(String(params.errorText ?? "failed"))
    record.ms = Date.now() - record.ts
    map.delete(key)
    return record
  }
  return null
}

// Hung requests (a fetch that never settles) get one flushed line so the
// buffer still shows them; `flushed` keeps later sweeps from rewriting, and
// a late completion writes a second line the reader folds by id.
export function staleRequests(map: NetMap, now: number): RequestEvent[] {
  const out: RequestEvent[] = []
  for (const record of map.values()) {
    if (!record.flushed && now - record.ts >= OPEN_STALE_MS) {
      record.flushed = true
      record.ms = now - record.ts
      out.push(record)
    }
  }
  return out
}

// ---- buffered reads (unit-tested) ----

function tailLines(file: string, max: number): string[] {
  let raw = ""
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return []
  }
  const lines = raw.split("\n").filter((line) => line.trim() !== "")
  return lines.slice(-max)
}

export type ConsoleRow = {
  n: number
  ts: number
  level: string
  text: string
  url: string
}
export type ConsoleWindow = {
  rows: ConsoleRow[]
  // Entries matching every filter before the limit cut.
  total: number
}

// Origin of a journal entry's url, or null when it has none (eval'd code,
// unreadable). Compared as an origin so a loopback port or a path suffix
// cannot pass for the requested site.
export function eventOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : null
  } catch {
    return null
  }
}

// The whole journal is scanned: a document scope has to reach back to its
// start even when chatty pages pushed thousands of request lines after it.
function journalLines(file: string): string[] {
  const out: string[] = []
  for (const path of [prevFile(file), file]) {
    let raw = ""
    try {
      raw = readFileSync(path, "utf8")
    } catch {
      continue
    }
    for (const line of raw.split("\n")) if (line.trim() !== "") out.push(line)
  }
  return out
}

export type ConsoleWindowOptions = {
  // Inclusive lower bound on the entry timestamp (epoch ms).
  since?: number
  // Exact origin an entry's url must come from.
  origin?: string
  // Optional frame filter ("main" | "child").
  frame?: "main" | "child"
}

export function readConsoleWindow(
  file: string,
  level: string,
  limit: number,
  options: ConsoleWindowOptions = {},
): ConsoleWindow {
  const out: Omit<ConsoleRow, "n">[] = []
  const since = options.since
  const origin = options.origin ?? ""
  const frameFilter = options.frame
  for (const line of journalLines(file)) {
    let event: DevEvent
    try {
      event = JSON.parse(line) as DevEvent
    } catch {
      continue
    }
    let rowLevel: string
    if (event.kind === "console") {
      if (level && event.level !== level) continue
      rowLevel = event.level
    } else if (event.kind === "error") {
      if (level && level !== "error") continue
      rowLevel = "error"
    } else if (event.kind === "log") {
      if (level && event.level !== level) continue
      rowLevel = event.level
    } else continue
    if (frameFilter) {
      const eventFrame = event.frame ?? "main"
      if (eventFrame !== frameFilter) continue
    }
    if (
      since !== undefined &&
      !(Number.isFinite(event.ts) && event.ts >= since)
    )
      continue
    if (origin && eventOrigin(event.url) !== origin) continue
    out.push({
      ts: event.ts,
      level: rowLevel,
      text: event.text,
      url: event.url,
    })
  }
  return {
    total: out.length,
    rows: out.slice(-limit).map((row, index) => ({
      ...row,
      text: redactBrowserText(row.text),
      url: redactBrowserUrl(row.url),
      n: index + 1,
    })),
  }
}

export function readConsole(
  file: string,
  level: string,
  limit: number,
): ConsoleRow[] {
  return readConsoleWindow(file, level, limit).rows
}

// ---- recorder-mediated dialog answer ----
//
// `Page.handleJavaScriptDialog` is honored only from a session whose Page
// domain was enabled when the dialog opened: a session that attaches later is
// answered "No dialog is showing" and its `Page.enable` blocks until the
// dialog closes (measured on Chrome 158). The recorder holds the one enabled
// session, so `ob-chrome dialog` hands it the answer through a one-shot
// request file. The request names the exact dialog (record sequence) and
// expires, so a late or stale request can never answer a different dialog.
// The sequence restarts at 0 whenever the recorder starts or re-attaches, so
// the request also names the record's generation: a restarted recorder
// tracking a new first dialog on the same tab must not receive an old answer.

export type DialogAnswerRequest = PageBinding & {
  nonce: string
  observerId: string
  sequence: number
  accept: boolean
  promptText?: string
  expiresAt: number
}

export type DialogAnswerResult = {
  nonce: string
  state: "sent" | "not_sent" | "unknown"
  error?: string
}

function dialogAnswerFile(dir: string) {
  return join(dir, "dialog-answer.json")
}

function dialogAnswerResultFile(dir: string) {
  return join(dir, "dialog-answer-result.json")
}

export function writeDialogAnswer(dir: string, request: DialogAnswerRequest) {
  mkdirSync(dir, { recursive: true })
  try {
    unlinkSync(dialogAnswerResultFile(dir))
  } catch {}
  // Renamed into place: the recorder's poll must never read half a request.
  const file = dialogAnswerFile(dir)
  const temp = `${file}.${process.pid}.tmp`
  // A prompt answer is typed text: same permissions as the dialog record.
  writeFileSync(temp, JSON.stringify(request), { mode: 0o600 })
  renameSync(temp, file)
}

export function readDialogAnswer(dir: string): DialogAnswerRequest | null {
  try {
    const raw = JSON.parse(
      readFileSync(dialogAnswerFile(dir), "utf8"),
    ) as Record<string, unknown>
    if (
      typeof raw.nonce !== "string" ||
      !raw.nonce ||
      typeof raw.observerId !== "string" ||
      !raw.observerId ||
      typeof raw.targetId !== "string" ||
      typeof raw.browserEpoch !== "string" ||
      !Number.isSafeInteger(raw.sequence) ||
      typeof raw.accept !== "boolean" ||
      !Number.isFinite(raw.expiresAt) ||
      (raw.promptText !== undefined && typeof raw.promptText !== "string")
    )
      return null
    return {
      nonce: raw.nonce,
      observerId: String(raw.observerId),
      targetId: raw.targetId,
      browserEpoch: raw.browserEpoch,
      sequence: Number(raw.sequence),
      accept: raw.accept,
      ...(typeof raw.promptText === "string"
        ? { promptText: raw.promptText }
        : {}),
      expiresAt: Number(raw.expiresAt),
    }
  } catch {
    return null
  }
}

export function clearDialogAnswer(dir: string) {
  try {
    unlinkSync(dialogAnswerFile(dir))
  } catch {}
}

export function writeDialogAnswerResult(
  dir: string,
  result: DialogAnswerResult,
) {
  mkdirSync(dir, { recursive: true })
  const file = dialogAnswerResultFile(dir)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(result), { mode: 0o600 })
  renameSync(temp, file)
}

// Returns the matching result and consumes it, or null while nothing arrived.
export function readDialogAnswerResult(
  dir: string,
  nonce: string,
): DialogAnswerResult | null {
  let raw = ""
  try {
    raw = readFileSync(dialogAnswerResultFile(dir), "utf8")
  } catch {
    return null
  }
  let result: DialogAnswerResult
  try {
    result = JSON.parse(raw) as DialogAnswerResult
  } catch {
    return null
  }
  if (result.nonce !== nonce) return null
  try {
    unlinkSync(dialogAnswerResultFile(dir))
  } catch {}
  return result
}

export async function serveDialogAnswer(
  socket: CdpSocket,
  dir: string,
  dialog: DialogRecord | null,
  now = Date.now(),
) {
  const request = readDialogAnswer(dir)
  if (!request) return
  clearDialogAnswer(dir)
  const refuse = (error: string) => ({
    nonce: request.nonce,
    state: "not_sent" as const,
    error,
  })
  let result: DialogAnswerResult
  if (
    !dialog ||
    dialog.state !== "open" ||
    dialog.targetId !== request.targetId ||
    dialog.browserEpoch !== request.browserEpoch ||
    // Another recorder generation: its sequence numbers mean other dialogs.
    dialog.observerId !== request.observerId ||
    dialog.sequence !== request.sequence ||
    now > request.expiresAt
  )
    result = refuse("the recorder is not tracking this dialog")
  else {
    try {
      await socket.call(
        "Page.handleJavaScriptDialog",
        {
          accept: request.accept,
          ...(request.promptText !== undefined
            ? { promptText: request.promptText }
            : {}),
        },
        { timeoutMs: DIALOG_ANSWER_TIMEOUT_MS },
      )
      result = { nonce: request.nonce, state: "sent" }
    } catch (error) {
      // Only the browser's own protocol error is a definite non-application.
      result =
        error instanceof CdpProtocolError
          ? refuse(error.message)
          : {
              nonce: request.nonce,
              state: "unknown",
              error:
                error instanceof Error ? error.message : "dialog answer failed",
            }
    }
  }
  try {
    writeDialogAnswerResult(dir, result)
  } catch {}
}

// ---- per-tab document start ----
//
// `ob-chrome console` defaults to the active tab's current document. The
// recorder is the one socket that sees the main frame commit, so it stamps
// the document start here: at every cross-document main-frame navigation,
// and at (re)attach from the page's own `performance.timeOrigin` (a tab
// created and loaded before the recorder attached has no navigation event
// to wait for).

export type DocumentMarker = {
  version: 1
  targetId: string
  frameId: string
  loaderId: string
  url: string
  startedAt: number
  source: "navigation" | "attach"
}

function documentFile(dir: string) {
  return join(dir, "document.json")
}

// Same-document navigations (hash change, pushState) keep the document: the
// console scope must not reset on every SPA route change.
export function documentMarkerFromEvent(
  targetId: string,
  raw: unknown,
  now = Date.now(),
): DocumentMarker | null {
  const message = raw as {
    method?: string
    params?: {
      frame?: {
        id?: unknown
        loaderId?: unknown
        url?: unknown
        parentId?: unknown
      }
      type?: unknown
    }
  } | null
  if (message?.method !== "Page.frameNavigated") return null
  const frame = message.params?.frame
  if (!frame || frame.parentId || typeof frame.id !== "string") return null
  if (message.params?.type === "navigatedWithinDocument") return null
  return {
    version: 1,
    targetId,
    frameId: frame.id,
    loaderId: String(frame.loaderId ?? ""),
    url: redactBrowserUrl(String(frame.url ?? "")),
    startedAt: now,
    source: "navigation",
  }
}

// A back-forward-cache restore replays `Page.frameNavigated` for a document
// that never went away: same loaderId and same `performance.timeOrigin`
// (measured on Chrome 158). The document did not start over, so its earlier
// entries stay in the console scope — the stamp on disk is kept.
export function nextDocumentMarker(
  dir: string,
  marker: DocumentMarker,
): DocumentMarker {
  if (!marker.loaderId) return marker
  const current = readDocumentMarker(dir)
  return current &&
    current.targetId === marker.targetId &&
    current.loaderId === marker.loaderId
    ? current
    : marker
}

export function writeDocumentMarker(dir: string, marker: DocumentMarker) {
  mkdirSync(dir, { recursive: true })
  const file = documentFile(dir)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(marker))
  renameSync(temp, file)
}

export function readDocumentMarker(dir: string): DocumentMarker | null {
  try {
    const raw = JSON.parse(readFileSync(documentFile(dir), "utf8")) as Record<
      string,
      unknown
    >
    if (
      raw.version !== 1 ||
      typeof raw.targetId !== "string" ||
      !raw.targetId ||
      typeof raw.frameId !== "string" ||
      typeof raw.loaderId !== "string" ||
      !Number.isFinite(raw.startedAt) ||
      (raw.source !== "navigation" && raw.source !== "attach")
    )
      return null
    return {
      version: 1,
      targetId: raw.targetId,
      frameId: raw.frameId,
      loaderId: raw.loaderId,
      url: redactBrowserUrl(String(raw.url ?? "")),
      startedAt: Number(raw.startedAt),
      source: raw.source,
    }
  } catch {
    return null
  }
}

// Best-effort seed on attach: ids from the frame tree, the start from the
// page itself. Anything unreadable falls back to "now", which is still
// truthful for a socket that records nothing earlier than its own attach.
async function seedDocumentMarker(
  socket: CdpSocket,
  dir: string,
  targetId: string,
  canRecord: () => boolean,
): Promise<void> {
  const tree = (await socket
    .call("Page.getFrameTree", undefined, { timeoutMs: 2000 })
    .catch(() => null)) as {
    frameTree?: { frame?: Record<string, unknown> }
  } | null
  const page = await evaluate(
    socket,
    "Math.floor(performance.timeOrigin)",
  ).catch(() => null)
  const frame = tree?.frameTree?.frame
  const startedAt =
    typeof page === "number" && Number.isFinite(page) ? page : Date.now()
  if (!canRecord()) return
  try {
    writeDocumentMarker(dir, {
      version: 1,
      targetId,
      frameId: typeof frame?.id === "string" ? frame.id : "",
      loaderId: String(frame?.loaderId ?? ""),
      url: redactBrowserUrl(String(frame?.url ?? "")),
      startedAt,
      source: "attach",
    })
  } catch {}
}

export type RequestRow = Omit<RequestEvent, "kind" | "flushed">

// Duplicate ids (sweep flush + late completion) fold to the last line while
// keeping first-appearance order, so the printed window reads chronologically.
export function readNetwork(
  file: string,
  filter: string,
  limit: number,
  frameFilter?: "main" | "child",
): RequestRow[] {
  const byId = new Map<string, RequestEvent>()
  const order: string[] = []
  for (const line of tailLines(file, 600)) {
    let event: DevEvent
    try {
      event = JSON.parse(line) as DevEvent
    } catch {
      continue
    }
    if (event.kind !== "request") continue
    if (frameFilter) {
      const eventFrame = event.frame ?? "main"
      if (eventFrame !== frameFilter) continue
    }
    if (filter && !event.url.toLowerCase().includes(filter.toLowerCase()))
      continue
    const key = netKey(event.id, event.sessionId)
    if (!byId.has(key)) order.push(key)
    const { kind: _kind, flushed: _flushed, ...rest } = event
    byId.set(key, {
      ...rest,
      url: redactBrowserUrl(event.url),
      fail: event.fail ? redactBrowserText(event.fail) : undefined,
      requestHeaders: redactBrowserHeaders(event.requestHeaders),
      responseHeaders: redactBrowserHeaders(event.responseHeaders),
    } as RequestEvent)
  }
  return order
    .map((key) => byId.get(key))
    .filter((row): row is RequestEvent => row !== undefined)
    .slice(-limit)
}

// ---- writer ----

function prevFile(file: string) {
  return file.replace(/\.jsonl$/, ".1.jsonl")
}

function writeEvent(file: string, event: DevEvent) {
  try {
    if (statSync(file).size > MAX_LOG_BYTES) {
      try {
        unlinkSync(prevFile(file))
      } catch {}
      try {
        renameSync(file, prevFile(file))
      } catch {}
    }
  } catch {}
  try {
    appendFileSync(file, `${JSON.stringify(event)}\n`)
  } catch {}
}

// ---- recorder loop ----

// Block both ordinary VNC takeovers and holds from older desktops. A
// recorder can be paused for the whole takeover, so also fence late replay.
function captureCutoff(marker: string, session: string): number | null {
  try {
    const gates = "/run/open-bot/screens/.commands"
    if (statSync(gates, { throwIfNoEntry: false })) {
      const ticket = readFileSync(join(gates, session + ".ticket"), "utf8")
      if (ticket.split(" ")[1] !== "ready") return null
    }
    let cutoff = 0
    for (const suffix of ["hold", "login"]) {
      const path = `${marker}.${suffix}`
      if (statSync(path, { throwIfNoEntry: false })) return null
      const end = statSync(`${path}-ended`, { throwIfNoEntry: false })
      if (end) cutoff = Math.max(cutoff, Math.ceil(end.mtimeMs))
    }
    return cutoff
  } catch {
    return null
  }
}

// Runtime.enable and Log.enable replay cached entries, including from child
// frames. Use Chrome's original wall clock in milliseconds, never receipt time.
function replayBeforeHandoffEnd(raw: unknown, cutoff: number): boolean {
  if (!cutoff) return false
  const event = raw as {
    method?: string
    params?: { timestamp?: number; entry?: { timestamp?: number } }
  } | null
  let timestamp: number | undefined
  if (event?.method === "Log.entryAdded")
    timestamp = event.params?.entry?.timestamp
  else if (
    event?.method === "Runtime.consoleAPICalled" ||
    event?.method === "Runtime.exceptionThrown"
  )
    timestamp = event.params?.timestamp
  else return false
  return (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= cutoff
  )
}

export type FrameTracking = {
  mainFrameId: string
  childSessions: Set<string>
  // Maps root-session executionContextId -> frameId so contexts emitted BEFORE
  // mainFrameId is learned are still classified accurately on lookup.
  contextFrames: Map<number, string>
  autoAttachSocket?: CdpSocket
  autoAttachUnsub?: () => void
}

export function classifyConsoleFrame(
  sessionId: string | undefined,
  method: string,
  params: Record<string, unknown>,
  tracking?: FrameTracking,
): "main" | "child" {
  if (sessionId) return "child"
  if (!tracking?.mainFrameId) return "main"
  const ctxId =
    method === "Runtime.exceptionThrown"
      ? ((
          params.exceptionDetails as { executionContextId?: number } | undefined
        )?.executionContextId ??
        (typeof params.executionContextId === "number"
          ? params.executionContextId
          : undefined))
      : typeof params.executionContextId === "number"
        ? params.executionContextId
        : undefined
  if (typeof ctxId !== "number") return "main"
  const frameId = tracking.contextFrames.get(ctxId)
  return frameId && frameId !== tracking.mainFrameId ? "child" : "main"
}

export function handleEvent(
  open: NetMap,
  file: string,
  raw: unknown,
  snapshots: Map<string, BodySnapshot>,
  socket: () => CdpSocket | null,
  tracking?: FrameTracking,
) {
  const message = (raw ?? {}) as {
    method?: string
    sessionId?: string
    params?: Record<string, unknown>
  }
  const method = message.method ?? ""
  const sessionId =
    typeof message.sessionId === "string" && message.sessionId
      ? message.sessionId
      : undefined
  const params = message.params ?? {}
  if (tracking && !sessionId) {
    if (method === "Runtime.executionContextCreated") {
      const ctx = params.context as
        | { id?: number; auxData?: { frameId?: string } }
        | undefined
      if (
        typeof ctx?.id === "number" &&
        typeof ctx.auxData?.frameId === "string"
      ) {
        tracking.contextFrames.set(ctx.id, ctx.auxData.frameId)
      }
    } else if (method === "Runtime.executionContextDestroyed") {
      if (typeof params.executionContextId === "number") {
        tracking.contextFrames.delete(params.executionContextId)
      }
    } else if (method === "Runtime.executionContextsCleared") {
      tracking.contextFrames.clear()
    }
  }
  const isChildNetwork =
    Boolean(sessionId) ||
    Boolean(
      tracking?.mainFrameId &&
        typeof params.frameId === "string" &&
        params.frameId !== tracking.mainFrameId,
    )
  let event: DevEvent | null = null
  if (method === "Runtime.consoleAPICalled") {
    event = shapeConsole(params)
    if (event)
      event.frame = classifyConsoleFrame(sessionId, method, params, tracking)
  } else if (method === "Runtime.exceptionThrown") {
    event = shapeException(params)
    if (event)
      event.frame = classifyConsoleFrame(sessionId, method, params, tracking)
  } else if (method === "Log.entryAdded") {
    event = shapeLogEntry(params)
    if (event) event.frame = sessionId ? "child" : "main"
  } else {
    event = mergeNetworkEvent(
      open,
      method,
      params,
      sessionId,
      isChildNetwork ? "child" : "main",
    )
  }
  if (!event) return
  writeEvent(file, event)
  // Snapshot candidates right away: consumed fetch bodies are unretained
  // within moments of this event.
  if (
    event.kind === "request" &&
    !event.fail &&
    SNAPSHOTABLE.test(event.mime ?? "") &&
    (event.bytes ?? 0) <= SNAPSHOT_RAW_MAX
  ) {
    const live = socket()
    if (live) void snapshotBody(live, event.id, snapshots, event.sessionId)
  }
}

export async function enableRecorderDomains(
  socket: CdpSocket,
  binding: PageBinding,
  dialog: () => DialogRecord | null,
  tracking?: FrameTracking,
  dir?: string,
): Promise<boolean> {
  const page = new PageSession(socket, binding, dialog)
  const deadline = Date.now() + 8000
  try {
    if (tracking && !tracking.mainFrameId) {
      await page.call("Page.enable", undefined, deadline)
      const tree = (await page.call(
        "Page.getFrameTree",
        undefined,
        deadline,
      )) as { frameTree?: { frame?: { id?: string } } }
      if (tree.frameTree?.frame?.id) {
        tracking.mainFrameId = tree.frameTree.frame.id
      }
    }
    await page.initialize(deadline)
    if (tracking && page.frame?.id) tracking.mainFrameId = page.frame.id
    await page.call("Log.enable", undefined, deadline)
    await page.call("Network.enable", undefined, deadline)
    if (tracking) {
      // Bind directly to this live socket ONCE (guarded against retries) BEFORE
      // setAutoAttach so existing OOPIFs/workers that pause on attach always
      // get resumed without deadlock or duplicate listeners.
      if (tracking.autoAttachSocket !== socket) {
        tracking.autoAttachUnsub?.()
        tracking.autoAttachSocket = socket
        tracking.autoAttachUnsub = socket.onEvent?.((raw) => {
          const msg = raw as {
            method?: string
            params?: Record<string, unknown>
          } | null
          if (!msg?.method) return
          if (msg.method === "Target.attachedToTarget") {
            const params = msg.params ?? {}
            const sid =
              typeof params.sessionId === "string" ? params.sessionId : ""
            const info = params.targetInfo as { type?: string } | undefined
            const waiting = params.waitingForDebugger === true
            if (!sid) return
            void (async () => {
              try {
                if (info?.type === "iframe") {
                  tracking.childSessions.add(sid)
                  await socket
                    .call("Runtime.enable", undefined, { sessionId: sid })
                    .catch(() => undefined)
                  await socket
                    .call("Log.enable", undefined, { sessionId: sid })
                    .catch(() => undefined)
                  await socket
                    .call("Network.enable", undefined, { sessionId: sid })
                    .catch(() => undefined)
                  if (dir && binding.browserEpoch) {
                    const scheme = readActiveMediaScheme(
                      dir,
                      binding.targetId,
                      binding.browserEpoch,
                    )
                    if (scheme) {
                      await applyEmulatedMediaToSession(socket, scheme, sid)
                    }
                  }
                }
              } finally {
                if (waiting) {
                  await socket
                    .call("Runtime.runIfWaitingForDebugger", undefined, {
                      sessionId: sid,
                    })
                    .catch(() => undefined)
                }
              }
            })()
          } else if (msg.method === "Target.detachedFromTarget") {
            const sid =
              typeof msg.params?.sessionId === "string"
                ? msg.params.sessionId
                : ""
            if (sid) tracking.childSessions.delete(sid)
          }
        })
      }
      try {
        await page.call(
          "Target.setAutoAttach",
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          deadline,
        )
      } catch (error) {
        // Never swallow blocked_dialog: let the outer catch return domainsReady=false
        // so the recorder retries once the native dialog closes.
        if (
          error instanceof BrowserOperationError &&
          error.receipt.navigation?.outcome === "blocked_dialog"
        ) {
          throw error
        }
      }
    }
    return true
  } catch (error) {
    // Keep Page observation attached while the native modal is open. Its
    // closing event lets the loop finish enabling the other domains later.
    if (
      error instanceof BrowserOperationError &&
      error.receipt.navigation?.outcome === "blocked_dialog"
    )
      return false
    throw error
  } finally {
    page.close()
  }
}

async function attach(
  target: PageTarget,
  onMessage: (raw: unknown) => void,
  binding: PageBinding,
  dialog: () => DialogRecord | null,
  tracking?: FrameTracking,
  dir?: string,
): Promise<{ socket: CdpSocket; ready: boolean }> {
  const socket = await openSocket(target.webSocketDebuggerUrl, onMessage)
  try {
    return {
      socket,
      ready: await enableRecorderDomains(
        socket,
        binding,
        dialog,
        tracking,
        dir,
      ),
    }
  } catch (error) {
    socket.close()
    throw error
  }
}

export async function record(session: string): Promise<void> {
  const dir = eventsDir(session)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "recorder.pid"), String(process.pid))
  } catch {}
  const file = eventsFile(session)
  const marker = join(homeDir(), ".open-bot/vnc", session)
  const open: NetMap = new Map()
  let snapshots = new Map<string, BodySnapshot>()
  let dialog: DialogRecord | null = null
  const publishDialog = () => {
    if (dialog) {
      try {
        writeDialogRecord(dir, dialog)
      } catch {}
    }
  }
  const invalidateDialog = () => {
    if (dialog && dialog.state !== "unknown") {
      dialog = { ...dialog, state: "unknown", observedAt: Date.now() }
      publishDialog()
    }
  }
  const tracking: FrameTracking = {
    mainFrameId: "",
    childSessions: new Set<string>(),
    contextFrames: new Map<number, string>(),
  }
  let markerTarget = ""
  const onMessage = (raw: unknown) => {
    const msg = raw as { method?: string; sessionId?: string } | null
    const isMainSession = !msg?.sessionId
    if (isMainSession) {
      if (dialog) {
        const changed = observeDialog(dialog, raw)
        if (changed) {
          dialog = changed
          publishDialog()
        }
      }
      const method = msg?.method
      if (
        method === "Inspector.targetCrashed" ||
        method === "Inspector.detached"
      )
        invalidateDialog()
      if (markerTarget) {
        const marker = documentMarkerFromEvent(markerTarget, raw, Date.now())
        if (marker) {
          try {
            writeDocumentMarker(dir, nextDocumentMarker(dir, marker))
          } catch {}
        }
      }
    }
    handleEvent(open, file, raw, snapshots, () => socket, tracking)
  }
  let socket: CdpSocket | null = null
  let bound = ""
  let domainsReady = false
  // Emulation in effect on the live socket; a fresh socket has none, so
  // every (re)attach resets it and syncViewport re-applies the desired file.
  let appliedViewport = "off"
  let mediaRequest = ""
  let deadSince = 0
  let lastSweep = 0
  let poll = 0
  let lastCutoff = captureCutoff(marker, session)
  const detach = () => {
    invalidateDialog()
    try {
      socket?.close()
    } catch {}
    socket = null
    bound = ""
    markerTarget = ""
    domainsReady = false
    appliedViewport = "off"
    mediaRequest = ""
    tracking.mainFrameId = ""
    tracking.childSessions.clear()
    tracking.contextFrames.clear()
    tracking.autoAttachUnsub?.()
    tracking.autoAttachUnsub = undefined
    tracking.autoAttachSocket = undefined
  }
  for (;;) {
    const now = Date.now()
    const cutoff = captureCutoff(marker, session)
    if (cutoff !== lastCutoff) {
      detach()
      open.clear()
      // Late Network.getResponseBody replies may still fill the old map.
      snapshots = new Map()
      lastCutoff = cutoff
    }
    if (cutoff === null) {
      if (cdpPort(session)) deadSince = 0
      else if (!deadSince) deadSince = now
      else if (now - deadSince > DEAD_SCREEN_MS) break
      await Bun.sleep(POLL_MS)
      continue
    }
    // The closure belongs to this attach. Even queued events on a closing
    // socket must be discarded when sign-in starts or ends between polls.
    const canRecord = () => captureCutoff(marker, session) === cutoff
    try {
      const targets = await listPageTargets(cdpPort(session))
      if (!canRecord()) continue
      deadSince = 0
      const target = pickPageTarget(targets, readActiveTabId(session))
      if (target && bound !== target.id) {
        detach()
        try {
          const binding = {
            targetId: target.id,
            browserEpoch: (await fetchBrowserEpoch(cdpPort(session))) ?? "",
          }
          if (!canRecord()) continue
          dialog = newDialogRecord(binding, readDialogRecord(dir, binding))
          publishDialog()
          markerTarget = target.id
          const attached = await attach(
            target,
            (raw) => {
              if (canRecord() && !replayBeforeHandoffEnd(raw, cutoff))
                onMessage(raw)
            },
            binding,
            () => dialog,
            tracking,
            dir,
          )
          socket = attached.socket
          domainsReady = attached.ready
          bound = target.id
          if (!canRecord()) continue
          // A fresh socket carries no override: say so before re-applying,
          // so a stale applied file never claims a dead browser's viewport.
          writeAppliedSignature(dir, "off", bound)
          if (dialog.state !== "open") {
            if (domainsReady)
              await seedDocumentMarker(socket, dir, bound, canRecord)
            appliedViewport = await syncViewport(socket, dir, "off", bound)
          }
        } catch {
          invalidateDialog()
          socket = null
          bound = ""
        }
      } else if (poll % 5 === 0 && socket && dialog?.state !== "open") {
        // Cheap liveness ping: a crashed renderer closes the ws, but a wedged
        // one stops answering without closing. Re-attach on connection errors
        // only; a mid-navigation context error is normal and kept.
        await evaluate(socket, "1").catch((error: unknown) => {
          const message = error instanceof Error ? error.message : ""
          if (dialog?.state === "open") return
          if (/connection|timed out|closed/i.test(message)) {
            invalidateDialog()
            socket?.close()
            socket = null
            bound = ""
            appliedViewport = "off"
          }
        })
      }
    } catch {
      invalidateDialog()
      if (deadSince === 0) deadSince = now
      else if (now - deadSince > DEAD_SCREEN_MS) break
    }
    if (!canRecord()) continue
    if (now - lastSweep > SWEEP_MS) {
      lastSweep = now
      for (const event of staleRequests(open, now)) writeEvent(file, event)
      // A restore answer nobody came back for (its capture gave up) must
      // not accumulate one file per capture.
      sweepRestoreResults(dir)
    }
    if (socket && dialog?.state !== "open") {
      if (!domainsReady && dialog) {
        try {
          domainsReady = await enableRecorderDomains(
            socket,
            dialog,
            () => dialog,
            tracking,
            dir,
          )
        } catch {
          invalidateDialog()
          socket.close()
          socket = null
          bound = ""
        }
      }
    }
    // Served while a dialog is open too: answering it is the one recorder
    // action that must not wait for the renderer to be unblocked.
    if (!canRecord()) continue
    if (socket) await serveDialogAnswer(socket, dir, dialog)
    if (socket && dialog?.state !== "open") {
      const held = socket
      // A scaled capture (xshot.ts) wedges the emulation from a second CDP
      // session and asks here for a restore (#303/#209): clear, then let the
      // normal sync below re-apply the desired spec on THIS socket — the one
      // that owns the override. A plain re-assert does not heal it.
      await serveViewportRestore(dir, async (request) => {
        // The emulation is the bound target's: healing another tab would
        // re-assert nothing the capture measured. The capture side then
        // reports the restore as unconfirmed, naming the tab.
        if (request.targetId && request.targetId !== bound)
          throw new Error(
            `the recorder is attached to tab ${bound || "(none)"}, not the captured tab ${request.targetId} — make the captured tab the active one (ob-chrome tab switch N) so the recorder rebinds, then re-apply the viewport`,
          )
        await held
          .call("Emulation.clearDeviceMetricsOverride")
          .catch(() => undefined)
        appliedViewport = "off"
        appliedViewport = await syncViewport(held, dir, appliedViewport, bound)
        // syncViewport keeps the "off" it was handed when the override was
        // refused: say so instead of answering ok with nothing re-applied.
        if (appliedViewport === "off" && readDesiredViewport(dir))
          throw new Error(
            "the emulated viewport spec is set but Chromium refused to re-apply it",
          )
        return appliedViewport
      })
      appliedViewport = await syncViewport(socket, dir, appliedViewport, bound)
      if (dialog?.browserEpoch) {
        mediaRequest = await syncMedia(
          socket,
          dir,
          bound,
          dialog.browserEpoch,
          mediaRequest,
          tracking.childSessions,
        ).catch(() => mediaRequest)
      }
      if (canRecord()) await serveBodyRequest(socket, dir, snapshots, canRecord)
    }
    poll += 1
    await Bun.sleep(POLL_MS)
  }
  try {
    invalidateDialog()
    socket?.close()
  } catch {}
}

// Lazy start used by the CLI verbs: a recorder the screen-up script started
// (run_dir pid group) or one a previous call spawned keeps running; only a
// dead one is replaced. Same-user pidfiles make kill(0) a reliable probe.
export function ensureRecorder(session: string | undefined) {
  if (!session || !/^[\w-]+$/.test(session)) return
  const pidFile = join(eventsDir(session), "recorder.pid")
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim())
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 0)
      return
    }
  } catch {}
  try {
    const child = Bun.spawn(
      [
        "setsid",
        process.execPath,
        join(import.meta.dir, "devtools.ts"),
        session,
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    )
    child.unref()
  } catch {}
}

if (import.meta.main) {
  const session = process.argv[2] ?? ""
  if (!/^[\w-]+$/.test(session)) {
    console.error("usage: devtools.ts SESSION")
    process.exit(1)
  }
  record(session)
}
