import type { PluginManifest } from "@open-bot/plugin-kit"

export const DEFAULT_AGENT_AUTHOR = "open-bot agent"
const MAX_AUTHOR_LENGTH = 64

export function isPlaceholderAuthor(author: string): boolean {
  return author.trim().toLowerCase() === DEFAULT_AGENT_AUTHOR
}

export function normalizeAuthorName(value: unknown): string | null {
  if (typeof value !== "string") return null
  const cleaned = value
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, MAX_AUTHOR_LENGTH)
    .trim()
  if (!cleaned || isPlaceholderAuthor(cleaned)) return null
  return cleaned
}

export function repoOwner(repo: string): string | null {
  const slash = repo.indexOf("/")
  if (slash <= 0) return null
  const owner = normalizeAuthorName(repo.slice(0, slash))
  if (!owner || owner === "OWNER") return null
  return owner
}

export async function getUserDisplayName(
  db: D1Database,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT name FROM market_users WHERE id = ?1")
    .bind(userId)
    .first<{ name: string | null }>()
  return normalizeAuthorName(row?.name)
}

export async function resolvePublishAuthor(
  db: D1Database,
  manifest: PluginManifest,
  userId: string | null,
): Promise<PluginManifest> {
  if (!isPlaceholderAuthor(manifest.author)) return manifest
  const accountName = userId ? await getUserDisplayName(db, userId) : null
  const resolved = accountName ?? repoOwner(manifest.repo)
  if (!resolved) return manifest
  return { ...manifest, author: resolved }
}
