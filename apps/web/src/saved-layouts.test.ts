import { expect, test } from "bun:test"
import { pluginPanelUrl } from "./plugin-panel"
import { captureLayout, layoutUrl, MAX_LAYOUTS, readLayouts, writeLayouts } from "./saved-layouts"
import { buildSplitUrl } from "./split"

const state = { ratio: 0.32, focus: 2, reversed: true } as const
const action = { key: "stock:notes", tabKey: "stock:app", path: "/notes", thread: true }
const catalog = { apps: new Set([action.tabKey]), actions: [action] }
const chat = "/chat?thread=ses_123"
const app = pluginPanelUrl(action.tabKey, { path: action.path, actionId: "notes", threadId: "ses_123" })

test("both orientations and identical apps round-trip, dependent on live installs", () => {
  for (const url of [buildSplitUrl(chat, app), buildSplitUrl(app, chat), buildSplitUrl("/stock:app", "/stock:app")]) {
    const captured = captureLayout(url, state, catalog)
    if (!captured) throw Error(url)
    expect(captured).toMatchObject(state)
    const row = { ...captured, name: "Desk" }
    expect(layoutUrl(row, catalog)).toBe(url)
    expect(layoutUrl(row, { ...catalog, apps: new Set() })).toBeNull()
    if (url.includes("notes")) expect(layoutUrl(row, { ...catalog, actions: [{ ...action, path: "/notes?key=hidden" }] })).toBeNull()
  }
})

test("rejects unsafe and transient launches on either side", () => {
  for (const bad of ["/config", "/missing:app", "//host", "/\\host", "/chat?thread=x&thread=y", "/chat?thread=x%26token%3Dy", `${app}&obshare=id`, `${app}&token=secret`, `${chat}&code=x`, app.replace("notes", "other"), "/stock:app?obpath=%2Ffoo%3Fsecret%3Dx"]) {
    expect(captureLayout(buildSplitUrl(bad, chat), state, catalog)).toBeNull()
    expect(captureLayout(`${chat}&split=${encodeURIComponent(bad)}`, state, catalog)).toBeNull()
  }
  expect(captureLayout(`${chat}&split=%2Fchat%3Fsplit%3Dfoo`, state, catalog)).toBeNull()
})

test("bounded account storage rejects corrupted records and deletes independently", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  const data = new Map<string,string>()
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: data.get.bind(data), setItem: data.set.bind(data) } })
  try {
    const row = { ...state, name: "Desk", primary: { chat: "" }, secondary: { app: action.tabKey, action: null } }
    expect(writeLayouts("a", [row])).toBe(true)
    expect(readLayouts("b")).toEqual([])
    expect(writeLayouts("b", [row])).toBe(true)
    expect(writeLayouts("a", [])).toBe(true)
    expect(readLayouts("a")).toEqual([])
    expect(readLayouts("b")).toEqual([row])
    const key = [...data.keys()][0]!
    data.set(key, "{")
    expect(readLayouts("a")).toEqual([])
    const many = Array.from({length: MAX_LAYOUTS + 1}, (_, i) => ({...row, name: String(i)}))
    expect(writeLayouts("a", many)).toBe(false)
    data.set(key, JSON.stringify([null, ...[{focus:3}, {ratio:2}, {reversed:1}, {name:" "}, {primary:{chat:"x",token:"secret"}}].map(patch => ({...row,...patch})), ...many]))
    expect(readLayouts("a")).toEqual(many.slice(0,MAX_LAYOUTS))
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
})
