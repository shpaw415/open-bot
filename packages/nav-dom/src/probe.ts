import {
  isSensitiveField,
  redactDashboardReceipt,
  SENSITIVE_MASK,
} from "./privacy"
import type { DashboardPageElement, DashboardPageView } from "./receipts"

export const PROTECTED_SELECTOR = '[data-ob-ui-protected="true"]'
export const OVERLAY_SELECTOR = '[data-ob-ui-overlay="true"]'
export const TOUR_SELECTOR = ".ob-tour"

const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input",
  "textarea",
  "select",
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[aria-haspopup="listbox"]',
  '[contenteditable="true"]',
].join(", ")

const CHROME_SELECTOR =
  'nav, header, aside, footer, [role="navigation"], [role="banner"], [role="contentinfo"]'

const ENTRY_SELECTOR =
  'textarea, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), [role="textbox"], [role="searchbox"]'

type ObnavFingerprint = {
  k: string
  n: number
  scopeKey: string
  routeEpoch: number
}

type ObnavBag = {
  map: WeakMap<Element, string>
  n: number
  fp: Record<string, ObnavFingerprint>
  routeEpoch: number
}

declare global {
  interface Window {
    __obnavDom?: ObnavBag
  }
}

function getBag(win: Window | null | undefined): ObnavBag {
  const host = (win ?? globalThis) as unknown as { __obnavDom?: ObnavBag }
  if (!host.__obnavDom) {
    host.__obnavDom = {
      map: new WeakMap(),
      n: 1,
      fp: Object.create(null),
      routeEpoch: 1,
    }
  }
  return host.__obnavDom
}

export function bumpRouteEpoch(win?: Window | null): number {
  const bag = getBag(win ?? (typeof window !== "undefined" ? window : null))
  bag.routeEpoch += 1
  bag.fp = Object.create(null)
  return bag.routeEpoch
}

export function currentRouteEpoch(win?: Window | null): number {
  return getBag(win ?? (typeof window !== "undefined" ? window : null)).routeEpoch
}

export function isElementVisible(el: Element, win?: Window | null): boolean {
  if (!el.isConnected) return false
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  const view = win ?? el.ownerDocument?.defaultView
  if (!view) return true
  const style = view.getComputedStyle(el)
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.visibility === "collapse" ||
    style.opacity === "0"
  ) {
    return false
  }
  const rect = el.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) {
    // Allow happy-dom (zeroed layout) only when not explicitly display:none
    const isZeroEnv =
      typeof view.innerWidth === "number" &&
      view.innerWidth > 0 &&
      el.ownerDocument.body?.getBoundingClientRect().width === 0
    if (!isZeroEnv) return false
  }
  return true
}

export function isProtectedElement(el: Element | null): boolean {
  if (!el) return false
  return Boolean(el.closest(PROTECTED_SELECTOR))
}

export function hasOpenProtectedModal(doc: Document): boolean {
  const win = doc.defaultView
  const candidates = doc.querySelectorAll(
    PROTECTED_SELECTOR + ', dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]',
  )
  for (const cand of Array.from(candidates)) {
    if (cand.classList.contains("ob-uc-activity")) continue
    const isModal =
      (cand.tagName === "DIALOG" && cand.hasAttribute("open")) ||
      cand.getAttribute("aria-modal") === "true" ||
      cand.getAttribute("role") === "dialog" ||
      cand.getAttribute("role") === "alertdialog"
    if (!isModal) continue
    const isProtected =
      cand.matches(PROTECTED_SELECTOR) ||
      Boolean(cand.closest(PROTECTED_SELECTOR)) ||
      Boolean(cand.querySelector(PROTECTED_SELECTOR))
    if (!isProtected) continue
    if (isElementVisible(cand, win)) return true
  }
  return false
}

export type OverlayInfo = {
  element: Element
  surface: "modal" | "menu" | "drawer"
}

