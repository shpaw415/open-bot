import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabaseReader } from "@open-bot/db"
import { serveDesktopFleet } from "../../../../scripts/serve-desktop-fleet"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { binding } from "./protocol"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ob-read-"))
  const database = join(dir, "control.sqlite")
  const path = join(dir, "fleet.json")
  const access = join(dir, "access.json")
  const args = [database, path, access]
  const { db, store, placement, close } = fixture(database)
  const { owner, node, generation } = placement
  const login = account(db, owner)
  account(db, owner, "other")
  const bob = account(db, "bob")
  personalMemory(db, owner)
  const row = store.started(node, generation)
  const digest = binding(row)
  const grant = {
    owner,
    generation,
    digest,
    lifecycle: "/keys/supervisor",
    services: {
      chat: "/keys/chat",
      memory: "/keys/memory",
      screen: "/keys/screen",
    },
  }
  const host = {
    node,
    user: "node",
    address: "127.0.0.1",
    port: 2222,
    knownHosts: "/keys/known",
    grants: [grant],
  }
  writeFileSync(path, JSON.stringify([host]), { mode: 0o600 })
  const approval = {
    digest,
    revision: row.revision,
    tokenHash: login.sessionTokenHash,
    expiresAt: login.sessionExpiresAt,
  }
  const save = (value: unknown) =>
    writeFileSync(access, JSON.stringify(value), { mode: 0o600 })
  save([approval])
  return {
    db,
    store,
    row,
    args,
    database,
    approval,
    bob,
    save,
    start: () => serveDesktopFleet(args),
    cleanup() {
      close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("gateway readers cannot write and see logout without migrating or creating a database", () => {
  const { database, db, cleanup } = setup()
  const reader = openDatabaseReader(database)
  try {
    const missing = `${database}.missing`
    expect(() => openDatabaseReader(missing)).toThrow()
    expect(existsSync(missing)).toBe(false)
    expect(() => reader.setDisabled("alice", true)).toThrow()
    expect(db.userById("alice")?.disabled).toBe(false)
    db.setDisabled("alice", true)
    expect(reader.userById("alice")?.disabled).toBe(true)
  } finally {
    reader.close()
    cleanup()
  }
})

test("the operator must approve a particular login, assignment, current revision and bounded window", () => {
  const { db, start, approval, bob, save, cleanup } = setup()
  try {
    for (const value of [
      [],
      [approval, approval],
      [null],
      [{ ...approval, token: "private" }],
      [{ ...approval, tokenHash: bob.sessionTokenHash }],
      [{ ...approval, digest: "0".repeat(64) }],
      [{ ...approval, revision: 2 }],
      [{ ...approval, expiresAt: Date.now() - 1 }],
      [{ ...approval, expiresAt: Date.now() + 3600000 }],
    ]) {
      save(value)
      expect(start).toThrow()
    }
    save([approval])
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    expect(start).toThrow()
    db.setSetting("team_config", "{}")
    expect(start).toThrow()
    db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
    db.forcePasswordReset("alice")
    expect(start).toThrow()
  } finally {
    cleanup()
  }
})

test("only loopback dashboard reads can reach the gateway", async () => {
  const { start, cleanup, db } = setup()
  const gateway = start()
  const origin = `http://127.0.0.1:${gateway.port}`
  const headers = { origin, cookie: "ob_session=alice" }
  const url = `${origin}/api/opencode/session`
  try {
    for (const [extra, status] of [
      [{ origin: "https://other.invalid" }, 403],
      [{ host: "example.org" }, 403],
      [{ authorization: "Bearer private" }, 403],
      [{ cookie: "ob_session=other" }, 403],
      [{ cookie: "ob_session=alice; ob_session=other" }, 401],
      [{ cookie: "" }, 401],
    ] as const) {
      expect(
        (await fetch(url, { headers: { ...headers, ...extra } })).status,
      ).toBe(status)
    }
    expect(
      (await fetch(url, { headers: { cookie: headers.cookie } })).status,
    ).toBe(403)
    for (const path of [
      "/",
      "/api/desktop/start",
      "/api/desktop/stop",
      "/api/events",
      "/api/admin",
      "/llm/",
      "/api/skills",
    ]) {
      expect(
        (await fetch(origin + path, { headers, method: "POST" })).status,
      ).toBe(404)
    }
    expect(
      (await fetch(`${url}/ses_demo/prompt_async`, { headers, method: "POST" }))
        .status,
    ).toBe(400)
    db.setDisabled("alice", true)
    expect((await fetch(url, { headers })).status).toBe(403)
    await gateway.closed
  } finally {
    await gateway.close()
    cleanup()
  }
})

test("sleep, expiry and approval replacement retire even an idle gateway", async () => {
  for (const change of ["sleep", "expire", "replace"]) {
    const { start, cleanup, save, approval, store, row } = setup()
    if (change === "expire")
      save([{ ...approval, expiresAt: Date.now() + 350 }])
    const gateway = start()
    try {
      if (change === "sleep") store.desktopIntent(row, "sleeping")
      if (change === "replace") save([])
      await gateway.closed
    } finally {
      await gateway.close()
      cleanup()
    }
  }
}, 10000)

test("the executable redacts even malformed approval files", () => {
  const { args, save, cleanup } = setup()
  try {
    save([{ token: "do-not-print" }])
    const cli = join(
      import.meta.dir,
      "../../../../scripts/serve-desktop-fleet.ts",
    )
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", cli, ...args],
      { timeout: 5000 },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stdout.toString()).toBe("")
    expect(result.stderr.toString()).toBe("Desktop read gateway unavailable\n")
  } finally {
    cleanup()
  }
})
