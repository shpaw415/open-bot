import { isSensitiveField } from "./privacy"
import {
  findObnavElement,
  hasOpenProtectedModal,
  isElementVisible,
  isOccludedForProbe,
  isProtectedElement,
  OVERLAY_SELECTOR,
  resolveEffectiveScope,
  resolveScrollContainer,
} from "./probe"
import {
  type DashboardAction,
  type DashboardActionObservation,
  type DashboardChangeKind,
  type DashboardReason,
  isAllowedKey,
  normalizeDashboardActionObservation,
} from "./receipts"

export type RunActionOptions = {
  scopeRoot?: Element | Document
  scopeKey?: string
  pane?: "primary" | "secondary" | "auto"
  allowTopOverlay?: boolean
  localDeadline?: number
  beforeDispatch?: (el: Element) => Promise<void> | void
  isAborted?: () => boolean
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now()
}

function waitFrame(win: Window | null, ms = 16): Promise<void> {
  if (win && typeof win.requestAnimationFrame === "function") {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(ms, 40))
      win.requestAnimationFrame(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function norm(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim()
}

function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto =
    el.tagName === "TEXTAREA"
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value")
  if (descriptor?.set) {
    descriptor.set.call(el, value)
  } else {
    el.value = value
  }
}

function setNativeSelectValue(el: HTMLSelectElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLSelectElement.prototype,
    "value",
  )
  if (descriptor?.set) {
    descriptor.set.call(el, value)
  } else {
    el.value = value
  }
}

function overlaySignature(doc: Document): string {
  const win = doc.defaultView
  const nodes = Array.from(
    doc.querySelectorAll(
      'dialog[open], [aria-modal="true"], [role="alertdialog"], .MUI_Menu_Root, [role="listbox"], [role="menu"], .MUI_Drawer_Root',
    ),
  ).filter(
    (n) => !n.closest(OVERLAY_SELECTOR) && isElementVisible(n, win),
  )
  return nodes
    .map((n) => n.tagName + ":" + (n.getAttribute("role") || "") + ":" + (n.id || "") + ":" + n.childElementCount)
    .join("|")
}

function controlSignature(root: Element | Document): string {
  const parts: string[] = []
  let count = 0
  for (const el of Array.from(
    root.querySelectorAll(
      'input, textarea, select, button, [role="checkbox"], [role="switch"], [role="tab"], [aria-expanded], [aria-selected], [aria-checked], [aria-pressed]',
    ),
  )) {
    if (++count > 120) break
    const inp = el as HTMLInputElement
    const state =
      inp.type === "checkbox" || inp.type === "radio"
        ? String(inp.checked)
        : "value" in inp && !isSensitiveField(el)
          ? String(inp.value ?? "").slice(0, 32)
          : ""
    parts.push(
      el.tagName + ":" + (el.getAttribute("aria-expanded") || "") + ":" + (el.getAttribute("aria-selected") || "") + ":" + (el.getAttribute("aria-checked") || "") + ":" + (el.getAttribute("aria-pressed") || "") + ":" + state,
    )
  }
  return parts.join(";")
}

function textSignature(root: Element | Document): string {
  const target = (root instanceof Document ? root.body : root) as HTMLElement | null
  if (!target) return ""
  const visible = typeof target.innerText === "string" && target.innerText.length > 0
    ? target.innerText
    : target.textContent || ""
  return norm(visible).slice(0, 2048)
}

type Sample = {
  href: string
  overlays: string
  theme: string
  controls: string
  text: string
  targetAria: string
}

function takeSample(
  doc: Document,
  scopeRoot: Element | Document,
  el: Element | null,
): Sample {
  const win = doc.defaultView
  const targetAria =
    el && el.isConnected
      ? [
          el.getAttribute("aria-expanded") || "",
          el.getAttribute("aria-pressed") || "",
          el.getAttribute("aria-checked") || "",
          el.getAttribute("aria-selected") || "",
          el.getAttribute("disabled") ?? "",
          (el as HTMLInputElement).checked ? "1" : "0",
        ].join("|")
      : "disconnected"
  return {
    href: win?.location ? win.location.pathname + win.location.search + win.location.hash : "",
    overlays: overlaySignature(doc),
    theme: (doc.documentElement?.getAttribute("data-theme") || "") + "|" + (doc.documentElement?.className || ""),
    controls: controlSignature(scopeRoot),
    text: textSignature(scopeRoot),
    targetAria,
  }
}

