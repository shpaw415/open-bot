export type DesktopWindowId = `desk:${string}`
export type WindowId = 1 | 2 | DesktopWindowId
type Binding = {
  identity: string
  pluginId: string
  installId?: string
  thread: string | null
  windowId?: WindowId
  desktop?: { revision: string; tab: string }
}

export type StorageMessage = {
  type?: string
  key?: unknown
  value?: unknown
  scope?: unknown
  thread?: unknown
}

export class PluginStorageError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

const MAX_VALUE = 64 * 1024
const MAX_BUCKET = 256 * 1024
const MAX_KEYS = 256
const encoder = new TextEncoder()
const bytes = (raw: string) => encoder.encode(raw).length

function invalid(message: string): never {
  throw new PluginStorageError("storage_invalid", message)
}

function full(): never {
  throw new PluginStorageError("storage_quota", "Plugin storage quota exceeded")
}

// postMessage accepts more than JSON. Bound expansion before stringify: even
// a small structured clone can contain an exponentially repeated subtree.
export function validateValue(value: unknown) {
  let remaining = MAX_VALUE
  const ancestors = new Set<object>()
  function visit(node: unknown, depth: number) {
    if (--remaining < 0) full()
    if (typeof node === "string") {
      remaining -= node.length
      if (remaining < 0) full()
      return
    }
    if (node === null || typeof node === "boolean" || Number.isFinite(node)) return
    if (typeof node !== "object" || depth >= 32 || ancestors.has(node))
      invalid("Expected a JSON value with at most 32 levels")
    ancestors.add(node)
    if (Array.isArray(node)) {
      if (node.length > remaining) full()
      if (Object.keys(node).length !== node.length) invalid("Invalid JSON array")
      for (const child of node) visit(child, depth + 1)
    } else {
      const proto = Object.getPrototypeOf(node)
      if (proto !== Object.prototype && proto !== null) invalid("Expected a JSON object")
      for (const key in node) {
        if (!Object.hasOwn(node, key)) continue
        remaining -= key.length
        visit((node as Record<string, unknown>)[key], depth + 1)
      }
    }
    ancestors.delete(node)
  }
  visit(value, 0)
  if (bytes(JSON.stringify(value)) > MAX_VALUE) full()
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">

export function pluginStorage(
  binding: Binding,
  { type, key, value, scope = "user", thread }: StorageMessage,
  browser: { localStorage: Store; sessionStorage: Store } = window,
): unknown {
  const { identity, pluginId, installId } = binding
  if (!identity || !pluginId || !installId)
    throw new PluginStorageError("storage_unavailable", "Missing plugin installation")
  if (scope !== "user" && scope !== "thread" && scope !== "session" && scope !== "window")
    invalid("Unknown storage scope")
  if (scope === "thread" && (!binding.thread || binding.thread !== thread))
    throw new PluginStorageError("storage_thread", "No matching conversation")

  // One atomic setItem per mutation. All threads share the persistent budget;
  // all logical windows share the tab's session budget.
  const desktop = binding.desktop
  if (desktop && (!desktop.revision || !desktop.tab ||
      typeof binding.windowId !== "string" || !binding.windowId.startsWith("desk:")))
    throw new PluginStorageError("storage_unavailable", "Missing desktop binding")
  const bucket = desktop && scope === "window"
    ? desktopPartition(identity, binding.windowId as DesktopWindowId,
        ["storage", pluginId, installId, desktop.revision, desktop.tab])
    : `ob-plugin-storage:${JSON.stringify([identity, pluginId, installId])}`
  const partition = scope === "thread" ? binding.thread : scope === "window" ? binding.windowId ?? 1 : null
  const prefix = JSON.stringify([scope, partition]) + ":"
  try {
    const store = scope === "user" || scope === "thread" ? browser.localStorage : browser.sessionStorage
    const raw = store.getItem(bucket)
    if (raw !== null && bytes(raw) > MAX_BUCKET) full()
    const entries: Record<string, unknown> = raw === null ? {} : JSON.parse(raw)
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) invalid("Invalid storage data")
    if (type === "storage-keys")
      return Object.keys(entries).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)).sort()
    if (typeof key !== "string" || !key.trim() || key.length > 128) invalid("Invalid storage key")
    const name = prefix + key
    if (type === "storage-get") return Object.hasOwn(entries, name) ? entries[name] : null
    if (type === "storage-remove") delete entries[name]
    else if (type === "storage-set") {
      validateValue(value)
      entries[name] = value
    } else invalid("Unknown storage operation")
    const count = Object.keys(entries).length
    if (!count) return store.removeItem(bucket)
    const next = JSON.stringify(entries)
    if (count > MAX_KEYS || bytes(next) > MAX_BUCKET) full()
    store.setItem(bucket, next)
  } catch (error) {
    if (error instanceof PluginStorageError) throw error
    if (error instanceof SyntaxError) invalid("Invalid storage data")
    if (error instanceof Error && error.name === "QuotaExceededError") full()
    throw new PluginStorageError("storage_unavailable", "Browser storage unavailable")
  }
}

const DESKTOP_PREFIX = "ob-desk-data:v1:"

export function desktopPartition(account: string, id: DesktopWindowId, scope: string[]) {
  return DESKTOP_PREFIX + JSON.stringify([account, id, ...scope])
}

/** Only the host can remove a complete partition. No prefix matching on user IDs. */
export function clearDesktopStorage(account: string, windowId?: DesktopWindowId) {
  removePartitions(account, id => !windowId || id === windowId)
}

/** Call only after a complete, authoritative catalog and layout load. */
export function sweepDesktopStorage(account: string, keep: ReadonlySet<string>) {
  removePartitions(account, id => !keep.has(id))
}

function removePartitions(account: string, shouldRemove: (id: string) => boolean) {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (!key?.startsWith(DESKTOP_PREFIX)) continue
      let tuple: unknown
      try { tuple = JSON.parse(key.slice(DESKTOP_PREFIX.length)) } catch { continue }
      if (Array.isArray(tuple) && tuple[0] === account && shouldRemove(tuple[1]))
        sessionStorage.removeItem(key)
    }
  } catch {
    // Session storage can be disabled. The old instance ID is never reallocated.
  }
}
