import { Database } from "bun:sqlite"
import { afterEach, expect, setSystemTime, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  openDatabase,
  pauseWorkerSnapshot,
  siteDigest,
  siteLimits,
} from "./index"

const cleanup: (() => void)[] = []
afterEach(() => {
  setSystemTime()
  for (const close of cleanup.splice(0).reverse()) close()
})
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "site-store-"))
  const path = join(dir, "control.sqlite")
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  function open(file = path) {
    const db = openDatabase(file)
    cleanup.push(() => db.close())
    return db
  }
  const db = open()
  for (const id of ["alice", "bob"])
    db.createUser({
      id,
      role: "user",
      email: `${id}@invalid`,
      passwordHash: "-",
      createdAt: 1,
      disabled: false,
      mustChangePassword: false,
    })
  const id = db.sites.create("alice", "Field notes")
  const raw = new Database(path)
  cleanup.push(() => raw.close())
  return { db, sites: db.sites, id, open, raw, dir }
}
const file = (path: string, content: string) => {
  const bytes = Buffer.from(content)
  return {
    path,
    bytes,
    digest: createHash("sha256").update(bytes).digest("hex"),
  }
}
const bundle = (content: string, spaFallback = false) => {
  const files = [file("index.html", content), file("main.css", "body{}")]
  return {
    name: "public",
    spaFallback,
    files,
    digest: siteDigest("public", spaFallback, files),
  }
}

test("owner and site checks isolate revisions, token authority, and promoted assets across two writers", () => {
  const { db, sites, id, open } = setup()
  const bob = sites.create("bob", "Field notes")
  const digest = "a".repeat(64)
  sites.token("alice", id, digest)
  expect(sites.deployOwner(id, digest)).toBe("alice")
  expect(sites.deployOwner(bob, digest)).toBeUndefined()
  expect(JSON.stringify(sites.list("alice"))).not.toContain(digest)
  expect(sites.list("bob").map((s) => s.id)).toEqual([bob])
  expect(() => sites.token("bob", id, null)).toThrow()
  expect(() => sites.upload("bob", id, bundle("no"))).toThrow()
  const first = db.atomic(() => sites.upload("alice", id, bundle("original")))
  expect(sites.upload("alice", id, bundle("original"))).toBe(first)
  expect(sites.route(first, true)).toMatchObject({
    id,
    build: first,
    public: false,
  })
  expect(sites.route(id, false)).toBeUndefined()
  const second = sites.upload("alice", id, bundle("changed", true))
  expect(() => sites.activate("bob", bob, 1, first, true)).toThrow()
  expect(() => sites.activate("bob", id, 1, first, true)).toThrow()
  expect(sites.file(bob, first, "index.html")).toBeUndefined()
  const another = open().sites
  sites.activate("alice", id, 1, first, true)
  expect(() => another.activate("alice", id, 1, second, true)).toThrow()
  expect(another.get(id)?.builds[0].promoted).toBeFalse()
  expect(another.route(id, false)).toMatchObject({
    build: first,
    generation: 2,
    public: true,
    spaFallback: false,
  })
  const pinned = another.file(id, first, "index.html")
  sites.activate("alice", id, 2, second, false)
  expect(another.route(id, false)).toMatchObject({
    build: second,
    generation: 3,
    public: false,
    spaFallback: true,
  })
  expect(new TextDecoder().decode(pinned?.bytes)).toBe("original")
  expect(
    new TextDecoder().decode(another.file(id, second, "index.html")?.bytes),
  ).toBe("changed")
  sites.activate("alice", id, 3, first, true)
  expect(another.route(id, false)?.build).toBe(first)
  sites.token("alice", id, null)
  expect(sites.deployOwner(id, digest)).toBeUndefined()
  expect(() => sites.remove("alice", id, 3)).toThrow()
  expect(() => sites.remove("bob", id, 4)).toThrow()
  sites.remove("alice", id, 4)
  expect(sites.get(id)).toBeUndefined()
  expect(sites.file(id, first, "index.html")).toBeUndefined()
  expect(sites.route(second, true)).toBeUndefined()
})

