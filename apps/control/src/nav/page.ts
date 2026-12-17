import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  type ActionObservation,
  actionExitCode,
  executeBrowserAction,
  unobservedAction,
} from "./action-observation"
import type { Snapshot } from "./action-space"
import {
  actionScript,
  boundCdpPort,
  type ChildFrameTarget,
  connectCdpSocket,
  evaluate,
  evaluateObjectId,
  normalize,
  OBNAV_SELECTOR,
  obnavFindExpr,
  PROBE,
  readActiveTabId,
  resolveChildFrame,
  SENSITIVE_MASK,
  targetedProbe,
} from "./cdp"
import { observePageSocket, withHeal } from "./chrome"
import {
  BrowserOperationError,
  contextChanged,
  documentReadable,
  type NavigationState,
  type PageSession,
} from "./page-state"
import {
  redactBrowserReceipt,
  redactBrowserText,
  SENSITIVE_FIELD_LABEL,
} from "./privacy"

type Metrics = {
  width: number
  height: number
  scrollY: number
  scrollHeight: number
}

export type PageView = {
  url: string
  title: string
  text: string
  viewport: { width: number; height: number }
  scrollY: number
  pageHeight: number
  canScrollDown: boolean
  canScrollUp: boolean
  elementsTruncated: boolean
  navigation?: NavigationState
  action?: ActionObservation
  elements: {
    id: string
    role: string
    label: string
    value: string
    editable: boolean
    sensitive?: boolean
    options?: string[]
  }[]
}

export function shapeView(
  probe: Snapshot,
  metrics: Metrics,
  navigation?: NavigationState,
): PageView {
  return redactBrowserReceipt({
    url: probe.url,
    title: probe.title,
    // Body text rides along so a read answers text questions without a
    // second tool (or a pixel detour).
    text: probe.text,
    viewport: { width: metrics.width, height: metrics.height },
    scrollY: metrics.scrollY,
    pageHeight: metrics.scrollHeight,
    canScrollDown: probe.canScrollDown,
    canScrollUp: probe.canScrollUp,
    elementsTruncated: probe.elementsTruncated === true,
    ...(navigation ? { navigation } : {}),
    elements: probe.elements.map((item) => ({
      id: item.targetId,
      role: item.role,
      label: item.label,
      value: item.value,
      editable: item.editable,
      sensitive: item.sensitive === true,
      options: item.options?.map((option) => option.label),
    })),
  })
}

// The probe carries the viewport metrics so a read is a single CDP round trip.
function metricsFromProbe(raw: unknown): Metrics {
  const row = (raw ?? {}) as Record<string, unknown>
  return {
    width: Number(row.viewport_w ?? 0),
    height: Number(row.viewport_h ?? 0),
    scrollY: Number(row.scroll_y ?? 0),
    scrollHeight: Number(row.scroll_height ?? 0),
  }
}

async function view(page: PageSession, deadline = Date.now() + 6000) {
  // The page world returns snake_case (target_id, can_scroll_down); without
  // normalize() every id and scroll flag would read as undefined.
  try {
    const sample = await page.read(PROBE, deadline)
    return shapeView(
      normalize(sample.value),
      metricsFromProbe(sample.value),
      page.receipt(documentReadable(sample.observation) ? "ready" : "loading")
        .navigation,
    )
  } catch (error) {
    throw page.failure(error)
  }
}

export function uploadPathsError(paths: string[]): string | null {
  if (paths.length === 0) return "upload needs at least one file path"
  for (const path of paths) {
    if (!path.startsWith("/home/agent/") || path.split("/").includes(".."))
      return `upload path must be a file under /home/agent: ${path}`
  }
  return null
}

const USAGE =
  "usage: page.ts PORT SESSION read [--frame[=MATCH]] [--selector CSS] [--name TEXT] | scroll [--frame[=MATCH]] down|up [pages] | click [--frame[=MATCH]] ID | type [--frame[=MATCH]] ID TEXT | type-secret ID --origin ORIGIN [--kind otp|password] (secret on stdin) | upload [--frame[=MATCH]] ID PATH [PATH...]"

// Only strips a leading --frame or --frame=MATCH immediately after the verb so
// literal arguments like `ob-page type n3 "--frame"` or `""` stay intact.
export function stripLeadingFrameFlag(tail: string[]): {
  frame: boolean
  match?: string
  rest: string[]
} {
  const first = tail[0]
  if (first === "--frame") return { frame: true, rest: tail.slice(1) }
  if (first?.startsWith("--frame=")) {
    return {
      frame: true,
      match: first.slice("--frame=".length),
      rest: tail.slice(1),
    }
  }
  return { frame: false, rest: tail }
}

