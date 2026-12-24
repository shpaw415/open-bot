import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  onRequestDelete,
  onRequestGet,
  onRequestPost,
} from "../actions/api/plugins/[id]/trust"
import { onRequestGet as adminPlugins } from "../actions/api/admin/plugins"
import { onRequestGet as pluginDetail } from "../actions/api/plugins/[id]"
import { sha256Hex } from "./auth"
import { type MarketDetail, searchCatalog } from "./db"
import {
  deleteTrustRating,
  getCatalogTrustMap,
  getTrustSummary,
  normalizeTrustReason,
  upsertTrustRating,
} from "./trust"

function makeD1(applyTrustMigration = true) {
  const reads: { sql: string; bound: unknown[]; rows: unknown[] }[] = []
  const sqlite = new Database(":memory:")
  const migrationsDir = join(import.meta.dir, "../../migrations")
  const files = [
    "0001_init.sql",
    "0002_security_review.sql",
    "0003_marketplace_auth.sql",
    "0004_security_review_queue.sql",
    "0005_plugin_ownership.sql",
    "0006_paid_plugins.sql",
    "0007_plugin_gifts.sql",
    "0008_issues.sql",
    "0009_review_attempts.sql",
    "0010_vendored.sql",
    "0011_organizations.sql",
    "0012_issue_reporter.sql",
    "0013_publish_quota.sql",
    ...(applyTrustMigration ? ["0014_plugin_trust_ratings.sql"] : []),
  ]
  for (const file of files) {
    sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"))
  }
  const db = {
    prepare(sql: string) {
      let bound: unknown[] = []
      const stmt = {
        bind(...params: unknown[]) {
          bound = params
          return stmt
        },
        async first<T = Record<string, unknown>>() {
          const row = sqlite.query(sql).get(...(bound as never[])) as T | null
          reads.push({ sql, bound, rows: row ? [row] : [] })
          return row ?? null
        },
        async all<T = Record<string, unknown>>() {
          const results = sqlite.query(sql).all(...(bound as never[])) as T[]
          reads.push({ sql, bound, rows: results })
          return { results, success: true, meta: {} }
        },
        async run() {
          const info = sqlite.query(sql).run(...(bound as never[]))
          return {
            success: true,
            meta: { changes: info.changes },
          }
        },
      }
      return stmt
    },
  } as unknown as D1Database
  return { db, sqlite, reads }
}

