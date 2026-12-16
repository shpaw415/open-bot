import { createHash } from "node:crypto"
import type { Db, User } from "@open-bot/db"
import { wakeDesktop } from "./desktop-wake"
import { desktopPhase } from "./docker"
import { builtinLoadsAllSkills, resolvePersona } from "./personas"
import { sharedVikingActive } from "./team"
import { fetchSessionStatusMap } from "./session-state"
import { fetchJson, opencodeContext } from "./thread-queue"
import {
  resolveVikingTargetForUser,
  vikingEmployeeUserId,
} from "./viking-target"
import { vikingUserId } from "./viking-user"
import { redactSecrets } from "./watchdog-rules"

const hash = (s: string) =>
  createHash("sha256").update(s).digest("hex").slice(0, 24)
const valid = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,160}\.md$/u.test(s)
const clean = (s: unknown, max: number): s is string =>
  typeof s === "string" &&
  !!s.trim() &&
  s.length <= max &&
  redactSecrets(s) === s &&
  !/(?:password|secret|token|api[_ -]?key)\s*[:=]|https?:\/\/\S*[?@]|-----BEGIN .*PRIVATE KEY/i.test(
    s,
  )
const defaults = { enabled: true, consolidate: true, suggest: true }
type Stats = {
  revision: string
  ok: number
  failed: number
  streak: number
  verified: number
  disabled?: boolean
  invalid?: boolean
  promoted?: string
  plugin?: string
  version?: string
  baseline?: number
  lastSteps?: number
  turns: string[]
  offered?: string[]
}
type State = {
  settings: typeof defaults
  stats: Record<string, Stats>
  error?: string
}
export function initial(revision: string): Stats {
  return { revision, ok: 0, failed: 0, streak: 0, verified: 0, turns: [] }
}
export function outcome(
  s: Stats,
  turn: string,
  success: boolean,
  steps: number,
  now = Date.now(),
) {
  if (s.turns.includes(turn)) return
  s.turns = [...s.turns.slice(-15), turn]
  if (success) {
    s.ok++
    s.streak = 0
    s.verified = now
    if (steps) s.lastSteps = steps
  } else {
    s.failed++
    s.streak++
  }
}
export function lifecycle(
  s: Stats,
  modified: number,
  version?: string,
  now = Date.now(),
  name = "",
) {
  if (s.disabled) return "disabled"
  if (s.invalid) return "invalidated"
  if (s.promoted) return "promoted"
  const days = /selector|browser|website/i.test(name)
    ? 14
    : /shell|terminal/i.test(name)
      ? 120
      : 60
  if (
    s.streak >= 2 ||
    (s.plugin && version !== s.version) ||
    now - (s.verified || modified) > days * 86400000
  )
    return "stale"
  if (s.ok >= 3 && !s.streak && (s.lastSteps ?? Infinity) < (s.baseline ?? 0))
    return "preferred"
  return s.ok >= 2 ? "verified" : "candidate"
}
const words = (s: string) =>
  new Set(s.toLowerCase().match(/[\p{L}\d]{2,}/gu) ?? [])
export function rank(
  query: string,
  text: string,
  semantic: number,
  s: Stats,
  ageDays: number,
) {
  const terms = words(query),
    body = words(text)
  const overlap = [...terms].filter((x) => body.has(x)).length
  if (
    overlap < Math.min(2, terms.size) ||
    !terms.size ||
    [...query.matchAll(/\b[\w-]+(?:\.[\w-]+)+\b/g)].some(
      ([x]) => !text.toLowerCase().includes(x.toLowerCase()),
    )
  )
    return 0
  const saving =
    s.baseline && s.lastSteps ? Math.max(0, 1 - s.lastSteps / s.baseline) : 0
  return (
    0.4 * semantic +
    (0.2 * overlap) / terms.size +
    (0.15 * (s.ok + 1)) / (s.ok + s.failed + 2) +
    0.15 * saving +
    0.1 / (1 + Math.max(ageDays, 0) / 30)
  )
}

