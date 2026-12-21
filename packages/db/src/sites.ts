import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  type SiteProgram,
  type SiteWorker,
  validSiteProgram,
} from "../../hosting"
import { prepareSiteRoom, siteLiveStore } from "./site-live"

export const siteLimits = {
  files: 256,
  fileBytes: 2 * 1024 ** 2,
  buildBytes: 8 * 1024 ** 2,
  instanceBytes: 256 * 1024 ** 2,
  instanceFiles: 16384,
  builds: 5,
  ownerSites: 8,
  instanceSites: 128,
} as const

type FileDigest = { path: string; digest: string }
type Upload = {
  program?: SiteProgram
  name: string
  spaFallback: boolean
  digest: string
  files: (FileDigest & { bytes: Uint8Array })[]
}

export type SiteBuild = {
  worker?: SiteWorker
  id: string
  createdAt: number
  expiresAt: number
  promoted: boolean
  digest: string
  spaFallback: boolean
  files: (FileDigest & { size: number })[]
}

export type SiteRecord = {
  id: string
  owner: string
  name: string
  generation: number
  active: string | null
  public: boolean
  hasToken: boolean
  builds: SiteBuild[]
}

const unavailable = () => Error("Site or build unavailable")
const quota = () => Error("Site storage limit")
const hash = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex")

// Only the digest of the private entry point goes into the build inventory.
function metadata({
  entry,
  source,
  routes,
  database,
  live,
}: SiteProgram): SiteWorker {
  return {
    entry,
    routes: routes.map(({ method, path, handler, access }) => ({
      method,
      path,
      handler,
      access,
    })),
    database,
    live,
    sourceDigest: hash(source),
  }
}

// Files come in ascending ASCII path order, both from archive validation
// and when verifying the persisted inventory before promotion or restore.
export function siteDigest(
  name: string,
  spaFallback: boolean,
  files: readonly FileDigest[],
  program?: SiteProgram,
) {
  return hash(
    JSON.stringify([
      1,
      name,
      spaFallback,
      files.map((f) => [f.path, f.digest]),
      ...(program ? [metadata(program)] : []),
    ]),
  )
}

function validate(build: Upload) {
  const { files, name, spaFallback, digest, program } = build
  if (program !== undefined && !validSiteProgram(program)) throw unavailable()
  if (files.length > siteLimits.files) throw quota()
  let index = false,
    bytes = program ? Buffer.byteLength(program.source) : 0,
    last = ""
  for (const f of files) {
    if (f.bytes.byteLength > siteLimits.fileBytes) throw quota()
    bytes += f.bytes.byteLength
    if (bytes > siteLimits.buildBytes) throw quota()
    if (f.path <= last || f.path.length > 255 || hash(f.bytes) !== f.digest)
      throw unavailable()
    last = f.path
    if (f.path === "index.html" && f.bytes.byteLength) index = true
  }
  if (
    (!index && (!program || spaFallback)) ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ||
    typeof spaFallback !== "boolean" ||
    digest !== siteDigest(name, spaFallback, files, program)
  )
    throw unavailable()
  return bytes
}

function readProgram(sql: Database, build: string): SiteProgram | undefined {
  const row = sql
    .query<{ metadata: string; source: string }, [string]>(
      "SELECT metadata,source FROM site_programs WHERE build=?",
    )
    .get(build)
  if (!row) return
  const { sourceDigest, ...fields } = JSON.parse(row.metadata)
  const program = { ...fields, source: row.source }
  if (!validSiteProgram(program) || hash(row.source) !== sourceDigest)
    throw unavailable()
  return program
}

function verify(sql: Database, id: string, hasPrograms = true) {
  const row = sql
    .query<{ name: string; spa: number; digest: string }, [string]>(
      "SELECT name, spa_fallback AS spa, digest FROM site_builds WHERE id=?",
    )
    .get(id)
  if (!row) throw unavailable()
  const program = hasPrograms ? readProgram(sql, id) : undefined
  validate({
    ...row,
    program,
    spaFallback: row.spa === 1,
    files: sql
      .query<Upload["files"][number], [string]>(
        "SELECT path, digest, bytes FROM site_files WHERE build=? ORDER BY path",
      )
      .all(id),
  })
  return program
}

