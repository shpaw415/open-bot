import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import {
  actionObservationScript,
  executeBrowserAction,
  unobservedAction,
} from "./action-observation"
import type { NavMark, Snapshot } from "./action-space"
import type { Act, Driver } from "./loop"
import { readDialogRecord } from "./page-dialogs"
import { PageSession } from "./page-state"
import { SENSITIVE_FIELD_LABEL } from "./privacy"

export type CdpDriver = Driver & { close(): void }

export function screenBindingPort(
  cdp: string,
  vnc: string,
  display: string,
): number | null {
  if (!/^[2-9]$/.test(display.trim())) return null
  const number = Number(display.trim())
  if (
    cdp.trim() !== String(9222 + number) ||
    vnc.trim() !== `computer::${5900 + number}`
  )
    return null
  return 9222 + number
}

// Read again after healing: authoritative recovery can reassign a display.
// Retrying the stale argv port could otherwise drive its new owner.
export function boundCdpPort(
  session: string | undefined,
  fallback: number,
): number {
  if (!session) return fallback
  try {
    const home = process.env.HOME || "/home/agent"
    const port = screenBindingPort(
      readFileSync(join(home, ".open-bot/cdp", session), "utf8"),
      readFileSync(join(home, ".open-bot/vnc", session), "utf8"),
      readFileSync(`/run/open-bot/screens/${session}/display`, "utf8"),
    )
    if (port !== null) return port
  } catch {}
  throw new Error(
    "screen binding is missing or inconsistent; authoritative recovery is required",
  )
}

export type CdpSocket = {
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number; sessionId?: string },
  ): Promise<unknown>
  onEvent?: (listener: (message: unknown) => void) => () => void
  targetId?: string
  targetUrl?: string
  close(): void
}

export type ChildFrameTarget = {
  frameId: string
  url: string
  sessionId?: string
  contextId?: number
}

export type PageTarget = {
  id: string
  url: string
  title: string
  webSocketDebuggerUrl: string
}

// A crashed or busy renderer used to hang ob-page/ob-nav for minutes; every
// CDP hop now fails fast instead.
const LIST_TIMEOUT = 4000
const CALL_TIMEOUT = 6000
const OPEN_TIMEOUT = 5000

export async function listPageTargets(port: number): Promise<PageTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(LIST_TIMEOUT),
  })
  if (!response.ok)
    throw new Error(`page target list unavailable (HTTP ${response.status})`)
  const list: unknown = await response.json()
  if (!Array.isArray(list))
    throw new Error("page target list could not be verified")
  const out: PageTarget[] = []
  for (const item of list) {
    if (!item || typeof item.type !== "string")
      throw new Error("page target list contains an invalid entry")
    if (item.type !== "page") continue
    if (
      typeof item.id !== "string" ||
      !item.id ||
      typeof item.webSocketDebuggerUrl !== "string" ||
      !item.webSocketDebuggerUrl
    )
      throw new Error("page target binding could not be verified")
    out.push({
      id: item.id,
      url: typeof item.url === "string" ? item.url : "",
      title: typeof item.title === "string" ? item.title : "",
      webSocketDebuggerUrl: item.webSocketDebuggerUrl,
    })
  }
  return out
}

function homeDir() {
  return process.env.HOME || "/home/agent"
}

export function screenHeld(session?: string) {
  if (!session) return false
  const file = join(homeDir(), ".open-bot/vnc", session)
  return existsSync(`${file}.hold`) || existsSync(`${file}.login`)
}

// The active tab id lives beside the cdp port file. navigate/newtab/switch
// write it, so ob-page and ob-nav follow the tab the agent last touched
// instead of whichever page happens to sort first.
export function activeTabFile(session?: string) {
  return join(homeDir(), ".open-bot/cdp", `${session}.tab`)
}

export function readActiveTabId(session?: string): string {
  if (!session) return ""
  try {
    return readFileSync(activeTabFile(session), "utf8").trim()
  } catch {
    return ""
  }
}

export function writeActiveTabId(session: string | undefined, id: string) {
  if (!session || !id) return
  try {
    mkdirSync(join(homeDir(), ".open-bot/cdp"), { recursive: true })
    writeFileSync(activeTabFile(session), id)
  } catch {}
}

// Browser epoch: the CDP browser GUID changes whenever Chromium relaunches.
// Recording it per screen lets a resumed turn tell "same live page" apart
// from "browser restarted while you were away" instead of silently landing
// on about:blank with the in-memory state gone (#108).
export function browserEpochFile(session?: string) {
  return join(homeDir(), ".open-bot/cdp", `${session}.epoch`)
}

export function browserEpochFromVersion(value: unknown): string {
  const url =
    value && typeof value === "object"
      ? (value as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl
      : null
  if (typeof url !== "string") return ""
  const match = /\/devtools\/browser\/([^/]+)/.exec(url)
  return match ? (match[1] as string).slice(0, 8) : ""
}

export function readBrowserEpoch(session?: string): string {
  if (!session) return ""
  try {
    return readFileSync(browserEpochFile(session), "utf8").trim()
  } catch {
    return ""
  }
}

export function recordBrowserEpoch(
  session: string | undefined,
  epoch: string,
): "new" | "same" | "changed" {
  if (!session || !epoch) return "same"
  const previous = readBrowserEpoch(session)
  if (previous === epoch) return "same"
  try {
    mkdirSync(join(homeDir(), ".open-bot/cdp"), { recursive: true })
    writeFileSync(browserEpochFile(session), epoch)
  } catch {}
  return previous ? "changed" : "new"
}

export async function fetchBrowserEpoch(port: number): Promise<string> {
  try {
    const version = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(LIST_TIMEOUT),
    }).then((response) => response.json())
    return browserEpochFromVersion(version)
  } catch {
    return ""
  }
}

export function clearActiveTabId(session?: string) {
  if (!session) return
  try {
    unlinkSync(activeTabFile(session))
  } catch {}
}

// Several Chromium windows can share a screen (app windows, new tabs); the
// first about:blank tab is never the page the agent cares about. A recorded
// active tab wins while it is still alive, so tab B stays the page after the
// agent opens it.
export function pickPageTarget(
  targets: PageTarget[],
  activeId?: string,
): PageTarget | null {
  if (activeId) {
    const active = targets.find((item) => item.id === activeId)
    if (active) return active
  }
  const live = targets.find(
    (item) => item.url !== "" && !item.url.startsWith("about:"),
  )
  return live ?? targets[0] ?? null
}

