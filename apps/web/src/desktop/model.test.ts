import { expect, test } from "bun:test"
import { parseRoute } from "../routes"
import { buildSplitUrl, parseSplit } from "../split"
import {
  clamp,
  create,
  currentTab,
  type Desk,
  dismiss,
  empty,
  fits,
  focus,
  journal,
  normalize,
  patch,
  pinsFrom,
  placed,
  rectangle,
  restore,
  schedule,
  shownWindows,
  snapAt,
  snapshot,
  space,
  type Target,
} from "./model"

const app: Target = {
  kind: "app",
  key: "stock:grid",
  installId: "one",
  revision: "revision-1",
}
const bounds = { width: 1400, height: 840 }
function desk(): Desk {
  const items = [create({ kind: "chat" }, 0), create(app, 1), create(app, 2)]
  return { items, order: items.map((w) => w.id), focus: items[2].id }
}
test("the Desk route coexists with Linux and plugins and cannot be nested", () => {
  const tab = {
    key: "desk:notes",
    pluginId: "desk",
    title: "Notes",
    tabId: "notes",
    pluginName: "Desk",
    kind: "app" as const,
  }
  expect(parseRoute("/desk", [], { awaitingPlugins: true }).route.view).toBe(
    "desk",
  )
  expect(parseRoute("/desktop", []).route).toEqual({
    view: "workspace",
    tab: "desktop",
  })
  for (const path of ["/desk/notes", "/desk:notes"])
    expect(parseRoute(path, [tab]).route.view).toBe("plugin")
  expect(parseSplit("?split=%2Fdesk%2F%3Fx")).toBeNull()
  expect(buildSplitUrl("/desk?split=old", "/chat")).toBe("/desk")
  expect(buildSplitUrl("/chat", "/desk")).toBe("/chat")
})
test("caps count parked copies and release the next mint slot after a failure", () => {
  const d = desk()
  expect(space(d, { kind: "chat" })).toBe(false)
  const w = create(app, 3)
  const scheduled = schedule(focus({ ...d, items: [...d.items, w] }, w.id))
  expect(space(scheduled, app)).toBe(false)
  expect(space(restore(snapshot(scheduled)), app)).toBe(false)
  expect(scheduled.items.map((w) => w.phase)).toEqual([
    "ready",
    "queued",
    "opening",
    "opening",
  ])
  const retry = schedule(patch(scheduled, w.id, { phase: "failed" }))
  expect(retry.items[1].phase).toBe("opening")
  expect(
    space({ ...d, items: Array(8).fill(w) }, { ...app, key: "other:app" }),
  ).toBe(false)
})
test("changing focus never reorders mounts or erases an unsaved document", () => {
  const d = desk()
  const [a, b, c] = d.order
  const f = focus(patch(d, b, { dirty: true }), b)
  expect(f.items.map((w) => w.id)).toEqual([a, b, c])
  expect(f.order).toEqual([a, c, b])
  const x = dismiss(f, a, true)
  expect(x.focus).toBe(b)
  const y = dismiss(x, b, false)
  expect(y.focus).toBe(c)
  expect(y.items[0].dirty).toBe(true)
  expect(dismiss(y, c, false).focus).toBeNull()
})
test("hidden windows include covered peers, mobile siblings and minimized items", () => {
  const d = desk(),
    [a, b, c] = d.order
  const x = patch(patch(d, b, { placement: "left" }), c, { placement: "right" })
  expect(shownWindows(x, bounds, false)).toEqual(new Set([b, c]))
  expect(shownWindows(x, bounds, true)).toEqual(new Set([c]))
  expect(shownWindows(dismiss(x, c, false), bounds, false)).toEqual(
    new Set([a, b]),
  )
  const y = patch(d, b, { placement: "maximized" })
  expect(shownWindows(y, bounds, false).has(a)).toBe(false)
  expect(shownWindows(focus(y, a), bounds, false).has(a)).toBe(true)
})
test("free geometry survives maximize, snap, zoom and tiny viewports", () => {
  const w = create(app, 1)
  const free = rectangle(w, bounds)
  const nw = { ...w, ...placed(w, "nw") }
  const full = { ...nw, ...placed(nw, "maximized") }
  expect(full.beforeMax).toBe("nw")
  expect(rectangle({ ...full, placement: full.beforeMax }, bounds)).toEqual({
    x: 0,
    y: 0,
    width: 700,
    height: 420,
  })
  expect(rectangle({ ...full, placement: "free" }, bounds)).toEqual(free)
  expect(snapAt(1399, 839, bounds)).toBe("se")
  expect(snapAt(750, 2, bounds)).toBe("maximized")
  expect(fits("nw", { width: 620, height: 380 })).toBe(false)
  const small = { width: 180, height: 100 }
  expect(clamp(free, small)).toEqual({ x: 0, y: 0, ...small })
  expect(normalize(free, small)).toEqual({ x: 0, y: 0, width: 1, height: 1 })
})
test("only safe references survive recovery, contextual apps lose their checkpoints", () => {
  const d = desk(),
    [a, b, c] = d.order
  const x = patch(
    patch(patch(d, a, { search: "?thread=ses_ok&draft=PRIVATE" }), b, {
      dirty: true,
      title: "PRIVATE",
      launch: {
        path: "/PRIVATE",
        threadId: "PRIVATE",
        actionId: "PRIVATE",
        params: { token: "PRIVATE" },
      },
    }),
    c,
    { minimized: true },
  )
  const raw = snapshot(x)
  expect(raw).not.toContain("PRIVATE")
  const saved = restore(raw)
  expect(saved.items.map((w) => w.phase)).toEqual([
    "parked",
    "parked",
    "parked",
  ])
  expect(saved.items[0].search).toBe("?thread=ses_ok")
  expect(saved.items[1].id).not.toBe(b)
  expect(saved.items[2].id).toBe(c)
  expect(
    restore(snapshot(patch(x, c, { contextual: true }))).items[2].id,
  ).not.toBe(c)
  expect(saved.items[2].minimized).toBe(true)
  expect(
    currentTab(app, [
      {
        key: app.key,
        tabId: "grid",
        pluginId: "stock",
        title: "Grid",
        pluginName: "Stock",
        kind: "app",
        installId: "one",
        frameRevision: "replacement",
      },
    ]),
  ).toBeUndefined()
  expect(journal("a")).not.toBe(journal("b"))
})
test("malformed storage never supplies an extra target, grant, duplicate identity or oversized layout", () => {
  const raw = JSON.parse(snapshot(desk()))
  raw.items[1].target.url = "/PRIVATE"
  expect(restore(JSON.stringify(raw)).items.length).toBe(2)
  raw.items[2].free.width = Infinity
  expect(restore(JSON.stringify(raw)).items.length).toBe(1)
  raw.items.push(raw.items[0])
  expect(restore(JSON.stringify(raw))).toEqual(empty)
  expect(() => restore("{}".repeat(20000))).toThrow()
  expect(() => restore('{"version":2}')).toThrow()
  expect(
    pinsFrom('["stock:grid","https://example.com","stock:grid",{}]'),
  ).toEqual(["stock:grid"])
})