export async function experienceStore(db: Db, user: User) {
  if (!sharedVikingActive(db) && (await desktopPhase(user.id)) !== "running")
    await wakeDesktop(db, user.id)
  const target = await resolveVikingTargetForUser(db, user.id, "user")
  const headers = await target.headersFor()
  const root = `viking://user/${target.shared ? vikingEmployeeUserId(user.id) : vikingUserId}/memories/experiences`
  async function call(
    path: string,
    method = "GET",
    payload?: object,
    missing = false,
  ) {
    const res = await fetch(`${target.baseUrl}/api/v1/${path}`, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(5000),
    })
    const data = (await res.json()) as {
      status: string
      result: unknown
      error?: { code: string }
      has_more?: boolean
    }
    if (missing && data.error?.code === "NOT_FOUND") return null
    if (!res.ok || data.status !== "ok") throw Error("OpenViking unavailable")
    return data
  }
  function uri(id: string) {
    if (!valid(id)) throw Error("Invalid experience")
    return `${root}/${id}`
  }
  return {
    root,
    async list() {
      const data = await call(
        `fs/ls?uri=${encodeURIComponent(root)}&output=original&limit=1000`,
        "GET",
        undefined,
        true,
      )
      if (data && !Array.isArray(data.result)) throw Error("Invalid listing")
      return {
        partial: !!data?.has_more,
        files: (
          (data?.result ?? []) as {
            name: string
            isDir: boolean
            modTime: string
          }[]
        )
          .filter((x) => !x.isDir && valid(x.name))
          .map((x) => ({ id: x.name, modified: Date.parse(x.modTime) || 0 })),
      }
    },
    async read(id: string) {
      const body = (
        await call(
          `content/read?uri=${encodeURIComponent(uri(id))}`,
          "GET",
          undefined,
          true,
        )
      )?.result
      if (body === undefined) return null
      if (typeof body !== "string") throw Error("Invalid experience")
      return body
    },
    async find(query: string) {
      const data = await call(
        "search/find",
        "POST",
        { query, target_uri: root, limit: 5, read_content: false },
        true,
      )
      const hits =
        (data?.result as { memories?: { uri: string; score: number }[] })
          ?.memories ?? []
      return hits
        .slice(0, 5)
        .filter(
          (x) =>
            x.uri?.startsWith(`${root}/`) &&
            valid(x.uri.slice(root.length + 1)),
        )
        .map((x) => ({
          id: x.uri.slice(root.length + 1),
          score: Number.isFinite(x.score) ? x.score : 0,
        }))
    },
    write: (id: string, content: string, mode: "create" | "replace") =>
      call("content/write", "POST", { uri: uri(id), content, mode }),
    remove: (id: string) =>
      call(`fs?uri=${encodeURIComponent(uri(id))}`, "DELETE"),
  }
}
type Store = Awaited<ReturnType<typeof experienceStore>>
async function recall(
  store: Store,
  state: State,
  index: (id: string) => string,
  version: (plugin?: string) => string | undefined,
  query: string,
  turn: string,
) {
  const [{ files }, semantic] = await Promise.all([
    store.list(),
    store.find(query).catch(() => []),
  ])
  const now = Date.now()
  const candidates = files
    .map(({ id, modified }) => {
      const s = state.stats[index(id)] ?? initial("")
      const status = lifecycle(s, modified, version(s.plugin), now, id)
      const score = semantic.find((hit) => hit.id === id)?.score ?? 0
      const age = (now - (s.verified || modified)) / 86400000
      return {
        id,
        status,
        s,
        age,
        score,
        weight: score + rank(query.replaceAll(".", " "), id, score, s, age),
      }
    })
    .filter(
      (x) =>
        x.weight > 0 &&
        ["candidate", "verified", "preferred"].includes(x.status) &&
        !x.s.offered?.includes(turn),
    )
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 5)
  const matches = await Promise.all(
    candidates.map(async (c) => {
      const body = await store.read(c.id)
      if (!clean(body, 3600)) return null
      const revision = hash(body)
      const s =
        c.s.revision === revision
          ? c.s
          : { ...initial(revision), plugin: c.s.plugin, version: c.s.version }
      return { id: c.id, body, s, score: rank(query, body, c.score, s, c.age) }
    }),
  )
  const items: { id: string; body: string }[] = []
  let bytes = 0
  for (const m of matches
    .filter((m) => m !== null)
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score)) {
    const item = { id: m.id, body: m.body },
      size = Buffer.byteLength(JSON.stringify(item))
    if (bytes + size > 4200 || items.some((i) => i.body === m.body)) continue
    bytes += size
    items.push(item)
    m.s.offered = [...(m.s.offered ?? []).slice(-15), turn]
    state.stats[index(m.id)] = m.s
    if (items.length === 3) break
  }
  return { items }
}
const queues = new Map<string, Promise<unknown>>()
function serialize<T>(key: string, fn: () => Promise<T>) {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
  queues.set(key, next)
  return next.finally(() => {
    if (queues.get(key) === next) queues.delete(key)
  })
}
const error = (message: string, status = 400) =>
  Response.json({ error: message }, { status })
