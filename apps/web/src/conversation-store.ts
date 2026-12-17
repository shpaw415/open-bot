import type { SyncReply, SyncRequest } from "../../../packages/message-sync"
import type { ChatMessage, StreamEvent } from "./chat-view"
import type { CachedMessages } from "./message-cache"
import {
  MESSAGE_PAGE_SIZE,
  type MessagePage,
  type MessagePageMeta,
  messagePageUrl,
  parseMessagePage,
} from "./message-page"

type Paint = (page: MessagePage) => void
type Pending = {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type SyncState = {
  promise: Promise<void>
  listeners: Set<() => Promise<void>>
  replay: StreamEvent[]
  abort: AbortController
}

export class ConversationStore {
  private worker: Worker | null = null
  private ready: Promise<void> | null = null
  private failed = false
  private sequence = 0
  private epoch = 0
  private pending = new Map<number, Pending>()
  private cache = new Map<string, CachedMessages>()
  private syncing = new Map<string, SyncState>()
  private eventQueue = new Map<string, StreamEvent[]>()
  private eventTimer: ReturnType<typeof setTimeout> | undefined
  private eventFlush = Promise.resolve()
  private deleted = new Set<string>()
  private revisions = new Map<string, number>()

  constructor(
    readonly identity: string,
    private options: { worker?: () => Worker; fetch?: typeof fetch } = {},
  ) {}

  private fetch(input: string, init?: RequestInit) {
    return (this.options.fetch ?? fetch)(input, init)
  }

  peek(session: string) {
    return this.cache.get(session)
  }

  paint(
    session: string,
    messages: ChatMessage[],
    page: MessagePageMeta,
    payload = "",
  ) {
    this.cache.delete(session)
    this.cache.set(session, { messages, page, payload })
    while (this.cache.size > 10)
      this.cache.delete(this.cache.keys().next().value as string)
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    const worker = this.worker
    if (!worker) return Promise.reject(new Error("message database closed"))
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.failed = true
        reject(new Error("message database timed out"))
        this.stopWorker()
      }, 15_000)
      this.pending.set(id, { resolve, reject, timer })
      try {
        worker.postMessage({ id, method, args })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  private open(): Promise<void> {
    if (this.failed) return Promise.reject(new Error("message database unavailable"))
    if (!this.ready) {
      const epoch = this.epoch
      this.ready = (async () => {
        this.worker =
          this.options.worker?.() ??
          new Worker("/message-db/v1/worker.js", { type: "module" })
        this.worker.onmessage = ({ data }) => {
          const item = this.pending.get(data.id)
          if (!item) return
          this.pending.delete(data.id)
          clearTimeout(item.timer)
          if (data.error) {
            this.failed = true
            item.reject(new Error(data.error))
            this.stopWorker()
          } else item.resolve(data.value)
        }
        this.worker.onerror = () => {
          this.failed = true
          this.stopWorker()
        }
        await this.call("open", this.identity)
      })().catch((error) => {
        if (epoch === this.epoch) {
          this.failed = true
          this.stopWorker()
          console.warn("Conversation SQLite unavailable; using network pages.", error)
        }
        throw error
      })
    }
    return this.ready
  }

  private stopWorker() {
    this.worker?.terminate()
    this.worker = null
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(new Error("message database closed"))
    }
    this.pending.clear()
  }

  dispose() {
    this.epoch++
    for (const state of this.syncing.values()) state.abort.abort()
    this.syncing.clear()
    this.eventQueue.clear()
    clearTimeout(this.eventTimer)
    this.eventTimer = undefined
    this.stopWorker()
    this.ready = null
    this.cache.clear()
  }

  async read(
    session: string,
    limit = MESSAGE_PAGE_SIZE,
    before?: string,
  ): Promise<MessagePage | null> {
    if (this.deleted.has(session)) return null
    const epoch = this.epoch
    try {
      await this.open()
      await this.flushEvents()
      if (epoch !== this.epoch) return null
      return await this.call("page", session, limit, before)
    } catch {
      return null
    }
  }

  private async fallback(
    session: string,
    limit: number,
    before?: string,
  ): Promise<MessagePage> {
    const response = await this.fetch(messagePageUrl(session, limit, before), {
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`message load failed (${response.status})`)
    return parseMessagePage(await response.json())
  }

  async refresh(
    session: string,
    limit: number | (() => number),
    paint: Paint,
  ): Promise<void> {
    const epoch = this.epoch
    const size = () => (typeof limit === "number" ? limit : limit())
    let delivered = false
    const publish = async (force = false) => {
      const revision = this.revisions.get(session)
      let page = await this.read(session, size())
      if (!page || epoch !== this.epoch || this.deleted.has(session)) return
      if (revision !== this.revisions.get(session)) {
        if (!force) return
        // While tokens stream every ~20-50ms, revision advances on every chunk.
        // Do one fresh read and paint anyway so a newly opened thread or
        // council member never stays blank for the entire streaming turn.
        const latest = await this.read(session, size())
        if (epoch !== this.epoch || this.deleted.has(session)) return
        if (latest) page = latest
      }
      paint(page)
      delivered = true
    }
    // A local page can be an obsolete tail. Publish after the first server
    // batch (not after all backfill), or recover the cache on failure.
    await this.open().catch(() => {})
    if (epoch !== this.epoch || this.deleted.has(session)) return
    if (this.failed) {
      const page = await this.fallback(session, size())
      if (epoch === this.epoch && !this.deleted.has(session)) paint(page)
      return
    }
    let state = this.syncing.get(session)
    if (!state) {
      const listeners = new Set<() => Promise<void>>()
      const created: SyncState = {
        listeners,
        replay: [],
        abort: new AbortController(),
        promise: Promise.resolve(),
      }
      state = created
      this.syncing.set(session, state)
      created.promise = this.sync(session, created, epoch).finally(() => {
        if (this.syncing.get(session) === created) this.syncing.delete(session)
      })
    }
    const onBatch = () => publish(false)
    state.listeners.add(onBatch)
    try {
      await state.promise
    } catch (error) {
      if (!delivered) await publish(true)
      throw error
    } finally {
      state.listeners.delete(onBatch)
    }
    // Late subscribers or continuously streaming threads may not have painted yet.
    if (!delivered) await publish(true)
  }

  private async sync(session: string, state: SyncState, epoch: number) {
    let full = false
    let remaining: string[] = []
    let orderDigest = ""
    for (;;) {
      if (epoch !== this.epoch || this.deleted.has(session)) return
      state.replay = []
      await this.flushEvents()
      const wanted = remaining.splice(0, 1000)
      let request: SyncRequest = wanted.length
        ? { want: wanted, orderDigest, limit: 1000 }
        : await this.call<SyncRequest>("manifest", session, full)
      if (!wanted.length && !full && !request.digest) {
        full = true
        request = await this.call<SyncRequest>("manifest", session, true)
      }
      const response = await this.fetch(
        `/api/opencode/session/${encodeURIComponent(session)}/message/sync`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
          signal: AbortSignal.any([
            state.abort.signal,
            AbortSignal.timeout(45_000),
          ]),
        },
      )
      if (epoch !== this.epoch || this.deleted.has(session)) return
      if (!response.ok) {
        if (response.status === 404 || response.status === 410) await this.remove(session)
        throw new Error(`message sync failed (${response.status})`)
      }
      const reply = (await response.json()) as SyncReply
      if (epoch !== this.epoch || this.deleted.has(session)) return
      if (!reply || typeof reply.digest !== "string")
        throw new Error("invalid message sync response")
      if (reply.needsManifest) {
        full = true
        continue
      }
      if (reply.orderDigest) orderDigest = reply.orderDigest
      remaining.push(...(reply.remaining ?? []))
      await this.call("apply", session, reply)
      // Replaying absolute info/part updates is idempotent. A response
      // started before a live event must never roll the streamed text back.
      if (state.replay.length) await this.call("events", session, state.replay)
      await Promise.all([...state.listeners].map((listener) => listener()))
      if (remaining.length) continue
      if (reply.unchanged) return
      const local = await this.call<SyncRequest>("manifest", session, false)
      if (local.digest === reply.digest || state.replay.length) return
      // A final cheap digest check catches changes made during a multi-batch
      // backfill. The large known-version manifest is sent only on mismatch.
      full = false
    }
  }

  async older(session: string, before: string): Promise<MessagePage> {
    const page = await this.read(session, MESSAGE_PAGE_SIZE, before)
    if (page) return page
    // Wait only until this page lands, not for the entire history to finish.
    // This also avoids an overlapping HTTP page download during backfill.
    const state = this.syncing.get(session)
    if (state) return new Promise<MessagePage>((resolve, reject) => {
      let settled = false
      const fail = (error: unknown) => {
        state.listeners.delete(check)
        if (!settled) {
          settled = true
          reject(error)
        }
      }
      const check = async () => {
        const ready = await this.read(session, MESSAGE_PAGE_SIZE, before)
        if (ready && !settled) {
          settled = true
          state.listeners.delete(check)
          resolve(ready)
        }
      }
      state.listeners.add(check)
      void check()
      void state.promise.then(async () => {
        await check()
        if (!settled) {
          this.fallback(session, MESSAGE_PAGE_SIZE, before).then((fallbackPage) => {
            if (!settled) {
              settled = true
              state.listeners.delete(check)
              resolve(fallbackPage)
            }
          }, fail)
        }
      }, fail)
    })
    return this.fallback(session, MESSAGE_PAGE_SIZE, before)
  }

  event(event: StreamEvent) {
    const props = event.properties as {
      sessionID?: string
      info?: { id?: string; sessionID?: string }
      part?: { sessionID?: string }
    } | undefined
    const session = props?.sessionID ?? props?.info?.sessionID ??
      props?.part?.sessionID ??
      (event.type === "session.deleted" ? props?.info?.id : undefined)
    if (typeof session !== "string" || !session) return
    if (event.type === "session.deleted") {
      void this.remove(session)
      return
    }
    if (!event.type?.startsWith("message.") || this.deleted.has(session)) return
    this.revisions.set(session, (this.revisions.get(session) ?? 0) + 1)
    this.syncing.get(session)?.replay.push(event)
    // Do not retain an obsolete in-memory snapshot for an unopened thread.
    this.cache.delete(session)
    const events = this.eventQueue.get(session) ?? []
    events.push(event)
    this.eventQueue.set(session, events)
    if (!this.eventTimer) this.eventTimer = setTimeout(() => void this.flushEvents(), 80)
  }

  private flushEvents(): Promise<void> {
    clearTimeout(this.eventTimer)
    this.eventTimer = undefined
    const queue = this.eventQueue
    this.eventQueue = new Map()
    const epoch = this.epoch
    this.eventFlush = this.eventFlush.then(async () => {
      if (!queue.size || epoch !== this.epoch) return
      try {
        await this.open()
        for (const [session, events] of queue) {
          if (epoch === this.epoch && !this.deleted.has(session))
            await this.call("events", session, events)
        }
      } catch { /* Network synchronization remains the recovery path. */ }
    })
    return this.eventFlush
  }

  async remove(session: string) {
    this.deleted.add(session)
    this.cache.delete(session)
    this.eventQueue.delete(session)
    this.syncing.get(session)?.abort.abort()
    try {
      await this.open()
      await this.call("remove", session)
    } catch { /* cache only */ }
  }
}

let active: ConversationStore | null = null
export function activateConversations(store: ConversationStore | null) {
  active = store
}
export function deactivateConversations(store: ConversationStore) {
  if (active === store) active = null
}
export function persistConversationEvent(event: StreamEvent) {
  active?.event(event)
}
