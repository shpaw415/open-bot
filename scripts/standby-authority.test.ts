import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { sandboxFromBrokerToken } from "../apps/control/src/llm"
import {
  serviceAccess,
  serviceBroker,
} from "../apps/control/src/managed-services"
import { sha256 } from "../apps/control/src/passwords"
import { grants } from "../apps/control/src/plugin-services/grants"
import { resolveUserWebhookTarget } from "../apps/control/src/plugin-webhooks"
import {
  SERVICE_GENERATION_SETTING,
  SHARED_VIKING_ROOT_KEY_SETTING,
} from "../apps/control/src/runtime-keys"
import { vikingUserKey } from "../apps/control/src/viking-user"
import { cleanup, fixture } from "./fleet-fixture"
import { check } from "./offline-storage"
import { rotateStandbyAuthority } from "./standby-authority"

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function setup(mode: Parameters<typeof fixture>[0] = "personal") {
  const f = fixture(mode)
  const sql = new Database(f.database, { readwrite: true, create: false })
  cleanup.push(() => sql.close())
  const rotate = () =>
    sql.transaction(() => rotateStandbyAuthority(sql)).immediate()
  return { ...f, sql, rotate }
}

test("recovery rotates each local desktop and memory credential without rewriting upstream settings or logins", () => {
  for (const mode of ["managed", "external", "personal"] as const) {
    const { db, sql, rotate } = setup(mode)
    db.setSetting(SHARED_VIKING_ROOT_KEY_SETTING, "retained")
    const team = db.getSetting("team_config")
    sql.exec(
      "UPDATE desktops SET viking_api_key='provider',image_api_key='image';UPDATE users SET disabled=1 WHERE id='bob'",
    )
    expect(() => rotateStandbyAuthority(sql)).toThrow()
    expect(db.userIdByLlmToken("private")).toBeTruthy()
    const values = new Set<string>()
    for (let pass = 0; pass < 2; pass++) {
      rotate()
      for (const id of ["alice", "bob"]) {
        const d = db.desktop(id)
        check(d)
        expect(db.userIdByLlmToken(d.llmToken)).toBe(id)
        expect(vikingUserKey(d.vikingKey)).not.toBe(vikingUserKey("private"))
        for (const value of [d.llmToken, d.opencodePassword, d.vikingKey]) {
          expect(value).toMatch(/^[a-f0-9]{64}$/)
          expect(values.has(value)).toBe(false)
          values.add(value)
        }
      }
      const shared = db.getSetting(SHARED_VIKING_ROOT_KEY_SETTING)
      check(shared)
      expect(shared).toMatch(/^[a-f0-9]{64}$/)
      expect(values.has(shared)).toBe(false)
      values.add(shared)
      expect(db.userIdByLlmToken("private")).toBeFalsy()
      expect(db.getSetting("team_config")).toBe(team)
      expect(db.userById("bob")?.disabled).toBe(true)
      expect(db.userById("alice")?.passwordHash).toBe("private")
      expect(
        sql.query("SELECT viking_api_key,image_api_key FROM desktops").values(),
      ).toEqual([
        ["provider", "image"],
        ["provider", "image"],
      ])
    }
  }
})