type Turn = { key: string; steps: number; restricted: boolean }
async function activeTurn(
  db: Db,
  user: User,
  session: string,
): Promise<Turn | null> {
  if (!/^ses_[\w-]{1,128}$/.test(session) || db.sandboxThread(user.id, session))
    return null
  const ctx = await opencodeContext(db, user.id)
  if (!ctx) return null
  const path = `/session/${session}`
  const [info, messages, status] = (await Promise.all([
    fetchJson(ctx.base, ctx.headers, path),
    fetchJson(ctx.base, ctx.headers, `${path}/message?limit=40`),
    fetchSessionStatusMap(ctx.base, ctx.headers),
  ])) as [
    { id: string; parentID?: string; title: string } | null,
    (
      | {
          info: {
            role: string
            parentID?: string
            time?: { completed?: number }
          }
          parts?: { type: string; state?: { status?: string } }[]
        }[]
      | null
    ),
    Record<string, { type: string }> | null,
  ]
  const last = Array.isArray(messages) ? messages.at(-1)?.info : null
  if (
    info?.id !== session ||
    !status?.[session] ||
    status[session].type === "idle" ||
    info.parentID ||
    info.title?.startsWith("cron-run:") ||
    last?.role !== "assistant" ||
    !last.parentID ||
    last.time?.completed
  )
    return null
  const binding = db.threadPersona(user.id, session)
  const persona = binding
    ? resolvePersona(db, user.id, binding.personaId)
    : null
  if (binding && !persona) return null
  // OpenViking is registered dynamically by the desktop plugin, outside the
  // static MCP catalog. Never use arbitrary procedures in skill-limited turns.
  if (
    persona &&
    (persona.skillsNone ||
      persona.mcpNone ||
      (persona.builtin
        ? !builtinLoadsAllSkills(persona)
        : persona.skillsEffective !== null ||
          (persona.mcpEffective !== null &&
            !persona.mcpEffective.includes("openviking"))))
  )
    return null
  const steps =
    messages
      ?.filter((m) => m.info.parentID === last.parentID)
      .flatMap((m) => m.parts ?? [])
      .filter((p) => p.type === "tool" && p.state?.status === "completed")
      .length ?? 0
  return {
    key: hash(`${session}:${last.parentID}`),
    steps,
    restricted: false,
  }
}

