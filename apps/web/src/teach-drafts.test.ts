import { expect, test } from "bun:test"
import {
  deleteTeachDraft,
  draftLifetime,
  readTeachDraft,
  saveTeachDraft,
} from "./teach-drafts"

function memory() {
  const rows = new Map<string, string>()
  return {
    rows,
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
    removeItem: (key: string) => rows.delete(key),
  }
}
const lesson = { name: "summary", description: "", body: "Read {{file}}" }
const input = { source: "Summarize", lesson }

test("only text and the unbound template survive, isolated by account", () => {
  const store = memory()
  const full = {
    ...input,
    lesson: { ...lesson, audio: "private" },
    frames: ["private"],
    values: { file: "private" },
    example: "private",
    mode: "auto",
  }
  saveTeachDraft("a", full, store, 100)
  expect(JSON.parse([...store.rows.values()][0] ?? "null")).toEqual({
    ...input,
    savedAt: 100,
  })
  expect(readTeachDraft("b", store, 100)).toBeNull()
  saveTeachDraft("b", { source: "notes", lesson: null }, store, 100)
  expect(deleteTeachDraft("b", store)).toBe(true)
  expect(readTeachDraft("a", store, 101)?.lesson).toEqual(lesson)
})

test("reads never extend expiry; reject future, corrupt and oversized entries", () => {
  const store = memory()
  saveTeachDraft("a", input, store, 100)
  const id = [...store.rows.keys()][0] ?? "missing"
  expect(readTeachDraft("a", store, 99 + draftLifetime)).toBeTruthy()
  expect(readTeachDraft("a", store, 100 + draftLifetime)).toBeNull()
  expect(store.rows.size).toBe(0)
  for (const raw of [
    "{",
    JSON.stringify({ ...input, savedAt: 101 }),
    JSON.stringify({ ...input, savedAt: 99, source: "x".repeat(16001) }),
  ]) {
    store.setItem(id, raw)
    expect(readTeachDraft("a", store, 100)).toBeNull()
    expect(store.rows.size).toBe(0)
  }
  expect(
    saveTeachDraft("a", { ...input, source: "data:image/png;base64,x" }, store),
  ).toBeNull()
})

test("blocked storage and quota failures are distinct from success", () => {
  const fail = () => {
    throw new Error("blocked")
  }
  const store = { getItem: fail, setItem: fail, removeItem: fail }
  expect(readTeachDraft("a", store)).toBeUndefined()
  expect(saveTeachDraft("a", input, store)).toBeNull()
  expect(deleteTeachDraft("a", store)).toBe(false)
})
