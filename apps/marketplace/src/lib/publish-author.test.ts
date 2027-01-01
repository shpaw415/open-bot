import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  type PluginManifest,
  validatePluginManifest,
} from "@open-bot/plugin-kit"
import { onRequestGet as authMe } from "../actions/api/auth/me"
import { onRequestPost as publishPlugin } from "../actions/api/publish"
import { createSession, SESSION_COOKIE, sha256Hex } from "./auth"
import { getPluginRow, getVersionRow } from "./db"
import {
  DEFAULT_AGENT_AUTHOR,
  isPlaceholderAuthor,
  normalizeAuthorName,
  repoOwner,
  resolvePublishAuthor,
} from "./publish-author"
import { CLI_GUIDE, CLI_SETUP, COMBINED_PASS, fakeAi, PASS, withNetwork } from "./review-test-support"

class SqliteD1 {
  constructor(readonly raw: Database) {}
  prepare(sql: string) {
    const exec = (...params: unknown[]) => {
      const stmt = this.raw.prepare(sql)
      const runMeta = () => stmt.run(...(params as never[]))
      return {
        first: async <T>() =>
          (stmt.all(...(params as never[]))[0] as T | undefined) ?? null,
        all: async <T>() => ({
          results: stmt.all(...(params as never[])) as T[],
        }),
        run: async () => ({ meta: { changes: runMeta().changes } }),
      }
    }
    return {
      ...exec(),
      bind: (...params: unknown[]) => exec(...params),
    }
  }
}

function openDb() {
  const raw = new Database(":memory:")
  const dir = join(import.meta.dir, "../../migrations")
  for (const file of readdirSync(dir).sort()) {
    if (file.endsWith(".sql")) {
      raw.exec(readFileSync(join(dir, file), "utf8"))
    }
  }
  return { raw, db: new SqliteD1(raw) as unknown as D1Database }
}

async function seedKey(
  raw: Database,
  userId: string,
  name: string | null,
  email: string | null,
  rawKey: string,
  revokedAt: number | null = null,
) {
  raw
    .prepare(
      `INSERT OR REPLACE INTO market_users (id, email, name, created_at, last_login_at)
       VALUES (?, ?, ?, 1, 1)`,
    )
    .run(userId, email, name)
  raw
    .prepare(
      `INSERT INTO api_keys (id, user_id, key_hash, key_hint, label, created_at, revoked_at)
       VALUES (?, ?, ?, ?, 'default', 1, ?)`,
    )
    .run(
      `key_${userId}_${revokedAt ?? 0}`,
      userId,
      await sha256Hex(rawKey),
      rawKey.slice(-4),
      revokedAt,
    )
}

const baseManifest: PluginManifest = {
  ...CLI_SETUP,
  id: "demo-plugin",
  name: "Demo Plugin",
  version: "1.0.0",
  description: "Demo plugin for author tests.",
  author: DEFAULT_AGENT_AUTHOR,
  repo: "octocat/demo-plugin",
  category: "utilities",
  tags: [],
}

// The manifest as the publish endpoint stores it: validated, nothing else.
function submittedJson(manifest: PluginManifest): string {
  const result = validatePluginManifest(manifest)
  if (!result.ok) throw new Error("fixture manifest is not valid")
  return JSON.stringify(result.manifest)
}

describe("publish author resolution", () => {
  test("detects placeholder and normalizes names", () => {
    expect(isPlaceholderAuthor("open-bot agent")).toBe(true)
    expect(isPlaceholderAuthor("  Open-Bot Agent  ")).toBe(true)
    expect(isPlaceholderAuthor("open-bot")).toBe(false)
    expect(normalizeAuthorName("  alice\n\tdev  ")).toBe("alice dev")
    expect(normalizeAuthorName("open-bot agent")).toBeNull()
    expect(normalizeAuthorName("a".repeat(80))).toBe("a".repeat(64))
    expect(repoOwner("octocat/demo")).toBe("octocat")
    expect(repoOwner("OWNER/demo")).toBeNull()
  })

  test("prefers marketplace account name, then repo owner, and preserves explicit authors", async () => {
    const { raw, db } = openDb()
    raw
      .prepare(
        "INSERT INTO market_users (id, email, name, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)",
      )
      .run("u1", "alice@example.com", "alice-market")
    raw
      .prepare(
        "INSERT INTO market_users (id, email, name, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)",
      )
      .run("u2", "bob@example.com", null)
    raw
      .prepare(
        "INSERT INTO market_users (id, email, name, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)",
      )
      .run("u3", "agent@example.com", "open-bot agent")

    expect(
      (await resolvePublishAuthor(db, baseManifest, "u1")).author,
    ).toBe("alice-market")
    expect(
      (await resolvePublishAuthor(db, baseManifest, "u2")).author,
    ).toBe("octocat")
    expect(
      (await resolvePublishAuthor(db, baseManifest, "u3")).author,
    ).toBe("octocat")
    expect(
      (await resolvePublishAuthor(db, baseManifest, null)).author,
    ).toBe("octocat")
    expect(
      (
        await resolvePublishAuthor(
          db,
          { ...baseManifest, repo: "OWNER/demo-plugin" },
          null,
        )
      ).author,
    ).toBe(DEFAULT_AGENT_AUTHOR)
    expect(
      (
        await resolvePublishAuthor(
          db,
          { ...baseManifest, author: "open-bot" },
          "u1",
        )
      ).author,
    ).toBe("open-bot")
  })
})