export async function connectCdpSocket(
  port: number,
  activeId?: string,
): Promise<CdpSocket> {
  const targets = await listPageTargets(port)
  const page = pickPageTarget(targets, activeId)
  if (!page) {
    const epoch = await fetchBrowserEpoch(port)
    throw new Error(
      `no page on this screen (cdp port ${port}: ${targets.length} page target(s)${epoch ? `, browser epoch ${epoch}` : ", browser version unreachable"})`,
    )
  }
  const socket = await openSocket(page.webSocketDebuggerUrl)
  return Object.assign(socket, { targetId: page.id, targetUrl: page.url })
}

export async function connectCdp(
  port: number,
  activeId?: string,
  session?: string,
): Promise<CdpDriver> {
  const targets = await listPageTargets(port)
  const page = pickPageTarget(targets, activeId)
  if (!page) {
    const epoch = await fetchBrowserEpoch(port)
    throw new Error(
      `no page on this screen (cdp port ${port}: ${targets.length} page target(s)${epoch ? `, browser epoch ${epoch}` : ", browser version unreachable"})`,
    )
  }
  const socket = await openSocket(page.webSocketDebuggerUrl)
  const binding = {
    targetId: page.id,
    browserEpoch: await fetchBrowserEpoch(port),
  }
  const observation = new PageSession(
    socket,
    binding,
    () =>
      session
        ? readDialogRecord(
            join(homeDir(), ".open-bot/devtools", session),
            binding,
          )
        : null,
    page.url,
  )
  const isHeld = () => screenHeld(session)
  function checkBinding() {
    if (!session) return
    if (isHeld()) throw new Error("user has this screen")
    const active = readActiveTabId(session)
    if (
      boundCdpPort(session, port) !== port ||
      (active && active !== binding.targetId)
    )
      throw new Error("screen or tab binding changed")
    if (observation.dialog()) throw new Error("browser dialog pending")
  }
  return {
    isHeld,
    async probe() {
      checkBinding()
      return probeSnapshot(socket)
    },
    async navigate(url: string) {
      checkBinding()
      await socket.call("Page.navigate", { url })
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        const href = await evaluate(socket, "location.href")
        if (typeof href === "string" && href && !href.startsWith("about:")) {
          await present(socket)
          return
        }
        await Bun.sleep(250)
      }
    },
    async act(action) {
      if (action.kind === "click" || action.kind === "type") {
        observation.dispatch = "not_sent"
        if (session) {
          if (isHeld()) return unobservedAction(action, true, "held")
          try {
            const active = readActiveTabId(session)
            if (
              boundCdpPort(session, port) !== port ||
              (active && active !== page.id)
            )
              return unobservedAction(action, true, "binding_changed")
          } catch {
            return unobservedAction(action, true, "binding_changed")
          }
        }
        if (observation.dialog())
          return unobservedAction(action, true, "browser_dialog_pending")
        const deadline = Date.now() + 6000
        const result = await executeBrowserAction(
          action,
          () => observation.evalOnce(actionScript(action, deadline), deadline),
          () => observation.dispatch === "not_sent",
        )
        if (observation.dialog()) {
          result.reason = "browser_dialog_pending"
          result.nextAction = "resolve_dialog"
        }
        return result
      }
      // Non-click/type actions retain their interface, but are also issued once.
      checkBinding()
      const ok = await evaluate(socket, actionScript(action))
      if (ok === false)
        throw new Error("target missing; refresh targets before acting")
      if (typeof ok === "string" && /^(covered:|unverified:)/.test(ok))
        throw new Error("action is unverified; inspect before acting again")
      const pause = action.kind === "wait" ? 150 : 80
      await Bun.sleep(pause)
    },
    capture(marks) {
      checkBinding()
      return captureMarked(socket, marks)
    },
    close() {
      observation.close()
      socket.close()
    },
  }
}

// onEvent receives every CDP message that is not a response to a pending
// call — the domain events (Runtime.consoleAPICalled, Network.*, Log.*) the
// devtools recorder buffers between CLI calls. Callers without it keep the
// old drop-unknown-messages behavior. callTimeoutMs overrides the per-call
// deadline (tests); every call rejects cleanly on timeout and the socket
// stays usable for the next one.
export class CdpProtocolError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message)
  }
}

export function openSocket(
  url: string,
  onEvent?: (message: unknown) => void,
  callTimeoutMs = CALL_TIMEOUT,
) {
  const ws = new WebSocket(url)
  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  // Replies to calls that already timed out. A wedged renderer that finally
  // answers must not leak into the domain-event stream the devtools
  // recorder buffers (it would read as a phantom console/network event).
  const stale = new Set<number>()
  const listeners = new Set<(message: unknown) => void>()
  let next = 0
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: { message?: string; code?: number }
    }
    if (message.id !== undefined && stale.has(message.id)) {
      stale.delete(message.id)
      return
    }
    if (!message.id || !pending.has(message.id)) {
      if (onEvent) onEvent(message)
      if (message.id === undefined)
        for (const listener of listeners) listener(message)
      return
    }
    const waiter = pending.get(message.id)
    pending.delete(message.id)
    if (!waiter) return
    clearTimeout(waiter.timer)
    if (message.error) {
      // Tagged so a caller can tell the browser's own refusal (a definite
      // non-application) from a timeout or a lost connection (unknown).
      waiter.reject(
        new CdpProtocolError(
          message.error.message || "cdp failed",
          message.error.code,
        ),
      )
      return
    }
    waiter.resolve(message.result)
  }
  return new Promise<CdpSocket>((resolve, reject) => {
    const openTimer = setTimeout(
      () => {
        ws.close()
        reject(new Error("cdp connection timed out"))
      },
      Math.min(OPEN_TIMEOUT, callTimeoutMs),
    )
    ws.onopen = () => {
      clearTimeout(openTimer)
      resolve({
        onEvent(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        call(method, params, options) {
          const id = ++next
          return new Promise((done, fail) => {
            const timer = setTimeout(
              () => {
                pending.delete(id)
                // A timeout is an unknown outcome, not crash proof: native
                // dialogs and context turnover can block the same call.
                stale.add(id)
                fail(new Error(`cdp call timed out: ${method}`))
              },
              Math.max(
                1,
                Math.min(callTimeoutMs, options?.timeoutMs ?? callTimeoutMs),
              ),
            )
            pending.set(id, { resolve: done, reject: fail, timer })
            // A closed/closing socket discards sends silently per spec —
            // fail the call now instead of letting it burn the timeout.
            if (ws.readyState !== 1) {
              clearTimeout(timer)
              pending.delete(id)
              fail(new Error("cdp connection closed"))
              return
            }
            try {
              const payload: Record<string, unknown> = { id, method, params }
              if (options?.sessionId) payload.sessionId = options.sessionId
              ws.send(JSON.stringify(payload))
            } catch {
              clearTimeout(timer)
              pending.delete(id)
              fail(new Error("cdp connection closed"))
            }
          })
        },
        close() {
          ws.close()
        },
      })
    }
    ws.onerror = () => {
      clearTimeout(openTimer)
      reject(new Error("cdp connection failed"))
    }
    ws.onclose = () => {
      clearTimeout(openTimer)
      for (const [, waiter] of pending) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error("cdp connection closed"))
      }
      pending.clear()
      stale.clear()
      listeners.clear()
    }
  })
}

