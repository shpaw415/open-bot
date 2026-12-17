const expected = process.env.OPEN_BOT_PAGE_TOKEN ?? ""
const authorized = (req: Request) =>
  expected !== "" &&
  expected !== "dev-preview" &&
  req.headers.get("x-open-bot-page-token") === expected

const withCors = (res: Response, req?: Request) => {
  const headers = new Headers(res.headers)
  headers.set("access-control-allow-origin", "*")
  if (req?.method === "OPTIONS") {
    headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
    headers.set("access-control-allow-headers", "content-type")
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

const bundle = process.env.OPEN_BOT_PAGE_UI
const page = bundle
  ? {
      GET: (req: Request) =>
        withCors(
          new Response(Bun.file(bundle), {
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
          req,
        ),
    }
  : (await import("./index.html")).default

function handleRequest(req: Request): Response {
  const url = new URL(req.url)
  if (url.pathname === "/healthz") return new Response("ok")
  if (!authorized(req)) return new Response("unauthorized", { status: 401 })
  return new Response("Not found", { status: 404 })
}

Bun.serve({
  port: Number(process.env.OPEN_BOT_PAGE_PORT ?? 4740),
  development: false,
  routes: { "/": page, "/floating": page, "/transcript": page },
  fetch(req) {
    if (req.method === "OPTIONS") return withCors(new Response(null, { status: 204 }), req)
    try {
      return withCors(handleRequest(req), req)
    } catch {
      return withCors(new Response("internal error", { status: 500 }), req)
    }
  },
})
