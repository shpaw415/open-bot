import type { CronJob, Db } from "@open-bot/db"
import {
  type DbIssue,
  PLUGIN_ID_PATTERN,
  type PluginDatabase,
  validatePluginDatabase,
} from "@open-bot/plugin-kit"
import {
  parseStoredPackTour,
  parseTour,
  type Tour,
} from "../../../packages/plugin-kit/src/tours"
import {
  nextCronTime,
  nextRunMs,
  normalizeCronRun,
  splitModelRef,
} from "./cron"
import { type McpEntry, validateMcpEntry } from "./mcp"
import { deployResources, namespace } from "./pack-resources-desktop"
import { getTeamConfig, teamMode } from "./team"
import { assertSkillInput, type SkillDetail } from "./viking-skills"

type Automation = {
  id: string
  name: string
  message?: string
  run?: "prompt" | "script" | "both" | "auto"
  script?: string
  everySeconds?: number
  cronExpr?: string
  scope?: "member" | "organization"
  executionUserId?: string
  recipients?: string[]
}
type Grant = { projectId: string; role?: "editor" | "viewer" }
export type PackDatabase = {
  id: string
  name?: string
  description?: string
  scope?: "pack" | "group" | "organization"
  groupId?: string
  plugins?: string[]
  schema: PluginDatabase
}
export type PackResources = {
  skills?: SkillDetail[]
  mcp?: Record<string, McpEntry>
  agentsMd?: string
  cron?: Automation[]
  tours?: Omit<Tour, "group" | "plugin">[]
  documents?: {
    name: string
    content: string
    mode?: "managed" | "template" | "knowledge"
    projectId?: string
  }[]
  projectGrants?: Grant[]
  databases?: PackDatabase[]
  defaults?: {
    model?: string
    thinkingEffort?: string
    ttsVoice?: string
    voiceLanguage?: string
    threadFolders?: string[]
  }
}
export type ResourcePack = {
  id: string
  name: string
  resources: PackResources
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(`Pack resources: ${reason}`)
}
function object(value: unknown, keys?: string[]) {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype,
    "expected an object",
  )
  if (keys)
    for (const k of Object.keys(value))
      check(keys.includes(k), `unexpected field ${k.slice(0, 60)}`)
}
function text(value: unknown, max = 100): asserts value is string {
  check(
    typeof value === "string" &&
      value.trim() &&
      value.length <= max &&
      !value.includes("\0"),
    `expected nonempty text up to ${max} characters`,
  )
}
function unique(key: string, seen: Set<string>) {
  text(key, 128)
  check(!seen.has(key), "duplicate resource identifier")
  seen.add(key)
}
function identifier(key: string) {
  check(
    typeof key === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,35}$/.test(key),
    "invalid resource identifier",
  )
}

