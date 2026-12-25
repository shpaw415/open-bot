/** Host operations. A destination is an identifier, never an address or a DOM target. */
export const DASHBOARD_DESTINATIONS = [
  "home",
  "apps",
  "help",
  "chat",
  "projects",
  "media",
  "automations",
  "voice",
  "language",
] as const
export type DashboardDestination = (typeof DASHBOARD_DESTINATIONS)[number]
export const DASHBOARD_ACTIONS = [
  ...DASHBOARD_DESTINATIONS.map(
    (destination) => `open.${destination}` as const,
  ),
  "chat.dictate",
  "chat.readMessage",
  "chat.autoRead",
  "chat.insertDraft",
] as const
export type DashboardActionName = (typeof DASHBOARD_ACTIONS)[number]
export type NativeCommand = {
  id: string
  action: Exclude<DashboardActionName, "chat.insertDraft">
  shortcut?: string
}
export const DASHBOARD_SLOTS = [
  "nav.item",
  "page.actions",
  "chat.header.actions",
  "chat.composer.actions",
  "chat.message.controls",
] as const
export type DashboardRequest = {
  action: DashboardActionName
  target?: "beside" | "current" | "latestReply" | "pick"
  pick?: true
  text?: string
  enabled?: boolean
  handle?: string
  op?: "stop" | "cancel"
}

export function nativeSlotAllowed(
  action: DashboardActionName,
  slot: string,
): boolean {
  switch (action) {
    case "chat.dictate":
      return slot === "chat.composer.actions"
    case "chat.readMessage":
      return slot === "chat.message.controls"
    case "chat.autoRead":
      return [
        "chat.toolbar",
        "chat.header.actions",
        "chat.composer.actions",
      ].includes(slot)
    default:
      return (
        DASHBOARD_ACTIONS.includes(action) &&
        action.startsWith("open.") &&
        [
          "nav.item",
          "page.actions",
          "home.widget",
          "status.tray",
          "workspace.dock",
          "chat.toolbar",
          "chat.header.actions",
          "thread.contextMenu",
        ].includes(slot)
      )
  }
}

export function dashboardCapabilities(
  grants: readonly DashboardActionName[],
): string[] {
  const result: string[] = []
  if (
    grants.some((g) => DASHBOARD_ACTIONS.includes(g) && g.startsWith("open."))
  )
    result.push("navigation.open")
  if (grants.includes("chat.dictate"))
    result.push("chat.stt.start", "chat.stt.stop", "chat.stt.cancel")
  if (grants.includes("chat.readMessage"))
    result.push("chat.tts.speak", "chat.tts.stop")
  if (grants.includes("chat.autoRead")) result.push("chat.tts.setAutoRead")
  if (grants.includes("chat.insertDraft")) result.push("chat.composer.insert")
  return result
}

/** Validate cloned input at the host boundary, independently of SDK checks and grants. */
function dashboardParser(
  value: unknown,
  actions: readonly DashboardActionName[],
): DashboardRequest | null {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    return null
  const r = value as DashboardRequest
  if (!Object.hasOwn(r, "action") || !actions.includes(r.action)) return null
  const only = (...keys: string[]) =>
    Object.keys(r).every((key) => key === "action" || keys.includes(key))
  if (r.action.startsWith("open.")) {
    if (
      !only("target", "pick") ||
      (r.target !== undefined &&
        r.target !== "beside" &&
        r.target !== "current")
    )
      return null
    if (
      r.pick !== undefined &&
      (r.pick !== true ||
        ![
          "open.chat",
          "open.projects",
          "open.media",
          "open.automations",
        ].includes(r.action))
    )
      return null
    return r
  }
  if (r.op !== undefined) {
    if (
      !only("op", "handle") ||
      typeof r.handle !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(r.handle)
    )
      return null
    if (r.action === "chat.dictate" && (r.op === "stop" || r.op === "cancel"))
      return r
    return r.action === "chat.readMessage" && r.op === "stop" ? r : null
  }
  switch (r.action) {
    case "chat.dictate":
      return only() ? r : null
    case "chat.readMessage":
      return only("target") &&
        (r.target === "latestReply" || r.target === "pick")
        ? r
        : null
    case "chat.autoRead":
      return only("enabled") && typeof r.enabled === "boolean" ? r : null
    case "chat.insertDraft":
      return only("text") &&
        typeof r.text === "string" &&
        r.text.trim() &&
        r.text.length <= 4000 &&
        !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(r.text)
        ? r
        : null
    default:
      return null
  }
}

export function parseDashboardRequest(value: unknown): DashboardRequest | null {
  return dashboardParser(value, DASHBOARD_ACTIONS)
}

// The isolated dev shell and injected SDK run without module imports.
export function dashboardParserScript() {
  return `(value => (${dashboardParser.toString()})(value, ${JSON.stringify(DASHBOARD_ACTIONS)}))`
}
