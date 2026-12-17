// Stock Dashboard example page server.
//
// Run by the control plane with Bun — lazily: the first dashboard request,
// webhook hit or @mention lookup starts it, and five idle minutes stop it:
//   OPEN_BOT_PAGE_PORT  port to listen on
//   OPEN_BOT_PAGE_TOKEN shared secret (arrives as x-open-bot-page-token)
//   OPEN_BOT_PLUGIN_ID  this plugin's id
//   OPEN_BOT_PAGE_UI    frozen installs: absolute path to the control plane's
//                       standalone bundle of index.html (all assets inlined)
// Settings and vault keys live in ~/.config/open-bot/plugin-<id>.json.
//
// A chat action button (dashboard.actions) opens this same UI on "/notes":
// a page beside the conversation that keeps a note per conversation in the
// plugin's synced database (dashboard.database). The page itself reads and
// writes that database through window.openbot.db; this server reaches the
// same data through the control plane, with the page token (see db()).
//
// The dashboard UI is real files next to this script — index.html + app.ts +
// styles.css — never template strings. Two ways it reaches the browser:
// - Frozen installs (marketplace): the control plane bundles index.html with
//   `bun build --compile --target=browser` at install and passes the single
//   self-contained file through OPEN_BOT_PAGE_UI.
// - Local installs and previews: the checkout runs with `bun --hot` and the
//   HTML import below bundles live — edit app.ts and reload, no build step.

type StockItem = { id: number; name: string; qty: number }

const port = Number(process.env.OPEN_BOT_PAGE_PORT ?? 4740)

// The page token proves a request came through a control-plane proxy (the
// dashboard proxy and /hooks inject it); the user's session never reaches this
// server. It is required on everything beyond /healthz — the pattern every
// plugin page server is held to. Open only when no token is configured (a plain
// `bun server/server.ts`) or under ob-preview's fixed dev token; never accept
// a fixed literal as a credential while a real token is set.
const expectedToken = process.env.OPEN_BOT_PAGE_TOKEN ?? ""
const authorized = (req: Request) =>
  expectedToken !== "" &&
  expectedToken !== "dev-preview" &&
  req.headers.get("x-open-bot-page-token") === expectedToken

// The owner proof, for /api/notes only: the dashboard proxies inject
// x-open-bot-owner-token (env OPEN_BOT_PAGE_OWNER_TOKEN) and the public
// /hooks endpoint never does. An exact match lets the desktop agent exercise
// the server-side database read on an installed copy (`ob-plugin owner-token
// <id>` prints it) — no command prints the page token. Exact only, never
// "open while none is configured": this route would then answer anyone who
// lacks the page token.
const expectedOwner = process.env.OPEN_BOT_PAGE_OWNER_TOKEN ?? ""
const ownerAuthorized = (req: Request) =>
  expectedOwner !== "" &&
  expectedOwner !== "dev-preview" &&
  req.headers.get("x-open-bot-owner-token") === expectedOwner
const notesAuthorized = (req: Request) =>
  authorized(req) || ownerAuthorized(req)

