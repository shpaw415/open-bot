import { createHash } from "node:crypto"
import { unlinkSync } from "node:fs"
import {
  boundCdpPort,
  type CdpSocket,
  type ChildFrameTarget,
  clearActiveTabId,
  evaluate,
  fetchBrowserEpoch,
  listPageTargets,
  openSocket,
  type PageTarget,
  pickPageTarget,
  present,
  readActiveTabId,
  recordBrowserEpoch,
  resolveChildFrame,
  screenHeld,
  writeActiveTabId,
} from "./cdp"
import {
  type BodyResult,
  clearDialogAnswer,
  DIALOG_ANSWER_TIMEOUT_MS,
  type DocumentMarker,
  ensureRecorder,
  eventsDir,
  eventsFile,
  readAppliedSignature,
  readBodyResult,
  readConsoleWindow,
  readDesiredViewport,
  readDialogAnswerResult,
  readDocumentMarker,
  readNetwork,
  writeBodyRequest,
  writeDesiredViewport,
  writeDialogAnswer,
} from "./devtools"
import { requestMedia } from "./media"
import {
  type DialogInfo,
  type DialogRecord,
  readDialogRecord,
} from "./page-dialogs"
import {
  BrowserOperationError,
  type NavigationState,
  type PageReceipt,
  PageSession,
} from "./page-state"
import {
  redactBrowserReceipt,
  redactBrowserText,
  redactBrowserUrl,
} from "./privacy"
import { isTabId, protectedTabs, shareCommand, shareRole } from "./share-tabs"
import {
  expectedCssSize,
  orientationOf,
  parseViewportRequest,
  VIEWPORT_PRESETS,
  type ViewportSpec,
  viewportMatches,
  viewportSignature,
} from "./viewport"

export const USAGE =
  "usage: chrome.ts PORT SESSION navigate URL | tab [list [--full]|new [URL]|close [N] [--last]|switch N] | share protect SOURCE_ID RECEIVER_ID | share status | share release SOURCE_ID RECEIVER_ID | newtab URL | tabs [--full] | switch N | closetab [N] [--last] | dialog stay|leave [--text TEXT] | url [--frame[=MATCH]] | back | forward | reload [--fresh] [--frame[=MATCH]] | cache clear [--origin URL] [--cookies] [--reload] | console [--frame] [--level L] [--all | --since ISO|+5m] [--origin URL] [--limit N] [--clear] | network [--frame] [N] [--body] | metrics | dom | eval [--frame[=MATCH]] [--raw] [--timeout SECONDS] JS | storage idb ORIGIN [DB [STORE]] [--limit N] | viewport [list | mobile [PRESET] | PRESET | WxH [--dpr N] [--landscape] [--desktop] | rotate | off]"

export type PageState = {
  url: string
  title: string
  heading?: string
  text?: string
  via?: string
  browserClosed?: boolean
  epoch?: string
  epochChanged?: boolean
  navigation?: PageReceipt["navigation"]
}

const NAVIGATION_BUDGET_MS = 8000
class NoPageTarget extends Error {}

export async function observePageSocket(
  port: number,
  session: string | undefined,
  target: { id: string; url: string },
  socket: CdpSocket,
  startedAt = Date.now(),
  frameTarget?: ChildFrameTarget,
) {
  const binding = {
    targetId: target.id,
    browserEpoch: (await fetchBrowserEpoch(port)) ?? "",
  }
  ensureRecorder(session)
  return new PageSession(
    socket,
    binding,
    () => (session ? readDialogRecord(eventsDir(session), binding) : null),
    target.url,
    startedAt,
    frameTarget,
  )
}

export function normalizeTarget(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  // file:// is allowed — Chromium renders local HTML and ob-page can read
  // and interact with it like any page.
  if (/^(https?|file):\/\//i.test(value)) return value
  if (/^[\w-]+(\.[\w-]+)+/.test(value)) return `https://${value}`
  return null
}

// Navigating a URL the normalizer rejects should explain why, not print the
// bare usage line (the raw usage hides the failure when stderr is dropped).
export function schemeError(raw: string): string | null {
  const value = raw.trim()
  const match = value.match(/^([a-z][a-z0-9+.-]*):/i)
  if (!match) return null
  const scheme = match[1].toLowerCase()
  if (scheme === "http" || scheme === "https" || scheme === "file") return null
  if (scheme === "data" || scheme === "about")
    return `navigate does not take ${scheme}: URLs — open one in a new tab with tab new ${scheme}…, or use http(s):// or file://`
  return `unsupported URL scheme '${scheme}:' — use http(s):// or file:// (serve local files over HTTP for full page interactions)`
}

// `tab new` opens a blank target and navigates it itself (#191), so it takes
// the URLs `navigate` refuses: inline `data:` pages for a quick review
// fixture, `about:blank` (#302). Everything else is still refused.
const NEWTAB_SCHEMES = new Set(["http", "https", "file", "data", "about"])

export function normalizeNewTabTarget(raw: string): string | null {
  const value = raw.trim()
  if (!value) return "about:blank"
  if (/^(https?|file):\/\//i.test(value)) return value
  if (/^(data|about):/i.test(value)) return value
  if (/^[\w-]+(\.[\w-]+)+/.test(value)) return `https://${value}`
  return null
}

export function newTabSchemeError(raw: string): string | null {
  const value = raw.trim()
  const match = value.match(/^([a-z][a-z0-9+.-]*):/i)
  if (!match) return null
  const scheme = match[1].toLowerCase()
  if (NEWTAB_SCHEMES.has(scheme)) return null
  return `unsupported URL scheme '${scheme}:' — tab new takes http(s)://, file://, data: and about: URLs`
}

// url, title, heading and the page body text ride back together so "navigate
// then read" is one call instead of two. The heading is the first *rendered*
// h1: hash-routed pages keep inactive routes in the DOM under `hidden`, and
// the first h1 in document order used to report a route the user is not on
// (#136). No rendered h1 -> empty heading, never a hidden one.
export const STATE_SCRIPT =
  '({url:location.href,title:document.title,heading:(()=>{const vis=(e)=>{try{return e.checkVisibility?e.checkVisibility({checkVisibilityCSS:true}):e.getClientRects().length>0}catch{return e.getClientRects().length>0}};const h=[...document.querySelectorAll("h1")].find(vis);return (h?h.textContent:"").replace(/\\s+/g," ").trim().slice(0,200)})(),text:(document.body?document.body.innerText:"").replace(/\\s+/g," ").trim().slice(0,2500)})'

export function shapeState(raw: unknown): PageState {
  const row = (raw ?? {}) as Record<string, unknown>
  return {
    url: redactBrowserUrl(String(row.url ?? "")),
    title: redactBrowserText(String(row.title ?? "")),
    heading: redactBrowserText(String(row.heading ?? "")),
    text: redactBrowserText(String(row.text ?? "")),
  }
}

async function readState(socket: CdpSocket): Promise<PageState> {
  return shapeState(await evaluate(socket, STATE_SCRIPT))
}

async function resolveTarget(
  port: number,
  session?: string,
): Promise<PageTarget> {
  let targets = await listPageTargets(port)
  // A just-opened tab can miss one /json/list pass while VNC already shows
  // it (#98) — one short re-list before declaring the screen pageless.
  if (targets.length === 0) {
    await Bun.sleep(300)
    targets = await listPageTargets(port)
  }
  const target = pickPageTarget(targets, readActiveTabId(session))
  if (!target) {
    const epoch = await fetchBrowserEpoch(port)
    throw new NoPageTarget(
      `no page on this screen (cdp port ${port}: ${targets.length} page target(s)${epoch ? `, browser epoch ${epoch}` : ", browser version unreachable"}) — the managed browser has no open tab (a standalone Chrome window is not reachable here; open one with ob-chrome navigate URL)`,
    )
  }
  return target
}

async function resolvePage(
  port: number,
  session?: string,
  callTimeoutMs?: number,
): Promise<{ target: PageTarget; socket: CdpSocket }> {
  const target = await resolveTarget(port, session)
  const socket = await openSocket(
    target.webSocketDebuggerUrl,
    undefined,
    callTimeoutMs,
  )
  return { target, socket }
}

async function front(socket: CdpSocket) {
  await present(socket).catch(() => undefined)
}

async function jsonNew(port: number, timeoutMs = 4000): Promise<Response> {
  let made: Response
  try {
    made = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
      method: "PUT",
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    })
  } catch {
    throw new Error("chrome is not reachable on this screen")
  }
  if (!made.ok) {
    throw new Error("page is unresponsive and a fresh tab could not be opened")
  }
  return made
}

