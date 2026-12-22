import { readBoundedBytes } from "../body-limit"
import { cookieHash, type Hosting, type Route, siteCookie } from "./access"
import type { LiveSocket } from "./live"

export type Upgrade = (
  data: LiveSocket,
  headers: Record<string, string>,
) => boolean

export async function dispatchSite(
  ctx: Hosting,
  req: Request,
  route: Route,
  host: string,
  deny: (status?: number) => Response,
  upgrade?: Upgrade,
) {
  const url = new URL(req.url)
  const h = req.headers
  const socket = url.pathname === "/live"
  if (
    !route.dynamic ||
    route.preview ||
    url.search ||
    h.has("content-encoding") ||
    (h.has("origin") && h.get("origin") !== `https://${host}`) ||
    (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin") ||
    socket !== h.has("upgrade")
  )
    return deny()
  const program = ctx.db.sites.program(route.id, route.build)
  if (!program) return deny()
  const match = program.routes.find(
    (r) => r.path === url.pathname && r.method === req.method,
  )
  if (socket ? !program.live : !match) return deny()
  const restricted = socket || !route.public || match?.access === "member"
  const hash = restricted ? cookieHash(req, siteCookie) : undefined
  const member = restricted ? ctx.access.member(hash, host, route) : undefined
  if (restricted && !member) return deny()
  const { id: site, owner, build, generation, digest } = route
  const ref = { site, owner, build, digest, public: route.public }
  const { runtime } = ctx
  if (!runtime?.approved(ref)) return deny(503)

  // Capture only the grant hash, never the handshake request or its headers.
  const check = () => {
    const now = ctx.registry.resolve(host)
    if (
      !now ||
      now.preview ||
      now.id !== site ||
      now.owner !== owner ||
      now.build !== build ||
      now.generation !== generation ||
      now.public !== ref.public ||
      now.digest !== digest ||
      !runtime.approved(ref) ||
      (restricted && ctx.access.member(hash, host, now) !== member)
    )
      throw Error("Site authorization expired")
  }
  if (socket) {
    if (!member || !upgrade || !ctx.live) return deny()
    const accepted = ctx.live.upgrade(
      req,
      {
        site,
        host,
        member,
        generation,
        build,
        check,
        async increment(count, amount, signal) {
          check()
          const next = await runtime.invoke(
            ref,
            {
              handler: "increment",
              data: "",
              body: JSON.stringify({ room: "main", count, amount }),
            },
            signal,
            check,
          )
          check()
          if (
            !next ||
            typeof next !== "object" ||
            Object.keys(next).length !== 1 ||
            !("count" in next) ||
            next.count !== count + amount
          )
            throw Error("Invalid room result")
          return next.count
        },
      },
      upgrade,
    )
    return accepted ? undefined : deny()
  }
  if (!match) return deny()
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(10000)])
  let body = "{}"
  if (match.method === "POST") {
    if (
      h.get("origin") !== `https://${host}` ||
      h.get("content-type")?.split(";")[0].trim() !== "application/json"
    )
      return deny()
    try {
      const bytes = await readBoundedBytes(
        req,
        8192,
        undefined,
        undefined,
        signal,
      )
      if (!ctx.budget(site, bytes.length)) return deny(429)
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      const obj = JSON.parse(body)
      if (!obj || typeof obj !== "object" || Array.isArray(obj))
        return deny(400)
    } catch {
      return deny(400)
    }
  }
  try {
    check()
    signal.throwIfAborted()
    const data = program.database ? ctx.db.sites.data(site) : ""
    const result = await runtime.invoke(
      ref,
      { handler: match.handler, body, data },
      signal,
      check,
    )
    check()
    signal.throwIfAborted()
    const bytes = new TextEncoder().encode(JSON.stringify(result))
    if (bytes.length > 16384 || !bytes.length) return deny(503)
    if (!ctx.budget(site, bytes.length)) return deny(429)
    ctx.metrics(site).traffic.bytes += bytes.length
    return new Response(bytes, {
      headers: {
        "cache-control": "private, no-store",
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cross-origin-resource-policy": "same-origin",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      },
    })
  } catch {
    return deny(503)
  }
}
