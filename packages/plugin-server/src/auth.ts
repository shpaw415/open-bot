import { createHash, timingSafeEqual } from "node:crypto"

export type AuthTier = "owner" | "page" | "none"

export type TokenEnv = {
  pageToken: string
  ownerToken: string
}

export type CallerIdentity = "owner" | "page" | "none" | "invalid"

export const PAGE_TOKEN_HEADER = "x-open-bot-page-token"
export const OWNER_TOKEN_HEADER = "x-open-bot-owner-token"
export const MIDDLEWARE_HEADER = "x-open-bot-middleware"

export function isConfiguredToken(raw: string | undefined): raw is string {
  return typeof raw === "string" && raw !== "" && raw !== "dev-preview"
}

export function safeTokenEqual(left: string, right: string): boolean {
  if (!isConfiguredToken(left) || !isConfiguredToken(right)) return false
  const a = createHash("sha256").update(left).digest()
  const b = createHash("sha256").update(right).digest()
  return timingSafeEqual(a, b)
}

export function readTokenEnv(
  env: Record<string, string | undefined>,
): TokenEnv {
  return {
    pageToken: env.OPEN_BOT_PAGE_TOKEN ?? "",
    ownerToken: env.OPEN_BOT_PAGE_OWNER_TOKEN ?? "",
  }
}

/**
 * Classifies an incoming request's caller identity fail-closed:
 * - Any present-but-invalid page or owner token -> "invalid" (always 401).
 * - Valid owner token (with absent or valid page token) -> "owner".
 * - Valid page token (with absent owner token) -> "page".
 * - Neither header present -> "none" (401 on any protected route).
 */
export function classifyCaller(req: Request, tokens: TokenEnv): CallerIdentity {
  const rawPage = req.headers.get(PAGE_TOKEN_HEADER)
  const rawOwner = req.headers.get(OWNER_TOKEN_HEADER)

  let pageOk = false
  if (rawPage !== null) {
    if (!safeTokenEqual(rawPage, tokens.pageToken)) return "invalid"
    pageOk = true
  }

  let ownerOk = false
  if (rawOwner !== null) {
    if (!safeTokenEqual(rawOwner, tokens.ownerToken)) return "invalid"
    ownerOk = true
  }

  if (ownerOk) return "owner"
  if (pageOk) return "page"
  return "none"
}

/** Lifecycle hook endpoints require BOTH page and owner tokens. */
export function hasHookAuth(req: Request, tokens: TokenEnv): boolean {
  const rawPage = req.headers.get(PAGE_TOKEN_HEADER)
  const rawOwner = req.headers.get(OWNER_TOKEN_HEADER)
  return (
    rawPage !== null &&
    rawOwner !== null &&
    safeTokenEqual(rawPage, tokens.pageToken) &&
    safeTokenEqual(rawOwner, tokens.ownerToken)
  )
}

/** Message middleware requires valid page token AND x-open-bot-middleware: 1. */
export function hasMiddlewareAuth(req: Request, tokens: TokenEnv): boolean {
  const rawPage = req.headers.get(PAGE_TOKEN_HEADER)
  return (
    rawPage !== null &&
    safeTokenEqual(rawPage, tokens.pageToken) &&
    req.headers.get(MIDDLEWARE_HEADER) === "1"
  )
}

export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  const unique = [...new Set(secrets.filter((s) => s.length >= 8))].sort(
    (a, b) => b.length - a.length,
  )
  for (const secret of unique) {
    out = out.replaceAll(secret, "[REDACTED]")
  }
  return out
}
