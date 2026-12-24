import { HttpError } from "./http-error"

export const DEFAULT_JSON_BODY_MAX = 1_000_000
export const PLUGIN_MANIFEST_BODY_MAX = 2 * 1024 * 1024
export const AUTH_BODY_MAX = 64 * 1024
export const WEBHOOK_BODY_MAX = 25 * 1024 * 1024
export const LARGE_ROUTE_BODY_MAX = 140 * 1024 * 1024

// Streams raw bytes from a request body under a hard byte limit so
// Transfer-Encoding: chunked requests (which omit Content-Length) abort
// immediately instead of buffering up to Bun's global maxRequestBodySize.
export async function readBoundedBytes(
  req: Request | Response,
  maxBytes = DEFAULT_JSON_BODY_MAX,
  code = "body_too_large",
  message = "request body too large",
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const lengthHeader = req.headers.get("content-length")
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      // A rejected upstream response still owns the connection. Leave
      // incoming requests to the server so it can return the 413.
      if (req instanceof Response) void req.body?.cancel().catch(() => {})
      throw new HttpError(413, message, code)
    }
  }
  if (!req.body) return new Uint8Array(0)
  const reader = req.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  if (signal?.aborted) cancel()
  else signal?.addEventListener("abort", cancel, { once: true })
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        if (req instanceof Response) cancel()
        else await reader.cancel().catch(() => undefined)
        throw new HttpError(413, message, code)
      }
      chunks.push(value)
    }
  } finally {
    signal?.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
  if (total === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

export async function readBoundedText(
  req: Request | Response,
  maxBytes = DEFAULT_JSON_BODY_MAX,
): Promise<string> {
  const bytes = await readBoundedBytes(req, maxBytes)
  if (bytes.byteLength === 0) return ""
  return new TextDecoder().decode(bytes)
}

export async function readBoundedJson<T = Record<string, unknown>>(
  req: Request | Response,
  maxBytes = DEFAULT_JSON_BODY_MAX,
): Promise<T> {
  const text = await readBoundedText(req, maxBytes)
  if (!text) return {} as T
  return JSON.parse(text) as T
}

// Declared and streamed overflows use the same response. A refusal for
// one payload must never be reused for a later request at the same URL.
export function bodyLimitResponse(limit: number) {
  const mib = limit / (1024 * 1024)
  const label = Number.isInteger(mib) ? `${mib} MiB` : `${limit} bytes`
  return Response.json(
    { error: `request body too large (limit ${label})`, code: "body_too_large" },
    { status: 413, headers: { "cache-control": "no-store" } },
  )
}

// Wraps an incoming Request whose body is present in a byte-counting
// TransformStream so even chunked requests routed to sub-handlers that call
// req.json()/req.text() directly abort immediately past the route's ceiling.
export function limitRequestBody(
  req: Request,
  maxBytes: number,
): { request: Request; tracker: { exceeded: boolean } } {
  const tracker = { exceeded: false }
  if (
    !req.body ||
    req.method === "GET" ||
    req.method === "HEAD" ||
    req.method === "OPTIONS" ||
    maxBytes >= LARGE_ROUTE_BODY_MAX
  ) {
    return { request: req, tracker }
  }
  let total = 0
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > maxBytes) {
        tracker.exceeded = true
        controller.error(
          new HttpError(413, "request body too large", "body_too_large"),
        )
        return
      }
      controller.enqueue(chunk)
    },
  })
  const request = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body.pipeThrough(limiter),
    signal: req.signal,
  })
  return { request, tracker }
}

// The gateway's upload endpoint, the one `add_resource` hands out a URL for.
export const VIKING_TEMP_UPLOAD_PATH = "/viking/api/v1/resources/temp_upload"

export function routeBodyLimitBytes(pathname: string): number {
  if (pathname.startsWith("/api/auth/")) return AUTH_BODY_MAX
  if (pathname === VIKING_TEMP_UPLOAD_PATH) return LARGE_ROUTE_BODY_MAX
  if (pathname.startsWith("/hooks/")) return WEBHOOK_BODY_MAX
  if (
    pathname.startsWith("/api/backup/") ||
    pathname.startsWith("/api/team-packs") ||
    pathname.startsWith("/api/pages/") ||
    pathname.startsWith("/api/preview/")
  ) {
    return LARGE_ROUTE_BODY_MAX
  }
  if (
    pathname.startsWith("/llm/") ||
    pathname.startsWith("/viking") ||
    pathname.startsWith("/api/media") ||
    pathname.startsWith("/api/audio") ||
    pathname.startsWith("/api/chat") ||
    pathname.startsWith("/api/opencode") ||
    pathname.startsWith("/api/projects") ||
    pathname.startsWith("/api/files") ||
    pathname.startsWith("/api/uploads")
  ) {
    return 32 * 1024 * 1024
  }
  if (
    pathname === "/api/plugins/validate" ||
    pathname === "/api/plugins/publish" ||
    pathname === "/api/plugins/install"
  ) {
    return PLUGIN_MANIFEST_BODY_MAX
  }
  return 2 * 1024 * 1024
}