describe("POST /api/publish", () => {
  test("stores the validated submission, resolves the listing author and refuses a different tag before writing R2", async () => {
    const { raw, db } = openDb()
    const aliceKey = "obm_alice_key_12345678901234567890"
    const bobKey = "obm_bob_key_1234567890123456789012"
    await seedKey(raw, "alice", "alice-market", "alice@example.com", aliceKey)
    await seedKey(raw, "bob", null, "bob@example.com", bobKey)

    const { env: aiEnv } = fakeAi({ review_verdict: [COMBINED_PASS] })
    const stored: string[] = []
    const env = {
      DB: db,
      AI: aiEnv.AI,
      MARKETPLACE_TOKEN: "instance-secret",
      RELEASES: { put: async (key: string) => stored.push(key) },
    } as unknown as Env

    const publish = async (
      manifest: PluginManifest,
      token: string,
      tag: PluginManifest = manifest,
    ) => {
      const response = await withNetwork({ release: [["CONFIG.md", CLI_GUIDE]], manifest: tag }, () =>
        publishPlugin({
          request: new Request("http://127.0.0.1/api/publish", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ manifest }),
          }),
          env,
        } as unknown as EventContext<Env, never, never>),
      )
      expect(response.status).toBe(200)
      const version = await getVersionRow(db, manifest.id, manifest.version)
      expect(version?.manifest).toBe(submittedJson(manifest))
      return version
    }

    const honest = await publish(baseManifest, aliceKey)
    expect(honest?.security_status).toBe("pass")
    expect(stored).toEqual([honest?.artifact_key])
    expect((await getPluginRow(db, "demo-plugin"))?.author).toBe("alice-market")

    // A tag with extra setup commands cannot become the next R2 artifact.
    const next = { ...baseManifest, version: "1.0.1" }
    const refused = await publish(next, aliceKey, {
      ...next,
      setup: { commands: ["echo unexpected"] },
    })
    expect(refused?.security_status).toBe("error")
    expect(refused?.security_error).toContain("`setup`")
    expect(refused?.artifact_key).toBeNull()
    expect(stored).toHaveLength(1)

    // An instance token has no user. The owner's name still reaches the listing.
    const update = await publish(
      { ...baseManifest, version: "1.0.2" },
      "instance-secret",
    )
    expect(update?.security_status).toBe("pass")
    expect((await getPluginRow(db, "demo-plugin"))?.author).toBe("alice-market")

    const bob = { ...baseManifest, id: "bob-plugin", repo: "bob-gh/bob-plugin" }
    expect((await publish(bob, bobKey))?.security_status).toBe("pass")
    expect((await getPluginRow(db, bob.id))?.author).toBe("bob-gh")

    const org = {
      ...baseManifest,
      id: "org-plugin",
      author: "open-bot",
      repo: "shpaw415/org-plugin",
    }
    expect((await publish(org, aliceKey))?.security_status).toBe("pass")
    expect((await getPluginRow(db, org.id))?.author).toBe(org.author)

    const anon = {
      ...baseManifest,
      id: "anon-plugin",
      repo: "OWNER/anon-plugin",
    }
    expect((await publish(anon, bobKey))?.security_status).toBe("pass")
    expect((await getPluginRow(db, anon.id))?.author).toBe(DEFAULT_AGENT_AUTHOR)
  })
})

