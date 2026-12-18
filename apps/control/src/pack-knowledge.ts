import type { Db } from "@open-bot/db"
import { packKnowledgeUri } from "./pack-resources-desktop"
import { catalog, type Pack } from "./pack-state"
import { teamMode } from "./team"
import { buildPrincipal, gatewayWrite } from "./viking-gateway"
import { resolveSharedVikingUpstream } from "./viking-target"

// The immutable live revision holds the payload. The cursor is separate from
// the catalog so a worker acknowledgement never changes an editor's version.
type Work = { revision: number; actor: string; index: number; error?: string }
const key = (id: string) => `pack_knowledge:${id}`
const documents = (p: Pack) =>
  p.history[p.live - 1]?.content.resources.documents?.filter(
    (d) => d.mode === "knowledge",
  ) ?? []
export function knowledge(db: Db, id: string): Work | null {
  return JSON.parse(db.getSetting(key(id)) || "null")
}
export function queueKnowledge(
  db: Db,
  p: Pack,
  actor: string,
  deleted: boolean,
) {
  const pending = !deleted && documents(p).length > 0
  db.setSetting(
    key(p.id),
    pending ? JSON.stringify({ revision: p.live, actor, index: 0 }) : "",
  )
  return pending
}

const running = new WeakMap<Db, Map<string, Promise<void>>>()
export function drainKnowledge(
  db: Db,
  id: string,
  resolve = resolveSharedVikingUpstream,
  write = gatewayWrite,
) {
  const jobs = running.get(db) ?? new Map<string, Promise<void>>()
  running.set(db, jobs)
  const previous = jobs.get(id)
  if (previous) return previous
  async function drain() {
    while (true) {
      const work = knowledge(db, id)
      if (!work) return
      const { revision, index, actor } = work
      const pack = catalog(db).packs.find((p) => p.id === id)
      if (!pack || pack.live !== revision) return
      const docs = documents(pack),
        doc = docs[index]
      if (!doc?.projectId) return
      const projectId = doc.projectId
      const current = () => {
        const next = knowledge(db, id)
        return next?.revision === revision && next.index === index
      }
      let error: string | undefined
      try {
        const upstream = await resolve(db)
        if (!current()) continue
        const user = db.userById(actor),
          project = db.vikingProjectById(projectId)
        if (
          !user ||
          user.disabled ||
          user.role !== "admin" ||
          teamMode(db) !== "team" ||
          !project ||
          project.archivedAt !== null
        ) {
          error =
            "Vérifiez le projet et les droits de l’administrateur ayant publié le pack."
        } else {
          // Header resolution can suspend inside the gateway. Check again at
          // dispatch; already dispatched replacements finish before newer ones.
          const guardedFetch = new Proxy(fetch, {
            apply(target, receiver, args) {
              if (
                !current() ||
                teamMode(db) !== "team" ||
                db.userById(actor)?.role !== "admin" ||
                db.userById(actor)?.disabled ||
                db.vikingProjectById(projectId)?.archivedAt !== null
              )
                throw Error("Publication obsolete")
              return Reflect.apply(target, receiver, args)
            },
          })
          const result = await write(
            {
              db,
              user,
              principal: buildPrincipal(db, user),
              upstream,
              fetchImpl: guardedFetch,
              publicBaseUrl: "",
            },
            packKnowledgeUri(project.slug, id, doc.name),
            { content: doc.content, mode: "replace", wait: false },
          )
          if (result.status < 200 || result.status >= 300)
            error = `Écriture refusée (HTTP ${result.status}).`
        }
      } catch {
        error = "Écriture OpenViking non confirmée."
      }
      const failed = db.atomic(() => {
        if (!current()) return false
        const next = error
          ? { ...work, error }
          : index + 1 < docs.length
            ? { revision, actor, index: index + 1 }
            : null
        db.setSetting(key(id), JSON.stringify(next))
        return !!error
      })
      if (failed) return
    }
  }
  const job = drain().finally(() => jobs.delete(id))
  jobs.set(id, job)
  return job
}
