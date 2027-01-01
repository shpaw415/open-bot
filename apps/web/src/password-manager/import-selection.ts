import { matchesAccount } from "./accounts"
import type { Entry } from "./vault"

export const vaultLimit = 500
export const loginId = ({ origin, username }: Entry) =>
  JSON.stringify([origin, username])

export function importRows(entries: Entry[], candidates: Entry[]) {
  const saved = new Set(entries.map(loginId))
  const counts = new Map<string, number>()
  const rows = candidates.map((entry, index) => {
    const id = loginId(entry)
    const copy = (counts.get(id) ?? 0) + 1
    counts.set(id, copy)
    return { entry, index, id, saved: saved.has(id), copy }
  })
  return rows.map((row) => ({ ...row, copies: counts.get(row.id) ?? 1 }))
}

export type ImportRow = ReturnType<typeof importRows>[number]

// One file position per exact site and username. Two copies may have
// different passwords, so never pick one on the owner's behalf.
export type Selection = Map<string, number>
export function isChosen(row: ImportRow, chosen: Selection) {
  return chosen.get(row.id) === row.index
}

export function reviewSelection(
  rows: ImportRow[],
  chosen: Selection,
  filter: string,
  selectedOnly: boolean,
  capacity: number,
) {
  const visible = rows.filter(
    (row) =>
      (!selectedOnly || isChosen(row, chosen)) &&
      matchesAccount(row.entry, filter),
  )
  const add = visible.filter(
    (row) => !row.saved && row.copies === 1 && !chosen.has(row.id),
  )
  const remaining = capacity - chosen.size
  const overLimit = add.length > remaining
  const visibleChosen = visible.filter((row) => isChosen(row, chosen)).length
  const clear = !add.length && visibleChosen > 0
  function toggleMatches() {
    const next = new Map(chosen)
    if (clear) {
      for (const row of visible) if (isChosen(row, chosen)) next.delete(row.id)
    } else if (!overLimit) {
      for (const row of add) next.set(row.id, row.index)
    }
    return next
  }
  return {
    visible,
    visibleChosen,
    add,
    remaining,
    overLimit,
    clear,
    toggleMatches,
  }
}
