import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import {
  bootstrapEmail,
  bootstrapLoginHash,
  bootstrapPending,
  consumeBootstrap,
  issueBootstrap,
} from "./admin-bootstrap"
import { hashPassword, sha256, verifyPassword } from "./passwords"
import { createServer } from "./server"

function fixture(path = ":memory:") {
  const db = openDatabase(path)
  db.createUser({
    id: crypto.randomUUID(),
    email: bootstrapEmail,
    role: "admin",
    disabled: false,
    mustChangePassword: true,
    createdAt: Date.now(),
    passwordHash: bootstrapPending,
  })
  return db
}

test("first sign-in works once, recovery cancels unfinished setup, ordinary reset stays separate", async () => {
  const db = fixture()
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit() {} } as never,
    { port: 0 },
  )
  const origin = `http://127.0.0.1:${server.port}`
  const post = (password: string, cookie?: string) =>
    fetch(origin + (cookie ? "/api/auth/credentials" : "/api/auth/login"), {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({ email: bootstrapEmail, password }),
    })
  try {
    const password = issueBootstrap(db)!
    expect(password).toMatch(/^[a-f0-9]{64}$/)
    const stored = db.userByEmail(bootstrapEmail)!.passwordHash
    expect(stored).not.toContain(password)
    expect(await verifyPassword(password, stored)).toBe(false)
    const results = await Promise.all([post(password), post(password)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 401])
    const cookie = results
      .find((r) => r.ok)!
      .headers.getSetCookie()[0]
      .split(";")[0]
    expect(db.userByEmail(bootstrapEmail)!.passwordHash).toBe(bootstrapPending)
    expect((await post(password)).status).toBe(401)
    const replacement = issueBootstrap(db)!
    expect([401, 409]).toContain((await post("stale-password", cookie)).status)
    const login = await post(replacement)
    expect(login.status).toBe(200)
    const setupCookie = login.headers.getSetCookie()[0]
    expect(setupCookie).toContain("Max-Age=900")
    const fresh = setupCookie.split(";")[0]
    const setupHash = sha256(fresh.split("=")[1])
    expect(db.sessionByHash(setupHash)!.expiresAt).toBeLessThanOrEqual(
      Date.now() + 900_000,
    )
    const desktop = await fetch(origin + "/desktop/view", {
      headers: { cookie: fresh },
    })
    expect(desktop.status).toBe(403)
    const changed = await post("private-password", fresh)
    expect(changed.status).toBe(200)
    const session = changed.headers.getSetCookie()[0].split(";")[0]
    expect(session).not.toEqual(fresh)
    expect(db.sessionByHash(setupHash)).toBeNull()
    expect(
      db.sessionByHash(sha256(session.split("=")[1]))!.expiresAt,
    ).toBeGreaterThan(Date.now() + 900_000)
    expect(issueBootstrap(db)).toBeNull()
    const current = db.userByEmail(bootstrapEmail)!
    expect(current.mustChangePassword).toBe(false)
    db.forcePasswordReset(current.id)
    expect(issueBootstrap(db)).toBeNull()
    expect((await post("private-password")).status).toBe(200)
  } finally {
    await server.stop(true)
    db.close()
  }
})

test("expiry and reissue are checked inside the atomic login as well as before verification", () => {
  const db = fixture()
  try {
    const before = Date.now()
    issueBootstrap(db)
    const first = db.userByEmail(bootstrapEmail)!
    const expiry = Number(first.passwordHash.split(":")[1])
    expect(expiry).toBeGreaterThanOrEqual(before + 900_000)
    expect(expiry).toBeLessThanOrEqual(Date.now() + 900_000)
    expect(bootstrapLoginHash(first.passwordHash, expiry - 1)).not.toBe("")
    expect(bootstrapLoginHash(first.passwordHash, expiry)).toBe("")
    issueBootstrap(db)
    expect(consumeBootstrap(db, first, () => true)).toBeNull()
    db.setPendingPasswordHash(
      first.id,
      `bootstrap:1000000000000:${hashPassword("expired")}`,
    )
    expect(
      consumeBootstrap(db, db.userByEmail(bootstrapEmail)!, () => true),
    ).toBeNull()
    db.setDisabled(first.id, true)
    expect(issueBootstrap(db)).toBeNull()
  } finally {
    db.close()
  }
})

test("the local command refuses redirected output without rotating the stored hash", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-admin-"))
  const db = fixture(join(dir, "open-bot.sqlite"))
  try {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "../../../scripts/admin-bootstrap.ts"),
      ],
      {
        env: { ...process.env, DATA_DIR: dir },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("interactive terminal")
    expect(result.stdout.byteLength).toBe(0)
    expect(db.userByEmail(bootstrapEmail)!.passwordHash).toBe(bootstrapPending)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("concurrent registration reserves each invite and email exactly once", async () => {
  const db = fixture()
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit() {} } as never,
    { port: 0 },
  )
  const origin = `http://127.0.0.1:${server.port}`
  const register = (code: string, email: string) =>
    fetch(origin + "/api/auth/register", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ code, email, password: "a test password" }),
    }).then((res) => res.status)
  try {
    db.createInvite("one", null)
    expect(
      (
        await Promise.all([
          register("one", "a@example.test"),
          register("one", "b@example.test"),
        ])
      ).sort(),
    ).toEqual([200, 400])
    db.createInvite("two", null)
    db.createInvite("three", null)
    expect(
      (
        await Promise.all([
          register("two", "c@example.test"),
          register("three", "c@example.test"),
        ])
      ).sort(),
    ).toEqual([200, 409])
    expect(db.listInvites().filter((row) => !row.usedAt)).toHaveLength(1)
    expect(db.userCount()).toBe(3)
  } finally {
    await server.stop(true)
    db.close()
  }
})
