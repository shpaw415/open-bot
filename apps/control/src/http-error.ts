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
        ...(retryable
          ? { headers: { "retry-after": String(error.retryAfter) } }
          : {}),
      },
    )
  }
  console.error(error)
  return Response.json(
    { error: "request failed", code: "internal" },
    { status: 500 },
  )
}