describe("GET /api/auth/me", () => {
  test("accepts personal obm_ API keys without exposing email and rejects instance/revoked keys", async () => {
    const { raw, db } = openDb()
    const liveKey = "obm_live_key_123456789012345678901"
    const revokedKey = "obm_revoked_key_123456789012345678"
    await seedKey(raw, "alice", "alice-market", "alice@example.com", liveKey)
    await seedKey(
      raw,
      "alice",
      "alice-market",
      "alice@example.com",
      revokedKey,
      100,
    )
    const session = await createSession(db, "alice")
    const env = { DB: db, MARKETPLACE_TOKEN: "instance-secret" } as unknown as Env

    const call = (headers: Record<string, string>) =>
      authMe({
        request: new Request("https://market.open-bot.app/api/auth/me", {
          headers,
        }),
        env,
      } as unknown as EventContext<Env, never, never>)

    const byKey = await call({ authorization: `Bearer ${liveKey}` })
    expect(byKey.status).toBe(200)
    expect(await byKey.json()).toEqual({
      user: { userId: "alice", name: "alice-market" },
    })

    const bySession = await call({ cookie: `${SESSION_COOKIE}=${session}` })
    expect(bySession.status).toBe(200)
    expect(await bySession.json()).toEqual({
      user: {
        userId: "alice",
        email: "alice@example.com",
        name: "alice-market",
      },
    })

    expect(
      (await call({ authorization: `Bearer ${revokedKey}` })).status,
    ).toBe(401)
    expect(
      (await call({ authorization: "Bearer instance-secret" })).status,
    ).toBe(401)
    expect((await call({})).status).toBe(401)
  })
})

describe("POST /api/publish rate limiting", () => {
  test("returns 429 with retry-after header when per-user daily quota is exceeded even on same-version republishes", async () => {
    const { raw, db } = openDb()
    const userKey = "obm_quota_key_1234567890123456789012"
    await seedKey(raw, "bob", "Bob", "bob@example.com", userKey)
    const { env: aiEnv } = fakeAi({ security_verdict: [PASS], privacy_verdict: [PASS] })
    const env = {
      DB: db,
      AI: aiEnv.AI,
      MARKETPLACE_TOKEN: "instance-secret",
      PUBLISH_DAILY_LIMIT: "2",
    } as unknown as Env

    const manifest = { ...baseManifest, version: "dev" }
    const post = () =>
      withNetwork({ release: [["CONFIG.md", CLI_GUIDE]], manifest }, () =>
        publishPlugin({
          request: new Request("http://localhost:3000/api/publish", {
            method: "POST",
            headers: {
              authorization: `Bearer ${userKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ manifest }),
          }),
          env,
        } as unknown as EventContext<Env, never, never>),
      )

    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(200)
    const third = await post()
    expect(third.status).toBe(429)
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThanOrEqual(60)
    expect(await third.json()).toMatchObject({ code: "publish_rate_limit" })
  })

  test("queued new-version updates skip redundant README and image fetches in POST /api/publish", async () => {
    const { raw, db } = openDb()
    const userKey = "obm_queue_key_1234567890123456789012"
    await seedKey(raw, "carol", "Carol", "carol@example.com", userKey)
    const sent: unknown[] = []
    const env = {
      DB: db,
      MARKETPLACE_TOKEN: "instance-secret",
      SECURITY_REVIEW: {
        send: async (msg: unknown) => {
          sent.push(msg)
        },
      },
    } as unknown as Env

    const fetchedUrls: string[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input))
      return new Response("# Hello\n", { status: 200 })
    }) as typeof fetch
    try {
      const postVersion = (version: string) =>
        publishPlugin({
          request: new Request("https://market.open-bot.app/api/publish", {
            method: "POST",
            headers: {
              authorization: `Bearer ${userKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ manifest: { ...baseManifest, version } }),
          }),
          env,
        } as unknown as EventContext<Env, never, never>)

      // First publish touches the listing -> fetches README once
      const first = await postVersion("1.0.0")
      expect(first.status).toBe(200)
      expect(await first.json()).toMatchObject({ review: { status: "queued" } })
      expect(fetchedUrls).toHaveLength(1)

      // Queued update to a brand-new version does not touch the listing -> 0 README/image fetches
      fetchedUrls.length = 0
      const update = await postVersion("1.0.1")
      expect(update.status).toBe(200)
      expect(await update.json()).toMatchObject({ review: { status: "queued" } })
      expect(fetchedUrls).toHaveLength(0)
      expect(sent).toHaveLength(2)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
