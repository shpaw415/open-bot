import {
  type DashboardActionKind,
  hasOpenProtectedModal,
  isElementVisible,
  isOccludedForProbe,
  normalizeDashboardActionObservation,
  redactDashboardReceipt,
  unobservedDashboardAction,
} from "@open-bot/nav-dom"

export type RegisteredUiFrame = {
  id: string
  pluginId: string
  title: string
  pane: "primary" | "secondary" | "modal" | "widget"
  element: HTMLIFrameElement
  port: MessagePort
  grant: string
  pending: Map<
    string,
    {
      resolve: (value: Record<string, unknown>) => void
      timer: ReturnType<typeof setTimeout>
    }
  >
}

const MAX_FRAME_REPLY_BYTES = 16 * 1024
const registry = new Map<string, RegisteredUiFrame>()
const listeners = new Set<() => void>()

function notify() {
  for (const fn of [...listeners]) {
    try {
      fn()
    } catch {}
  }
}

export function subscribeUiFrames(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function registerUiFrame(entry: {
  id: string
  pluginId: string
  title: string
  pane: "primary" | "secondary" | "modal" | "widget"
  element: HTMLIFrameElement
  port: MessagePort
  grant: string
}): () => void {
  unregisterUiFrame(entry.id)
  const pending = new Map<
    string,
    {
      resolve: (value: Record<string, unknown>) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  const frame: RegisteredUiFrame = { ...entry, pending }
  entry.port.onmessage = (event: MessageEvent) => {
    const data = event.data
    if (
      !data ||
      typeof data !== "object" ||
      data.source !== "open-bot-frame" ||
      data.type !== "ob-ui-frame-reply" ||
      typeof data.token !== "string"
    ) {
      return
    }
    const waiter = pending.get(data.token)
    if (!waiter) return
    pending.delete(data.token)
    clearTimeout(waiter.timer)
    const raw =
      data.receipt && typeof data.receipt === "object"
        ? (data.receipt as Record<string, unknown>)
        : {}
    let serialized = ""
    try {
      serialized = JSON.stringify(raw)
    } catch {
      waiter.resolve({
        untrustedFrame: true,
        pluginId: frame.pluginId,
        action: unobservedDashboardAction("click", undefined, false, "observation_unavailable"),
      })
      return
    }
    if (serialized.length > MAX_FRAME_REPLY_BYTES) {
      waiter.resolve({
        untrustedFrame: true,
        pluginId: frame.pluginId,
        action: unobservedDashboardAction("click", undefined, false, "observation_unavailable"),
      })
      return
    }
    waiter.resolve({
      ...redactDashboardReceipt(raw),
      untrustedFrame: true,
      pluginId: frame.pluginId,
    })
  }
  registry.set(entry.id, frame)
  notify()
  return () => unregisterUiFrame(entry.id, entry.port)
}

export function unregisterUiFrame(id: string, expectedPort?: MessagePort) {
  const existing = registry.get(id)
  if (!existing) return
  if (expectedPort && existing.port !== expectedPort) return
  registry.delete(id)
  try {
    existing.port.onmessage = null
    existing.port.close()
  } catch {}
  for (const [, waiter] of existing.pending) {
    clearTimeout(waiter.timer)
    waiter.resolve({
      untrustedFrame: true,
      pluginId: existing.pluginId,
      action: unobservedDashboardAction("click", undefined, false, "tab_disconnected"),
    })
  }
  existing.pending.clear()
  notify()
}

export function listUiFrames(): {
  id: string
  pluginId: string
  title: string
  pane: "primary" | "secondary" | "modal" | "widget"
}[] {
  const out = []
  for (const frame of registry.values()) {
    if (!frame.element.isConnected || !isElementVisible(frame.element, window)) continue
    out.push({
      id: frame.id,
      pluginId: frame.pluginId,
      title: frame.title,
      pane: frame.pane,
    })
  }
  return out
}

export function matchUiFrame(
  spec: true | string,
  preferredPane?: "primary" | "secondary" | "auto",
): RegisteredUiFrame | null {
  const live = [...registry.values()].filter(
    (f) => f.element.isConnected && isElementVisible(f.element, window),
  )
  if (live.length === 0) return null
  if (spec === true) {
    if (preferredPane === "primary" || preferredPane === "secondary") {
      return live.find((f) => f.pane === preferredPane) ?? null
    }
    return live[0] ?? null
  }
  const needle = spec.toLowerCase().trim()
  const pool =
    preferredPane === "primary" || preferredPane === "secondary"
      ? live.filter((f) => f.pane === preferredPane)
      : live
  return (
    pool.find((f) => f.pluginId.toLowerCase() === needle) ??
    pool.find(
      (f) =>
        f.pluginId.toLowerCase().includes(needle) ||
        f.title.toLowerCase().includes(needle) ||
        f.id.toLowerCase() === needle,
    ) ??
    null
  )
}

export function translateFrameRect(
  frame: RegisteredUiFrame,
  rect: [number, number, number, number],
): [number, number, number, number] | null {
  const box = frame.element.getBoundingClientRect()
  const left = Math.max(box.left, box.left + rect[0])
  const top = Math.max(box.top, box.top + rect[1])
  const right = Math.min(box.right, box.left + rect[0] + rect[2])
  const bottom = Math.min(box.bottom, box.top + rect[1] + rect[3])
  if (right <= left || bottom <= top) return null
  return [
    Math.round(left),
    Math.round(top),
    Math.round(right - left),
    Math.round(bottom - top),
  ]
}

export function callUiFrame(
  frame: RegisteredUiFrame,
  op: "read" | "act" | "rect",
  params: Record<string, unknown>,
  timeoutMs: number,
  actionKind?: DashboardActionKind,
  targetId?: string,
): Promise<Record<string, unknown>> {
  // Shell-side preflight: refuse if a protected shell modal is open or iframe isn't visible.
  if (hasOpenProtectedModal(document)) {
    return Promise.resolve({
      untrustedFrame: true,
      pluginId: frame.pluginId,
      action: unobservedDashboardAction(actionKind ?? "click", targetId, true, "protected_surface"),
    })
  }
  if (
    !frame.element.isConnected ||
    !isElementVisible(frame.element, window) ||
    isOccludedForProbe(frame.element, document)
  ) {
    return Promise.resolve({
      untrustedFrame: true,
      pluginId: frame.pluginId,
      action: unobservedDashboardAction(actionKind ?? "click", targetId, true, "missing_target"),
    })
  }

  return new Promise((resolve) => {
    const token = crypto.randomUUID()
    const boundedMs = Math.min(12_000, Math.max(500, timeoutMs))
    const timer = setTimeout(() => {
      frame.pending.delete(token)
      resolve({
        untrustedFrame: true,
        pluginId: frame.pluginId,
        action: unobservedDashboardAction(
          actionKind ?? "click",
          targetId,
          op === "read" || op === "rect",
          "timeout",
        ),
      })
    }, boundedMs)

    frame.pending.set(token, {
      timer,
      resolve: (reply) => {
        if (actionKind && reply.action !== undefined) {
          reply.action = normalizeDashboardActionObservation(
            reply.action,
            actionKind,
            targetId,
          )
        }
        resolve(reply)
      },
    })

    try {
      frame.port.postMessage({ token, op, params, timeoutMs: boundedMs })
    } catch {
      clearTimeout(timer)
      frame.pending.delete(token)
      resolve({
        untrustedFrame: true,
        pluginId: frame.pluginId,
        action: unobservedDashboardAction(actionKind ?? "click", targetId, true, "tab_disconnected"),
      })
    }
  })
}
