import type { Db, User } from "@open-bot/db"
import {
  PLUGIN_ID_PATTERN,
  SLUG_PATTERN,
} from "../../../packages/plugin-kit/src/manifest"
import {
  type Catalog,
  keyOf,
  local,
  type Progress,
  parseTour,
  type Tour,
} from "../../../packages/plugin-kit/src/tours"
import { installedStackTours } from "./plugin-stack-install"
import { reply } from "./setup"
import { getTeamConfig } from "./team"
import { tourCatalog } from "./tour-catalog"
import { acceptTourContext, requestTourContext } from "./tour-context"
import { builtins } from "./tour-lessons"

const json = Response.json
const bad = (error: string, status = 400) => json({ error }, { status })
const read = <T>(db: Db, key: string, fallback: T): T =>
  JSON.parse(db.getSetting(key) ?? "null") ?? fallback
const personal = (db: Db, id: string) =>
  read<Pick<Catalog, "auto" | "progress" | "seen">>(db, `tour:${id}`, {
    auto: true,
    progress: {},
    seen: [],
  })
const answering = new Set<string>()

export function stats(records: Progress[]) {
  const final = records.filter(
    (r) => r.status === "completed" || r.status === "ended",
  )
  const completed = final.filter((r) => r.status === "completed").length
  if (completed < 5 || final.length - completed < 5) return null
  const exits = new Map<string, number>()
  for (const r of final)
    if (r.status === "ended") exits.set(r.step, (exits.get(r.step) ?? 0) + 1)
  return {
    rate: Math.round((completed * 100) / final.length),
    exits: Object.fromEntries([...exits].filter(([, n]) => n >= 5)),
  }
}

