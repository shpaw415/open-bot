import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import type {
  ScreenOutcomeSync,
  SyncReply,
  SyncRequest,
} from "../../../packages/message-sync"
import { serveMessageSync, syncMessages } from "../../control/src/messages-sync"
import type { ChatMessage } from "./chat-view"
import { ConversationStore } from "./conversation-store"
import { MessageDatabase } from "./message-db-engine"

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function harness(count: number) {
  const sql = new Database(":memory:")
  let messages: ChatMessage[] = Array.from({ length: count }, (_, i) => ({
    info: { id: `m${i}`, role: i % 2 ? "assistant" : "user" },
    parts: [{ id: `p${i}`, messageID: `m${i}`, type: "text", text: `text ${i}` }],
  }))
  const requests: SyncRequest[] = []
  const replies: SyncReply[] = []
  const work = { statements: 0, digestRows: 0, queuedIdsSentToWorker: 0 }
  let fetchHook: (() => Promise<void>) | undefined
  let fail = false
  let serverOutcome: ScreenOutcomeSync | null | undefined = undefined
  const outcomeCalls: { method: string; url: string; body?: unknown }[] = []
  const makeStore = (sync?: (request: SyncRequest) => Promise<SyncReply>) => new ConversationStore("user-a", {
    worker: () => {
      const db = new MessageDatabase({ async query(query, args = []) {
        const rows = sql.query(query).values(...args)
        work.statements++
        if (query.startsWith("SELECT id,version FROM messages")) work.digestRows += rows.length
        return rows
      } })
      let chain = Promise.resolve()
      const worker = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        terminate() {},
        postMessage(input: { id: number; method: string; args: unknown[] }) {
          const data = structuredClone(input)
          if (data.method === "apply") work.queuedIdsSentToWorker += (data.args[1] as SyncReply).remaining?.length ?? 0
          chain = chain.then(async () => {
            try {
              const value = data.method === "open" ? await db.init() : await (db as any)[data.method](...data.args)
              worker.onmessage?.({ data: { id: data.id, value } })
            } catch (error) { worker.onmessage?.({ data: { id: data.id, error: String(error) } }) }
          })
        },
      }
      return worker as unknown as Worker
    },
    fetch: (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      if (url.startsWith("/api/desktop/screen/outcome")) {
        if (fail) return Response.json({ error: "network offline" }, { status: 502 })
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        outcomeCalls.push({ method, url, body })
        if (method === "PUT") {
          serverOutcome = { stamp: body.stamp, kind: body.kind }
          return Response.json({ sessionId: body.sessionId, outcome: serverOutcome })
        }
        if (method === "DELETE") {
          serverOutcome = null
          return Response.json({ sessionId: body.sessionId, outcome: null })
        }
        return Response.json({ sessionId: "s", outcome: serverOutcome ?? null })
      }
      if (fail) return Response.json({ error: "network offline" }, { status: 502 })
      const request = JSON.parse(String(init?.body)) as SyncRequest
      requests.push(request)
      const reply = sync ? await sync(request) : await syncMessages(structuredClone(messages), request, serverOutcome)
      await fetchHook?.()
      replies.push(reply)
      return Response.json(reply)
    }) as typeof fetch,
  })
  return { sql, makeStore, requests, replies, outcomeCalls, work,
    get messages() { return messages }, set messages(value) { messages = value },
    get serverOutcome() { return serverOutcome }, set serverOutcome(value) { serverOutcome = value },
    set hook(value: (() => Promise<void>) | undefined) { fetchHook = value }, set fail(value: boolean) { fail = value } }
}

test("backfill sends each body once and a reload waits for its tiny digest check", async () => {
  const h = harness(250)
  let store = h.makeStore()
  try {
    let firstCount = 0
    await store.refresh("s", 100, (page) => { if (!firstCount) firstCount = page.messages.length })
    expect(firstCount).toBe(100)
    expect((await store.read("s", 500))?.messages).toEqual(h.messages)
    expect(h.replies.flatMap((reply) => reply.updates ?? [])).toHaveLength(250)
    expect(h.requests.map((request) => request.known?.length)).toEqual([0, undefined])
    store.dispose()
    store = h.makeStore()
    const entered = gate()
    const release = gate()
    h.hook = async () => { entered.resolve(); await release.promise }
    let painted = false
    const refresh = store.refresh("s", 100, () => { painted = true })
    await entered.promise
    expect(painted).toBe(false)
    expect(h.requests.at(-1)?.known).toBeUndefined()
    release.resolve()
    await refresh
    expect(painted).toBe(true)
    expect(h.replies.at(-1)?.unchanged).toBe(true)
  } finally { store.dispose(); h.sql.close() }
})