export function parsePageAction(verb: "click" | "type", tail: string[]) {
  const [targetId, text] = tail
  if (!targetId || tail.length !== (verb === "click" ? 1 : 2))
    throw new Error(USAGE)
  return verb === "click"
    ? { kind: "click" as const, targetId }
    : { kind: "type" as const, targetId, text: text as string }
}

const SECRET_INPUT_MAX_BYTES = 1024

// `read [--selector CSS] [--name TEXT]` (#268): a focused listing that
// survives whole-page truncation. Bare flags fail loudly — a silent
// whole-page read where a filter was intended is the #268 trap again.
export function parseReadFlags(tail: string[]): {
  selector: string | null
  name: string | null
  frame?: boolean
  frameMatch?: string
} {
  let selector: string | null = null
  let name: string | null = null
  let frame = false
  let frameMatch: string | undefined
  const rest = [...tail]
  while (rest.length > 0) {
    const flag = rest.shift()
    if (flag === "--frame") {
      frame = true
    } else if (flag?.startsWith("--frame=")) {
      frame = true
      frameMatch = flag.slice("--frame=".length)
    } else if (flag === "--selector" || flag === "--name") {
      const value = rest.shift()
      if (value === undefined) throw new Error(USAGE)
      if (flag === "--selector") {
        if (!value) throw new Error("read --selector needs a CSS selector")
        if (value.length > 200) throw new Error("read --selector is too long")
        selector = value
      } else {
        if (!value) throw new Error("read --name needs text to match")
        if (value.length > 120) throw new Error("read --name is too long")
        name = value
      }
    } else if (flag?.startsWith("--selector=")) {
      selector = flag.slice("--selector=".length)
    } else if (flag?.startsWith("--name=")) {
      name = flag.slice("--name=".length)
    } else {
      throw new Error(USAGE)
    }
  }
  return {
    selector,
    name,
    ...(frame ? { frame: true } : {}),
    ...(frameMatch !== undefined ? { frameMatch } : {}),
  }
}

export function parseTypeSecretArgs(tail: string[]): {
  id: string
  origin: string
  kind?: "otp" | "password"
} {
  let kind: "otp" | "password" | undefined
  const rest = [...tail]
  const kindFlag = rest.indexOf("--kind")
  if (kindFlag >= 0) {
    const value = rest[kindFlag + 1]
    if (value !== "otp" && value !== "password") throw new Error(USAGE)
    kind = value
    rest.splice(kindFlag, 2)
  }
  const [id, flag, origin, extra] = rest
  if (!id || flag !== "--origin" || !origin || extra !== undefined)
    throw new Error(USAGE)
  return { id, origin, kind }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === "localhost" || host === "::1" || host.startsWith("127.")
}

function parseOrigin(raw: string, defaultHttps = false): URL | null {
  try {
    return new URL(
      defaultHttps && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
        ? `https://${raw}`
        : raw,
    )
  } catch {
    return null
  }
}

/**
 * The exact-origin gate for secret input. The expected value comes from the
 * operator/agent before any secret is read; the actual value is the current
 * page URL. No secret belongs in either string, so naming both origins in
 * an error is safe and makes a wrong-tab refusal diagnosable.
 */
export function secretOriginError(
  expectedRaw: string,
  currentUrl: string,
): string | null {
  const expected = parseOrigin(expectedRaw, true)
  const actual = parseOrigin(currentUrl)
  if (!expected || !actual)
    return "secret input needs a valid expected and current origin"
  const secure = (url: URL) =>
    url.protocol === "https:" ||
    (url.protocol === "http:" && isLoopbackHost(url.hostname))
  if (!secure(expected) || !secure(actual))
    return "secret input requires https (http is allowed only on loopback)"
  if (expected.origin !== actual.origin)
    return `origin mismatch: expected ${expected.origin}, current page is ${actual.origin}`
  return null
}

/**
 * Reads exactly one secret from stdin. Only the one terminating newline a
 * producer command normally emits is removed; all other whitespace belongs
 * to the secret. Errors are deliberately content-free.
 */
export async function readSecretInput(
  chunks: AsyncIterable<Uint8Array | string>,
): Promise<string> {
  const parts: Uint8Array[] = []
  let total = 0
  const encoder = new TextEncoder()
  for await (const chunk of chunks) {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk
    total += bytes.byteLength
    if (total > SECRET_INPUT_MAX_BYTES)
      throw new Error("secret input is too long")
    parts.push(bytes)
  }
  let value: string
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(parts),
    )
  } catch {
    throw new Error("secret input is not valid UTF-8")
  }
  value = value.replace(/\r?\n$/, "")
  if (!value) throw new Error("no secret received on stdin")
  if (value.length > SECRET_INPUT_MAX_BYTES)
    throw new Error("secret input is too long")
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value))
    throw new Error("secret input contains control characters")
  return value
}