async function seedPluginAndUsers(sqlite: Database) {
  const now = Date.now()
  sqlite
    .query(
      `INSERT INTO market_users (id, email, name, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run("author-1", "author@example.com", "Alice Author", now, now)
  sqlite
    .query(
      `INSERT INTO market_users (id, email, name, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run("user-1", "bob@example.com", "Bob Reviewer", now, now)
  sqlite
    .query(
      `INSERT INTO market_users (id, email, name, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run("user-2", "carol@example.com", null, now, now)
  sqlite
    .query(
      `INSERT INTO api_keys (id, user_id, key_hash, key_hint, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("k-author", "author-1", await sha256Hex("obm_author_key"), "obm_auth", "author", now)
  sqlite
    .query(
      `INSERT INTO api_keys (id, user_id, key_hash, key_hint, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("k-user1", "user-1", await sha256Hex("obm_user1_key"), "obm_usr1", "user1", now)
  sqlite
    .query(
      `INSERT INTO api_keys (id, user_id, key_hash, key_hint, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("k-user2", "user-2", await sha256Hex("obm_user2_key"), "obm_usr2", "user2", now)
  sqlite
    .query(
      `INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(await sha256Hex("session-token-1"), "user-1", now, now + 86_400_000)

  sqlite
    .query(
      `INSERT INTO plugins (id, name, description, author, repo, category, tags, latest_version, status, security_status, downloads, readme, created_at, updated_at, owner_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "video-studio",
      "Video Studio",
      "Large video editor plugin",
      "Alice Author",
      "alice/video-studio",
      "media",
      "[]",
      "2.0.0",
      "approved",
      "unreviewed",
      12,
      null,
      now,
      now,
      "author-1",
    )
  for (const version of ["1.0.0", "2.0.0"]) {
    sqlite
      .query(
        `INSERT INTO plugin_versions (plugin_id, version, manifest, security_status, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        "video-studio",
        version,
        JSON.stringify({ id: "video-studio", version }),
        "unreviewed",
        now,
      )
  }
}

describe("catalog reads", () => {
  test("plugin details read just the selected payload and keep desktop release history", async () => {
    const { db, sqlite, reads } = makeD1()
    await seedPluginAndUsers(sqlite)
    sqlite.exec(`
      UPDATE plugins SET owner_user_id = NULL, readme = 'Plugin guide';
      UPDATE plugin_versions SET created_at = 20, security_status = 'pass';
      UPDATE plugin_versions SET review_requester = 'user-1', analyzed_at = 12,
        notes = 'First release', artifact_sha256 = 'first-digest',
        security_findings = '[{"kind":"note","title":"Reviewed","detail":"Ready"}]'
        WHERE version = '1.0.0';
      UPDATE plugin_versions SET manifest = json_set(manifest, '$.description', printf('%65536s','x')),
        security_findings = printf('%65536s','x') WHERE version = '2.0.0';
      INSERT INTO plugin_versions (plugin_id, version, manifest, created_at) VALUES
        ('video-studio', '3.0.0-dev', '{"version":"3.0.0-dev","nested":{"worker":{}}}', 30),
        ('video-studio', '4.0.0', '{"version":"4.0.0","worker":null}', 40),
        ('video-studio', '5.0.0', 'invalid', 50),
        ('video-studio', '6.0.0', '[]', 60);
    `)
    const get = (suffix: string) =>
      pluginDetail({
        env: { DB: db },
        params: { id: "video-studio" },
        request: new Request(`https://market.test/api/plugins/video-studio${suffix}`, {
          headers: { cookie: "mkt_session=session-token-1" },
        }),
      } as never)
    const selected = await get("?version=1.0.0")
    expect(selected.status).toBe(200)
    const detail = (await selected.json()) as MarketDetail
    expect(detail.plugin.version).toBe("2.0.0")
    expect(detail.readme).toBe("Plugin guide")
    expect(detail.manifest.version).toBe("1.0.0")
    expect(detail.trust?.viewerIsAuthor).toBe(true)
    expect(detail.security).toEqual({
      status: "pass",
      analyzedAt: 12,
      findings: [],
      notes: [{ title: "Reviewed", detail: "Ready", path: null }],
    })
    expect(detail.versions.map((item) => item.version)).toEqual([
      "3.0.0-dev", "1.0.0", "2.0.0",
    ])
    expect(detail.versions[0]?.stability).toBe("dev")
    expect(detail.versions[1]).toEqual({
      version: "1.0.0",
      stability: "stable",
      notes: "First release",
      securityStatus: "pass",
      artifactSha256: "first-digest",
      createdAt: 20,
    })
    expect(JSON.stringify(detail)).not.toContain("user-1")
    const versions = () => reads.filter((read) => /FROM plugin_versions\b/i.test(read.sql))
    expect(versions()).toHaveLength(1)
    expect(JSON.stringify(versions()[0]?.rows).length).toBeLessThan(2048)
    const latest = (await (await get("")).json()) as MarketDetail
    expect(latest.manifest.version).toBe("2.0.0")
    expect(latest.trust?.viewerIsAuthor).toBe(false)
    expect(latest.versions).toEqual(detail.versions)
    expect((await get("?version=4.0.0")).status).toBe(403)
    for (const version of ["5.0.0", "6.0.0", "missing"]) {
      expect((await get(`?version=${version}`)).status).toBe(404)
    }
    expect(versions().at(-1)?.rows).toEqual([])

    // A stale import must never mix a requester's identity with another
    // release's votes, or select an unrelated plugin's manifest.
    for (const manifest of [
      { id: "video-studio", version: "2.0.0" },
      { id: "video-studio" },
      { id: "other", version: "1.0.0" },
    ]) {
      sqlite.run("UPDATE plugin_versions SET manifest = ? WHERE version = '1.0.0'", [
        JSON.stringify(manifest),
      ])
      expect((await get("?version=1.0.0")).status).toBe(404)
    }
  })

  test("trust refresh projects the selected release and counts only published votes in totals", async () => {
    const { db, sqlite, reads } = makeD1()
    await seedPluginAndUsers(sqlite)
    sqlite.exec(`
      UPDATE plugins SET readme = printf('%65536s','x');
      UPDATE plugin_versions SET security_findings = printf('%65536s','x');
      INSERT INTO plugin_versions (plugin_id, version, manifest, created_at, security_status)
        VALUES ('video-studio', '3.0.0', '{}', 30, 'concern');
      INSERT INTO plugin_trust_ratings (plugin_id, version, user_id, verdict, created_at, updated_at)
        VALUES ('video-studio','1.0.0','user-1','trustworthy',1,1),
               ('video-studio','2.0.0','user-2','untrustworthy',1,1),
               ('video-studio','3.0.0','user-1','trustworthy',1,1);
    `)
    const get = (suffix: string) =>
      onRequestGet({
        env: { DB: db },
        params: { id: "video-studio" },
        request: new Request(`https://market.test/api/plugins/video-studio/trust${suffix}`),
      } as never)
    const response = await get("")
    expect(await response.json()).toMatchObject({
      trust: {
        version: "2.0.0",
        trustworthy: 0,
        untrustworthy: 1,
        totalTrustworthy: 1,
        totalUntrustworthy: 1,
      },
    })
    expect(reads).toHaveLength(3)
    for (const read of reads) {
      expect(JSON.stringify(read.rows).length).toBeLessThan(512)
    }
    expect(await (await get("?version=1.0.0")).json()).toMatchObject({
      trust: { version: "1.0.0", trustworthy: 1, untrustworthy: 0 },
    })
    expect((await get("?version=3.0.0")).status).toBe(404)
    expect(await (await get("?version=missing")).json()).toEqual({ error: "version not found" })
    sqlite.run("UPDATE plugins SET status = 'pending'")
    expect(await (await get("")).json()).toEqual({ error: "plugin not found" })
  })

  test("page and facets give the matching total even beyond the last page", async () => {
    const { db, sqlite, reads } = makeD1()
    await seedPluginAndUsers(sqlite)
    sqlite.exec(`
      UPDATE plugins SET price_cents = 100, readme = printf('%65536s', 'x');
      INSERT INTO plugins (id, name, description, author, repo, category,
                           latest_version, status, downloads, price_cents, created_at, updated_at)
      VALUES ('audio', 'Audio', 'editor', 'A', 'a/b', 'Media', '1', 'approved', 20, 150, 1, 1),
             ('other', 'Other', 'editor', 'A', 'a/c', 'Édition', '1', 'approved', 1, 50, 1, 1),
             ('free', 'Free', 'editor', 'A', 'a/d', 'Media', '1', 'approved', 1, NULL, 1, 1),
             ('pending', 'Pending', 'editor', 'A', 'a/e', 'Media', '1', 'pending', 99, 50, 1, 1),
             ('player', 'Player', 'player', 'A', 'a/f', 'Media', '1', 'approved', 1, 50, 1, 1);
      INSERT INTO plugin_versions (plugin_id, version, manifest, created_at)
        SELECT id, latest_version, '{}', 1 FROM plugins WHERE id != 'video-studio';
    `)
    const query = { q: "editor", price: "paid", category: " MEDIA " } as const
    const page = await searchCatalog(db, { ...query, limit: 1, offset: 1 })
    expect(page.total).toBe(2)
    expect(page.plugins).toEqual([
      {
        id: "video-studio",
        name: "Video Studio",
        version: "2.0.0",
        description: "Large video editor plugin",
        author: "Alice Author",
        repo: "alice/video-studio",
        category: "media",
        tags: [],
        status: "approved",
        securityStatus: "unreviewed",
        downloads: 12,
        priceCents: 100,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ])
    expect(page.facets).toEqual([
      { category: "Media", count: 1 },
      { category: "media", count: 1 },
      { category: "Édition", count: 1 },
    ])
    // Two catalog reads plus the separate trust lookup.
    expect(reads).toHaveLength(3)
    const row = reads.find((read) => read.sql.includes("LIMIT"))?.rows[0]
    expect(row).toMatchObject({ id: "video-studio" })
    expect(row).not.toHaveProperty("readme")
    expect(row).not.toHaveProperty("owner_user_id")
    expect(await searchCatalog(db, { ...query, offset: 100 })).toEqual({
      ...page,
      plugins: [],
    })
    expect((await searchCatalog(db, { ...query, category: "" })).total).toBe(3)
    // SQLite LOWER folds ASCII only, unlike JavaScript's toLowerCase().
    expect(
      (await searchCatalog(db, { ...query, category: "édition" })).total,
    ).toBe(0)

    reads.length = 0
    const response = await adminPlugins({
      env: { DB: db, ADMIN_TOKEN: "test-admin" },
      request: new Request("https://market.test/api/admin/plugins", {
        headers: { authorization: "Bearer test-admin" },
      }),
    } as never)
    const { plugins } = (await response.json()) as { plugins: { id: string }[] }
    expect(plugins).toHaveLength(6)
    expect(plugins[0]?.id).toBe("pending")
    expect(plugins[2]).toEqual(page.plugins[0])
    expect(reads).toHaveLength(1)
    expect(reads[0]?.rows[2]).toMatchObject({ id: "video-studio" })
    expect(reads[0]?.rows[2]).not.toHaveProperty("readme")
  })

  test("trust reads only the 50 requested releases out of 5,050 version groups", async () => {
    const { db, sqlite, reads } = makeD1()
    sqlite.exec(`
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < 100)
      INSERT INTO plugin_trust_ratings (plugin_id, version, user_id, verdict, created_at, updated_at)
      SELECT 'plug-' || p.i, v.i || '.0.0', 'user',
             CASE WHEN v.i = p.i THEN 'trustworthy' ELSE 'untrustworthy' END, 1, 1
        FROM n p CROSS JOIN n v WHERE p.i < 50;
    `)
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `plug-${i}`,
      version: `${i}.0.0`,
    }))
    const counts = await getCatalogTrustMap(db, [
      ...items,
      { id: "plug-1", version: "2.0.0" },
    ])
    expect(counts.size).toBe(50)
    for (const item of items)
      expect(counts.get(item.id)).toEqual({ trustworthy: 1, untrustworthy: 0 })
    expect(reads).toHaveLength(1)
    const read = reads[0]
    if (!read) throw new Error("missing trust query")
    const { sql, bound, rows } = read
    expect(bound.length).toBeLessThanOrEqual(100)
    expect(rows).toHaveLength(50)
    const plan = sqlite
      .query(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...(bound as never[]))
    expect(plan).toContainEqual(
      expect.objectContaining({
        detail: expect.stringMatching(
          /plugin_id\s*=\s*\? AND version\s*=\s*\?/,
        ),
      }),
    )
  })
})