// The plugin's synced database (dashboard.database), from the page server:
// through the control plane, with the page token — it says which user's
// install of which plugin is asking. Reads are {sql, params}; writes are
// {stmts: [{sql, params}]} on /exec. Outside the dashboard (a plain `bun
// server/server.ts`, the ob-preview dev server) no token is registered, so
// the call is refused: answer that, never a hang.
async function db(route: "query" | "exec", body: unknown): Promise<unknown> {
  const base = process.env.OPEN_BOT_CONTROL_URL ?? "http://open-bot:8787"
  const res = await fetch(`${base}/api/plugins/db/${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-open-bot-page-token": expectedToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  return res.json()
}

// In-memory stock. Restart the page server (settings change, upgrade) resets
// it; durable state belongs in the plugin's synced database (see /api/notes).
const items: StockItem[] = [
  { id: 1, name: "Widget", qty: 12 },
  { id: 2, name: "Gear", qty: 40 },
  { id: 3, name: "Lever", qty: 7 },
]
let nextId = 4

type SseClient = { send: (line: string) => void }
type WsClient = { send: (payload: string) => void }
const sseClients = new Set<SseClient>()
const wsClients = new Set<WsClient>()

function broadcast() {
  const json = JSON.stringify({ items })
  const line = `data: ${json}\n\n`
  for (const client of [...sseClients]) {
    try {
      client.send(line)
    } catch {
      sseClients.delete(client)
    }
  }
  for (const client of [...wsClients]) {
    try {
      client.send(json)
    } catch {
      wsClients.delete(client)
    }
  }
}

function summary() {
  return {
    count: items.length,
    total: items.reduce((sum, item) => sum + item.qty, 0),
    rows: items.map((item) => [item.name, String(item.qty)]),
  }
}

// The "/" route (and "/notes", the page a chat action opens — the same
// bundle: app.ts reads the path). Frozen installs serve the control plane's
// standalone bundle file (scoped to GET/HEAD so OPTIONS falls through to
// fetch); local checkouts import index.html live — Bun bundles app.ts and
// styles.css into it and hot-reloads on edits. The HTML import only works as
// a static routes value, so the table branches on the mode before start.
// Sandboxed plugin frames run on an opaque origin (Origin: null). Wrap HTTP
// responses with wildcard non-credentialed CORS headers and answer OPTIONS
// preflights before the token gate (the dashboard frame proxy replaces ACAO
// with credentialed origin reflection).
const blockedCorsHeaders = new Set([
  "authorization",
  "cookie",
  "x-open-bot-page-token",
  "x-open-bot-owner-token",
  "x-open-bot-webhook-secret",
])
const corsHeaderToken = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const allowHeadersFor = (raw: string | null): string => {
  if (!raw || raw.length > 512) return "content-type"
  const kept: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(",")) {
    const name = part.trim()
    if (!name || !corsHeaderToken.test(name)) return "content-type"
    const lower = name.toLowerCase()
    if (blockedCorsHeaders.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    kept.push(name)
  }
  return kept.length > 0 ? kept.join(", ") : "content-type"
}
const withCors = (res: Response, req?: Request): Response => {
  const headers = new Headers(res.headers)
  headers.set("access-control-allow-origin", "*")
  if (req?.method === "OPTIONS") {
    headers.set(
      "access-control-allow-methods",
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    )
    const asked = req.headers.get("access-control-request-headers")
    headers.set("access-control-allow-headers", allowHeadersFor(asked))
    headers.set("vary", "Access-Control-Request-Headers")
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

const routes = process.env.OPEN_BOT_PAGE_UI
  ? {
      "/": {
        GET: (req: Request) =>
          withCors(
            new Response(Bun.file(process.env.OPEN_BOT_PAGE_UI as string), {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
            req,
          ),
      },
      "/notes": {
        GET: (req: Request) =>
          withCors(
            new Response(Bun.file(process.env.OPEN_BOT_PAGE_UI as string), {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
            req,
          ),
      },
    }
  : await import("./index.html").then((m) => ({
      "/": m.default,
      "/notes": m.default,
    }))

async function handleRequest(req: Request): Promise<Response | undefined> {
  const url = new URL(req.url)

  if (url.pathname === "/healthz") return new Response("ok")
  const badge =
    url.pathname === "/api/action-badge" &&
    url.searchParams.get("action") === "open-notes" &&
    req.method === "GET"
  if (url.pathname !== "/api/notes" && !authorized(req))
    return new Response("unauthorized", { status: 401 })

  if (url.pathname === "/mentions") {
    // The control plane injects the dashboard's language (Config page →
    // Langue) on every proxied request — localize with it, never ask the
    // user to pick inside the plugin.
    const fr = req.headers.get("x-open-bot-language") === "fr"
    return Response.json({
      items: items.map((item) => ({
        name: item.name,
        description: fr ? `${item.qty} en stock` : `${item.qty} in stock`,
        aliases: [String(item.id)],
        hint: fr
          ? `id d’article ${item.id} ; ajoutez ou retirez-le sur la page Stock`
          : `stock item id ${item.id}; add or remove it on the Stock dashboard page`,
      })),
    })
  }

  if (url.pathname === "/api/summary") return Response.json(summary())

  // The conversation's notes, read by the page server. Which conversation
  // is the page's own statement: the dashboard's frame bridge puts the
  // conversation the page was opened for on its requests
  // (x-open-bot-thread; the title and persona ride along, percent-encoded).
  if (badge || url.pathname === "/api/notes") {
    if (!notesAuthorized(req))
      return new Response("unauthorized", { status: 401 })
    const thread = req.headers.get("x-open-bot-thread") ?? ""
    if (!thread) {
      return Response.json({ error: "thread is required" }, { status: 400 })
    }
    try {
      if (badge) {
        const result = (await db("query", {
          sql: "SELECT COUNT(*) FROM notes WHERE thread_id = ?",
          params: [thread],
        })) as { rows?: [number][] }
        return Response.json({ count: result.rows?.[0]?.[0] })
      }
      const reply = (await db("query", {
        sql: "SELECT id, body FROM notes WHERE thread_id = ? ORDER BY updated_at DESC, id",
        params: [thread],
      })) as { columns?: string[]; rows?: [string, string][]; error?: string }
      if (!reply.rows) {
        return Response.json(
          { error: reply.error ?? "no answer" },
          { status: 502 },
        )
      }
      return Response.json({
        notes: reply.rows.map(([id, body]) => ({ id, body })),
      })
    } catch {
      return Response.json(
        { error: "the plugin database is not reachable from here" },
        { status: 502 },
      )
    }
  }

  if (url.pathname === "/api/items" && req.method === "GET") {
    return Response.json({ items })
  }

  if (url.pathname === "/api/items" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) ?? {}
    const name = String(body.name ?? "").trim()
    const qty = Number(body.qty ?? 0)
    if (!name)
      return Response.json({ error: "name is required" }, { status: 400 })
    if (!Number.isFinite(qty) || qty < 0) {
      return Response.json({ error: "qty must be a number" }, { status: 400 })
    }
    const item = { id: nextId++, name, qty: Math.round(qty) }
    items.push(item)
    broadcast()
    return Response.json({ item }, { status: 201 })
  }

  const remove = url.pathname.match(/^\/api\/items\/(\d+)$/)
  if (remove && req.method === "DELETE") {
    const id = Number(remove[1])
    const index = items.findIndex((item) => item.id === id)
    if (index === -1)
      return Response.json({ error: "not found" }, { status: 404 })
    items.splice(index, 1)
    broadcast()
    return Response.json({ ok: true })
  }

  if (url.pathname === "/api/live") {
    if (!ownerAuthorized(req)) return new Response("forbidden", { status: 403 })
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const upgraded = server.upgrade(req)
      if (upgraded) return undefined
      return new Response("upgrade failed", { status: 400 })
    }
    // Server-sent events fallback for HTTP stream clients.
    const encoder = new TextEncoder()
    let client: SseClient
    const stream = new ReadableStream({
      start(controller) {
        client = {
          send: (line) => controller.enqueue(encoder.encode(line)),
        }
        sseClients.add(client)
        client.send(`data: ${JSON.stringify({ items })}\n\n`)
      },
      cancel() {
        sseClients.delete(client)
      },
    })
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      },
    })
  }

  return new Response("not found", { status: 404 })
}

const server = Bun.serve({
  port,
  development: false,
  routes,
  async fetch(req) {
    if (req.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), req)
    }
    try {
      const res = await handleRequest(req)
      return res ? withCors(res, req) : undefined
    } catch {
      return withCors(new Response("internal error", { status: 500 }), req)
    }
  },
  websocket: {
    maxPayloadLength: 16_384,
    open(ws) {
      wsClients.add(ws)
      ws.send(JSON.stringify({ items }))
    },
    message(ws, message) {
      if (typeof message !== "string" || message.length > 4096) {
        ws.close(1009, "message too large")
      }
    },
    close(ws) {
      wsClients.delete(ws)
    },
  },
})

export { server }