export async function present(socket: CdpSocket) {
  await socket.call("Page.bringToFront").catch(() => undefined)
  const found = (await socket
    .call("Browser.getWindowForTarget")
    .catch(() => null)) as { windowId?: number } | null
  const windowId = found?.windowId
  if (!windowId) return
  await socket.call("Browser.setWindowBounds", {
    windowId,
    bounds: {
      left: 0,
      top: 0,
      width: 1919,
      height: 1199,
      windowState: "normal",
    },
  })
  await socket.call("Browser.setWindowBounds", {
    windowId,
    bounds: {
      left: 0,
      top: 0,
      width: 1920,
      height: 1200,
      windowState: "normal",
    },
  })
}

export async function evaluate(
  socket: CdpSocket,
  expression: string,
  options?: { sessionId?: string; contextId?: number },
): Promise<unknown> {
  const params: Record<string, unknown> = {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }
  if (options?.contextId !== undefined) params.contextId = options.contextId
  const result = (await socket.call(
    "Runtime.evaluate",
    params,
    options?.sessionId ? { sessionId: options.sessionId } : undefined,
  )) as {
    result?: { value?: unknown }
    exceptionDetails?: {
      text?: string
      exception?: { className?: string; description?: string }
    }
  }
  if (result.exceptionDetails) {
    // Chrome puts the literal "Uncaught" in `text`; the useful message lives
    // on exception.description. Surface it or every failure reads "Uncaught".
    const raw =
      result.exceptionDetails.exception?.description ||
      result.exceptionDetails.exception?.className ||
      result.exceptionDetails.text
    throw new Error(
      raw
        ? `page error: ${singleLine(raw).slice(0, 200)}`
        : "page script failed",
    )
  }
  return result.result?.value
}

// Evaluate for the remote object handle instead of a value — the handle
// other protocol domains (file input assignment) address elements by.
export async function evaluateObjectId(
  socket: CdpSocket,
  expression: string,
  options?: { sessionId?: string; contextId?: number },
): Promise<string | null> {
  const params: Record<string, unknown> = {
    expression,
    returnByValue: false,
    awaitPromise: true,
  }
  if (options?.contextId !== undefined) params.contextId = options.contextId
  const result = (await socket.call(
    "Runtime.evaluate",
    params,
    options?.sessionId ? { sessionId: options.sessionId } : undefined,
  )) as {
    result?: { objectId?: unknown; subtype?: unknown }
    exceptionDetails?: unknown
  }
  if (result.exceptionDetails) return null
  return typeof result.result?.objectId === "string"
    ? result.result.objectId
    : null
}

type FrameTreeNode = {
  frame?: { id?: string; url?: string; name?: string; parentId?: string }
  childFrames?: FrameTreeNode[]
}

function collectChildFrames(
  node: FrameTreeNode | undefined,
  out: { frameId: string; url: string; name: string }[],
  isRoot = true,
) {
  if (!node) return
  if (!isRoot && node.frame?.id) {
    out.push({
      frameId: node.frame.id,
      url: String(node.frame.url ?? ""),
      name: String(node.frame.name ?? ""),
    })
  }
  for (const child of node.childFrames ?? []) {
    collectChildFrames(child, out, false)
  }
}

/**
 * Resolves a child iframe target (supporting both same-process child frames
 * and out-of-process opaque sandboxed OOPIFs) without weakening the iframe
 * sandbox. Registers listeners BEFORE `Target.setAutoAttach` so existing OOPIF
 * attach events are never missed, and deduplicates by frameId preferring OOPIF
 * sessionId entries.
 */