export function findTopOverlay(doc: Document): OverlayInfo | null {
  const win = doc.defaultView
  const selectors =
    'dialog[open], [aria-modal="true"], [role="alertdialog"], .MUI_Menu_Root, [role="listbox"], [role="menu"], .MUI_Drawer_Root'
  let top: OverlayInfo | null = null
  for (const cand of Array.from(doc.querySelectorAll(selectors))) {
    if (
      cand.closest(PROTECTED_SELECTOR) ||
      cand.closest(OVERLAY_SELECTOR) ||
      cand.closest(TOUR_SELECTOR)
    ) {
      continue
    }
    if (!isElementVisible(cand, win)) continue
    const surface: OverlayInfo["surface"] =
      cand.matches(".MUI_Menu_Root, [role=listbox], [role=menu]")
        ? "menu"
        : cand.matches(".MUI_Drawer_Root")
          ? "drawer"
          : "modal"
    top = { element: cand, surface }
  }
  return top
}

export function resolveScrollContainer(
  scopeRoot: Element | Document,
  doc: Document,
  explicitSelector?: string,
): Element | null {
  const win = doc.defaultView
  const container: ParentNode = scopeRoot
  if (explicitSelector) {
    try {
      const explicit = container.querySelector(explicitSelector)
      if (explicit && !isProtectedElement(explicit)) return explicit
    } catch {
      return null
    }
  }
  const isScrollable = (el: Element): boolean => {
    if (isProtectedElement(el) || !isElementVisible(el, win)) return false
    if (el.scrollHeight <= el.clientHeight + 2) return false
    const overflowY = win?.getComputedStyle(el).overflowY ?? ""
    return (
      overflowY === "auto" ||
      overflowY === "scroll" ||
      overflowY === "overlay" ||
      el.classList.contains("ob-scroll")
    )
  }
  if (scopeRoot instanceof Element && isScrollable(scopeRoot)) {
    return scopeRoot
  }
  for (const preferred of [
    ".MUI_Dialog_Content_Root",
    ".MUI_Menu_Root",
    '[role="listbox"]',
    ".ob-scroll",
  ]) {
    const found = container.querySelector(preferred)
    if (found && isScrollable(found)) return found
  }
  let best: Element | null = null
  let bestArea = 0
  let checked = 0
  for (const cand of Array.from(container.querySelectorAll("div, main, section, ul, ol"))) {
    if (++checked > 300) break
    if (!isScrollable(cand)) continue
    const rect = cand.getBoundingClientRect()
    const area = Math.max(1, rect.width * rect.height)
    if (area > bestArea) {
      bestArea = area
      best = cand
    }
  }
  if (best) return best
  if (scopeRoot instanceof Element) return scopeRoot
  return doc.scrollingElement ?? doc.documentElement
}

function normText(value: string | null | undefined, limit = 120): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, limit)
}

export function elementFingerprint(el: Element): string {
  const tag = el.tagName.toLowerCase()
  const role = el.getAttribute("role") || ""
  const name = el.getAttribute("name") || ""
  const type = el.getAttribute("type") || ""
  const aria = normText(el.getAttribute("aria-label"), 40)
  const tour = el.getAttribute("data-ob-tour") || ""
  const text = normText(
    (el as HTMLElement).innerText || el.textContent || "",
    40,
  )
  return tag + "|" + role + "|" + type + "|" + name + "|" + tour + "|" + (aria || text)
}

function queryAllWithShadow(root: ParentNode, selector: string, maxNodes = 4000): Element[] {
  const out: Element[] = []
  const stack: ParentNode[] = [root]
  let visited = 0
  while (stack.length > 0 && out.length < maxNodes) {
    const current = stack.pop()!
    for (const el of Array.from(current.querySelectorAll(selector))) {
      out.push(el)
      if (out.length >= maxNodes) break
    }
    for (const node of Array.from(current.querySelectorAll("*"))) {
      if (++visited > maxNodes * 2) break
      const sr = (node as HTMLElement).shadowRoot
      if (sr && sr.mode === "open") stack.push(sr)
    }
  }
  return out
}