function diffSamples(before: Sample, after: Sample): DashboardChangeKind[] {
  const changes: DashboardChangeKind[] = []
  if (before.href !== after.href) changes.push("navigation")
  if (before.overlays !== after.overlays) changes.push("overlay")
  if (before.theme !== after.theme) changes.push("root_theme")
  if (before.targetAria !== after.targetAria) changes.push("target_aria")
  if (before.controls !== after.controls) changes.push("control_state")
  if (before.text !== after.text) changes.push("content")
  return changes
}

export async function runDomAction(
  doc: Document,
  action: DashboardAction,
  options: RunActionOptions = {},
): Promise<DashboardActionObservation> {
  const win = doc.defaultView
  const baseScopeRoot = options.scopeRoot ?? doc
  const effective = resolveEffectiveScope(
    doc,
    options.scopeRoot,
    options.pane,
    options.allowTopOverlay !== false,
  )
  const scopeRoot = effective.scopeRoot
  const scopeKey = options.scopeKey ?? "default"
  const deadline = options.localDeadline ?? nowMs() + 6000
  const targetId = "targetId" in action ? action.targetId : undefined

  const refuse = (reason: DashboardReason): DashboardActionObservation =>
    normalizeDashboardActionObservation(
      {
        dispatch: "not_sent",
        verification: "not_attempted",
        changes: [],
        coverage: "bounded",
        reason,
      },
      action.kind,
      targetId,
    )

  if (options.isAborted?.() || nowMs() >= deadline) {
    return refuse("preflight_unavailable")
  }
  if (hasOpenProtectedModal(doc)) {
    return refuse("protected_surface")
  }

  // Scroll action
  if (action.kind === "scroll") {
    const container = resolveScrollContainer(scopeRoot, doc, action.selector)
    if (!container) return refuse("missing_target")
    if (isProtectedElement(container)) return refuse("protected_surface")
    const beforeTop = container.scrollTop
    const pages = Math.min(5, Math.max(0.25, Number(action.pages ?? 0.85)))
    const step = Math.max(120, container.clientHeight || win?.innerHeight || 600) * pages
    const delta = action.direction === "down" ? step : -step
    if (typeof container.scrollBy === "function") {
      container.scrollBy({ top: delta, behavior: "instant" as ScrollBehavior })
    } else {
      container.scrollTop = beforeTop + delta
    }
    await waitFrame(win, 20)
    const afterTop = container.scrollTop
    const moved = Math.abs(afterTop - beforeTop) > 1
    return normalizeDashboardActionObservation(
      {
        dispatch: "acknowledged",
        verification: moved ? "postcondition_met" : "inconclusive",
        changes: moved ? ["scroll"] : [],
        coverage: "bounded",
        ...(moved ? {} : { reason: "no_observed_change" }),
      },
      "scroll",
    )
  }

  // Key action
  if (action.kind === "key") {
    if (!isAllowedKey(action.key)) return refuse("invalid_request")
    const active = doc.activeElement
    if (isProtectedElement(active)) return refuse("protected_surface")
    if (
      active &&
      active !== doc.body &&
      active !== doc.documentElement &&
      scopeRoot instanceof Element &&
      !scopeRoot.contains(active)
    ) {
      return refuse("missing_target")
    }
    if (
      active &&
      isSensitiveField(active) &&
      action.key !== "Escape" &&
      action.key !== "Tab"
    ) {
      return refuse("sensitive_field")
    }
    const target: EventTarget =
      active && active !== doc.body && active !== doc.documentElement
        ? active
        : (scopeRoot instanceof Element ? scopeRoot : doc.body || win || doc)
    const before = takeSample(doc, scopeRoot, active)
    const keyVal = action.key === "Space" ? " " : action.key
    const init: KeyboardEventInit = {
      key: keyVal,
      code: action.key === "Space" ? "Space" : action.key,
      bubbles: true,
      cancelable: true,
    }
    target.dispatchEvent(new KeyboardEvent("keydown", init))
    target.dispatchEvent(new KeyboardEvent("keyup", init))
    if (action.key === "Escape" && win && target !== win) {
      win.dispatchEvent(new KeyboardEvent("keydown", init))
    }
    await waitFrame(win, 30)
    await waitFrame(win, 30)
    const after = takeSample(doc, scopeRoot, doc.activeElement)
    const changes = diffSamples(before, after)
    return normalizeDashboardActionObservation(
      {
        dispatch: "acknowledged",
        verification: changes.length > 0 ? "observed_change" : "inconclusive",
        changes,
        coverage: "bounded",
        ...(changes.length > 0 ? {} : { reason: "no_observed_change" }),
      },
      "key",
    )
  }

  // Target-bearing actions: click, type, select
  const el =
    findObnavElement(doc, action.targetId, scopeRoot, scopeKey) ??
    (scopeRoot !== baseScopeRoot
      ? findObnavElement(doc, action.targetId, baseScopeRoot, scopeKey)
      : null)

  if (!el || !el.isConnected) return refuse("missing_target")
  if (isProtectedElement(el)) return refuse("protected_surface")

  const htmlEl = el as HTMLElement
  const inputEl = el as HTMLInputElement
  const isMuiSelect =
    el.getAttribute("aria-haspopup") === "listbox" ||
    Boolean(el.closest(".MUI_Select_Root") && el.tagName === "INPUT")

  if (action.kind === "type" && isMuiSelect) {
    return refuse("unsupported_control")
  }
  if (
    inputEl.disabled ||
    (action.kind === "type" && inputEl.readOnly) ||
    el.getAttribute("aria-disabled") === "true" ||
    Boolean(el.closest("fieldset[disabled]"))
  ) {
    return refuse("disabled")
  }
  if (action.kind === "type" && isSensitiveField(el)) {
    return refuse("sensitive_field")
  }
  if (
    action.kind === "type" &&
    !el.matches('input:not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]')
  ) {
    return refuse("unsupported_control")
  }
  if (
    action.kind === "select" &&
    el.tagName !== "SELECT" &&
    !isMuiSelect &&
    el.getAttribute("role") !== "combobox"
  ) {
    return refuse("unsupported_control")
  }

  // Ensure offscreen targets found via --selector/--name are scrolled into view before occlusion check.
  if (typeof htmlEl.scrollIntoView === "function") {
    try {
      htmlEl.scrollIntoView({ block: "center", inline: "nearest" })
    } catch {}
  }
  if (isOccludedForProbe(el, doc)) return refuse("covered")

  if (options.beforeDispatch) {
    await options.beforeDispatch(el)
  }
  if (options.isAborted?.() || nowMs() >= deadline) {
    return refuse("preflight_unavailable")
  }
  if (hasOpenProtectedModal(doc)) return refuse("protected_surface")
  if (!el.isConnected) return refuse("target_changed")

  const sampleScope =
    scopeRoot instanceof Document
      ? (el.closest("#ob-main, #ob-main-2, main, dialog, [role=dialog]") ?? doc)
      : scopeRoot
  const before = takeSample(doc, sampleScope, el)

  // CLICK
  if (action.kind === "click") {
    try {
      htmlEl.focus?.()
    } catch {}
    htmlEl.click()
    await waitFrame(win, 25)
    await waitFrame(win, 40)
    // React SPA click-unmounts are valid! Still sample resilient scope + overlays + location.
    const after = takeSample(doc, sampleScope, el)
    const changes = diffSamples(before, after)
    if (!el.isConnected && changes.length === 0) {
      changes.push("content")
    }
    return normalizeDashboardActionObservation(
      {
        dispatch: "acknowledged",
        verification: changes.length > 0 ? "observed_change" : "inconclusive",
        changes,
        coverage: "bounded",
        ...(changes.length > 0 ? {} : { reason: "no_observed_change" }),
      },
      "click",
      action.targetId,
    )
  }

  // TYPE
  if (action.kind === "type") {
    try {
      htmlEl.focus?.()
    } catch {}
    if (el.getAttribute("contenteditable") === "true") {
      let usedExecCommand = false
      try {
        const sel = win?.getSelection?.()
        if (sel) {
          const range = doc.createRange()
          range.selectNodeContents(el)
          sel.removeAllRanges()
          sel.addRange(range)
        }
        if (typeof doc.execCommand === "function") {
          usedExecCommand =
            action.text === ""
              ? doc.execCommand("delete", false)
              : doc.execCommand("insertText", false, action.text)
        }
      } catch {
        usedExecCommand = false
      }
      if (!usedExecCommand) {
        el.textContent = action.text
        const ev =
          typeof InputEvent === "function"
            ? new InputEvent("input", { bubbles: true, cancelable: true })
            : new Event("input", { bubbles: true, cancelable: true })
        el.dispatchEvent(ev)
      }
      await waitFrame(win, 25)
      const actual = norm(htmlEl.innerText || el.textContent || "")
      const matched = actual === norm(action.text)
      return normalizeDashboardActionObservation(
        {
          dispatch: "acknowledged",
          verification: matched ? "postcondition_met" : "inconclusive",
          changes: matched ? ["control_state"] : diffSamples(before, takeSample(doc, sampleScope, el)),
          coverage: "bounded",
          ...(matched ? {} : { reason: "value_mismatch" }),
        },
        "type",
        action.targetId,
      )
    }

    const field = el as HTMLInputElement | HTMLTextAreaElement
    setNativeInputValue(field, action.text)
    try {
      field.setSelectionRange?.(action.text.length, action.text.length)
    } catch {}
    const inputEv =
      typeof InputEvent === "function"
        ? new InputEvent("input", { bubbles: true, cancelable: true })
        : new Event("input", { bubbles: true, cancelable: true })
    field.dispatchEvent(inputEv)
    field.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }))
    await waitFrame(win, 25)
    await waitFrame(win, 25)
    const actual = field.value
    const matched = actual === action.text
    return normalizeDashboardActionObservation(
      {
        dispatch: "acknowledged",
        verification: matched ? "postcondition_met" : "inconclusive",
        changes: matched
          ? ["control_state"]
          : diffSamples(before, takeSample(doc, sampleScope, el)),
        coverage: "bounded",
        ...(matched ? {} : { reason: "value_mismatch" }),
      },
      "type",
      action.targetId,
    )
  }

  // SELECT (native <select> OR MUI-Lite / ARIA combobox + portaled listbox)
  const want = norm(action.option)
  if (el.tagName === "SELECT") {
    const sel = el as HTMLSelectElement
    const opt = Array.from(sel.options).find(
      (o) =>
        norm(o.label) === want ||
        norm(o.textContent) === want ||
        norm(o.value) === want,
    )
    if (!opt) return refuse("missing_target")
    setNativeSelectValue(sel, opt.value)
    sel.dispatchEvent(new Event("input", { bubbles: true }))
    sel.dispatchEvent(new Event("change", { bubbles: true }))
    await waitFrame(win, 25)
    const matched = sel.value === opt.value
    return normalizeDashboardActionObservation(
      {
        dispatch: "acknowledged",
        verification: matched ? "postcondition_met" : "inconclusive",
        changes: matched ? ["control_state"] : [],
        coverage: "bounded",
        ...(matched ? {} : { reason: "value_mismatch" }),
      },
      "select",
      action.targetId,
    )
  }

  // Custom MUI-Lite Select / ARIA combobox
  const trigger =
    (el.closest(".MUI_Select_Input") as HTMLElement | null) ?? htmlEl
  trigger.click()
  const ctrlId =
    el.getAttribute("aria-controls") || el.getAttribute("aria-owns") || ""
  let optionEl: HTMLElement | null = null
  const openLimit = Math.min(deadline, nowMs() + 450)
  while (nowMs() < openLimit) {
    await waitFrame(win, 20)
    let popup: Element | null = ctrlId ? doc.getElementById(ctrlId) : null
    if (!popup || !isElementVisible(popup, win)) {
      const popups = Array.from(doc.querySelectorAll('.MUI_Menu_Root, [role="listbox"]'))
      popup = null
      for (let i = popups.length - 1; i >= 0; i -= 1) {
        const cand = popups[i]
        if (cand && isElementVisible(cand, win)) {
          popup = cand
          break
        }
      }
    }
    if (!popup) continue
    const options = Array.from(popup.querySelectorAll<HTMLElement>('[role="option"]'))
    optionEl =
      options.find(
        (item) =>
          isElementVisible(item, win) &&
          (norm(item.innerText || item.textContent) === want ||
            norm(item.getAttribute("e-value")) === want ||
            norm(item.getAttribute("data-value")) === want),
      ) ?? null
    if (optionEl) break
  }
  if (!optionEl) {
    return normalizeDashboardActionObservation(
      {
        dispatch: "acknowledged",
        verification: "inconclusive",
        changes: diffSamples(before, takeSample(doc, sampleScope, el)),
        coverage: "bounded",
        reason: "missing_target",
      },
      "select",
      action.targetId,
    )
  }
  optionEl.click()
  await waitFrame(win, 25)
  await waitFrame(win, 30)
  const after = takeSample(doc, sampleScope, el)
  const changes = diffSamples(before, after)
  const currentVal = norm((el as HTMLInputElement).value || el.textContent || "")
  const closed = el.getAttribute("aria-expanded") !== "true"
  const matched =
    closed && (currentVal === want || changes.includes("control_state") || changes.includes("content"))
  return normalizeDashboardActionObservation(
    {
      dispatch: "acknowledged",
      verification: matched
        ? "postcondition_met"
        : changes.length > 0
          ? "observed_change"
          : "inconclusive",
      changes: matched && changes.length === 0 ? ["control_state"] : changes,
      coverage: "bounded",
      ...(matched || changes.length > 0 ? {} : { reason: "value_mismatch" }),
    },
    "select",
    action.targetId,
  )
}