export async function resolveChildFrame(
  socket: CdpSocket,
  match?: string,
  deadline = Date.now() + 6000,
): Promise<ChildFrameTarget> {
  const oopifs = new Map<
    string,
    { frameId: string; url: string; title: string; sessionId: string }
  >()
  const contexts = new Map<string, number>()

  const unsub = socket.onEvent?.((raw) => {
    const msg = raw as {
      method?: string
      sessionId?: string
      params?: Record<string, unknown>
    } | null
    if (!msg?.method) return
    const params = msg.params ?? {}
    if (msg.method === "Target.attachedToTarget") {
      const info = params.targetInfo as
        | { type?: string; targetId?: string; url?: string; title?: string }
        | undefined
      const sid = typeof params.sessionId === "string" ? params.sessionId : ""
      if (info?.type === "iframe" && info.targetId && sid) {
        oopifs.set(info.targetId, {
          frameId: info.targetId,
          url: String(info.url ?? ""),
          title: String(info.title ?? ""),
          sessionId: sid,
        })
      }
    } else if (msg.method === "Runtime.executionContextCreated") {
      const ctx = params.context as
        | { id?: number; auxData?: { frameId?: string; isDefault?: boolean } }
        | undefined
      if (
        ctx?.auxData?.isDefault &&
        typeof ctx.auxData.frameId === "string" &&
        typeof ctx.id === "number"
      ) {
        const key = `${msg.sessionId ?? ""}:${ctx.auxData.frameId}`
        contexts.set(key, ctx.id)
      }
    }
  })

  try {
    await socket
      .call(
        "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        { timeoutMs: Math.max(500, deadline - Date.now()) },
      )
      .catch(() => undefined)
    await socket
      .call("Page.enable", undefined, {
        timeoutMs: Math.max(500, deadline - Date.now()),
      })
      .catch(() => undefined)
    const tree = (await socket.call("Page.getFrameTree", undefined, {
      timeoutMs: Math.max(500, deadline - Date.now()),
    })) as { frameTree?: FrameTreeNode }
    const sameProcess: { frameId: string; url: string; name: string }[] = []
    collectChildFrames(tree.frameTree, sameProcess, true)

    // Deduplicate by frameId, preferring OOPIF sessionId entries.
    const candidates: {
      frameId: string
      url: string
      label: string
      sessionId?: string
    }[] = []
    const seen = new Set<string>()
    for (const o of oopifs.values()) {
      seen.add(o.frameId)
      candidates.push({
        frameId: o.frameId,
        url: o.url,
        label: o.title,
        sessionId: o.sessionId,
      })
    }
    for (const f of sameProcess) {
      if (seen.has(f.frameId)) continue
      seen.add(f.frameId)
      candidates.push({
        frameId: f.frameId,
        url: f.url,
        label: f.name,
      })
    }

    const filter = (match ?? "").trim().toLowerCase()
    const picked = filter
      ? candidates.find(
          (c) =>
            c.url.toLowerCase().includes(filter) ||
            c.label.toLowerCase().includes(filter) ||
            c.frameId.toLowerCase().includes(filter),
        )
      : candidates[0]

    if (!picked) {
      throw new Error(
        filter
          ? `no child iframe matching "${match}" on this page`
          : "no child iframe found on this page",
      )
    }

    if (picked.sessionId) {
      await socket.call("Page.enable", undefined, {
        timeoutMs: Math.max(500, deadline - Date.now()),
        sessionId: picked.sessionId,
      })
      await socket.call("Runtime.enable", undefined, {
        timeoutMs: Math.max(500, deadline - Date.now()),
        sessionId: picked.sessionId,
      })
      const subTree = (await socket
        .call("Page.getFrameTree", undefined, {
          timeoutMs: Math.max(500, deadline - Date.now()),
          sessionId: picked.sessionId,
        })
        .catch(() => null)) as { frameTree?: FrameTreeNode } | null
      const realFrameId = subTree?.frameTree?.frame?.id ?? picked.frameId
      const realUrl = subTree?.frameTree?.frame?.url ?? picked.url
      const waitUntil = Math.min(deadline, Date.now() + 1500)
      while (
        !contexts.has(`${picked.sessionId}:${realFrameId}`) &&
        Date.now() < waitUntil
      ) {
        await Bun.sleep(25)
      }
      return {
        frameId: realFrameId,
        url: realUrl,
        sessionId: picked.sessionId,
        contextId: contexts.get(`${picked.sessionId}:${realFrameId}`),
      }
    }

    await socket.call("Runtime.enable", undefined, {
      timeoutMs: Math.max(500, deadline - Date.now()),
    })
    const waitUntil = Math.min(deadline, Date.now() + 1500)
    while (!contexts.has(`:${picked.frameId}`) && Date.now() < waitUntil) {
      await Bun.sleep(25)
    }
    const contextId = contexts.get(`:${picked.frameId}`)
    if (contextId === undefined) {
      throw new Error(
        `child iframe execution context unavailable for frame ${picked.frameId}`,
      )
    }
    return {
      frameId: picked.frameId,
      url: picked.url,
      contextId,
    }
  } finally {
    unsub?.()
  }
}

function singleLine(value: string) {
  return value.replace(/\s+/g, " ").trim()
}

// A page-world throw right after a navigation usually means the execution
// context was torn down mid-load. PROBE only reads (plus data-obnav markers),
// so one retry on the settled context is safe.
export async function probeSnapshot(socket: CdpSocket): Promise<Snapshot> {
  try {
    return normalize(await evaluate(socket, PROBE))
  } catch {
    await Bun.sleep(500)
    return normalize(await evaluate(socket, PROBE))
  }
}

// Fixed-length mask for credential values: filled reads as filled
// (autofill landed, submit checks keep working) without leaking the
// secret or its length to the model (#123).
export const SENSITIVE_MASK = "••••••••"

const SENSITIVE_LABEL = SENSITIVE_FIELD_LABEL

export function normalize(value: unknown): Snapshot {
  const raw = (value ?? {}) as Record<string, unknown>
  const elements = Array.isArray(raw.elements) ? raw.elements : []
  return {
    url: String(raw.url ?? ""),
    title: String(raw.title ?? ""),
    text: String(raw.text ?? ""),
    canScrollDown: Boolean(raw.can_scroll_down),
    canScrollUp: Boolean(raw.can_scroll_up),
    scrollY: Number.isFinite(Number(raw.scroll_y))
      ? Number(raw.scroll_y)
      : undefined,
    elementsTruncated: Boolean(raw.elements_truncated),
    elements: elements.map((item) => {
      const row = item as Record<string, unknown>
      const options = Array.isArray(row.options)
        ? row.options.map((option) => ({
            label: String((option as { label?: unknown }).label ?? ""),
          }))
        : undefined
      const label = String(row.label ?? "")
      const editable = Boolean(row.editable)
      const rawValue = String(row.value ?? "")
      // The probe already masks; this is the fail-closed second line so
      // no producer of a snapshot row can leak a credential value,
      // including a password-labelled editable missing the flag.
      const sensitive =
        row.sensitive === true || (editable && SENSITIVE_LABEL.test(label))
      return {
        targetId: String(row.target_id ?? ""),
        role: String(row.role ?? ""),
        label,
        value: sensitive ? (rawValue ? SENSITIVE_MASK : "") : rawValue,
        editable,
        actionable: row.actionable !== false,
        sensitive,
        options,
      }
    }),
  }
}

export const MARK_ROOT_ID = "ob-nav-marks"

export function markScript(marks: NavMark[]) {
  const payload = JSON.stringify(
    marks.slice(0, 16).map((mark) => ({
      index: String(mark.index).slice(0, 8),
      targetId: String(mark.targetId).slice(0, 64),
    })),
  )
  return `(() => {
    const rootId = ${JSON.stringify(MARK_ROOT_ID)}
    document.getElementById(rootId)?.remove()
    const root = document.createElement("div")
    root.id = rootId
    root.setAttribute("style", "position:fixed;inset:0;pointer-events:none;z-index:2147483646")
    for (const mark of ${payload}) {
      const el = document.querySelector("[data-obnav=" + JSON.stringify(mark.targetId) + "]")
      if (!el) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) continue
      const badge = document.createElement("div")
      badge.textContent = String(mark.index)
      badge.setAttribute("style", "position:fixed;left:" + Math.max(0, Math.round(rect.left)) + "px;top:" + Math.max(0, Math.round(rect.top)) + "px;min-width:14px;padding:1px 3px;background:#111;color:#fff;font:700 13px/1 sans-serif;border-radius:2px")
      root.append(badge)
    }
    document.documentElement.append(root)
    return root.childElementCount
  })()`
}

