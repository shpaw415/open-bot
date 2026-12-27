import { EMBED_SLOTS, type EmbedSlot, pluginPathOk } from "@open-bot/plugin-kit"

export const EMBED_LAYOUT_SETTING_PREFIX = "plugin_embed_layout:"
export const EMBED_LAYOUT_MAX_BYTES = 16_384
export const EMBED_HOME_MAX = 6
export const EMBED_DOCK_MAX = 6
export const EMBED_CHAT_GLOBAL_MAX = 4
export const EMBED_CHAT_THREAD_MAX = 4
export const EMBED_CHAT_THREAD_TOTAL_MAX = 20

export type EmbedCardWidth = "half" | "full"
export type EmbedCardHeight = "compact" | "medium" | "tall"
export type DockEdge = "bottom" | "right"

export type EmbedEntry = {
  id: string
  slot: EmbedSlot
  tabKey: string
  path?: string
  threadId?: string
  size?: EmbedCardWidth
  height?: EmbedCardHeight
  collapsed?: boolean
}

export type EmbedLayout = {
  v: 1
  dockEdge: DockEdge
  dockSize: EmbedCardHeight
  entries: EmbedEntry[]
}

export type StoredEmbedLayout = {
  layout: EmbedLayout
  revision: number
}

const ENTRY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const TAB_KEY_RE = /^[a-z0-9][a-z0-9-]{1,62}:[a-z0-9][a-z0-9_-]{0,63}$/
const THREAD_ID_RE = /^[A-Za-z0-9_.:#@-]{1,200}$/
const LAYOUT_KEYS = new Set(["v", "dockEdge", "dockSize", "entries"])
const ENTRY_KEYS = new Set([
  "id",
  "slot",
  "tabKey",
  "path",
  "threadId",
  "size",
  "height",
  "collapsed",
])
const SIZES = new Set<string>(["half", "full"])
const HEIGHTS = new Set<string>(["compact", "medium", "tall"])
const DOCK_EDGES = new Set<string>(["bottom", "right"])
const SLOTS = new Set<string>(EMBED_SLOTS)

const RESERVED_EMBED_PARAMS = new Set([
  "lang",
  "obplugin",
  "obtab",
  "obaction",
  "obthread",
  "obtitle",
  "obpersona",
  "obtheme",
  "obshare",
  "obparams",
  "obembed",
  "obfolder",
  "obfolderid",
  "obproject",
  "obprojectid",
  "obprojectname",
  "obprojectslug",
  "obprojectinherited",
  "obsurface",
  "obslot",
  "obtoken",
  "tabcontextid",
])

export function defaultEmbedLayout(): EmbedLayout {
  return {
    v: 1,
    dockEdge: "bottom",
    dockSize: "medium",
    entries: [],
  }
}

export function embedLayoutSettingKey(userId: string): string {
  return `${EMBED_LAYOUT_SETTING_PREFIX}${userId}`
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

export function hasReservedEmbedParams(path: string): boolean {
  const q = path.indexOf("?")
  if (q === -1) return false
  const query = path.slice(q + 1).split("#", 1)[0] ?? ""
  const params = new URLSearchParams(query)
  for (const key of params.keys()) {
    if (RESERVED_EMBED_PARAMS.has(key.toLowerCase())) return true
  }
  return false
}

export function validateEmbedLayout(
  input: unknown,
): { ok: true; layout: EmbedLayout } | { ok: false; error: string } {
  if (!isPlainObject(input)) return { ok: false, error: "layout must be an object" }
  for (const key of Object.keys(input)) {
    if (!LAYOUT_KEYS.has(key)) {
      return { ok: false, error: `unknown layout field: ${key}` }
    }
  }
  if (input.v !== 1) return { ok: false, error: "layout.v must be 1" }
  const dockEdge = input.dockEdge ?? "bottom"
  if (typeof dockEdge !== "string" || !DOCK_EDGES.has(dockEdge)) {
    return { ok: false, error: "layout.dockEdge must be bottom or right" }
  }
  const dockSize = input.dockSize ?? "medium"
  if (typeof dockSize !== "string" || !HEIGHTS.has(dockSize)) {
    return { ok: false, error: "layout.dockSize must be compact, medium, or tall" }
  }
  if (!Array.isArray(input.entries)) {
    return { ok: false, error: "layout.entries must be an array" }
  }
  const maxTotal =
    EMBED_HOME_MAX + EMBED_DOCK_MAX + EMBED_CHAT_GLOBAL_MAX + EMBED_CHAT_THREAD_TOTAL_MAX
  if (input.entries.length > maxTotal) {
    return { ok: false, error: `too many entries (max ${maxTotal})` }
  }

  const seenIds = new Set<string>()
  const seenKeys = new Set<string>()
  let homeCount = 0
  let dockCount = 0
  let chatGlobalCount = 0
  let chatThreadTotal = 0
  const chatPerThread = new Map<string, number>()
  const entries: EmbedEntry[] = []

  for (let i = 0; i < input.entries.length; i++) {
    const raw = input.entries[i]
    if (!isPlainObject(raw)) {
      return { ok: false, error: `entries[${i}] must be an object` }
    }
    for (const key of Object.keys(raw)) {
      if (!ENTRY_KEYS.has(key)) {
        return { ok: false, error: `entries[${i}] unknown field: ${key}` }
      }
    }
    const { id, slot, tabKey, path, threadId, size, height, collapsed } = raw
    if (typeof id !== "string" || !ENTRY_ID_RE.test(id)) {
      return { ok: false, error: `entries[${i}].id is invalid` }
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `entries[${i}].id is duplicated` }
    }
    seenIds.add(id)

    if (typeof slot !== "string" || !SLOTS.has(slot)) {
      return { ok: false, error: `entries[${i}].slot is invalid` }
    }
    if (typeof tabKey !== "string" || !TAB_KEY_RE.test(tabKey)) {
      return { ok: false, error: `entries[${i}].tabKey is invalid` }
    }
    if (path !== undefined) {
      if (typeof path !== "string" || !pluginPathOk(path) || path.includes("#")) {
        return { ok: false, error: `entries[${i}].path is invalid` }
      }
      if (hasReservedEmbedParams(path)) {
        return { ok: false, error: `entries[${i}].path contains reserved parameters` }
      }
    }
    if (threadId !== undefined) {
      if (slot !== "chat") {
        return { ok: false, error: `entries[${i}].threadId is only allowed on chat slot` }
      }
      if (typeof threadId !== "string" || !THREAD_ID_RE.test(threadId)) {
        return { ok: false, error: `entries[${i}].threadId is invalid` }
      }
    }
    if (size !== undefined && (typeof size !== "string" || !SIZES.has(size))) {
      return { ok: false, error: `entries[${i}].size is invalid` }
    }
    if (height !== undefined && (typeof height !== "string" || !HEIGHTS.has(height))) {
      return { ok: false, error: `entries[${i}].height is invalid` }
    }
    if (collapsed !== undefined && typeof collapsed !== "boolean") {
      return { ok: false, error: `entries[${i}].collapsed must be a boolean` }
    }

    const dedupeKey = `${slot}:${tabKey}:${threadId ?? ""}`
    if (seenKeys.has(dedupeKey)) {
      return { ok: false, error: `entries[${i}] duplicates an existing placement` }
    }
    seenKeys.add(dedupeKey)

    if (slot === "home") {
      homeCount++
      if (homeCount > EMBED_HOME_MAX) {
        return { ok: false, error: `home slot limit exceeded (max ${EMBED_HOME_MAX})` }
      }
    } else if (slot === "dock") {
      dockCount++
      if (dockCount > EMBED_DOCK_MAX) {
        return { ok: false, error: `dock slot limit exceeded (max ${EMBED_DOCK_MAX})` }
      }
    } else if (slot === "chat") {
      if (!threadId) {
        chatGlobalCount++
        if (chatGlobalCount > EMBED_CHAT_GLOBAL_MAX) {
          return {
            ok: false,
            error: `chat global slot limit exceeded (max ${EMBED_CHAT_GLOBAL_MAX})`,
          }
        }
      } else {
        chatThreadTotal++
        if (chatThreadTotal > EMBED_CHAT_THREAD_TOTAL_MAX) {
          return {
            ok: false,
            error: `chat thread pins limit exceeded (max ${EMBED_CHAT_THREAD_TOTAL_MAX})`,
          }
        }
        const nextThreadCount = (chatPerThread.get(threadId) ?? 0) + 1
        if (nextThreadCount > EMBED_CHAT_THREAD_MAX) {
          return {
            ok: false,
            error: `chat pins per thread limit exceeded (max ${EMBED_CHAT_THREAD_MAX})`,
          }
        }
        chatPerThread.set(threadId, nextThreadCount)
      }
    }

    const entry: EmbedEntry = {
      id,
      slot: slot as EmbedSlot,
      tabKey,
      ...(path !== undefined ? { path } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(size !== undefined ? { size: size as EmbedCardWidth } : {}),
      ...(height !== undefined ? { height: height as EmbedCardHeight } : {}),
      ...(collapsed !== undefined ? { collapsed } : {}),
    }
    entries.push(entry)
  }

  const layout: EmbedLayout = {
    v: 1,
    dockEdge: dockEdge as DockEdge,
    dockSize: dockSize as EmbedCardHeight,
    entries,
  }
  const bytes = Buffer.byteLength(JSON.stringify(layout), "utf8")
  if (bytes > EMBED_LAYOUT_MAX_BYTES) {
    return {
      ok: false,
      error: `layout exceeds ${EMBED_LAYOUT_MAX_BYTES} bytes`,
    }
  }
  return { ok: true, layout }
}

export function parseStoredEmbedLayout(raw: string | null): StoredEmbedLayout {
  if (!raw) return { layout: defaultEmbedLayout(), revision: 0 }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (isPlainObject(parsed)) {
      const rev =
        typeof parsed.revision === "number" &&
        Number.isSafeInteger(parsed.revision) &&
        parsed.revision >= 0
          ? parsed.revision
          : 0
      const checked = validateEmbedLayout(parsed.layout)
      if (checked.ok) return { layout: checked.layout, revision: rev }
    }
  } catch {
    // Fall back to empty default if corrupt.
  }
  return { layout: defaultEmbedLayout(), revision: 0 }
}

const writeWindows = new Map<string, { end: number; count: number }>()

export function allowEmbedLayoutWrite(userId: string, max = 60, windowMs = 60_000): boolean {
  const now = Date.now()
  const existing = writeWindows.get(userId)
  if (existing && existing.end > now) {
    existing.count += 1
    return existing.count <= max
  }
  if (writeWindows.size >= 4096) {
    for (const [k, w] of writeWindows) {
      if (w.end <= now) writeWindows.delete(k)
    }
    if (writeWindows.size >= 4096) return false
  }
  writeWindows.set(userId, { end: now + windowMs, count: 1 })
  return true
}

export function resetEmbedLayoutRateLimitsForTest(): void {
  writeWindows.clear()
}
