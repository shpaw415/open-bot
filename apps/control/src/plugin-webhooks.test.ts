import { describe, expect, test } from "bun:test"
import type { Db, InstalledPlugin } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import {
  clearWebhookState,
  forwardToPlugin,
  handlePluginWebhook,
  parseWebhookPath,
  publicPagesEnabled,
  resolveUserWebhookTarget,
  resolveWebhookTarget,
  secretCameFromQuery,
  webhookHeaders,
  webhookRetryAfter,
  webhookSecret,
  withSecretDeprecation,
} from "./plugin-webhooks"

const USER_ID = "1f0e3dad-9931-4d9a-b1a0-1a2b3c4d5e6f"

function request(url: string, headers: Record<string, string> = {}) {
  return new Request(`http://control.test${url}`, { headers })
}

function install(
  overrides: Partial<InstalledPlugin> & {
    userId: string
    pluginId: string
    webhookToken?: string | null
  },
): InstalledPlugin {
  return {
    id: `${overrides.userId}-${overrides.pluginId}`,
    version: "1.0.0",
    manifest: {
      dashboard: { pages: { entry: "server.js", public: true } },
    } as unknown as Record<string, unknown>,
    readme: null,
    enabled: true,
    source: "marketplace",
    localPath: null,
    applied: {
      personaIds: [],
      cronJobIds: [],
      skills: [],
      keys: [],
      tools: [],
      opencode: false,
    },
    latestVersion: null,
    latestCheckedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as InstalledPlugin
}

function dbOf(rows: InstalledPlugin[]) {
  return {
    installedPluginsByPluginId: (pluginId: string) =>
      rows.filter((row) => row.pluginId === pluginId),
    installedPlugin: (userId: string, pluginId: string) =>
      rows.find((row) => row.userId === userId && row.pluginId === pluginId) ??
      null,
  } as unknown as Db
}

describe("plugin webhooks", () => {
  test("parses legacy hook paths", () => {
    expect(parseWebhookPath("/hooks/stock-pro")).toEqual({
      kind: "legacy",
      pluginId: "stock-pro",
      rest: "/",
    })
    expect(parseWebhookPath("/hooks/stock-pro/")).toEqual({
      kind: "legacy",
      pluginId: "stock-pro",
      rest: "/",
    })
    expect(parseWebhookPath("/hooks/stock-pro/api/event?x=1")).toEqual({
      kind: "legacy",
      pluginId: "stock-pro",
      rest: "/api/event?x=1",
    })
    expect(parseWebhookPath("/hooks/stock-pro/api/event")).toEqual({
      kind: "legacy",
      pluginId: "stock-pro",
      rest: "/api/event",
    })
  })

  test("parses user-scoped hook paths", () => {
    expect(parseWebhookPath(`/hooks/${USER_ID}/stock-pro`)).toEqual({
      kind: "user",
      userId: USER_ID,
      pluginId: "stock-pro",
      rest: "/",
    })
    expect(parseWebhookPath(`/hooks/${USER_ID}/stock-pro/`)).toEqual({
      kind: "user",
      userId: USER_ID,
      pluginId: "stock-pro",
      rest: "/",
    })
    expect(parseWebhookPath(`/hooks/${USER_ID}/stock-pro/api/event`)).toEqual({
      kind: "user",
      userId: USER_ID,
      pluginId: "stock-pro",
      rest: "/api/event",
    })
    expect(
      parseWebhookPath(`/hooks/${USER_ID}/stock-pro/api/event?x=1`),
    ).toEqual({
      kind: "user",
      userId: USER_ID,
      pluginId: "stock-pro",
      rest: "/api/event?x=1",
    })
  })

  test("rejects bad plugin ids and traversal in both shapes", () => {
    expect(parseWebhookPath("/hooks/")).toBeNull()
    expect(parseWebhookPath("/hooks/Stock-Pro/")).toBeNull()
    expect(parseWebhookPath("/hooks/a/../etc")).toBeNull()
    expect(parseWebhookPath("/hooks/stock-pro/../..")).toBeNull()
    expect(parseWebhookPath("/hooks/%2e%2e/x")).toBeNull()
    expect(parseWebhookPath(`/hooks/${USER_ID}/Stock-Pro/`)).toBeNull()
    expect(parseWebhookPath(`/hooks/${USER_ID}/../etc`)).toBeNull()
    expect(parseWebhookPath(`/hooks/${USER_ID}/stock-pro/../..`)).toBeNull()
    expect(parseWebhookPath(`/hooks/${USER_ID}/stock-pro/%2e%2e/x`)).toBeNull()
    expect(parseWebhookPath("/hooks/stock-pro//evil.example/x")).toBeNull()
    expect(
      parseWebhookPath(`/hooks/${USER_ID}/stock-pro//evil.example/x`),
    ).toBeNull()
    expect(parseWebhookPath("/hooks/stock-pro/%252e%252e/x")).toBeNull()
    expect(parseWebhookPath("/hooks/stock-pro/%2f%2fevil.example")).toBeNull()
  })

  test("secrets come from the header or the query", () => {
    const url = new URL("http://control.test/hooks/stock-pro/api/event")
    expect(webhookSecret(request("/hooks/stock-pro/api/event"), url)).toBeNull()
    expect(
      webhookSecret(
        request("/hooks/stock-pro/api/event", {
          "x-open-bot-webhook-secret": " s3cret ",
        }),
        url,
      ),
    ).toBe("s3cret")
    expect(
      webhookSecret(
        request("/hooks/stock-pro/api/event?secret=abc"),
        new URL("http://control.test/hooks/stock-pro/api/event?secret=abc"),
      ),
    ).toBe("abc")
  })

  test("query-param secrets get the deprecation headers; header secrets do not", async () => {
    const queryUrl = new URL(
      "http://control.test/hooks/stock-pro/api/event?secret=abc",
    )
    expect(
      secretCameFromQuery(
        request("/hooks/stock-pro/api/event?secret=abc"),
        queryUrl,
      ),
    ).toBe(true)
    const headerReq = request("/hooks/stock-pro/api/event", {
      "x-open-bot-webhook-secret": "abc",
    })
    expect(secretCameFromQuery(headerReq, queryUrl)).toBe(false)
    const plain = Response.json({ ok: true })
    const flagged = withSecretDeprecation(plain)
    expect(flagged.headers.get("deprecation")).toBe("true")
    expect(flagged.headers.get("warning")).toContain("deprecated")
    expect(flagged.status).toBe(200)
    expect(await flagged.text()).toBe(JSON.stringify({ ok: true }))
    // A plain request with no secret is not flagged.
    expect(
      secretCameFromQuery(
        request("/hooks/stock-pro/api/event"),
        new URL("http://control.test/hooks/stock-pro/api/event"),
      ),
    ).toBe(false)
  })

  test("public flag needs a page entry", () => {
    expect(
      publicPagesEnabled({
        dashboard: { pages: { entry: "server.js", public: true } },
      } as PluginManifest),
    ).toBe(true)
    expect(
      publicPagesEnabled({
        dashboard: { pages: { entry: "server.js" } },
      } as PluginManifest),
    ).toBe(false)
    expect(
      publicPagesEnabled({
        dashboard: { pages: { entry: "server.js", public: false } },
      } as PluginManifest),
    ).toBe(false)
    expect(publicPagesEnabled({} as PluginManifest)).toBe(false)
  })

  test("public installs resolve by plugin id alone", () => {
    const row = install({ userId: "u1", pluginId: "stock-pro" })
    expect(resolveWebhookTarget(dbOf([row]), "stock-pro", null)).toEqual({
      kind: "ok",
      row,
    })
    expect(resolveWebhookTarget(dbOf([row]), "stock-pro", "x")).toEqual({
      kind: "not_found",
    })
    expect(resolveWebhookTarget(dbOf([]), "stock-pro", null)).toEqual({
      kind: "not_found",
    })
  })

  test("secured installs require and match the secret", () => {
    const row = install({
      userId: "u1",
      pluginId: "stock-pro",
      webhookToken: "s3cret",
    })
    expect(resolveWebhookTarget(dbOf([row]), "stock-pro", null)).toEqual({
      kind: "not_found",
    })
    expect(resolveWebhookTarget(dbOf([row]), "stock-pro", "wrong")).toEqual({
      kind: "not_found",
    })
    expect(resolveWebhookTarget(dbOf([row]), "stock-pro", "s3cret")).toEqual({
      kind: "ok",
      row,
    })
  })

  test("disabled and non-opted installs are invisible", () => {
    const off = install({ userId: "u1", pluginId: "stock-pro", enabled: false })
    const noflag = install({
      userId: "u1",
      pluginId: "stock-pro",
      manifest: {
        dashboard: { pages: { entry: "server.js" } },
      } as unknown as Record<string, unknown>,
    })
    for (const row of [off, noflag]) {
      expect(resolveWebhookTarget(dbOf([row]), "stock-pro", null)).toEqual({
        kind: "not_found",
      })
    }
  })

  test("user-scoped installs resolve directly per user", () => {
    const row = install({ userId: USER_ID, pluginId: "stock-pro" })
    expect(
      resolveUserWebhookTarget(dbOf([row]), USER_ID, "stock-pro", null),
    ).toEqual({ kind: "ok", row })
    // Another user's install is invisible.
    const other = install({ userId: "u2", pluginId: "stock-pro" })
    expect(
      resolveUserWebhookTarget(dbOf([row, other]), "u2", "stock-pro", null),
    ).toEqual({ kind: "ok", row: other })
    expect(
      resolveUserWebhookTarget(dbOf([row, other]), "u3", "stock-pro", null),
    ).toEqual({ kind: "not_found" })
    expect(
      resolveUserWebhookTarget(dbOf([row, other]), USER_ID, "nope", null),
    ).toEqual({ kind: "not_found" })
  })

  test("user-scoped secured installs require and match the secret", () => {
    const row = install({
      userId: USER_ID,
      pluginId: "stock-pro",
      webhookToken: "s3cret",
    })
    expect(
      resolveUserWebhookTarget(dbOf([row]), USER_ID, "stock-pro", null),
    ).toEqual({ kind: "not_found" })
    expect(
      resolveUserWebhookTarget(dbOf([row]), USER_ID, "stock-pro", "wrong"),
    ).toEqual({ kind: "not_found" })
    expect(
      resolveUserWebhookTarget(dbOf([row]), USER_ID, "stock-pro", "s3cret"),
    ).toEqual({ kind: "ok", row })
    const open = install({ userId: USER_ID, pluginId: "weather-pro" })
    expect(
      resolveUserWebhookTarget(dbOf([open]), USER_ID, "weather-pro", "x"),
    ).toEqual({ kind: "not_found" })
  })

  test("user-scoped disabled and non-opted installs are invisible", () => {
    const off = install({
      userId: USER_ID,
      pluginId: "stock-pro",
      enabled: false,
    })
    const noflag = install({
      userId: USER_ID,
      pluginId: "stock-pro",
      manifest: {
        dashboard: { pages: { entry: "server.js" } },
      } as unknown as Record<string, unknown>,
    })
    for (const row of [off, noflag]) {
      expect(
        resolveUserWebhookTarget(dbOf([row]), USER_ID, "stock-pro", null),
      ).toEqual({ kind: "not_found" })
    }
  })

  test("several public installs of one id are ambiguous, one secured wins", () => {
    const a = install({ userId: "u1", pluginId: "stock-pro" })
    const b = install({ userId: "u2", pluginId: "stock-pro" })
    expect(resolveWebhookTarget(dbOf([a, b]), "stock-pro", null)).toEqual({
      kind: "ambiguous",
    })
    const secured = install({
      userId: "u3",
      pluginId: "stock-pro",
      webhookToken: "s3cret",
    })
    expect(
      resolveWebhookTarget(dbOf([a, b, secured]), "stock-pro", "s3cret"),
    ).toEqual({ kind: "ok", row: secured })
    expect(
      resolveWebhookTarget(dbOf([a, b, secured]), "stock-pro", "nope"),
    ).toEqual({ kind: "not_found" })
  })

  test("webhook headers strip any owner token and inject the page token", () => {
    const out = webhookHeaders(
      new Headers({
        "x-open-bot-owner-token": "forged",
        cookie: "session=x",
      }),
      "page-tok",
    )
    expect(out.get("x-open-bot-owner-token")).toBeNull()
    expect(out.get("cookie")).toBeNull()
    expect(out.get("x-open-bot-page-token")).toBe("page-tok")
    // Nor may an external caller pose as a dashboard frame's conversation.
    const posing = webhookHeaders(
      new Headers({
        "x-open-bot-thread": "ses_1",
        "x-open-bot-thread-title": "Notes",
        "x-open-bot-thread-persona": "Assistant",
        "x-open-bot-context": "ctx-1",
        "x-open-bot-language": "en",
      }),
      "page-tok",
    )
    expect([...posing.keys()]).not.toContain("x-open-bot-thread")
    expect(posing.get("x-open-bot-thread-title")).toBeNull()
    expect(posing.get("x-open-bot-thread-persona")).toBeNull()
    expect(posing.get("x-open-bot-context")).toBeNull()
    expect(posing.get("x-open-bot-language")).toBeNull()
  })

  test("publicRoutes gate 404s private paths before any wake", async () => {
    const row = install({
      userId: USER_ID,
      pluginId: "stock-pro",
      manifest: {
        dashboard: {
          pages: {
            entry: "server.js",
            public: true,
            publicRoutes: ["/share/*"],
          },
        },
      } as unknown as Record<string, unknown>,
    })
    const db = {
      installedPlugin: (userId: string, pluginId: string) =>
        userId === USER_ID && pluginId === "stock-pro" ? row : null,
      userById: (id: string) =>
        id === USER_ID ? { id, disabled: false } : null,
      desktop: () => ({ userId: USER_ID }),
    } as unknown as Db
    const server = { upgrade: () => false } as never
    // A private path resolves the install but stops at the allowlist: plain
    // 404, and nothing downstream (wake/boot/fetch) is ever reached.
    const res = await handlePluginWebhook(
      request(`/hooks/${USER_ID}/stock-pro/admin/settings`),
      new URL(`http://control.test/hooks/${USER_ID}/stock-pro/admin/settings`),
      db,
      server,
    )
    expect(res?.status).toBe(404)
  })

  test("throttle allows a burst then asks to slow down", () => {
    clearWebhookState()
    for (let i = 0; i < 30; i++) {
      expect(webhookRetryAfter("u1", "stock-pro")).toBe(0)
    }
    expect(webhookRetryAfter("u1", "stock-pro")).toBeGreaterThan(0)
    expect(webhookRetryAfter("u2", "stock-pro")).toBe(0)
    expect(webhookRetryAfter("u1", "weather-pro")).toBe(0)
    clearWebhookState()
    expect(webhookRetryAfter("u1", "stock-pro")).toBe(0)
  })

  test("publicRoutes gate 404s private WebSocket paths before any wake", async () => {
    const row = install({
      userId: USER_ID,
      pluginId: "stock-pro",
      webhookToken: "top-secret-hook",
      manifest: {
        dashboard: {
          pages: {
            entry: "server.ts",
            public: true,
            publicRoutes: ["/share/*"],
          },
        },
      } as unknown as Record<string, unknown>,
    })
    const db = {
      installedPlugin: (userId: string, pluginId: string) =>
        userId === USER_ID && pluginId === "stock-pro" ? row : null,
      userById: (id: string) =>
        id === USER_ID ? { id, disabled: false } : null,
      desktop: () => ({ userId: USER_ID }),
    } as unknown as Db
    let upgraded = false
    const server = {
      upgrade: () => {
        upgraded = true
        return true
      },
    } as never
    const blocked = await handlePluginWebhook(
      new Request(
        `http://control.test/hooks/${USER_ID}/stock-pro/api/private-ws?secret=top-secret-hook`,
        { headers: { upgrade: "websocket" } },
      ),
      new URL(
        `http://control.test/hooks/${USER_ID}/stock-pro/api/private-ws?secret=top-secret-hook`,
      ),
      db,
      server,
    )
    expect(blocked?.status).toBe(404)
    expect(upgraded).toBe(false)
  })

  test("forwardToPlugin strips upstream wildcard CORS, Set-Cookie, and stale gzip headers (#395)", async () => {
    const payload = JSON.stringify({ ok: true, data: "hook-body".repeat(20) })
    const gzipped = Bun.gzipSync(Buffer.from(payload))
    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Response(gzipped, {
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "content-length": String(gzipped.byteLength),
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, POST, OPTIONS",
            "access-control-allow-headers": "content-type",
            "access-control-allow-private-network": "true",
            "set-cookie": "ob_session=forged; Path=/",
          },
        })
      },
    })
    try {
      const row = install({ userId: USER_ID, pluginId: "stock-pro" })
      const url = new URL(
        `http://control.test/hooks/${USER_ID}/stock-pro/api/ping`,
      )
      const res = await forwardToPlugin(
        new Request(url.toString(), {
          headers: { origin: "https://evil.example" },
        }),
        url,
        row,
        {
          kind: "user",
          userId: USER_ID,
          pluginId: "stock-pro",
          rest: "/api/ping",
        },
        { port: upstream.port ?? 0, token: "page-tok" },
        undefined,
        async () => `http://127.0.0.1:${upstream.port}`,
      )
      expect(res.status).toBe(200)
      expect(res.headers.get("access-control-allow-origin")).toBeNull()
      expect(res.headers.get("access-control-allow-methods")).toBeNull()
      expect(res.headers.get("access-control-allow-headers")).toBeNull()
      expect(res.headers.get("access-control-allow-private-network")).toBeNull()
      expect(res.headers.get("set-cookie")).toBeNull()
      expect(res.headers.get("content-encoding")).toBeNull()
      expect(await res.json()).toEqual(JSON.parse(payload))
    } finally {
      upstream.stop(true)
    }
  })
})
