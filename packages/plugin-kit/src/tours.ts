import { dashboardMap } from "./tour-map"
export type Text = string | { en: string; fr: string }
export const local = (text: Text, fr: boolean) =>
  typeof text === "string" ? text : fr ? text.fr : text.en
export type Step = {
  // Built-in lessons only. Plugin simulations remain inside their own frame.
  example?: { label: Text; value: Text; result?: Text }
  id: string
  title: Text
  description: Text
  page: string
  target?: string
  targets?: string[]
  highlight?:
    | "circle"
    | "pulse"
    | "underline"
    | "cursor"
    | "spotlight"
    | "arrow"
  arrow?: boolean
  advance?: "next" | "click" | "input" | "ready" | "timer" | "event"
  ms?: number
  callback?: string
  optional?: boolean
  restrict?: boolean
  when?: "mobile" | "desktop" | "admin" | "team" | "personal"
  next?: string
  alternate?: string
  action?: Text
  image?: string
  video?: string
  code?: string
  sample?: string
  open?: "account" | "navigation" | "details"
  split?: string
  thread?: string
  navigate?: "auto" | "manual"
}
export type Tour = {
  id: string
  version: number
  title: Text
  steps: Step[]
  group: string
  plugin?: string
  stack?: string
  missingPlugins?: string[]
  trigger?: string
  finish?: string
}
export type TourRef = {
  id: string
  title: string
  source: string
  trigger?: string
}
export type Progress = {
  step: string
  status: "running" | "paused" | "ended" | "completed"
  mode: "show" | "guide" | "explore"
}
export type PluginControlMeta = {
  action: "click" | "input" | "observe" | "select" | "toggle"
  risk: "none" | "write" | "sensitive" | "destructive"
  requires?: string[]
}
export type Catalog = {
  tours: Tour[]
  progress: Record<string, Progress>
  seen: string[]
  auto: boolean
  fresh: boolean
  team: boolean
  pluginControls?: Record<string, PluginControlMeta>
}
export const keyOf = (tour: Tour) => `${tour.id}@${tour.version}`
export const pages = [
  "/",
  "/help",
  "/chat",
  "/desktop",
  "/projects",
  "/media",
  "/apps",
  "/automations",
  "/automations?job=new",
  "/config/plugins",
  "/config/mcp",
  "/config/memory",
  "/config/sandbox",
  "/config/skills",
  "/config/personas",
  "/config/chat",
  "/config/voice",
  "/config/providers",
  "/config/media",
  "/config/account",
  "/config/language",
  "/admin",
]
export const anchors: Record<string, string> = {
  "/config/personas": "persona.new",
  "/config/skills": "skill.new",
  "/config/mcp": "mcp.new",
  "/config/memory": "memory.health",
  "/config/chat": "chat.limit",
  "/config/plugins": "plugins.search",
  "/config/sandbox": "sandbox.new",
}
export const names = ["page", ...dashboardMap.keys()]
export const slug = (s: unknown): s is string =>
  typeof s === "string" && /^[a-z][a-z0-9-]{0,47}$/.test(s)
const text = (s: unknown): s is string =>
  typeof s === "string" && s.trim().length > 0 && s.length <= 2000
function label(s: unknown) {
  return (
    text(s) ||
    (!!s &&
      typeof s === "object" &&
      "en" in s &&
      "fr" in s &&
      text(s.en) &&
      text(s.fr))
  )
}
export function tourRefs(value: unknown, files: unknown): value is TourRef[] {
  const ids = new Set<string>()
  return (
    Array.isArray(value) &&
    value.length <= 12 &&
    value.every(
      (r) =>
        r &&
        slug(r.id) &&
        !ids.has(r.id) &&
        ids.add(r.id) &&
        text(r.title) &&
        r.title.length <= 100 &&
        text(r.source) &&
        Array.isArray(files) &&
        files.some((f) => f?.source === r.source && f.exec === false) &&
        [
          undefined,
          "install",
          "update",
          "first-open",
          "feature",
          "manual",
        ].includes(r.trigger),
    )
  )
}

export function pluginTourPage(plugin: string, app: string) {
  const [tab, ...path] = app.slice(4).split("/")
  return `/${plugin}:${tab}${path.length ? `?obpath=${encodeURIComponent(`/${path.join("/")}`)}` : ""}`
}