export function resolveEffectiveScope(
  doc: Document,
  requestedRoot?: Element | Document | null,
  pane?: "primary" | "secondary" | "auto",
  allowTopOverlay = true,
  defaultSurface: DashboardPageView["surface"] = "pane",
): {
  scopeRoot: Element | Document
  surface: DashboardPageView["surface"]
  overlayOpen: boolean
} {
  let scopeRoot: Element | Document = requestedRoot ?? doc
  let surface: DashboardPageView["surface"] = defaultSurface
  const topOverlay = findTopOverlay(doc)
  const overlayOpen = Boolean(topOverlay)
  if (
    allowTopOverlay &&
    topOverlay &&
    (!requestedRoot || requestedRoot === doc || pane === "auto")
  ) {
    scopeRoot = topOverlay.element
    surface = topOverlay.surface
  }
  return { scopeRoot, surface, overlayOpen }
}

export function findObnavElement(
  doc: Document,
  targetId: string,
  scopeRoot: Element | Document = doc,
  scopeKey = "default",
): Element | null {
  if (!targetId || !/^n\d+$/.test(targetId)) return null
  const bag = getBag(doc.defaultView)
  const fp = bag.fp[targetId]
  if (!fp || fp.scopeKey !== scopeKey || fp.routeEpoch !== bag.routeEpoch) {
    return null
  }
  const direct = queryAllWithShadow(
    scopeRoot,
    '[data-obnav="' + targetId + '"]',
    8,
  ).find((el) => !isProtectedElement(el) && !el.closest(OVERLAY_SELECTOR))
  if (direct && direct.isConnected) return direct
  let seen = 0
  for (const cand of queryAllWithShadow(scopeRoot, INTERACTIVE_SELECTOR, 2000)) {
    if (isProtectedElement(cand) || cand.closest(OVERLAY_SELECTOR)) continue
    if (elementFingerprint(cand) === fp.k) {
      if (seen === fp.n) return cand
      seen += 1
    }
  }
  return null
}

function isMuiSelectInput(el: Element): boolean {
  return (
    el.getAttribute("aria-haspopup") === "listbox" ||
    Boolean(el.closest(".MUI_Select_Root") && el.tagName === "INPUT")
  )
}

function elementRole(el: Element): string {
  if (isMuiSelectInput(el)) return "combobox"
  const explicit = el.getAttribute("role")
  if (explicit) return explicit
  const tag = el.tagName.toLowerCase()
  if (tag === "a") return "link"
  if (tag === "button") return "button"
  if (tag === "textarea") return "textbox"
  if (tag === "select") return "combobox"
  if (tag === "input") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase()
    if (type === "checkbox") return "checkbox"
    if (type === "radio") return "radio"
    if (type === "submit" || type === "button" || type === "reset") return "button"
    if (type === "search") return "searchbox"
    return "textbox"
  }
  if (el.getAttribute("contenteditable") === "true") return "textbox"
  return tag
}

function elementLabel(el: Element, doc: Document): string {
  const aria = el.getAttribute("aria-label")
  if (aria?.trim()) return normText(aria)
  const labelledBy = el.getAttribute("aria-labelledby")
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => (id ? doc.getElementById(id)?.textContent || "" : ""))
      .filter(Boolean)
    if (parts.length) return normText(parts.join(" "))
  }
  const input = el as HTMLInputElement
  if ("labels" in input && input.labels && input.labels.length > 0) {
    const txt = Array.from(input.labels)
      .map((l) => l.textContent || "")
      .join(" ")
    if (txt.trim()) return normText(txt)
  }
  const muiSelect = el.closest(".MUI_Select_Root")
  if (muiSelect) {
    const lbl = muiSelect.querySelector("label, .MUI_InputLabel_Root")
    if (lbl?.textContent?.trim()) return normText(lbl.textContent)
  }
  const placeholder = el.getAttribute("placeholder")
  if (placeholder?.trim()) return normText(placeholder)
  const title = el.getAttribute("title")
  if (title?.trim()) return normText(title)
  const text = normText((el as HTMLElement).innerText || el.textContent || "")
  if (text) return text
  return normText(el.getAttribute("name") || el.getAttribute("id") || el.tagName.toLowerCase())
}

