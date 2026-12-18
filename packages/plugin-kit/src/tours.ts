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

// Only the installer supplies a plugin identity. Personal tours can point to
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
    const fail = () => {
      throw Error(`Invalid tour step ${i + 1}`)
    }
    if (
      !s ||
      !slug(s.id) ||
      ids.has(s.id) ||
      !label(s.title) ||
      !label(s.description) ||
      !text(s.page)
    )
      return fail()
    ids.add(s.id)
    const frame = plugin && s.page.startsWith("app:")
    let page = s.page
    if (frame) {
      const [tab, ...path] = s.page.slice(4).split("/")
      if (
        !tab ||
        !tabs.includes(tab) ||
        path.some((p) => !/^[-a-zA-Z0-9_]+$/.test(p))
      )
        return fail()
      page = pluginTourPage(plugin, s.page)
    } else if (
      plugin
        ? !["/apps", "/chat", "/config/plugins"].includes(page)
        : (!pages.includes(page) || page === "/admin") && !registered
    )
      return fail()
    if (
      s.targets !== undefined &&
      (!Array.isArray(s.targets) || s.targets.length > 5)
    )
      return fail()
    const targets = [s.target ?? "page", ...(s.targets ?? [])]
    if (
      targets.some(
        (t) =>
          !text(t) ||
          t.length > 128 ||
          (!frame &&
            !(plugin
              ? ["page", "chat.write", "plugin.settings"].includes(t)
              : registered
                ? registered(page, t)
                : names.includes(t) &&
                  dashboardMap.get(t)?.permission !== "admin")),
      )
    )
      return fail()
    if (
      ![
        undefined,
        "circle",
        "pulse",
        "underline",
        "cursor",
        "spotlight",
        "arrow",
      ].includes(s.highlight) ||
      ![
        undefined,
        "next",
        "click",
        "input",
        "ready",
        "timer",
        "event",
      ].includes(s.advance) ||
      ![undefined, "mobile", "desktop", "admin", "team", "personal"].includes(
        s.when,
      )
    )
      return fail()
    if (
      s.ms !== undefined &&
      (!Number.isInteger(s.ms) || s.ms < 500 || s.ms > 120000)
    )
      return fail()
    if (s.callback !== undefined && (!frame || !slug(s.callback))) return fail()
    if (![undefined, "auto", "manual"].includes(s.navigate)) return fail()
    if (
      s.open !== undefined &&
      (plugin || !["account", "navigation", "details"].includes(s.open))
    )
      return fail()
    if (
      s.split !== undefined &&
      (plugin || !pages.includes(s.split) || s.split === "/admin")
    )
      return fail()
    if (
      s.thread !== undefined &&
      (group !== "personal" ||
        s.page !== "/chat" ||
        typeof s.thread !== "string" ||
        !/^ses_[a-zA-Z0-9_-]{1,100}$/.test(s.thread))
    )
      return fail()
    if (
      [s.arrow, s.optional, s.restrict].some(
        (b) => b !== undefined && typeof b !== "boolean",
      ) ||
      [s.sample, s.code].some((v) => v !== undefined && !text(v))
    )
      return fail()
    if (
      [s.image, s.video].some(
        (v) => v !== undefined && (!text(v) || !/^https:\/\//.test(v)),
      )
    )
      return fail()
    if (s.action !== undefined && !label(s.action)) return fail()
    for (const next of [s.next, s.alternate])
      if (
        next !== undefined &&
        (!slug(next) || !tour.steps.slice(i + 1).some((a) => a?.id === next))
      )
        return fail()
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
