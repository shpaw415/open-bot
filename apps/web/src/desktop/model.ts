import { clientId } from "../api"
import { type PluginPanelLaunch, THREAD_ID_SHAPE } from "../plugin-panel"
import type { PluginTab } from "../plugin-tabs"

export const placements = [
  "free",
  "maximized",
  "left",
  "right",
  "nw",
  "ne",
  "sw",
  "se",
] as const
export type Placement = (typeof placements)[number]
export type Id = `desk:${string}`
export type Bounds = { width: number; height: number }
export type Rect = Bounds & { x: number; y: number }
export type Target =
  | { kind: "chat" }
  | { kind: "app"; key: string; installId: string; revision: string }
export type Item = {
  id: Id
  target: Target
  placement: Placement
  beforeMax: Placement
  free: Rect
  minimized: boolean
  phase: "parked" | "queued" | "opening" | "ready" | "failed"
  dirty: boolean
  title: string
  epoch: number
  search: string
  contextual?: boolean
  launch: PluginPanelLaunch | null
}
export type Desk = { items: Item[]; order: Id[]; focus: Id | null }
export const empty: Desk = { items: [], order: [], focus: null }
export const same = (a: Target, b: Target) =>
  a.kind === "chat"
    ? b.kind === "chat"
    : b.kind === "app" &&
      a.key === b.key &&
      a.installId === b.installId &&
      a.revision === b.revision