// A new tab becomes the active one, exactly like a real browser: the state
// line answers like navigate, and later ob-page calls land in this tab.
export async function newTab(
  port: number,
  session: string | undefined,
  raw: string,
  deadline = Date.now() + NAVIGATION_BUDGET_MS,
): Promise<PageState> {
  const startedAt = deadline - NAVIGATION_BUDGET_MS
  const url = normalizeNewTabTarget(raw)
  if (!url) {
    const refusal = newTabSchemeError(raw)
    if (!refusal) throw new Error(USAGE)
    // Refused before anything was created: a typed receipt, never a bare
    // stderr line that reads as a silent no-tab success (#302).
    return {
      url: "",
      title: "",
      via: "new-tab",
      navigation: {
        outcome: "failed",
        dispatch: "not_sent",
        targetId: "",
        browserEpoch: "",
        elapsedMs: Date.now() - startedAt,
        requestedUrl: redactBrowserUrl(raw.trim()),
        code: "unsupported_url_scheme",
        detail: refusal,
        nextAction: "none",
      },
    }
  }
  // Create one blank target, then issue ONE Page.navigate. Supplying the URL
  // here and then navigating again duplicates loads/side effects (#191).
  let target: { id: string; url: string; webSocketDebuggerUrl: string }
  try {
    if (Date.now() >= deadline)
      throw new Error("target creation deadline exceeded")
    const made = await jsonNew(port, Math.min(4000, deadline - Date.now()))
    target = (await made.json()) as typeof target
    if (!target?.id || !target.webSocketDebuggerUrl)
      throw new Error("new target could not be verified")
  } catch {
    return {
      url: "",
      title: "",
      via: "new-tab",
      navigation: {
        outcome: "unknown",
        dispatch: "unknown",
        targetId: "",
        browserEpoch: "",
        elapsedMs: Date.now() - startedAt,
        requestedUrl: redactBrowserUrl(url),
        code: "target_creation_unverified",
        nextAction: "inspect",
      },
    }
  }
  writeActiveTabId(session, target.id)
  let socket: CdpSocket
  try {
    socket = await openSocket(
      target.webSocketDebuggerUrl,
      undefined,
      Math.max(1, deadline - Date.now()),
    )
  } catch {
    // Creation was acknowledged. Do not let the outer connection-heal retry
    // create a second tab just because its observation socket failed.
    return {
      url: redactBrowserUrl(target.url ?? ""),
      title: "",
      via: "new-tab",
      navigation: {
        outcome: "unknown",
        dispatch: "not_sent",
        targetId: target.id,
        browserEpoch: "",
        elapsedMs: Date.now() - startedAt,
        requestedUrl: redactBrowserUrl(url),
        code: "new_target_observation_unavailable",
        nextAction: "inspect",
      },
    }
  }
  const page = await observePageSocket(port, session, target, socket, startedAt)
  try {
    const state = await page.navigate(url, STATE_SCRIPT, deadline)
    if (state.navigation?.outcome === "ready" && Date.now() < deadline)
      await page.call("Page.bringToFront", undefined, deadline).catch(() => {})
    return { ...state, via: "new-tab" }
  } finally {
    page.close()
    socket.close()
  }
}

export type TabLine = {
  tabs: {
    index: number
    id: string
    url: string
    title: string
    active: boolean
    shareRole?: "source" | "receiver"
  }[]
}

// Tab listings default to origin + path only (#155): query and fragment
// values on unrelated tabs (sign-in state tokens, redirect targets) are
// not needed to manage tabs and must not ride into the model context.
// `--full` is the explicit opt-in when the complete URL is the point.
export function redactTabUrl(url: string): string {
  return redactBrowserUrl(url)
}

export async function tabsLine(
  port: number,
  session: string | undefined,
  options: { full?: boolean } = {},
) {
  const targets = await listPageTargets(port)
  const ordered = orderedTabs(targets)
  const active = pickPageTarget(targets, readActiveTabId(session))
  const pair = await protectedTabs(port, session)
  return {
    tabs: ordered.map((target, index) => ({
      index: index + 1,
      // The stable CDP target id: /json/list order shifts as tabs open and
      // close, so the id — not the number — is the handle that keeps
      // listing and acting on the same tab.
      id: target.id,
      url: options.full ? target.url : redactTabUrl(target.url),
      title: target.title,
      active: target.id === active?.id,
      ...(pair && { shareRole: shareRole(pair, target.id) }),
    })),
  }
}

// Preserve the historical listing order. Chrome may reorder targets on
// focus changes, including when its native tab chooser brings a tab forward.
export function orderedTabs(targets: PageTarget[]): PageTarget[] {
  return [...targets].reverse()
}

// switch/closetab take the stable tab id `tab list` prints (preferred), the
// 1-based index, or a url/title substring. Both switchTab and closeTab
// resolve against a fresh /json/list inside the same verb and act by the id
// captured from that listing, so a list and an action never interleave over
// mismatched state.
export function matchTab(
  targets: PageTarget[],
  arg: string,
): PageTarget | null {
  const value = arg.trim()
  if (!value) return null
  const byId = targets.find(
    (item) => item.id.toLowerCase() === value.toLowerCase(),
  )
  if (byId) return byId
  // A vanished target must never resolve to its ID in another tab's title.
  if (isTabId(value)) return null
  if (/^\d+$/.test(value)) {
    const index = Number(value) - 1
    return targets[index] ?? null
  }
  const needle = value.toLowerCase()
  return (
    targets.find(
      (item) =>
        item.url.toLowerCase().includes(needle) ||
        item.title.toLowerCase().includes(needle),
    ) ?? null
  )
}

// A numeric miss means the numbered tab from the agent's earlier listing is
// gone or the order shifted; name the recovery instead of a bare no-match.
export function tabArgError(arg: string): string {
  const value = arg.trim()
  if (/^\d+$/.test(value))
    return `tab ${value} no longer exists — run tab list again, or pass the tab id it prints`
  return `no tab matches ${arg}`
}

async function switchTab(
  port: number,
  session: string | undefined,
  arg: string,
): Promise<PageState> {
  const targets = await listPageTargets(port)
  const target = matchTab(orderedTabs(targets), arg)
  if (!target) throw new Error(tabArgError(arg))
  writeActiveTabId(session, target.id)
  const socket = await openSocket(target.webSocketDebuggerUrl)
  try {
    await front(socket)
    return await readState(socket).catch(() => shapeState(null))
  } finally {
    socket.close()
  }
}

// Which tab is active after a close: the previously active survivor when
// it still exists (closing an inactive tab must not steal focus, #24),
// otherwise the first real survivor.
export function nextActiveAfterClose(
  survivors: PageTarget[],
  activeId: string,
): PageTarget | null {
  return (
    survivors.find((item) => item.id === activeId) ?? pickPageTarget(survivors)
  )
}

export type LastTabRefusal = PageState & {
  refused: true
  code: "last_tab"
  dispatch: "not_sent"
  tabs: number
  note: string
  nextAction: string
}

type ShareTabRefusal = PageState & {
  refused: true
  code: "share_protected"
  dispatch: "not_sent"
  note: string
}

// Closing the last page target exits Chromium: the screen keeps its Xvfb but
// loses the browser, the emulated viewport and every open page (#302). The
// guard needs a verified listing — an unreadable one is never read as "one
// tab left" — and only `--last` states that this is what the caller meant.
export function lastTabRefusal(
  target: PageTarget,
  tabs: number,
): LastTabRefusal {
  return {
    ...shapeState(null),
    url: redactBrowserUrl(target.url),
    title: redactBrowserText(target.title),
    refused: true,
    code: "last_tab",
    dispatch: "not_sent",
    tabs,
    note: "this is the last tab — closing it exits the browser and drops the emulated viewport; nothing was closed",
    nextAction: "tab close --last",
  }
}

