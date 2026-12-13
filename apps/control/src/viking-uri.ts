import type { EffectiveProjectAccess } from "./viking-projects"

export const COMPANY_ACCOUNT_ID = "company"

export type VikingAction = "read" | "write" | "delete"

export type VikingRouteResult =
  | {
      kind: "direct"
      accountId: string
      upstreamUri: string
      projectSlug: string | null
    }
  | {
      kind: "virtual_root"
    }
  | {
      kind: "virtual_resources_root"
    }
  | {
      kind: "virtual_projects_root"
    }
  | {
      kind: "denied"
      status: 400 | 403 | 404
      error: string
    }

export type GatewayPrincipal = {
  userId: string
  vikingUserId: string
  isAdmin: boolean
  canWriteCompany: boolean
  projects: Map<string, EffectiveProjectAccess>
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const DRIVE_PREFIX_RE = /^[a-zA-Z]:/

function decodeSafely(segment: string): string | null {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

export function parseVikingUri(raw: string): {
  uri: string
  parts: string[]
} | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || hasControlChar(trimmed) || trimmed.includes("\\")) {
    return null
  }
  const withoutQuery = trimmed.split("?", 1)[0]?.split("#", 1)[0] ?? ""
  if (!withoutQuery.startsWith("viking://")) return null
  const rest = withoutQuery.slice("viking://".length)
  if (!rest) return { uri: "viking://", parts: [] }
  const rawParts = rest.split("/").filter((part) => part.length > 0)
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i] ?? ""
    if (part === "." || part === ".." || DRIVE_PREFIX_RE.test(part)) return null
    const decoded = decodeSafely(part)
    if (
      decoded === null ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasControlChar(decoded) ||
      DRIVE_PREFIX_RE.test(decoded)
    ) {
      return null
    }
    if (i <= 2 && decoded !== part) {
      return null
    }
  }
  return {
    uri: `viking://${rawParts.join("/")}`,
    parts: rawParts,
  }
}