function elementValue(el: Element, sensitive: boolean): string {
  if (el.tagName === "SELECT") {
    const sel = el as HTMLSelectElement
    const opt = sel.selectedOptions?.[0]
    return normText(opt?.label || opt?.textContent || sel.value || "", 200)
  }
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    const inp = el as HTMLInputElement
    if (inp.type === "checkbox" || inp.type === "radio") {
      return inp.checked ? "checked" : "unchecked"
    }
    const raw = inp.value ?? ""
    if (sensitive) return raw ? SENSITIVE_MASK : ""
    return normText(raw, 200)
  }
  if (el.getAttribute("contenteditable") === "true") {
    const raw = (el as HTMLElement).innerText || el.textContent || ""
    return sensitive ? (raw ? SENSITIVE_MASK : "") : normText(raw, 200)
  }
  return ""
}

function visibleOptionsFor(el: Element, doc: Document): string[] | undefined {
  if (el.tagName === "SELECT") {
    return Array.from((el as HTMLSelectElement).options)
      .slice(0, 32)
      .map((opt) => normText(opt.label || opt.textContent || opt.value, 80))
      .filter(Boolean)
  }
  const ctrl = el.getAttribute("aria-controls") || el.getAttribute("aria-owns") || ""
  if (!ctrl) return undefined
  const popup = doc.getElementById(ctrl)
  if (!popup || !isElementVisible(popup, doc.defaultView)) return undefined
  const opts = Array.from(popup.querySelectorAll('[role="option"]'))
    .filter((o) => isElementVisible(o, doc.defaultView))
    .slice(0, 32)
    .map((o) => normText((o as HTMLElement).innerText || o.textContent || "", 80))
    .filter(Boolean)
  return opts.length ? opts : undefined
}

function resolveTourId(el: Element): string | undefined {
  const own = el.getAttribute("data-ob-tour")
  if (own && own !== "page") return own
  const ancestor = el.closest("[data-ob-tour]")?.getAttribute("data-ob-tour")
  if (ancestor && ancestor !== "page") return ancestor
  return undefined
}

export function isOccludedForProbe(el: Element, doc: Document): boolean {
  const rect = el.getBoundingClientRect()
  if (rect.width < 2 || rect.height < 2) return false
  if (typeof doc.elementFromPoint !== "function") return false
  const cx = rect.left + rect.width / 2
  const cy = rect.top + rect.height / 2
  const win = doc.defaultView
  if (win && (cx < 0 || cy < 0 || cx > win.innerWidth || cy > win.innerHeight)) {
    return false
  }
  const hit = doc.elementFromPoint(cx, cy)
  if (!hit) return false
  if (hit === el || el.contains(hit) || hit.contains(el)) return false
  if (hit.closest(OVERLAY_SELECTOR)) return false
  // Allow MUI-Lite decorative aria-hidden siblings inside the same control wrapper.
  const sharedControl = el.closest(
    "label, .MUI_Checkbox_root, .MUI_Switch_Wrapper, .MUI_Select_Input, .MUI_Select_Root",
  )
  if (sharedControl && sharedControl.contains(hit)) return false
  return true
}