// Called on the detached control backup. A restored build can be promoted
// again, but no preview, public route or deployment credential is restored.
export function pauseSiteSnapshot(sql: Database) {
  if (
    !sql
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosted_sites'",
      )
      .get()
  )
    return
  const hasPrograms = !!sql
    .query(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='site_programs'",
    )
    .get()
  for (const { id } of sql
    .query<{ id: string }, []>("SELECT id FROM site_builds")
    .all())
    verify(sql, id, hasPrograms)
  if (hasPrograms)
    sql.exec("UPDATE site_rooms SET cursor_key=lower(hex(randomblob(32)))")
  // Pre-0051 backups contain no domain or visitor reservations.
  if (
    sql
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='site_domains'",
      )
      .get()
  )
    sql.exec("DELETE FROM site_domains; DELETE FROM site_viewers;")
  sql.exec(`UPDATE hosted_sites SET active=NULL,public=0,generation=generation+1,token_digest=NULL;
    UPDATE site_builds SET expires_at=0;`)
}

const owner =
  "JOIN users u ON s.owner=u.id AND u.disabled=0 AND u.must_change_password=0"
type Route = Pick<SiteRecord, "id" | "owner" | "generation"> & {
  build: string
  expiresAt: number
  spa: number
  visible: number
  dynamic: number
  digest: string
}

