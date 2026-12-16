import { names, pages } from "../../../packages/plugin-kit/src/tours"
import { api } from "./api"
import { dashboardMap } from '../../../packages/plugin-kit/src/tour-map'
import { matchesTourPage } from './tour-targets'

function visible(element: HTMLElement) {
  if (element.closest('#ob-main-2, .ob-tour, [data-tour-owner], iframe, [hidden], [inert], [aria-hidden="true"]')) return false
  let { top, left, bottom, right } = element.getBoundingClientRect()
  top = Math.max(0, top)
  left = Math.max(0, left)
  bottom = Math.min(window.innerHeight, bottom)
  right = Math.min(window.innerWidth, right)
  // A mounted target can still be outside its pane's scroll region.
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === "none" || style.opacity === "0" ||
      style.visibility === "hidden" || style.visibility === "collapse") return false
    if (node === element) continue
    if (style.overflowX && style.overflowX !== "visible") {
      const box = node.getBoundingClientRect()
      left = Math.max(left, box.left)
      right = Math.min(right, box.right)
    }
    if (style.overflowY && style.overflowY !== "visible") {
      const box = node.getBoundingClientRect()
      top = Math.max(top, box.top)
      bottom = Math.min(bottom, box.bottom)
    }
  }
  return right > left && bottom > top
}

function dashboardTargets(page: string) {
  const remaining = new Set(names)
  const targets: { name: string; disabled: boolean }[] = []
  for (const element of document.querySelectorAll<HTMLElement>("[data-ob-tour]")) {
    const name = element.dataset.obTour
    if (!name || !remaining.has(name) || !visible(element)) continue
    const control = dashboardMap.get(name)
    if (control && !control.global && !matchesTourPage(control)) continue
    // Job dialogs portal outside both panes. Don't attribute a secondary editor to the primary.
    if (name.startsWith("job.") && !element.closest("#ob-main") &&
      (page.split("?", 1)[0] !== "/automations" || document.getElementById("ob-main-2"))) continue
    targets.push({ name, disabled: element.matches(":disabled") || !!element.closest('[aria-disabled="true"]') })
    remaining.delete(name)
  }
  return targets
}

export function replyTourContext(properties: unknown, mobile: boolean, language: string) {
  if (!properties || typeof properties !== "object" || !("nonce" in properties)) return
  const { nonce } = properties
  if (typeof nonce !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(nonce)) return
  if (document.visibilityState !== "visible" || !document.hasFocus()) return

  const path = location.pathname
  const route = path === "/automations" && new URLSearchParams(location.search).get("job") === "new"
    ? "/automations?job=new" : path
  const page = pages.includes(route) ? route : null
  const body = {
    op: "context", nonce, page,
    layout: mobile ? "mobile" : "desktop",
    language: language === "en" ? "en" : "fr",
    targets: page ? dashboardTargets(page) : [],
  }
  void api("/api/tours", {
    method: "POST", credentials: "same-origin", referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(2_000), body: JSON.stringify(body),
  }).catch(() => {})
}