export function clearMarksScript() {
  return `document.getElementById(${JSON.stringify(MARK_ROOT_ID)})?.remove()`
}

export async function captureMarked(
  socket: CdpSocket,
  marks: NavMark[],
): Promise<string | null> {
  if (marks.length === 0) return null
  try {
    await socket.call("Page.enable").catch(() => undefined)
    await evaluate(socket, markScript(marks))
    const shot = (await socket.call("Page.captureScreenshot", {
      format: "jpeg",
      quality: 60,
      fromSurface: true,
    })) as { data?: string }
    const data = shot?.data?.trim() ?? ""
    return data || null
  } catch {
    return null
  } finally {
    await evaluate(socket, clearMarksScript()).catch(() => undefined)
  }
}

// Page-side identity for one stamped element: tag + role + the most stable
// label available (aria-label / explicit <label for> text / id / name /
// placeholder before visible text). The probe records it next to each id so
// a later action can re-resolve the element when the stamped node is gone.
export const OBNAV_FP_FN = `const __obLabelFor = (el) => {
  try {
    const own = el.labels && el.labels[0]
    if (own) return (own.textContent || "").replace(/\\s+/g, " ").trim()
  } catch (e) {}
  const id = el.id
  if (!id) return ""
  try {
    const root = el.getRootNode ? el.getRootNode() : document
    const lab = (root || document).querySelector('label[for="' + id + '"]')
    return lab ? (lab.textContent || "").replace(/\\s+/g, " ").trim() : ""
  } catch (e) { return "" }
}
const __obLabelledBy = (el) => {
  const ids = (el.getAttribute("aria-labelledby") || "").split(/\\s+/).filter(Boolean)
  if (!ids.length) return ""
  try {
    return ids.map((part) => {
      const node = document.getElementById(part)
      return node ? (node.textContent || "") : ""
    }).join(" ").replace(/\\s+/g, " ").trim()
  } catch (e) { return "" }
}
const __obSensitive = (el) => {
  try {
    if (String(el.type || "").toLowerCase() === "password") return true
    const ac = String(el.getAttribute("autocomplete") || "").toLowerCase()
    if (ac.split(/\\s+/).some((token) => token.includes("password") || token === "one-time-code")) return true
    const hints = [el.getAttribute("aria-label"), __obLabelledBy(el), __obLabelFor(el), el.getAttribute("placeholder"), el.getAttribute("name"), el.id].filter(Boolean).join(" ")
    return ${SENSITIVE_FIELD_LABEL}.test(hints)
  } catch (e) { return false }
}
const __obFp = (el) => {
  const stable = el.getAttribute("aria-label") || __obLabelledBy(el) || __obLabelFor(el) || el.id || el.getAttribute("name") || el.getAttribute("placeholder") || ""
  const text = stable || (el.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 40)
  return el.tagName + "|" + (el.getAttribute("role") || "") + "|" + text
}`

export const OBNAV_SELECTOR =
  'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="menuitem"], [role="option"], [contenteditable="true"]'

// `ob-page read --selector CSS / --name TEXT` (#268): a focused listing of
// just the matching controls, with the same stable ids and fingerprints the
// action verbs resolve — a truncated whole-page read can no longer hide the
// one checkbox that matters. Bounded to 24 rows; total matches are counted
// so truncation is explicit. Off-viewport matches are listed too (click/type
// re-resolve by attribute/fingerprint and the caller can scroll), while
// occlusion is reported per row via `actionable`, not silently filtered.
// One expression, as `readExpression` places it: the helpers are declared
// inside the IIFE (#316).
export function targetedProbe(selectorExpr: string, nameExpr: string): string {
  return `(() => {
  ${OBNAV_FP_FN}
  const selector = ${selectorExpr}
  const needle = ${nameExpr}.toLowerCase()
  const max = 24
  const bag = window.__obnav || (window.__obnav = { map: new WeakMap(), n: 1, fp: {} })
  if (!bag.fp) bag.fp = {}
  const fpCounts = {}
  let matches = 0
  let scanError = null
  const out = []
  const stamp = (el) => {
    let id = bag.map.get(el)
    if (!id) {
      id = "n" + bag.n
      bag.n += 1
      bag.map.set(el, id)
    }
    el.setAttribute("data-obnav", id)
    const fpKey = __obFp(el)
    const fpNth = fpCounts[fpKey] || 0
    fpCounts[fpKey] = fpNth + 1
    bag.fp[id] = { k: fpKey, n: fpNth }
    return id
  }
  const visit = (el, ox, oy) => {
    const rect = el.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) return
    const style = getComputedStyle(el)
    if (style.visibility === "hidden" || style.display === "none") return
    const label = (el.getAttribute("aria-label") || __obLabelledBy(el) || __obLabelFor(el) || el.innerText || el.getAttribute("placeholder") || el.getAttribute("name") || "").replace(/\\s+/g, " ").trim().slice(0, 80)
    if (needle && !label.toLowerCase().includes(needle)) return
    matches += 1
    if (out.length >= max) return
    const id = stamp(el)
    const sensitive = __obSensitive(el)
    const rawValue = "value" in el ? String(el.value || "") : ""
    const center = el.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    out.push({
      target_id: id,
      role: el.getAttribute("role") || el.tagName.toLowerCase(),
      label,
      value: sensitive ? (rawValue ? "••••••••" : "") : rawValue.slice(0, 80),
      editable: el.matches('input, textarea, [contenteditable="true"]') && !el.disabled && !el.readOnly,
      actionable: !center || el === center || el.contains(center),
      sensitive,
      offscreen: rect.bottom + oy < 0 || rect.top + oy > window.innerHeight || rect.right + ox < 0 || rect.left + ox > window.innerWidth,
    })
  }
  let scanBudget = 4000
  const descend = (root, ox, oy) => {
    let els
    try {
      els = root.querySelectorAll(selector)
    } catch (e) {
      scanError = "invalid selector: " + String(e && e.message ? e.message : e)
      return
    }
    for (const el of els) {
      if (scanBudget-- <= 0) return
      visit(el, ox, oy)
    }
    if (scanBudget <= 0) return
    for (const el of root.querySelectorAll("*")) {
      if (scanBudget-- <= 0) return
      if (el.shadowRoot) descend(el.shadowRoot, ox, oy)
      if (el.tagName === "IFRAME") {
        let frameDoc = null
        try { frameDoc = el.contentDocument } catch (e) {}
        if (!frameDoc || !frameDoc.body) continue
        const fr = el.getBoundingClientRect()
        if (fr.width < 2 || fr.height < 2) continue
        descend(frameDoc, ox + fr.left, oy + fr.top)
      }
    }
  }
  descend(document, 0, 0)
  return {
    url: location.href,
    title: document.title,
    elements: out,
    elements_truncated: matches > out.length,
    total_matches: matches,
    error: scanError,
  }
})()`
}