test("uploads cannot prune the live build or the last two rollback choices and expiration never revives a preview", () => {
  const { sites, id } = setup()
  const upload = (text: string) => sites.upload("alice", id, bundle(text))
  const saved = ["one", "two", "three"].map((name, i) => {
    const build = upload(name)
    sites.activate("alice", id, i + 1, build, true)
    return build
  })
  for (let i = 0; i < 8; i++) upload(`temp-${i}`)
  const preview = upload("candidate")
  const builds = sites.get(id)?.builds
  expect(builds).toHaveLength(5)
  expect(builds?.filter((b) => b.promoted).map((b) => b.id)).toEqual(
    [...saved].reverse(),
  )
  setSystemTime(new Date(Date.now() + 86400001))
  expect(sites.route(preview, true)).toBeUndefined()
  expect(() => sites.activate("alice", id, 4, preview, true)).toThrow()
  const fresh = upload("candidate")
  expect(fresh).not.toBe(preview)
  expect(sites.route(fresh, true)).toBeDefined()
  expect(sites.route(saved[2], true)).toBeUndefined()
  expect(sites.route(id, false)?.build).toBe(saved[2])
  sites.activate("alice", id, 4, saved[0], false)
  expect(sites.route(id, false)?.build).toBe(saved[0])
})

test("quota, corrupted files and failed writes leave the previous head and inventory intact", () => {
  const { sites, id, raw } = setup()
  const first = sites.upload("alice", id, bundle("live"))
  sites.activate("alice", id, 1, first, true)
  for (let i = 1; i < siteLimits.ownerSites; i++)
    sites.create("alice", String(i))
  expect(() => sites.create("alice", "extra")).toThrow("storage limit")
  for (let i = 1; i < siteLimits.builds; i++)
    sites.upload("alice", id, bundle(String(i)))
  const before = sites.get(id)
  const invalid = bundle("modified")
  invalid.files[0].bytes[0] = 0
  expect(() => sites.upload("alice", id, invalid)).toThrow()
  expect(() =>
    sites.upload("alice", id, bundle("x".repeat(siteLimits.fileBytes + 1))),
  ).toThrow("storage limit")
  raw.exec(`CREATE TRIGGER broken_asset BEFORE INSERT ON site_files WHEN NEW.path='main.css'
    BEGIN SELECT RAISE(ABORT,'storage failure'); END;`)
  expect(() => sites.upload("alice", id, bundle("broken"))).toThrow()
  expect(sites.get(id)).toEqual(before)
  expect(() => raw.exec("UPDATE site_files SET bytes=zeroblob(4)")).toThrow()
  const candidate = before?.builds[0].id ?? ""
  raw.run("DELETE FROM site_files WHERE build=? AND path='main.css'", [
    candidate,
  ])
  expect(() => sites.activate("alice", id, 2, candidate, true)).toThrow()
  expect(sites.route(id, false)).toMatchObject({ generation: 2, build: first })
})

test("backup and owner suspension revoke serving, preview and upload authority without erasing approved builds", () => {
  const { sites, id, open, raw, dir, db } = setup()
  const first = sites.upload("alice", id, bundle("home"))
  sites.activate("alice", id, 1, first, true)
  const digest = "b".repeat(64)
  sites.token("alice", id, digest)
  const backup = join(dir, "detached.sqlite")
  raw.run("VACUUM INTO ?", [backup])
  pauseWorkerSnapshot(backup)
  const snapshot = open(backup).sites
  expect(snapshot.route(id, false)).toBeUndefined()
  expect(snapshot.route(first, true)).toBeUndefined()
  expect(snapshot.deployOwner(id, digest)).toBeUndefined()
  expect(snapshot.get(id)).toMatchObject({
    generation: 3,
    public: false,
    active: null,
  })
  expect(() => snapshot.activate("alice", id, 2, first, true)).toThrow()
  snapshot.activate("alice", id, 3, first, false)
  expect(snapshot.route(id, false)?.public).toBeFalse()
  expect(sites.route(id, false)?.public).toBeTrue()
  db.setDisabled("alice", true)
  expect(() => sites.upload("alice", id, bundle("no"))).toThrow()
  db.setDisabled("alice", false)
  expect(sites.route(id, false)).toBeUndefined()
  expect(sites.route(first, true)).toBeUndefined()
  expect(sites.deployOwner(id, digest)).toBeUndefined()
  db.deleteUser("alice")
  expect(raw.query("SELECT id FROM hosted_sites").all()).toHaveLength(0)
  expect(raw.query("SELECT id FROM site_builds").all()).toHaveLength(0)
  expect(raw.query("SELECT path FROM site_files").all()).toHaveLength(0)
})

