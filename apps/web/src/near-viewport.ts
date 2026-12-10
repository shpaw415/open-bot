// Near-the-viewport tracking for media that loads lazily. An element is
// "near" when some part of it is within `NEAR_MARGIN_PX` of what the user
// can see: the viewport, and each scroll container on the way there
// (a chat log clips its content, so the viewport alone would only ever
// report what is already on screen and nothing would load ahead).
// Once near, an element stays near: scrolled-away media keeps its place.

export const NEAR_MARGIN_PX = 600
/**
 * A freshly mounted element is judged only once the frame has settled:
 * the view it lands in scrolls into place right after paint (a thread
 * opens on its newest message), and judging before that read the whole
 * thread as being on screen.
 */
export const SETTLE_MS = 80
/** Shape changes (a streaming reply mutates the page constantly) are looked at this often at most; a scroll is always looked at right away. */
export const SHAPE_SWEEP_MS = 120

export type Box = { top: number; bottom: number; left: number; right: number }

export function intersects(a: Box, b: Box): boolean {
  return (
    a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left
  )
}

function clip(box: Box, by: Box): Box | null {
  const top = Math.max(box.top, by.top)
  const bottom = Math.min(box.bottom, by.bottom)
  const left = Math.max(box.left, by.left)
  const right = Math.min(box.right, by.right)
  return bottom <= top || right <= left ? null : { top, bottom, left, right }
}

const pad = (box: Box, margin: number): Box => ({
  top: box.top - margin,
  bottom: box.bottom + margin,
  left: box.left - margin,
  right: box.right + margin,
})

/**
 * Whether some part of `target` lies within `margin` of what the user can
 * see. What the user sees is the viewport less every box around it that
 * merely hides overflow (`outer` clippers: the shell's layout boxes); that
 * region opens up by the margin. A scroll container on the way to the
 * target clips it, but opens up by the margin too — that is the distance
 * a scroll is about to cover. A box that hides overflow between the
 * target and its scroll container clips with no margin.
 */
export function isNear(
  target: Box,
  clippers: { box: Box; scroll: boolean; outer: boolean }[],
  viewport: Box,
  margin: number,
): boolean {
  if (target.bottom <= target.top || target.right <= target.left) return false
  let seen = viewport
  let box: Box | null = target
  for (const clipper of clippers) {
    if (clipper.scroll) {
      box = box && clip(box, pad(clipper.box, margin))
    } else if (clipper.outer) {
      const next = clip(seen, clipper.box)
      if (!next) return false
      seen = next
    } else box = box && clip(box, clipper.box)
    if (!box) return false
  }
  return Boolean(box && intersects(box, pad(seen, margin)))
}

type Clipper = { element: Element; scroll: boolean; outer: boolean }
type Watcher = {
  element: Element
  clippers: Clipper[]
  onNear: () => void
  judgeAt: number
}

const watchers = new Set<Watcher>()
let frame: number | null = null
let settle: ReturnType<typeof setTimeout> | null = null
let shape: ReturnType<typeof setTimeout> | null = null
let listening = false
let mutations: MutationObserver | null = null

function clippersOf(element: Element): Clipper[] {
  const out: Clipper[] = []
  let scrolled = false
  for (
    let node = element.parentElement;
    node && node !== document.documentElement && node !== document.body;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node)
    const scroll = /(auto|scroll)/.test(`${style.overflowY} ${style.overflowX}`)
    if (
      scroll ||
      style.overflowY !== "visible" ||
      style.overflowX !== "visible"
    ) {
      out.push({ element: node, scroll, outer: scrolled })
      if (scroll) scrolled = true
    }
  }
  return out
}

const boxOf = (element: Element): Box => {
  const rect = element.getBoundingClientRect()
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
  }
}

function sweep() {
  frame = null
  const viewport = {
    top: 0,
    bottom: window.innerHeight,
    left: 0,
    right: window.innerWidth,
  }
  const now = performance.now()
  for (const watcher of watchers) {
    if (!watcher.element.isConnected) {
      watchers.delete(watcher)
      continue
    }
    if (watcher.judgeAt > now) continue
    const seen = isNear(
      boxOf(watcher.element),
      watcher.clippers.map((clipper) => ({
        box: boxOf(clipper.element),
        scroll: clipper.scroll,
        outer: clipper.outer,
      })),
      viewport,
      NEAR_MARGIN_PX,
    )
    if (seen) {
      watchers.delete(watcher)
      watcher.onNear()
    }
  }
  if (watchers.size === 0) stopListening()
}

function schedule() {
  if (frame !== null) return
  frame = requestAnimationFrame(sweep)
}

function startListening() {
  if (listening) return
  listening = true
  document.addEventListener("scroll", schedule, {
    capture: true,
    passive: true,
  })
  window.addEventListener("resize", schedule)
  window.addEventListener("orientationchange", schedule)
  // Content that changes shape moves what waits below it into view with
  // no scroll event: a page of history landing, an image taking its size.
  if (typeof MutationObserver !== "undefined" && document.body) {
    mutations = new MutationObserver(() => {
      if (shape) return
      shape = setTimeout(() => {
        shape = null
        schedule()
      }, SHAPE_SWEEP_MS)
    })
    mutations.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
    })
  }
}

function stopListening() {
  listening = false
  document.removeEventListener("scroll", schedule, { capture: true })
  window.removeEventListener("resize", schedule)
  window.removeEventListener("orientationchange", schedule)
  mutations?.disconnect()
  mutations = null
  if (shape) clearTimeout(shape)
  shape = null
  if (settle) clearTimeout(settle)
  settle = null
  if (frame !== null) cancelAnimationFrame(frame)
  frame = null
}

/**
 * Calls `onNear` once the element is within view's reach, then stops.
 * Returns what cancels the watch.
 */
export function watchNear(element: Element, onNear: () => void): () => void {
  const judgeAt = performance.now() + SETTLE_MS
  const watcher = { element, clippers: clippersOf(element), onNear, judgeAt }
  watchers.add(watcher)
  startListening()
  schedule()
  if (!settle)
    settle = setTimeout(() => {
      settle = null
      schedule()
    }, SETTLE_MS + 8)
  return () => {
    watchers.delete(watcher)
    if (watchers.size === 0) stopListening()
  }
}