export function target(tab: PluginTab): Target | null {
  return tab.kind === "app" && tab.installId && tab.frameRevision
    ? {
        kind: "app",
        key: tab.key,
        installId: tab.installId,
        revision: tab.frameRevision,
      }
    : null
}
export function currentTab(t: Target, tabs: PluginTab[]) {
  return t.kind === "app"
    ? tabs.find(
        (tab) =>
          tab.key === t.key &&
          tab.kind === "app" &&
          tab.installId === t.installId &&
          tab.frameRevision === t.revision,
      )
    : undefined
}
export function space(d: Desk, t: Target) {
  return (
    d.items.length < 8 &&
    d.items.filter((w) => same(w.target, t)).length <
      (t.kind === "chat" ? 1 : 3)
  )
}
export function create(t: Target, index: number): Item {
  const shift = (index % 5) * 0.045
  return {
    id: `desk:${clientId()}`,
    target: t,
    placement: "free",
    beforeMax: "free",
    free: { x: 0.07 + shift, y: 0.06 + shift, width: 0.68, height: 0.72 },
    minimized: false,
    phase: t.kind === "chat" ? "ready" : "queued",
    dirty: false,
    title: "",
    epoch: 0,
    search: "",
    launch: null,
  }
}
export function normalize(r: Rect, b: Bounds): Rect {
  const c = clamp(r, b)
  return {
    x: c.x / b.width,
    y: c.y / b.height,
    width: c.width / b.width,
    height: c.height / b.height,
  }
}
export function clamp(r: Rect, b: Bounds): Rect {
  const width = Math.min(b.width, Math.max(320, r.width)),
    height = Math.min(b.height, Math.max(220, r.height))
  return {
    width,
    height,
    x: Math.max(0, Math.min(r.x, b.width - width)),
    y: Math.max(0, Math.min(r.y, b.height - height)),
  }
}
export function rectangle(w: Item, b: Bounds): Rect {
  const { width, height } = b
  const p = w.placement
  if (p === "free")
    return clamp(
      {
        x: w.free.x * width,
        y: w.free.y * height,
        width: w.free.width * width,
        height: w.free.height * height,
      },
      b,
    )
  if (p === "maximized") return { x: 0, y: 0, width, height }
  return clamp(
    {
      x: ["right", "ne", "se"].includes(p) ? width / 2 : 0,
      y: ["sw", "se"].includes(p) ? height / 2 : 0,
      width: width / 2,
      height: p.length === 2 ? height / 2 : height,
    },
    b,
  )
}
export function fits(p: Placement, b: Bounds) {
  return (
    p === "free" ||
    p === "maximized" ||
    (b.width >= 640 && (p.length !== 2 || b.height >= 440))
  )
}
export function placed(w: Item, p: Placement): Partial<Item> {
  return {
    placement: p,
    beforeMax:
      p === "maximized" && w.placement !== "maximized"
        ? w.placement
        : w.beforeMax,
  }
}
export function snapAt(x: number, y: number, b: Bounds): Placement | null {
  const l = x < 20,
    r = x > b.width - 20,
    top = y < 20,
    bottom = y > b.height - 20
  const p = l
    ? top
      ? "nw"
      : bottom
        ? "sw"
        : "left"
    : r
      ? top
        ? "ne"
        : bottom
          ? "se"
          : "right"
      : top
        ? "maximized"
        : null
  return p && fits(p, b) ? p : null
}
// Preserve creation order in items. Focus changes only affect the CSS stack.
export function patch(d: Desk, id: Id, changes: Partial<Item>): Desk {
  return {
    ...d,
    items: d.items.map((w) => (w.id === id ? { ...w, ...changes } : w)),
  }
}
export function focus(d: Desk, id: Id): Desk {
  if (!d.items.some((w) => w.id === id)) return d
  return {
    ...patch(d, id, { minimized: false }),
    order: [...d.order.filter((i) => i !== id), id],
    focus: id,
  }
}
export function dismiss(d: Desk, id: Id, close: boolean): Desk {
  const next = close
    ? {
        ...d,
        items: d.items.filter((w) => w.id !== id),
        order: d.order.filter((i) => i !== id),
      }
    : patch(d, id, { minimized: true })
  if (next.focus === id)
    next.focus =
      [...next.order]
        .reverse()
        .find((i) => next.items.some((w) => w.id === i && !w.minimized)) ?? null
  return next
}
export function schedule(d: Desk): Desk {
  let available = 2 - d.items.filter((w) => w.phase === "opening").length
  if (available <= 0) return d
  for (const id of [...d.order].reverse()) {
    const w = d.items.find((w) => w.id === id)
    if (!available) break
    if (w?.phase === "queued" && !w.minimized) {
      available--
      d = patch(d, id, { phase: "opening" })
    }
  }
  return d
}
const validKey = /^[a-z0-9][a-z0-9-]{1,62}:[a-z0-9][a-z0-9_-]{0,63}$/
const validId = /^desk:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const plain = (v: unknown, keys: string[]) =>
  !!v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k))
const token = (s: unknown) =>
  typeof s === "string" && /^[a-zA-Z0-9._:-]{1,160}$/.test(s)
