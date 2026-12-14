import { expect, test } from "bun:test"
import { inventoryFile, inventoryRows } from "./csv"

test("inventory copies round-trip quoted UTF-8 names and neutralize spreadsheet formulas", () => {
  const row = { name: 'Écrou, 1/4"', qty: 0 }
  const file = inventoryFile([row, { name: "=1+2", qty: 7 }])
  expect(inventoryRows(file)).toEqual([row, { name: "'=1+2", qty: 7 }])
  for (const line of [
    "widget,-1",
    "widget,",
    "widget,3,4",
    '"broken,4',
    "a,1\n".repeat(501),
  ]) {
    const bytes = new TextEncoder().encode(`name,qty\nok,1\n${line}`).buffer
    expect(() => inventoryRows({ ...file, bytes })).toThrow()
  }
})
