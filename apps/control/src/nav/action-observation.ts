export type BrowserAction =
  | { kind: "click"; targetId: string }
  | { kind: "type"; targetId: string; text: string }

const CHANGE_KINDS = [
  "target_aria",
  "control_state",
  "root_theme",
  "image_source",
  "content",
  "navigation",
  "dialog",
] as const
type ChangeKind = (typeof CHANGE_KINDS)[number]
const REASONS = [
  "missing_target",
  "disabled",
  "covered",
  "unsupported_control",
  "sensitive_field",
  "value_reverted",
  "value_mismatch",
  "no_observed_change",
  "observation_unavailable",
  "preflight_unavailable",
  "held",
  "binding_changed",
  "browser_dialog_pending",
] as const
type Reason = (typeof REASONS)[number]
export type ActionObservation = {
  kind: BrowserAction["kind"]
  targetId: string
  dispatch: "not_sent" | "acknowledged" | "unknown"
  verification:
    | "observed_change"
    | "postcondition_met"
    | "inconclusive"
    | "not_attempted"
  changes: ChangeKind[]
  coverage: "bounded" | "partial" | "unavailable"
  reason?: Reason
  nextAction: "none" | "inspect" | "refresh_targets" | "resolve_dialog"
}

export function unobservedAction(
  action: BrowserAction,
  notSent = false,
  reason: Reason = "observation_unavailable",
): ActionObservation {
  return {
    kind: action.kind,
    targetId: action.targetId,
    dispatch: notSent ? "not_sent" : "unknown",
    verification: notSent ? "not_attempted" : "inconclusive",
    changes: [],
    coverage: "unavailable",
    reason,
    nextAction:
      reason === "browser_dialog_pending"
        ? "resolve_dialog"
        : reason === "missing_target"
          ? "refresh_targets"
          : "inspect",
  }
}

// Treat page-world replies as data. Never spread sampled state or exception text
// into a receipt, even if a page replaces the generated script's return value.
export function normalizeActionObservation(
  raw: unknown,
  action: BrowserAction,
): ActionObservation {
  const fallback = unobservedAction(action)
  if (!raw || typeof raw !== "object") return fallback
  const row = raw as Record<string, unknown>
  if (
    !(["not_sent", "acknowledged", "unknown"] as unknown[]).includes(
      row.dispatch,
    ) ||
    !(
      [
        "observed_change",
        "postcondition_met",
        "inconclusive",
        "not_attempted",
      ] as unknown[]
    ).includes(row.verification) ||
    !(["bounded", "partial", "unavailable"] as unknown[]).includes(row.coverage)
  )
    return fallback
  const dispatch = row.dispatch as ActionObservation["dispatch"]
  const verification = row.verification as ActionObservation["verification"]
  if (
    (dispatch === "not_sent") !== (verification === "not_attempted") ||
    (dispatch === "unknown" && verification !== "inconclusive") ||
    (verification === "postcondition_met" && action.kind !== "type")
  )
    return fallback
  const changes = CHANGE_KINDS.filter(
    (kind) => Array.isArray(row.changes) && row.changes.includes(kind),
  )
  if (verification === "observed_change" && !changes.length) return fallback
  if (
    row.coverage === "unavailable" &&
    (verification === "observed_change" || verification === "postcondition_met")
  )
    return fallback
  const reason = REASONS.find((value) => value === row.reason)
  return {
    kind: action.kind,
    targetId: action.targetId,
    dispatch,
    verification,
    changes,
    coverage: row.coverage as ActionObservation["coverage"],
    ...(reason ? { reason } : {}),
    nextAction:
      verification === "observed_change" || verification === "postcondition_met"
        ? "none"
        : reason === "browser_dialog_pending"
          ? "resolve_dialog"
          : reason === "missing_target"
            ? "refresh_targets"
            : "inspect",
  }
}

export function actionExitCode(action: ActionObservation): 0 | 1 | 2 {
  return action.verification === "observed_change" ||
    action.verification === "postcondition_met"
    ? 0
    : action.dispatch === "not_sent"
      ? 1
      : 2
}

