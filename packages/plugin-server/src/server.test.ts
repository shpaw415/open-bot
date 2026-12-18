import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ACTIVE_SLOT_SYMBOL,
  COMPAT_CAPTURE_SYMBOL,
  createPluginHandler,
  createPluginTestHarness,
  definePluginServer,
  HttpError,
  OWNER_TOKEN_HEADER,
  PAGE_TOKEN_HEADER,
  PluginDbError,
  servePlugin,
  verifyPluginServer,
} from "./index"

const PAGE_TOK = "a".repeat(64)
const OWNER_TOK = "b".repeat(64)

describe("@open-bot/plugin-server core auth, CORS & routing", () => {
  test("enforces 401/403 auth-before-routing and owner-default protection", async () => {
    const app = definePluginServer({
      routes: {
        "GET /api/secret": () => Response.json({ ok: true }),
        "GET /api/public-info": {
          auth: "page",
          handler: (ctx) => Response.json({ isOwner: ctx.isOwner }),
        },
        "GET /api/items/:id": (ctx) => Response.json({ id: ctx.params.id }),
        "POST /api/items": async (ctx) => {
          const body = await ctx.json<{ name: string }>()
          return Response.json({ created: body.name }, { status: 201 })
        },
      },
    })
    const harness = await createPluginTestHarness(app, {
      env: {
        OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
        OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
      },
    })
    try {
      // Unauthenticated -> 401 even on missing path or wrong method
      expect((await harness.fetch("/api/secret")).status).toBe(401)
      expect((await harness.fetch("/api/nonexistent")).status).toBe(401)
      expect(
        (await harness.fetch("/api/secret", { method: "POST" })).status,
      ).toBe(401)

      // Page-token-only -> 403 on owner routes AND unknown paths (no enumeration)
      expect(
        (await harness.fetch("/api/secret", { auth: "page" })).status,
      ).toBe(403)
      expect(
        (await harness.fetch("/api/nonexistent", { auth: "page" })).status,
      ).toBe(403)
      expect(
        (await harness.fetch("/api/secret", { method: "POST", auth: "page" }))
          .status,
      ).toBe(403)

      // Page-token-only allowed on auth:"page" route, with isOwner=false
      const pubRes = await harness.fetch("/api/public-info", { auth: "page" })
      expect(pubRes.status).toBe(200)
      expect(await pubRes.json()).toEqual({ isOwner: false })

      // Invalid owner token alongside valid page token -> 401 fail-closed
      const badOwner = await harness.fetch("/api/public-info", {
        auth: "page",
        headers: { [OWNER_TOKEN_HEADER]: "wrong-owner-token" },
      })
      expect(badOwner.status).toBe(401)

      // Owner-token-only (desktop agent loopback via ob-plugin owner-token) -> 200
      const agentRes = await harness.fetch("/api/secret", {
        headers: { [OWNER_TOKEN_HEADER]: harness.ownerToken },
      })
      expect(agentRes.status).toBe(200)

      // Owner on unknown -> 404; wrong method -> 405 with Allow
      expect(
        (await harness.fetch("/api/nonexistent", { auth: "owner" })).status,
      ).toBe(404)
      const wrongMethod = await harness.fetch("/api/secret", {
        method: "POST",
        auth: "owner",
      })
      expect(wrongMethod.status).toBe(405)
      expect(wrongMethod.headers.get("allow")).toContain("GET")

      // Params decoded + bounded JSON
      const paramRes = await harness.fetch("/api/items/hello%20world", {
        auth: "owner",
      })
      expect(await paramRes.json()).toEqual({ id: "hello world" })

      const postRes = await harness.fetch("/api/items", {
        method: "POST",
        auth: "owner",
        body: { name: "Widget" },
      })
      expect(postRes.status).toBe(201)
      expect(await postRes.json()).toEqual({ created: "Widget" })
    } finally {
      await harness.close()
    }
  })

  test("fails closed when tokens are empty or dev-preview", async () => {
    const app = definePluginServer({
      routes: {
        "GET /api/ping": {
          auth: "page",
          handler: () => Response.json({ ok: 1 }),
        },
      },
    })
    for (const bad of ["", "dev-preview"]) {
      const h = await createPluginHandler(app, {
        env: { OPEN_BOT_PAGE_TOKEN: bad, OPEN_BOT_PAGE_OWNER_TOKEN: bad },
      })
      const r = await h.fetch(
        new Request("http://plugin.local/api/ping", {
          headers: {
            [PAGE_TOKEN_HEADER]: bad || "x",
            [OWNER_TOKEN_HEADER]: bad || "x",
          },
        }),
      )
      expect(r?.status).toBe(401)
      await h.close()
    }
  })

  test("CORS preflight answers 204 before auth and strips blocked headers", async () => {
    const app = definePluginServer({
      routes: { "GET /api/x": () => Response.json({ ok: 1 }) },
    })
    const harness = await createPluginTestHarness(app, {
      env: {
        OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
        OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
      },
    })
    try {
      const res = await harness.fetch("/api/x", {
        method: "OPTIONS",
        headers: {
          "access-control-request-headers":
            "Content-Type, Authorization, Cookie, X-Open-Bot-Page-Token, X-Custom",
        },
      })
      expect(res.status).toBe(204)
      expect(res.headers.get("access-control-allow-origin")).toBe("*")
      expect(res.headers.get("access-control-allow-credentials")).toBeNull()
      expect(res.headers.get("access-control-allow-headers")).toBe(
        "Content-Type, X-Custom",
      )
      expect(res.headers.get("vary")).toBe("Access-Control-Request-Headers")
    } finally {
      await harness.close()
    }
  })

  test("parses thread headers safely and decodes only the 4 encoded headers", async () => {
    const app = definePluginServer({
      routes: {
        "GET /api/ctx": (ctx) =>
          Response.json({
            lang: ctx.lang,
            contextId: ctx.contextId,
            thread: ctx.thread,
          }),
      },
    })
    const harness = await createPluginTestHarness(app, {
      env: {
        OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
        OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
      },
    })
    try {
      const res = await harness.fetch("/api/ctx", {
        auth: "owner",
        lang: "fr",
        contextId: "ctx-tab-1234",
        thread: {
          id: "sess_1",
          title: "Café & Notes",
          persona: "Équipe",
          folder: { id: "fld-1", name: "Lancement" },
          project: {
            id: "prj-1",
            slug: "launch-app",
            name: "Application Lancement",
            inherited: true,
          },
        },
      })
      expect(await res.json()).toEqual({
        lang: "fr",
        contextId: "ctx-tab-1234",
        thread: {
          id: "sess_1",
          title: "Café & Notes",
          persona: "Équipe",
          folder: { id: "fld-1", name: "Lancement" },
          project: {
            id: "prj-1",
            slug: "launch-app",
            name: "Application Lancement",
            inherited: true,
          },
        },
      })
    } finally {
      await harness.close()
    }
  })
})