test("two split panes share a single sync and late stream parts survive an HTTP response", async () => {
  const h = harness(2)
  const store = h.makeStore()
  try {
    await store.refresh("s", 100, () => {})
    h.messages[1].parts![0].text = "snapshot before next token"
    const entered = gate()
    const release = gate()
    h.hook = async () => { entered.resolve(); await release.promise }
    const before = h.requests.length
    let one = false
    let two = false
    const first = store.refresh("s", 100, () => { one = true })
    const second = store.refresh("s", 100, () => { two = true })
    await entered.promise
    expect(one || two).toBe(false)
    h.messages[1].parts![0].text = "newest live text"
    store.event({ type: "message.part.updated", properties: { part: { ...h.messages[1].parts![0], sessionID: "s" } } })
    h.hook = undefined
    release.resolve()
    await Promise.all([first, second])
    expect(one && two).toBe(true)
    expect(h.requests.length - before).toBeLessThanOrEqual(2) // digest + one manifest
    expect((await store.read("s"))?.messages[1].parts?.[0].text).toBe("newest live text")
    const start = h.replies.length
    await store.refresh("s", 100, () => {})
    expect(h.replies.slice(start).flatMap((reply) => reply.updates ?? [])).toEqual([])
  } finally { store.dispose(); h.sql.close() }
})

test("offline failures keep local history and reconnect repairs edits and deletion without resending synced bodies", async () => {
  const h = harness(5)
  const store = h.makeStore()
  try {
    await store.refresh("s", 100, () => {})
    h.fail = true
    let cachedPaint = false
    await expect(store.refresh("s", 100, () => { cachedPaint = true })).rejects.toThrow()
    expect(cachedPaint).toBe(true)
    expect((await store.read("s"))?.messages).toEqual(h.messages)
    h.fail = false
    h.messages = h.messages.filter((row) => row.info?.id !== "m0")
    h.messages[0].parts![0].text = "edited while disconnected"
    const start = h.replies.length
    const paints: unknown[] = []
    await store.refresh("s", 100, (page) => { paints.push(page.messages) })
    expect(paints).toEqual([h.messages])
    expect(h.replies.slice(start).flatMap((reply) => reply.updates?.map((row) => row.id) ?? [])).toEqual(["m1"])
    expect((await store.read("s"))?.messages).toEqual(h.messages)
  } finally { store.dispose(); h.sql.close() }
})

test("deleting a thread during a sync cannot resurrect its local rows", async () => {
  const h = harness(3)
  const store = h.makeStore()
  try {
    const entered = gate()
    const release = gate()
    h.hook = async () => { entered.resolve(); await release.promise }
    const syncing = store.refresh("s", 100, () => {})
    await entered.promise
    await store.remove("s")
    release.resolve()
    await syncing
    expect(await store.read("s")).toBeNull()
  } finally { store.dispose(); h.sql.close() }
})

test("disposing during worker startup does not poison the next mount", async () => {
  const h = harness(3)
  const store = h.makeStore()
  try {
    const pending = store.read("s")
    store.dispose()
    await pending
    await store.refresh("s", 100, () => {})
    expect((await store.read("s"))?.messages).toEqual(h.messages)
  } finally { store.dispose(); h.sql.close() }
})

test("refresh still paints when streaming deltas arrive continuously during reads", async () => {
  const h = harness(2)
  const store = h.makeStore()
  try {
    let painted = 0
    const origRead = store.read.bind(store)
    store.read = async (...args) => {
      const result = await origRead(...args)
      // Simulate a streaming token arriving on every worker read round-trip.
      store.event({
        type: "message.part.updated",
        properties: {
          part: {
            id: "p1",
            messageID: "m1",
            sessionID: "s",
            type: "text",
            text: `stream-${painted + 1}`,
          },
        },
      })
      return result
    }
    await store.refresh("s", 100, () => {
      painted += 1
    })
    expect(painted).toBeGreaterThan(0)
  } finally { store.dispose(); h.sql.close() }
})

