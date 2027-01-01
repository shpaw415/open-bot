export const BLOCKED_CONFIG_TABS = new Set([
  "account",
  "notifications",
  "team-projects",
  "security",
  "keys",
  "passwords",
  "providers",
  "appearance",
  "plugins",
  "mcp",
  "sandbox",
  "backup",
  "workers",
  "endpoints",
])

export const ALLOWED_CONFIG_TABS = new Set([
  "chat",
  "memory",
  "nav",
  "media",
  "voice",
  "language",
  "personas",
  "packs",
  "skills",
  "hardware",
  "processes",
  "reports",
])

export const SAFE_QUERY_PARAMS = new Set([
  "tab",
  "job",
  "thread",
  "obpath",
  "obthread",
  "obaction",
  "album",
  "item",
  "id",
  "file",
  "council",
  "member",
  "preview",
  "screen",
  "fileview",
])

const LEGACY_BLOCKED_PREFIXES = [
  "/login",
  "/setup",
  "/admin",
  "/providers",
  "/plugins",
  "/keys",
  "/security",
  "/backup",
  "/sandbox",
  "/mcp",
  "/endpoints",
]

function safeDecodeSegment(seg: string): string | null {
  try {
    return decodeURIComponent(seg)
  } catch {
    return null
  }
}

export function normalizeDashboardPathname(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length > 2048) return ""
  const withoutHash = rawPath.split("#", 1)[0] ?? ""
  const pathOnly = (withoutHash.split("?", 1)[0] ?? "").trim()
  if (!pathOnly.startsWith("/") || pathOnly.startsWith("//")) return ""
  if (pathOnly.includes("\\") || /[\u0000-\u001f]/.test(pathOnly)) return ""

  // Verify WHATWG URL parsing stays on the same synthetic origin (rejects /\host, //host, etc.)
  let parsed: URL
  try {
    parsed = new URL(pathOnly, "http://dashboard.invalid")
  } catch {
    return ""
  }
  if (parsed.origin !== "http://dashboard.invalid") return ""

  // Reject dot-segments and encoded slashes/backslashes before AND after decoding
  const rawSegments = pathOnly.split("/")
  const outSegments: string[] = []
  for (let i = 0; i < rawSegments.length; i += 1) {
    const rawSeg = rawSegments[i] ?? ""
    if (!rawSeg) continue
    if (rawSeg === "." || rawSeg === "..") return ""
    const decoded = safeDecodeSegment(rawSeg)
    if (decoded === null) return ""
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      /[\u0000-\u001f]/.test(decoded)
    ) {
      return ""
    }
    outSegments.push(decoded)
  }

  return outSegments.length === 0 ? "/" : "/" + outSegments.join("/")
}

export function isBlockedDashboardRoute(rawRoute: string): boolean {
  if (typeof rawRoute !== "string") return true
  const trimmed = rawRoute.trim()
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return true
  }
  const withoutHash = trimmed.split("#", 1)[0] ?? ""
  const qIdx = withoutHash.indexOf("?")
  const rawPath = qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx)
  const rawQuery = qIdx === -1 ? "" : withoutHash.slice(qIdx + 1)
  const pathname = normalizeDashboardPathname(rawPath)
  if (!pathname) return true

  const params = new URLSearchParams(rawQuery)
  if (params.has("setup")) return true

  const lower = pathname.toLowerCase()
  for (const prefix of LEGACY_BLOCKED_PREFIXES) {
    if (lower === prefix || lower.startsWith(prefix + "/")) return true
  }
  if (lower.startsWith("/config/")) {
    const rest = lower.slice("/config/".length)
    const tab = rest.split("/", 1)[0] ?? ""
    if (!tab || BLOCKED_CONFIG_TABS.has(tab) || !ALLOWED_CONFIG_TABS.has(tab)) {
      return true
    }
  }
  if (lower === "/config" && params.has("tab")) {
    for (const rawTab of params.getAll("tab")) {
      const tab = rawTab.toLowerCase()
      if (BLOCKED_CONFIG_TABS.has(tab) || (tab && !ALLOWED_CONFIG_TABS.has(tab))) {
        return true
      }
    }
  }
  return false
}

export function sanitizeDashboardRoute(
  rawRoute: string,
  options: { rejectSplit?: boolean; preserveSetup?: boolean } = {},
): string | null {
  if (typeof rawRoute !== "string" || rawRoute.length > 2048) return null
  const trimmed = rawRoute.trim()
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null
  }
  const withoutHash = trimmed.split("#", 1)[0] ?? ""
  const qIdx = withoutHash.indexOf("?")
  const rawPath = qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx)
  const rawQuery = qIdx === -1 ? "" : withoutHash.slice(qIdx + 1)
  const pathname = normalizeDashboardPathname(rawPath)
  if (!pathname) return null

  const incoming = new URLSearchParams(rawQuery)
  if (options.rejectSplit && incoming.has("split")) return null

  const clean = new URLSearchParams()
  for (const [key, val] of incoming.entries()) {
    if (key === "setup" && options.preserveSetup) {
      if (val.length <= 64 && !/[\u0000-\u001f]/.test(val)) {
        clean.set(key, val)
      }
      continue
    }
    if (!SAFE_QUERY_PARAMS.has(key)) continue
    if (val.length > 256 || /[\u0000-\u001f]/.test(val)) continue
    if (key === "obpath") {
      const cleanObpath = val.split(/[?#]/, 1)[0] ?? ""
      if (cleanObpath.startsWith("/") && !cleanObpath.includes("\\")) {
        clean.set(key, cleanObpath)
      }
      continue
    }
    if (key === "tab") {
      clean.append(key, val)
      continue
    }
    clean.set(key, val)
  }
  const qs = clean.toString()
  return qs ? pathname + "?" + qs : pathname
}
