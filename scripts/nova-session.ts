export type Transport = (
  url: string,
  init: BunFetchRequestInit,
) => Promise<Response>

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error("OVHcloud fleet check failed")
}
function object(value: unknown) {
  requireValid(value && typeof value === "object" && !Array.isArray(value))
  return value as Record<string, unknown>
}
function validExpiry(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)
  )
    return false
  // Reject rollover dates and times normalized by Date.parse.
  const expires = Date.parse(value)
  return (
    expires > Date.now() + 15000 &&
    new Date(expires).toISOString().slice(0, 19) === value.slice(0, 19)
  )
}

export async function readJson(
  response: Response,
  numberSource?: (source: string) => unknown,
) {
  const limit = 512 * 1024
  requireValid(
    response.body &&
      !response.headers.has("content-encoding") &&
      response.headers.get("content-type")?.split(";")[0]?.trim() ===
        "application/json",
  )
  const reader = response.body.getReader()
  const bytes = new Uint8Array(limit)
  let offset = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      requireValid(offset + chunk.value.length <= limit)
      bytes.set(chunk.value, offset)
      offset += chunk.value.length
    }
  } finally {
    reader.releaseLock()
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, offset),
  )
  // JSON.parse collapses duplicate keys, including escaped aliases. In
  // valid JSON each colon outside a string must survive as one object key.
  let keys = 0
  const parsed = JSON.parse(
    text,
    (_, value: unknown, context?: { source?: string }) => {
      if (numberSource && typeof value === "number") {
        requireValid(context?.source)
        return numberSource(context.source)
      }
      if (value && typeof value === "object" && !Array.isArray(value))
        keys += Object.keys(value).length
      return value
    },
  )
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g))
    if (token === ":") keys--
  requireValid(keys === 0)
  return object(parsed)
}

// Keep the same Keystone and transport checks for the isolated pool and the
// independent control project. Only the controller needs lock visibility.
export function novaSession(
  pool: { region: string; project: string; user: string },
  token: string,
  send: Transport,
  signal: AbortSignal,
  current: () => boolean,
  purpose: "pool" | "fence",
  beforePost: () => void,
) {
  requireValid(
    /^[A-Z]{2,12}[0-9]{1,3}$/.test(pool.region) &&
      /^[a-f0-9]{32}$/.test(pool.project),
  )
  const base = `https://compute.${pool.region.toLowerCase()}.cloud.ovh.net/v2.1/${pool.project}/servers`
  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ) {
    const auth = path === "identity"
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "Cache-Control": "no-cache, no-store",
      "X-Auth-Token": token,
    }
    if (auth) headers["X-Subject-Token"] = token
    else
      headers["X-OpenStack-Nova-API-Version"] =
        purpose === "fence" ? "2.9" : "2.1"
    if (body) headers["Content-Type"] = "application/json"
    requireValid(current() === true && !signal.aborted)
    if (method === "POST") beforePost()
    const response = await send(
      auth
        ? "https://auth.cloud.ovh.net/v3/auth/tokens?nocatalog"
        : base + path,
      {
        method,
        headers,
        signal,
        body: body ? JSON.stringify(body) : undefined,
        tls: { rejectUnauthorized: true },
        proxy: false,
        redirect: "error",
        keepalive: false,
        decompress: false,
        verbose: false,
        credentials: "omit",
      },
    )
    try {
      requireValid(
        !response.redirected &&
          response.status ===
            (method === "POST" ? 202 : method === "DELETE" ? 204 : 200),
      )
      if (purpose === "fence") {
        const age = response.headers.get("age")
        const date = response.headers.get("date")
        requireValid(age === null || age === "0")
        if (date !== null) {
          const sent = Date.parse(date)
          requireValid(
            Math.abs(Date.now() - sent) <= 15000 &&
              new Date(sent).toUTCString() === date,
          )
        }
      }
      const data =
        method === "DELETE" || (method === "POST" && path.endsWith("/action"))
          ? {}
          : await readJson(response)
      requireValid(current() === true && !signal.aborted)
      return data
    } finally {
      void response.body?.cancel().catch(() => {})
    }
  }
  async function authenticate() {
    requireValid(
      typeof token === "string" &&
        /^[A-Za-z0-9_.~+-]{1,8192}={0,2}$/.test(token),
    )
    const scope = object((await request("GET", "identity")).token)
    requireValid(
      object(scope.project).id === pool.project &&
        object(scope.user).id === pool.user &&
        validExpiry(scope.expires_at),
    )
  }
  return { request, authenticate }
}