test("recovery retires sandbox routes, revokes invitations and app grants and keeps secured webhooks private", () => {
  const { db, sql, rotate } = setup()
  sql.exec(`INSERT INTO invites VALUES ('fresh',NULL,1,NULL),('used',NULL,2,3);
    INSERT INTO installed_plugins(id,user_id,plugin_id,version,manifest,enabled,webhook_token,created_at,updated_at)
    VALUES ('hook','alice','orders','1.0.0','{"dashboard":{"pages":{"entry":"server.js","public":true}}}',1,'before',1,1),
    ('off','bob','other','1.0.0','{}',0,NULL,1,1)`)
  for (const state of ["starting", "running", "error", "destroyed"]) {
    sql.run(
      `INSERT INTO sandbox_threads(id,user_id,session_id,profile,container,network,token_hash,state,created_at,expires_at,last_active_at)
      VALUES (?,'alice',?,'{}','container','network',?,?,1,5000,1)`,
      [state, state, sha256(state), state],
    )
  }
  const secret = (value: string | null) =>
    resolveUserWebhookTarget(db, "alice", "orders", value).kind
  expect(secret("before")).toBe("ok")
  const revision = db.installedPlugin("alice", "orders")?.frameRevision
  expect(sandboxFromBrokerToken(db, "running")?.userId).toBe("alice")
  for (const key of [
    "ai_grants:alice",
    "plugin_services:bob",
    "plugin_install_receipts:alice",
    "pack_grants:bob",
    "plugin_services_archive:bob",
  ])
    db.setSetting(key, "[1]")
  rotate()
  expect(db.getSetting(SHARED_VIKING_ROOT_KEY_SETTING)).toBeNull()
  expect(db.getSetting("ai_grants:alice")).toBeNull()
  expect(grants(db, "bob")).toEqual([])
  for (const key of [
    "plugin_install_receipts:alice",
    "pack_grants:bob",
    "plugin_services_archive:bob",
  ])
    expect(db.getSetting(key)).toBe("[1]")
  expect(db.liveSandboxes()).toEqual([])
  for (const state of ["starting", "running", "error", "destroyed"]) {
    expect(db.sandboxBySession(state)?.state).toBe("destroyed")
    expect(db.sandboxByTokenHash(sha256(state))).toBeNull()
  }
  expect(db.takeInvite("fresh")).toBeNull()
  expect(sql.query("SELECT code,used_at FROM invites").values()).toEqual([
    ["used", 3],
  ])
  const app = db.installedPlugin("alice", "orders")
  check(app?.webhookToken)
  expect(app.enabled).toBe(false)
  expect(app.frameRevision).not.toBe(revision)
  expect(app.webhookToken).toMatch(/^[a-f0-9]{64}$/)
  expect(db.installedPlugin("bob", "other")?.webhookToken).toBeNull()
  sql.exec("UPDATE installed_plugins SET enabled=1 WHERE id='hook'")
  expect(secret(null)).toBe("not_found")
  expect(secret("before")).toBe("not_found")
  expect(secret(app.webhookToken)).toBe("ok")
})

test("retained managed AI pairing cannot authenticate a prior container or a request crossing rotation", async () => {
  const { db, rotate } = setup()
  const key = "retained"
  db.setSetting("managed_ai:alice", key)
  db.setSetting("managed_ai:alice:suite", "1")
  const access = () => {
    const service = serviceAccess(db, "alice", "memory")
    check(service)
    return service
  }
  const before = access()
  expect(before.token).toBe(
    createHmac("sha256", key).update(`personal${before.path}`).digest("hex"),
  )
  function post(token: string, during?: () => void) {
    const url = new URL(`http://control${before.path}/embeddings`)
    const request = new Request(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{}",
    })
    if (during)
      request.json = async () => {
        during()
        return {}
      }
    return serviceBroker(request, db, url)
  }
  const original = globalThis.fetch
  let dispatched = 0
  globalThis.fetch = (async (_url, init) => {
    dispatched++
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${key}`,
    )
    return Response.json({ data: [] })
  }) as typeof fetch
  try {
    expect((await post(before.token, rotate)).status).toBe(401)
    expect(db.getSetting("managed_ai:alice")).toBe(key)
    expect(access().token).not.toBe(before.token)
    expect((await post(before.token)).status).toBe(401)
    expect(dispatched).toBe(0)
    const second = access().token
    expect((await post(second)).status).toBe(200)
    expect(dispatched).toBe(1)
    rotate()
    expect((await post(second)).status).toBe(401)
    db.setSetting(SERVICE_GENERATION_SETTING, "")
    expect(serviceAccess(db, "alice", "memory")).toBeNull()
    expect(dispatched).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test("rotation covers multiple pages and the full signed SQLite rowid range", () => {
  const { sql, rotate } = setup()
  sql.exec(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<512)
    INSERT INTO sandbox_threads(rowid,id,user_id,profile,container,network,token_hash,state,created_at,expires_at,last_active_at)
    SELECT CASE n WHEN 1 THEN -9223372036854775808 WHEN 512 THEN 9223372036854775807 ELSE n END,
      's-'||n,'alice','{}','box','private','old','running',1,2,1 FROM history`)
  rotate()
  expect(
    sql
      .query(
        "SELECT count(DISTINCT token_hash) FROM sandbox_threads WHERE state='destroyed' AND token_hash<>'old'",
      )
      .values(),
  ).toEqual([[512]])
})

test("a second Team recovery invalidates every managed container scope including shared memory", () => {
  const { db, rotate } = setup("managed")
  db.setSetting("managed_ai_team", "retained")
  db.setSetting("managed_ai_team:suite", "1")
  const tokens = () =>
    [
      serviceAccess(db, "__team__", "memory"),
      serviceAccess(db, "alice", "memory"),
      serviceAccess(db, "alice", "navigation"),
      serviceAccess(db, "alice", "watchdog"),
    ].map((service) => {
      check(service)
      return service.token
    })
  const seen = new Set(tokens())
  for (let pass = 0; pass < 2; pass++) {
    rotate()
    for (const token of tokens()) {
      expect(seen.has(token)).toBe(false)
      seen.add(token)
    }
  }
})
