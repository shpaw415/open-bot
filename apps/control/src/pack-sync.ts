import type { Db } from "@open-bot/db"
import { desktopPhase } from "./docker"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { drainKnowledge, knowledge } from "./pack-knowledge"
import { resizeLicenses } from "./pack-license"
import { syncPackPlugins } from "./pack-plugins"
import { syncPackControlResources, syncPackResources } from "./pack-resources"
import { namespace } from "./pack-resources-desktop"
import { audience, type Catalog, catalog, catalogKey } from "./pack-state"
import { sha256 } from "./passwords"
import { teamMode } from "./team"

type Receipt = {
  target: string
  applied: string
  state: string
  time: number
  error?: string
  files: boolean
  plugins: boolean
}
export function receipt(db: Db, id: string): Receipt | null {
  return JSON.parse(db.getSetting(`pack_sync:${id}`) ?? "null")
}
const tails = new Map<string, Promise<void>>()
export async function ensureEssentialPacks(db: Db, id: string) {
  if (!db.getSetting(catalogKey) || teamMode(db) !== "team") return
  const c = catalog(db)
  const { packs } = audience(db, c, id)
  const required = packs.filter((p) => p.essential)
  if (!required.length) return
  await (tails.get(id) ?? reconcile(db, c, id))
  const status = receipt(db, id)
  if (
    !required.every((p) =>
      status?.applied.split(",").includes(`${p.id}@${p.revision}`),
    )
  )
    throw new HttpError(
      503,
      "Essential team packs pending. Ask your administrator to retry synchronization.",
      "pack_pending",
    )
}
export function reconcile(
  db: Db,
  c: Catalog,
  id: string,
  force = false,
  ready = false,
  hub?: EventHub,
) {
  const old = receipt(db, id)
  const active = teamMode(db) === "team" && !db.userById(id)?.disabled
  const { packs, plugins } = audience(db, active ? c : { ...c, packs: [] }, id)
  const target = packs.map((p) => `${p.id}@${p.revision}`).join(",")
  if (!target && !old) return
  if (
    !force &&
    old?.target === target &&
    (old.state === "synced" || tails.has(id))
  )
    return
  const names: string[] = []
  const key = `pack_personas:${id}`
  const previous: string[] = JSON.parse(db.getSetting(key) ?? "[]")
  for (const p of packs)
    for (const item of p.personas) {
      const ref = `pack_origin:${id}:${p.id}:${item.id}`
      const pid =
        db.getSetting(ref) ||
        `team_${sha256(JSON.stringify([id, p.id, item.id])).slice(0, 32)}`
      const prefix = namespace(p.id)
      const row = {
        ...item,
        ...(!p.allowAdditions ? { skillsExtra: null, mcpExtra: null } : {}),
        id: pid,
        userId: id,
        skills:
          item.skills?.map((name) =>
            p.resources.skills?.some((s) => s.name === name)
              ? `${prefix}-${name}`
              : name,
          ) ?? null,
        mcp:
          item.mcp?.map((name) =>
            Object.hasOwn(p.resources.mcp ?? {}, name)
              ? `${prefix}-${name}`
              : name,
          ) ?? null,
      }
      if (db.personaById(pid, id)) db.updatePersona(pid, id, row)
      else
        db.createPersona({
          ...row,
          skillsExtra: null,
          mcpExtra: null,
          createdAt: Date.now(),
        })
      db.setSetting(`pack_owner:${id}:${pid}`, p.name)
      db.setSetting(
        `pack_persona_policy:${id}:${pid}`,
        JSON.stringify({ copy: p.allowCopies, extend: p.allowAdditions }),
      )
      names.push(pid)
    }
  for (const pid of previous)
    if (!names.includes(pid)) {
      db.deletePersona(pid, id)
      db.setSetting(`pack_owner:${id}:${pid}`, "")
    }
  db.setSetting(key, JSON.stringify(names))
  syncPackControlResources(db, id, packs)
  const files = packs.some((p) => Object.keys(p.resources).length > 0)
  const next: Receipt = {
    target,
    applied: old?.applied ?? "",
    state: "pending",
    time: Date.now(),
    files: files || !!old?.files,
    plugins: plugins.size > 0 || !!old?.plugins,
  }
  const save = () => db.setSetting(`pack_sync:${id}`, JSON.stringify(next))
  save()
  const current = () => receipt(db, id)?.target === target
  const job = (tails.get(id) ?? Promise.resolve())
    .then(async () => {
      if (!current()) return
      try {
        if (next.files || next.plugins) {
          if (!ready && (await desktopPhase(id)) !== "running") {
            next.state = "pending wake"
            return
          }
          if (!current()) return
          if (next.plugins)
            await syncPackPlugins(
              db,
              id,
              [...plugins.values()].map((v) => v.plugin),
            )
          if (!current()) return
          if (next.files) await syncPackResources(db, id, packs)
        }
        next.files = files
        next.plugins = plugins.size > 0
        next.applied = target
        next.state = "synced"
      } catch (e) {
        next.state = "failed"
        next.error =
          e instanceof HttpError
            ? e.message
            : "Desktop synchronization failed; retry"
      } finally {
        if (current()) {
          next.time = Date.now()
          save()
          hub?.emit(id, { type: "plugins.changed" })
          hub?.emit(id, { type: "catalog.changed" })
          hub?.emit(id, { type: "cron.changed" })
          hub?.emit(id, { type: "projects.changed" })
          hub?.emit(id, { type: "personas.changed" })
          if (next.state === "synced" && old?.applied !== target)
            hub?.emit(id, {
              type: "pack.notice",
              properties: {
                body:
                  packs.map((p) => `${p.name} v${p.revision}`).join(", ") ||
                  "Aucun pack actif",
              },
            })
        }
      }
    })
    .finally(() => {
      if (tails.get(id) === job) tails.delete(id)
    })
  tails.set(id, job)
  return job
}
export function refreshPacks(db: Db, hub?: EventHub, only?: string) {
  if (!db.getSetting(catalogKey)) return
  const c = catalog(db)
  if (!only) {
    for (const p of c.packs)
      if (knowledge(db, p.id))
        void drainKnowledge(db, p.id).catch(console.error)
    resizeLicenses(db)
  }
  for (const { id } of only ? [{ id: only }] : db.listUsers()) {
    try {
      const task = reconcile(db, c, id, !!only, !!only, hub)?.catch(
        console.error,
      )
      if (only) return task
    } catch (e) {
      console.error("Pack reconciliation", id, e)
    }
  }
}