export async function experiences(
  req: Request,
  db: Db,
  user: User,
  agent = false,
  open = experienceStore,
  turnFor = activeTurn,
) {
  const json = Response.json.bind(Response)
  const key = `experiences:${user.id}`
  const load = (): State =>
    JSON.parse(
      db.getSetting(key) ?? JSON.stringify({ settings: defaults, stats: {} }),
    )
  const save = (state: State) => db.setSetting(key, JSON.stringify(state))
  const version = (id?: string) => {
    const plugin = id ? db.installedPlugin(user.id, id) : null
    return plugin?.enabled ? plugin.version : undefined
  }
  const b =
    req.method === "GET"
      ? { action: "list" }
      : ((await req.json().catch(() => null)) as Record<string, unknown> | null)
  if (
    !b ||
    !["GET", "POST"].includes(req.method) ||
    typeof b.action !== "string"
  )
    return error("Invalid experience request")
  const action = b.action
  if (agent !== ["find", "learn", "result"].includes(action))
    return error("Not allowed", 403)
  try {
    if (agent && !load().settings.enabled) return json({ disabled: true })
    const turn =
      agent && typeof b.session === "string"
        ? await turnFor(db, user, b.session)
        : null
    if (agent && (!turn || turn.restricted))
      return error("Experience unavailable for this scope", 403)
    if (action === "settings")
      return await serialize(key, async () => {
        const state = load()
        for (const k of Object.keys(defaults) as (keyof typeof defaults)[]) {
          const v = b[k]
          if (typeof v === "boolean") state.settings[k] = v
        }
        save(state)
        return json(state.settings)
      })
    const store = await open(db, user)
    const prefix = hash(store.root)
    const index = (id: string) => prefix + hash(id)
    const { id } = b
    if (action === "find" && turn) {
      if (!clean(b.query, 300))
        return error("Use a short public task identifier")
      const query = b.query
      return await serialize(key, async () => {
        const state = load()
        if (!state.settings.enabled) return json({ disabled: true })
        const result = await recall(
          store,
          state,
          index,
          version,
          query,
          turn.key,
        )
        if (result.items.length) save(state)
        return json(result)
      })
    }
    if (action === "learn" || action === "import") {
      const { title, body, plugin } = b
      if (
        !clean(title, 120) ||
        !clean(body, 1400) ||
        (plugin !== undefined && (!clean(plugin, 64) || !version(plugin)))
      )
        return error("Use a short, non-sensitive lesson and an active plugin")
      const name = `ob-${title
        .toLowerCase()
        .replace(/[^\p{L}\d]+/gu, "-")
        .slice(
          0,
          80,
        )}-${hash(`${plugin ?? ""}:${[...words(title)].sort().join(" ")}`)}.md`
      const content = `# ${title}\n\n${body}`
      const job = serialize(key, async () => {
        const state = load()
        if (agent && !state.settings.enabled) return json({ disabled: true })
        const files = (await store.list()).files
        const existing = files.find(
          (f) =>
            f.id === name ||
            (state.settings.consolidate &&
              f.id.startsWith("ob-") &&
              f.id.endsWith(name.slice(-27))),
        )
        if (existing) return json({ id: existing.id, duplicate: true })
        if (!valid(name) || Buffer.byteLength(name) > 250)
          throw Error("Invalid title")
        await store.write(name, content, "create")
        const stats = initial(hash(content))
        if (plugin) {
          stats.plugin = plugin
          stats.version = version(plugin)
        }
        if (turn?.steps) stats.baseline = turn.steps
        state.stats[index(name)] = stats
        delete state.error
        save(state)
        return json({ id: name })
      })
      if (!agent) return await job
      void job.catch(() => {
        const s = load()
        s.error =
          "A background lesson could not be confirmed. Refresh to inspect."
        save(s)
      })
      return json({ queued: true }, { status: 202 })
    }
    if (action === "list") {
      const { files, partial } = await store.list()
      const state = load()
      return json({
        settings: state.settings,
        partial,
        error: state.error,
        items: files.map(({ id, modified }) => {
          const s = state.stats[index(id)] ?? initial("")
          return {
            id,
            modified,
            ok: s.ok,
            failed: s.failed,
            verified: s.verified,
            baseline: s.baseline,
            lastSteps: s.lastSteps,
            plugin: s.plugin,
            promoted: s.promoted,
            status: lifecycle(s, modified, version(s.plugin), Date.now(), id),
          }
        }),
      })
    }
    if (!valid(id)) return error("Invalid experience name")
    return await serialize(key, async () => {
      const state = load(),
        k = index(id)
      const content = await store.read(id)
      if (content === null) return error("Experience missing", 404)
      const revision = hash(content)
      const prior = state.stats[k]
      const s =
        prior?.revision === revision
          ? prior
          : {
              ...initial(revision),
              disabled: prior?.disabled,
              plugin: prior?.plugin,
              version: prior?.version,
            }
      if (action === "read")
        return json({ body: redactSecrets(content), revision })
      if (action === "result" && turn) {
        if (
          !state.settings.enabled ||
          typeof b.result !== "string" ||
          !["ok", "failed", "invalid"].includes(b.result) ||
          s.disabled ||
          s.promoted ||
          (s.plugin && version(s.plugin) !== s.version) ||
          !s.offered?.includes(turn.key)
        )
          return error("No matching recall", 409)
        if (!s.turns.includes(turn.key)) {
          outcome(s, turn.key, b.result === "ok", turn.steps)
          if (b.result === "invalid") s.invalid = true
        }
      } else {
        if (revision !== b.revision)
          return error("Lesson changed. Refresh before editing.", 409)
        if (action === "delete" && b.confirm === id) {
          await store.remove(id)
          delete state.stats[k]
          save(state)
          return json({ deleted: true })
        }
        if (action === "edit" && clean(b.body, 16000)) {
          await store.write(id, b.body, "replace")
          Object.assign(s, initial(hash(b.body)), {
            promoted: undefined,
            offered: [],
            baseline: undefined,
            lastSteps: undefined,
          })
        } else if (action === "disable" || action === "enable")
          s.disabled = action === "disable"
        else if (action === "verify") {
          if (s.plugin && !version(s.plugin)) return error("Plugin unavailable")
          s.version = version(s.plugin)
          s.verified = Date.now()
          s.streak = 0
          s.invalid = false
        } else if (action === "promoted" && clean(b.name, 64))
          s.promoted = b.name
        else return error("Invalid operation")
      }
      state.stats[k] = s
      save(state)
      return json({ ok: true })
    })
  } catch {
    return error("Experience unavailable. Check OpenViking health.", 503)
  }
}
