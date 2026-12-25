import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  embedding,
  withVikingFixture,
} from "../apps/control/src/nodes/storage-viking.test-support"
import { randomToken, sha256 } from "../apps/control/src/passwords"
import { SHARED_VIKING_ROOT_KEY_SETTING } from "../apps/control/src/runtime-keys"
import {
  ensureVikingAccount,
  ensureVikingUser,
  vikingUserKey,
} from "../apps/control/src/viking-user"
import { transfer } from "./copy-desktop-storage"
import { cleanup } from "./fleet-fixture"
import { identity, stat } from "./offline-storage"
import { managedMarker, personalMarker, recoverViking } from "./recover-viking"
import { storageFixture } from "./standby-fixture"

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

async function prepare(managed: boolean, live: boolean, company = false) {
  const account = company ? "company" : "proj_alpha"
  const previous = randomToken()
  const marker = `Open Bot recovery ${crypto.randomUUID()}`
  const volume = managed ? "ob-viking-team" : "alice-mem"
  const node = managed ? "b" : "a"
  const f = await storageFixture(
    managed ? "managed" : "personal",
    async ({ root, dir, db, database }) => {
      if (managed) {
        const sql = new Database(database)
        try {
          sql.run(
            "UPDATE viking_projects SET account_id=?, archived_at=? WHERE id='proj'",
            ["proj_alpha", company ? 1 : null],
          )
        } finally {
          sql.close()
        }
      }
      db.rotateDesktopTokens("alice", {
        vikingKey: previous,
        llmToken: randomToken(),
        opencodePassword: randomToken(),
      })
      if (managed) db.setSetting(SHARED_VIKING_ROOT_KEY_SETTING, previous)
      const desktop = db.desktop("alice")
      if (!desktop) throw Error()
      const source = join(root, node, volume)
      if (!live) {
        const context = join(source, "vectordb/context")
        mkdirSync(context, { recursive: true })
        writeFileSync(
          join(context, "collection_meta.json"),
          JSON.stringify({
            CollectionName: "context",
            Description: `Context\n[openviking.embedding]\n${JSON.stringify(embedding)}`,
            Fields: [
              {
                FieldName: "vector",
                FieldType: "vector",
                Dim: embedding.dimension,
              },
            ],
          }),
        )
        return
      }
      await withVikingFixture(
        desktop,
        join(dir, "original.conf"),
        managed,
        (boot) =>
          boot(source, async (url) => {
            if (managed)
              await ensureVikingAccount(url, previous, account, "ob_admin")
            else await ensureVikingUser(url, previous)
            const res = await fetch(`${url}/api/v1/content/write`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-api-key": managed ? previous : vikingUserKey(previous),
                ...(managed
                  ? {
                      "x-openviking-account": account,
                      "x-openviking-user": "ob_admin",
                      "x-openviking-role": "admin",
                    }
                  : {}),
              },
              body: JSON.stringify({
                uri: managed ? managedMarker : personalMarker,
                content: marker,
                mode: "create",
                wait: true,
              }),
            })
            expect(res.status).toBe(200)
            expect((await res.json()).status).toBe("ok")
          }),
      )
    },
  )
  await f.promote()
  await f.run({ node })
  await f.run({ node, action: "verify-node" })
  const db = new Database(join(f.control, "open-bot.sqlite"), {
    readonly: true,
  })
  const key = managed
    ? db
        .query("SELECT value FROM app_settings WHERE key=?")
        .values(SHARED_VIKING_ROOT_KEY_SETTING)[0]?.[0]
    : db
        .query("SELECT viking_key FROM desktops WHERE user_id='alice'")
        .values()[0]?.[0]
  db.close()
  if (typeof key !== "string" || key === previous) throw Error()
  const secret = join(f.dir, "old")
  writeFileSync(secret, previous, { mode: 0o600 })
  const path = join(f.dir, "memory.json")
  const socket = join(f.dir, "relay.sock")
  function run(changes: Record<string, unknown> = {}) {
    writeFileSync(
      path,
      JSON.stringify({
        action: company
          ? "verify-company"
          : managed
            ? "verify-managed"
            : "rotate-personal",
        scope: company ? "company" : managed ? "proj" : "alice",
        embedding,
        previousSha256: sha256(previous),
        markerSha256: sha256(marker),
        verifySha256: sha256(readFileSync(f.nodePath, "utf8")),
        socket,
        socketId: identity(stat(socket)),
        ...changes,
      }),
      { mode: 0o600 },
    )
    return recoverViking([f.nodePath, f.path, path, secret], f.id)
  }
  return {
    ...f,
    previous,
    key,
    marker,
    socket,
    run,
    volume: join(f.destination, node, volume),
    approval: path,
  }
}

for (const mode of ["personal", "managed", "company"]) {
  const managed = mode !== "personal"
  test.skipIf(process.env.TEST_NODE_VIKING !== "1")(
    `real ${mode} OpenViking rejects old authority and reads restored data after restart`,
    async () => {
      const f = await prepare(managed, true, mode === "company")
      const desktop = f.db.desktop("alice")
      if (!desktop) throw Error()
      const work = join(f.dir, "working")
      mkdirSync(work)
      transfer([`${f.volume}/`], work, false)
      transfer([`${f.volume}/`], work, true)
      await withVikingFixture(
        { ...desktop, vikingKey: f.key },
        join(f.dir, "recovered.conf"),
        managed,
        async (boot) => {
          for (const restart of [false, true])
            await boot(work, async (url) => {
              const server = Bun.serve({
                unix: f.socket,
                async fetch(req) {
                  const path = new URL(req.url)
                  return fetch(url + path.pathname + path.search, {
                    method: req.method,
                    headers: req.headers,
                    body: (await req.text()) || undefined,
                    redirect: "error",
                  })
                },
              })
              try {
                const result = await f.run(
                  restart && !managed ? { action: "verify-personal" } : {},
                )
                expect(result).toEqual({
                  ok: true,
                  status: managed || restart ? "verified" : "rotated",
                })
              } finally {
                await server.stop(true)
              }
            })
        },
      )
    },
    180000,
  )
}

