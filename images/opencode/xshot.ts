import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const SCALE_MAX = 3
const WIDTH_MAX = 3840
const HEIGHT_MAX = 2400
const CALL_TIMEOUT_MS = 15_000

export function shotSize(raw: string): {
  width: number | null
  height: number | null
  scale: number
} {
  const text = raw.trim().toLowerCase()
  const scaled = /^([1-3])x?$/.exec(text)
  if (scaled) return { width: null, height: null, scale: Number(scaled[1]) }
  const match = /^([0-9]{3,4})x([0-9]{3,4})$/.exec(text)
  if (!match)
    throw new Error(
      `resolution must be a 1-3 scale (e.g. 2) or WxH with width 640..${WIDTH_MAX} and height 480..${HEIGHT_MAX} (got "${raw.trim()}")`,
    )
  const width = Number(match[1])
  const height = Number(match[2])
  if (width < 640 || height < 480 || width > WIDTH_MAX || height > HEIGHT_MAX) {
    throw new Error(
      `resolution ${width}x${height} is out of range: width must be 640..${WIDTH_MAX} and height 480..${HEIGHT_MAX}. For narrow 320/390 CSS widths, capture 640 wide at 200% browser zoom and read the printed dpr instead.`,
    )
  }
  return { width, height, scale: 1 }
}

// PNG dimensions from the IHDR chunk (bytes 16-24, big-endian). The capture
// transform is derived from the bytes actually returned, never from what
// the CDP call was asked for: browser zoom / devicePixelRatio changes the
// real capture-to-viewport ratio, and printing the requested scale as the
// factor silently mis-mapped every pixel under zoom.
export function pngSize(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (bytes.length < 24) return null
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  )
    return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  if (!width || !height) return null
  return { width, height }
}

export type CaptureTransform = {
  // Capture pixels per viewport CSS pixel, measured from the PNG bytes.
  factor: number
  yFactor: number
  // Browser window viewport origin in live screen (device) pixels.
  ox: number
  oy: number
  // window.devicePixelRatio at capture time (page zoom x display scale).
  dpr: number
}

// image = css * factor; live screen px = offset + css * dpr. The offset the
// page reports (screenX & friends) is in CSS pixels, so it scales by dpr
// before it can shift a live-screen click.
export function captureTransform(input: {
  pngWidth: number
  pngHeight: number
  cssWidth: number
  cssHeight: number
  dpr: number
  oxCss: number
  oyCss: number
}): CaptureTransform {
  const dpr = input.dpr > 0 && Number.isFinite(input.dpr) ? input.dpr : 1
  return {
    factor: input.pngWidth / input.cssWidth,
    yFactor: input.pngHeight / input.cssHeight,
    ox: Math.round(input.oxCss * dpr),
    oy: Math.round(input.oyCss * dpr),
    dpr,
  }
}

type Socket = {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>
  close(): void
}

// Session's devtools dir (~/.open-bot/devtools/<session>): where the
// recorder keeps its viewport files. Supplied by ob-vnc.sh, which knows the
// session; absent when xshot is driven directly (then no restore handshake).
const devtoolsDir = process.argv[5] || ""

export function homeDir(): string {
  return process.env.HOME || "/home/agent"
}

// The shared viewport helpers live in nav/ (copied to /opt/open-bot/nav in
// the image; apps/control/src/nav in the repo). Resolve whichever layout this
// file sits in. Both candidate paths are tried; neither is a guess about
// which tree is "right".
const NAV_CANDIDATES = [
  join(import.meta.dir, "nav"),
  join(import.meta.dir, "../../apps/control/src/nav"),
]

type NavModule = typeof import("../../apps/control/src/nav/viewport-restore")

async function loadNav(): Promise<NavModule | null> {
  for (const base of NAV_CANDIDATES) {
    const path = join(base, "viewport-restore.ts")
    if (existsSync(path)) return (await import(path)) as NavModule
  }
  return null
}

