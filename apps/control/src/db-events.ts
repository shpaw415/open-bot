export type DbChangeNotice = {
  kind: "plugin" | "pack"
  key: string
  pluginId?: string
  packId?: string
  dbId?: string
  seq: number
  tables: string[]
  actor: string
  source?: string
  at: number
}

type Subscriber = (notice: DbChangeNotice) => void

const subscribers = new Map<string, Set<Subscriber>>()

export function publishDbChange(notice: DbChangeNotice): void {
  const set = subscribers.get(notice.key)
  if (!set || set.size === 0) return
  for (const listener of [...set]) {
    try {
      listener(notice)
    } catch {
      // One failing listener never disrupts others.
    }
  }
}

export function subscribeDbChanges(
  key: string,
  listener: Subscriber,
): () => void {
  let set = subscribers.get(key)
  if (!set) {
    set = new Set()
    subscribers.set(key, set)
  }
  set.add(listener)
  return () => {
    const current = subscribers.get(key)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) subscribers.delete(key)
  }
}

export function dbEventSubscriberCount(key?: string): number {
  if (key !== undefined) return subscribers.get(key)?.size ?? 0
  let total = 0
  for (const set of subscribers.values()) total += set.size
  return total
}

export function clearDbEventSubscribersForTests(): void {
  subscribers.clear()
}

export function parseTableFilter(raw: string | null): Set<string> | null {
  if (!raw) return null
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[a-z][a-z0-9_]{0,39}$/.test(s))
  return names.length > 0 ? new Set(names) : null
}

export function parseSourceTag(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 80) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(trimmed)) return undefined
  return trimmed
}

export function createDbEventsResponse(options: {
  req: Request
  key: string
  cursor: number
  binding?: string
  meta: Record<string, unknown>
  tables: Set<string> | null
  since: number | null
  excludeSource?: string
  check: () => void
  keepaliveMs?: number
}): Response {
  const encoder = new TextEncoder()
  const keepaliveMs = options.keepaliveMs ?? 25_000
  let closed = false
  let cleanup: (() => void) | null = null

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          )
        } catch {
          close()
        }
      }
      const comment = (text: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`: ${text}\n\n`))
        } catch {
          close()
        }
      }
      const close = () => {
        if (closed) return
        closed = true
        cleanup?.()
        cleanup = null
        try {
          controller.close()
        } catch {
          // already closed
        }
      }

      const unsub = subscribeDbChanges(options.key, (notice) => {
        if (closed) return
        try {
          options.check()
        } catch {
          send("revoked", { code: "db_access_revoked" })
          close()
          return
        }
        if (options.excludeSource && notice.source === options.excludeSource) {
          return
        }
        if (
          options.tables &&
          notice.tables.length > 0 &&
          !notice.tables.some((t) => options.tables?.has(t))
        ) {
          return
        }
        send("change", {
          ...options.meta,
          seq: notice.seq,
          tables: notice.tables,
          actor: notice.actor,
          ...(notice.source ? { source: notice.source } : {}),
          at: notice.at,
        })
      })

      const timer = setInterval(() => {
        if (closed) return
        try {
          options.check()
        } catch {
          send("revoked", { code: "db_access_revoked" })
          close()
          return
        }
        comment("keepalive")
      }, keepaliveMs)
      timer.unref?.()

      const onAbort = () => close()
      options.req.signal.addEventListener("abort", onAbort, { once: true })

      cleanup = () => {
        unsub()
        clearInterval(timer)
        options.req.signal.removeEventListener("abort", onAbort)
      }

      send("ready", {
        ...options.meta,
        cursor: options.cursor,
        ...(options.binding ? { binding: options.binding } : {}),
        ...(options.tables ? { tables: [...options.tables] } : {}),
      })

      if (options.since !== null && options.cursor > options.since) {
        send("change", {
          ...options.meta,
          seq: options.cursor,
          tables: [],
          actor: "catchup",
          catchUp: true,
          at: Date.now(),
        })
      }

      if (options.req.signal.aborted) close()
    },
    cancel() {
      closed = true
      cleanup?.()
      cleanup = null
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  })
}