// Keep the input allowlist in sync with the fields copied into the player.
const STEP_KEYS: Record<keyof Step, true> = {
  example: true,
  id: true,
  title: true,
  description: true,
  page: true,
  target: true,
  targets: true,
  highlight: true,
  arrow: true,
  advance: true,
  ms: true,
  callback: true,
  optional: true,
  restrict: true,
  when: true,
  next: true,
  alternate: true,
  action: true,
  image: true,
  video: true,
  code: true,
  sample: true,
  open: true,
  split: true,
  thread: true,
  navigate: true,
}
const choices = {
  highlight: ["circle", "pulse", "underline", "cursor", "spotlight", "arrow"],
  advance: ["next", "click", "input", "ready", "timer", "event"],
  when: ["mobile", "desktop", "admin", "team", "personal"],
}
const shown = (value: unknown) => JSON.stringify(value)
const TEXT_RULE = "must be non-empty text up to 2000 characters"
const LABEL_RULE = `${TEXT_RULE} or {en, fr}`
const SLUG_RULE = "must be a lowercase slug (^[a-z][a-z0-9-]{0,47}$)"

// Published pack revisions predate the step allowlist. Discard their extra
// fields on read, then run the same checks as for a newly authored org tour.
export function parseStoredPackTour(raw: Omit<Tour, "group" | "plugin">) {
  const steps = raw.steps.map((step) =>
    Object.fromEntries(
      Object.entries(step).filter(([key]) => Object.hasOwn(STEP_KEYS, key)),
    ),
  )
  return parseTour({ ...raw, steps }, "org")
}

