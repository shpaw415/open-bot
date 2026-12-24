import { expect, test } from "bun:test"
import {
  expandFolder,
  groupThreads,
  parseCollapsedFolders,
} from "./thread-folders"

test("parseCollapsedFolders keeps string entries only", () => {
  expect(parseCollapsedFolders(null).size).toBe(0)
  expect(parseCollapsedFolders("").size).toBe(0)
  expect(parseCollapsedFolders("not json").size).toBe(0)
  expect(parseCollapsedFolders('{"a":1}').size).toBe(0)
  expect(parseCollapsedFolders("5").size).toBe(0)
  expect([...parseCollapsedFolders('["a",1,"b",null,"c"]')]).toEqual([
    "a",
    "b",
    "c",
  ])
})

test("expandFolder removes the key and is idempotent", () => {
  const collapsed = new Set(["a", "b"])
  const opened = expandFolder(collapsed, "a")
  expect(opened.has("a")).toBe(false)
  expect(opened.has("b")).toBe(true)
  expect(collapsed.has("a")).toBe(true)
  expect(expandFolder(opened, "a")).toBe(opened)
  expect(expandFolder(opened, "zzz")).toBe(opened)
})

test("grouping preserves folder and conversation order, including empty and deleted folders", () => {
  const sessions = ["a", "b", "c", "d", "e"].map((id) => ({ id }))
  const dirs = ["work", "empty", "home"].map((id) => ({ id, name: id }))
  const groups = groupThreads(
    sessions,
    dirs,
    { a: "home", b: "deleted", c: "work", e: "home" },
    "All",
  )
  expect(
    [...groups.values()].map(({ label, items }) => [
      label,
      items.map(({ id }) => id),
    ]),
  ).toEqual([
    ["All", ["b", "d"]],
    ["work", ["c"]],
    ["empty", []],
    ["home", ["a", "e"]],
  ])
  expect(groups.get("home")?.dir).toBe(dirs[2])
  expect(groups.get("home")?.items[0]).toBe(sessions[0])
  // A new assignment snapshot is independent even when thread IDs overlap.
  const moved = groupThreads(sessions, dirs, { a: "work" }, "All")
  expect(moved.get("work")?.items).toEqual([sessions[0]])
  expect(groups.get("work")?.items).toEqual([sessions[2]])
})

test("a large history reads folder IDs only when building the index", () => {
  let reads = 0
  const dirs = Array.from({ length: 200 }, (_, i) => ({
    get id() {
      reads++
      return `dir-${i}`
    },
    name: `Folder ${i}`,
  }))
  const sessions = Array.from({ length: 10_000 }, (_, i) => ({ id: `s-${i}` }))
  const assignments = Object.fromEntries(
    sessions.map(({ id }, i) => [id, `dir-${i % dirs.length}`]),
  )
  const groups = groupThreads(sessions, dirs, assignments, "All")
  expect(reads).toBe(dirs.length)
  expect(groups.size).toBe(201)
  expect(groups.get("dir-199")?.items).toHaveLength(50)
})
