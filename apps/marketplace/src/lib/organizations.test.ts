import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as organizations from "../actions/api/organizations"
import { onRequestPost as checkout } from "../actions/api/plugins/[id]/checkout"
import { onRequestGet as artifact } from "../actions/api/plugins/[id]/artifact"
import * as seats from "../actions/api/plugins/[id]/entitlement"
import { SESSION_COOKIE, sha256Hex } from "./auth"
import { quote } from "./organizations"
import {
  hasLicense,
  getUserPurchases,
  markPurchasePaid,
  markPurchaseRefunded,
} from "./purchases"

test("tier prices are fixed bundles and unlimited has no seat count", () => {
  const plan = { model: "tiered" as const, tiers: [{ seats: 10, amount: 999 }] }
  expect(quote(plan, 9)).toBeNull()
  expect(quote(plan, 10)?.amount).toBe(999)
  expect(quote({ model: "unlimited", amount: 4999 }, null)?.seats).toBeNull()
  expect(quote({ model: "per-seat", amount: 50000 }, 5000)).toBeNull()
})

async function fixture() {
  const raw = new Database(":memory:")
  raw.exec("PRAGMA foreign_keys=ON")
  const dir = join(import.meta.dir, "../../migrations")
  for (const file of readdirSync(dir).sort())
    if (file.endsWith(".sql")) raw.exec(readFileSync(join(dir, file), "utf8"))
  const DB = {
    prepare(sql: string) {
      return {
        bind(...params: never[]) {
          const stmt = raw.prepare(sql)
          return {
            run: () => ({ meta: stmt.run(...params) }),
            first: () => stmt.get(...params),
            all: () => ({ results: stmt.all(...params) }),
          }
        },
      }
    },
    batch: (stmts: { run: () => unknown }[]) =>
      raw.transaction(() => stmts.map((s) => s.run()))(),
  } as unknown as D1Database
  raw.exec(`INSERT INTO plugins(id,name,description,author,repo,category,tags,latest_version,status,downloads,created_at,updated_at,owner_user_id,price_cents)
  VALUES ('tool','Tool','','author','u/r','tools','[]','1.0.0','approved',0,1,1,'author',499);
  INSERT INTO plugin_versions(plugin_id,version,manifest,created_at,security_status,artifact_key) VALUES ('tool','1.0.0','{"pricing":{"model":"one-time","amount":499,"organization":{"model":"per-seat","amount":200}}}',1,'pass','release');
  INSERT INTO payout_accounts VALUES ('author','acct_test',1,1,1,1);`)
  for (const user of ["admin", "other"]) {
    raw.run(
      "INSERT INTO market_users(id,created_at,last_login_at) VALUES (?,1,1)",
      [user],
    )
    raw.run("INSERT INTO auth_sessions VALUES (?,?,1,?)", [
      await sha256Hex(user),
      user,
      Date.now() + 60000,
    ])
  }
  for (const id of ["a", "b", "c", "foreign"])
    raw.run(
      "INSERT INTO api_keys(id,user_id,key_hash,created_at) VALUES (?,?,?,1)",
      [id, id === "foreign" ? "other" : "admin", await sha256Hex(`obm_${id}`)],
    )
  function context(
    body?: object,
    key?: string,
    query = "",
    user = "admin",
  ): never {
    const headers = key
      ? { authorization: `Bearer obm_${key}` }
      : { cookie: `${SESSION_COOKIE}=${user}` }
    return {
      env: {
        DB,
        STRIPE_SECRET_KEY: "test",
        RELEASES: { get: async () => ({ body: "release" }) },
      },
      params: { id: "tool" },
      request: new Request(`https://test.invalid/${query}`, {
        method: body ? "POST" : "GET",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    } as never
  }
  const { organizationId } = (await (
    await organizations.onRequestPost(
      context({ action: "create", name: "Company" }),
    )
  ).json()) as { organizationId: string }
  const mutate = (action: string, fields: object, user?: string) =>
    organizations.onRequestPost(
      context({ action, organizationId, ...fields }, undefined, "", user),
    )
  const reserve = (key: string, count: number) =>
    seats.onRequestPost(
      context({ seats: count }, key, `?organizationId=${organizationId}`),
    )
  return { DB, raw, context, organizationId, mutate, reserve }
}

test("administrator and registration boundaries", async () => {
  const { mutate, context } = await fixture()
  expect(
    (await mutate("register", { keyId: "foreign", name: "x" })).status,
  ).toBe(409)
  expect((await mutate("removeAdmin", { userId: "admin" })).status).toBe(409)
  expect(
    (await mutate("register", { keyId: "foreign", name: "x" }, "other")).status,
  ).toBe(403)
  expect((await mutate("addAdmin", { userId: "other" })).ok).toBe(true)
  expect(
    (await mutate("register", { keyId: "foreign", name: "x" }, "other")).ok,
  ).toBe(true)
  expect((await mutate("removeAdmin", { userId: "other" })).ok).toBe(true)
  expect(
    await (
      await organizations.onRequestGet(
        context(undefined, undefined, "", "other"),
      )
    ).json(),
  ).toMatchObject({ organizations: [], instances: [] })
})

test("checkout snapshots organization ownership; seat pool survives replacement and fails closed after refund", async () => {
  const { DB, raw, context, mutate, reserve, organizationId } = await fixture()
  const body = { organizationId, seats: 3 }
  expect((await checkout(context(body, undefined, "", "other"))).status).toBe(
    403,
  )
  expect((await checkout(context({ ...body, amountCents: 1 }))).status).toBe(
    400,
  )
  const original = globalThis.fetch
  let charged = ""
  let purchaseId: string
  try {
    globalThis.fetch = (async (_url, options) => {
      charged =
        new URLSearchParams(String(options?.body)).get(
          "line_items[0][price_data][unit_amount]",
        ) ?? ""
      return Response.json({ id: "cs_test", url: "https://test.invalid/pay" })
    }) as typeof fetch
    const result = await checkout(context(body))
    expect(result.status).toBe(200)
    purchaseId = ((await result.json()) as { purchaseId: string }).purchaseId
  } finally {
    globalThis.fetch = original
  }
  expect(charged).toBe("600")
  for (const keyId of ["a", "b"])
    expect((await mutate("register", { keyId, name: keyId })).ok).toBe(true)
  expect((await reserve("a", 1)).status).toBe(402)
  await markPurchasePaid(DB, purchaseId, "intent")
  expect(await hasLicense(DB, "admin", "tool")).toBe(false)
  expect(await getUserPurchases(DB, "admin")).toEqual([])
  expect((await reserve("c", 1)).status).toBe(403)
  expect((await reserve("a", 2)).ok).toBe(true)
  expect((await reserve("a", 2)).ok).toBe(true)
  expect((await reserve("b", 2)).status).toBe(402)
  expect(await (await reserve("b", 1)).json()).toMatchObject({
    licensed: true,
    used: 3,
    capacity: 3,
  })
  expect((await mutate("replace", { previousKeyId: "a", keyId: "c" })).ok).toBe(
    true,
  )
  expect((await reserve("a", 1)).status).toBe(403)
  const download = () =>
    artifact(context(undefined, "c", `?organizationId=${organizationId}`))
  expect((await artifact(context(undefined, "c"))).status).toBe(402)
  expect(
    (await artifact(context(undefined, "c", "?organizationId=wrong"))).status,
  ).toBe(403)
  expect(await (await download()).text()).toBe("release")
  expect(
    await (await organizations.onRequestGet(context())).json(),
  ).toMatchObject({ licenses: [{ used: 3, capacity: 3 }] })
  expect((await reserve("b", 0)).ok).toBe(true)
  expect((await reserve("c", 3)).ok).toBe(true)
  raw.run("UPDATE plugin_versions SET security_status='concern'")
  expect((await download()).status).toBe(403)
  raw.run("UPDATE plugin_versions SET security_status='pass'")
  await markPurchaseRefunded(DB, purchaseId, "refund")
  await markPurchasePaid(DB, purchaseId, "intent")
  expect((await download()).status).toBe(402)
  raw.run("UPDATE plugin_versions SET manifest='{}'")
  expect((await reserve("c", 1)).status).toBe(403)
  raw.run("UPDATE api_keys SET revoked_at=1")
  expect((await reserve("c", 1)).status).toBe(401)
})