export async function executeBrowserAction(
  action: BrowserAction,
  issueOnce: () => Promise<unknown>,
  preflightFailed: () => boolean = () => false,
) {
  try {
    return normalizeActionObservation(await issueOnce(), action)
  } catch {
    const notSent = preflightFailed()
    return unobservedAction(
      action,
      notSent,
      notSent ? "preflight_unavailable" : "observation_unavailable",
    )
  }
}

// Serialized into the renderer by actionObservationScript. All samples stay in
// this invocation. Only allowlisted change categories cross the CDP boundary.
async function rendererAction(
  action: BrowserAction,
  find: () => Element | null,
  sensitive: (el: Element) => boolean,
  expiresAt: number,
): Promise<ActionObservation> {
  const out: ActionObservation = {
    kind: action.kind,
    targetId: action.targetId,
    dispatch: "not_sent",
    verification: "not_attempted",
    changes: [],
    coverage: "bounded",
    nextAction: "inspect",
  }
  const refuse = (reason: Reason) => {
    out.reason = reason
    if (reason === "missing_target") out.nextAction = "refresh_targets"
    return out
  }
  try {
    if (Date.now() >= expiresAt) return refuse("preflight_unavailable")
    const el = find() as HTMLInputElement | HTMLTextAreaElement | null
    if (!el || !el.isConnected) return refuse("missing_target")
    if (
      el.disabled ||
      (action.kind === "type" && el.readOnly) ||
      el.getAttribute("aria-disabled") === "true" ||
      el.closest("fieldset[disabled]")
    )
      return refuse("disabled")
    if (action.kind === "type" && sensitive(el))
      return refuse("sensitive_field")
    if (
      action.kind === "type" &&
      !el.matches("input:not([type=file]),textarea,select")
    )
      return refuse("unsupported_control")
    const doc = el.ownerDocument
    const rect = el.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) return refuse("covered")
    const center = doc.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    )
    if (!center) return refuse("covered")
    const hosts: Node[] = []
    let ancestor: Node | null = el
    while (ancestor) {
      hosts.push(ancestor)
      ancestor = (ancestor.getRootNode() as ShadowRoot).host ?? null
    }
    if (
      center &&
      center !== el &&
      !el.contains(center) &&
      !center.contains(el) &&
      !hosts.includes(center)
    )
      return refuse("covered")
    const scope =
      el.closest(
        "form,fieldset,[role=group],[role=region],section,article,main,.leaflet-container,[data-obnav-scope]",
      ) ??
      (el.parentElement && el.parentElement !== doc.body
        ? el.parentElement
        : el)
    const controlled = (el.getAttribute("aria-controls") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 4)
      .map((id) => doc.getElementById(id))
      .filter((node): node is HTMLElement => !!node)
    const bounded = (value: unknown, limit = 512) => {
      const text = String(value ?? "")
      if (text.length > limit) out.coverage = "partial"
      return text.slice(0, limit)
    }
    const sample = () => {
      let remaining = 512
      let chars = 8192
      const controls: unknown[] = []
      const images: unknown[] = []
      const text: string[] = []
      let dialogs = 0
      const stack: Node[] = [scope, ...controlled]
      const seen = new Set<Node>()
      while (stack.length && remaining-- > 0) {
        const node = stack.pop()
        if (!node) break
        if (seen.has(node)) continue
        seen.add(node)
        if (node.nodeType === 3) {
          const value = node.nodeValue ?? ""
          if (chars <= 0) {
            out.coverage = "partial"
            continue
          }
          text.push(value.slice(0, chars))
          chars -= value.length
          if (chars < 0) out.coverage = "partial"
          continue
        }
        if (node.nodeType === 1) {
          const item = node as HTMLInputElement
          if (
            item.matches(
              "script,style,noscript,template,[hidden],[aria-hidden=true],time,[aria-live]",
            )
          )
            continue
          const style = doc.defaultView?.getComputedStyle(item)
          if (style?.display === "none" || style?.visibility === "hidden")
            continue
          if (
            item.matches('dialog[open],[aria-modal="true"],[role=alertdialog]')
          )
            dialogs++
          if (item.matches("input,textarea,select")) {
            if (controls.length < 128)
              controls.push([
                sensitive(item)
                  ? item.value
                    ? "filled"
                    : "empty"
                  : bounded(item.value),
                item.checked,
                item.getAttribute("aria-checked"),
                item.getAttribute("aria-selected"),
              ])
            else out.coverage = "partial"
            // Default textarea contents can be secrets too.
            continue
          }
          if (item.tagName === "IMG") {
            if (images.length < 64) {
              const image = item as unknown as HTMLImageElement
              images.push([
                bounded(image.src, 4096),
                bounded(image.currentSrc, 4096),
              ])
            } else out.coverage = "partial"
          }
          if (item.shadowRoot) stack.push(item.shadowRoot)
          if (item.tagName === "IFRAME") {
            try {
              const body = (item as unknown as HTMLIFrameElement)
                .contentDocument?.body
              if (body) stack.push(body)
              else out.coverage = "partial"
            } catch {
              out.coverage = "partial"
            }
          }
        }
        // Bound enumeration as well as visits; never spread a giant NodeList.
        for (
          let child = node.firstChild, count = 0;
          child;
          child = child.nextSibling
        ) {
          if (count++ >= remaining || stack.length >= 512) {
            out.coverage = "partial"
            break
          }
          stack.push(child)
        }
      }
      if (stack.length) out.coverage = "partial"
      const root = doc.documentElement
      return {
        target_aria: JSON.stringify([
          "checked" in el ? el.checked : null,
          bounded(el.getAttribute("aria-pressed")),
          bounded(el.getAttribute("aria-expanded")),
          bounded(el.getAttribute("aria-checked")),
          bounded(el.getAttribute("aria-selected")),
        ]),
        control_state: JSON.stringify(controls),
        root_theme: JSON.stringify([
          bounded(root?.className),
          bounded(root?.getAttribute("data-theme")),
          bounded(root?.getAttribute("data-color-scheme")),
          bounded(root?.getAttribute("style")),
        ]),
        image_source: JSON.stringify(images),
        content: text.join(" "),
        navigation: bounded(doc.location.href, 4096),
        dialog: String(dialogs),
      }
    }
    const before = sample()
    if (Date.now() >= expiresAt) return refuse("preflight_unavailable")
    const previous = action.kind === "type" ? el.value : null
    const deadline = performance.now() + (action.kind === "type" ? 250 : 500)
    out.dispatch = "unknown"
    if (action.kind === "click") el.click()
    else {
      el.focus()
      let proto = Object.getPrototypeOf(el)
      let setter: ((value: string) => void) | undefined
      while (proto && !setter) {
        setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
        proto = Object.getPrototypeOf(proto)
      }
      if (setter) setter.call(el, action.text)
      else el.value = action.text
      const EventType = doc.defaultView?.Event ?? Event
      el.dispatchEvent(new EventType("input", { bubbles: true }))
      el.dispatchEvent(new EventType("change", { bubbles: true }))
    }
    out.dispatch = "acknowledged"
    out.verification = "inconclusive"
    // Give controlled fields time to reconcile before asserting a postcondition.
    if (action.kind === "type")
      await new Promise((resolve) => setTimeout(resolve, 200))
    for (;;) {
      if (!el.isConnected || find() !== el) {
        out.coverage = "partial"
        out.reason = "observation_unavailable"
        return out
      }
      const after = sample()
      const categories = [
        "target_aria",
        "control_state",
        "root_theme",
        "image_source",
        "content",
        "navigation",
        "dialog",
      ] as const
      out.changes = categories.filter((kind) => before[kind] !== after[kind])
      if (action.kind === "type") {
        if (el.value === action.text) {
          out.verification = "postcondition_met"
          out.nextAction = "none"
        } else
          out.reason =
            el.value === previous ? "value_reverted" : "value_mismatch"
        return out
      }
      if (out.changes.length) {
        out.verification = "observed_change"
        out.nextAction = "none"
        return out
      }
      if (performance.now() >= deadline) {
        out.reason = "no_observed_change"
        return out
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  } catch {
    out.verification =
      out.dispatch === "not_sent" ? "not_attempted" : "inconclusive"
    out.coverage = "unavailable"
    out.reason = "observation_unavailable"
    return out
  }
}

export function actionObservationScript(
  action: BrowserAction,
  find: string,
  preamble: string,
  deadline: number,
) {
  return `(() => { ${preamble}; return (${rendererAction.toString()})(${JSON.stringify(action)}, () => ${find}, __obSensitive, ${deadline}) })()`
}