test("screen outcomes sync via SQLite + server, deliver before first message paint, and resist stale in-flight syncs", async () => {
  const h = harness(3)
  h.serverOutcome = { stamp: "id:m1", kind: "later" }
  let store = h.makeStore()
  try {
    // On a cold browser, message/sync delivers screenOutcome before messages paint.
    const order: string[] = []
    const unsub = store.subscribeOutcome("s", (next) => {
      order.push(`outcome:${next ? `${next.kind}:${next.stamp}` : "null"}`)
    })
    await store.refresh("s", 100, () => {
      order.push("paint")
    })
    unsub()
    expect(order).toEqual(["outcome:later:id:m1", "paint"])
    expect(store.peekOutcome("s")).toEqual({ stamp: "id:m1", kind: "later" })

    // Reloading reads the persisted outcome from local SQLite without hitting GET.
    store.dispose()
    store = h.makeStore()
    const beforeCalls = h.outcomeCalls.length
    expect(await store.loadOutcome("s")).toEqual({ stamp: "id:m1", kind: "later" })
    expect(h.outcomeCalls.length).toBe(beforeCalls)

    // A local dismissal during an in-flight sync is not rolled back by the stale sync reply.
    const entered = gate()
    const release = gate()
    h.hook = async () => { entered.resolve(); await release.promise }
    const syncing = store.refresh("s", 100, () => {})
    await entered.promise
    await store.setOutcome("s", { stamp: "id:m1", kind: "done" })
    expect(h.serverOutcome).toEqual({ stamp: "id:m1", kind: "done" })
    h.hook = undefined
    release.resolve()
    await syncing
    expect(store.peekOutcome("s")).toEqual({ stamp: "id:m1", kind: "done" })

    // Live WebSocket screen.outcome updates subscribers and local SQLite immediately.
    const seen: (ScreenOutcomeSync | null)[] = []
    store.subscribeOutcome("s", (next) => seen.push(next))
    store.event({
      type: "screen.outcome",
      properties: { sessionID: "s", outcome: null },
    })
    expect(seen).toEqual([null])
    expect(store.peekOutcome("s")).toBeNull()
  } finally { store.dispose(); h.sql.close() }
})

function cachedHarness(count: number) {
  const h = harness(count)
  let reads = 0
  const daemon = Bun.serve({ port: 0, fetch() {
    reads++
    return Response.json(h.messages)
  } })
  const store = h.makeStore(async request => {
    const response = await serveMessageSync(
      new Request("http://control/sync", { method: "POST", body: JSON.stringify(request) }),
      daemon.url.href, { authorization: "Basic test" }, "s", null, undefined,
      { userId: "user-a", kind: "desktop" },
    )
    return response.json()
  })
  return {
    h, store,
    get reads() { return reads },
    close() { store.dispose(); h.sql.close(); daemon.stop(true) },
  }
}

test("10,000 cold messages take one upstream read plus fresh verification", async () => {
  const run = cachedHarness(10_000)
  const { h, store } = run
  try {
    await store.refresh("s", 100, () => {})
    expect(run.reads).toBe(2)
    expect(h.requests.filter(req => req.backfill)).toHaveLength(10)
    expect(h.replies.at(-1)?.unchanged).toBe(true)
    // Include all writes, transactions and reads needed to paint each batch.
    expect(h.work.statements).toBeLessThan(400)
    expect(h.work.digestRows).toBe(10_000)
    expect(h.work.queuedIdsSentToWorker).toBe(0)
    expect((await store.read("s", 10_000))?.messages).toEqual(h.messages)
  } finally { run.close() }
}, 20_000)

test("fresh verification catches edits and deletions during a cached download", async () => {
  const { h, store, close } = cachedHarness(2110)
  try {
    h.hook = async () => {
      if (!h.requests.at(-1)?.backfill) return
      h.messages[0].parts![0].text = "changed during cached backfill"
      h.messages.splice(2, 1)
      h.hook = undefined
    }
    await store.refresh("s", 100, () => {})
    expect((await store.read("s", 2110))?.messages).toEqual(h.messages)
  } finally { close() }
})

test("a live change during a cached batch forces remaining reads back to the daemon", async () => {
  const { h, store, close } = cachedHarness(2110)
  try {
    h.hook = async () => {
      if (!h.requests.at(-1)?.backfill) return
      h.hook = undefined
      const part = h.messages.at(-1)!.parts![0]
      part.text = "latest streamed text"
      store.event({ type: "message.part.updated", properties: { part: { ...part, sessionID: "s" } } })
    }
    await store.refresh("s", 100, () => {})
    expect(h.requests.filter(req => req.backfill)).toHaveLength(1)
    expect(h.requests.some(req => req.want && !req.backfill)).toBe(true)
    expect((await store.read("s", 2110))?.messages).toEqual(h.messages)
  } finally { close() }
})