describe("community trust ratings", () => {
  test("normalizeTrustReason requires a clear explanation for untrustworthy votes", () => {
    expect(normalizeTrustReason("trustworthy", undefined)).toEqual({
      ok: true,
      reason: null,
    })
    expect(normalizeTrustReason("untrustworthy", "too short").ok).toBe(false)
    expect(
      normalizeTrustReason(
        "untrustworthy",
        "  Sends telemetry\x00 to an undocumented host  ",
      ),
    ).toEqual({
      ok: true,
      reason: "Sends telemetry to an undocumented host",
    })
  })

  test("votes are version-scoped, updatable, retractable, and batched for catalog", async () => {
    const { db, sqlite } = makeD1(true)
    await seedPluginAndUsers(sqlite)

    // v1.0.0 gets trustworthy vote from user-1
    expect(
      await upsertTrustRating(db, {
        pluginId: "video-studio",
        version: "1.0.0",
        userId: "user-1",
        verdict: "trustworthy",
        reason: null,
        now: 1000,
      }),
    ).toEqual({ ok: true, changed: true })

    // v2.0.0 starts at 0 trustworthy (does NOT inherit v1.0.0 votes!)
    const v2Before = await getTrustSummary(db, "video-studio", "2.0.0", "user-1")
    expect(v2Before.trustworthy).toBe(0)
    expect(v2Before.totalTrustworthy).toBe(1)
    expect(v2Before.viewerVerdict).toBeNull()

    // user-2 flags v2.0.0 as untrustworthy
    await upsertTrustRating(db, {
      pluginId: "video-studio",
      version: "2.0.0",
      userId: "user-2",
      verdict: "untrustworthy",
      reason: "Bundled script phones home without disclosure.",
      now: 2000,
    })
    const v2After = await getTrustSummary(db, "video-studio", "2.0.0", "user-2")
    expect(v2After.untrustworthy).toBe(1)
    expect(v2After.viewerVerdict).toBe("untrustworthy")
    expect(v2After.recentReports).toHaveLength(1)
    expect(v2After.recentReports[0]?.author).toBe("carol")

    // Catalog batch map reflects current version (2.0.0) only
    const map = await getCatalogTrustMap(db, [
      { id: "video-studio", version: "2.0.0" },
    ])
    expect(map.get("video-studio")).toEqual({ trustworthy: 0, untrustworthy: 1 })

    // Retract removes vote cleanly
    await deleteTrustRating(db, "video-studio", "2.0.0", "user-2")
    const v2Cleared = await getTrustSummary(db, "video-studio", "2.0.0", "user-2")
    expect(v2Cleared.untrustworthy).toBe(0)
    expect(v2Cleared.viewerVerdict).toBeNull()
  })

  test("API enforces auth, CSRF on cookie mutations, no self-voting, and reason validation", async () => {
    const { db, sqlite } = makeD1(true)
    await seedPluginAndUsers(sqlite)
    const env = { DB: db, MARKETPLACE_TOKEN: "shared-instance-secret" } as Env
    const ctx = (request: Request) =>
      ({
        request,
        env,
        params: { id: "video-studio" },
      }) as unknown as EventContext<Env, "id", never>

    // Shared instance token cannot vote (must be a real marketplace user)
    const instRes = await onRequestPost(
      ctx(
        new Request("https://market.open-bot.app/api/plugins/video-studio/trust", {
          method: "POST",
          headers: {
            authorization: "Bearer shared-instance-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({ verdict: "trustworthy" }),
        }),
      ),
    )
    expect(instRes.status).toBe(401)

    // Cross-origin cookie POST refused by CSRF check
    const csrfRes = await onRequestPost(
      ctx(
        new Request("https://market.open-bot.app/api/plugins/video-studio/trust", {
          method: "POST",
          headers: {
            cookie: "mkt_session=session-token-1",
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify({ verdict: "trustworthy" }),
        }),
      ),
    )
    expect(csrfRes.status).toBe(403)

    // Plugin author cannot rate their own plugin
    const selfRes = await onRequestPost(
      ctx(
        new Request("https://market.open-bot.app/api/plugins/video-studio/trust", {
          method: "POST",
          headers: {
            authorization: "Bearer obm_author_key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ verdict: "trustworthy" }),
        }),
      ),
    )
    expect(selfRes.status).toBe(403)

    // Negative vote without reason is rejected
    const noReasonRes = await onRequestPost(
      ctx(
        new Request("https://market.open-bot.app/api/plugins/video-studio/trust", {
          method: "POST",
          headers: {
            authorization: "Bearer obm_user1_key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ verdict: "untrustworthy", reason: "bad" }),
        }),
      ),
    )
    expect(noReasonRes.status).toBe(400)

    // Valid same-origin cookie vote succeeds
    const okRes = await onRequestPost(
      ctx(
        new Request("https://market.open-bot.app/api/plugins/video-studio/trust", {
          method: "POST",
          headers: {
            cookie: "mkt_session=session-token-1",
            origin: "https://market.open-bot.app",
            "content-type": "application/json",
          },
          body: JSON.stringify({ version: "2.0.0", verdict: "trustworthy" }),
        }),
      ),
    )
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as {
      trust: { trustworthy: number; viewerVerdict: string | null }
    }
    expect(okBody.trust.trustworthy).toBe(1)
    expect(okBody.trust.viewerVerdict).toBe("trustworthy")

    // GET returns current summary and viewerVerdict
    const getRes = await onRequestGet(
      ctx(
        new Request(
          "https://market.open-bot.app/api/plugins/video-studio/trust?version=2.0.0",
          { headers: { authorization: "Bearer obm_user1_key" } },
        ),
      ),
    )
    expect(getRes.status).toBe(200)
    const getBody = (await getRes.json()) as {
      trust: { trustworthy: number; viewerVerdict: string | null }
    }
    expect(getBody.trust.trustworthy).toBe(1)
    expect(getBody.trust.viewerVerdict).toBe("trustworthy")

    // DELETE removes the vote
    const delRes = await onRequestDelete(
      ctx(
        new Request(
          "https://market.open-bot.app/api/plugins/video-studio/trust?version=2.0.0",
          {
            method: "DELETE",
            headers: { authorization: "Bearer obm_user1_key" },
          },
        ),
      ),
    )
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as {
      trust: { trustworthy: number; viewerVerdict: string | null }
    }
    expect(delBody.trust.trustworthy).toBe(0)
    expect(delBody.trust.viewerVerdict).toBeNull()
  })

  test("degrades gracefully when 0014 migration has not been applied yet", async () => {
    const { db, sqlite } = makeD1(false)
    await seedPluginAndUsers(sqlite)
    const summary = await getTrustSummary(db, "video-studio", "2.0.0", "user-1")
    expect(summary.trustworthy).toBe(0)
    expect(summary.untrustworthy).toBe(0)
    const write = await upsertTrustRating(db, {
      pluginId: "video-studio",
      version: "2.0.0",
      userId: "user-1",
      verdict: "trustworthy",
      reason: null,
    })
    expect(write).toMatchObject({ ok: false, code: "migration_missing" })
  })

  test("rejects unpublishable versions, blocks ownerless review_requester self-vote, rate-limits mutations, chunks >100 catalog lookups, and clears trust on republish", async () => {
    const { db, sqlite } = makeD1(true)
    await seedPluginAndUsers(sqlite)
    // Add an unpublishable (concern) version and an ownerless plugin with review_requester = user-2
    sqlite.run(
      `INSERT INTO plugin_versions (plugin_id, version, manifest, security_status, created_at)
       VALUES ('video-studio', '3.0.0', '{}', 'concern', 3000)`,
    )
    sqlite.run(
      `INSERT INTO plugins (id, name, description, author, repo, category, tags, latest_version, status, security_status, downloads, readme, created_at, updated_at, owner_user_id)
       VALUES ('legacy-plug', 'Legacy', 'Desc', 'bob', 'bob/legacy', 'utilities', '[]', '1.0.0', 'approved', 'pass', 0, NULL, 1000, 1000, NULL)`,
    )
    sqlite.run(
      `INSERT INTO plugin_versions (plugin_id, version, manifest, security_status, review_requester, created_at)
       VALUES ('legacy-plug', '1.0.0', '{}', 'pass', 'user-2', 1000)`,
    )
    const env = { DB: db, MARKETPLACE_TOKEN: "shared" } as Env
    const ctx = (id: string, request: Request) =>
      ({ request, env, params: { id } }) as unknown as EventContext<
        Env,
        "id",
        never
      >

    // 1. Unpublishable version ('concern') refused on POST (400) and GET (404)
    const badVerPost = await onRequestPost(
      ctx(
        "video-studio",
        new Request(
          "https://market.open-bot.app/api/plugins/video-studio/trust",
          {
            method: "POST",
            headers: {
              authorization: "Bearer obm_user1_key",
              "content-type": "application/json",
            },
            body: JSON.stringify({ version: "3.0.0", verdict: "trustworthy" }),
          },
        ),
      ),
    )
    expect(badVerPost.status).toBe(400)
    expect(await badVerPost.json()).toMatchObject({
      code: "version_not_ratable",
    })

    const badVerGet = await onRequestGet(
      ctx(
        "video-studio",
        new Request(
          "https://market.open-bot.app/api/plugins/video-studio/trust?version=3.0.0",
        ),
      ),
    )
    expect(badVerGet.status).toBe(404)

    // 2. Ownerless plugin: user-2 is review_requester -> viewerIsAuthor=true & POST 403 self_vote_forbidden
    const requesterGet = await onRequestGet(
      ctx(
        "legacy-plug",
        new Request(
          "https://market.open-bot.app/api/plugins/legacy-plug/trust?version=1.0.0",
          { headers: { authorization: "Bearer obm_user2_key" } },
        ),
      ),
    )
    expect(requesterGet.status).toBe(200)
    expect(
      ((await requesterGet.json()) as { trust: { viewerIsAuthor: boolean } })
        .trust.viewerIsAuthor,
    ).toBe(true)

    const requesterPost = await onRequestPost(
      ctx(
        "legacy-plug",
        new Request(
          "https://market.open-bot.app/api/plugins/legacy-plug/trust",
          {
            method: "POST",
            headers: {
              authorization: "Bearer obm_user2_key",
              "content-type": "application/json",
            },
            body: JSON.stringify({ version: "1.0.0", verdict: "trustworthy" }),
          },
        ),
      ),
    )
    expect(requesterPost.status).toBe(403)
    expect(await requesterPost.json()).toMatchObject({
      code: "self_vote_forbidden",
    })

    // 3. Chunked getCatalogTrustMap handles >100 items safely (125 unique + duplicates)
    await upsertTrustRating(db, {
      pluginId: "video-studio",
      version: "2.0.0",
      userId: "user-1",
      verdict: "trustworthy",
      reason: null,
      now: 1000,
    })
    const bigList = [
      ...Array.from({ length: 120 }, (_, i) => ({
        id: `plug-${i}`,
        version: "1.0.0",
      })),
      { id: "video-studio", version: "2.0.0" },
      { id: "video-studio", version: "2.0.0" },
    ]
    const chunkedMap = await getCatalogTrustMap(db, bigList)
    expect(chunkedMap.get("video-studio")).toEqual({
      trustworthy: 1,
      untrustworthy: 0,
    })

    // 4. clearVersionTrustRatings wipes stale ratings on republish
    const { clearVersionTrustRatings, claimTrustMutationQuota } = await import(
      "./trust"
    )
    await clearVersionTrustRatings(db, "video-studio", "2.0.0")
    const afterClear = await getTrustSummary(db, "video-studio", "2.0.0")
    expect(afterClear.trustworthy).toBe(0)

    // 5. Sliding-window rate limit enforces cap
    for (let i = 0; i < 3; i++) {
      expect(await claimTrustMutationQuota(db, "user-1", 10_000 + i, 3)).toEqual(
        { ok: true },
      )
    }
    const limited = await claimTrustMutationQuota(db, "user-1", 10_010, 3)
    expect(limited).toMatchObject({ ok: false, limit: 3 })
  })

  test("org entitlement keeps pinned pass version when latest_version is unreviewed, and artifact route gates status", async () => {
    const { db, sqlite } = makeD1(true)
    await seedPluginAndUsers(sqlite)
    const { entitlement } = await import("./organizations")
    const { onRequestGet: artifactGet } = await import(
      "../actions/api/plugins/[id]/artifact"
    )
    const { getPluginRow } = await import("./db")

    // Seed a paid org-priced plugin whose v1.0.0 is pass and latest v2.0.0 is unreviewed
    const orgManifest = JSON.stringify({
      id: "video-studio",
      name: "Video Studio",
      version: "1.0.0",
      pricing: {
        model: "one-time",
        amount: 2000,
        organization: { model: "per-seat", amount: 1000 },
      },
    })
    sqlite.run(
      `UPDATE plugins SET price_cents = 2000, latest_version = '2.0.0', security_status = 'unreviewed' WHERE id = 'video-studio'`,
    )
    sqlite.run(
      `UPDATE plugin_versions SET manifest = ?, security_status = 'pass', artifact_key = 'releases/video-studio/1.0.0/aaa.tar.gz', artifact_sha256 = 'aaa' WHERE plugin_id = 'video-studio' AND version = '1.0.0'`,
      [orgManifest],
    )
    sqlite.run(
      `UPDATE plugin_versions SET manifest = ?, security_status = 'unreviewed', artifact_key = 'releases/video-studio/2.0.0/bbb.tar.gz', artifact_sha256 = 'bbb' WHERE plugin_id = 'video-studio' AND version = '2.0.0'`,
      [orgManifest],
    )
    sqlite.run(
      `INSERT INTO plugin_versions (plugin_id, version, manifest, security_status, artifact_key, created_at)
       VALUES ('video-studio', '3.0.0', '{}', 'concern', 'releases/video-studio/3.0.0/ccc.tar.gz', 3000)`,
    )
    sqlite.run(
      `INSERT INTO organizations (id, name) VALUES ('org-1', 'Acme')`,
    )
    sqlite.run(
      `INSERT INTO organization_instances (key_id, organization_id, name) VALUES ('k-user1', 'org-1', 'inst-1')`,
    )
    sqlite.run(
      `INSERT INTO purchases (id, user_id, plugin_id, version, amount_cents, fee_cents, earnings_cents, currency, stripe_session_id, stripe_payment_intent_id, status, created_at, paid_at, is_gift, organization_id, organization_model, seats)
       VALUES ('p-1', 'user-1', 'video-studio', '1.0.0', 5000, 500, 4500, 'usd', 'cs_1', 'pi_1', 'paid', 1000, 1000, 0, 'org-1', 'per-seat', 5)`,
    )

    const plugin = (await getPluginRow(db, "video-studio"))!
    // Pinned pass v1.0.0 remains entitled even though latest_version (2.0.0) is unreviewed
    const v1Ent = await entitlement(db, "k-user1", plugin, "1.0.0", 2, "org-1")
    expect(v1Ent.status).toBe(200)
    expect(await v1Ent.json()).toMatchObject({ licensed: true, allocated: 2 })

    // Unreviewed v2.0.0 is still denied for org distribution
    const v2Ent = await entitlement(db, "k-user1", plugin, "2.0.0", 2, "org-1")
    expect(v2Ent.status).toBe(403)
    expect(await v2Ent.json()).toMatchObject({
      code: "organization_distribution_unavailable",
    })

    // Artifact route rejects 'concern' versions (403) and rejected plugins (403), allows 'unreviewed'
    const fakeR2 = {
      get: async (key: string) => ({ body: new Response(`tar:${key}`).body }),
    }
    const env = {
      DB: db,
      MARKETPLACE_TOKEN: "inst-secret",
      RELEASES: fakeR2,
    } as unknown as Env
    const lookups: string[] = []
    env.DB = {
      ...db,
      prepare(sql: string) {
        if (/FROM plugin_versions/i.test(sql)) lookups.push(sql)
        return db.prepare(sql)
      },
    } as D1Database
    const concernRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=3.0.0",
        { headers: { authorization: "Bearer obm_author_key" } },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(concernRes.status).toBe(403)

    const unrevRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=2.0.0",
        { headers: { authorization: "Bearer obm_author_key" } },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(unrevRes.status).toBe(200)
    expect(unrevRes.headers.get("x-artifact-version")).toBe("2.0.0")
    expect(lookups).toHaveLength(2)
    for (const sql of lookups)
      expect(sql).toMatch(/WHERE plugin_id = \?1 AND version = \?2/)

    sqlite.run(`UPDATE plugins SET status = 'rejected' WHERE id = 'video-studio'`)
    const rejRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=2.0.0",
        { headers: { authorization: "Bearer obm_author_key" } },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(rejRes.status).toBe(403)
  })

  test("artifact route serves github-release descriptors with repo check and R2 Range 206 / If-Range / 416", async () => {
    const { db, sqlite } = makeD1(true)
    await seedPluginAndUsers(sqlite)
    const { onRequestGet: artifactGet } = await import(
      "../actions/api/plugins/[id]/artifact"
    )
    const ghSha = "f".repeat(64)
    const guideSha = "c".repeat(64)
    sqlite.run(
      `UPDATE plugins SET repo = 'author/video-studio', latest_version = '2.0.0', security_status = 'unreviewed' WHERE id = 'video-studio'`,
    )
    sqlite.run(
      `INSERT OR REPLACE INTO plugin_versions (plugin_id, version, manifest, security_status, artifact_key, artifact_sha256, created_at)
       VALUES ('video-studio', '2.0.0', '{}', 'unreviewed', ?, ?, 1000)`,
      [
        `github-release:author/video-studio/v2.0.0/video-studio-2.0.0.tar.gz|guide=${guideSha}`,
        ghSha,
      ],
    )
    const r2Payload = new TextEncoder().encode("0123456789abcdefghij")
    const r2Sha = "a".repeat(64)
    sqlite.run(
      `INSERT OR REPLACE INTO plugin_versions (plugin_id, version, manifest, security_status, artifact_key, artifact_sha256, created_at)
       VALUES ('video-studio', '1.0.0', '{}', 'pass', 'releases/video-studio/1.0.0/a.tar.gz', ?, 900)`,
      [r2Sha],
    )
    const fakeR2 = {
      head: async () => ({ size: r2Payload.byteLength }),
      get: async (
        _key: string,
        opts?: { range?: { offset: number; length: number } },
      ) => {
        if (opts?.range) {
          const slice = r2Payload.subarray(
            opts.range.offset,
            opts.range.offset + opts.range.length,
          )
          return { size: slice.byteLength, body: new Response(slice).body }
        }
        return { size: r2Payload.byteLength, body: new Response(r2Payload).body }
      },
    }
    const env = {
      DB: db,
      MARKETPLACE_TOKEN: "inst-secret",
      RELEASES: fakeR2,
    } as unknown as Env

    // 1. Direct GitHub release descriptor
    const ghRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=2.0.0",
        { headers: { authorization: "Bearer inst-secret" } },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(ghRes.status).toBe(200)
    expect(ghRes.headers.get("x-artifact-source")).toBe("github_release")
    expect(ghRes.headers.get("x-artifact-sha256")).toBe(ghSha)
    expect(await ghRes.json()).toEqual({
      source: "github_release",
      url: "https://github.com/author/video-studio/releases/download/v2.0.0/video-studio-2.0.0.tar.gz",
      sha256: ghSha,
      repo: "author/video-studio",
      tag: "v2.0.0",
      asset: "video-studio-2.0.0.tar.gz",
      configGuideSha256: guideSha,
    })

    // 1b. Empty MARKETPLACE_TOKEN must never authorize empty Bearer header
    const emptyTokenRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=2.0.0",
        { headers: { authorization: "Bearer " } },
      ),
      env: { ...env, MARKETPLACE_TOKEN: "" } as unknown as Env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(emptyTokenRes.status).toBe(401)

    // 1c. Malformed percent-encoded id returns 400 (never unhandled 500)
    const badIdRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/%ZZ/artifact?version=2.0.0",
        { headers: { authorization: "Bearer inst-secret" } },
      ),
      env,
      params: { id: "%ZZ" },
    } as unknown as EventContext<Env, "id", never>)
    expect(badIdRes.status).toBe(400)

    // 2. R2 Range resume (206 Partial Content)
    const partialRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=1.0.0",
        {
          headers: {
            authorization: "Bearer inst-secret",
            range: "bytes=10-",
            "if-range": `"${r2Sha}"`,
          },
        },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(partialRes.status).toBe(206)
    expect(partialRes.headers.get("content-range")).toBe("bytes 10-19/20")
    expect(partialRes.headers.get("accept-ranges")).toBe("bytes")
    expect(await partialRes.text()).toBe("abcdefghij")

    // 3. Mismatched If-Range falls back cleanly to 200 full body
    const fullRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=1.0.0",
        {
          headers: {
            authorization: "Bearer inst-secret",
            range: "bytes=10-",
            "if-range": `"${"b".repeat(64)}"`,
          },
        },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(fullRes.status).toBe(200)
    expect(await fullRes.text()).toBe("0123456789abcdefghij")

    // 3b. Weak ETag in If-Range must NOT match per RFC 9110 §13.1.5 -> falls back to 200
    const weakRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=1.0.0",
        {
          headers: {
            authorization: "Bearer inst-secret",
            range: "bytes=10-",
            "if-range": `W/"${r2Sha}"`,
          },
        },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(weakRes.status).toBe(200)

    // 4. Out-of-bounds range returns 416 with total size
    const oobRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=1.0.0",
        {
          headers: {
            authorization: "Bearer inst-secret",
            range: "bytes=20-",
          },
        },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(oobRes.status).toBe(416)
    expect(oobRes.headers.get("content-range")).toBe("bytes */20")
    expect(oobRes.headers.get("x-artifact-sha256")).toBe(r2Sha)
    expect(oobRes.headers.get("etag")).toBe(`"${r2Sha}"`)

    // 5. Repo mismatch or malformed github-release locator fails closed with 500
    sqlite.run(
      `UPDATE plugin_versions SET artifact_key = 'github-release:evil/other/v2.0.0/video-studio-2.0.0.tar.gz' WHERE plugin_id = 'video-studio' AND version = '2.0.0'`,
    )
    const mismatchRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=2.0.0",
        { headers: { authorization: "Bearer inst-secret" } },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(mismatchRes.status).toBe(500)

    sqlite.run(
      `UPDATE plugin_versions SET artifact_key = 'github-release:corrupted-locator' WHERE plugin_id = 'video-studio' AND version = '2.0.0'`,
    )
    const corruptLocatorRes = await artifactGet({
      request: new Request(
        "https://market.open-bot.app/api/plugins/video-studio/artifact?version=2.0.0",
        { headers: { authorization: "Bearer inst-secret" } },
      ),
      env,
      params: { id: "video-studio" },
    } as unknown as EventContext<Env, "id", never>)
    expect(corruptLocatorRes.status).toBe(500)
  })
})
