import { expect, test } from "bun:test"
import { pluginStorage, PluginStorageError, type StorageMessage } from "./plugin-storage"

function store() {
  const rows = new Map<string, string>()
  return {
    rows,
    getItem: (key: string) => rows.get(key) ?? null,
    setItem(key: string, value: string) { rows.set(key, value) },
    removeItem(key: string) { rows.delete(key) },
  }
}

const owner = { identity: "a", pluginId: "p", installId: "i", thread: "t" }
function fixture() {
  const browser = { localStorage: store(), sessionStorage: store() }
  function call(message: StorageMessage, changes: Partial<Parameters<typeof pluginStorage>[0]> = {}) {
    return pluginStorage({ ...owner, ...changes }, { key: "__proto__", ...message }, browser)
  }
  return { browser, call }
}

test("storage isolates every owner dimension, conversation and logical window", () => {
  const { browser, call } = fixture()
  for (const scope of [undefined, "thread", "session", "window"]) {
    const get = { type: "storage-get", scope, thread: "t" }
    expect(call(get)).toBeNull()
    call({ ...get, type: "storage-set", value: scope ?? false })
    expect(call(get)).toBe(scope ?? false)
    for (const other of [{ identity: "b" }, { pluginId: "q" }, { installId: "j" }])
      expect(call(get, other)).toBeNull()
  }
  expect(call({ type: "storage-keys", scope: "thread", thread: "b" }, { thread: "b" })).toEqual([])
  expect(call({ type: "storage-keys", scope: "window" }, { windowId: 2 })).toEqual([])
  expect(call({ type: "storage-get", scope: "session" }, { windowId: 2 })).toBe("session")
  browser.sessionStorage.rows.clear()
  expect(call({ type: "storage-get", scope: "window" })).toBeNull()
  expect(call({ type: "storage-get", scope: "thread", thread: "t" })).toBe("thread")
})

test("invalid messages, corrupt and inaccessible stores fail explicitly", () => {
  const { call, browser } = fixture()
  const cycle: unknown[] = []
  cycle.push(cycle)
  for (const value of [cycle, undefined, NaN, { x: Infinity }, [undefined], 1n, new Date(), new Map(), Array(2)])
    expect(() => call({ type: "storage-set", value })).toThrow(PluginStorageError)
  for (const key of [1, " ", "a".repeat(129)])
    expect(() => call({ type: "storage-get", key })).toThrow("Invalid storage key")
  expect(() => call({ type: "storage-keys", scope: "all" })).toThrow("scope")
  expect(() => call({ type: "storage-keys" }, { identity: "" })).toThrow("installation")
  expect(() => call({ type: "storage-keys", scope: "thread", thread: null }, { thread: null })).toThrow("conversation")
  browser.localStorage.getItem = () => "{"
  expect(() => call({ type: "storage-keys" })).toThrow("Invalid storage data")
  browser.localStorage.getItem = () => { throw new Error("private details") }
  expect(() => call({ type: "storage-keys" })).toThrow("Browser storage unavailable")
})

test("UTF-8 value and aggregate quotas preserve previous data across scopes", () => {
  const { call } = fixture()
  const value = "é".repeat(32767)
  const set = { type: "storage-set", value }
  for (const key of ["a", "b", "c"]) call({ ...set, key })
  expect(() => call({ ...set, key: "a", value: value + "x" })).toThrow("quota")
  expect(() => call({ ...set, scope: "thread", thread: "t" })).toThrow("quota")
  expect(call({ type: "storage-get", key: "a" })).toBe(value)
  call({ ...set, scope: "session" })
  call(set, { installId: "other" })
})

test("256 entries shared across all threads; replacement and deletion still work", () => {
  const { call } = fixture()
  const set = { type: "storage-set", value: null, scope: "thread" }
  for (let i = 0; i < 256; i++) call({ ...set, thread: String(i) }, { thread: String(i) })
  expect(() => call({ type: "storage-set", value: true })).toThrow("quota")
  call({ ...set, thread: "0", value: 1 }, { thread: "0" })
  call({ ...set, thread: "0", type: "storage-remove" }, { thread: "0" })
  call({ type: "storage-set", value: true })
})