function validTarget(t: Target) {
  return (
    (plain(t, ["kind"]) && t.kind === "chat") ||
    (plain(t, ["kind", "key", "installId", "revision"]) &&
      t.kind === "app" &&
      typeof t.key === "string" &&
      validKey.test(t.key) &&
      token(t.installId) &&
      token(t.revision))
  )
}
export const journal = (account: string) => `ob-desk:v1:${account}`
export const pinsKey = (account: string) => `ob-desk-pins:v1:${account}`
export function pinsFrom(raw: string | null): string[] {
  if (!raw || raw.length > 8192) return []
  try {
    const list = JSON.parse(raw)
    if (Array.isArray(list))
      return Array.from(
        new Set<string>(
          list.filter((v) => typeof v === "string" && validKey.test(v)),
        ),
      ).slice(0, 24)
  } catch {}
  return []
}
// Never serialize a launch, iframe URL, user-provided title, grant or dirty document.
// Context-bearing windows are restored under a fresh identity so their private
// checkpoints cannot be accidentally consumed by the default document.
export function snapshot(d: Desk) {
  const items = d.items.map(
    ({
      id,
      target,
      free,
      placement,
      beforeMax,
      minimized,
      search,
      launch,
      contextual,
    }) => {
      const thread =
        target.kind === "chat"
          ? new URLSearchParams(search).get("thread")
          : null
      return {
        id,
        target,
        free,
        placement,
        beforeMax,
        minimized,
        thread: thread && THREAD_ID_SHAPE.test(thread) ? thread : null,
        contextual: !!launch || !!contextual,
      }
    },
  )
  return JSON.stringify({ version: 1, items, order: d.order, focus: d.focus })
}
export function restore(raw: string | null): Desk {
  if (!raw) return empty
  if (raw.length > 32768) throw Error("oversize")
  const data = JSON.parse(raw)
  if (
    !plain(data, ["version", "items", "order", "focus"]) ||
    data.version !== 1 ||
    !Array.isArray(data.items) ||
    data.items.length > 8 ||
    !Array.isArray(data.order) ||
    data.order.length > 8
  )
    throw Error("invalid layout")
  const d: Desk = { items: [], order: [], focus: null }
  const ids = new Map<string, Id>()
  for (const w of data.items) {
    if (
      !plain(w, [
        "id",
        "target",
        "free",
        "placement",
        "beforeMax",
        "minimized",
        "thread",
        "contextual",
      ]) ||
      typeof w.id !== "string" ||
      !validId.test(w.id) ||
      data.items.filter((x: Item) => x?.id === w.id).length !== 1 ||
      !validTarget(w.target) ||
      !space(d, w.target) ||
      typeof w.minimized !== "boolean" ||
      typeof w.contextual !== "boolean" ||
      !placements.includes(w.placement) ||
      !placements.includes(w.beforeMax) ||
      w.beforeMax === "maximized" ||
      !plain(w.free, ["x", "y", "width", "height"]) ||
      !Object.values(w.free).every(
        (v) => typeof v === "number" && v >= 0 && v <= 1,
      ) ||
      !w.free.width ||
      !w.free.height ||
      !(
        w.thread === null ||
        (w.target.kind === "chat" &&
          typeof w.thread === "string" &&
          THREAD_ID_SHAPE.test(w.thread))
      )
    )
      continue
    const item = create(w.target, d.items.length)
    if (!w.contextual) item.id = w.id
    ids.set(w.id, item.id)
    d.items.push({
      ...item,
      free: w.free,
      placement: w.placement,
      beforeMax: w.beforeMax,
      minimized: w.minimized,
      phase: "parked",
      search: w.thread ? `?${new URLSearchParams({ thread: w.thread })}` : "",
    })
  }
  d.order = [
    ...new Set([
      ...data.order.map((id: string) => ids.get(id)).filter(Boolean),
      ...ids.values(),
    ]),
  ] as Id[]
  d.focus =
    [...d.order]
      .reverse()
      .find((id) => d.items.some((w) => w.id === id && !w.minimized)) ?? null
  return d
}

// Cover is determined in the work area, even when two snapped windows together
// cover a third. Each slice between adjacent horizontal edges has constant cover.
export function shownWindows(d: Desk, b: Bounds, mobile: boolean) {
  const visible = new Set<Id>()
  const higher: Rect[] = []
  for (const id of [...d.order].reverse()) {
    const w = d.items.find((win) => win.id === id)
    if (!w || w.minimized) continue
    if (mobile) {
      if (id === d.focus) visible.add(id)
      continue
    }
    const r = rectangle(w, b)
    const edges = [
      r.y,
      ...higher
        .flatMap((o) => [o.y, o.y + o.height])
        .filter((y) => y > r.y && y < r.y + r.height),
    ]
    const exposed = edges.some((y) => {
      let x = r.x
      for (const o of higher) {
        if (o.x > x) break
        if (o.y <= y && y < o.y + o.height) x = Math.max(x, o.x + o.width)
      }
      return x < r.x + r.width
    })
    if (exposed) visible.add(id)
    higher.push(r)
    higher.sort((a, b) => a.x - b.x)
  }
  return visible
}
