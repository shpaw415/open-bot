export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message)
    this.name = "HttpError"
  }
}

// A refusal the caller may repeat: the same request answered by itself in
// `retryAfter` seconds can succeed (a page server still booting, a start
// backing off after failures). Never a definite failure — those stay plain
// HttpErrors, which a client must not retry on its own.
export class RetryableError extends HttpError {
  override readonly name = "RetryableError"
  readonly retryable = true
  constructor(
    status: number,
    message: string,
    code: string,
    readonly retryAfter: number,
  ) {
    super(status, message, code)
  }
}

// A refusal is never stored by an intermediary. A reverse proxy in front of
// the instance with a common `proxy_cache_valid any` template would otherwise
// keep an opaque 404 answered before a reinstall and replay it after (#416,
// #417), keep serving a signed download past its expiry, or replay a cold
// start's first answer (#403) — every answer here describes this request
// against the instance as it is now, not a resource.
const NEVER_STORED = { "cache-control": "no-store" }

export function httpErrorResponse(error: unknown) {
  if (error instanceof HttpError) {
    const retryable = error instanceof RetryableError
    return Response.json(
      {
        error: error.message,
        code: error.code,
        ...(error.extra ?? {}),
        ...(retryable ? { retryable: true, retryAfter: error.retryAfter } : {}),
      },
      {
        status: error.status,
        headers: {
          ...NEVER_STORED,
          ...(retryable ? { "retry-after": String(error.retryAfter) } : {}),
        },
      },
    )
  }
  console.error(error)
  return Response.json(
    { error: "request failed", code: "internal" },
    { status: 500, headers: NEVER_STORED },
  )
}
