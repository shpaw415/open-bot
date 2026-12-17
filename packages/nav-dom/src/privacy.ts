// Output/retention boundaries only: navigation and target matching keep the
// original URLs internally. Opaque query values can be credentials even when
// their names are unfamiliar to us (#178).
export const SENSITIVE_MASK = "[redacted]"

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

// Redact common secret tokens, bearer credentials, PEM blocks, data URIs,
// and webhook hook paths from any dashboard DOM receipt string.
export function redactSensitivePatterns(value: string): string {
  return redactBrowserText(value)
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[redacted-key]",
    )
    .replace(/\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/gi, "[redacted-data-uri]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|rk|pk|obm|obk|obr|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs]|AIza)[_-]?[A-Za-z0-9_-]{12,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted-jwt]")
    .replace(/\/hooks\/[A-Za-z0-9_-]{6,}(?:\/[A-Za-z0-9._~%-]+)*/g, "/hooks/[redacted]")
    .replace(
      /((?:api[-_]?key|apikey|token|password|passphrase|secret|authorization|access[-_]?key)["']?\s*[:=]\s*["']?)([^\s"',;}\]]{8,})/gi,
      "$1[redacted]",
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

export function redactDashboardReceipt<T>(value: T): T {
  if (!value || typeof value !== "object") return value
  const row = value as Record<string, unknown>
  const out: Record<string, unknown> = { ...row }
  if (typeof out.url === "string") out.url = redactBrowserUrl(out.url)
  for (const key of ["title", "heading", "text", "route", "primaryRoute", "secondaryRoute"]) {
    if (typeof out[key] === "string") {
      out[key] = redactSensitivePatterns(out[key] as string)
    }
  }
  if (Array.isArray(out.elements)) {
    out.elements = out.elements.map((item) => {
      if (!item || typeof item !== "object") return item
      const el = item as Record<string, unknown>
      return {
        ...el,
        ...(typeof el.label === "string"
          ? { label: redactSensitivePatterns(el.label) }
          : {}),
        ...(typeof el.value === "string"
          ? {
              value:
                el.sensitive === true
                  ? el.value
                    ? SENSITIVE_MASK
                    : ""
                  : redactSensitivePatterns(el.value),
            }
          : {}),
        ...(typeof el.placeholder === "string"
          ? { placeholder: redactSensitivePatterns(el.placeholder) }
          : {}),
      }
    })
  }
  if (Array.isArray(out.frames)) {
    out.frames = out.frames.map((frame) => {
      if (!frame || typeof frame !== "object") return frame
      const f = frame as Record<string, unknown>
      return {
        ...f,
        ...(typeof f.title === "string"
          ? { title: redactSensitivePatterns(f.title) }
          : {}),
      }
    })
  }
  return out as T
}

export const SENSITIVE_FIELD_LABEL =
  /password|mot de passe|one[- ]time[- ](?:code|password)|verification[-_ ]?code|security[-_ ]?code|authenticat(?:ion|or)[-_ ]?code|code (?:de |d[’'])?(?:v[ée]rification|s[ée]curit[ée]|authentification)|\b(?:otp|totp)\b/i

export const DASHBOARD_SENSITIVE_LABEL =
  /api[-_ ]?key|secret|passphrase|bearer|authorization|access[-_ ]?key|webhook|relay|recovery|invite|environment\s*\(json\)|headers\s*\(json\)|base[-_ ]?url|clé|jeton|récupération|invitation/i

const CREDENTIAL_AUTOCOMPLETE =
  /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\s|$)/i

export function isSensitiveField(el: Element): boolean {
  if (
    el.hasAttribute("data-ob-secret") ||
    el.hasAttribute("data-ob-ui-sensitive") ||
    el.closest("[data-ob-secret], [data-ob-ui-sensitive]")
  ) {
    return true
  }
  const input = el as HTMLInputElement
  const type = (input.type || "").toLowerCase()
  if (type === "password") return true
  const ac = el.getAttribute("autocomplete") || ""
  if (CREDENTIAL_AUTOCOMPLETE.test(ac)) return true
  const labelParts: string[] = [
    el.getAttribute("aria-label") || "",
    el.getAttribute("name") || "",
    el.getAttribute("id") || "",
    el.getAttribute("placeholder") || "",
  ]
  if ("labels" in input && input.labels) {
    for (const lbl of Array.from(input.labels)) {
      labelParts.push(lbl.textContent || "")
    }
  }
  const labelledBy = el.getAttribute("aria-labelledby")
  if (labelledBy && el.ownerDocument) {
    for (const id of labelledBy.split(/\s+/)) {
      const node = id ? el.ownerDocument.getElementById(id) : null
      if (node?.textContent) labelParts.push(node.textContent)
    }
  }
  const joined = labelParts.join(" ").replace(/\s+/g, " ").trim()
  return SENSITIVE_FIELD_LABEL.test(joined) || DASHBOARD_SENSITIVE_LABEL.test(joined)
}
