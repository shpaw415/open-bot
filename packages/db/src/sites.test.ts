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