export async function handleTours(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  agent = false,
  emit?: (nonce: string) => void,
) {
  const config = getTeamConfig(db),
    admin = user.role === "admin",
    team = config.mode === "team"
  const body = req.method === "GET" ? {} : await req.json().catch(() => null)
  if (!body || typeof body !== "object") return bad("Invalid request")
  // An unpublished plugin need not be installed. Its manifest supplies the
  // app tabs for this read-only check, never for creating a stored tour.
  if (
    req.method === "POST" &&
    body.op === "validate" &&
    body.plugin !== undefined
  ) {
    const { id, tabs } = body.plugin ?? {}
    if (
      typeof id !== "string" ||
      !PLUGIN_ID_PATTERN.test(id) ||
      !Array.isArray(tabs) ||
      tabs.length > 8 ||
      !tabs.every((tab) => typeof tab === "string" && SLUG_PATTERN.test(tab)) ||
      new Set(tabs).size !== tabs.length
    )
      return bad(
        "Expected plugin {id, tabs} with a plugin id and up to 8 unique app tab ids",
      )
    try {
      return json({ id: parseTour(body.tour, "plugins", id, tabs).id })
    } catch (e) {
      return bad(String(e))
    }
  }
  const org = "tour:organization:catalog",
    custom = `tour_custom:${user.id}`
  const list = (key: string) => read<Tour[]>(db, key, [])
  const plugins = db.installedPlugins(user.id)
  const catalog = tourCatalog(
    { admin, team, locked: team && !admin && config.lockModelPicker },
    plugins,
  )
  const { hostNames: names, hostPages: pages, registered } = catalog
  const parse = (raw: unknown, shared = false) =>
    catalog.check(
      parseTour(
        raw,
        shared ? "org" : "personal",
        undefined,
        [],
        (page, name) =>
          registered(page, name) &&
          (!shared || (pages.includes(page) && page !== "/admin")),
      ),
    )
  if (req.method === "POST" && body.op === "context") {
    if (agent) return bad("Dashboard only", 403)
    return acceptTourContext(user.id, body, names, pages)
      ? json({ ok: true })
      : bad("No matching request", 409)
  }
  if (req.method === "GET" && url.searchParams.has("ui")) {
    const op = url.searchParams.get("ui")!,
      q = url.searchParams.get("q") ?? ""
    if (op === "context" && agent && emit)
      return json(await requestTourContext(user.id, emit), {
        headers: { "Cache-Control": "no-store" },
      })
    try {
      if (op === "draft") {
        const draft = catalog.draft(url.searchParams.getAll("target"))
        parse(draft)
        return json(draft)
      }
      return json(catalog.query(op, q))
    } catch (e) {
      return bad(String(e))
    }
  }
  const available = (t: Tour) => {
    if (
      !t.steps.every((s) =>
        [s.target ?? "page", ...(s.targets ?? [])].every((n) =>
          registered(s.page, n),
        ),
      )
    )
      return false
    try {
      catalog.check(t)
      return true
    } catch {
      return false
    }
  }
  const tours = [
    ...builtins
      .filter((t) => admin || t.group !== "admin")
      .map((t) => ({
        ...t,
        steps: t.steps.filter(
          (s) => !s.optional || !s.target || registered(s.page, s.target),
        ),
      })),
    ...list(org).filter(available),
    ...list(custom).filter(available),
    ...plugins.flatMap((p) =>
      p.enabled ? ((p.applied?.tours ?? []) as Tour[]) : [],
    ),
    ...installedStackTours(db, user.id, plugins, registered),
  ]
  if (team) tours.push(...list(`pack_tours:${user.id}`).filter(available))
  if (req.method === "GET") {
    if (agent)
      return json({
        tours,
        names,
        pages,
        targets: catalog.rows.map(({ id, page, target }) => ({
          id,
          page,
          target,
        })),
      })
    if (url.searchParams.has("stats")) {
      if (!admin) return bad("Admin only", 403)
      const all = db.listUsers().map((u) => personal(db, u.id).progress)
      return json(
        Object.fromEntries(
          tours
            .filter((t) => t.group !== "personal")
            .map((t) => [t.id, stats(all.flatMap((p) => p[keyOf(t)] ?? []))]),
        ),
      )
    }
    const pluginControls = Object.fromEntries(
      catalog.rows
        .filter((r) => r.plugin)
        .map((r) => [
          r.id,
          {
            action: r.action,
            risk: r.risk,
            ...(r.requires?.length ? { requires: r.requires } : {}),
          },
        ]),
    )
    return json({
      ...personal(db, user.id),
      tours,
      team,
      fresh: user.createdAt >= Number(db.getSetting("guided_tours_since") ?? 0),
      pluginControls,
    })
  }
  if (req.method !== "POST") return bad("POST required", 405)
  if (["create", "validate", "org"].includes(body.op)) {
    const shared = body.op === "org"
    if (shared && (!admin || agent)) return bad("Admin only", 403)
    try {
      const tour = parse(body.tour, shared)
      if (body.op !== "validate") {
        const key = shared ? org : custom
        const others = list(key).filter((t) => t.id !== tour.id)
        if (others.length >= 32) return bad("32 tour limit")
        db.setSetting(key, JSON.stringify([...others, tour]))
      }
      return json({ id: tour.id })
    } catch (e) {
      if (
        body.op === "validate" &&
        Array.isArray(body.tour?.steps) &&
        body.tour.steps.some(
          (s: { page?: unknown; callback?: unknown } | null) =>
            (typeof s?.page === "string" && s.page.startsWith("app:")) ||
            s?.callback !== undefined,
        )
      )
        return bad(
          `${e}. To check a plugin tour, run ob-tour validate FILE --plugin DIR`,
        )
      return bad(String(e))
    }
  }
  if (agent) return bad("Dashboard only", 403)
  const state = personal(db, user.id)
  const tour = tours.find((t) => keyOf(t) === body.key)
  const step = tour?.steps.find((s) => s.id === body.step)
  if (body.op === "auto" && typeof body.auto === "boolean")
    state.auto = body.auto
  else if (
    body.op === "remove" &&
    tour &&
    !tour.id.startsWith("pack.") &&
    (tour.group === "personal" || (admin && tour.group === "org"))
  ) {
    const key = tour.group === "org" ? org : custom
    db.setSetting(
      key,
      JSON.stringify(list(key).filter((t) => t.id !== tour.id)),
    )
  } else if (body.op === "seen" && (tour || body.key === "welcome")) {
    if (state.seen.includes(body.key)) return json({ claimed: false })
    state.seen = [...state.seen.slice(-499), body.key]
  } else if (
    tour &&
    step &&
    body.op === "ask" &&
    typeof body.text === "string" &&
    body.text.trim() &&
    body.text.length <= 1500
  ) {
    if (answering.has(user.id)) return bad("Laya is answering", 409)
    answering.add(user.id)
    const fr = body.fr === true
    try {
      return await reply(
        db,
        user,
        `Lesson: ${local(step.title, fr)}. ${local(step.description, fr)}\nQuestion: ${body.text}`,
        "tour",
        req.signal,
        fr ? "fr" : "en",
      )
    } finally {
      answering.delete(user.id)
    }
  } else if (
    tour &&
    step &&
    body.op === "progress" &&
    ["running", "paused", "ended", "completed"].includes(body.status) &&
    ["show", "guide", "explore"].includes(body.mode)
  ) {
    state.progress[body.key] = {
      status: body.status,
      step: step.id,
      mode: body.mode,
    }
    state.progress = Object.fromEntries(
      Object.entries(state.progress).slice(-500),
    )
  } else return bad("Invalid tour operation")
  db.setSetting(`tour:${user.id}`, JSON.stringify(state))
  return json({ claimed: true })
}
