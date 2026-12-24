import { describe, expect, jest, test } from "bun:test"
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
        "x-open-bot-plugin-id": "external",
        "X-Open-Bot-Future": "internal",
        "x-event-id": "payload-id",
        cookie: "session=x",
      }),
      "page-tok",
    )
    expect(out.get("x-open-bot-owner-token")).toBeNull()
    expect(out.get("cookie")).toBeNull()
    expect(out.get("x-open-bot-plugin-id")).toBeNull()
    expect(out.get("x-open-bot-future")).toBeNull()
    expect(out.get("x-event-id")).toBe("payload-id")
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

  test("one throttle sweep forgets inactive installs and then stops", () => {
    clearWebhookState()
    jest.useFakeTimers()
    try {
      const baseline = jest.getTimerCount()
      for (let i = 0; i < 100; i++) webhookRetryAfter("u1", `plugin-${i}`)
      expect(jest.getTimerCount()).toBe(baseline + 1)
      jest.advanceTimersByTime(30_000)
      for (let i = 0; i < 30; i++) webhookRetryAfter("u1", "active")
      jest.advanceTimersByTime(30_000)
      expect(webhookRetryAfter("u1", "active")).toBe(30)
      jest.advanceTimersByTime(60_000)
      expect(jest.getTimerCount()).toBe(baseline)
    } finally {
      clearWebhookState()
      jest.useRealTimers()
    }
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
        `http://127.0.0.1:${upstream.port}`,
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

  test("every refusal the control plane answers on /hooks is uncacheable (#416, #417, #403)", async () => {
    clearWebhookState()
    const allowed = install({
      userId: USER_ID,
      pluginId: "stock-pro",
      manifest: {
        dashboard: {
          pages: { entry: "server.js", public: true, publicRoutes: ["/share/*"] },
        },
      } as unknown as Record<string, unknown>,
    })
    const disabledOwner = install({ userId: "u-off", pluginId: "off-pro" })
    const noDesktop = install({ userId: "u-gone", pluginId: "gone-pro" })
    const rows = [allowed, disabledOwner, noDesktop]
    const db = {
      installedPlugin: (userId: string, pluginId: string) =>
        rows.find((row) => row.userId === userId && row.pluginId === pluginId) ??
        null,
      installedPluginsByPluginId: (pluginId: string) =>
        rows.filter((row) => row.pluginId === pluginId),
      userById: (id: string) =>
        id === "u-off" ? { id, disabled: true } : { id, disabled: false },
      desktop: (userId: string) => (userId === "u-gone" ? null : { userId }),
    } as unknown as Db
    const server = { upgrade: () => false } as never
    // A proxy in front of the instance stores whatever carries no policy
    // and replays it: an opaque 404 answered before a reinstall outlived
    // the reinstall. Each answer below is the control plane's own, and
    // each must say so.
    const refusal = async (path: string) => {
      const url = new URL(`http://control.test${path}`)
      const res = await handlePluginWebhook(request(path), url, db, server)
      expect(res, path).toBeDefined()
      expect(res?.headers.get("cache-control"), path).toBe("no-store")
      return res as Response
    }
    // Not a hook path, an unknown install, a disabled owner, a desktop
    // that is gone: all one plain 404.
    expect((await refusal("/hooks/")).status).toBe(404)
    expect((await refusal(`/hooks/${USER_ID}/nope`)).status).toBe(404)
    expect((await refusal("/hooks/off-pro")).status).toBe(404)
    expect((await refusal("/hooks/gone-pro")).status).toBe(404)
    // A private path behind the allowlist, in both forms.
    expect(
      (await refusal(`/hooks/${USER_ID}/stock-pro/admin/settings`)).status,
    ).toBe(404)
    expect((await refusal("/hooks/stock-pro/admin/settings")).status).toBe(404)
    // The deprecated legacy form resolves by plugin id alone: a second
    // public install of the same id is what makes it ambiguous.
    rows.push(install({ userId: "u2", pluginId: "stock-pro" }))
    const ambiguous = await refusal("/hooks/stock-pro/share/live")
    expect(ambiguous.status).toBe(409)
    expect(await ambiguous.json()).toMatchObject({ code: "webhook_ambiguous" })
    for (let i = 0; i < 30; i++) webhookRetryAfter(USER_ID, "stock-pro")
    const throttled = await refusal(`/hooks/${USER_ID}/stock-pro/share/live`)
    expect(throttled.status).toBe(429)
    expect(throttled.headers.get("retry-after")).toMatch(/^\d+$/)
    expect(await throttled.json()).toMatchObject({ code: "webhook_throttled" })
    clearWebhookState()
  })

  test("the deprecation wrapper keeps the cache policy it wraps", () => {
    const flagged = withSecretDeprecation(
      new Response("ok", {
        headers: { "cache-control": "private, no-store" },
      }),
    )
    expect(flagged.headers.get("deprecation")).toBe("true")
    expect(flagged.headers.get("cache-control")).toBe("private, no-store")
  })
})