// `upload ID PATH...` — set files on an <input type=file> through CDP
// (DOM.setFileInputFiles) instead of driving the native GTK chooser with
// keystrokes, which loses focus to the browser window and can send the
// path into the address bar (#82). Args are the argv tail after `upload`.
export function parseUploadArgs(tail: string[]): {
  id: string
  files: string[]
} {
  const [id, ...files] = tail
  if (!id || files.length === 0) throw new Error(USAGE)
  return { id, files }
}

// Sets `files` on the file input stamped `id` and verifies by reading the
// input back. CDP needs absolute paths in the browser's filesystem (the
// same container), and DOM.setFileInputFiles fires the input/change
// events pages listen for — no synthetic events of our own.
async function upload(
  socket: Parameters<typeof evaluate>[0],
  id: string,
  files: string[],
) {
  const absolute = files.map((file) => resolve(file))
  for (const file of absolute) {
    if (!existsSync(file)) throw new Error(`upload: no such file: ${file}`)
  }
  const find = obnavFindExpr(JSON.stringify(id))
  const kind = await evaluate(
    socket,
    `(() => { const el = ${find}; return el ? String(el.tagName || "") + ":" + String(el.type || "") : "" })()`,
  )
  if (kind === "")
    throw new Error(
      `no element ${id} on this page — run ob-page read for fresh ids (the page reloaded or the active tab changed)`,
    )
  if (kind !== "INPUT:file")
    throw new Error(
      `element ${id} is not a file input (${String(kind).toLowerCase()}) — upload needs the <input type=file> id from ob-page read`,
    )
  const evaluated = (await socket.call("Runtime.evaluate", {
    expression: find,
    returnByValue: false,
  })) as { result?: { objectId?: string } }
  const objectId = evaluated.result?.objectId
  if (!objectId) throw new Error(`upload: could not resolve element ${id}`)
  await socket.call("DOM.enable")
  await socket.call("DOM.setFileInputFiles", { objectId, files: absolute })
  const names = await evaluate(
    socket,
    `(() => { const el = ${find}; return el && el.files ? Array.from(el.files, (f) => f.name) : [] })()`,
  )
  const landed = Array.isArray(names) ? names.map(String) : []
  if (landed.length !== absolute.length)
    throw new Error(
      `upload set ${landed.length} of ${absolute.length} files on ${id} — the input may not accept multiple files`,
    )
  return { uploaded: id, files: landed }
}