function openSocket(url: string) {
  const ws = new WebSocket(url)
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  let next = 0
  const failAll = (error: Error) => {
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
  }
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: { message?: string }
    }
    if (!message.id || !pending.has(message.id)) return
    const waiter = pending.get(message.id)
    pending.delete(message.id)
    if (!waiter) return
    if (message.error) {
      waiter.reject(new Error(message.error.message || "cdp failed"))
      return
    }
    waiter.resolve(message.result)
  }
  ws.onclose = () => failAll(new Error("cdp connection closed"))
  return new Promise<Socket>((resolve, reject) => {
    ws.onopen = () =>
      resolve({
        call(method, params) {
          const id = ++next
          return new Promise((done, fail) => {
            // A hung call must not hang the capture: the metrics-override
            // cleanup in the finally block only runs if calls settle.
            const timer = setTimeout(() => {
              pending.delete(id)
              fail(new Error(`cdp call timed out: ${method}`))
            }, CALL_TIMEOUT_MS)
            pending.set(id, {
              resolve: (value) => {
                clearTimeout(timer)
                done(value)
              },
              reject: (error) => {
                clearTimeout(timer)
                fail(error)
              },
            })
            ws.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          ws.close()
        },
      })
    ws.onerror = () => reject(new Error("cdp connection failed"))
  })
}

async function pageSocket(port: number) {
  const list = (await fetch(`http://127.0.0.1:${port}/json/list`).then(
    (response) => response.json(),
  )) as { type?: string; webSocketDebuggerUrl?: string }[]
  const page = list.find(
    (item) => item.type === "page" && item.webSocketDebuggerUrl,
  )
  if (!page?.webSocketDebuggerUrl) throw new Error("no page on this screen")
  return openSocket(page.webSocketDebuggerUrl)
}

export type VisualViewport = {
  x: number
  y: number
  width: number
  height: number
}

// The visual viewport in CSS pixels, with its DOCUMENT offset. A
// screenshot clip's x/y are document coordinates, not viewport
// coordinates: anchored at (0,0), a scaled capture of a scrolled page
// reads outside the composited surface and comes back blank, and a
// layout-viewport width (980 on mobile emulation) crops the 320-wide
// visual viewport (#126, verified live). The visual viewport is what
// the capture must frame in both origin and size — scaled into the
// clip's DIP space by scaledClip below.
export function visualViewport(metrics: unknown): VisualViewport {
  const row = metrics as {
    cssVisualViewport?: {
      pageX?: number
      pageY?: number
      clientWidth?: number
      clientHeight?: number
    }
    cssLayoutViewport?: {
      pageX?: number
      pageY?: number
      clientWidth?: number
      clientHeight?: number
    }
  }
  const view = row.cssVisualViewport?.clientWidth
    ? row.cssVisualViewport
    : row.cssLayoutViewport
  const width = view?.clientWidth
  const height = view?.clientHeight
  if (!width || !height) throw new Error("no page size")
  return {
    x: Math.round(view?.pageX ?? 0),
    y: Math.round(view?.pageY ?? 0),
    width: Math.round(width),
    height: Math.round(height),
  }
}

// Clip coordinates live in DIP document space, which equals CSS space
// at zoom 1 and under DSF emulation, but not under browser zoom: at
// 200% zoom the CSS-space clip captured blank while the DIP rect
// captured the visible page (#126, verified live at zoom 2 and 5,
// plain scroll, and mobile emulation). The DIP origin is the layout
// viewport's page offset — visualViewport.pageY is NOT DIP-scaled by
// Chromium — plus the visual offset inside it (pinch), with the
// visual size scaled by the layout pair's DIP-per-CSS ratio.
export type ScaledClip = {
  x: number
  y: number
  width: number
  height: number
  scale: number
}

export function scaledClip(metrics: unknown, scale: number): ScaledClip {
  const css = visualViewport(metrics)
  const row = metrics as {
    layoutViewport?: {
      pageX?: number
      pageY?: number
      clientWidth?: number
      clientHeight?: number
    }
    cssLayoutViewport?: { clientWidth?: number; clientHeight?: number }
    cssVisualViewport?: { offsetX?: number; offsetY?: number }
  }
  const layout = row.layoutViewport
  const ratio = (dip?: number, cssPx?: number) =>
    dip && cssPx && dip > 0 && cssPx > 0 ? dip / cssPx : 1
  const rx = ratio(layout?.clientWidth, row.cssLayoutViewport?.clientWidth)
  const ry = ratio(layout?.clientHeight, row.cssLayoutViewport?.clientHeight)
  const ox = row.cssVisualViewport?.offsetX ?? 0
  const oy = row.cssVisualViewport?.offsetY ?? 0
  return {
    x: Math.round((layout?.pageX ?? css.x * rx) + ox * rx),
    y: Math.round((layout?.pageY ?? css.y * ry) + oy * ry),
    width: Math.round(css.width * rx),
    height: Math.round(css.height * ry),
    scale,
  }
}

// Under browser-zoom-then-emulation, Chromium reports DIP==CSS
// metrics until the first capture flips them to the real DIP space
// (layout pageY 2400 -> 4800), so a clip computed from the first read
// frames blank surface (#126). A moved clip means the space shifted
// under the shot just taken: retake once with the fresh clip.
export function clipShifted(a: ScaledClip, b: ScaledClip): boolean {
  return (
    Math.abs(a.x - b.x) > 2 ||
    Math.abs(a.y - b.y) > 2 ||
    Math.abs(a.width - b.width) > 2 ||
    Math.abs(a.height - b.height) > 2
  )
}

// ---- Screenshot-time facts on the receipt (#303 / #209) ----
//
// Reviewers measured the DOM before and after a scaled capture and found a
// different layout (clientWidth 320 -> 305: a 15 px classic scrollbar) with
// no word from the capture. The receipt now states what the clip framed and
// what the viewport measured, so a PNG's width is never something to infer a
// scrollbar from.

export type ViewportFacts = {
  innerWidth: number
  innerHeight: number
  clientWidth: number
  visualWidth: number
  visualHeight: number
  scale: number
  dpr: number
}

// Pure: shape the page probe's row. Unreadable numbers become 0, and the
// scrollbar width is derived (innerWidth - clientWidth), never probed
// separately, so it cannot disagree with the two widths beside it.
export function shapeFacts(raw: unknown): ViewportFacts {
  const row = (raw ?? {}) as Record<string, unknown>
  const n = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0
  const scale = n(row.scale) || 1
  return {
    innerWidth: Math.round(n(row.innerWidth)),
    innerHeight: Math.round(n(row.innerHeight)),
    clientWidth: Math.round(n(row.clientWidth)),
    visualWidth: Math.round(n(row.visualWidth) * scale),
    visualHeight: Math.round(n(row.visualHeight) * scale),
    scale,
    dpr: n(row.dpr),
  }
}

export const FACTS_EXPRESSION =
  "({innerWidth,innerHeight,clientWidth:document.documentElement.clientWidth,visualWidth:visualViewport.width,visualHeight:visualViewport.height,scale:visualViewport.scale,dpr:window.devicePixelRatio||1})"

// The layout moved if a scrollbar appeared or disappeared, the layout width
// changed, or the pixel ratio moved — the exact facts the receipt prints.
export function factsDrifted(
  before: ViewportFacts,
  after: ViewportFacts,
): boolean {
  return (
    before.innerWidth - before.clientWidth !==
      after.innerWidth - after.clientWidth ||
    before.clientWidth !== after.clientWidth ||
    Math.abs(before.dpr - after.dpr) > 0.01
  )
}

export function scrollbarWidth(facts: ViewportFacts): number {
  return Math.max(0, facts.innerWidth - facts.clientWidth)
}

export type RestoreOutcome =
  | { state: "not-needed" }
  | { state: "restored"; signature: string }
  | { state: "unverified"; reason: string }

// Pure: the receipt's viewport/scrollbar/restore objects plus the stderr
// notes. The printed `viewport` is the AFTER-restore measurement (the state
// the page is left in); `restored` says whether a drift was undone.
export function captureReceipt(input: {
  clip: ScaledClip | null
  before: ViewportFacts
  // The viewport as the wedge left it, before any restore (=== before when
  // nothing drifted).
  wedged: ViewportFacts
  after: ViewportFacts
  restore: RestoreOutcome
}): { line: string; notes: string[] } {
  const view = input.after
  const viewport = {
    innerWidth: view.innerWidth,
    innerHeight: view.innerHeight,
    visualWidth: view.visualWidth,
    visualHeight: view.visualHeight,
    scale: view.scale,
    clientWidth: view.clientWidth,
    dpr: view.dpr,
  }
  const scrollbar = { width: scrollbarWidth(view) }
  const clip = input.clip
    ? {
        x: input.clip.x,
        y: input.clip.y,
        width: input.clip.width,
        height: input.clip.height,
        scale: input.clip.scale,
      }
    : null
  const line = `facts ${JSON.stringify({ clip, viewport, scrollbar, restore: input.restore })}`
  const notes: string[] = []
  if (scrollbar.width > 0)
    notes.push(
      `note: a ${scrollbar.width} px classic scrollbar is part of this viewport (innerWidth ${view.innerWidth}, clientWidth ${view.clientWidth}) — the page layout is ${view.clientWidth} wide, not ${view.innerWidth}`,
    )
  if (input.restore.state === "restored")
    notes.push(
      `note: the capture disturbed the emulated viewport (clientWidth ${input.wedged.clientWidth} px, scrollbar ${scrollbarWidth(input.wedged)} px, dpr ${input.wedged.dpr}) and the recorder re-applied it (${input.restore.signature}) — the page now measures clientWidth ${view.clientWidth}, dpr ${view.dpr}, as before the capture`,
    )
  if (input.restore.state === "unverified")
    notes.push(
      `warning: the capture changed the emulated viewport (clientWidth ${input.before.clientWidth} -> ${input.wedged.clientWidth}, dpr ${input.before.dpr} -> ${input.wedged.dpr}) and it could NOT be restored: ${input.restore.reason}. The page layout is now wrong for the emulated device — re-run \`ob-chrome viewport\` (same arguments) to re-apply it before measuring`,
    )
  return { line, notes }
}

function ratioText(value: number): string {
  return String(Math.round(value * 100) / 100)
}

async function evaluateValue(
  socket: Socket,
  expression: string,
): Promise<unknown> {
  const result = (await socket.call("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value?: unknown } }
  return result.result?.value
}

// A capture byte-identical to the previous one while the page is still
// painting is the frozen-compositor signature (#67): one rAF-waited
// reshoot usually lands on the fresh surface. Pure so the decision is
// testable without a live browser.
export function shouldReshoot(
  previousHash: string,
  hash: string,
  animating: boolean,
): boolean {
  return animating && previousHash !== "" && previousHash === hash
}

// Two animation frames: awaiting this forces the compositor to present a
// fresh frame, which un-sticks the stale scaled surface behind #67.
export const FRAME_SETTLE_EXPRESSION =
  "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))"

async function pageAnimating(socket: Socket): Promise<boolean> {
  const elapsed = await evaluateValue(
    socket,
    "new Promise((resolve) => { const t0 = performance.now(); requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - t0))) })",
  ).catch(() => null)
  return typeof elapsed === "number" && elapsed > 0 && elapsed < 2_000
}

async function main() {
  const port = Number(process.argv[2])
  const file = process.argv[3]
  const spec = shotSize(process.argv[4] ?? "")
  if (!file || !Number.isInteger(port))
    throw new Error("usage: xshot.ts PORT FILE RESOLUTION [DEVTOOLS_DIR]")
  const socket = await pageSocket(port)
  const statePath = join(homeDir(), ".open-bot", `capture-${port}.json`)
  const readFacts = async (): Promise<ViewportFacts> =>
    shapeFacts(await evaluateValue(socket, FACTS_EXPRESSION).catch(() => null))
  let previousHash = ""
  try {
    const previous = JSON.parse(readFileSync(statePath, "utf8")) as {
      hash?: unknown
    }
    if (typeof previous.hash === "string") previousHash = previous.hash
  } catch {
    previousHash = ""
  }
  let oxCss = 0
  let oyCss = 0
  let dpr = 1
  let origin = true
  try {
    const value = (await evaluateValue(
      socket,
      "({x: Math.round(window.screenX + (window.outerWidth - window.innerWidth) / 2), y: Math.round(window.screenY + (window.outerHeight - window.innerHeight)), dpr: window.devicePixelRatio || 1})",
    )) as { x?: number; y?: number; dpr?: number } | undefined
    if (value && Number.isFinite(value.x) && Number.isFinite(value.y)) {
      oxCss = Math.round(value.x ?? 0)
      oyCss = Math.round(value.y ?? 0)
      if (
        typeof value.dpr === "number" &&
        Number.isFinite(value.dpr) &&
        value.dpr > 0
      )
        dpr = value.dpr
    } else {
      origin = false
    }
  } catch {
    origin = false
  }
  // Only an explicit WxH request resizes the viewport (metrics override);
  // a plain scaled capture uses the screenshot clip scale instead. The
  // override churn (set DSF -> shoot -> clear) could leave the window's
  // compositor surface frozen on a stale frame while the page kept
  // rendering — every later capture then showed old pixels.
  const resized = spec.width !== null && spec.height !== null
  let overrideLive = false
  try {
    await socket.call("Page.enable")
    const metrics = await socket.call("Page.getLayoutMetrics")
    const current = visualViewport(metrics)
    const scale = spec.scale
    if (scale < 1 || scale > SCALE_MAX)
      throw new Error(`capture scale must be 1..${SCALE_MAX} (got ${scale})`)
    const cssWidth = spec.width ?? current.width
    const cssHeight = spec.height ?? current.height
    if (resized) {
      await socket.call("Emulation.setDeviceMetricsOverride", {
        width: cssWidth,
        height: cssHeight,
        deviceScaleFactor: 1,
        mobile: false,
      })
      overrideLive = true
      await Bun.sleep(300)
    }
    const shotParams: Record<string, unknown> = {
      format: "png",
      fromSurface: true,
    }
    if (!resized) {
      // Document-anchored clip (#126): (0,0) captured blank surface on
      // a scrolled page; the visual viewport's page offset + size is
      // the visible frame at any scroll and zoom.
      shotParams.clip = scaledClip(metrics, scale)
    }
    const takeShot = async (): Promise<Buffer> => {
      const shot = (await socket.call(
        "Page.captureScreenshot",
        shotParams,
      )) as { data?: string }
      if (!shot.data) throw new Error("empty screenshot")
      return Buffer.from(shot.data, "base64")
    }
    // The pre-shot measurement: every drift the capture causes is judged
    // against this, never against a read taken after the first frame.
    const factsBefore = await readFacts()
    let bytes = await takeShot()
    let hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
    let recovered = false
    let reanchored = false
    // The first capture can flip Chromium's reported DIP space under
    // zoom+emulation (#126): if the clip computed from fresh metrics
    // moved, the shot just taken framed the old space — retake once.
    // But NOT when the capture merely wedged the emulation (#303): then the
    // fresh clip is narrower by the scrollbar the wedge inserted, the first
    // frame is the correct one, and a retake would replace it with the
    // shrunken layout. The wedge is recognised by its facts (scrollbar or
    // dpr moved), so the two causes can never be confused.
    let wedged = false
    // The viewport as the wedge left it (pre-restore) — what the note reports.
    let factsWedged: ViewportFacts = factsBefore
    if (!resized) {
      const fresh = scaledClip(
        await socket.call("Page.getLayoutMetrics").catch(() => metrics),
        scale,
      )
      const used = shotParams.clip as ScaledClip
      factsWedged = await readFacts()
      wedged = factsDrifted(factsBefore, factsWedged)
      if (clipShifted(used, fresh) && !wedged) {
        shotParams.clip = fresh
        bytes = await takeShot()
        hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
        reanchored = true
      }
    }
    // A byte-identical frame while the page animates is the frozen scaled
    // surface (#67): settle two animation frames and retake ONCE instead of
    // handing back pixels already known to be stale.
    if (shouldReshoot(previousHash, hash, await pageAnimating(socket))) {
      await evaluateValue(socket, FRAME_SETTLE_EXPRESSION).catch(() => null)
      const retry = await takeShot()
      const retryHash = new Bun.CryptoHasher("sha256")
        .update(retry)
        .digest("hex")
      if (retryHash !== hash) {
        bytes = retry
        hash = retryHash
        recovered = true
      }
    }
    await Bun.write(file, bytes)
    // Restore LAST (#303/#209). Every clipped capture from this fresh socket
    // wedges the recorder's emulation — classic scrollbar, shrunken layout,
    // dpr reset — and the state outlives this socket. So no shot may follow
    // the restore: it is the last thing this socket does with the page. The
    // recorder, on the socket that owns the override, clears and re-applies
    // the desired spec; an override set here would die with this socket and
    // take the recorder's along.
    let restore: RestoreOutcome = { state: "not-needed" }
    let factsAfter = await readFacts()
    if (wedged) {
      const nav = await loadNav()
      const specActive = devtoolsDir
        ? existsSync(join(devtoolsDir, "viewport.json"))
        : false
      if (nav && devtoolsDir && specActive) {
        const result = await nav.requestViewportRestore(devtoolsDir)
        if (result?.ok) {
          restore = { state: "restored", signature: result.signature }
          factsAfter = await readFacts()
        } else {
          restore = {
            state: "unverified",
            reason: result
              ? result.reason || "recorder refused"
              : "no recorder answered",
          }
        }
      } else {
        restore = {
          state: "unverified",
          reason: nav
            ? "no emulated viewport spec is active for this screen"
            : "viewport helpers unavailable",
        }
      }
    }
    // Screenshot-time facts (#303/#209) on the receipt: the clip that
    // framed the shot and the viewport as the page measures it, so a PNG's
    // width is never something to infer a scrollbar from. `viewport` is the
    // state the page is LEFT in; `before` is what the first frame saw.
    const receipt = captureReceipt({
      clip: resized ? null : (shotParams.clip as ScaledClip),
      before: factsBefore,
      wedged: factsWedged,
      after: factsAfter,
      restore,
    })
    console.log(receipt.line)
    for (const note of receipt.notes) console.error(note)
    const png = pngSize(bytes) ?? {
      width: cssWidth * scale,
      height: cssHeight * scale,
    }
    const transform = captureTransform({
      pngWidth: png.width,
      pngHeight: png.height,
      cssWidth,
      cssHeight,
      dpr,
      oxCss,
      oyCss,
    })
    await Bun.write(
      statePath,
      `${JSON.stringify({ ...transform, ts: Date.now(), origin, hash })}\n`,
    )
    const offsetText = origin
      ? `offset ${transform.ox},${transform.oy}`
      : "offset unknown"
    const factorText =
      Math.abs(transform.factor - transform.yFactor) < 0.01
        ? ratioText(transform.factor)
        : `x${ratioText(transform.factor)} y${ratioText(transform.yFactor)}`
    console.log(
      `capture ${png.width}x${png.height} live ${cssWidth}x${cssHeight} factor ${factorText} ${offsetText} dpr ${ratioText(transform.dpr)}`,
    )
    if (Math.abs(transform.dpr - 1) > 0.01)
      console.error(
        `note: browser zoom is ~${ratioText(transform.dpr)}x (dpr ${ratioText(transform.dpr)}): viewport CSS px are not live screen px. live = offset + css*${ratioText(transform.dpr)}; image = css*${ratioText(transform.factor)}. Convert with ob-vnc map / hit-image instead of assuming 1:1.`,
      )
    if (resized)
      console.error(
        "note: this capture resized the page viewport for the shot and restored it after; if you are measuring on-page FPS, capture again after waiting ~15 seconds",
      )
    if (reanchored)
      console.error(
        "note: the capture clip re-anchored after the first shot (the browser reported a shifted viewport space under zoom/emulation); this second frame is the correctly framed one",
      )
    if (recovered)
      console.error(
        "note: the first frame was stale (byte-identical while animating); retaken after an animation-frame settle — trust this second frame",
      )
    else if (previousHash && previousHash === hash) {
      if (await pageAnimating(socket))
        console.error(
          "warning: this capture is byte-identical to the previous one while the page is still animating (requestAnimationFrame is alive) — the screen compositor may be showing a stale frame. Do not trust these pixels: cross-check with ob-chrome eval / ob-page read, and if captures stay identical reload the tab (ob-chrome reload) or open a new tab.",
        )
      else
        console.error(
          "note: this capture is byte-identical to the previous capture on this screen",
        )
    }
  } finally {
    if (overrideLive) {
      // Never swallow a failed clear: a leftover override freezes the
      // viewport size and can strand the compositor on a stale surface.
      const cleared = await socket
        .call("Emulation.clearDeviceMetricsOverride")
        .then(() => true)
        .catch(() =>
          socket
            .call("Emulation.clearDeviceMetricsOverride")
            .then(() => true)
            .catch(() => false),
        )
      if (!cleared)
        console.error(
          "warning: could not clear the capture viewport override — the page viewport may stay resized; reload the tab (ob-chrome reload) if the layout looks wrong",
        )
      else await socket.call("Page.bringToFront").catch(() => undefined)
    }
    socket.close()
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "screenshot failed")
    process.exit(1)
  })
}
