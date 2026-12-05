// Output/retention boundaries only: navigation and target matching keep the
// original URLs internally. Opaque query values can be credentials even when
// their names are unfamiliar to us (#178).
export function redactBrowserUrl(value: string): string {
  try {
    const url = new URL(value)
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.toString()
  } catch {
    return value.split(/[?#]/)[0]?.replace(/\/\/[^/\s]*@/, "//") ?? ""
  }
}

export function redactBrowserText(value: string): string {
  return value.replace(
    /\b(?:https?|wss?|file):\/\/[^\s<>"'`]+/gi,
    redactBrowserUrl,
  )
}

// Unknown application headers must not become an auth-value escape hatch
// (#223). Keep their names for diagnosis, but values require a small explicit
// allowlist. Apply this before persistence AND on reads of pre-update logs.
const PUBLIC_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "cache-control",
  "content-encoding",
  "content-length",
  "content-type",
  "pragma",
])

export function redactBrowserHeaders(
  headers: unknown,
): Record<string, string> | undefined {
  if (!headers || typeof headers !== "object") return undefined
  const out: Record<string, string> = Object.create(null)
  for (const [key, value] of Object.entries(headers).slice(0, 16)) {
    out[key] = PUBLIC_HEADERS.has(key.toLowerCase())
      ? redactBrowserText(String(value)).slice(0, 200)
      : "[redacted]"
  }
  return Object.keys(out).length ? out : undefined
}

// Do not rewrite eval's explicit result (or --raw). This covers the browser
// metadata envelope, including fallback receipts that bypass shapeState.
export function redactBrowserReceipt<T>(value: T): T {
  if (!value || typeof value !== "object") return value
  const row = value as Record<string, unknown>
  return {
    ...row,
    ...(typeof row.url === "string" ? { url: redactBrowserUrl(row.url) } : {}),
    ...Object.fromEntries(
      ["title", "heading", "text"]
        .filter((key) => typeof row[key] === "string")
        .map((key) => [key, redactBrowserText(row[key] as string)]),
    ),
  } as T
}

export const SENSITIVE_FIELD_LABEL =
  /password|mot de passe|one[- ]time[- ](?:code|password)|verification[-_ ]?code|security[-_ ]?code|authenticat(?:ion|or)[-_ ]?code|code (?:de |d[’'])?(?:v[ée]rification|s[ée]curit[ée]|authentification)|\b(?:otp|totp)\b/i