test("rejects plans, role mismatches, socket replacement and incompatible indexes before sending credentials", async () => {
  const f = await prepare(false, false)
  let calls = 0
  const server = Bun.serve({
    unix: f.socket,
    fetch() {
      calls++
      return new Response(null, { status: 500 })
    },
  })
  try {
    for (const input of [
      { scope: "bob" },
      { action: "verify-managed" },
      { action: "delete" },
      { socketId: "1:2" },
      { previousSha256: randomToken() },
      { verifySha256: randomToken() },
      { embedding: { ...embedding, model: "wrong" } },
      { markerSha256: "malformed" },
    ])
      await expect(f.run(input)).rejects.toThrow()
    expect(calls).toBe(0)
  } finally {
    await server.stop(true)
  }
})

test("never retries a rotation, deletes a user, follows a redirect or reports success after authority changes", async () => {
  const f = await prepare(false, false)
  let fault = ""
  let writes = 0
  let calls = 0
  const ok = (result: unknown) => Response.json({ status: "ok", result })
  const deny = () => new Response(null, { status: 401 })
  const server = Bun.serve({
    unix: f.socket,
    async fetch(req) {
      calls++
      const path = new URL(req.url).pathname
      const token = req.headers.get("x-api-key")
      if (path === "/api/v1/admin/accounts") {
        if (token === f.previous) return fault === "old-root" ? ok([]) : deny()
        if (token !== f.key) return deny()
        if (fault === "redirect")
          return Response.redirect("http://localhost/other", 307)
        if (fault === "large") return ok("x".repeat(65536))
        return ok([{ account_id: "desktop", status: "active" }])
      }
      if (path === "/api/v1/content/read" && req.method === "GET") {
        if (token === vikingUserKey(f.previous)) {
          if (writes > 0 && fault !== "old-user") return deny()
          if (fault === "server") return new Response(null, { status: 500 })
          return ok(fault === "wrong-marker" ? "wrong" : f.marker)
        }
        if (token === vikingUserKey(f.key)) {
          if (writes === 0) {
            if (fault === "withdrawn") writeFileSync(f.approval, "{}")
            if (fault === "drift")
              writeFileSync(join(f.volume, "marker"), "changed")
            return deny()
          }
          return ok(fault === "changed" ? "wrong" : f.marker)
        }
      }
      if (
        req.method === "POST" &&
        path === "/api/v1/admin/accounts/desktop/users/agent/key" &&
        token === f.key &&
        (await req.json()).seed === f.key
      ) {
        writes++
        if (fault === "uncertain") return new Response(null, { status: 503 })
        return ok({
          user_key: fault === "wrong-key" ? "wrong" : vikingUserKey(f.key),
        })
      }
      writes += 100
      return new Response(null, { status: 500 })
    },
  })
  try {
    for (fault of [
      "redirect",
      "large",
      "old-root",
      "server",
      "wrong-marker",
      "withdrawn",
      "near-expiry",
      "uncertain",
      "wrong-key",
      "old-user",
      "changed",
      "drift",
    ]) {
      calls = 0
      writes = 0
      if (fault === "near-expiry") {
        writeFileSync(
          f.nodePath,
          JSON.stringify({
            ...f.plan,
            action: "verify-node",
            expiresAt: Date.now() + 15000,
          }),
        )
      } else {
        writeFileSync(
          f.nodePath,
          JSON.stringify({ ...f.plan, action: "verify-node" }),
        )
      }
      await expect(f.run()).rejects.toThrow()
      expect(calls).toBeGreaterThan(0)
      expect(writes).toBe(
        ["uncertain", "wrong-key", "old-user", "changed"].includes(fault)
          ? 1
          : 0,
      )
    }
  } finally {
    await server.stop(true)
  }
})

test("managed checks use the approved project and never write even if the old root still reads it", async () => {
  const f = await prepare(true, false)
  let accepted = true
  let writes = 0
  let reads = 0
  let requests = 0
  const server = Bun.serve({
    unix: f.socket,
    fetch(req) {
      requests++
      if (req.method !== "GET") writes++
      const admin = new URL(req.url).pathname === "/api/v1/admin/accounts"
      const old = req.headers.get("x-api-key") === f.previous
      if (old && (admin || !accepted))
        return new Response(null, { status: 403 })
      if (admin)
        return Response.json({
          status: "ok",
          result: [{ account_id: "proj_alpha", status: "active" }],
        })
      if (
        req.headers.get("x-openviking-account") !== "proj_alpha" ||
        req.headers.get("x-openviking-user") !== "ob_admin"
      )
        return new Response(null, { status: 400 })
      reads++
      return Response.json({ status: "ok", result: f.marker })
    },
  })
  try {
    await expect(f.run()).rejects.toThrow()
    expect(reads).toBe(1)
    accepted = false
    expect(await f.run()).toEqual({ ok: true, status: "verified" })
    expect(reads).toBe(2)
    const beforeMismatch = requests
    const sql = new Database(join(f.control, "open-bot.sqlite"))
    try {
      sql.exec("UPDATE viking_projects SET account_id='company'")
    } finally {
      sql.close()
    }
    await expect(f.run()).rejects.toThrow()
    expect(requests).toBe(beforeMismatch)
    expect(writes).toBe(0)
  } finally {
    await server.stop(true)
  }
})
