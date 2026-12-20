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

// How much of a differing value a refusal shows, and how many validator
// issues: enough to name the field, never a tool's source.
const PREVIEW_CHARS = 80
export const ARCHIVE_ISSUES_SHOWN = 3

export type ArchiveManifestVerdict =
  | { ok: true; via: "exact" | "author_rewrite" }
  | {
      ok: false
      reason: "archive_invalid" | "expected_invalid" | "content_differs"
      // The first differing field for a content difference
      // ("setup.commands[0]"); null when a side failed validation.
      path: string | null
      // What the tag has, and what the reviewed manifest has, at that path.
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

function preview(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value)
  return text.length > PREVIEW_CHARS
    ? `${text.slice(0, PREVIEW_CHARS - 1)}…`
    : text
}

const under = (path: string, key: string | number) =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(key))
    ? path === "$"
      ? String(key)
      : `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`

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
    return { path, archive: preview(left), expected: preview(right) }
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return { path, archive: preview(left), expected: preview(right) }
    }
    if (left.length !== right.length) {
      return {
        path,
        archive: `${left.length} item(s)`,
        expected: `${right.length} item(s)`,
      }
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
    if (b[key] === undefined) {
      return {
        path: under(path, key),
        archive: preview(a[key]),
        expected: "(absent)",
      }
    }
    const found = firstManifestDifference(a[key], b[key], under(path, key))
    if (found) return found
  }
  for (const key of Object.keys(b)) {
    if (b[key] === undefined || a[key] !== undefined) continue
    return {
      path: under(path, key),
      archive: "(absent)",
      expected: preview(b[key]),
    }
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
      issues: reviewed.issues.slice(0, ARCHIVE_ISSUES_SHOWN),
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
      issues: archive.issues.slice(0, ARCHIVE_ISSUES_SHOWN),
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
