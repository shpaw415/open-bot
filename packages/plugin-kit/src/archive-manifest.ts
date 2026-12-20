import {
  type ManifestIssue,
  type PluginManifest,
  parsePluginManifest,
} from "./manifest"

// The author a scaffolded manifest carries when its author named no one. The
// marketplace replaces it, on the copy it stores, with the publisher's
// account name or repository owner (`resolvePublishAuthor`); the release
// archive is built from the git tag and keeps the placeholder. One definition
// for both sides, so the two never drift apart.
export const PLACEHOLDER_AUTHOR = "open-bot agent"

export function isPlaceholderAuthor(author: unknown): boolean {
  return (
    typeof author === "string" &&
    author.trim().toLowerCase() === PLACEHOLDER_AUTHOR
  )
}

// These diagnostics reach API clients, terminals and install receipts.
const MAX_PATH = 120
export const ARCHIVE_ISSUES_SHOWN = 3

export type ArchiveManifestVerdict =
  | { ok: true; via: "exact" | "author_rewrite" }
  | {
      ok: false
      reason: "archive_invalid" | "expected_invalid" | "content_differs"
      // The first differing field for a content difference
      // ("setup.commands[0]"); null when a side failed validation.
      path: string | null
      // Structural summaries only. Neither side is safe to quote.
      archive: string | null
      expected: string | null
      // The failing side's validator issues, at most ARCHIVE_ISSUES_SHOWN.
      issues: ManifestIssue[]
    }

export type ManifestDifference = {
  path: string
  archive: string
  expected: string
}

function summary(value: unknown): string {
  if (value === undefined) return "(absent)"
  if (value === null) return "null"
  if (Array.isArray(value)) return `${value.length} item(s)`
  if (typeof value === "object") return "an object"
  return `a ${typeof value}`
}

// Free-form keys (especially in MCP config) and validator paths can contain
// terminal controls, misleading Unicode or entire payloads. Keep only short
// field names and array indices. Never compare using the displayed path.
function diagnosticPath(path: string): string {
  if (!path) return "manifest"
  if (path.length > MAX_PATH) {
    // Do not copy the beginning of an oversized untrusted key.
    const prefix = path.slice(0, MAX_PATH - 3)
    const end = prefix.lastIndexOf(".")
    path = end > 0 ? `${prefix.slice(0, end)}...` : "[field]"
  }
  return /^[A-Za-z0-9_$.[\]-]+$/.test(path) ? path : "[field]"
}

function under(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) return `${path}[field]`
  return path === "$" ? key : `${path}.${key}`
}

// Validator messages can interpolate arbitrary input, including JSON parser
// excerpts. Publish fixed descriptions only, even for secondary issues.
function diagnosticIssues(issues: ManifestIssue[]): ManifestIssue[] {
  return issues.slice(0, ARCHIVE_ISSUES_SHOWN).map(({ path, message }) => {
    let description = "invalid value"
    if (message.startsWith("unknown field ")) description = "unknown field"
    if (message.startsWith("invalid JSON:")) description = "invalid JSON"
    if (
      message === "manifest is too large" ||
      message === "manifest must be an object"
    ) {
      description = message
    }
    return { path: diagnosticPath(path), message: description }
  })
}

function difference(
  path: string,
  left: unknown,
  right: unknown,
): ManifestDifference {
  return {
    path: diagnosticPath(path),
    archive: summary(left),
    expected: summary(right),
  }
}

// The first place two values disagree, or null when they are the same JSON
// (a key left undefined reads as absent on either side).
export function firstManifestDifference(
  left: unknown,
  right: unknown,
  path = "$",
): ManifestDifference | null {
  if (left === right) return null
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null
  ) {
    return difference(path, left, right)
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (
      !Array.isArray(left) ||
      !Array.isArray(right) ||
      left.length !== right.length
    ) {
      return difference(path, left, right)
    }
    for (let index = 0; index < left.length; index++) {
      const found = firstManifestDifference(
        left[index],
        right[index],
        under(path, index),
      )
      if (found) return found
    }
    return null
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  for (const key of Object.keys(a)) {
    if (a[key] === undefined) continue
    if (!Object.hasOwn(b, key) || b[key] === undefined) {
      return difference(under(path, key), a[key], undefined)
    }
    const found = firstManifestDifference(a[key], b[key], under(path, key))
    if (found) return found
  }
  for (const key of Object.keys(b)) {
    if (b[key] === undefined || (Object.hasOwn(a, key) && a[key] !== undefined))
      continue
    return difference(under(path, key), undefined, b[key])
  }
  return null
}

function withoutAuthor(manifest: PluginManifest): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(manifest).filter(([key]) => key !== "author"),
  )
}

// Whether the manifest inside a release archive is the one the marketplace
// reviewed and stored. Both sides go through this validator, so formatting and
// validator-added defaults never count. Exactly one difference is tolerated:
// the author the marketplace resolves on its stored copy, while the tag still
// carries the placeholder. Anything else is named — a side this validator
// refuses (a control plane older than the marketplace refuses a field the
// marketplace accepted), or a tag that is not the reviewed manifest. Never
// throws; the byte-size cap on the raw text stays the caller's.
export function archiveManifestVerdict(
  raw: string,
  expected: unknown,
): ArchiveManifestVerdict {
  // The stored copy first: the marketplace's own validator accepted it at
  // publish, so one this validator refuses means this control plane is the
  // older side.
  const reviewed = parsePluginManifest(JSON.stringify(expected))
  if (!reviewed.ok) {
    return {
      ok: false,
      reason: "expected_invalid",
      path: null,
      archive: null,
      expected: null,
      issues: diagnosticIssues(reviewed.issues),
    }
  }
  const archive = parsePluginManifest(raw)
  if (!archive.ok) {
    return {
      ok: false,
      reason: "archive_invalid",
      path: null,
      archive: null,
      expected: null,
      issues: diagnosticIssues(archive.issues),
    }
  }
  // The tag's placeholder and the resolved author are not compared at all
  // when that is the rewrite, so a second difference is reported where it
  // is, not behind the one that does not count.
  const authorRewritten =
    isPlaceholderAuthor(archive.manifest.author) &&
    !isPlaceholderAuthor(reviewed.manifest.author)
  const difference = firstManifestDifference(
    authorRewritten ? withoutAuthor(archive.manifest) : archive.manifest,
    authorRewritten ? withoutAuthor(reviewed.manifest) : reviewed.manifest,
  )
  if (!difference) {
    return { ok: true, via: authorRewritten ? "author_rewrite" : "exact" }
  }
  return { ok: false, reason: "content_differs", issues: [], ...difference }
}