export async function closeTab(
  port: number,
  session: string | undefined,
  arg: string,
  options: { last?: boolean } = {},
): Promise<PageState | ShareTabRefusal | LastTabRefusal> {
  const activeId = readActiveTabId(session)
  const targets = await listPageTargets(port)
  const pair = await protectedTabs(port, session)
  if (
    pair &&
    (!isTabId(arg) ||
      !targets.some((t) => t.id === arg) ||
      shareRole(pair, arg))
  ) {
    return {
      ...shapeState(null),
      refused: true,
      dispatch: "not_sent",
      code: "share_protected",
      note: "Share tabs are protected. Close only a scratch tab by exact ID. Check share status.",
    }
  }
  const target = arg.trim()
    ? matchTab(orderedTabs(targets), arg)
    : pickPageTarget(targets, activeId)
  if (!target) throw new Error(arg.trim() ? tabArgError(arg) : USAGE)
  if (targets.length <= 1 && options.last !== true)
    return lastTabRefusal(target, targets.length)
  const gone = await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`, {
    signal: AbortSignal.timeout(4000),
  }).catch(() => null)
  // Closing the last tab exits Chromium, which can drop the close response
  // itself — a failed response is only a failed close when the tab is
  // still listed afterwards. An unreachable browser means the tab went
  // with it: the requested end state, not an error to heal/retry over.
  let rest: PageTarget[] | null = null
  try {
    rest = await listPageTargets(port)
  } catch {
    rest = null
  }
  const closed =
    gone?.ok === true ||
    rest === null ||
    !rest.some((item) => item.id === target.id)
  if (!closed) throw new Error("tab did not close")
  if (target.id === activeId) clearActiveTabId(session)
  const closedState: PageState = { ...shapeState(null), browserClosed: true }
  // The screen should follow the survivor, not a closed tab — and closing
  // an inactive tab keeps the active one active (#24).
  const survivors = (rest ?? []).filter((item) => item.id !== target.id)
  const next = nextActiveAfterClose(survivors, activeId)
  if (!next) return closedState
  writeActiveTabId(session, next.id)
  // The close already succeeded; a browser dying around the survivor must
  // not turn it into a failure (which also made withHeal relaunch it). The
  // answer still names the actual remaining tab from the fresh listing.
  const survivorState: PageState = { url: next.url, title: next.title }
  try {
    const socket = await openSocket(next.webSocketDebuggerUrl)
    try {
      await front(socket)
      return await readState(socket).catch(() => survivorState)
    } finally {
      socket.close()
    }
  } catch {
    return survivorState
  }
}

export async function navigate(
  port: number,
  session: string | undefined,
  raw: string,
): Promise<PageState> {
  const url = normalizeTarget(raw)
  if (!url) throw new Error(schemeError(raw) ?? USAGE)
  const deadline = Date.now() + NAVIGATION_BUDGET_MS
  let resolved: Awaited<ReturnType<typeof resolvePage>>
  try {
    resolved = await resolvePage(
      port,
      session,
      Math.max(1, deadline - Date.now()),
    )
  } catch (error) {
    if (error instanceof NoPageTarget)
      return newTab(port, session, raw, deadline)
    throw error // No action was issued; connection-only screen healing is safe.
  }
  const { target, socket } = resolved
  const page = await observePageSocket(
    port,
    session,
    target,
    socket,
    deadline - NAVIGATION_BUDGET_MS,
  )
  try {
    const state = await page.navigate(url, STATE_SCRIPT, deadline)
    writeActiveTabId(session, target.id)
    if (state.navigation?.outcome === "ready" && Date.now() < deadline)
      await page.call("Page.bringToFront", undefined, deadline).catch(() => {})
    return state
  } finally {
    page.close()
    socket.close()
  }
}

function frameFilterFrom(flags: Record<string, string | boolean>): {
  enabled: boolean
  match?: string
} {
  if (flags.frame === true) return { enabled: true }
  if (typeof flags.frame === "string")
    return { enabled: true, match: flags.frame }
  return { enabled: false }
}

async function current(
  port: number,
  session?: string,
  frame?: { enabled: boolean; match?: string },
): Promise<PageState> {
  const { socket } = await resolvePage(port, session)
  try {
    let state: PageState
    if (frame?.enabled) {
      const child = await resolveChildFrame(socket, frame.match)
      const raw = await evaluate(socket, STATE_SCRIPT, {
        sessionId: child.sessionId,
        contextId: child.sessionId ? undefined : child.contextId,
      }).catch(() => ({ url: child.url, title: "", readyState: "unknown" }))
      state = shapeState(raw)
      if (!state.url && child.url) state.url = redactBrowserUrl(child.url)
    } else {
      state = await readState(socket)
    }
    // A resumed turn learns here that the browser relaunched (its saved
    // in-memory page state is gone) instead of mistaking about:blank for
    // the workflow's own page (#108).
    const epoch = await fetchBrowserEpoch(port)
    if (epoch) {
      state.epoch = epoch
      if (recordBrowserEpoch(session, epoch) === "changed")
        state.epochChanged = true
    }
    return state
  } finally {
    socket.close()
  }
}

async function history(
  port: number,
  session: string | undefined,
  delta: -1 | 1,
): Promise<PageState> {
  const { socket } = await resolvePage(port, session)
  try {
    await evaluate(socket, `history.go(${delta})`)
    await Bun.sleep(800)
    return await readState(socket).catch(() => shapeState(null))
  } finally {
    socket.close()
  }
}

async function reload(
  port: number,
  session?: string,
  fresh?: boolean,
  frame?: { enabled: boolean; match?: string },
): Promise<PageState> {
  const deadline = Date.now() + NAVIGATION_BUDGET_MS
  const { socket, target } = await resolvePage(
    port,
    session,
    Math.max(1, deadline - Date.now()),
  )
  let frameTarget: ChildFrameTarget | undefined
  try {
    if (frame?.enabled) {
      frameTarget = await resolveChildFrame(socket, frame.match, deadline)
    }
  } catch (err) {
    socket.close()
    throw err
  }
  const page = await observePageSocket(
    port,
    session,
    target,
    socket,
    deadline - NAVIGATION_BUDGET_MS,
    frameTarget,
  )
  try {
    return await page.reload(STATE_SCRIPT, deadline, fresh)
  } finally {
    page.close()
    socket.close()
  }
}

// ---- native dialogs ----
//
// `dialog stay|leave` is the one explicit, agent-authored answer to a native
// alert/confirm/prompt/beforeunload dialog (#282). Chrome honors
// `Page.handleJavaScriptDialog` only from a session whose Page domain was
// enabled when the dialog opened: a session that attaches later is answered
// "No dialog is showing" and blocks at `Page.enable` until the dialog closes
// (measured on Chrome 158). The screen's recorder holds that one enabled
// session, so this verb hands it the answer through a one-shot request file
// and never opens a socket while the dialog is open. Confirmation is the
// recorder's own record going `closed`, so the receipt never claims more than
// the recorder saw. Nothing here auto-answers: an unknown record is a
// refusal, an answer is handed over once, and an unconfirmed one is never
// resent.

export type DialogAction = "stay" | "leave"
export type DialogRequest = { action: DialogAction; text?: string }
export type DialogType = DialogInfo["type"]
export type DialogReceipt = {
  url: string
  title: string
  heading?: string
  text?: string
  dialog: { type: DialogType; hasBrowserHandler: boolean | null } | null
  action: DialogAction
  state: "closed" | "open" | "unknown"
  refused?: true
  code?: string
  detail?: string
  note?: string
  navigation: NavigationState & { documentChanged?: boolean }
}

const DIALOG_CONFIRM_MS = 3000
const DIALOG_NAVIGATION_SETTLE_MS = 2500

export function dialogRequest(
  args: string[],
  flags: Record<string, string | boolean>,
): DialogRequest {
  const [action = "", ...rest] = args
  if ((action !== "stay" && action !== "leave") || rest.length)
    throw new Error("usage: dialog stay | leave [--text TEXT]")
  const text = typeof flags.text === "string" ? flags.text : undefined
  return { action, ...(text !== undefined ? { text } : {}) }
}

export type DialogPlan =
  | { params: { accept: boolean; promptText?: string } }
  | { code: string; detail: string }

// `stay` cancels (accept:false) and `leave` accepts (accept:true). An alert
// has only OK, a prompt that is accepted needs its typed answer, and a type
// the recorder could not classify is never accepted on the agent's behalf.
export function dialogPlan(
  request: DialogRequest,
  type: DialogType,
): DialogPlan {
  if (request.action === "stay") {
    return type === "alert"
      ? {
          code: "alert_only_leave",
          detail: "an alert only has OK — run dialog leave",
        }
      : { params: { accept: false } }
  }
  if (type === "unknown")
    return {
      code: "dialog_type_unknown",
      detail:
        "the dialog type is not known, so it is not accepted — run dialog stay to cancel it",
    }
  if (type === "prompt" && request.text === undefined)
    return {
      code: "prompt_text_required",
      detail:
        "accepting a prompt needs the typed answer — run dialog leave --text TEXT",
    }
  return {
    params: {
      accept: true,
      ...(type === "prompt" && request.text !== undefined
        ? { promptText: request.text }
        : {}),
    },
  }
}

export function dialogExitCode(receipt: DialogReceipt): 0 | 1 | 2 {
  if (receipt.refused === true) return 1
  return receipt.state === "closed" ? 0 : 2
}

type AnswerDispatch = {
  dispatch: NavigationState["dispatch"]
  error?: string
}

// Hands the answer to the recorder and waits for its receipt. Without one
// the outcome is unknown — the recorder may have read the request — so the
// request is withdrawn and never rewritten.
async function sendDialogAnswer(
  dir: string,
  record: DialogRecord,
  params: { accept: boolean; promptText?: string },
  timeoutMs = DIALOG_ANSWER_TIMEOUT_MS + 2000,
): Promise<AnswerDispatch> {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  writeDialogAnswer(dir, {
    targetId: record.targetId,
    browserEpoch: record.browserEpoch,
    observerId: record.observerId,
    nonce,
    sequence: record.sequence,
    accept: params.accept,
    ...(params.promptText !== undefined
      ? { promptText: params.promptText }
      : {}),
    expiresAt: Date.now() + timeoutMs,
  })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = readDialogAnswerResult(dir, nonce)
    if (result) {
      if (result.state === "sent") return { dispatch: "acknowledged" }
      return {
        dispatch: result.state === "not_sent" ? "not_sent" : "unknown",
        ...(result.error ? { error: result.error } : {}),
      }
    }
    if (Date.now() >= deadline) {
      clearDialogAnswer(dir)
      return {
        dispatch: "unknown",
        error: "the screen's devtools recorder did not take the answer",
      }
    }
    await Bun.sleep(50)
  }
}

// Latest record state once the recorder reports the dialog closed, or the
// last record read when the bound passes.
async function waitDialogClosed(
  dir: string,
  binding: { targetId: string; browserEpoch: string },
  boundMs: number,
): Promise<DialogRecord | null> {
  const deadline = Date.now() + boundMs
  for (;;) {
    const record = readDialogRecord(dir, binding)
    if (record?.state === "closed" || Date.now() >= deadline) return record
    await Bun.sleep(50)
  }
}

// One CLI invocation's handover state. The verb runs under `withHeal`, which
// re-runs it when the screen is unreachable: a second handover could land on
// whatever dialog is open by then, so the re-run is refused instead.
export type DialogAttempt = { handed: boolean }

export async function dialogCmd(
  port: number,
  session: string | undefined,
  request: DialogRequest,
  attempt: DialogAttempt = { handed: false },
): Promise<{ receipt: DialogReceipt; exitCode: 0 | 1 | 2 }> {
  const startedAt = Date.now()
  const budget = NAVIGATION_BUDGET_MS + DIALOG_ANSWER_TIMEOUT_MS + 2000
  const target = await resolveTarget(port, session)
  const binding = {
    targetId: target.id,
    browserEpoch: (await fetchBrowserEpoch(port)) ?? "",
  }
  if (!session) throw new Error("dialog needs a session")
  const dir = eventsDir(session)
  ensureRecorder(session)
  const observed = (state: DialogReceipt["state"]) => ({
    url: redactBrowserUrl(target.url),
    title: redactBrowserText(target.title),
    action: request.action,
    state,
  })
  const refusal = (
    info: DialogReceipt["dialog"],
    state: DialogReceipt["state"],
    code: string,
    detail: string,
  ): DialogReceipt => ({
    ...observed(state),
    dialog: info,
    refused: true,
    code,
    detail,
    note: detail,
    navigation: {
      outcome: "unknown",
      dispatch: "not_sent",
      ...binding,
      elapsedMs: Date.now() - startedAt,
      code,
      detail,
      nextAction: "inspect",
    },
  })
  const record = readDialogRecord(dir, binding)
  const info = record?.state === "open" ? (record.dialog ?? null) : null
  if (!info || !record) {
    const detail =
      record?.state === "closed"
        ? "no dialog is open on this tab (the recorder saw the last one close) — nothing was sent"
        : "no known dialog is open on this tab — the recorder has not seen one open, or lost coverage; nothing was sent"
    return {
      receipt: refusal(null, record?.state ?? "unknown", "no_dialog", detail),
      exitCode: 1,
    }
  }
  const plan = dialogPlan(request, info.type)
  if ("code" in plan)
    return {
      receipt: refusal(info, "open", plan.code, plan.detail),
      exitCode: 1,
    }
  if (attempt.handed) {
    // Not a refusal that "sent nothing": the first run did hand the answer
    // over, and its outcome is whatever the record now says.
    return {
      receipt: {
        ...refusal(
          info,
          record.state,
          "already_answered",
          "this call already handed its answer to the recorder — it is not sent twice; read the dialog state (ob-page read) or the screen",
        ),
        navigation: {
          outcome: "unknown",
          dispatch: "unknown",
          ...binding,
          elapsedMs: Date.now() - startedAt,
          code: "already_answered",
          nextAction: "inspect",
        },
      },
      exitCode: 2,
    }
  }
  attempt.handed = true
  // An empty loaderId means the attach seed could not read the frame tree:
  // there is nothing to compare the landing document against.
  const marker = readDocumentMarker(dir)
  const before =
    marker?.targetId === target.id && marker.loaderId ? marker.loaderId : null
  const answered = await sendDialogAnswer(dir, record, plan.params)
  if (answered.dispatch === "not_sent") {
    const after = await waitDialogClosed(dir, binding, 500)
    const detail = `the browser rejected the answer (${answered.error ?? "unknown error"}) — it was not applied`
    return {
      receipt: refusal(info, after?.state ?? "open", "answer_rejected", detail),
      exitCode: 1,
    }
  }
  const after = await waitDialogClosed(dir, binding, DIALOG_CONFIRM_MS)
  if (after?.state !== "closed") {
    const state = after?.state ?? "unknown"
    const code = state === "open" ? "dialog_still_open" : "dialog_state_unknown"
    // A recorder that never took the request did not receive the answer: the
    // request was withdrawn, and the note must not say it was handed over.
    const withdrawn = String(answered.error ?? "").includes("did not take")
    const note = withdrawn
      ? state === "open"
        ? "the recorder did not take the answer and the request was withdrawn — the dialog is still open; check ob-page read or the screen before trying again"
        : "the recorder did not take the answer and the request was withdrawn — outcome unverified; check ob-page read or the screen"
      : state === "open"
        ? "answer handed over, dialog still recorded open — do not resend blindly; check ob-page read or the screen"
        : "answer handed over, outcome unverified — do not resend blindly; check ob-page read or the screen"
    return {
      receipt: {
        ...observed(state),
        dialog: { type: info.type, hasBrowserHandler: info.hasBrowserHandler },
        code,
        detail:
          answered.error ??
          (state === "open"
            ? "the recorder still reports the dialog open"
            : "the recorder lost coverage of this tab"),
        note,
        navigation: {
          outcome: "unknown",
          dispatch: answered.dispatch,
          ...binding,
          elapsedMs: Date.now() - startedAt,
          code,
          nextAction: "inspect",
        },
      },
      exitCode: 2,
    }
  }
  const dialog = { type: info.type, hasBrowserHandler: info.hasBrowserHandler }
  const unreadable = (code: string, detail: string): DialogReceipt => ({
    ...observed("closed"),
    dialog,
    code,
    detail,
    navigation: {
      outcome: "unknown",
      dispatch: answered.dispatch,
      ...binding,
      elapsedMs: Date.now() - startedAt,
      code,
      detail,
      nextAction: "inspect",
    },
  })
  // The recorder confirmed the close: a fresh session's Page.enable is safe
  // from here, and only now.
  let socket: CdpSocket
  try {
    socket = await openSocket(target.webSocketDebuggerUrl, undefined, budget)
  } catch {
    return {
      receipt: unreadable(
        "dialog_closed_page_unreadable",
        "the dialog is closed but the page could not be observed",
      ),
      exitCode: 0,
    }
  }
  const page = await observePageSocket(port, session, target, socket, startedAt)
  page.dispatch = answered.dispatch
  const deadline = startedAt + budget
  try {
    await page.initialize(deadline)
    const settles = request.action === "leave" && info.type === "beforeunload"
    if (settles && before) await waitLoaderChange(page, before, deadline)
    await page.read(STATE_SCRIPT, deadline, { wait: true })
    return {
      receipt: withDialog(
        page.receipt("ready"),
        dialog,
        request.action,
        before,
      ),
      exitCode: 0,
    }
  } catch (error) {
    return {
      receipt: withDialog(
        page.failure(error, "dialog_navigation_unverified").receipt,
        dialog,
        request.action,
        before,
      ),
      exitCode: 0,
    }
  } finally {
    page.close()
    socket.close()
  }
}

function withDialog(
  receipt: PageReceipt,
  dialog: NonNullable<DialogReceipt["dialog"]>,
  action: DialogAction,
  before: string | null,
): DialogReceipt {
  const loader = receipt.navigation?.loaderId
  const documentChanged = before && loader ? loader !== before : undefined
  return {
    ...receipt,
    dialog,
    action,
    state: "closed",
    navigation: {
      ...(receipt.navigation as NavigationState),
      ...(documentChanged !== undefined ? { documentChanged } : {}),
    },
  }
}

// A `leave` that releases a blocked reload/navigation commits a new loader
// within moments. Waiting on events only (no renderer round trip) keeps a
// still-blocked or slow destination from being read as the old document.
async function waitLoaderChange(
  page: PageSession,
  before: string,
  deadline: number,
) {
  const bound = Math.min(deadline, Date.now() + DIALOG_NAVIGATION_SETTLE_MS)
  while (Date.now() < bound) {
    if (page.frame?.loaderId !== before) return
    await Bun.sleep(25)
  }
}

// ---- devtools verbs ----

// `console --level error --limit 20` and `network --filter api --limit 10 3
// --body` parse the same way: --key VALUE pairs, bare --flags, everything
// else is positional (the request index for network).
// Bare flags that never consume a following space-separated positional token.
// `--flag=VALUE` still works for all flags because `item.indexOf("=")` runs first.
const BOOLEAN_FLAGS = new Set([
  "frame",
  "raw",
  "full",
  "clear",
  "body",
  "last",
  "fresh",
  "cookies",
  "reload",
  "all",
])

export function flagsFrom(argv: string[]): {
  positional: string[]
  flags: Record<string, string | boolean>
} {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (!item.startsWith("--")) {
      positional.push(item)
      continue
    }
    const eq = item.indexOf("=")
    if (eq > 2) {
      flags[item.slice(2, eq)] = item.slice(eq + 1)
      continue
    }
    const name = item.slice(2)
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true
      continue
    }
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith("--")) {
      flags[name] = next
      index += 1
    } else flags[name] = true
  }
  return { positional, flags }
}

function numFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback: number,
): number {
  const value = typeof flags[key] === "string" ? Number(flags[key]) : NaN
  return Number.isInteger(value) && value > 0 ? value : fallback
}

// `--since` takes an absolute ISO time or a relative `+5m`/`+90s`/`+2h`/`+3d`
// (that long ago). A zone-less date-time is read as UTC, like every other
// desktop schedule, and the calendar is checked instead of trusting the
// engine's lenient fallback (JSC happily turns 2026-13-40 into a 2001 date).
const RELATIVE_SINCE = /^\+(\d+)(s|m|h|d)$/
const ISO_SINCE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/
const SINCE_UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }
const BARE_LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i

export function parseSince(value: string, now = Date.now()): number {
  const text = value.trim()
  const relative = RELATIVE_SINCE.exec(text)
  if (relative)
    return (
      now -
      Number(relative[1]) *
        SINCE_UNIT_MS[relative[2] as keyof typeof SINCE_UNIT_MS]
    )
  const iso = ISO_SINCE.exec(text)
  if (iso) {
    const [year, month, day] = [iso[1], iso[2], iso[3]].map(Number)
    const hour = Number(iso[4] ?? 0)
    const minute = Number(iso[5] ?? 0)
    const second = Number(iso[6] ?? 0)
    const zone = iso[7]
    const utc = Date.UTC(year, month - 1, day, hour, minute, second)
    const date = new Date(utc)
    if (
      month >= 1 &&
      month <= 12 &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day &&
      hour <= 23 &&
      minute <= 59 &&
      second <= 59
    ) {
      const sign = zone && zone !== "Z" && zone.startsWith("-") ? -1 : 1
      const offset =
        zone && zone !== "Z"
          ? sign *
            (Number(zone.slice(1, 3)) * 3_600_000 +
              Number(zone.slice(-2)) * 60_000)
          : 0
      return utc - offset
    }
  }
  throw new Error(
    `bad --since ${text} — use an ISO time (2026-12-08T15:30:00Z) or a relative +5m, +90s, +2h, +3d`,
  )
}

export type ConsoleScopeRequest = {
  scope: "document" | "since" | "all"
  since?: number
  origin?: string
}