// Plugin installs and previews supply a plugin identity. Personal tours can point to
// declared controls via a server-supplied lookup, never to arbitrary selectors.
export function parseTour(
  raw: unknown,
  group: string,
  plugin?: string,
  tabs: string[] = [],
  registered?: (page: string, name: string) => boolean,
): Tour {
  const tour = raw as Tour
  if (
    !tour ||
    !slug(tour.id) ||
    !label(tour.title) ||
    !Number.isSafeInteger(tour.version) ||
    tour.version < 1 ||
    !Array.isArray(tour.steps) ||
    !tour.steps.length ||
    tour.steps.length > 60 ||
    JSON.stringify(raw).length > 48000
  )
    throw Error("Expected id, title, positive version and 1–60 steps")
  const ids = new Set<string>()
  const steps = tour.steps.map((s, i) => {
    const fail = (field: string, rule: string) => {
      const named = s && slug(s.id) ? ` (id ${shown(s.id)})` : ""
      throw Error(`Invalid tour step ${i + 1}${named}: ${field} ${rule}`)
    }
    if (!s || typeof s !== "object" || Array.isArray(s))
      return fail("step", "must be an object")
    if (!slug(s.id))
      return fail(
        "id",
        s.id === undefined && "slug" in s
          ? 'is missing — the key is "id", not "slug" (a lowercase slug: ^[a-z][a-z0-9-]{0,47}$)'
          : `${s.id === undefined ? "" : `${shown(s.id)} `}${SLUG_RULE}`,
      )
    if (ids.has(s.id))
      return fail(
        "id",
        `${shown(s.id)} is already the id of an earlier step; step ids must be unique`,
      )
    ids.add(s.id)
    const unknown = Object.keys(s).find((k) => !Object.hasOwn(STEP_KEYS, k))
    if (unknown !== undefined)
      return fail(
        unknown,
        unknown === "slug"
          ? 'is not a step field — the key is "id"'
          : "is not a step field",
      )
    if (!label(s.title)) return fail("title", LABEL_RULE)
    if (!label(s.description)) return fail("description", LABEL_RULE)
    if (!text(s.page)) return fail("page", TEXT_RULE)
    const frame = plugin && s.page.startsWith("app:")
    let page = s.page
    if (frame) {
      const [tab, ...path] = s.page.slice(4).split("/")
      if (!tab)
        return fail(
          "page",
          `${shown(s.page)} must name a tab: app:<tab-id>[/path]`,
        )
      if (!tabs.includes(tab))
        return fail(
          "page",
          `${shown(`app:${tab}`)} is not an app tab of this plugin (declared kind: "app" tabs: ${tabs.join(", ") || "none"})`,
        )
      if (path.some((p) => !/^[-a-zA-Z0-9_]+$/.test(p)))
        return fail(
          "page",
          `${shown(s.page)} — a path after app:<tab> may only use letters, digits, - and _`,
        )
      page = pluginTourPage(plugin, s.page)
    } else if (plugin) {
      if (!["/apps", "/chat", "/config/plugins"].includes(page))
        return fail(
          "page",
          `${shown(page)} must be app:<tab-id>[/path], "/apps", "/chat" or "/config/plugins" in a plugin tour`,
        )
    } else if (group === "personal" && page.startsWith("app:")) {
      return fail("page", `${shown(page)} requires a plugin tour`)
    } else if ((!pages.includes(page) || page === "/admin") && !registered) {
      return fail(
        "page",
        page === "/admin"
          ? '"/admin" cannot be opened by a stored tour'
          : `${shown(page)} is not a dashboard page`,
      )
    }
    if (
      s.targets !== undefined &&
      (!Array.isArray(s.targets) || s.targets.length > 5)
    )
      return fail("targets", "must be an array of at most 5 target names")
    const targets = [s.target ?? "page", ...(s.targets ?? [])]
    for (const [k, t] of targets.entries()) {
      const field = k ? `targets[${k - 1}]` : "target"
      const name = shown(t)
      if (!text(t) || t.length > 128)
        return fail(field, "must be non-empty text of at most 128 characters")
      if (frame) continue
      if (plugin) {
        if (!["page", "chat.write", "plugin.settings"].includes(t))
          return fail(
            field,
            `${name} must be "page", "chat.write" or "plugin.settings" on a host page of a plugin tour`,
          )
      } else if (registered) {
        if (!registered(page, t)) {
          if (t === "page" || !registered(page, "page"))
            return fail("page", `${shown(page)} is not a registered page`)
          return fail(
            field,
            `${name} is not a registered control of page ${shown(page)}`,
          )
        }
      } else if (
        !names.includes(t) ||
        dashboardMap.get(t)?.permission === "admin"
      )
        return fail(
          field,
          names.includes(t)
            ? `${name} is an admin control, which a stored tour cannot target`
            : `${name} is not a dashboard control name`,
        )
    }
    for (const key of ["highlight", "advance", "when"] as const) {
      const value = s[key]
      if (value !== undefined && !choices[key].includes(value))
        return fail(key, `must be one of ${choices[key].join(", ")}`)
    }
    if (
      s.ms !== undefined &&
      (!Number.isInteger(s.ms) || s.ms < 500 || s.ms > 120000)
    )
      return fail("ms", "must be an integer of 500–120000 milliseconds")
    if (s.callback !== undefined && (!frame || !slug(s.callback)))
      return fail(
        "callback",
        'must be a lowercase slug on an "app:<tab>" step of a plugin tour',
      )
    if (s.navigate !== undefined && !["auto", "manual"].includes(s.navigate))
      return fail("navigate", 'must be "auto" or "manual"')
    if (
      s.open !== undefined &&
      (plugin || !["account", "navigation", "details"].includes(s.open))
    )
      return fail(
        "open",
        plugin
          ? "is not allowed in a plugin tour"
          : "must be one of account, navigation, details",
      )
    if (
      s.split !== undefined &&
      (plugin || !pages.includes(s.split) || s.split === "/admin")
    )
      return fail(
        "split",
        plugin
          ? "is not allowed in a plugin tour"
          : `${shown(s.split)} must be a dashboard page other than "/admin"`,
      )
    if (s.thread !== undefined) {
      if (group !== "personal")
        return fail("thread", "is only allowed in a personal tour")
      if (s.page !== "/chat") return fail("thread", 'needs page "/chat"')
      if (
        typeof s.thread !== "string" ||
        !/^ses_[a-zA-Z0-9_-]{1,100}$/.test(s.thread)
      )
        return fail("thread", "must be a session id (ses_…)")
    }
    for (const b of ["arrow", "optional", "restrict"] as const)
      if (s[b] !== undefined && typeof s[b] !== "boolean")
        return fail(b, "must be true or false")
    for (const k of ["sample", "code"] as const)
      if (s[k] !== undefined && !text(s[k])) return fail(k, TEXT_RULE)
    for (const k of ["image", "video"] as const)
      if (s[k] !== undefined && (!text(s[k]) || !/^https:\/\//.test(s[k])))
        return fail(k, "must be an HTTPS URL (https://)")
    if (s.action !== undefined && !label(s.action))
      return fail("action", LABEL_RULE)
    for (const k of ["next", "alternate"] as const) {
      const next = s[k]
      if (
        next !== undefined &&
        (!slug(next) || !tour.steps.slice(i + 1).some((a) => a?.id === next))
      )
        return fail(k, `${shown(next)} must be the id of a later step`)
    }
    return { ...s, page }
  })
  if (
    tour.finish !== undefined &&
    !(
      plugin ? ["/apps", "/chat"] : pages.filter((p) => p !== "/admin")
    ).includes(tour.finish)
  )
    throw Error("Invalid finish")
  return {
    id: `${plugin ? `plugin.${plugin}` : group}.${tour.id}`,
    title: tour.title,
    group,
    plugin,
    version: tour.version,
    finish: tour.finish,
    steps,
    trigger:
      group === "org" && tour.trigger === "welcome"
        ? "welcome"
        : group === "stack" &&
            (tour.trigger === "install" || tour.trigger === "manual")
          ? tour.trigger
          : undefined,
  }
}
