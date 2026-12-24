// Threads-panel folder collapse state: parsing the persisted key list and
// opening one folder inside an immutable set. Notification navigation is the
// only caller of expandFolder — collapsing the active thread's folder by hand
// must stick across refreshes and thread switches.

export function parseCollapsedFolders(raw: string | null): ReadonlySet<string> {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown
    if (!Array.isArray(parsed)) return new Set()
    return new Set(
      parsed.filter((item): item is string => typeof item === "string"),
    )
  } catch {
    return new Set()
  }
}

// Returns the same set when nothing changed so React state can bail out.
export function expandFolder(
  collapsed: ReadonlySet<string>,
  key: string,
): ReadonlySet<string> {
  if (!collapsed.has(key)) return collapsed
  const next = new Set(collapsed)
  next.delete(key)
  return next
}

// Insertion order keeps the unfiled section first, followed by every folder
// (including empty ones). A stale assignment falls back to unfiled.
export function groupThreads<
  T extends { id: string },
  D extends { id: string; name: string },
>(
  sessions: readonly T[],
  dirs: readonly D[],
  assignments: Readonly<Record<string, string>>,
  unfiledLabel: string,
) {
  type Group = { key: string; label: string; dir?: D; items: T[] }
  const unfiled: Group = { key: "", label: unfiledLabel, items: [] }
  const groups = new Map<string, Group>([["", unfiled]])
  for (const dir of dirs) {
    const key = dir.id
    groups.set(key, { key, label: dir.name, dir, items: [] })
  }
  for (const session of sessions) {
    const group = groups.get(assignments[session.id]) ?? unfiled
    group.items.push(session)
  }
  return groups
}