// Default scope is the active tab's current document (#293): the buffer is a
// rolling history of the whole browser profile, and stale errors from an
// earlier navigation (a killed loopback fixture on another port) used to
// lead the list. `--since` widens the scan to the whole journal; `--all`
// drops the time bound; `--origin` keeps one origin on top of either.
export function parseConsoleScope(
  flags: Record<string, string | boolean>,
  now = Date.now(),
): ConsoleScopeRequest {
  const request: ConsoleScopeRequest = { scope: "document" }
  const since = typeof flags.since === "string" ? flags.since.trim() : ""
  if (since) request.scope = "since"
  else if (flags.all === true) request.scope = "all"
  if (since) request.since = parseSince(since, now)
  const originFlag = typeof flags.origin === "string" ? flags.origin.trim() : ""
  if (originFlag) {
    // A bare loopback host[:port] is the dev fixture everyone filters by;
    // it is http, not the https a bare domain would get.
    const origin = devOrigin(
      BARE_LOOPBACK.test(originFlag) ? `http://${originFlag}` : originFlag,
    )
    if (!origin)
      throw new Error(
        `bad --origin ${originFlag} — use a http(s) url, origin, or domain`,
      )
    request.origin = origin
  }
  return request
}

export async function consoleCmd(
  port: number,
  session: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<Record<string, unknown>> {
  ensureRecorder(session)
  if (!session) throw new Error("console needs a session")
  const file = eventsFile(session)
  if (flags.clear === true) {
    try {
      unlinkSync(file)
    } catch {}
    return { cleared: true }
  }
  const request = parseConsoleScope(flags)
  const level = typeof flags.level === "string" ? flags.level : ""
  let scope: string = request.scope
  let since = request.since
  let note: string | undefined
  if (scope === "document") {
    // The document start comes from the recorder's marker for the tab the
    // CLIs treat as active. No marker for that tab means the scope is
    // unknown: say so and show the journal rather than inventing a window.
    const marker = await activeDocumentMarker(port, session)
    if (marker) since = marker.startedAt
    else {
      scope = "journal"
      note =
        "document start unknown (the screen's devtools recorder has not attached to the active tab) — showing the whole journal; use --since or --origin to narrow it"
    }
  }
  const { rows, total } = readConsoleWindow(
    file,
    level,
    numFlag(flags, "limit", 40),
    {
      ...(since !== undefined ? { since } : {}),
      ...(request.origin ? { origin: request.origin } : {}),
      ...(flags.frame !== undefined ? { frame: "child" as const } : {}),
    },
  )
  return {
    scope,
    window: {
      since: since === undefined ? null : new Date(since).toISOString(),
      shown: rows.length,
      total,
    },
    ...(request.origin ? { origin: request.origin } : {}),
    ...(note ? { note } : {}),
    console: rows,
  }
}

// The recorder stamps one document for the whole screen, a poll behind the
// active tab: straight after `tab switch` it may still hold the previous
// tab's document, so the read waits briefly for the active tab's own stamp.
// An active-tab id that no longer names a page (the tab was closed outside
// the CLI) falls back to the page every other verb picks.
const DOCUMENT_MARKER_SETTLE_MS = 1_200

async function activeDocumentMarker(
  port: number,
  session: string,
): Promise<DocumentMarker | null> {
  let activeId = readActiveTabId(session)
  try {
    if (!activeId) {
      const targets = await listPageTargets(boundCdpPort(session, port))
      activeId = pickPageTarget(targets, "")?.id ?? ""
    } else {
      const targets = await listPageTargets(boundCdpPort(session, port))
      if (!targets.some((target) => target.id === activeId))
        activeId = pickPageTarget(targets, "")?.id ?? ""
    }
  } catch {
    return null
  }
  if (!activeId) return null
  const dir = eventsDir(session)
  const deadline = Date.now() + DOCUMENT_MARKER_SETTLE_MS
  for (;;) {
    const marker = readDocumentMarker(dir)
    if (marker?.targetId === activeId) return marker
    if (Date.now() >= deadline) return null
    await Bun.sleep(100)
  }
}

const TEXTUAL =
  /json|text|html|xml|javascript|urlencoded|form|csv|event-stream/i

function capBody(text: string): { body: string } {
  return {
    body:
      text.length > 128_000 ? `${text.slice(0, 128_000)}…[truncated]` : text,
  }
}

// Bodies come from the recorder's own Network session (getResponseBody is
// session-scoped), through a one-shot file handshake with a nonce so stale
// results from an earlier CLI run are ignored.
async function fetchBody(
  session: string,
  requestId: string,
  mime: string,
  sessionId?: string,
): Promise<{ body: string; bodyBytes?: number }> {
  const dir = eventsDir(session)
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  writeBodyRequest(dir, {
    nonce,
    requestId,
    ...(sessionId ? { sessionId } : {}),
  })
  const deadline = Date.now() + 8000
  for (;;) {
    if (Date.now() > deadline)
      throw new Error(
        "no answer from the screen's devtools recorder — retry once",
      )
    await Bun.sleep(200)
    let result: BodyResult | null = null
    try {
      result = readBodyResult(dir, nonce)
    } catch {
      result = null
    }
    if (!result) continue
    if (!result.ok) {
      if (/no resource with given identifier/i.test(result.error ?? ""))
        throw new Error(
          "response body is no longer buffered — run network N --body again right after the request",
        )
      throw new Error(result.error || "body fetch failed")
    }
    if (result.base64) {
      const bytes = Buffer.from(result.body ?? "", "base64")
      if (!TEXTUAL.test(mime))
        return {
          body: `<binary ${bytes.length} bytes>`,
          bodyBytes: bytes.length,
        }
      return capBody(bytes.toString("utf8"))
    }
    return capBody(result.body ?? "")
  }
}

async function networkCmd(
  session: string | undefined,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<Record<string, unknown>> {
  ensureRecorder(session)
  if (!session) throw new Error("network needs a session")
  const file = eventsFile(session)
  if (flags.clear === true) {
    try {
      unlinkSync(file)
    } catch {}
    return { cleared: true }
  }
  const filter = typeof flags.filter === "string" ? flags.filter : ""
  const frameFilter = flags.frame !== undefined ? ("child" as const) : undefined
  const index = positional[0]
  if (index !== undefined) {
    const which = Number(index)
    if (!Number.isInteger(which) || which < 1)
      throw new Error(`bad request index ${index}`)
    // The detail view recomputes the same last-25 window `network` prints, so
    // the printed `n` stays meaningful.
    const list = readNetwork(file, filter, 25, frameFilter)
    const record = list[which - 1]
    if (!record)
      throw new Error(
        `no request ${which} in the current window — run network again to list, passing the same --filter`,
      )
    const out: Record<string, unknown> = {
      n: which,
      method: record.method,
      url: record.url,
      type: record.type,
      status: record.status,
      mime: record.mime,
      bytes: record.bytes,
      ms: record.ms,
      fail: record.fail,
      redirects: record.redirects,
      requestHeaders: record.requestHeaders,
      responseHeaders: record.responseHeaders,
    }
    if (flags.body === true)
      Object.assign(
        out,
        await fetchBody(
          session,
          record.id,
          record.mime ?? "",
          record.sessionId,
        ),
      )
    return out
  }
  const limit = numFlag(flags, "limit", 25)
  return {
    requests: readNetwork(file, filter, limit, frameFilter).map((row, i) => ({
      n: i + 1,
      method: row.method,
      url: row.url,
      status: row.status,
      type: row.type,
      bytes: row.bytes,
      ms: row.ms,
      fail: row.fail,
    })),
  }
}

async function metricsCmd(
  port: number,
  session: string | undefined,
): Promise<Record<string, unknown>> {
  const { socket } = await resolvePage(port, session)
  try {
    await socket.call("Performance.enable")
    const result = (await socket.call("Performance.getMetrics")) as {
      metrics?: { name: string; value: number }[]
    }
    const metrics: Record<string, number> = {}
    for (const row of result.metrics ?? [])
      metrics[row.name] = Math.round(row.value * 100) / 100
    const pageMs = await evaluate(
      socket,
      "Math.round(performance.now())",
    ).catch(() => undefined)
    return {
      url: await evaluate(socket, "location.href").catch(() => ""),
      page_ms: typeof pageMs === "number" ? pageMs : undefined,
      metrics,
    }
  } finally {
    socket.close()
  }
}

// `cache clear` is the dev cache-buster. Plain clear wipes the browser-wide
// HTTP cache; --origin wipes one origin's stale app data (cache storage,
// service workers, localStorage, IndexedDB — the layers that survive a
// reload and break dev iterations). Cookies survive unless --cookies, so a
// cache bust never silently logs the page out. --reload lands on fresh
// bytes in the same call.
async function cacheCmd(
  port: number,
  session: string | undefined,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<Record<string, unknown>> {
  const sub = positional[0] ?? ""
  if (sub !== "clear") throw new Error("cache takes clear")
  const originFlag = typeof flags.origin === "string" ? flags.origin : ""
  const { socket } = await resolvePage(port, session)
  try {
    let cleared: Record<string, unknown>
    if (originFlag) {
      const origin = devOrigin(originFlag)
      if (!origin)
        throw new Error(
          `bad origin ${originFlag} — use a http(s) url or domain`,
        )
      // Storage types are the CDP names; the HTTP cache has no per-origin
      // clear (browser-wide only), so say so instead of pretending.
      const types = [
        "cache_storage",
        "service_workers",
        "local_storage",
        "indexeddb",
      ]
      if (flags.cookies === true) types.push("cookies")
      await socket.call("Storage.clearDataForOrigin", {
        origin,
        storageTypes: types.join(","),
      })
      cleared = {
        cleared: origin,
        types,
        note: "per-origin app data only — plain `cache clear` wipes the browser HTTP cache too",
      }
    } else {
      await socket.call("Network.clearBrowserCache")
      cleared = { cleared: "browser HTTP cache" }
    }
    if (flags.reload !== true) return cleared
    await socket
      .call("Page.reload", { ignoreCache: true })
      .catch(() => undefined)
    await Bun.sleep(900)
    return {
      ...cleared,
      reloaded: await readState(socket).catch(() => shapeState(null)),
    }
  } finally {
    socket.close()
  }
}

const DOM_TOTAL_MAX = 96_000
const EVAL_MAX = 64_000
const ELEMENT_HTML_MAX = 8_000

export function capText(
  text: string,
  max: number,
): { text: string; truncated?: boolean } {
  if (text.length <= max) return { text }
  return { text: text.slice(0, max), truncated: true }
}

// Storage.clearDataForOrigin needs a scheme+host origin ("https://x.test"),
// never a path; bare domains get the scheme like navigate does. The HTTP
// cache itself is only clearable browser-wide (Network.clearBrowserCache) —
// origin mode targets the stale-app-data layer instead.
export function devOrigin(raw: string): string | null {
  const normalized = normalizeTarget(raw.trim()) ?? raw.trim()
  try {
    const url = new URL(normalized)
    // file:/about: URLs report the literal origin "null" — useless here.
    if (!/^https?:$/.test(url.protocol)) return null
    return url.origin
  } catch {
    return null
  }
}

// `dom` reads the live DOM the navigate state line cannot show: the whole
// document HTML by default, body innerText with --text, or the outerHTML of
// a --selector match set (the cheap way to inspect one widget).
async function domCmd(
  port: number,
  session: string | undefined,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<Record<string, unknown>> {
  const { socket } = await resolvePage(port, session)
  try {
    const url = await evaluate(socket, "location.href").catch(() => "")
    const selector =
      typeof flags.selector === "string"
        ? flags.selector
        : (positional[0] ?? "")
    const limit = numFlag(flags, "limit", 20)
    if (selector) {
      const script = `(() => {
        const sel = ${JSON.stringify(selector)}
        const all = document.querySelectorAll(sel)
        const els = [...all].slice(0, ${limit})
        return { count: all.length, html: els.map((el) => el.outerHTML.slice(0, ${ELEMENT_HTML_MAX})) }
      })()`
      const raw = (await evaluate(socket, script)) as {
        count?: number
        html?: string[]
      }
      const html = (raw.html ?? []).join("\n")
      const cap = capText(html, DOM_TOTAL_MAX)
      return {
        url,
        selector,
        count: raw.count ?? 0,
        shown: (raw.html ?? []).length,
        html: cap.text,
        truncated: cap.truncated,
      }
    }
    if (flags.text === true) {
      const raw = await evaluate(
        socket,
        "(document.body ? document.body.innerText : '')",
      )
      const cap = capText(String(raw ?? ""), DOM_TOTAL_MAX)
      return { url, text: cap.text, truncated: cap.truncated }
    }
    const raw = await evaluate(socket, "document.documentElement.outerHTML")
    const cap = capText(String(raw ?? ""), DOM_TOTAL_MAX)
    return { url, html: cap.text, truncated: cap.truncated }
  } finally {
    socket.close()
  }
}

// Splits an eval invocation into expression + raw mode. The generic flag
// parser treats a `--raw` before the expression as taking the expression's
// first token as its value — hand that token back so both
// `eval --raw 'expr'` and `eval 'expr' --raw` work.
export function evalRequest(
  positional: string[],
  flags: Record<string, string | boolean>,
): { expression: string; raw: boolean; timeoutMs: number } {
  const timeoutMs = evalTimeoutMs(flags)
  if (flags.raw === undefined) {
    return { expression: positional.join(" "), raw: false, timeoutMs }
  }
  if (typeof flags.raw === "string") {
    return {
      expression: [flags.raw, ...positional].join(" "),
      raw: true,
      timeoutMs,
    }
  }
  return {
    expression: positional.join(" "),
    raw: flags.raw === true,
    timeoutMs,
  }
}

// `--timeout SEC` widens (or narrows) the eval ceiling for expressions that
// legitimately await minutes of sequential page work (#107/#112). Bounded:
// past the max it clamps, so a typo cannot hang the CLI for an hour.
export const EVAL_TIMEOUT_MAX_MS = 120_000
function evalTimeoutMs(flags: Record<string, string | boolean>): number {
  if (flags.timeout === undefined) return EVAL_TIMEOUT_MS
  const seconds =
    typeof flags.timeout === "string" ? Number(flags.timeout) : NaN
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(
      `eval --timeout needs a positive number of seconds (max ${EVAL_TIMEOUT_MAX_MS / 1000})`,
    )
  }
  return Math.min(Math.round(seconds * 1000), EVAL_TIMEOUT_MAX_MS)
}

// `eval JS` runs in the page: the management lever the DOM read implies —
// set attributes/classes, inject or remove nodes, call the page's own APIs.
// evaluate() surfaces page exceptions with the real message. Default output
// is the {url, value} envelope every verb prints; --raw prints the JSON
// value alone so a poll can read fields at the root (`eval '({mode:1})'
// --raw` -> {"mode":1}).
//
// An eval expression may legitimately await sequential iframe/page work
// far past the ordinary 6 s CDP call budget (#34/#43/#45/#67), so eval —
// and only eval — gets this documented 30 s ceiling.
export const EVAL_TIMEOUT_MS = 30_000

// `--timeout SECONDS` on eval: legitimate slow exports exceed the default
// ceiling (#107), so the caller may widen it — bounded, never unbounded.
export function parseEvalTimeoutMs(
  flags: Record<string, string | boolean>,
): number {
  const raw = flags.timeout
  if (typeof raw !== "string" || !/^\d+(\.\d+)?$/.test(raw.trim()))
    return EVAL_TIMEOUT_MS
  const seconds = Number(raw)
  return Math.min(180_000, Math.max(1_000, Math.round(seconds * 1000)))
}
async function evalCmd(
  port: number,
  session: string | undefined,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<Record<string, unknown>> {
  const { expression, raw, timeoutMs } = evalRequest(positional, flags)
  if (!expression.trim()) throw new Error("eval needs a JavaScript expression")
  const frame = frameFilterFrom(flags)
  const { target, socket } = await resolvePage(port, session, timeoutMs)
  let frameTarget: ChildFrameTarget | undefined
  try {
    if (frame.enabled) {
      frameTarget = await resolveChildFrame(
        socket,
        frame.match,
        Date.now() + timeoutMs,
      )
    }
  } catch (err) {
    socket.close()
    throw err
  }
  const page = await observePageSocket(
    port,
    session,
    target,
    socket,
    Date.now(),
    frameTarget,
  )
  try {
    const value = await page
      .evalOnce(expression, Date.now() + timeoutMs)
      .catch((error) => {
        throw page.failure(error, "eval_outcome_unverified")
      })
    let serialized: string
    try {
      serialized = JSON.stringify(value) ?? String(value)
    } catch {
      serialized = String(value)
    }
    if (raw) {
      if (serialized.length <= EVAL_MAX) return { __raw: serialized }
      console.error(
        "note: eval result truncated — narrow the expression (slice arrays, pick fields)",
      )
      return { __raw: capText(serialized, EVAL_MAX).text }
    }
    const url = redactBrowserUrl(page.frame?.url ?? target.url)
    // `target` is the page epoch: if it changes between calls, the browser
    // or tab was replaced and in-page state from before is gone (#108) —
    // compare it across a resumed turn before trusting unsaved work.
    if (serialized.length <= EVAL_MAX) return { url, value, target: target.id }
    const cap = capText(serialized, EVAL_MAX)
    return {
      url,
      target: target.id,
      value: cap.text,
      truncated: true,
      note: "result truncated — narrow the expression (slice arrays, pick fields)",
    }
  } finally {
    page.close()
    socket.close()
  }
}

// ---- storage (read-only IndexedDB export) ----
//
// `storage idb ORIGIN [DB [STORE]] [--limit N]` reads a persisted origin
// through the CDP IndexedDB domain — no navigation, no page JS, no writes
// (#109: recovering a save slot from an old profile used to require
// relaunching the app on that origin). The origin must already exist in
// this screen's browser profile; nothing here creates a database.

export function storageRequest(
  positional: string[],
  flags: Record<string, string | boolean>,
): { origin: string; database: string; store: string; limit: number } {
  const [kind = "", rawOrigin = "", database = "", store = ""] = positional
  if (kind !== "idb")
    throw new Error("usage: storage idb ORIGIN [DB [STORE]] [--limit N]")
  let origin = ""
  try {
    const parsed = new URL(rawOrigin)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new Error("scheme")
    origin = parsed.origin
  } catch {
    throw new Error(
      `storage idb needs an http(s) origin like http://127.0.0.1:4702 (got "${rawOrigin}")`,
    )
  }
  const rawLimit =
    typeof flags.limit === "string" ? Number(flags.limit) : Number.NaN
  const limit = Number.isFinite(rawLimit)
    ? Math.min(500, Math.max(1, Math.floor(rawLimit)))
    : 50
  return { origin, database, store, limit }
}

type Remoteish = {
  type?: unknown
  value?: unknown
  description?: unknown
  className?: unknown
}

function remoteValue(remote: Remoteish | undefined): unknown {
  if (!remote || typeof remote !== "object") return undefined
  if ("value" in remote) return remote.value
  return undefined
}

// One IndexedDB DataEntry as a bounded provenance row: the value rides
// along only when CDP serialized it, always with its sha256 + byte length
// so an export can be verified without trusting the transport.
export function shapeIdbEntry(entry: {
  key?: Remoteish
  primaryKey?: Remoteish
  value?: Remoteish
}): Record<string, unknown> {
  const value = remoteValue(entry.value)
  const row: Record<string, unknown> = { key: remoteValue(entry.key) }
  const primary = remoteValue(entry.primaryKey)
  if (primary !== undefined && primary !== row.key) row.primaryKey = primary
  if (value === undefined) {
    const label =
      typeof entry.value?.description === "string"
        ? entry.value.description
        : typeof entry.value?.className === "string"
          ? entry.value.className
          : "unserializable value"
    row.note = `value not serialized by CDP (${label}) — read it in-page on that origin`
    row.valueSha256 = ""
    row.valueBytes = 0
    return row
  }
  const json = JSON.stringify(value) ?? ""
  row.value = value
  row.valueSha256 = createHash("sha256").update(json).digest("hex")
  row.valueBytes = json.length
  return row
}

async function storageCmd(
  port: number,
  session: string | undefined,
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<Record<string, unknown>> {
  const { origin, database, store, limit } = storageRequest(positional, flags)
  const { socket } = await resolvePage(port, session)
  try {
    await socket.call("IndexedDB.enable")
    const names = (await socket.call("IndexedDB.requestDatabaseNames", {
      securityOrigin: origin,
    })) as { databaseNames?: unknown }
    const databaseNames = Array.isArray(names.databaseNames)
      ? names.databaseNames.filter(
          (name): name is string => typeof name === "string",
        )
      : []
    if (!database) {
      const databases: Record<string, unknown>[] = []
      for (const name of databaseNames) {
        const detail = (await socket
          .call("IndexedDB.requestDatabase", {
            securityOrigin: origin,
            databaseName: name,
          })
          .catch(() => null)) as {
          databaseWithObjectStores?: {
            version?: unknown
            objectStores?: { name?: unknown }[]
          }
        } | null
        const stores = (detail?.databaseWithObjectStores?.objectStores ?? [])
          .map((item) => (typeof item?.name === "string" ? item.name : ""))
          .filter(Boolean)
        databases.push({
          name,
          version: detail?.databaseWithObjectStores?.version ?? null,
          stores,
        })
      }
      return { origin, databases }
    }
    if (!databaseNames.includes(database))
      throw new Error(
        `no IndexedDB database "${database}" on ${origin} in this browser profile (found: ${databaseNames.join(", ") || "none"}) — nothing was created`,
      )
    if (!store) {
      const detail = (await socket.call("IndexedDB.requestDatabase", {
        securityOrigin: origin,
        databaseName: database,
      })) as {
        databaseWithObjectStores?: {
          version?: unknown
          objectStores?: { name?: unknown }[]
        }
      }
      return {
        origin,
        database,
        version: detail.databaseWithObjectStores?.version ?? null,
        stores: (detail.databaseWithObjectStores?.objectStores ?? []).map(
          (item) => item?.name ?? null,
        ),
      }
    }
    const data = (await socket.call("IndexedDB.requestData", {
      securityOrigin: origin,
      databaseName: database,
      objectStoreName: store,
      skipCount: 0,
      pageSize: limit,
    })) as {
      objectStoreDataEntries?: Record<string, Remoteish>[]
      hasMore?: unknown
    }
    const entries = (data.objectStoreDataEntries ?? []).map((entry) =>
      shapeIdbEntry(entry as Parameters<typeof shapeIdbEntry>[0]),
    )
    return {
      origin,
      database,
      store,
      entries,
      hasMore: data.hasMore === true,
      limit,
    }
  } finally {
    socket.close()
  }
}

// ---- viewport (mobile / device emulation) ----
//
// The DevTools device toolbar as a verb. The override itself is held by
// the screen's DevTools recorder (its socket is the one that stays open —
// see devtools.ts); this verb writes the desired spec, makes sure the
// recorder is running, then waits until the recorder reports it applied
// AND the live page measures at the new size, so a printed line is proof,
// not intent. Output is one JSON line shaped like every verb's.

type LiveViewport = {
  url: string
  width: number
  height: number
  // Device-visible CSS size (visualViewport × scale); equals the layout
  // size except on no-<meta viewport> pages under mobile emulation,
  // where layout is a 980px virtual viewport (#154).
  visualWidth: number
  visualHeight: number
  dpr: number
  touchPoints: number
  userAgent: string
}

export const LIVE_VIEWPORT_SCRIPT =
  "(()=>{const vv=window.visualViewport;const scale=vv&&vv.scale>0?vv.scale:1;return {url:location.href,width:window.innerWidth,height:window.innerHeight,visualWidth:vv?Math.round(vv.width*scale):window.innerWidth,visualHeight:vv?Math.round(vv.height*scale):window.innerHeight,dpr:window.devicePixelRatio||1,touchPoints:navigator.maxTouchPoints||0,userAgent:navigator.userAgent||''}})()"

async function liveViewport(port: number, session: string | undefined) {
  const { socket } = await resolvePage(port, session)
  try {
    const raw = (await evaluate(socket, LIVE_VIEWPORT_SCRIPT)) as
      | Partial<LiveViewport>
      | undefined
    const width = Number(raw?.width ?? 0)
    const height = Number(raw?.height ?? 0)
    return {
      url: String(raw?.url ?? ""),
      width,
      height,
      visualWidth: Number(raw?.visualWidth ?? width),
      visualHeight: Number(raw?.visualHeight ?? height),
      dpr: Number(raw?.dpr ?? 1),
      touchPoints: Number(raw?.touchPoints ?? 0),
      userAgent: String(raw?.userAgent ?? ""),
    } satisfies LiveViewport
  } finally {
    socket.close()
  }
}

function viewportLine(live: LiveViewport, desired: ViewportSpec | null) {
  // Under an emulated spec, the size the caller means is the visible
  // one; a no-meta page's 980px virtual layout rides beside it (#154).
  const visualDiffers =
    desired !== null &&
    (Math.abs(live.visualWidth - live.width) > 2 ||
      Math.abs(live.visualHeight - live.height) > 2)
  return {
    url: live.url,
    viewport: {
      mode: !desired ? "desktop" : desired.mobile ? "mobile" : "custom",
      preset: desired?.preset ? desired.preset : null,
      width: visualDiffers ? live.visualWidth : live.width,
      height: visualDiffers ? live.visualHeight : live.height,
      ...(visualDiffers
        ? { layoutWidth: live.width, layoutHeight: live.height }
        : {}),
      dpr: live.dpr,
      // The physical spec behind the live CSS size: under browser zoom
      // the two differ (#125), and the caller asked in spec terms.
      requested: desired
        ? { width: desired.width, height: desired.height, dpr: desired.dpr }
        : null,
      orientation: orientationOf(live),
      touch: live.touchPoints > 0,
      userAgent: live.userAgent,
      // A relaunched browser opens about:blank: name it instead of
      // measuring a stranger page as if it were the caller's (#154).
      ...(live.url === "" || live.url === "about:blank"
        ? {
            note: "browser is on about:blank (relaunched — the previous page is gone); the spec stays in effect from the next navigation",
          }
        : {}),
    },
  }
}

// Waits for the recorder to apply (or clear) the desired spec. The applied
// signature alone could be stale (a dead browser's file), so setting also
// requires the live page to measure at the spec size; clearing requires
// the live size or UA to have left the cleared spec behind.
async function waitViewportApplied(
  port: number,
  session: string,
  dir: string,
  desired: ViewportSpec | null,
  cleared: ViewportSpec | null,
): Promise<LiveViewport> {
  const expected = viewportSignature(desired)
  const deadline = Date.now() + 8000
  let lastLive: LiveViewport | null = null
  for (;;) {
    const live = await liveViewport(port, session).catch(() => null)
    if (live) lastLive = live
    if (live && readAppliedSignature(dir) === expected) {
      if (desired) {
        // Zoom-adjusted comparison (#125): at 200% browser zoom a
        // 640 CSS spec measures innerWidth 320 — applied, not failed.
        if (
          viewportMatches(live, desired) &&
          (desired.userAgent === "" || live.userAgent === desired.userAgent)
        )
          return live
      } else if (!cleared) return live
      else if (
        !viewportMatches(live, cleared) ||
        (cleared.userAgent !== "" && live.userAgent !== cleared.userAgent)
      )
        return live
    }
    if (Date.now() > deadline) {
      const blank =
        lastLive && (lastLive.url === "" || lastLive.url === "about:blank")
          ? " — the browser is on about:blank (relaunched, previous page gone); navigate first, then retry"
          : ""
      const want = desired
        ? lastLive
          ? (() => {
              const css = expectedCssSize(lastLive.dpr, desired)
              return `expected ${css.width}x${css.height} CSS at live dpr ${lastLive.dpr} (spec ${desired.width}x${desired.height} dpr ${desired.dpr}), got layout ${lastLive.width}x${lastLive.height} / visual ${lastLive.visualWidth}x${lastLive.visualHeight}${blank}`
            })()
          : `expected ${desired.width}x${desired.height}, page unreachable`
        : "expected the cleared size to change"
      throw new Error(
        `viewport did not apply — ${want}; the screen's devtools recorder may not have picked it up, retry once`,
      )
    }
    await Bun.sleep(250)
  }
}

async function viewportCmd(
  port: number,
  session: string | undefined,
  argv: string[],
): Promise<Record<string, unknown>> {
  if (!session) throw new Error("viewport needs a session")
  const dir = eventsDir(session)
  const current = readDesiredViewport(dir)
  const request = parseViewportRequest(argv, current)
  if (request.kind === "list") {
    return {
      devices: VIEWPORT_PRESETS.map((row) => ({
        name: row.preset,
        label: row.label,
        width: row.width,
        height: row.height,
        dpr: row.dpr,
      })),
    }
  }
  if (request.kind === "status") {
    ensureRecorder(session)
    const live = await liveViewport(port, session)
    return {
      ...viewportLine(live, current),
      applied: readAppliedSignature(dir) === viewportSignature(current),
    }
  }
  const desired = request.kind === "set" ? request.spec : null
  writeDesiredViewport(dir, desired)
  ensureRecorder(session)
  const live = await waitViewportApplied(port, session, dir, desired, current)
  return viewportLine(live, desired)
}

export function verbFrom(argv: string[]): {
  verb: string
  url?: string
  arg?: string
} {
  const [head = "", ...tail] = argv
  // `tab` is the grouped namespace for the flat tab verbs:
  // `tab [list]` -> tabs, `tab new|open [URL]` -> newtab,
  // `tab close [N]` -> closetab, `tab switch|select N` -> switch.
  // The flat verbs stay as aliases so existing calls keep working.
  if (head === "tab") {
    const [sub = "list", ...rest] = tail
    if (sub === "list" || sub === "ls") return { verb: "tabs" }
    if (sub === "new" || sub === "open" || sub === "create")
      return verbFrom(["newtab", ...rest])
    if (sub === "close" || sub === "rm" || sub === "remove")
      return verbFrom(["closetab", ...rest])
    if (sub === "switch" || sub === "select" || sub === "use")
      return verbFrom(["switch", ...rest])
    return { verb: "tab" }
  }
  const verb = head
  const rest = tail
  if (verb === "navigate" || verb === "newtab") {
    let url = ""
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index]
      if (arg === "--url") url = rest[index + 1] ?? ""
      else if (arg.startsWith("--url=")) url = arg.slice(6)
      else if (!arg.startsWith("--") && !url) url = arg
    }
    return { verb, url }
  }
  if (verb === "switch" || verb === "closetab") {
    const arg = rest.find((item) => !item.startsWith("--")) ?? ""
    return { verb, arg }
  }
  return { verb }
}

// One failure is often just a dead screen or browser; healing and retrying
// once inside the same call saves the agent a whole step. Healthy calls pay
// only a local ownership check in the wrapper.
const UNREACHABLE =
  /unable to connect|not reachable|econnrefused|fetch failed|no page on this screen|screen binding|cdp connection (timed out|failed)/i

function heal(session: string | undefined) {
  if (!session) return
  try {
    Bun.spawnSync(["/opt/open-bot/screen-heal.sh", session], {
      stdout: "ignore",
      stderr: "inherit",
    })
  } catch {}
}

export async function withHeal<T>(
  session: string | undefined,
  run: () => Promise<T>,
  allowHeal = true,
): Promise<T> {
  // The shell check can predate a handover, especially after a slow heal.
  const checkScreen = () => {
    if (screenHeld(session)) throw new Error("The user has this screen.")
  }
  checkScreen()
  let result: T
  try {
    result = await run()
  } catch (error) {
    checkScreen()
    const message = error instanceof Error ? error.message : String(error)
    // The shell owns a shared execution lock. A repair needs it exclusively.
    // Let the next call revalidate before dispatch instead of replaying.
    if (
      !allowHeal ||
      process.env.OB_COMMAND_TICKET ||
      !UNREACHABLE.test(message)
    )
      throw error
    heal(session)
    checkScreen()
    result = await run()
  }
  checkScreen()
  return result
}

async function main() {
  let port = Number(process.argv[2])
  const session = process.argv[3]
  const argv = process.argv.slice(4)
  const { verb, url, arg } = verbFrom(argv)
  if (!Number.isInteger(port) || !verb) throw new Error(USAGE)
  const { positional, flags } = flagsFrom(argv)
  // The verb itself arrives as the first positional; every verb that reads
  // positionals wants the rest.
  const args = positional[0] === verb ? positional.slice(1) : positional
  const existingOnly =
    verb === "tabs" ||
    verb === "closetab" ||
    verb === "share" ||
    (verb === "viewport" &&
      (!argv[1] || argv[1] === "status" || argv[1] === "off"))
  const onScreen = <T>(run: () => Promise<T>) => {
    const bound = () => {
      port = boundCdpPort(session, port)
      return run()
    }
    // Inspection and cleanup must not recreate a screen between checks.
    return withHeal(session, bound, !existingOnly)
  }
  let state: PageState | TabLine | Record<string, unknown>
  // Nonzero exits that are typed receipts rather than thrown errors.
  let receiptExit = 0
  if (verb === "share")
    state = await onScreen(() => shareCommand(port, session, argv.slice(1)))
  else if (verb === "navigate")
    state = await onScreen(() => navigate(port, session, url ?? ""))
  else if (verb === "newtab")
    state = await onScreen(() => newTab(port, session, url ?? ""))
  else if (verb === "tabs")
    state = await onScreen(() =>
      tabsLine(port, session, { full: flags.full === true }),
    )
  else if (verb === "switch") {
    if (!arg) throw new Error(USAGE)
    state = await onScreen(() => switchTab(port, session, arg))
  } else if (verb === "closetab")
    state = await onScreen(() =>
      closeTab(
        port,
        session,
        // `--last 2` reads the index as the flag's value: same request.
        typeof flags.last === "string" ? flags.last : (arg ?? ""),
        { last: flags.last !== undefined },
      ),
    )
  else if (verb === "dialog") {
    const request = dialogRequest(args, flags)
    // One handover per invocation, across `withHeal` re-runs.
    const attempt = { handed: false }
    const answered = await onScreen(() =>
      dialogCmd(port, session, request, attempt),
    )
    state = answered.receipt
    receiptExit = answered.exitCode
  } else if (verb === "url")
    state = await onScreen(() => current(port, session, frameFilterFrom(flags)))
  else if (verb === "back")
    state = await onScreen(() => history(port, session, -1))
  else if (verb === "forward")
    state = await onScreen(() => history(port, session, 1))
  else if (verb === "reload")
    state = await onScreen(() =>
      reload(port, session, flags.fresh === true, frameFilterFrom(flags)),
    )
  else if (verb === "console") state = await consoleCmd(port, session, flags)
  else if (verb === "network")
    state = await withHeal(session, () => networkCmd(session, args, flags))
  else if (verb === "metrics")
    state = await onScreen(() => metricsCmd(port, session))
  else if (verb === "dom")
    state = await onScreen(() => domCmd(port, session, args, flags))
  else if (verb === "eval")
    state = await onScreen(() => evalCmd(port, session, args, flags))
  else if (verb === "storage")
    state = await onScreen(() => storageCmd(port, session, args, flags))
  else if (verb === "cache")
    state = await onScreen(() => cacheCmd(port, session, args, flags))
  // viewport parses its own argv tail: its bare flags (--landscape,
  // --desktop) must not swallow a following preset the way the generic
  // flag parser would.
  else if (verb === "emulate") {
    if (
      !session ||
      argv.length !== 3 ||
      argv[1] !== "color-scheme" ||
      !["light", "dark", "auto"].includes(argv[2] ?? "")
    )
      throw new Error("emulate color-scheme light|dark|auto")
    const scheme = argv[2] ?? ""
    state = await onScreen(async () => {
      const target = await resolveTarget(port, session)
      const epoch = await fetchBrowserEpoch(port)
      if (!epoch) throw new Error("browser identity unavailable")
      ensureRecorder(session)
      return requestMedia(eventsDir(session), target.id, epoch, scheme)
    })
  } else if (verb === "viewport")
    state =
      argv.length === 2 && argv[1] === "list"
        ? await viewportCmd(port, session, ["list"])
        : await onScreen(() => viewportCmd(port, session, argv.slice(1)))
  else throw new Error(USAGE)
  // eval --raw: the JSON value alone on the line, no {url, value} envelope.
  if (typeof state === "object" && state !== null && "__raw" in state) {
    console.log(String((state as { __raw: unknown }).__raw))
    return
  }
  console.log(JSON.stringify(redactBrowserReceipt(state)))
  const row = state as Record<string, unknown>
  const navigation = (row.navigation ?? undefined) as PageReceipt["navigation"]
  if (
    ["navigate", "newtab", "reload"].includes(verb) &&
    navigation &&
    navigation.outcome !== "ready"
  )
    process.exitCode = 1
  if (verb === "closetab" && row.refused === true) receiptExit = 1
  if (receiptExit !== 0) {
    const note =
      typeof row.note === "string"
        ? row.note
        : verb === "newtab" && navigation?.code === "unsupported_url_scheme"
          ? navigation.detail
          : undefined
    if (note) console.error(redactBrowserText(note))
    process.exitCode = receiptExit
  }
}

// The stderr line for a failed verb. A dead-renderer timeout recovers by
// navigating (which falls back to a fresh tab) — but an eval timeout is
// not a dead page: the expression may have completed, and navigating
// would discard unsaved state while replaying could duplicate side
// effects (#107/#112). Eval timeouts carry their own advice already.
export function recoveryAdvice(message: string): string {
  if (/^eval timed out/i.test(message)) return message
  if (/timed out|unresponsive/i.test(message))
    return `${message}. Outcome is unverified; inspect the current screen/dialog before retrying. Do not reload or replay an uncertain action blindly.`
  return message
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    if (error instanceof BrowserOperationError)
      console.log(JSON.stringify(error.receipt))
    const raw = error instanceof Error ? error.message : "chrome failed"
    let message = raw
    if (/unable to connect|econnrefused|fetch failed/i.test(raw)) {
      message = "chrome is not reachable on this screen"
    }
    console.error(redactBrowserText(recoveryAdvice(message)))
    process.exit(1)
  })
}