function collectSafeText(scopeRoot: Element | Document, maxChars = 2500): string {
  const root = scopeRoot instanceof Document ? scopeRoot.body : scopeRoot
  if (!root) return ""
  const doc = root.ownerDocument
  const win = doc?.defaultView
  const parts: string[] = []
  let len = 0
  const walk = (node: Node) => {
    if (len >= maxChars) return
    if (node.nodeType === 3) {
      const t = (node.nodeValue || "").replace(/\s+/g, " ").trim()
      if (t) {
        parts.push(t)
        len += t.length + 1
      }
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    if (
      el.tagName === "SCRIPT" ||
      el.tagName === "STYLE" ||
      el.tagName === "NOSCRIPT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "OPTION" ||
      el.matches(PROTECTED_SELECTOR) ||
      el.matches(OVERLAY_SELECTOR) ||
      el.matches(TOUR_SELECTOR) ||
      el.matches("[data-ob-secret], [data-ob-ui-sensitive]") ||
      el.hasAttribute("hidden") ||
      el.hasAttribute("inert") ||
      el.getAttribute("aria-hidden") === "true" ||
      isSensitiveField(el)
    ) {
      return
    }
    if (win) {
      const st = win.getComputedStyle(el)
      if (
        st.display === "none" ||
        st.visibility === "hidden" ||
        st.visibility === "collapse" ||
        st.opacity === "0"
      ) {
        return
      }
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child)
      if (len >= maxChars) break
    }
  }
  walk(root)
  return parts.join(" ").slice(0, maxChars)
}

export type ProbeOptions = {
  scopeRoot?: Element | Document
  scopeKey?: string
  pane?: "primary" | "secondary" | "auto"
  allowTopOverlay?: boolean
  surface?: DashboardPageView["surface"]
  selector?: string | null
  name?: string | null
  includeText?: boolean
  maxElements?: number
  includeRects?: boolean
}

