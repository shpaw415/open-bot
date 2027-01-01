import { expect, test } from "bun:test"
import {
  importRows,
  isChosen,
  loginId,
  reviewSelection,
  vaultLimit,
} from "./import-selection"

const personal = {
  origin: "https://store.example.test",
  username: "personal",
  password: "synthetic-A",
}
const team = { ...personal, username: "team" }
const port = { ...team, origin: `${personal.origin}:8443` }
const second = { ...team, password: "synthetic-B" }

test("bulk selection leaves conflicting copies and saved identities alone", () => {
  const rows = importRows(
    [personal],
    [{ ...personal, password: "changed" }, team, second, port],
  )
  expect(rows.map((row) => [row.saved, row.copy, row.copies])).toEqual([
    [true, 1, 1],
    [false, 1, 2],
    [false, 2, 2],
    [false, 1, 1],
  ])
  const chosen = reviewSelection(
    rows,
    new Map(),
    "",
    false,
    vaultLimit - 1,
  ).toggleMatches()
  expect([...chosen.values()]).toEqual([3])
  chosen.set(loginId(second), 2)
  expect(
    rows.filter((row) => isChosen(row, chosen)).map((row) => row.entry),
  ).toEqual([second, port])
})

test("select and clear only affect the filtered rows, even in the selected view", () => {
  const rows = importRows([], [personal, team, port])
  const chosen = new Map([[loginId(personal), 0]])
  const add = reviewSelection(rows, chosen, " TEAM ", false, vaultLimit)
  expect(add.visibleChosen).toBe(0)
  expect(add.add.length).toBe(2)
  const all = add.toggleMatches()
  expect(all.size).toBe(3)
  expect(chosen.size).toBe(1)
  const clear = reviewSelection(rows, all, "8443", true, vaultLimit)
  expect(clear.clear).toBe(true)
  const rest = clear.toggleMatches()
  expect(reviewSelection(rows, rest, "", true, vaultLimit).visible).toEqual(
    rows.slice(0, 2),
  )
  expect(
    reviewSelection(rows, rest, personal.password, false, vaultLimit).visible,
  ).toEqual([])
})

test("never silently take a partial batch when the vault would overflow", () => {
  const rows = importRows([], [personal, team, port])
  const chosen = new Map([[loginId(team), 1]])
  const review = reviewSelection(rows, chosen, "", false, 2)
  expect(review.overLimit).toBe(true)
  expect(review.remaining).toBe(1)
  expect(review.toggleMatches()).toEqual(chosen)
  const last = reviewSelection(rows, chosen, "8443", false, 2)
  expect(last.overLimit).toBe(false)
  const full = reviewSelection(rows, last.toggleMatches(), "", true, 2)
  expect(full.remaining).toBe(0)
  expect(full.toggleMatches().size).toBe(0)
  expect(
    reviewSelection(rows, new Map(), "", false, 0).toggleMatches().size,
  ).toBe(0)
})