// The page server of these tests: one Bun server whose every answer is
// decided by the test, recording the method it was asked with.
function pageServer(answer: () => Response | Promise<Response>) {
  const seen: { method: string; path: string }[] = []
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push({ method: req.method, path: new URL(req.url).pathname })
      return answer()
    },
  })
  return {
    port: upstream.port ?? 0,
    seen,
    stop: () => upstream.stop(true),
  }
}

describe("public /hooks cache policy", () => {
  const row = install({ userId: USER_ID, pluginId: "stock-pro" })
  const parsed = {
    kind: "user",
    userId: USER_ID,
    pluginId: "stock-pro",
    rest: "/api/ping",
  } as const
  const url = new URL(`http://control.test/hooks/${USER_ID}/stock-pro/api/ping`)
  const send = (server: { port: number }, init?: RequestInit) =>
    forwardToPlugin(
      new Request(url.toString(), init),
      url,
      row,
      parsed,
      { port: server.port, token: "page-tok" },
      init?.body as BodyInit | undefined,
      `http://127.0.0.1:${server.port}`,
    )

  test("a success without a policy is private, no-store; the plugin's own policy is kept on a 2xx", async () => {
    const bare = pageServer(() => new Response("pong"))
    try {
      const res = await send(bare)
      expect(res.status).toBe(200)
      expect(res.headers.get("cache-control")).toBe("private, no-store")
      expect(await res.text()).toBe("pong")
    } finally {
      bare.stop()
    }
    const cached = pageServer(
      () =>
        new Response("asset", {
          headers: { "cache-control": "public, max-age=3600" },
        }),
    )
    try {
      const res = await send(cached)
      expect(res.status).toBe(200)
      expect(res.headers.get("cache-control")).toBe("public, max-age=3600")
    } finally {
      cached.stop()
    }
  })

  test("the plugin's policy is replaced by no-store on any status but a 2xx", async () => {
    const cases: [number, Response, string | null][] = [
      [
        404,
        new Response("no such thing", {
          status: 404,
          headers: { "cache-control": "public, max-age=3600" },
        }),
        "no-store",
      ],
      [
        302,
        new Response(null, {
          status: 302,
          headers: {
            location: "/elsewhere",
            "cache-control": "public, max-age=60",
          },
        }),
        "no-store",
      ],
      // A null-body success is still a success: its policy is the plugin's.
      [
        204,
        new Response(null, {
          status: 204,
          headers: { "cache-control": "max-age=60" },
        }),
        "max-age=60",
      ],
      [
        500,
        new Response("boom", {
          status: 500,
          headers: { "cache-control": "public, max-age=600" },
        }),
        "no-store",
      ],
      [503, new Response("starting", { status: 503 }), "private, no-store"],
    ]
    for (const [status, answer, policy] of cases) {
      const server = pageServer(() => answer)
      try {
        const res = await send(server)
        expect(res.status, String(status)).toBe(status)
        expect(res.headers.get("cache-control"), String(status)).toBe(policy)
        // A redirect is still the plugin's redirect, only uncacheable.
        if (status === 302) {
          expect(res.headers.get("location")).toBe("/elsewhere")
          expect(await res.text()).toBe("")
        } else if (status === 204) {
          expect(res.body).toBeNull()
        } else {
          await res.text()
        }
      } finally {
        server.stop()
      }
    }
  })

  test("the method is forwarded as it came — a GET is a GET", async () => {
    const server = pageServer(() => new Response("ok"))
    try {
      await (await send(server)).text()
      const posted = await send(server, {
        method: "POST",
        body: "payload",
        headers: { "content-type": "text/plain" },
      })
      await posted.text()
      expect(server.seen).toEqual([
        { method: "GET", path: "/api/ping" },
        { method: "POST", path: "/api/ping" },
      ])
    } finally {
      server.stop()
    }
  })

  test("a streamed answer is not buffered", async () => {
    let finished = false
    let chunk = 0
    const server = pageServer(() => {
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (chunk === 3) {
            controller.close()
            finished = true
            return
          }
          controller.enqueue(new TextEncoder().encode(`data: ${chunk++}\n\n`))
          await new Promise((resolve) => setTimeout(resolve, 60))
        },
      })
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      })
    })
    try {
      const res = await send(server)
      expect(res.headers.get("content-type")).toBe("text/event-stream")
      expect(res.headers.get("cache-control")).toBe("private, no-store")
      const reader = res.body?.getReader()
      expect(reader).toBeDefined()
      const decoder = new TextDecoder()
      // The first event is read while the server is still producing.
      const first = await reader?.read()
      expect(decoder.decode(first?.value)).toBe("data: 0\n\n")
      expect(finished).toBe(false)
      let rest = ""
      for (;;) {
        const next = await reader?.read()
        if (next?.done) break
        rest += decoder.decode(next?.value)
      }
      expect(rest).toBe("data: 1\n\ndata: 2\n\n")
      expect(finished).toBe(true)
    } finally {
      server.stop()
    }
  })
})