export function validatePackResources(
  db: Db,
  resources: unknown,
): PackResources {
  object(resources, [
    "skills",
    "mcp",
    "agentsMd",
    "cron",
    "tours",
    "documents",
    "projectGrants",
    "databases",
    "defaults",
  ])
  check(
    Buffer.byteLength(JSON.stringify(resources)) <= 1_000_000,
    "pack exceeds 1 MB",
  )
  const r = structuredClone(resources) as PackResources
  for (const key of [
    "skills",
    "cron",
    "tours",
    "documents",
    "projectGrants",
  ] as const) {
    const items = r[key]
    if (items !== undefined)
      check(
        Array.isArray(items) && items.length <= 32,
        `${key} must be an array of up to 32 items`,
      )
  }
  if (r.agentsMd !== undefined) text(r.agentsMd, 64000)
  const seen = new Set<string>()
  for (const s of r.skills ?? []) {
    object(s, ["name", "description", "body"])
    identifier(s.name)
    unique(s.name, seen)
    text(s.description, 1024)
    text(s.body, 100000)
    assertSkillInput({ ...s, name: `pack-${s.name}` })
  }
  if (r.mcp !== undefined) {
    object(r.mcp)
    check(Object.keys(r.mcp).length <= 16, "too many MCP servers")
    for (const [name, entry] of Object.entries(r.mcp)) {
      identifier(name)
      object(entry, ["type", "command", "url", "enabled", "timeout"])
      const server = validateMcpEntry(entry)
      if (server.url) {
        const url = new URL(server.url)
        check(
          !url.username && !url.password && !url.search && !url.hash,
          "MCP URLs cannot contain credentials, queries or fragments",
        )
      }
      check(
        !/\{(?:env|file):/i.test(JSON.stringify(server)),
        "MCP substitutions are not supported",
      )
      r.mcp[name] = server
    }
  }
  seen.clear()
  for (const job of r.cron ?? []) {
    object(job, [
      "id",
      "name",
      "message",
      "run",
      "script",
      "everySeconds",
      "cronExpr",
      "scope",
      "executionUserId",
      "recipients",
    ])
    identifier(job.id)
    unique(job.id, seen)
    text(job.name, 80)
    check(
      job.scope === undefined ||
        job.scope === "member" ||
        job.scope === "organization",
      "invalid schedule scope",
    )
    if (job.scope === "organization") {
      if (job.recipients !== undefined)
        check(
          Array.isArray(job.recipients) &&
            job.recipients.every(
              (id) =>
                typeof id === "string" && db.userById(id)?.disabled === false,
            ),
          "invalid organization recipients",
        )
      text(job.executionUserId)
      check(
        db.userById(job.executionUserId)?.disabled === false,
        "unknown or disabled execution account",
      )
    } else
      check(
        job.executionUserId === undefined && job.recipients === undefined,
        "only organization jobs have an execution account",
      )
    check(
      (job.cronExpr !== undefined) !== (job.everySeconds !== undefined),
      "choose one schedule",
    )
    if (job.cronExpr !== undefined) {
      text(job.cronExpr)
      check(
        nextCronTime(job.cronExpr, Date.now()) !== null,
        "cron has no next run",
      )
    } else
      check(
        Number.isSafeInteger(job.everySeconds) &&
          job.everySeconds! >= 60 &&
          job.everySeconds! <= 31536000,
        "invalid interval",
      )
    const runKind = job.run ?? "prompt"
    check(
      ["prompt", "script", "both", "auto"].includes(runKind),
      "invalid run kind",
    )
    if (job.script !== undefined) text(job.script, 16000)
    if (job.message !== undefined) text(job.message, 16000)
    const run = normalizeCronRun({
      runKind,
      message: job.message ?? "",
      script: job.script ?? null,
    })
    if ("error" in run) throw Error(run.error)
    check(run.message === (job.message ?? "").trim(), "message too long")
  }
  seen.clear()
  for (const t of r.tours ?? []) unique(parseTour(t, "org").id, seen)
  seen.clear()
  for (const d of r.documents ?? []) {
    object(d, ["name", "content", "mode", "projectId"])
    unique(d.name, seen)
    check(
      /^[a-zA-Z0-9][a-zA-Z0-9_. -]*\.(md|txt|csv|json)$/i.test(d.name),
      "expected a plain document filename",
    )
    text(d.content, 500000)
    check(
      d.mode === undefined ||
        d.mode === "managed" ||
        d.mode === "template" ||
        (d.mode === "knowledge" &&
          !!d.projectId &&
          r.projectGrants?.some((g) => g.projectId === d.projectId)),
      "invalid document mode",
    )
  }
  seen.clear()
  for (const g of r.projectGrants ?? []) {
    object(g, ["projectId", "role"])
    unique(g.projectId, seen)
    check(
      db.vikingProjectById(g.projectId)?.archivedAt === null,
      "unresolved or archived project",
    )
    check(
      g.role === undefined || g.role === "editor" || g.role === "viewer",
      "expected viewer or editor",
    )
  }
  seen.clear()
  if (r.databases !== undefined) {
    check(
      Array.isArray(r.databases) && r.databases.length <= 16,
      "databases must be an array of up to 16 items",
    )
    for (const entry of r.databases) {
      object(entry, [
        "id",
        "name",
        "description",
        "scope",
        "groupId",
        "plugins",
        "schema",
      ])
      check(
        typeof entry.id === "string" && PLUGIN_ID_PATTERN.test(entry.id),
        "database id must match lowercase letters, digits and hyphens (2-63 chars)",
      )
      unique(entry.id, seen)
      if (entry.name !== undefined) text(entry.name, 80)
      if (entry.description !== undefined) {
        check(
          typeof entry.description === "string" &&
            entry.description.length <= 400 &&
            !entry.description.includes("\0"),
          "database description must be up to 400 characters",
        )
      }
      check(
        entry.scope === undefined ||
          entry.scope === "pack" ||
          entry.scope === "group" ||
          entry.scope === "organization",
        "database scope must be pack, group, or organization",
      )
      if (entry.scope === "group") {
        text(entry.groupId, 128)
      } else {
        check(
          entry.groupId === undefined,
          "database groupId is only allowed when scope is group",
        )
      }
      if (entry.plugins !== undefined) {
        check(
          Array.isArray(entry.plugins) && entry.plugins.length <= 32,
          "database plugins must be an array of up to 32 plugin IDs",
        )
        const pluginSeen = new Set<string>()
        for (const pid of entry.plugins) {
          check(
            typeof pid === "string" && PLUGIN_ID_PATTERN.test(pid),
            "invalid plugin ID in database plugins list",
          )
          unique(pid, pluginSeen)
        }
      }
      const issues: DbIssue[] = []
      check(
        validatePluginDatabase(entry.schema, `databases.${entry.id}.schema`, issues) &&
          issues.length === 0,
        issues[0]?.message ?? "invalid database schema",
      )
    }
  }
  const d = r.defaults
  if (d !== undefined) {
    object(d, [
      "model",
      "thinkingEffort",
      "ttsVoice",
      "voiceLanguage",
      "threadFolders",
    ])
    for (const k of [
      "model",
      "thinkingEffort",
      "ttsVoice",
      "voiceLanguage",
    ] as const)
      if (d[k] !== undefined) text(d[k], k === "model" ? 281 : 64)
    if (d.model)
      check(!("error" in splitModelRef(d.model)), "expected provider/model")
    if (d.threadFolders !== undefined) {
      check(
        Array.isArray(d.threadFolders) && d.threadFolders.length <= 32,
        "invalid thread folders",
      )
      seen.clear()
      for (const name of d.threadFolders) {
        text(name, 64)
        unique(name, seen)
      }
    }
  }
  return r
}

// Caller passes the complete authorized set, highest priority first. Defaults
// seed personal settings once; clearing a preference must survive another wake.
function seedDefaults(db: Db, userId: string, packs: ResourcePack[]) {
  const desktop = db.desktop(userId)
  if (!desktop) return
  const key = `pack_seeded:${userId}`
  const seeded = new Set<string>(JSON.parse(db.getSetting(key) ?? "[]"))
  const locked = getTeamConfig(db).lockModelPicker
  for (const p of packs) {
    const d = p.resources.defaults
    if (!d) continue
    if (!locked && d.model && !seeded.has("model")) {
      const ref = splitModelRef(d.model)
      if (
        !desktop.selectedProvider &&
        !desktop.selectedModel &&
        !("error" in ref)
      )
        db.setModel(userId, ref.providerId, ref.modelId)
      seeded.add("model")
    }
    if (!locked && d.thinkingEffort && !seeded.has("effort")) {
      if (!desktop.thinkingEffort)
        db.setThinkingEffort(userId, d.thinkingEffort)
      seeded.add("effort")
    }
    for (const k of ["ttsVoice", "voiceLanguage"] as const) {
      if (!d[k] || seeded.has(k)) continue
      const voice = db.getVoiceConfig(userId),
        field = k === "ttsVoice" ? k : "language"
      if (!voice[field]) db.setVoiceConfig(userId, { ...voice, [field]: d[k] })
      seeded.add(k)
    }
    for (const name of d.threadFolders ?? []) {
      const id = namespace(userId, p.id, "folder", name)
      if (seeded.has(id)) continue
      if (!db.threadDirs(userId).some((f) => f.id === id))
        db.createThreadDir({
          userId,
          id,
          name,
          projectId: null,
          createdAt: Date.now(),
        })
      seeded.add(id)
    }
  }
  if (seeded.size) db.setSetting(key, JSON.stringify([...seeded]))
}

/** Safe on sleeping accounts: no container access, no wake, no asynchronous gap. */
export function syncPackControlResources(
  db: Db,
  userId: string,
  packs: ResourcePack[],
): void {
  if (packs.length) check(teamMode(db) === "team", "team mode required")
  const grants = new Map<string, "viewer" | "editor">()
  const tours: Tour[] = []
  const jobs = new Map<string, CronJob>()
  for (const p of packs) {
    for (const g of p.resources.projectGrants ?? []) {
      if (grants.get(g.projectId) !== "editor")
        grants.set(g.projectId, g.role ?? "viewer")
    }
    for (const raw of p.resources.tours ?? []) {
      const tour = parseStoredPackTour(raw)
      tours.push({ ...tour, id: `pack.${namespace(p.id)}.${raw.id}` })
    }
    for (const j of p.resources.cron ?? []) {
      if (j.scope === "organization" && j.executionUserId !== userId) continue
      const id = namespace(userId, p.id, "cron", j.id)
      db.setSetting(
        `pack_delivery:${id}`,
        JSON.stringify({ pack: p.id, recipients: j.recipients ?? [] }),
      )
      jobs.set(id, {
        id,
        userId,
        name: `[${p.name}] ${j.name}`,
        enabled: true,
        message: j.message ?? "",
        kind: j.cronExpr ? "cron" : "every",
        cronExpr: j.cronExpr ?? null,
        everySeconds: j.everySeconds ?? null,
        atMs: null,
        deleteAfterRun: false,
        sessionId: null,
        createdAt: Date.now(),
        lastRunAt: null,
        nextRunAt: null,
        runCount: 0,
        lastError: null,
        providerId: null,
        modelId: null,
        personaId: null,
        runKind: j.run ?? "prompt",
        script: j.script ?? null,
      })
    }
  }
  db.setSetting(`pack_grants:${userId}`, JSON.stringify([...grants]))
  db.setSetting(`pack_tours:${userId}`, JSON.stringify(tours))
  const key = `pack_jobs:${userId}`
  const old: string[] = JSON.parse(db.getSetting(key) ?? "[]")
  for (const id of old)
    if (!jobs.has(id))
      db.updateCronJob(id, userId, { enabled: false, nextRunAt: null })
  // Record ownership before insert, so an interrupted sync can still revoke.
  db.setSetting(key, JSON.stringify([...jobs.keys()]))
  for (const job of jobs.values()) {
    const prev = db.cronJobById(job.id, userId)
    const same =
      prev?.enabled &&
      prev.cronExpr === job.cronExpr &&
      prev.everySeconds === job.everySeconds
    job.nextRunAt = same ? prev.nextRunAt : nextRunMs(job)
    if (prev) db.updateCronJob(job.id, userId, job)
    else db.createCronJob(job)
  }
  seedDefaults(db, userId, packs)
}

const running = new Map<string, Promise<void>>()
export async function syncPackResources(
  db: Db,
  userId: string,
  packs: ResourcePack[],
): Promise<void> {
  syncPackControlResources(db, userId, packs)
  const previous = running.get(userId)
  const run = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(() => deployResources(db, userId, packs))
  running.set(userId, run)
  try {
    await run
  } finally {
    if (running.get(userId) === run) running.delete(userId)
  }
}
