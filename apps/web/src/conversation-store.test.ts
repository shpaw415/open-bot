import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import type { SyncReply, SyncRequest } from "../../../packages/message-sync"
import { syncMessages } from "../../control/src/messages-sync"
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
  let fetchHook: (() => Promise<void>) | undefined
  let fail = false
  const makeStore = () => new ConversationStore("user-a", {
    worker: () => {
      const db = new MessageDatabase({ async query(query, args = []) { return sql.query(query).values(...args) } })
      let chain = Promise.resolve()
      const worker = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        terminate() {},
        postMessage(input: { id: number; method: string; args: unknown[] }) {
          const data = structuredClone(input)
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
    fetch: (async (_input: unknown, init: RequestInit) => {
      if (fail) return Response.json({ error: "network offline" }, { status: 502 })
      const request = JSON.parse(String(init.body)) as SyncRequest
      requests.push(request)
      const reply = await syncMessages(structuredClone(messages), request)
      await fetchHook?.()
      replies.push(reply)
      return Response.json(reply)
    }) as typeof fetch,
  })
  return { sql, makeStore, requests, replies, get messages() { return messages }, set messages(value) { messages = value },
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
