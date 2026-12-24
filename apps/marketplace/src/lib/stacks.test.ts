import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { PluginStackManifest } from "@open-bot/plugin-kit"
import {
  onRequestGet as listStacksRoute,
  onRequestPost as publishStackRoute,
} from "../actions/api/stacks/index"
import {
  onRequestDelete as deleteStackRoute,
  onRequestGet as detailStackRoute,
} from "../actions/api/stacks/[id]"
import { onRequestPost as installStackRoute } from "../actions/api/stacks/[id]/install"
import {
  deleteStack,
  getStackDetail,
  incrementStackDownloads,
  publishStack,
  searchStacks,
  stacksSchemaSelfCheck,
} from "./stacks"

function makeDb(onQuery?: (sql: string) => void) {
  const raw = new Database(":memory:")
  raw.exec("PRAGMA foreign_keys=ON")
  const dir = join(import.meta.dir, "../../migrations")
  for (const file of readdirSync(dir).sort()) {
    if (file.endsWith(".sql")) raw.exec(readFileSync(join(dir, file), "utf8"))
  }
  const db = {
    prepare(sql: string) {
      onQuery?.(sql)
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

  const stockManifest = JSON.stringify({
    id: "stock-desk",
    version: "1.2.0",
    configs: [
      { key: "currency", label: "Currency", def: "USD", type: "enum", options: ["USD", "EUR"] },
      { key: "api_key", label: "API Key", def: "", type: "secret" },
    ],
    dashboard: {
      tabs: [{ id: "board", title: "Board", kind: "app" }],
      tourTargets: [
        {
          page: "app:board",
          target: "ticker.add",
          purpose: "Add a ticker",
          behavior: "Adds a ticker",
          action: "click",
          risk: "write",
        },
      ],
    },
  })
  const notesManifest = JSON.stringify({
    id: "research-notes",
    version: "2.0.0",
    dashboard: {
      tabs: [{ id: "notes", title: "Notes", kind: "app" }],
    },
  })

  raw.exec(`
    INSERT INTO market_users (id, email, name, created_at, last_login_at)
    VALUES ('u-alice', 'alice@example.com', 'Alice Dev', 1, 1),
           ('u-bob', 'bob@example.com', 'Bob Dev', 1, 1);

    INSERT INTO plugins (id, name, description, author, repo, category, tags, latest_version, status, security_status, downloads, created_at, updated_at, owner_user_id, price_cents)
    VALUES ('stock-desk', 'Stock Desk', 'Quotes', 'alice', 'alice/stock', 'finance', '[]', '1.2.0', 'approved', 'pass', 10, 1, 1, 'u-alice', 500),
           ('research-notes', 'Research Notes', 'Notes', 'bob', 'bob/notes', 'productivity', '[]', '2.0.0', 'approved', 'pass', 5, 1, 1, 'u-bob', NULL),
           ('bad-plugin', 'Bad Plugin', 'Rejected', 'bob', 'bob/bad', 'tools', '[]', '1.0.0', 'rejected', 'fail', 0, 1, 1, 'u-bob', NULL);

    INSERT INTO plugin_versions (plugin_id, version, manifest, created_at, security_status)
    VALUES ('stock-desk', '1.2.0', '${stockManifest}', 1, 'pass'),
           ('research-notes', '2.0.0', '${notesManifest}', 1, 'pass'),
           ('bad-plugin', '1.0.0', '{"id":"bad-plugin","version":"1.0.0"}', 1, 'fail');
  `)
  return { db, raw }
}

const sampleStack: PluginStackManifest = {
  schemaVersion: 1,
  id: "market-desk",
  name: "Market Desk",
  version: "1.0.0",
  description: "Equities + research notes workflow.",
  author: "open-bot agent",
  category: "finance",
  tags: ["stocks", "notes"],
  icon: "📈",
  workflowGuide: "# Market Desk\nTrack symbols then log notes.",
  plugins: [
    {
      pluginId: "stock-desk",
      version: "1.2.0",
      role: "Watchlist",
      defaultSettings: { currency: "EUR" },
    },
    {
      pluginId: "research-notes",
      optional: true,
      role: "Thesis notes",
    },
  ],
  tours: [
    {
      id: "walkthrough",
      version: 1,
      title: "Market Desk Tour",
      trigger: "install",
      steps: [
        {
          id: "s1",
          page: "/stock-desk:board",
          target: "ticker.add",
          title: "Add symbol",
          description: "Track your first ticker.",
        },
        {
          id: "s2",
          page: "/research-notes:notes",
          title: "Take notes",
          description: "Record your investment thesis.",
        },
      ],
    },
  ],
}

describe("Marketplace plugin stacks", () => {
  test("20 members take two catalog reads per pass and keep manifest order", async () => {
    const queries: string[] = []
    const { db, raw } = makeDb((sql) => {
      if (/\b(?:FROM|JOIN) (?:plugins|plugin_versions)\b/i.test(sql))
        queries.push(sql)
    })
    const plugins = Array.from({ length: 20 }, (_, i) => {
      const pluginId = `sample-${20 - i}`
      raw.run(
        `INSERT INTO plugins (id, name, description, author, repo, category, latest_version, status, created_at, updated_at)
         VALUES (?, ?, 'Example', 'alice', 'alice/example', 'tools', '2.0.0', 'approved', 1, 1)`,
        pluginId, pluginId,
      )
      for (const version of ["1.0.0", "2.0.0"]) {
        raw.run(
          `INSERT INTO plugin_versions (plugin_id, version, manifest, security_status, created_at)
           VALUES (?, ?, ?, 'pass', 1)`,
          pluginId, version, JSON.stringify({ id: pluginId, version }),
        )
      }
      return i % 2 ? { pluginId } : { pluginId, version: "1.0.0" }
    })
    const result = await publishStack(
      db, { ...sampleStack, plugins, tours: undefined }, "u-alice",
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(queries).toHaveLength(4) // validation + fresh detail after commit
    expect(result.detail.members.map((m) => [m.pluginId, m.resolvedVersion]))
      .toEqual(plugins.map((p) => [p.pluginId, p.version ?? "2.0.0"]))

    queries.length = 0
    raw.run("DELETE FROM plugins WHERE id = 'sample-20'")
    raw.run("DELETE FROM plugin_versions WHERE plugin_id = 'sample-18' AND version = '1.0.0'")
    const detail = await getStackDetail(db, sampleStack.id)
    expect(queries).toHaveLength(2)
    expect(detail?.members[0]).toMatchObject({ available: false, name: null })
    expect(detail?.members[2]).toMatchObject({ available: false, resolvedVersion: null })
  })

  test("development latest falls back to the first stable release with live price and review", async () => {
    const { db, raw } = makeDb()
    raw.exec(`
      UPDATE plugins SET latest_version='beta' WHERE id='research-notes';
      INSERT INTO plugin_versions (plugin_id, version, manifest, security_status, created_at)
      VALUES ('research-notes', 'beta', '{}', 'pass', 9),
             ('research-notes', '1.0.0-rc', '{}', 'pass', 2),
             ('research-notes', '3.0.0', '{}', 'pass', 3);
      UPDATE plugin_versions SET price_cents=99, security_status='unreviewed'
      WHERE plugin_id='research-notes' AND version='2.0.0';
    `)
    const result = await publishStack(db, sampleStack, "u-alice")
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.detail.members[1]).toMatchObject({
      resolvedVersion: "2.0.0", securityStatus: "unreviewed", priceCents: 99, available: true,
    })
    raw.run("UPDATE plugin_versions SET manifest='invalid' WHERE plugin_id='research-notes' AND version='2.0.0'")
    const detail = await getStackDetail(db, sampleStack.id)
    expect(detail?.members[1]).toMatchObject({ available: false, resolvedVersion: null })
  })

  test("a stale passing Worker cannot be resolved by latest or pinned stacks", async () => {
    const { db, raw } = makeDb()
    expect((await publishStack(db, sampleStack, "u-alice")).ok).toBe(true)
    raw.exec(
      "UPDATE plugin_versions SET manifest=json_set(manifest,'$.worker',json('{}')), security_status='pass'",
    )
    const detail = await getStackDetail(db, "market-desk")
    expect(detail?.members.map((member) => member.available)).toEqual([
      false,
      false,
    ])
    expect(
      (await publishStack(db, { ...sampleStack, version: "1.0.1" }, "u-alice"))
        .ok,
    ).toBe(false)
  })

  test("schema check, publish, author resolution, search, detail, downloads, and ownership", async () => {
    const { db } = makeDb()
    expect((await stacksSchemaSelfCheck(db)).ok).toBe(true)

    const pub = await publishStack(db, sampleStack, "u-alice", "Initial stack")
    expect(pub.ok).toBe(true)
    if (!pub.ok) return
    expect(pub.detail.stack.author).toBe("Alice Dev")
    expect(pub.detail.stack.hasTour).toBe(true)
    expect(pub.detail.stack.hasPaid).toBe(true)
    expect(pub.detail.stack.hasUnreviewed).toBe(false)
    expect(pub.detail.members).toHaveLength(2)
    expect(pub.detail.members[0].available).toBe(true)

    // Non-owner cannot overwrite
    const hijack = await publishStack(
      db,
      { ...sampleStack, version: "1.0.1" },
      "u-bob",
    )
    expect(hijack.ok).toBe(false)
    if (!hijack.ok) expect(hijack.status).toBe(403)

    // Search by query, pluginId, and hasTour
    const found = await searchStacks(db, {
      q: "market",
      pluginId: "research-notes",
      hasTour: true,
    })
    expect(found.total).toBe(1)
    expect(found.stacks[0].id).toBe("market-desk")
    expect(found.facets).toEqual([{ category: "finance", count: 1 }])

    // Downloads increment
    expect(await incrementStackDownloads(db, "market-desk")).toBe(true)
    const detail = await getStackDetail(db, "market-desk")
    expect(detail?.stack.downloads).toBe(1)

    // Delete requires owner or admin
    expect((await deleteStack(db, "market-desk", "u-bob", false)).ok).toBe(false)
    expect((await deleteStack(db, "market-desk", "u-alice", false)).ok).toBe(true)
    expect(await getStackDetail(db, "market-desk")).toBeNull()
  })

  test("rejects stacks with rejected plugins, secret defaults, or invalid tour targets", async () => {
    const { db } = makeDb()

    const withBadPlugin = await publishStack(
      db,
      { ...sampleStack, id: "bad-1", plugins: [{ pluginId: "bad-plugin" }], tours: undefined },
      "u-alice",
    )
    expect(withBadPlugin.ok).toBe(false)

    const withSecret = await publishStack(
      db,
      {
        ...sampleStack,
        id: "bad-2",
        plugins: [
          { pluginId: "stock-desk", defaultSettings: { api_key: "secret" } },
        ],
        tours: undefined,
      },
      "u-alice",
    )
    expect(withSecret.ok).toBe(false)

    const withBadTarget = await publishStack(
      db,
      {
        ...sampleStack,
        id: "bad-3",
        tours: [
          {
            id: "bad",
            version: 1,
            title: "Bad",
            steps: [
              {
                id: "s1",
                page: "/stock-desk:board",
                target: "unknown.target",
                title: "Nope",
                description: "Not declared",
              },
            ],
          },
        ],
      },
      "u-alice",
    )
    expect(withBadTarget.ok).toBe(false)
  })

  test("rejects duplicate version, rejected stack republish, unauthenticated install, and malformed params", async () => {
    const { db, raw } = makeDb()
    // Add an unreviewed approved plugin
    raw.exec(`
      INSERT INTO plugins (id, name, description, author, repo, category, tags, latest_version, status, security_status, downloads, created_at, updated_at, owner_user_id)
      VALUES ('big-plugin', 'Big Plugin', 'Large', 'alice', 'alice/big', 'tools', '[]', '1.0.0', 'approved', 'unreviewed', 0, 1, 1, 'u-alice');
      INSERT INTO plugin_versions (plugin_id, version, manifest, created_at, security_status)
      VALUES ('big-plugin', '1.0.0', '{"id":"big-plugin","version":"1.0.0"}', 1, 'unreviewed');
    `)

    const env = {
      DB: db,
      MARKETPLACE_TOKEN: "inst-secret",
      ADMIN_TOKEN: "admin-secret",
    } as unknown as Env

    // Publish via HTTP route
    const pubRes = await publishStackRoute({
      env,
      request: new Request("https://market.example/api/stacks", {
        method: "POST",
        headers: {
          authorization: "Bearer inst-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          manifest: {
            ...sampleStack,
            id: "big-stack",
            plugins: [{ pluginId: "big-plugin" }],
            tours: undefined,
          },
        }),
      }),
      params: {},
    } as never)
    expect(pubRes.status).toBe(201)
    const pubJson = (await pubRes.json()) as { stack: { hasUnreviewed: boolean } }
    expect(pubJson.stack.hasUnreviewed).toBe(true)

    // Duplicate version rejected with 409
    const dupRes = await publishStackRoute({
      env,
      request: new Request("https://market.example/api/stacks", {
        method: "POST",
        headers: {
          authorization: "Bearer inst-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          manifest: {
            ...sampleStack,
            id: "big-stack",
            plugins: [{ pluginId: "big-plugin" }],
            tours: undefined,
          },
        }),
      }),
      params: {},
    } as never)
    expect(dupRes.status).toBe(409)

    // Rejected stack cannot be republished even with bumped version
    raw.exec(`UPDATE plugin_stacks SET status = 'rejected' WHERE id = 'big-stack'`)
    const rejRes = await publishStack(
      db,
      {
        ...sampleStack,
        id: "big-stack",
        version: "1.0.1",
        plugins: [{ pluginId: "big-plugin" }],
        tours: undefined,
      },
      "u-alice",
    )
    expect(rejRes.ok).toBe(false)
    if (!rejRes.ok) expect(rejRes.status).toBe(403)

    // Unauthenticated POST /api/stacks/:id/install returns 401
    const unauthInstall = await installStackRoute({
      env,
      request: new Request("https://market.example/api/stacks/big-stack/install", {
        method: "POST",
      }),
      params: { id: "big-stack" },
    } as never)
    expect(unauthInstall.status).toBe(401)

    // Malformed percent-encoding returns 400 (not 500)
    const badParam = await detailStackRoute({
      env,
      request: new Request("https://market.example/api/stacks/%E0%A4%A"),
      params: { id: "%E0%A4%A" },
    } as never)
    expect(badParam.status).toBe(400)

    // JSON null / array body returns 400 (not 500 TypeError) and does not burn publish quota
    const beforeQuota = raw
      .prepare("SELECT COUNT(*) AS n FROM publish_events")
      .get() as { n: number }
    for (const rawBody of ["null", "[]", "123"]) {
      const badJsonRes = await publishStackRoute({
        env,
        request: new Request("https://market.example/api/stacks", {
          method: "POST",
          headers: {
            authorization: "Bearer inst-secret",
            "content-type": "application/json",
          },
          body: rawBody,
        }),
        params: {},
      } as never)
      expect(badJsonRes.status).toBe(400)
    }
    const afterQuota = raw
      .prepare("SELECT COUNT(*) AS n FROM publish_events")
      .get() as { n: number }
    expect(afterQuota.n).toBe(beforeQuota.n)

    // List route works
    const listRes = await listStacksRoute({
      env,
      request: new Request("https://market.example/api/stacks"),
      params: {},
    } as never)
    expect(listRes.status).toBe(200)

    // Admin delete succeeds via HTTP route
    const delRes = await deleteStackRoute({
      env,
      request: new Request("https://market.example/api/stacks/big-stack", {
        method: "DELETE",
        headers: { authorization: "Bearer admin-secret" },
      }),
      params: { id: "big-stack" },
    } as never)
    expect(delRes.status).toBe(200)
  })

  test("guarded UPDATE batch mutates zero versions/members on concurrent rejection and preserves requestedVersion metadata", async () => {
    const { db, raw } = makeDb()
    const pub1 = await publishStack(db, sampleStack, "u-alice", "v1")
    expect(pub1.ok).toBe(true)

    // Publish v2 with only 1 plugin and no tour, then query v1 explicitly (L4 regression)
    const pub2 = await publishStack(
      db,
      {
        ...sampleStack,
        version: "2.0.0",
        plugins: [{ pluginId: "stock-desk" }],
        tours: undefined,
      },
      "u-alice",
      "v2",
    )
    expect(pub2.ok).toBe(true)

    const v1Detail = await getStackDetail(db, "market-desk", "1.0.0")
    expect(v1Detail?.stack.version).toBe("1.0.0")
    expect(v1Detail?.stack.pluginCount).toBe(2)
    expect(v1Detail?.stack.hasTour).toBe(true)

    // Simulate concurrent rejection right before db.batch() runs (C1 regression)
    let intercepted = false
    const racingDb = {
      prepare: db.prepare.bind(db),
      batch: (stmts: D1PreparedStatement[]) => {
        if (!intercepted) {
          intercepted = true
          raw.exec(`UPDATE plugin_stacks SET status = 'rejected' WHERE id = 'market-desk'`)
        }
        return db.batch(stmts)
      },
    } as unknown as D1Database

    const raced = await publishStack(
      racingDb,
      {
        ...sampleStack,
        version: "3.0.0",
        plugins: [{ pluginId: "research-notes" }],
        tours: undefined,
      },
      "u-alice",
      "raced v3",
    )
    expect(raced.ok).toBe(false)
    if (!raced.ok) expect(raced.status).toBe(403)

    // Neither plugin_stack_versions nor plugin_stack_members may be touched by the 0-row batch!
    const v3Row = raw
      .prepare("SELECT * FROM plugin_stack_versions WHERE stack_id = 'market-desk' AND version = '3.0.0'")
      .get()
    expect(v3Row).toBeNull()
    const members = raw
      .prepare("SELECT plugin_id FROM plugin_stack_members WHERE stack_id = 'market-desk'")
      .all() as { plugin_id: string }[]
    expect(members.map((m) => m.plugin_id)).toEqual(["stock-desk"])
  })
})
