import { readBoundedBytes } from "../body-limit"
import { type Hosting, siteCookie } from "./access"
import { isSitePath, reservedSitePath } from "./archive"

import { dispatchSite, type Upgrade } from "./dynamic"

const headers = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'; worker-src 'none'",
}
export const deniedSite = (status = 404) =>
  new Response(null, { status, headers })

function htmlNavigation(req: Request) {
  const dest = req.headers.get("sec-fetch-dest")
  const mode = req.headers.get("sec-fetch-mode")
  return (
    (!dest || dest === "document") &&
    (!mode || mode === "navigate") &&
    (req.headers.get("accept") ?? "").split(",").some((v) => {
      const [type, ...params] = v.trim().toLowerCase().split(";")
      return (
        type === "text/html" &&
        !params.some((p) => /^\s*q=0(?:\.0*)?\s*$/.test(p))
      )
    })
  )
}

function matches(tag: string, condition: string | null) {
  return condition?.split(",").some((value) => {
    const trimmed = value.trim()
    return trimmed === "*" || trimmed.replace(/^W\//, "") === tag
  })
}

// A dedicated listener. It has no dashboard, desktop or Worker fallback.
export async function serveSite(
  ctx: Hosting,
  req: Request,
  peer?: string,
  upgrade?: Upgrade,
) {
  const started = performance.now()
  const h = req.headers
  const host = h.get("host") ?? ""
  const url = new URL(req.url)
  if (
    peer !== ctx.peer ||
    !host ||
    h.get("x-site-sni") !== host ||
    h.get("x-forwarded-proto") !== "https" ||
    h.get("x-original-uri") !== url.pathname + url.search ||
    h.has("authorization") ||
    (h.has("upgrade") && url.pathname !== "/live") ||
    h.has("service-worker") ||
    h.get("sec-fetch-dest") === "serviceworker"
  )
    return deniedSite()

  const route = ctx.registry.resolve(host)
  if (!route) return deniedSite()
  const counters = ctx.metrics(route.id)
  const { traffic } = counters
  traffic.requests++
  function deny(status = 404) {
    traffic.denied++
    return deniedSite(status)
  }
  if (!ctx.budget(route.id)) return deny(429)
  if (req.method === "POST" && url.pathname === "/_ob/open" && !url.search) {
    if (
      h.get("origin") !== ctx.dashboard ||
      h.get("content-type")?.split(";")[0] !==
        "application/x-www-form-urlencoded"
    )
      return deny()
    const raw = new TextDecoder().decode(
      await readBoundedBytes(
        req,
        128,
        undefined,
        undefined,
        AbortSignal.any([req.signal, AbortSignal.timeout(10000)]),
      ),
    )
    const live = ctx.registry.resolve(host)
    if (!live || !/^code=[a-f0-9]{64}$/.test(raw)) return deny()
    const token = ctx.access.exchange(raw.slice(5), host, live)
    if (!token) return deny()
    const cookie = `${siteCookie}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=1800`
    // A pure API has no landing page. A sign-in must never execute a handler.
    if (
      live.dynamic &&
      !ctx.db.sites.get(live.id)?.builds.find((b) => b.id === live.build)?.files
        .length
    )
      return new Response("Signed in to the site API.", {
        headers: { ...headers, "set-cookie": cookie },
      })
    return new Response(null, {
      status: 303,
      headers: {
        ...headers,
        location: "/",
        "set-cookie": cookie,
      },
    })
  }
  if (url.pathname === "/_ob/logout" && !url.search) {
    if (req.method === "GET")
      return new Response(
        '<!doctype html><title>Site access</title><form method="post"><button>Sign out of this site</button></form>',
        {
          headers: {
            ...headers,
            "content-type": "text/html; charset=utf-8",
            "referrer-policy": "origin",
          },
        },
      )
    if (req.method !== "POST" || h.get("origin") !== `https://${host}`)
      return deny()
    ctx.access.logout(req, host)
    return new Response("Signed out", {
      headers: {
        ...headers,
        "set-cookie": `${siteCookie}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
      },
    })
  }
  if (!ctx.access.allowed(req, host, route)) return deny()
  if (
    h.has("upgrade") ||
    (route.dynamic &&
      (url.pathname === "/live" || url.pathname.startsWith("/api/")))
  )
    return dispatchSite(ctx, req, route, host, deny, upgrade)
  if (req.method !== "GET" && req.method !== "HEAD") return deny(405)
  const path = url.pathname.slice(1)
  const directory = !path || path.endsWith("/")
  const relative = directory ? `${path}index.html` : path
  if (
    !isSitePath(relative) ||
    reservedSitePath(relative) ||
    (route.dynamic && /^live(?:\/|$)/i.test(relative))
  )
    return deny()
  const read = (key: string) => ctx.db.sites.file(route.id, route.build, key)
  let asset = relative
  let file = read(asset)
  if (!file && !directory && !relative.split("/").at(-1)?.includes(".")) {
    asset = `${relative}/index.html`
    if (isSitePath(asset)) file = read(asset)
    if (file)
      return new Response(null, {
        status: 308,
        headers: { ...headers, location: `${url.pathname}/${url.search}` },
      })
  }
  if (
    !file &&
    route.spaFallback &&
    !path.includes(".") &&
    htmlNavigation(req)
  ) {
    asset = "index.html"
    file = read(asset)
  }
  if (!file) return deny()
  const { bytes, digest } = file
  const tag = `"${route.id}-${route.build}-${digest}"`
  // Revalidate even fingerprinted files. A previously public site can turn
  // private, and an old cache entry must not bypass the access decision.
  const cache = route.public
    ? "public, max-age=0, must-revalidate"
    : "private, no-store"
  const meta = {
    ...headers,
    "content-security-policy":
      route.dynamic && !route.preview
        ? `${headers["content-security-policy"]}; connect-src 'self' wss://${host}`
        : headers["content-security-policy"],
    vary: "Accept, Sec-Fetch-Mode, Sec-Fetch-Dest",
    etag: tag,
    "cache-control": cache,
  }
  // Listener time ends at response construction. The release probe measures
  // the first byte across the socket separately.
  function served(response: Response) {
    counters.staticResponses++
    counters.staticMs += performance.now() - started
    if (response.status === 304) counters.revalidated++
    return response
  }
  if (matches(tag, h.get("if-none-match")))
    return served(new Response(null, { status: 304, headers: meta }))
  const head = req.method === "HEAD"
  if (!head && !ctx.budget(route.id, bytes.byteLength)) return deny(429)
  if (!head) traffic.bytes += bytes.byteLength
  return served(
    new Response(head ? null : new Uint8Array(bytes), {
      headers: {
        ...meta,
        "content-length": String(bytes.byteLength),
        "content-type": Bun.file(asset).type || "application/octet-stream",
      },
    }),
  )
}