test("the instance file ceiling is shared across owners and retiring a build releases its budget", () => {
  const { sites, db, id } = setup()
  const files = Array.from({ length: siteLimits.files }, (_, i) =>
    file(`asset-${String(i).padStart(3, "0")}.txt`, "x"),
  )
  files[files.length - 1] = file("index.html", "Hi")
  function fill(site: string, owner: string, count: number) {
    for (let i = 0; i < count; i++) {
      const name = `build-${i}`
      sites.upload(owner, site, {
        name,
        spaFallback: false,
        files,
        digest: siteDigest(name, false, files),
      })
    }
  }
  db.atomic(() => {
    fill(id, "alice", siteLimits.builds)
    for (let i = 1; i < 12; i++) {
      const owner = i % 2 ? "bob" : "alice"
      fill(sites.create(owner, `site-${i}`), owner, siteLimits.builds)
    }
    const last = sites.create("bob", "last")
    fill(last, "bob", 4)
    expect((12 * siteLimits.builds + 4) * files.length).toBe(
      siteLimits.instanceFiles,
    )
    expect(() => sites.upload("bob", last, bundle("extra"))).toThrow(
      "storage limit",
    )
    sites.remove("alice", id, 1)
    expect(sites.upload("bob", last, bundle("extra"))).toBeDefined()
  })
}, 15000)

test("canonical domain reservations serialize overlapping names and reject stale checks on reassignment", () => {
  const { db, sites, id, open } = setup()
  const h = db.hosting
  const peer = open().hosting
  const other = sites.create("bob", "Other")
  const host = "www.notes.test"
  for (const invalid of [
    "*.test",
    "127.0.0.1",
    "EXAMPLE.ORG",
    "other.test.",
    "host:443",
    "host/path",
    "user@test.org",
  ]) {
    expect(() => h.claim("alice", id, 1, invalid)).toThrow()
  }
  expect(() => h.claim("bob", id, 1, host)).toThrow()
  const claim = h.claim("alice", id, 1, host)
  expect(sites.summary(id)).toEqual({ name: "Field notes", generation: 2 })
  expect(claim.proof).toMatch(/^[0-9a-f]{64}$/)
  expect(h.route(host)).toBeUndefined()
  for (const overlap of [host, "notes.test", `a.${host}`]) {
    expect(() => peer.claim("bob", other, 1, overlap)).toThrow()
  }
  expect(() => h.claim("alice", id, 1, "other.test")).toThrow()
  expect(() => h.detach("bob", id, 2, host)).toThrow()
  expect(() => h.detach("alice", id, 1, host)).toThrow()
  h.detach("alice", id, 2, host)
  const next = peer.claim("bob", other, 1, host)
  expect(next.id).not.toEqual(claim.id)
  expect(next.proof).not.toEqual(claim.proof)
  expect(h.checked(claim.id, 0, "active", Date.now() + 600000)).toBeFalse()
  expect(peer.domain(host)).toEqual(next)
  expect(h.domains(id)).toEqual([])
  expect(h.domains()).toEqual([next])
  expect(sites.get(other)?.generation).toBe(2)
  expect(h.audit(id).map((a) => a.event)).toEqual([
    "domain-detach",
    "domain-claim",
  ])
})

