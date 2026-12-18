export const BLOCKED_CORS_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-open-bot-page-token",
  "x-open-bot-owner-token",
  "x-open-bot-webhook-secret",
  "x-open-bot-middleware",
])

const CORS_HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS"

export function allowHeadersFor(raw: string | null): string {
  if (!raw || raw.length > 512) return "content-type"
  const kept: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(",")) {
    const name = part.trim()
    if (!name || !CORS_HEADER_TOKEN.test(name)) return "content-type"
    const lower = name.toLowerCase()
    if (BLOCKED_CORS_HEADERS.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    kept.push(name)
  }
  return kept.length > 0 ? kept.join(", ") : "content-type"
}

/**
 * Wraps HTTP responses with non-credentialed wildcard CORS safe for opaque
 * sandboxed plugin iframes. Never reflects Origin and never sets
 * Access-Control-Allow-Credentials.
 */
export function withCors(res: Response, req?: Request): Response {
  const headers = new Headers(res.headers)
  headers.set("access-control-allow-origin", "*")
  headers.delete("access-control-allow-credentials")
  if (req?.method === "OPTIONS") {
    headers.set("access-control-allow-methods", ALLOWED_METHODS)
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
