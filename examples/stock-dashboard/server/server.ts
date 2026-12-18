// Stock Dashboard example page server built on @open-bot/plugin-server.
//
// The host framework enforces owner-only auth (x-open-bot-owner-token),
// opaque-frame CORS, /healthz readiness, frozen OPEN_BOT_PAGE_UI vs live
// index.html bundling, synced DB access (ctx.db), mentions, action badges,
// WebSocket payload bounds, and SSE teardown.
import {
  definePluginServer,
  type PluginRuntime,
  type SseWriter,
  servePlugin,
} from "@open-bot/plugin-server"

type StockItem = { id: number; name: string; qty: number }

const items: StockItem[] = [
  { id: 1, name: "Widget", qty: 12 },
  { id: 2, name: "Gear", qty: 40 },
  { id: 3, name: "Lever", qty: 7 },
]
let nextId = 4

const sseClients = new Set<SseWriter>()

function broadcast(runtime: PluginRuntime) {
  const payload = { items }
  for (const client of [...sseClients]) {
    try {
      client.send(payload)
    } catch {
      sseClients.delete(client)
    }
  }
  runtime.hub.broadcast("live", payload)
}

function summary() {
  return {
    count: items.length,
    total: items.reduce((sum, item) => sum + item.qty, 0),
    rows: items.map((item) => [item.name, String(item.qty)]),
  }
}

export const app = definePluginServer({
  ui: {
    routes: ["/", "/notes"],
    html: () => import("./index.html"),
  },

  mentions: (ctx) => {
    const fr = ctx.lang === "fr"
    return items.map((item) => ({
      name: item.name,
      description: fr ? `${item.qty} en stock` : `${item.qty} in stock`,
      aliases: [String(item.id)],
      hint: fr
        ? `id d’article ${item.id} ; ajoutez ou retirez-le sur la page Stock`
        : `stock item id ${item.id}; add or remove it on the Stock dashboard page`,
    }))
  },

  actionBadges: {
    "open-notes": async (ctx) => {
      if (!ctx.thread) return null
      try {
        const res = await ctx.db.query(
          "SELECT COUNT(*) FROM notes WHERE thread_id = ?",
          [ctx.thread.id],
        )
        const raw = res.rows[0]?.[0]
        return typeof raw === "number" ? raw : Number(raw ?? 0)
      } catch {
        return null
      }
    },
  },

  routes: {
    "GET /api/summary": () => Response.json(summary()),

    "GET /api/notes": async (ctx) => {
      if (!ctx.thread) {
        return Response.json({ error: "thread is required" }, { status: 400 })
      }
      try {
        const rows = await ctx.db.all<{ id: string; body: string }>(
          "SELECT id, body FROM notes WHERE thread_id = ? ORDER BY updated_at DESC, id",
          [ctx.thread.id],
        )
        return Response.json({ notes: rows })
      } catch {
        return Response.json(
          { error: "the plugin database is not reachable from here" },
          { status: 502 },
        )
      }
    },

    "GET /api/items": () => Response.json({ items }),

    "POST /api/items": async (ctx) => {
      const body: Record<string, unknown> =
        (await ctx
          .json<Record<string, unknown>>()
          .catch((): Record<string, unknown> => ({}))) ?? {}
      const name = String(body.name ?? "").trim()
      const qty = Number(body.qty ?? 0)
      if (!name) {
        return Response.json({ error: "name is required" }, { status: 400 })
      }
      if (!Number.isFinite(qty) || qty < 0) {
        return Response.json({ error: "qty must be a number" }, { status: 400 })
      }
      const item: StockItem = { id: nextId++, name, qty: Math.round(qty) }
      items.push(item)
      broadcast(ctx)
      return Response.json({ item }, { status: 201 })
    },

    "DELETE /api/items/:id": (ctx) => {
      const id = Number(ctx.params.id)
      if (!Number.isInteger(id)) {
        return Response.json({ error: "not found" }, { status: 404 })
      }
      const index = items.findIndex((item) => item.id === id)
      if (index === -1) {
        return Response.json({ error: "not found" }, { status: 404 })
      }
      items.splice(index, 1)
      broadcast(ctx)
      return Response.json({ ok: true })
    },

    // SSE fallback on /api/live (same path also upgrades WebSockets below).
    "GET /api/live": (ctx) =>
      ctx.sse((writer) => {
        sseClients.add(writer)
        writer.send({ items })
        return () => {
          sseClients.delete(writer)
        }
      }),
  },

  ws: {
    "/api/live": {
      auth: "owner",
      maxPayloadLength: 4096,
      open(ws, runtime) {
        runtime.hub.add("live", ws)
        ws.send(JSON.stringify({ items }))
      },
      message(ws, message) {
        if (typeof message !== "string" || message.length > 4096) {
          ws.close(1009, "message too large")
        }
      },
    },
  },

  async selfTest(t) {
    await t.check("summary & items endpoints", async () => {
      const sum = await t.fetch("/api/summary", { auth: "owner" })
      t.assertEqual(sum.status, 200)
      const data = (await sum.json()) as { count: number }
      t.assert(data.count >= 3, "seeded stock items present")
    })
    await t.check("notes reads from synced db", async () => {
      t.mockDb((route) =>
        route === "query"
          ? { columns: ["id", "body"], rows: [["n1", "Check stock"]] }
          : { seq: 1, results: [{ changes: 1, lastInsertRowid: 1 }] },
      )
      const res = await t.fetch("/api/notes", {
        auth: "owner",
        thread: {
          id: "t-self",
          title: "Stock",
          persona: null,
          folder: null,
          project: null,
        },
      })
      t.assertEqual(res.status, 200)
      const body = (await res.json()) as {
        notes: { id: string; body: string }[]
      }
      t.assertEqual(body.notes[0]?.body, "Check stock")
    })
  },
})

if (import.meta.main) {
  await servePlugin(app)
}