test("each listener rechecks on restart and the proof and TLS deadlines independently close routes", () => {
  const { db, sites, id, open } = setup()
  const h = db.hosting
  const host = "www.shop.test"
  const now = Date.now()
  setSystemTime(now)
  const claim = h.claim("alice", id, 1, host)
  const cert = now + 3600000
  expect(h.checked(claim.id, 0, "active", cert)).toBeTrue()
  expect(h.checked(claim.id, 0, "renewal-failed", 0)).toBeFalse()
  const rotated = h.claim("alice", id, 2, "www.rotation.test")
  expect(h.checked(rotated.id, 0, "active", cert)).toBeTrue()
  expect(h.checked(rotated.id, now, "active", now)).toBeTrue()
  expect(h.domain(rotated.host)?.status).toBe("renewal-failed")
  expect(h.route(rotated.host)).toBeUndefined()
  const fresh = open().hosting
  expect(fresh.route(host)).toBeUndefined()
  expect(h.route(host)?.site).toBe(id)
  setSystemTime(now + 600000)
  expect(h.route(host)).toBeUndefined()
  expect(fresh.checked(claim.id, now, "active", now + 605000)).toBeTrue()
  expect(fresh.route(host)?.site).toBe(id)
  expect(sites.get(id)?.generation).toBe(5)
  setSystemTime(now + 605000)
  expect(fresh.route(host)).toBeUndefined()
  expect(fresh.checked(claim.id, now + 600000, "renewal-failed", 0)).toBeTrue()
  expect(sites.get(id)?.generation).toBe(6)
  expect(fresh.checked(claim.id, now + 605000, "active", cert)).toBeTrue()
  const live = fresh.route(host)
  expect(live?.checkedAt).toBeGreaterThan(now + 605000)
  expect(
    fresh.checked(claim.id, live?.checkedAt ?? 0, "suspended", 0),
  ).toBeTrue()
  expect(fresh.route(host)).toBeUndefined()
  expect(sites.get(id)?.generation).toBe(7)
  expect(
    fresh.checked(claim.id, live?.checkedAt ?? 0, "active", cert),
  ).toBeFalse()
})

test("failed checks cannot extend a pending reservation or a suspended binding", () => {
  const { db, sites, id } = setup()
  const h = db.hosting
  const now = Date.now()
  setSystemTime(now)
  const start = Array.from({ length: 4 }, (_, i) =>
    h.claim("alice", id, i + 1, `www.site-${i}.test`),
  )
  expect(() => h.claim("alice", id, 5, "other.test")).toThrow()
  expect(h.checked(start[0].id, 0, "active", now + 86400000)).toBeTrue()
  setSystemTime(now + 5000)
  expect(h.checked(start[0].id, now, "suspended", 0)).toBeTrue()
  setSystemTime(now + 7000)
  expect(h.checked(start[0].id, now + 5000, "renewal-failed", 0)).toBeTrue()
  expect(h.checked(start[1].id, 0, "pending", 0)).toBeTrue()
  setSystemTime(now + 86400000)
  expect(h.domains(id).map((d) => d.id)).toEqual([start[0].id])
  expect(
    h.checked(start[1].id, now + 7000, "active", Date.now() + 10000),
  ).toBeFalse()
  setSystemTime(now + 86405000)
  expect(h.domains()).toEqual([])
  const other = sites.create("bob", "Another")
  expect(h.claim("bob", other, 1, start[0].host).proof).not.toBe(start[0].proof)
  expect(h.audit(id).filter((a) => a.event === "domain-expire")).toHaveLength(4)
})

test("visitor grants check active accounts and invalidate the site generation on removal, disable, reset or deletion", () => {
  const { db, sites, id } = setup()
  const h = db.hosting
  const grant = (generation: number, allow = true) =>
    h.viewer("alice", id, generation, "bob", allow)
  expect(() => h.viewer("bob", id, 1, "alice", true)).toThrow()
  expect(() => h.viewer("alice", id, 1, "alice", true)).toThrow()
  expect(() => h.viewer("alice", id, 1, "unknown", true)).toThrow()
  grant(1)
  expect(() => grant(1, false)).toThrow()
  expect(h.viewers(id)).toEqual(["bob"])
  expect(h.shared("bob")).toEqual([id])
  expect(h.allowed(id, "bob")).toBeTrue()
  grant(2, false)
  expect(h.allowed(id, "bob")).toBeFalse()
  grant(3)
  db.setDisabled("bob", true)
  expect(h.viewers(id)).toEqual([])
  expect(() => grant(5)).toThrow()
  db.setDisabled("bob", false)
  expect(h.shared("bob")).toEqual([])
  grant(5)
  db.forcePasswordReset("bob")
  expect(h.allowed(id, "bob")).toBeFalse()
  expect(() => grant(7)).toThrow()
  expect(sites.get(id)?.generation).toBe(7)
  const other = sites.create("alice", "Other")
  const account = db.userById("alice")
  if (!account) throw Error("Missing owner")
  db.createUser({
    ...account,
    id: "guest",
    email: "guest@invalid",
  })
  h.viewer("alice", other, 1, "guest", true)
  db.deleteUser("guest")
  expect(h.shared("guest")).toEqual([])
  expect(sites.get(other)?.generation).toBe(3)
})