test("mixed launches, restores and background actions keep one stack and bounded starts", () => {
  let seed = 0x1dd8923
  function choose(count: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * count)
  }
  let d = empty
  for (let step = 0; step < 1000; step++) {
    const action = choose(9)
    const item = d.items[choose(d.items.length)]
    if (!item || action < 3) {
      const key = choose(5)
      const t: Target =
        key === 0 ? { kind: "chat" } : { ...app, key: `stock:grid${key}` }
      if (space(d, t)) {
        const w = create(t, d.items.length)
        d = focus({ ...d, items: [...d.items, w] }, w.id)
      }
    } else if (action === 3) d = restore(snapshot(d))
    else if (action === 4) d = focus(d, item.id)
    else if (action < 7) d = dismiss(d, item.id, action === 5)
    else if (item.target.kind === "app")
      d = patch(d, item.id, { phase: action === 7 ? "ready" : "queued" })
    d = schedule(d)
    const visible = d.order.filter((id) =>
      d.items.some((w) => w.id === id && !w.minimized),
    )
    expect(d.focus).toBe(visible.at(-1) ?? null)
    expect(d.order.length).toBe(d.items.length)
    expect(new Set(d.order)).toEqual(new Set(d.items.map((w) => w.id)))
    expect(d.items.length).toBeLessThanOrEqual(8)
    expect(
      d.items.filter((w) => w.phase === "opening").length,
    ).toBeLessThanOrEqual(2)
  }
})
