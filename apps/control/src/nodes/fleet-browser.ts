import { sha256 } from "../passwords"
import type { PageInstallation } from "./pages"

export type FleetAssets = { script: string; style: string; team?: boolean }

export function sessionHash(req: Request) {
  const cookies = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((item) => item.trim())
    .filter((item) => item.startsWith("ob_session="))
  if (cookies.length !== 1) return null
  const token = cookies[0].slice("ob_session=".length)
  return token ? sha256(token) : null
}

export function fleetPost(req: Request, origin: string, key: string) {
  return (
    req.method === "POST" &&
    req.headers.get("sec-fetch-site") === "same-origin" &&
    req.headers.get("origin") === origin &&
    req.headers.get("x-ob-fleet") === key
  )
}

function page(
  body: string,
  type: string,
  screenHost?: string,
  appOrigin?: string,
) {
  // noVNC decodes Tight JPEG frames via data: images.
  const viewer = screenHost
    ? ` ws://${screenHost}/desktop/view/websockify; img-src data:`
    : ""
  const frame = appOrigin ? `; frame-src ${appOrigin}/api/pages/_frame/` : ""
  return new Response(body, {
    headers: {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'${viewer}${frame}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "cross-origin-opener-policy": "same-origin",
    },
  })
}

// Top-level navigation and subresources can omit Origin. Only a same-origin
// POST bound to the login that received the page may request private data.
export function fleetBrowser(
  assets: FleetAssets,
  key: string,
  req: Request,
  url: URL,
  origin: string,
  turn?: {
    thread: string
    providerID: string
    modelID: string
    turnKey?: string
    liveReview?: boolean
    reviewFirst?: boolean
    fileCount?: number
  } | null,
  screen?: string | null,
  app?: PageInstallation & { scriptSha256?: string },
): Response | { request: Request; target: URL } | null {
  const headers = req.headers
  const site = headers.get("sec-fetch-site")
  if (url.search || (headers.has("origin") && headers.get("origin") !== origin))
    return null
  if (req.method === "GET") {
    if (
      url.pathname === "/" &&
      (site === "none" || site === "same-origin") &&
      headers.get("sec-fetch-mode") === "navigate" &&
      headers.get("sec-fetch-dest") === "document"
    )
      return page(
        `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="ob-fleet" content="${key}">
${assets.team ? '<meta name="ob-team" content="notes">' : ""}
${app?.scriptSha256 ? '<meta name="ob-interactive-app" content="1">' : ""}
${app ? `<meta name="ob-app" content="${encodeURIComponent(JSON.stringify({ pluginId: app.pluginId, staticFrame: { version: 1, installId: app.installId, frameRevision: app.frameRevision, tabId: app.tabId } }))}">` : ""}
${screen ? `<meta name="ob-screen" content="${encodeURIComponent(screen)}">` : ""}
${turn ? `<meta name="ob-turn" content="${encodeURIComponent(JSON.stringify(turn))}">` : ""}<title>Open Bot</title>
<link rel="stylesheet" href="/fleet.css"><script defer src="/fleet.js"></script>
</head><body><div id="root"></div></body></html>`,
        "text/html",
        screen ? url.host : undefined,
        app ? origin : undefined,
      )
    if (site !== "same-origin") return null
    if (url.pathname === "/fleet.js")
      return page(assets.script, "text/javascript")
    if (url.pathname === "/fleet.css") return page(assets.style, "text/css")
    return null
  }
  if (!fleetPost(req, origin, key)) return null
  if (url.pathname === "/fleet/session")
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    })
  if (url.pathname === "/fleet/review") return { request: req, target: url }
  if (app && url.pathname === "/fleet/app")
    return { request: req, target: new URL("/api/pages/frame", origin) }
  if (screen && url.pathname === "/fleet/screen")
    return { request: req, target: new URL("/api/desktop/screen", origin) }
  if (url.pathname === "/fleet/memory")
    return { request: req, target: new URL("/api/companion/context", origin) }

  const target = new URL("/api/opencode/session", origin)
  if (url.pathname === "/fleet/send") {
    if (turn === undefined) return null
    if (
      !turn ||
      turn.reviewFirst ||
      headers.get("x-ob-thread") !== turn.thread ||
      (turn.turnKey && headers.get("x-ob-turn") !== turn.turnKey)
    )
      return new Response(null, {
        status: 409,
        headers: { "cache-control": "no-store" },
      })
    target.pathname += `/${turn.thread}/prompt_async`
    return { request: req, target }
  }
  if (url.pathname === "/fleet/messages") {
    const thread = headers.get("x-ob-thread") ?? ""
    if (!/^ses_[\w-]{1,128}$/.test(thread)) return null
    target.pathname += `/${thread}/message`
    target.searchParams.set("limit", "50")
    const cursor = headers.get("x-ob-before")
    if (cursor !== null) {
      try {
        const before = decodeURIComponent(cursor)
        if (!before.trim() || before.length > 256) return null
        target.searchParams.set("before", before)
      } catch {
        return null
      }
    }
  } else if (url.pathname !== "/fleet/conversations") return null
  return { request: new Request(target, { signal: req.signal }), target }
}