export function probeDocument(
  doc: Document,
  options: ProbeOptions = {},
): DashboardPageView {
  const win = doc.defaultView
  const maxElements = Math.min(24, Math.max(1, options.maxElements ?? 24))
  const scopeKey = options.scopeKey ?? options.pane ?? "default"
  const resolved = resolveEffectiveScope(
    doc,
    options.scopeRoot,
    options.pane,
    options.allowTopOverlay !== false,
    options.surface ?? "pane",
  )
  const scopeRoot = resolved.scopeRoot
  const surface = resolved.surface
  const overlayOpen = resolved.overlayOpen

  const bag = getBag(win)
  const fpCounts: Record<string, number> = Object.create(null)
  const filterSelector = options.selector?.trim() || null
  const filterName = options.name?.trim().toLowerCase() || null
  const isFiltered = Boolean(filterSelector || filterName)

  // Compute canonical fingerprint indices over all interactive nodes in scope so filtered
  // probes (--selector / --name) remain consistent with findObnavElement's fallback scan.
  const canonicalFpIndex = new WeakMap<Element, { k: string; n: number }>()
  if (isFiltered) {
    const allInteractive = queryAllWithShadow(scopeRoot, INTERACTIVE_SELECTOR, 2000)
    const allCounts: Record<string, number> = Object.create(null)
    for (const node of allInteractive) {
      if (isProtectedElement(node) || node.closest(OVERLAY_SELECTOR)) continue
      const k = elementFingerprint(node)
      const n = allCounts[k] ?? 0
      allCounts[k] = n + 1
      canonicalFpIndex.set(node, { k, n })
    }
  }

  let candidates: Element[] = []
  try {
    candidates = queryAllWithShadow(
      scopeRoot,
      filterSelector || INTERACTIVE_SELECTOR,
      4000,
    )
  } catch {
    candidates = []
  }

  const vpW = win?.innerWidth ?? 0
  const vpH = win?.innerHeight ?? 0
  const tiers: DashboardPageElement[][] = [[], [], [], []]
  let totalMatches = 0

  for (const el of candidates) {
    if (
      isProtectedElement(el) ||
      el.closest(OVERLAY_SELECTOR) ||
      el.closest(TOUR_SELECTOR)
    ) {
      continue
    }
    if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "hidden") {
      continue
    }
    if (!isElementVisible(el, win)) continue

    const rect = el.getBoundingClientRect()
    const hasLayout = rect.width > 0 && rect.height > 0 && vpW > 0 && vpH > 0
    const offscreen =
      hasLayout &&
      (rect.bottom < 0 || rect.top > vpH || rect.right < 0 || rect.left > vpW)

    if (offscreen && !isFiltered) continue

    const label = elementLabel(el, doc)
    if (filterName && !label.toLowerCase().includes(filterName)) continue

    totalMatches += 1
    let id = bag.map.get(el)
    if (!id) {
      id = "n" + bag.n
      bag.n += 1
      bag.map.set(el, id)
    }
    if (el.getAttribute("data-obnav") !== id) {
      el.setAttribute("data-obnav", id)
    }
    const canon = canonicalFpIndex.get(el)
    const fpKey = canon ? canon.k : elementFingerprint(el)
    const fpNth = canon ? canon.n : (fpCounts[fpKey] ?? 0)
    if (!canon) fpCounts[fpKey] = fpNth + 1
    bag.fp[id] = { k: fpKey, n: fpNth, scopeKey, routeEpoch: bag.routeEpoch }

    const sensitive = isSensitiveField(el)
    const role = elementRole(el)
    const editable =
      (el.matches(ENTRY_SELECTOR) && !isMuiSelectInput(el)) ||
      role === "textbox" ||
      role === "searchbox"
    const disabled =
      (el as HTMLButtonElement).disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      Boolean(el.closest("fieldset[disabled]"))
    const actionable = !disabled && !isOccludedForProbe(el, doc)
    const expandedAttr = el.getAttribute("aria-expanded")
    const optionsList = visibleOptionsFor(el, doc)
    const tourId = resolveTourId(el)

    const item: DashboardPageElement = {
      id,
      role,
      label,
      value: elementValue(el, sensitive),
      editable,
      actionable,
      ...(sensitive ? { sensitive: true } : {}),
      ...(expandedAttr === "true" || expandedAttr === "false"
        ? { expanded: expandedAttr === "true" }
        : {}),
      ...(offscreen ? { offscreen: true } : {}),
      ...(tourId ? { tourId } : {}),
      ...(optionsList ? { options: optionsList } : {}),
      ...(options.includeRects
        ? {
            rect: [
              Math.round(rect.left),
              Math.round(rect.top),
              Math.round(rect.width),
              Math.round(rect.height),
            ],
          }
        : {}),
    }

    const tier =
      surface !== "pane"
        ? 0
        : editable || role === "combobox"
          ? 1
          : el.closest(CHROME_SELECTOR)
            ? 3
            : 2
    tiers[tier].push(item)
  }

  const elements: DashboardPageElement[] = []
  for (const tier of tiers) {
    for (const item of tier) {
      if (elements.length >= maxElements) break
      elements.push(item)
    }
    if (elements.length >= maxElements) break
  }

  const scrollEl = resolveScrollContainer(scopeRoot, doc)
  const scrollY = Math.round(scrollEl?.scrollTop ?? 0)
  const pageHeight = Math.round(scrollEl?.scrollHeight ?? vpH)
  const clientHeight = Math.round(scrollEl?.clientHeight ?? vpH)
  const canScrollUp = scrollY > 2
  const canScrollDown = pageHeight - (scrollY + clientHeight) > 2

  return redactDashboardReceipt({
    url: win?.location?.href || "",
    title: doc.title || "",
    text: options.includeText === false ? "" : collectSafeText(scopeRoot),
    surface,
    ...(overlayOpen ? { overlayOpen: true } : {}),
    viewport: { width: vpW, height: vpH },
    scrollY,
    pageHeight,
    canScrollDown,
    canScrollUp,
    elementsTruncated: totalMatches > elements.length,
    ...(isFiltered ? { totalMatches } : {}),
    elements,
  })
}