export function siteStore(sql: Database) {
  function siteFor(user: string, id: string) {
    if (
      !sql
        .query(
          `SELECT 1 FROM hosted_sites s ${owner} WHERE s.owner=? AND s.id=?`,
        )
        .get(user, id)
    )
      throw unavailable()
  }
  function get(id: string): SiteRecord | undefined {
    const row = sql
      .query<
        Pick<SiteRecord, "id" | "owner" | "name" | "generation" | "active"> & {
          visible: number
          token: number
        },
        [string]
      >(
        `SELECT s.id,s.owner,s.name,s.generation,s.active,s.public AS visible,s.token_digest IS NOT NULL AS token
      FROM hosted_sites s ${owner} WHERE s.id=?`,
      )
      .get(id)
    if (!row) return
    const builds = sql
      .query<
        Pick<SiteBuild, "id" | "createdAt" | "expiresAt" | "digest"> & {
          spa: number
          live: number
          worker: string | null
        },
        [string]
      >(
        `SELECT id,digest,created_at AS createdAt,expires_at AS expiresAt,spa_fallback AS spa,
        last_promotion IS NOT NULL AS live,
        (SELECT metadata FROM site_programs WHERE build=site_builds.id) AS worker FROM site_builds WHERE site=? ORDER BY rowid DESC`,
      )
      .all(id)
    const { visible, token, ...site } = row
    return {
      ...site,
      public: visible === 1,
      hasToken: token === 1,
      builds: builds.map(({ spa, live, worker, ...b }) => ({
        ...(worker ? { worker: JSON.parse(worker) } : {}),
        ...b,
        spaFallback: spa === 1,
        promoted: live === 1,
        files: sql
          .query<SiteBuild["files"][number], [string]>(
            "SELECT path,digest,length(bytes) AS size FROM site_files WHERE build=? ORDER BY path",
          )
          .all(b.id),
      })),
    }
  }
  function list(user: string) {
    const ids = sql
      .query<{ id: string }, [string]>(
        `SELECT s.id FROM hosted_sites s ${owner} WHERE s.owner=? ORDER BY s.rowid`,
      )
      .all(user)
    return ids.map(({ id }) => {
      const site = get(id)
      if (!site) throw unavailable()
      return site
    })
  }

  function create(user: string, name: string) {
    if (
      !name.trim() ||
      name.trim() !== name ||
      name.length > 80 ||
      /\p{Cc}/u.test(name) ||
      !sql
        .query(
          "SELECT 1 FROM users WHERE id=? AND disabled=0 AND must_change_password=0",
        )
        .get(user)
    )
      throw unavailable()
    if (
      sql
        .query("SELECT 1 FROM hosted_sites LIMIT 1 OFFSET ?")
        .get(siteLimits.instanceSites - 1) ||
      sql
        .query("SELECT 1 FROM hosted_sites WHERE owner=? LIMIT 1 OFFSET ?")
        .get(user, siteLimits.ownerSites - 1)
    )
      throw quota()
    const id = crypto.randomUUID()
    sql.run(
      "INSERT INTO hosted_sites(id,owner,name,generation,public) VALUES(?,?,?,1,0)",
      [id, user, name],
    )
    return id
  }

  function upload(user: string, id: string, build: Upload) {
    siteFor(user, id)
    const now = Date.now()
    const bytes = validate(build)
    const found = sql
      .query<{ id: string }, [string, string, number]>(
        "SELECT id FROM site_builds WHERE site=? AND digest=? AND expires_at>?",
      )
      .get(id, build.digest, now)
    if (found) return found.id
    // Keep the three most recent promotions even if an upload-only token
    // repeatedly pushes new builds. Pruning and replacement commit together.
    sql.run(
      `DELETE FROM site_builds WHERE id IN (
      SELECT id FROM site_builds WHERE site=? AND id NOT IN (
        SELECT id FROM site_builds WHERE site=? AND last_promotion IS NOT NULL
        ORDER BY last_promotion DESC LIMIT 3
      ) ORDER BY rowid ASC LIMIT MAX(0,(SELECT COUNT(*) FROM site_builds WHERE site=?)-?)
    )`,
      [id, id, id, siteLimits.builds - 1],
    )
    const usage = sql
      .query<{ n: number; total: number }, []>(
        `SELECT COUNT(*) AS n, COALESCE(SUM(length(bytes)),0) +
        (SELECT COALESCE(SUM(length(CAST(source AS BLOB))),0) FROM site_programs) AS total FROM site_files`,
      )
      .get()
    if (
      !usage ||
      usage.n + build.files.length > siteLimits.instanceFiles ||
      usage.total + bytes > siteLimits.instanceBytes
    )
      throw quota()

    const revision = crypto.randomUUID()
    sql.run(
      `INSERT INTO site_builds(id,site,name,digest,spa_fallback,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?)`,
      [
        revision,
        id,
        build.name,
        build.digest,
        Number(build.spaFallback),
        now,
        now + 86400000,
      ],
    )
    const insert = sql.query(
      "INSERT INTO site_files(build,path,digest,bytes) VALUES(?,?,?,?)",
    )
    for (const f of build.files) insert.run(revision, f.path, f.digest, f.bytes)
    if (build.program)
      sql.run(
        "INSERT INTO site_programs(build,metadata,source) VALUES(?,?,?)",
        [
          revision,
          JSON.stringify(metadata(build.program)),
          build.program.source,
        ],
      )
    return revision
  }

  function activate(
    user: string,
    id: string,
    generation: number,
    build: string,
    isPublic: boolean,
  ) {
    siteFor(user, id)
    // The expected generation covers the audience as well as the pointer.
    if (
      typeof isPublic !== "boolean" ||
      !Number.isSafeInteger(generation) ||
      !sql.run(
        `UPDATE site_builds SET last_promotion=? WHERE site=? AND id=?
        AND (last_promotion IS NOT NULL OR expires_at>?)`,
        [generation + 1, id, build, Date.now()],
      ).changes
    )
      throw unavailable()
    // A rollback can reattach an old handler to newer site data. Read only
    // its declared bindings before switching routes. Never reset live state
    // to make an older handler work, and keep static rollback available.
    const worker = verify(sql, build)
    if (worker?.database) data(id)
    if (worker?.live) prepareSiteRoom(sql, id)
    if (
      !sql.run(
        `UPDATE hosted_sites SET generation=generation+1,active=?,public=?
      WHERE id=? AND owner=? AND generation=?`,
        [build, Number(isPublic), id, user, generation],
      ).changes
    )
      throw unavailable()
  }

  function program(id: string, build: string) {
    const row = sql
      .query<{ name: string; spa: number; digest: string }, [string, string]>(
        "SELECT name,spa_fallback AS spa,digest FROM site_builds WHERE site=? AND id=?",
      )
      .get(id, build)
    if (!row) return
    const result = readProgram(sql, build)
    if (!result) return
    const files = sql
      .query<FileDigest, [string]>(
        "SELECT path,digest FROM site_files WHERE build=? ORDER BY path",
      )
      .all(build)
    if (siteDigest(row.name, row.spa === 1, files, result) !== row.digest)
      throw unavailable()
    return result
  }

  function notesJson(notes: string[]) {
    if (!Array.isArray(notes) || !notes.every((v) => typeof v === "string"))
      throw unavailable()
    const encoded = JSON.stringify(notes)
    if (Buffer.byteLength(encoded) > 1024) throw quota()
    return encoded
  }

  function data(id: string) {
    const row = sql
      .query<{ notes: string | null }, [string]>(
        `SELECT n.notes FROM hosted_sites s ${owner} LEFT JOIN site_notes n ON n.site=s.id WHERE s.id=?`,
      )
      .get(id)
    if (!row) throw unavailable()
    return row.notes === null ? "[]" : notesJson(JSON.parse(row.notes))
  }

  function seed(user: string, id: string, notes: string[]) {
    siteFor(user, id)
    sql.run(
      "INSERT INTO site_notes(site,notes) VALUES(?,?) ON CONFLICT(site) DO UPDATE SET notes=excluded.notes",
      [id, notesJson(notes)],
    )
  }

  return {
    ...siteLiveStore(sql),
    program: sql.transaction(program).deferred,
    seed: sql.transaction(seed).immediate,
    data,
    // Logical payload retained across builds. Room and receipt rows have
    // their own count limits. SQLite metadata and journals are not payload.
    storage(id: string) {
      const row = sql
        .query<{ bytes: number }, [string]>(
          `SELECT
          COALESCE((SELECT SUM(length(f.bytes)) FROM site_builds b JOIN site_files f ON f.build=b.id WHERE b.site=s.id),0) +
          COALESCE((SELECT SUM(length(CAST(p.source AS BLOB))) FROM site_builds b JOIN site_programs p ON p.build=b.id WHERE b.site=s.id),0) +
          COALESCE((SELECT length(CAST(n.notes AS BLOB)) FROM site_notes n WHERE n.site=s.id),0) AS bytes
        FROM hosted_sites s ${owner} WHERE s.id=?`,
        )
        .get(id)
      if (!row) throw unavailable()
      return row.bytes
    },
    create: sql.transaction(create).immediate,
    upload: sql.transaction(upload).immediate,
    activate: sql.transaction(activate).immediate,
    get: sql.transaction(get).deferred,
    list: sql.transaction(list).deferred,
    remove(user: string, id: string, generation: number) {
      if (
        !sql.run(
          `DELETE FROM hosted_sites WHERE owner=? AND id=? AND generation=?
          AND owner IN (SELECT id FROM users WHERE disabled=0 AND must_change_password=0)`,
          [user, id, generation],
        ).changes
      )
        throw unavailable()
    },
    token(user: string, id: string, digest: string | null) {
      if (digest !== null && !/^[a-f0-9]{64}$/.test(digest)) throw unavailable()
      if (
        !sql.run(
          `UPDATE hosted_sites SET token_digest=? WHERE owner=? AND id=?
        AND owner IN(SELECT id FROM users WHERE disabled=0 AND must_change_password=0)`,
          [digest, user, id],
        ).changes
      )
        throw unavailable()
    },
    // Viewer links and freshness checks do not need any build inventories.
    summary(id: string) {
      return (
        sql
          .query<Pick<SiteRecord, "name" | "generation">, [string]>(
            `SELECT s.name,s.generation FROM hosted_sites s ${owner} WHERE s.id=?`,
          )
          .get(id) ?? undefined
      )
    },
    ownerOf(id: string) {
      return sql
        .query<{ owner: string }, [string]>(
          `SELECT s.owner FROM hosted_sites s ${owner} WHERE s.id=?`,
        )
        .get(id)?.owner
    },
    deployOwner(id: string, digest: string) {
      return sql
        .query<{ owner: string }, [string, string]>(
          `SELECT s.owner FROM hosted_sites s ${owner} WHERE s.id=? AND s.token_digest=?`,
        )
        .get(id, digest)?.owner
    },
    route(id: string, preview: boolean) {
      const row = sql
        .query<
          Route,
          [string]
        >(`SELECT s.id,s.owner,s.generation,s.public AS visible,b.id AS build,b.digest,
        EXISTS(SELECT 1 FROM site_programs WHERE build=b.id) AS dynamic,b.spa_fallback AS spa,b.expires_at AS expiresAt
        FROM hosted_sites s ${owner} JOIN site_builds b ON b.site=s.id
        WHERE ${preview ? "b.id=?" : "s.id=? AND b.id=s.active"}`)
        .get(id)
      if (!row || (preview && row.expiresAt <= Date.now())) return
      const { visible, spa, dynamic, ...site } = row
      return {
        ...site,
        dynamic: dynamic === 1,
        public: !preview && visible === 1,
        spaFallback: spa === 1,
      }
    },
    file(id: string, build: string, path: string) {
      const file = sql
        .query<{ bytes: Uint8Array; digest: string }, [string, string, string]>(
          `SELECT f.bytes,f.digest FROM site_files f JOIN site_builds b ON b.id=f.build
        WHERE b.site=? AND b.id=? AND f.path=?`,
        )
        .get(id, build, path)
      if (!file || hash(file.bytes) !== file.digest) return
      return file
    },
  }
}