test("site audit omits credentials and viewer identities and keeps only the last 50 changes", () => {
  const { db, sites, id, raw } = setup()
  const h = db.hosting
  const build = sites.upload("alice", id, bundle("private content"))
  sites.activate("alice", id, 1, build, true)
  sites.activate("alice", id, 2, build, false)
  h.viewer("alice", id, 3, "bob", true)
  const claim = h.claim("alice", id, 4, "www.example.test")
  const digest = "f".repeat(64)
  sites.token("alice", id, digest)
  sites.token("alice", id, null)
  const events = h.audit(id)
  expect(events.map((e) => e.event)).toEqual([
    "token-revoke",
    "token-rotate",
    "domain-claim",
    "viewer-add",
    "promote-private",
    "promote-public",
  ])
  for (const sensitive of [digest, claim.proof, "private content", "bob"])
    expect(JSON.stringify(events)).not.toContain(sensitive)
  for (let i = 0; i < 30; i++) {
    sites.token("alice", id, digest)
    sites.token("alice", id, null)
  }
  expect(h.audit(id)).toHaveLength(50)
  expect(raw.query("SELECT COUNT(*) AS n FROM site_audit").get()).toEqual({
    n: 50,
  })
  sites.remove("alice", id, 5)
  for (const table of ["site_viewers", "site_domains", "site_audit"])
    expect(raw.query(`SELECT 1 FROM ${table}`).get()).toBeNull()
})

test("restoring a backup or suspending the site owner requires new domain proof and viewer grants", () => {
  const { db, sites, id, dir, raw, open } = setup()
  const h = db.hosting
  h.viewer("alice", id, 1, "bob", true)
  const claim = h.claim("alice", id, 2, "www.notes.test")
  h.checked(claim.id, 0, "active", Date.now() + 86400000)
  const backup = join(dir, "snapshot.sqlite")
  raw.run("VACUUM INTO ?", [backup])
  pauseWorkerSnapshot(backup)
  const snapshot = open(backup).hosting
  expect(snapshot.domain(claim.host)).toBeUndefined()
  expect(snapshot.allowed(id, "bob")).toBeFalse()
  expect(h.route(claim.host)?.site).toBe(id)
  expect(h.allowed(id, "bob")).toBeTrue()
  db.setDisabled("alice", true)
  db.setDisabled("alice", false)
  expect(h.domain(claim.host)).toBeUndefined()
  expect(h.allowed(id, "bob")).toBeFalse()
  const generation = sites.get(id)?.generation ?? 0
  expect(h.claim("alice", id, generation, claim.host).proof).not.toBe(
    claim.proof,
  )
})

test("viewer capacity is site-scoped and removal frees one grant", () => {
  const { db, id } = setup()
  const user = db.userById("bob")
  if (!user) throw Error("Missing visitor")
  for (let i = 0; i < 32; i++) {
    const uid = `viewer-${i}`
    db.createUser({ ...user, id: uid, email: `${uid}@invalid` })
    db.hosting.viewer("alice", id, i + 1, uid, true)
  }
  expect(() => db.hosting.viewer("alice", id, 33, "bob", true)).toThrow()
  db.hosting.viewer("alice", id, 33, "viewer-0", false)
  db.hosting.viewer("alice", id, 34, "bob", true)
  expect(db.hosting.viewers(id)).toHaveLength(32)
  expect(db.hosting.allowed(id, "bob")).toBeTrue()
})