// Evaluates to the element for an obnav id, crossing shadow boundaries. The
// probe marks controls inside open shadow roots (web-component tiles,
// embedded players), where document.querySelector cannot reach; walk the
// open roots as a fallback. A live page (xterm cursor blink, framework
// re-renders, tickers) can also replace the stamped node or wipe the
// attribute seconds after a read — when the attribute is nowhere, fall back
// to the fingerprint the probe recorded for this id and re-stamp the
// replacement node (same tag/role/label, same occurrence among twins).
// `idExpr` is a JSON string literal of the id.
export function obnavFindExpr(idExpr: string) {
  return `(() => {
    const id = ${idExpr}
    const direct = document.querySelector('[data-obnav="' + id + '"]')
    if (direct) return direct
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.tagName === 'IFRAME') {
          let frameDoc = null
          try { frameDoc = el.contentDocument } catch (e) {}
          if (frameDoc) {
            const hit = frameDoc.querySelector('[data-obnav="' + id + '"]')
            if (hit) return hit
            const deep = walk(frameDoc)
            if (deep) return deep
          }
          continue
        }
        const shadow = el.shadowRoot
        if (!shadow) continue
        const hit = shadow.querySelector('[data-obnav="' + id + '"]')
        if (hit) return hit
        const deep = walk(shadow)
        if (deep) return deep
      }
      return null
    }
    const stamped = walk(document)
    if (stamped) return stamped
    ${OBNAV_FP_FN}
    const bag = window.__obnav
    const rec = bag && bag.fp ? bag.fp[id] : null
    if (!rec) return null
    let budget = 4000
    let seen = -1
    let found = null
    let firstMatch = null
    let matchCount = 0
    const descend = (root, ox, oy) => {
      if (found || budget <= 0) return
      for (const el of root.querySelectorAll(${JSON.stringify(OBNAV_SELECTOR)})) {
        if (budget-- <= 0) return
        const rect = el.getBoundingClientRect()
        if (rect.width < 2 || rect.height < 2) continue
        if (rect.bottom + oy < 0 || rect.top + oy > window.innerHeight || rect.right + ox < 0 || rect.left + ox > window.innerWidth) continue
        const style = getComputedStyle(el)
        if (style.visibility === "hidden" || style.display === "none") continue
        if (__obFp(el) !== rec.k) continue
        matchCount += 1
        if (!firstMatch) firstMatch = el
        seen += 1
        if (seen === rec.n) {
          found = el
          return
        }
      }
      for (const el of root.querySelectorAll("*")) {
        if (budget-- <= 0 || found) return
        if (el.shadowRoot) descend(el.shadowRoot, ox, oy)
        if (el.tagName === 'IFRAME') {
          let frameDoc = null
          try { frameDoc = el.contentDocument } catch (e) {}
          if (!frameDoc || !frameDoc.body) continue
          const fr = el.getBoundingClientRect()
          if (fr.width < 2 || fr.height < 2) continue
          descend(frameDoc, ox + fr.left, oy + fr.top)
        }
      }
    }
    descend(document, 0, 0)
    // A twin unmounted since the read shifts every later occurrence; when
    // exactly one element still carries the fingerprint it is unambiguous.
    if (!found && matchCount === 1 && budget > 0) found = firstMatch
    if (!found) return null
    found.setAttribute("data-obnav", id)
    if (bag.map) bag.map.set(found, id)
    return found
  })()`
}

export function actionScript(action: Act, deadline = Date.now() + 6000) {
  if (action.kind === "click" || action.kind === "type")
    return actionObservationScript(
      action,
      obnavFindExpr(JSON.stringify(action.targetId)),
      OBNAV_FP_FN,
      deadline,
    )
  if (action.kind === "wait") return "true"
  if (action.kind === "scroll") {
    const delta = action.direction === "down" ? "1" : "-1"
    return `window.scrollBy(0, window.innerHeight * ${delta})`
  }
  const id = JSON.stringify(action.targetId)
  const find = obnavFindExpr(id)
  if (action.kind === "enter") {
    return `(async () => {
    const el = ${find}
    if (!el) return false
    el.focus()
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }))
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }))
    const before = location.href + '|' + document.title
    await new Promise((resolve) => setTimeout(resolve, 700))
    if (location.href + '|' + document.title !== before) return true
    const text = (item) => ((item.innerText || '') + ' ' + (item.value || '') + ' ' + (item.getAttribute('aria-label') || '')).toLowerCase()
    const usable = (item) => {
      if (!item || item === el || item.disabled) return false
      if (/effacer|clear|reset|cancel|wipe/i.test(text(item))) return false
      // The form's own submit control is the right target even when the page
      // styles it down to a zero-size icon (DDG's magnifier button).
      if (item.type === 'submit' || item.type === 'image') return true
      if (item.tagName === 'INPUT') return false
      const rect = item.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) return false
      return /search|submit|recherch|suchen|buscar|find/i.test(text(item))
    }
    const picks = []
    const form = el.closest('form')
    if (form) picks.push(...form.querySelectorAll('button, input'))
    let scope = el.parentElement
    for (let hop = 0; hop < 3 && scope; hop += 1) {
      picks.push(...scope.querySelectorAll('button, [role=button], input'))
      scope = scope.parentElement
    }
    const submit = picks.find(usable)
    const moved = () => location.href + '|' + document.title !== before
    if (submit) {
      submit.click()
      await new Promise((resolve) => setTimeout(resolve, 1000))
      if (moved()) return true
      if (form && form.requestSubmit) {
        form.requestSubmit()
        await new Promise((resolve) => setTimeout(resolve, 1000))
        if (moved()) return true
      }
    }
    if (form) {
      form.submit()
      await new Promise((resolve) => setTimeout(resolve, 1500))
      if (moved()) return true
    }
    return true
  })()`
  }
  const label = JSON.stringify(action.label)
  return `(() => {
    const el = ${find}
    if (!el) return false
    const want = ${label}
    const norm = (value) => (value || '').replace(/\\s+/g, ' ').trim()
    if (el.tagName === 'SELECT') {
      const option = [...el.options].find((item) => norm(item.label) === want)
      if (!option) return false
      el.value = option.value
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    }
    // ARIA combobox (Base UI Select & friends): pick by clicking the
    // rendered option inside the popup the trigger controls (aria-controls
    // / aria-owns), or anywhere visible when the popup is unlinked.
    const ctrl = el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || ''
    const scope = (ctrl && document.getElementById(ctrl)) || document
    const options = [...scope.querySelectorAll('[role=option]')].slice(0, 64)
    const option = options.find((item) => norm(item.innerText || item.textContent) === want)
    if (!option) return false
    option.click()
    return true
  })()`
}