export function routeVikingUri(
  rawUri: string,
  action: VikingAction,
  principal: GatewayPrincipal,
): VikingRouteResult {
  const parsed = parseVikingUri(rawUri)
  if (!parsed) {
    return {
      kind: "denied",
      status: 400,
      error: `invalid viking URI: ${rawUri}`,
    }
  }
  const { parts } = parsed
  if (parts.length === 0) {
    if (action !== "read") {
      return {
        kind: "denied",
        status: 403,
        error: "cannot modify viking:// root",
      }
    }
    return { kind: "virtual_root" }
  }

  const scope = parts[0]

  if (scope === "~") {
    const suffix = parts.slice(1)
    if (action !== "read" && suffix.length === 0) {
      return {
        kind: "denied",
        status: 403,
        error: "cannot modify user root directly",
      }
    }
    const upstream =
      suffix.length > 0
        ? `viking://user/${principal.vikingUserId}/${suffix.join("/")}`
        : `viking://user/${principal.vikingUserId}`
    return {
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: upstream,
      projectSlug: null,
    }
  }

  if (scope === "user") {
    if (parts.length === 1) {
      if (action !== "read") {
        return {
          kind: "denied",
          status: 403,
          error: "cannot modify viking://user root",
        }
      }
      return {
        kind: "direct",
        accountId: COMPANY_ACCOUNT_ID,
        upstreamUri: `viking://user/${principal.vikingUserId}`,
        projectSlug: null,
      }
    }
    const second = parts[1]
    if (
      second === "memories" ||
      second === "resources" ||
      second === "skills" ||
      second === "sessions" ||
      second === "peers" ||
      second === "privacy"
    ) {
      return {
        kind: "direct",
        accountId: COMPANY_ACCOUNT_ID,
        upstreamUri: `viking://user/${principal.vikingUserId}/${parts.slice(1).join("/")}`,
        projectSlug: null,
      }
    }
    if (second !== principal.vikingUserId) {
      return {
        kind: "denied",
        status: 403,
        error: "access denied: cannot access another user's private space",
      }
    }
    if (action !== "read" && parts.length === 2) {
      return {
        kind: "denied",
        status: 403,
        error: "cannot modify user root directly",
      }
    }
    return {
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: `viking://${parts.join("/")}`,
      projectSlug: null,
    }
  }

  if (scope === "agent") {
    if (parts.length === 1) {
      if (action !== "read") {
        return {
          kind: "denied",
          status: 403,
          error: "cannot modify viking://agent root",
        }
      }
      return {
        kind: "direct",
        accountId: COMPANY_ACCOUNT_ID,
        upstreamUri: "viking://agent",
        projectSlug: null,
      }
    }
    if (parts[1] !== "skills") {
      return {
        kind: "denied",
        status: 403,
        error: `access denied for ${parsed.uri}`,
      }
    }
    if (action !== "read" && !principal.canWriteCompany) {
      return {
        kind: "denied",
        status: 403,
        error: "company shared skills are read-only for your role",
      }
    }
    return {
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: `viking://${parts.join("/")}`,
      projectSlug: null,
    }
  }

  if (scope === "resources") {
    if (parts.length === 1) {
      if (action !== "read") {
        return {
          kind: "denied",
          status: 403,
          error:
            "write to viking://resources/company/... or viking://resources/projects/<slug>/...",
        }
      }
      return { kind: "virtual_resources_root" }
    }
    if (parts[1]?.toLowerCase() === "projects") {
      if (parts[1] !== "projects") {
        return {
          kind: "denied",
          status: 400,
          error: 'use lowercase "projects" under viking://resources/projects/',
        }
      }
      if (parts.length === 2) {
        if (action !== "read") {
          return {
            kind: "denied",
            status: 403,
            error: "projects are managed by admins in Admin → Team",
          }
        }
        return { kind: "virtual_projects_root" }
      }
      const slug = parts[2] ?? ""
      const access = principal.projects.get(slug)
      if (!access) {
        return {
          kind: "denied",
          status: 404,
          error: `project not found or access denied: ${slug}`,
        }
      }
      const sub = parts.slice(3)
      if (action === "delete" && sub.length === 0) {
        return {
          kind: "denied",
          status: 403,
          error:
            "cannot delete a project root from agent tools; use Admin → Team",
        }
      }
      if (action === "write" && !access.canWrite) {
        return {
          kind: "denied",
          status: 403,
          error:
            access.project.archivedAt !== null
              ? `project "${slug}" is archived and read-only`
              : `read-only access to project "${slug}"`,
        }
      }
      if (action === "delete" && !access.canDelete) {
        return {
          kind: "denied",
          status: 403,
          error:
            access.project.archivedAt !== null
              ? `project "${slug}" is archived and read-only`
              : `deleting under project "${slug}" requires project admin role`,
        }
      }
      if (sub[0] === "skills") {
        const skillSub = sub.slice(1)
        if (action !== "read" && skillSub.length === 0) {
          return {
            kind: "denied",
            status: 403,
            error: "cannot modify project skills root directly",
          }
        }
        return {
          kind: "direct",
          accountId: access.project.accountId,
          upstreamUri:
            skillSub.length > 0
              ? `viking://agent/skills/${skillSub.join("/")}`
              : "viking://agent/skills",
          projectSlug: slug,
        }
      }
      return {
        kind: "direct",
        accountId: access.project.accountId,
        upstreamUri:
          sub.length > 0
            ? `viking://resources/${sub.join("/")}`
            : "viking://resources",
        projectSlug: slug,
      }
    }

    if (action !== "read" && !principal.canWriteCompany) {
      return {
        kind: "denied",
        status: 403,
        error: "company shared resources are read-only for your role",
      }
    }
    return {
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: `viking://${parts.join("/")}`,
      projectSlug: null,
    }
  }

  return {
    kind: "denied",
    status: 403,
    error: `unsupported or restricted namespace: ${parsed.uri}`,
  }
}

export function rewriteUpstreamUriToVirtual(
  uri: string,
  projectSlug: string | null,
): string {
  if (!projectSlug) return uri
  if (uri === "viking://resources" || uri === "viking://resources/") {
    return `viking://resources/projects/${projectSlug}`
  }
  if (uri.startsWith("viking://resources/")) {
    const rest = uri.slice("viking://resources/".length)
    return `viking://resources/projects/${projectSlug}/${rest}`
  }
  if (uri === "viking://agent/skills" || uri === "viking://agent/skills/") {
    return `viking://resources/projects/${projectSlug}/skills`
  }
  if (uri.startsWith("viking://agent/skills/")) {
    const rest = uri.slice("viking://agent/skills/".length)
    return `viking://resources/projects/${projectSlug}/skills/${rest}`
  }
  return uri
}

const URI_STRING_KEYS = new Set([
  "uri",
  "root_uri",
  "target_uri",
  "to_uri",
  "parent_uri",
  "skill_md_uri",
])

const URI_ARRAY_KEYS = new Set(["uris", "root_uris"])

export function rewritePayloadUris(
  value: unknown,
  projectSlug: string | null,
): unknown {
  if (!projectSlug || value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map((item) => rewritePayloadUris(item, projectSlug))
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (URI_STRING_KEYS.has(key) && typeof entry === "string") {
        out[key] = rewriteUpstreamUriToVirtual(entry, projectSlug)
      } else if (URI_ARRAY_KEYS.has(key) && Array.isArray(entry)) {
        out[key] = entry.map((item) =>
          typeof item === "string"
            ? rewriteUpstreamUriToVirtual(item, projectSlug)
            : rewritePayloadUris(item, projectSlug),
        )
      } else {
        out[key] = rewritePayloadUris(entry, projectSlug)
      }
    }
    return out
  }
  return value
}
