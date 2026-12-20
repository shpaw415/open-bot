import {
  isPlaceholderAuthor,
  PLACEHOLDER_AUTHOR,
  type PluginManifest,
} from "@open-bot/plugin-kit"

// The placeholder and its test live in plugin-kit, where the control plane's
// archive check reads them too; this is the one place the marketplace takes
// them from, under the names its callers already import.
export const DEFAULT_AGENT_AUTHOR = PLACEHOLDER_AUTHOR
export { isPlaceholderAuthor }
const MAX_AUTHOR_LENGTH = 64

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

// Resolve display metadata separately so version rows keep the reviewed JSON.
export async function resolveListingAuthor(
  db: D1Database,
  manifest: PluginManifest,
  userId: string | null,
): Promise<string> {
  if (!isPlaceholderAuthor(manifest.author)) return manifest.author
  const accountName = userId ? await getUserDisplayName(db, userId) : null
  return accountName ?? repoOwner(manifest.repo) ?? manifest.author
}

export async function resolvePublishAuthor(
  db: D1Database,
  manifest: PluginManifest,
  userId: string | null,
): Promise<PluginManifest> {
  const author = await resolveListingAuthor(db, manifest, userId)
  return author === manifest.author ? manifest : { ...manifest, author }
}