export const PROBE = `(() => {
  if (!document.documentElement) return {
    url: location.href, title: document.title, text: "", elements: [],
    can_scroll_down: false, can_scroll_up: false, scroll_y: 0,
    viewport_w: window.innerWidth, viewport_h: window.innerHeight,
    scroll_height: 0, elements_truncated: false,
  }
  // The action space consumes up to MAX_ELEMENTS (24) of these; the tier
  // budget below reserves a bounded share for TOC anchors so content links
  // and section jumps both stay offered.
  const max = 24
  const bag = window.__obnav || (window.__obnav = { map: new WeakMap(), n: 1, fp: {} })
  if (!bag.fp) bag.fp = {}
  ${OBNAV_FP_FN}
  const fpCounts = {}
  const selector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="menuitem"], [role="option"], [contenteditable="true"]'
  const chrome = 'nav, header, aside, footer, [role="navigation"], [role="banner"], [role="contentinfo"]'
  const entry = 'textarea, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]), [role="textbox"], [role="searchbox"]'
  const tiers = [[], [], [], [], [], []]
  const markers = []
  const width = window.innerWidth, height = window.innerHeight
  // The topmost open modal owns the screen: its controls lead the window
  // and the page behind it must not crowd them out. Last visible candidate
  // in DOM order wins (stacked dialogs render later siblings on top).
  let topModal = null
  for (const cand of document.querySelectorAll('dialog[open], [aria-modal="true"], [role="alertdialog"]')) {
    const rect = cand.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) continue
    const style = getComputedStyle(cand)
    if (style.visibility === "hidden" || style.display === "none") continue
    topModal = cand
  }
  // Custom ARIA comboboxes (Base UI Select & friends) list their choices in
  // a popup of [role=option] elements, often portaled to body. Only
  // rendered (visible) options count, so a closed trigger reads like any
  // other control until its popup is open.
  const optionOf = (opt) => {
    const rect = opt.getBoundingClientRect()
    if (rect.width < 2 && rect.height < 2) return ""
    const style = getComputedStyle(opt)
    if (style.visibility === "hidden" || style.display === "none") return ""
    const text = (opt.innerText || opt.textContent || "").replace(/\\s+/g, " ").trim()
    return text ? text.slice(0, 80) : ""
  }
  const optionsIn = (scope, cap) => {
    const found = []
    try {
      for (const opt of scope.querySelectorAll('[role="option"]')) {
        if (found.length >= cap) break
        const label = optionOf(opt)
        if (label) found.push({ label })
      }
    } catch (e) {}
    return found
  }
  let allOptionsCache = null
  const allOptions = () => {
    if (!allOptionsCache) allOptionsCache = optionsIn(document, 16)
    return allOptionsCache
  }
  // document.querySelectorAll stops at shadow boundaries; sites built from
  // web components (custom account tiles, embedded players) keep their real
  // controls inside open shadow roots. Walk the light DOM, then descend into
  // open roots — capped so a pathological page cannot stall the probe.
  // Offscreen rows above a scrolled viewport shouldn't exhaust the budget
  // for visible controls or shadow hosts. Bound geometry reads separately.
  let geometryBudget = 20000
  let scanBudget = 4000
  const descend = (root, ox, oy) => {
    for (const el of root.querySelectorAll(selector)) {
      if (geometryBudget-- <= 0) return
      const rect = el.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) continue
      if (rect.bottom + oy < 0 || rect.top + oy > height || rect.right + ox < 0 || rect.left + ox > width) continue
      if (scanBudget-- <= 0) return
      const style = getComputedStyle(el)
      if (style.visibility === "hidden" || style.display === "none") continue
      // Closed listboxes keep retained option nodes in the DOM (#33): only
      // options a user could actually see become click targets.
      if (el.getAttribute("role") === "option" && typeof el.checkVisibility === "function" && !el.checkVisibility()) continue
      let id = bag.map.get(el)
      if (!id) {
        id = "n" + bag.n
        bag.n += 1
        bag.map.set(el, id)
      }
      if (el.getAttribute("data-obnav") !== id) markers.push([el, id])
      // Record a re-resolution fingerprint for this id: live pages replace
      // stamped nodes between read and action, and the action-side lookup
      // falls back to (fingerprint, occurrence) when the attribute is gone.
      const fpKey = __obFp(el)
      const fpNth = fpCounts[fpKey] || 0
      fpCounts[fpKey] = fpNth + 1
      bag.fp[id] = { k: fpKey, n: fpNth }
      collect(el, rect, id)
    }
    if (scanBudget <= 0) return
    for (const el of root.querySelectorAll("*")) {
      if (scanBudget-- <= 0) return
      if (el.shadowRoot) descend(el.shadowRoot, ox, oy)
      if (el.tagName === "IFRAME") {
        let frameDoc = null
        try { frameDoc = el.contentDocument } catch (e) {}
        if (!frameDoc || !frameDoc.body) continue
        const fr = el.getBoundingClientRect()
        if (fr.width < 2 || fr.height < 2) continue
        descend(frameDoc, ox + fr.left, oy + fr.top)
      }
    }
  }
  // Keep fingerprint occurrences in DOM order, but only read values,
  // sensitivity and popup options for controls in the final window.
  const describe = ({ el, id }, actionable) => {
      // An explicit <label for="id"> is the input's accessible name; prefer
      // its text over innerText/placeholder/name (aria-label still wins).
      const label = (el.getAttribute("aria-label") || __obLabelledBy(el) || __obLabelFor(el) || el.innerText || el.getAttribute("placeholder") || el.getAttribute("name") || "").replace(/\\s+/g, " ").trim().slice(0, 80)
      // Credential values never leave the page (#123): autofill made
      // ob-page read print a real password. The mask keeps "filled"
      // observable without the secret or its length.
      const sensitive = __obSensitive(el)
      const rawValue = "value" in el ? String(el.value || "") : ""
      const item = {
        target_id: id,
        role: el.getAttribute("role") || el.tagName.toLowerCase(),
        label,
        value: sensitive ? (rawValue ? "••••••••" : "") : rawValue.slice(0, 80),
        editable: el.matches('input, textarea, [contenteditable="true"]') && !el.disabled && !el.readOnly,
        actionable,
        sensitive,
      }
      if (el.getAttribute("role") === "option" && el.getAttribute("aria-selected") === "true") item.value = "selected"
      if (el.tagName === "SELECT") {
        item.options = Array.prototype.slice.call(el.options, 0, 8).map((option) => ({ label: option.label }))
      } else {
        // Open ARIA combobox: attach its visible popup options like a
        // native select would. aria-controls/aria-owns names the popup;
        // an expanded trigger without a resolvable popup falls back to the
        // page's visible option list (bounded globally).
        const expanded = el.getAttribute("aria-expanded") === "true"
        if (expanded || el.getAttribute("role") === "combobox") {
          const ctrl = el.getAttribute("aria-controls") || el.getAttribute("aria-owns") || ""
          const scope = ctrl ? document.getElementById(ctrl) : null
          let found = scope ? optionsIn(scope, 8) : []
          if (!found.length && expanded) found = allOptions()
          if (found.length) item.options = found
        }
      }
      return item
  }
  const collect = (el, rect, id) => {
      // 0 the topmost modal's controls, 1 text-entry targets (composers,
      // chat boxes, form fields), 2 search controls, 3 body content, 4
      // same-document anchors (TOC jumps), 5 site chrome and settings
      // checkboxes. Text entry leads the non-modal tiers because a window
      // that floods with content buttons must still offer the field the
      // user is about to type into (messenger.com conversations keep the
      // composer at the end of the DOM). Anchors get a bounded reserve so
      // sticky TOCs cannot crowd article links out of the window, while
      // section jumps stay offered on content-heavy pages.
      let tier = 5
      if (topModal && topModal.contains(el)) tier = 0
      else if (el.matches(entry) && !el.disabled && !el.readOnly) tier = 1
      else if (el.getAttribute("role") === "option") tier = 2
      else if (el.closest('[role="search"]')) tier = 2
      else if (el.matches('a[href^="#"]')) tier = el.closest(chrome) ? 4 : 3
      else if (!el.closest(chrome) && !el.matches('input[type="checkbox"]')) tier = 3
      tiers[tier].push({ el, rect, id })
  }
  descend(document, 0, 0)
  const out = []
  const remaining = () => max - out.length
  // Covered controls (behind an overlay/modal backdrop) sort last within
  // their tier: they are listed for context but must not spend the window
  // budget ahead of controls that can actually be clicked.
  const actFirst = (list, limit = remaining()) => {
    const ready = [], covered = []
    for (const candidate of list) {
      if (ready.length >= limit) break
      const { el, rect } = candidate
      const center = el.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      if (!center || el === center || el.contains(center)) ready.push(describe(candidate, true))
      else if (covered.length < limit) covered.push(candidate)
    }
    return ready.concat(covered.slice(0, limit - ready.length).map(candidate => describe(candidate, false)))
  }
  const reserve = Math.min(tiers[4].length, 6)
  out.push(...actFirst(tiers[0]))
  out.push(...actFirst(tiers[1]))
  out.push(...actFirst(tiers[2]))
  out.push(...actFirst(tiers[3], Math.max(remaining() - reserve, 0)))
  out.push(...actFirst(tiers[4], Math.min(reserve, remaining())))
  out.push(...actFirst(tiers[5]))
  // Rendered text only: plain body.innerText keeps the words of closed
  // panels (visibility/opacity-hidden overlays stay in layout), which reads
  // as visible UI that isn't there. The walker rejects hidden subtrees whole.
  const skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 }
  let text = ""
  const append = (value) => {
    const part = value.replace(/\\s+/g, " ").trim()
    if (part) text = (text ? text + " " + part : part).slice(0, 2500)
  }
  if (document.body) {
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
      {
        acceptNode: (node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            const parent = node.parentElement
            if (!parent || skipTags[parent.tagName]) return NodeFilter.FILTER_REJECT
            return node.nodeValue && node.nodeValue.trim()
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_REJECT
          }
          if (skipTags[node.tagName]) return NodeFilter.FILTER_REJECT
          if (
            node.hasAttribute("hidden") ||
            node.getAttribute("aria-hidden") === "true"
          )
            return NodeFilter.FILTER_REJECT
          const style = getComputedStyle(node)
          if (style.display === "none" || style.visibility === "hidden")
            return NodeFilter.FILTER_REJECT
          return NodeFilter.FILTER_ACCEPT
        },
      },
    )
    let budget = 20000
    while (text.length < 2500 && budget-- > 0 && walker.nextNode()) {
      if (walker.currentNode.nodeValue) append(walker.currentNode.nodeValue)
    }
  }
  for (const frame of document.querySelectorAll("iframe")) {
    if (text.length >= 2500) break
    try {
      const frameText = frame.contentDocument && frame.contentDocument.body ? (frame.contentDocument.body.innerText || "") : ""
      if (frameText) append(frameText)
    } catch (e) {}
  }
  const snapshot = {
    url: location.href,
    title: document.title,
    text,
    can_scroll_down: window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 8,
    can_scroll_up: window.scrollY > 8,
    scroll_y: Math.round(window.scrollY),
    viewport_w: window.innerWidth,
    viewport_h: window.innerHeight,
    scroll_height: document.documentElement.scrollHeight,
    elements: out,
    elements_truncated: tiers[0].length + tiers[1].length + tiers[2].length + tiers[3].length + tiers[4].length + tiers[5].length > max,
  }
  // Attribute selectors can invalidate layout. Finish all reads first.
  for (const [el, id] of markers) el.setAttribute("data-obnav", id)
  return snapshot
})()`
