import type { Entry } from "./vault"

type Account = { entry: Entry; index: number; isDefault: boolean }

export function matchesAccount(entry: Entry, filter: string) {
  return `${entry.origin} ${entry.username}`
    .toLowerCase()
    .includes(filter.trim().toLowerCase())
}

// The first entry for each exact origin is its default. The encrypted array
// already preserves this order, including in vaults created before this UI.
export function accountsBySite(
  entries: readonly Entry[],
  origin?: string,
  filter = "",
) {
  const sites = new Map<string, Account[]>()
  const seen = new Set<string>()
  entries.forEach((entry, index) => {
    if (origin !== undefined && entry.origin !== origin) return
    // Searching must not change the default or the index an action edits.
    const isDefault = !seen.has(entry.origin)
    seen.add(entry.origin)
    if (filter && !matchesAccount(entry, filter)) return
    const accounts = sites.get(entry.origin) ?? []
    accounts.push({ entry, index, isDefault })
    sites.set(entry.origin, accounts)
  })
  return sites
}

export function makeDefault(entries: readonly Entry[], index: number) {
  const chosen = entries[index]
  if (!chosen) throw new Error("Unknown login")
  const first = entries.findIndex((item) => item.origin === chosen.origin)
  const next = entries.slice()
  next.splice(index, 1)
  next.splice(first, 0, chosen)
  return next
}

export function saveAccount(
  entries: readonly Entry[],
  index: number,
  item: Entry,
) {
  // A move is a removal and an addition. Never displace the new site's default.
  if (entries[index]?.origin !== item.origin)
    return [...entries.filter((_, i) => i !== index), item]
  const next = entries.slice()
  next[index] = item
  return next
}