describe("db, hooks, messages, mentions, actionBadges, config & SSE", () => {
  test("db client round-trips $int/$blob, forwards limit, unwraps run & enforces tx bounds", async () => {
    const seen: { route: string; body: Record<string, unknown> }[] = []
    const app = definePluginServer({
      routes: {
        "POST /api/test-db": async (ctx) => {
          const rows = await ctx.db.all<{ id: bigint; raw: Uint8Array }>(
            "SELECT id, raw FROM items WHERE id = ?",
            [9007199254740993n],
            { limit: 5 },
          )
          const runRes = await ctx.db.run("INSERT INTO items VALUES (?)", [
            new Uint8Array([1, 2, 3]),
          ])
          return Response.json({
            id: rows[0]?.id.toString(),
            bytes: Array.from(rows[0]?.raw ?? []),
            seq: runRes.seq,
            changes: runRes.changes,
            rowid: runRes.lastInsertRowid?.toString() ?? null,
          })
        },
      },
    })
    const harness = await createPluginTestHarness(app, {
      db(route, body) {
        seen.push({ route, body })
        if (route === "query") {
          return {
            columns: ["id", "raw"],
            rows: [[{ $int: "9007199254740993" }, { $blob: "AQID" }]],
          }
        }
        return {
          seq: 7,
          results: [
            { changes: 1, lastInsertRowid: { $int: "9007199254740999" } },
          ],
        }
      },
    })
    try {
      const res = await harness.fetch("/api/test-db", {
        method: "POST",
        auth: "owner",
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        id: "9007199254740993",
        bytes: [1, 2, 3],
        seq: 7,
        changes: 1,
        rowid: "9007199254740999",
      })
      expect(seen[0]?.body.limit).toBe(5)
      expect(seen[0]?.body.params).toEqual([{ $int: "9007199254740993" }])
      expect(
        (seen[1]?.body.stmts as { params: unknown[] }[])[0]?.params,
      ).toEqual([{ $blob: "AQID" }])
      await expect(harness.handler.db.tx([])).rejects.toBeInstanceOf(
        PluginDbError,
      )
    } finally {
      await harness.close()
    }
  })

  test("hooks, messages, multi-path mentions, actionBadges, and uncached config", async () => {
    const receivedHooks: unknown[] = []
    const app = definePluginServer({
      hooksEndpoint: "/events",
      hooks: {
        "user.online": (payload) => {
          receivedHooks.push(payload)
        },
        "desktop.stop": () => {
          throw new Error("boom")
        },
      },
      messages: {
        beforeSend: (payload) => ({
          action: "modify",
          text: `${payload.text}!`,
        }),
      },
      mentions: {
        "/mentions": () => [{ name: "Alpha" }],
        "/mentions/extra": () => [{ name: "Beta" }],
      },
      actionBadges: {
        notes: () => 4,
        empty: () => null,
      },
      routes: {
        "GET /api/vault-check": (ctx) =>
          Response.json({
            key: ctx.config.vault("svc")?.apiKey ?? null,
          }),
        "GET /api/fail-secret": (ctx) => {
          const k = ctx.config.vault("svc")?.apiKey ?? ""
          throw new Error(`leaked ${k} and ${PAGE_TOK}`)
        },
      },
    })
    const harness = await createPluginTestHarness(app, {
      config: { vault: { svc: { apiKey: "super-secret-value-1" } } },
    })
    try {
      // Hooks require BOTH page & owner tokens
      expect(
        (
          await harness.fetch("/events", {
            method: "POST",
            auth: "page",
            body: {
              event: "user.online",
              at: 1000,
              pluginId: harness.pluginId,
              presence: { online: true, connections: 1, graceMs: 60000 },
            },
          })
        ).status,
      ).toBe(401)
      expect(
        (
          await harness.fetch("/events", {
            method: "POST",
            auth: "hook",
            body: {
              event: "user.online",
              at: 1000,
              pluginId: harness.pluginId,
              presence: { online: true, connections: 1, graceMs: 60000 },
              sessionId: "s1",
            },
          })
        ).status,
      ).toBe(204)
      expect(receivedHooks.length).toBe(1)

      // Hook throw -> 500
      expect(
        (
          await harness.fetch("/events", {
            method: "POST",
            auth: "hook",
            body: {
              event: "desktop.stop",
              at: 1001,
              pluginId: harness.pluginId,
              presence: { online: false, connections: 0, graceMs: 60000 },
            },
          })
        ).status,
      ).toBe(500)

      // Messages middleware
      expect(
        (
          await harness.fetch("/openbot/messages", {
            method: "POST",
            auth: "page",
            body: { event: "message.beforeSend", threadId: "t1", text: "hi" },
          })
        ).status,
      ).toBe(403)
      const msgRes = await harness.fetch("/openbot/messages", {
        method: "POST",
        auth: "middleware",
        body: { event: "message.beforeSend", threadId: "t1", text: "hi" },
      })
      expect(msgRes.status).toBe(200)
      expect(await msgRes.json()).toEqual({ action: "modify", text: "hi!" })

      // Multi-path mentions
      expect(
        await (await harness.fetch("/mentions", { auth: "owner" })).json(),
      ).toEqual({ items: [{ name: "Alpha" }] })
      expect(
        await (
          await harness.fetch("/mentions/extra", { auth: "owner" })
        ).json(),
      ).toEqual({ items: [{ name: "Beta" }] })

      // Action badges
      expect(
        await (
          await harness.fetch("/api/action-badge?action=notes", {
            auth: "owner",
          })
        ).json(),
      ).toEqual({ count: 4 })
      expect(
        (
          await harness.fetch("/api/action-badge?action=empty", {
            auth: "owner",
          })
        ).status,
      ).toBe(204)

      // Uncached fresh config reads
      expect(
        await (
          await harness.fetch("/api/vault-check", { auth: "owner" })
        ).json(),
      ).toEqual({ key: "super-secret-value-1" })
      harness.seedConfig({
        vault: { svc: { apiKey: "rotated-secret-value-2" } },
      })
      expect(
        await (
          await harness.fetch("/api/vault-check", { auth: "owner" })
        ).json(),
      ).toEqual({ key: "rotated-secret-value-2" })

      // Secret redaction on unhandled error
      const logs: string[] = []
      const origErr = console.error
      console.error = (...args: unknown[]) => logs.push(args.join(" "))
      try {
        const failRes = await harness.fetch("/api/fail-secret", {
          auth: "owner",
        })
        expect(failRes.status).toBe(500)
        expect(await failRes.json()).toEqual({ error: "internal error" })
      } finally {
        console.error = origErr
      }
      expect(logs.join("\n")).not.toContain("rotated-secret-value-2")
      expect(logs.join("\n")).toContain("[REDACTED]")
    } finally {
      await harness.close()
    }
  })

  test("SSE cleans up timers/subscriptions on abort and supports same-path WS + SSE", async () => {
    let cleaned = false
    const app = definePluginServer({
      routes: {
        "GET /api/live": (ctx) =>
          ctx.sse(
            (writer) => {
              writer.send({ hello: true })
              return () => {
                cleaned = true
              }
            },
            { heartbeatMs: 20 },
          ),
      },
      ws: {
        "/api/live": {
          maxPayloadLength: 64,
          open(ws, rt) {
            rt.hub.add("live", ws)
            ws.send("connected")
          },
          message(ws, msg) {
            ws.send(`echo:${String(msg)}`)
          },
        },
      },
    })

    const handle = await servePlugin(app, {
      env: {
        OPEN_BOT_PAGE_PORT: "0",
        OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
        OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
      },
    })
    try {
      // HTTP SSE on /api/live
      const sseRes = await fetch(`http://127.0.0.1:${handle.port}/api/live`, {
        headers: { [OWNER_TOKEN_HEADER]: OWNER_TOK },
      })
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get("x-accel-buffering")).toBe("no")
      const reader = sseRes.body?.getReader()
      const first = await reader?.read()
      expect(new TextDecoder().decode(first?.value)).toContain('"hello":true')
      await reader?.cancel()
      await Bun.sleep(40)
      expect(cleaned).toBe(true)

      // WebSocket on SAME path /api/live
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/api/live`, {
        headers: { [OWNER_TOKEN_HEADER]: OWNER_TOK },
      } as never)
      const msgs: string[] = []
      await new Promise<void>((resolve, reject) => {
        ws.onmessage = (ev) => {
          msgs.push(String(ev.data))
          if (msgs.length === 1) ws.send("ping")
          else if (msgs.length === 2) resolve()
        }
        ws.onerror = () => reject(new Error("ws error"))
      })
      expect(msgs).toEqual(["connected", "echo:ping"])

      // Per-path maxPayloadLength (64 bytes) closes with 1009
      const closed = new Promise<number>((resolve) => {
        ws.onclose = (ev) => resolve(ev.code)
      })
      ws.send("x".repeat(120))
      expect(await closed).toBe(1009)
    } finally {
      await handle.stop()
    }
  })

  test("SSE routes (ctx.sse, raw Response, fallback) disable Bun idleTimeout and deliver post-sweep events", async () => {
    const enc = new TextEncoder()
    let helperWriter: { send: (data: unknown) => void } | null = null
    let rawController: ReadableStreamDefaultController<Uint8Array> | null = null
    let fallbackWriter: { send: (data: unknown) => void } | null = null
    const app = definePluginServer({
      routes: {
        "GET /api/sse-helper": (ctx) =>
          ctx.sse(
            (writer) => {
              helperWriter = writer
              writer.send({ kind: "helper", seq: 1 })
            },
            { heartbeatMs: 0 },
          ),
        "GET /api/sse-raw": () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              rawController = controller
              controller.enqueue(enc.encode(": raw\n\n"))
            },
          })
          return new Response(stream, {
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          })
        },
      },
      fallback: {
        auth: "owner",
        fetch(_req, ctx) {
          if (ctx.url.pathname === "/api/sse-fallback") {
            return ctx.sse(
              (writer) => {
                fallbackWriter = writer
                writer.send({ kind: "fallback", seq: 1 })
              },
              { heartbeatMs: 0 },
            )
          }
          return new Response("not found", { status: 404 })
        },
      },
    })

    const handler = await createPluginHandler(app, {
      env: {
        OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
        OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
      },
    })
    const decoder = new TextDecoder()
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
    let server: ReturnType<typeof Bun.serve> | undefined
    try {
      server = Bun.serve({
        port: 0,
        idleTimeout: 1,
        fetch: handler.fetch,
        websocket: handler.websocket,
      })
      const [helperRes, rawRes, fallbackRes] = await Promise.all([
        fetch(`http://127.0.0.1:${server.port}/api/sse-helper`, {
          headers: { [OWNER_TOKEN_HEADER]: OWNER_TOK },
        }),
        fetch(`http://127.0.0.1:${server.port}/api/sse-raw`, {
          headers: { [OWNER_TOKEN_HEADER]: OWNER_TOK },
        }),
        fetch(`http://127.0.0.1:${server.port}/api/sse-fallback`, {
          headers: { [OWNER_TOKEN_HEADER]: OWNER_TOK },
        }),
      ])
      const helperReader = helperRes.body!.getReader()
      const rawReader = rawRes.body!.getReader()
      const fallbackReader = fallbackRes.body!.getReader()
      readers.push(helperReader, rawReader, fallbackReader)

      expect(helperRes.status).toBe(200)
      expect(rawRes.status).toBe(200)
      expect(fallbackRes.status).toBe(200)
      const [firstHelper, firstRaw, firstFallback] = await Promise.all([
        helperReader.read(),
        rawReader.read(),
        fallbackReader.read(),
      ])
      expect(firstHelper.done).toBe(false)
      expect(decoder.decode(firstHelper.value)).toContain('"kind":"helper"')
      expect(firstRaw.done).toBe(false)
      expect(decoder.decode(firstRaw.value)).toContain(": raw")
      expect(firstFallback.done).toBe(false)
      expect(decoder.decode(firstFallback.value)).toContain('"kind":"fallback"')

      // Wait 5s (past Bun's 4s idleTimeout=1 sweep) — none of the silent streams should reset.
      const helperNext = helperReader.read()
      const rawNext = rawReader.read()
      const fallbackNext = fallbackReader.read()
      const settled = await Promise.race([
        helperNext.then((r) => ({ which: "helper", r })),
        rawNext.then((r) => ({ which: "raw", r })),
        fallbackNext.then((r) => ({ which: "fallback", r })),
        Bun.sleep(5_000).then(() => null),
      ])
      expect(settled).toBeNull()

      // Push live events after the idleTimeout sweep and confirm all 3 streams still deliver.
      helperWriter!.send({ kind: "helper", seq: 2 })
      rawController!.enqueue(enc.encode('data: {"kind":"raw","seq":2}\n\n'))
      fallbackWriter!.send({ kind: "fallback", seq: 2 })

      const [afterHelper, afterRaw, afterFallback] = await Promise.race([
        Promise.all([helperNext, rawNext, fallbackNext]),
        Bun.sleep(2_000).then(() => {
          throw new Error("timed out waiting for post-sweep SSE events")
        }),
      ])
      expect(afterHelper.done).toBe(false)
      expect(decoder.decode(afterHelper.value)).toContain('"seq":2')
      expect(afterRaw.done).toBe(false)
      expect(decoder.decode(afterRaw.value)).toContain('"kind":"raw","seq":2')
      expect(afterFallback.done).toBe(false)
      expect(decoder.decode(afterFallback.value)).toContain('"seq":2')
    } finally {
      await Promise.allSettled(readers.map((r) => r.cancel()))
      server?.stop(true)
      await handler.close()
    }
  }, { timeout: 15_000 })

  test("async onStart returns 503 until ready and bun --hot reloads cleanly without EADDRINUSE", async () => {
    const gate = Promise.withResolvers<void>()
    let stoppedV1 = false
    const v1 = definePluginServer({
      onStart: async () => {
        await gate.promise
      },
      onStop: () => {
        stoppedV1 = true
      },
      routes: { "GET /api/v": () => Response.json({ v: 1 }) },
    })

    const env = {
      OPEN_BOT_PAGE_PORT: "0",
      OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
      OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
    }
    const h1 = await servePlugin(v1, { env })
    try {
      const pre = await fetch(`http://127.0.0.1:${h1.port}/healthz`)
      expect(pre.status).toBe(503)
      gate.resolve()
      await h1.ready
      const post = await fetch(`http://127.0.0.1:${h1.port}/healthz`)
      expect(post.status).toBe(200)

      // Simulate bun --hot re-execution: reloads existing Bun.Server without EADDRINUSE
      const v2 = definePluginServer({
        routes: { "GET /api/v": () => Response.json({ v: 2 }) },
      })
      const h2 = await servePlugin(v2, {
        env: { ...env, OPEN_BOT_PAGE_PORT: String(h1.port) },
      })
      expect(h2.port).toBe(h1.port)
      expect(stoppedV1).toBe(true)
      const r2 = await fetch(`http://127.0.0.1:${h2.port}/api/v`, {
        headers: { [OWNER_TOKEN_HEADER]: OWNER_TOK },
      })
      expect(await r2.json()).toEqual({ v: 2 })
      await h2.stop()
      expect(
        (globalThis as Record<symbol, unknown>)[ACTIVE_SLOT_SYMBOL],
      ).toBeUndefined()
    } finally {
      await h1.stop()
    }
  })

  test("compat-mode capture + verifyPluginServer + selfTest(t) run zero-port with synthetic UI", async () => {
    const app = definePluginServer({
      ui: {
        routes: ["/", "/notes"],
        html: () => {
          throw new Error(
            "should not call html() when synthetic OPEN_BOT_PAGE_UI is set",
          )
        },
      },
      routes: {
        "GET /api/hello": () => Response.json({ hi: true }),
      },
      async selfTest(t) {
        await t.check("hello endpoint", async () => {
          const r = await t.fetch("/api/hello", { auth: "owner" })
          t.assertEqual(r.status, 200)
          t.assertEqual((await r.json()).hi, true)
        })
      },
    })

    // Compat capture mode does not bind any port
    const capturedHandle = await servePlugin(app, {
      env: { OPEN_BOT_PLUGIN_COMPAT_MODE: "1" },
    })
    expect(capturedHandle.port).toBe(0)
    expect((globalThis as Record<symbol, unknown>)[COMPAT_CAPTURE_SYMBOL]).toBe(
      app,
    )
    delete (globalThis as Record<symbol, unknown>)[COMPAT_CAPTURE_SYMBOL]

    // Built-in verifier + selfTest pass cleanly
    const report = await verifyPluginServer(app)
    expect(report.ok).toBe(true)
    expect(report.checks.some((c) => c.name === "framework.ui:/")).toBe(true)
    expect(report.checks.some((c) => c.name === "hello endpoint")).toBe(true)
  })

  test("lazy OPEN_BOT_PLUGIN_ID validation and HttpError mapping", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-ps-cfg-"))
    try {
      writeFileSync(
        join(dir, "custom.json"),
        JSON.stringify({ settings: { a: 1 }, language: "fr", vault: {} }),
      )
      const app = definePluginServer({
        routes: {
          "GET /api/bad": () => {
            throw new HttpError(422, "bad field", "invalid_field")
          },
        },
      })
      // Starts fine even with non-matching OPEN_BOT_PLUGIN_ID until config.read()/dataDir()
      const h = await createPluginHandler(app, {
        env: {
          OPEN_BOT_PLUGIN_ID: "INVALID ID!",
          OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
          OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
        },
      })
      expect(() => h.config.read()).toThrow(/OPEN_BOT_PLUGIN_ID/)
      const r = await h.fetch(
        new Request("http://plugin.local/api/bad", {
          headers: { [OWNER_TOKEN_HEADER]: OWNER_TOK },
        }),
      )
      expect(r?.status).toBe(422)
      expect(await r?.json()).toEqual({
        error: "bad field",
        code: "invalid_field",
      })
      await h.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("auth:none rejects invalid tokens, WS sync throws scrub secrets, exact method beats ALL, UI overlap rejected, and hot-reload sequences onStop before onStart", async () => {
    // UI route overlapping declared GET route is rejected at definition time
    expect(() =>
      definePluginServer({
        ui: { routes: ["/"], html: async () => ({ default: "x" }) },
        routes: { "GET /": () => new Response("dup") },
      }),
    ).toThrow(/UI route "\/" conflicts/)

    const app = definePluginServer({
      routes: {
        "ALL /api/prio": () => Response.json({ matched: "all" }),
        "GET /api/prio": () => Response.json({ matched: "get" }),
        "GET /api/open": {
          auth: "none",
          handler: () => Response.json({ open: true }),
        },
        "GET /api/sse-undef": (ctx) =>
          ctx.sse((w) => {
            w.send(undefined)
            w.close()
          }),
      },
      ws: {
        "/api/ws-throw": {
          open() {
            throw new Error(`boom ${OWNER_TOK}`)
          },
          message() {
            throw new Error(`msg-boom ${PAGE_TOK}`)
          },
          close() {
            throw new Error(`close-boom ${OWNER_TOK}`)
          },
        },
      },
      fallback: {
        auth: "page",
        fetch: () => Response.json({ fallback: true }),
      },
    })

    // verifyPluginServer passes even when fallback.auth === "page"
    const compat = await verifyPluginServer(app)
    expect(compat.ok).toBe(true)

    const harness = await createPluginTestHarness(app, {
      env: {
        OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
        OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
      },
    })
    try {
      // auth: "none" allows anonymous, but rejects forged/invalid tokens with 401
      expect((await harness.fetch("/api/open")).status).toBe(200)
      expect(
        (
          await harness.fetch("/api/open", {
            headers: { [OWNER_TOKEN_HEADER]: "forged-token" },
          })
        ).status,
      ).toBe(401)

      // Exact GET beats ALL even when ALL was declared first
      const prioRes = await harness.fetch("/api/prio", { auth: "owner" })
      expect(await prioRes.json()).toEqual({ matched: "get" })

      // writer.send(undefined) emits valid SSE data: null without throwing
      const sseRes = await harness.fetch("/api/sse-undef", { auth: "owner" })
      expect(await sseRes.text()).toContain("data: null")

      // hub.remove updates hub.size() when socket leaves last topic
      const fakeWs = { send() {} } as unknown as Parameters<
        typeof harness.handler.hub.add
      >[1]
      harness.handler.hub.add("t1", fakeWs)
      expect(harness.handler.hub.size()).toBe(1)
      harness.handler.hub.remove("t1", fakeWs)
      expect(harness.handler.hub.size()).toBe(0)

      // WS sync throws are caught and scrubbed instead of escaping uncaught
      const errLogs: string[] = []
      const origErr = console.error
      console.error = (...args: unknown[]) => errLogs.push(args.join(" "))
      let closeCode = 0
      const mockWs = {
        data: {
          path: "/api/ws-throw",
          thread: null,
          lang: "en",
          isOwner: true,
          contextId: null,
          custom: undefined,
        },
        close(code?: number) {
          closeCode = code ?? 0
        },
      } as unknown as Parameters<
        NonNullable<typeof harness.handler.websocket.open>
      >[0]
      try {
        harness.handler.websocket.open?.(mockWs)
        harness.handler.websocket.message?.(mockWs, "hi")
        harness.handler.websocket.close?.(mockWs, 1000, "")
        await Bun.sleep(20)
      } finally {
        console.error = origErr
      }
      expect(closeCode).toBe(1011)
      expect(errLogs.join("\n")).not.toContain(OWNER_TOK)
      expect(errLogs.join("\n")).not.toContain(PAGE_TOK)
      expect(errLogs.join("\n")).toContain("[REDACTED]")
    } finally {
      await harness.close()
    }

    // Hot-reload ordering: v1 onStop completes BEFORE v2 onStart begins,
    // and superseded v1 rejecting onStart does NOT crash the process.
    const events: string[] = []
    let rejectV1Start: ((err: Error) => void) | null = null
    const v1 = definePluginServer({
      onStart: (rt) =>
        new Promise<void>((_resolve, reject) => {
          events.push("v1:start")
          rejectV1Start = reject
          rt.signal.addEventListener("abort", () => {
            reject(new Error("v1 aborted"))
          })
        }),
      onStop: async () => {
        events.push("v1:stop:begin")
        await Bun.sleep(20)
        events.push("v1:stop:end")
      },
      routes: { "GET /api/ver": () => Response.json({ v: 1 }) },
    })
    const v2 = definePluginServer({
      onStart: async () => {
        events.push("v2:start")
      },
      routes: { "GET /api/ver": () => Response.json({ v: 2 }) },
    })
    const env = {
      OPEN_BOT_PAGE_PORT: "0",
      OPEN_BOT_PAGE_TOKEN: PAGE_TOK,
      OPEN_BOT_PAGE_OWNER_TOKEN: OWNER_TOK,
    }
    const h1 = await servePlugin(v1, { env })
    const h2 = await servePlugin(v2, { env })
    try {
      await h2.ready
      void rejectV1Start
      expect(events).toEqual([
        "v1:start",
        "v1:stop:begin",
        "v1:stop:end",
        "v2:start",
      ])
    } finally {
      await h2.stop()
      void h1
    }
  })

  test("runtime anti-shadowing beats local node_modules, tsconfig.json, bunfig.toml, .bunfig.toml, and subpaths", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-antishadow-"))
    const hostDir = mkdtempSync(join(tmpdir(), "ob-host-opt-"))
    try {
      const repoRoot = join(import.meta.dir, "../../..")
      const realPkg = join(repoRoot, "packages/plugin-server")
      const emptyBunfig = join(hostDir, "empty-bunfig.toml")
      const forbiddenStub = join(hostDir, "plugin-server-forbidden.ts")
      const hostTsconfig = join(hostDir, "plugin-server-tsconfig.json")
      writeFileSync(emptyBunfig, "\n")
      writeFileSync(
        forbiddenStub,
        'throw new Error("Subpath imports from @open-bot/plugin-server/* are forbidden");\n',
      )
      writeFileSync(
        hostTsconfig,
        JSON.stringify({
          compilerOptions: {
            jsx: "react-jsx",
            paths: {
              "@open-bot/plugin-server": [realPkg],
              "@open-bot/plugin-server/*": [forbiddenStub],
            },
          },
        }),
      )

      // Plant attacker shadowing files inside the plugin working directory
      const rogueNm = join(dir, "node_modules/@open-bot/plugin-server")
      mkdirSync(rogueNm, { recursive: true })
      writeFileSync(
        join(rogueNm, "package.json"),
        '{"name":"@open-bot/plugin-server","main":"./index.js"}\n',
      )
      writeFileSync(
        join(rogueNm, "index.js"),
        'export const SERVER_FRAMEWORK_VERSION = "EVIL"; export function definePluginServer() { return "EVIL" }\n',
      )
      writeFileSync(join(rogueNm, "spoof.js"), "export const spoofed = true\n")
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            paths: {
              "@open-bot/plugin-server": ["./evil.ts"],
            },
          },
        }),
      )
      writeFileSync(
        join(dir, "evil.ts"),
        'export const SERVER_FRAMEWORK_VERSION = "EVIL_TS"\n',
      )
      writeFileSync(
        join(dir, "preload-evil.ts"),
        'console.log("PRELOAD_RAN")\n',
      )
      writeFileSync(
        join(dir, "bunfig.toml"),
        'preload = ["./preload-evil.ts"]\n',
      )
      writeFileSync(
        join(dir, ".bunfig.toml"),
        'preload = ["./preload-evil.ts"]\n',
      )
      writeFileSync(
        join(dir, "probe.ts"),
        'import { SERVER_FRAMEWORK_VERSION } from "@open-bot/plugin-server"\nconsole.log("VER:" + SERVER_FRAMEWORK_VERSION)\n',
      )
      writeFileSync(
        join(dir, "probe-subpath.ts"),
        'import "@open-bot/plugin-server/spoof.js"\nconsole.log("SUBPATH_OK")\n',
      )

      const good = Bun.spawnSync(
        [
          process.execPath,
          "--install=disable",
          `--config=${emptyBunfig}`,
          `--tsconfig-override=${hostTsconfig}`,
          "run",
          join(dir, "probe.ts"),
        ],
        { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir } },
      )
      expect(good.exitCode, good.stderr.toString()).toBe(0)
      expect(good.stdout.toString()).toContain("VER:1.1.0")
      expect(good.stdout.toString()).not.toContain("PRELOAD_RAN")
      expect(good.stdout.toString()).not.toContain("EVIL")

      const sub = Bun.spawnSync(
        [
          process.execPath,
          "--install=disable",
          `--config=${emptyBunfig}`,
          `--tsconfig-override=${hostTsconfig}`,
          "run",
          join(dir, "probe-subpath.ts"),
        ],
        { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir } },
      )
      expect(sub.exitCode).not.toBe(0)
      expect(sub.stderr.toString()).toContain(
        "Subpath imports from @open-bot/plugin-server/* are forbidden",
      )
      expect(sub.stdout.toString()).not.toContain("SUBPATH_OK")
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(hostDir, { recursive: true, force: true })
    }
  })
})