async function run(session: string | undefined) {
  let port = Number(process.argv[2])
  const verb = process.argv[4] ?? ""
  if (!Number.isInteger(port) || !verb) throw new Error(USAGE)
  const rawTail = process.argv.slice(5)
  if (
    verb === "type-secret" &&
    rawTail.some((a) => a === "--frame" || a.startsWith("--frame="))
  ) {
    throw new Error(
      "type-secret does not support --frame; secrets belong in native vault dialogs, not plugin iframes",
    )
  }
  const readFlags = verb === "read" ? parseReadFlags(rawTail) : null
  const leadingFrame =
    verb === "click" || verb === "type" || verb === "scroll" || verb === "upload"
      ? stripLeadingFrameFlag(rawTail)
      : { frame: false, rest: rawTail }
  const wantsFrame = readFlags ? readFlags.frame : leadingFrame.frame
  const frameMatch = readFlags ? readFlags.frameMatch : leadingFrame.match
  const verbTail = leadingFrame.rest
  const requestedAction =
    verb === "click" || verb === "type"
      ? parsePageAction(verb, verbTail)
      : null
  // Follow the tab the agent last touched (navigate/newtab/switch record it).
  const activeId = readActiveTabId(session)
  await withHeal(session, () => {
    port = boundCdpPort(session, port)
    return (async () => {
      const socket = await connectCdpSocket(port, activeId)
      const readDeadline = Date.now() + 6000
      let frameTarget: ChildFrameTarget | undefined
      try {
        if (wantsFrame) {
          frameTarget = await resolveChildFrame(socket, frameMatch, readDeadline)
        }
      } catch (err) {
        socket.close()
        throw err
      }
      const page = await observePageSocket(
        port,
        session,
        { id: socket.targetId ?? "", url: socket.targetUrl ?? "" },
        socket,
        Date.now(),
        frameTarget,
      )
      try {
        await page.initialize(readDeadline)
        if (verb === "read") {
          const flags = readFlags!
          if (flags.selector === null && flags.name === null) {
            console.log(JSON.stringify(await view(page, readDeadline)))
            return
          }
          // Targeted listing (#268): same stable ids and fingerprints as
          // the full probe, so click/type/upload resolve them unchanged —
          // including off-viewport matches, which carry `offscreen: true`
          // instead of being dropped by the viewport filter.
          const expr = targetedProbe(
            JSON.stringify(flags.selector ?? OBNAV_SELECTOR),
            JSON.stringify(flags.name ?? ""),
          )
          const sample = await page.read(expr, readDeadline)
          const raw = (sample.value ?? {}) as Record<string, unknown>
          if (raw.error)
            throw new Error(`read --selector failed: ${String(raw.error)}`)
          const rows = Array.isArray(raw.elements) ? raw.elements : []
          console.log(
            JSON.stringify({
              url: String(raw.url ?? ""),
              title: String(raw.title ?? ""),
              totalMatches: Number(raw.total_matches ?? 0),
              elementsTruncated: Boolean(raw.elements_truncated),
              elements: rows.map((item) => {
                const row = item as Record<string, unknown>
                const editable = Boolean(row.editable)
                const label = String(row.label ?? "")
                const sensitive =
                  row.sensitive === true ||
                  (editable && SENSITIVE_FIELD_LABEL.test(label))
                const value = String(row.value ?? "")
                return {
                  targetId: String(row.target_id ?? ""),
                  role: String(row.role ?? ""),
                  label,
                  value: sensitive && value ? SENSITIVE_MASK : value,
                  editable,
                  actionable: row.actionable !== false,
                  sensitive,
                  offscreen: row.offscreen === true,
                }
              }),
            }),
          )
          return
        }
        if (verb === "scroll") {
          page.dispatch = "unknown"
          const direction = verbTail[0] === "up" ? "up" : "down"
          const pages = Math.min(
            Math.max(Number(verbTail[1] ?? 1) || 1, 1),
            10,
          )
          for (let index = 0; index < pages; index += 1) {
            await evaluate(
              socket,
              actionScript({ kind: "scroll", direction }),
              page.evalTargetOptions(),
            )
            await Bun.sleep(80)
          }
          page.dispatch = "acknowledged"
          const viewAfter = await view(page)
          console.log(
            JSON.stringify({
              scrolled: pages,
              scrollY: viewAfter.scrollY,
              pageHeight: viewAfter.pageHeight,
              canScrollDown: viewAfter.canScrollDown,
              canScrollUp: viewAfter.canScrollUp,
            }),
          )
          return
        }
        if (verb === "type-secret") {
          const { id, origin, kind } = parseTypeSecretArgs(
            process.argv.slice(5),
          )
          let secret = ""
          try {
            if (process.stdin.isTTY)
              throw new Error(
                "pipe the secret on stdin; interactive input is refused",
              )
            secret = await readSecretInput(Bun.stdin.stream())
            const current = await view(page)
            const originError = secretOriginError(origin, current.url)
            if (originError) throw new Error(originError)
            const element = current.elements.find((item) => item.id === id)
            if (!element)
              throw new Error(
                `no element ${id} on this page — run ob-page read for fresh ids (the page reloaded or the active tab changed)`,
              )
            const secretField =
              kind !== undefined ||
              element.sensitive ||
              /password|mot de passe|one[- ]time|verification|authenticator|security code|login code|access code|authentication code|confirmation code|\bOTP\b|\b2FA\b|\bMFA\b/i.test(
                `${element.role} ${element.label}`,
              )
            if (!element.editable || !secretField)
              throw new Error(
                `element ${id} is not a credential field — type-secret only fills password or one-time-code fields (pass --kind otp for a genuine OTP form whose field is labelled plainly, e.g. the Cloudflare Access Code input); use type for ordinary text`,
              )
            const find = obnavFindExpr(JSON.stringify(id))
            const focusedUrl = await evaluate(
              socket,
              `(() => {
                const el = ${find}
                if (!el) return "missing"
                if (!('value' in el)) return "unsupported"
                el.focus()
                try {
                  if (typeof el.select === "function") el.select()
                  else if (typeof el.setSelectionRange === "function")
                    el.setSelectionRange(0, String(el.value ?? "").length)
                } catch {}
                return location.href
              })()`,
            )
            if (focusedUrl === "missing")
              throw new Error(
                `no element ${id} on this page — run ob-page read for fresh ids (the page reloaded or the active tab changed)`,
              )
            if (focusedUrl === "unsupported")
              throw new Error(
                `element ${id} has no value-bearing input — type-secret does not support this custom control`,
              )
            const focusedOriginError = secretOriginError(
              origin,
              String(focusedUrl),
            )
            if (focusedOriginError) throw new Error(focusedOriginError)
            await socket.call("Input.insertText", { text: secret })
            const filled = await evaluate(
              socket,
              `(() => {
                const el = ${find}
                return el && 'value' in el ? String(el.value ?? "").length > 0 : null
              })()`,
            ).catch(() => null)
            if (filled === false)
              throw new Error("secret input did not land in the field")
            const verifiedOrigin = parseOrigin(origin, true)?.origin
            console.log(
              JSON.stringify({
                typedSecret: true,
                id,
                sensitive: true,
                origin: verifiedOrigin,
                verified: filled === true,
              }),
            )
          } catch (error) {
            const raw =
              error instanceof Error ? error.message : "type-secret failed"
            // Fail closed on diagnostics: a lower layer must never turn
            // the piped value into an error string that reaches a transcript.
            throw new Error(
              secret && raw.includes(secret)
                ? "type-secret failed (details redacted)"
                : raw,
            )
          } finally {
            secret = ""
          }
          return
        }
        if (verb === "upload") {
          // DOM-level file assignment (#82): typing a path into the GTK
          // chooser can land in the browser address bar when the chooser
          // loses focus; assigning files to the input by protocol never
          // touches native windows at all.
          const id = verbTail[0] ?? ""
          const paths = verbTail.slice(1)
          if (!id) throw new Error(USAGE)
          const bad = uploadPathsError(paths)
          if (bad) throw new Error(bad)
          const liveEvalOpts = page.evalTargetOptions()
          const objectId = await evaluateObjectId(
            socket,
            obnavFindExpr(JSON.stringify(id)),
            liveEvalOpts,
          )
          if (!objectId)
            throw new Error(
              `no element ${id} on this page — run ob-page read for fresh ids (the page reloaded or the active tab changed)`,
            )
          const isFile = await evaluate(
            socket,
            `(() => { const el = ${obnavFindExpr(JSON.stringify(id))}; return !!el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file' })()`,
            liveEvalOpts,
          ).catch(() => false)
          if (!isFile) throw new Error(`${id} is not a file input on this page`)
          const domOpts = frameTarget?.sessionId
            ? { sessionId: frameTarget.sessionId }
            : undefined
          await socket.call("DOM.enable", undefined, domOpts).catch(() => undefined)
          await socket.call(
            "DOM.setFileInputFiles",
            {
              files: paths,
              objectId,
            },
            domOpts,
          )
          await Bun.sleep(200)
          console.log(JSON.stringify(await view(page)))
          return
        }
        if (requestedAction) {
          const deadline = readDeadline
          const action = await executeBrowserAction(
            requestedAction,
            () =>
              page.evalOnce(actionScript(requestedAction, deadline), deadline),
            () => page.dispatch === "not_sent",
          )
          page.dispatch = action.dispatch
          if (page.dialog()) {
            action.reason = "browser_dialog_pending"
            action.nextAction = "resolve_dialog"
          }
          let after: PageView | ReturnType<PageSession["receipt"]>
          try {
            after = await view(page, deadline)
          } catch (error) {
            after = page.failure(error).receipt
          }
          console.log(JSON.stringify({ ...after, action }))
          process.exitCode = actionExitCode(action)
          return
        }
        throw new Error(USAGE)
      } catch (error) {
        if (
          error instanceof BrowserOperationError ||
          contextChanged(error) ||
          /cdp call timed out|cdp connection closed/i.test(
            error instanceof Error ? error.message : "",
          )
        ) {
          const failed = page.failure(error)
          if (requestedAction)
            failed.receipt = {
              ...failed.receipt,
              action: unobservedAction(
                requestedAction,
                page.dispatch === "not_sent",
                page.dialog()
                  ? "browser_dialog_pending"
                  : "preflight_unavailable",
              ),
            }
          throw failed
        }
        throw error
      } finally {
        page.close()
        socket.close()
      }
    })()
  })
}

async function main() {
  await run(process.argv[3])
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    if (error instanceof BrowserOperationError)
      console.log(JSON.stringify(error.receipt))
    const raw = error instanceof Error ? error.message : "page failed"
    const message = /unable to connect|econnrefused|fetch failed/i.test(raw)
      ? "chrome is not reachable on this screen"
      : raw
    console.error(redactBrowserText(message))
    process.exit(1)
  })
}
