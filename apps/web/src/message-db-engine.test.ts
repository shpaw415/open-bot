import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { contentVersion } from "../../../packages/message-sync"
import { syncMessages } from "../../control/src/messages-sync"
import type { ChatMessage } from "./chat-view"
import { MessageDatabase } from "./message-db-engine"

export function engine(sql = new Database(":memory:")) {
  return { sql, db: new MessageDatabase({
    async query(query, values = []) { return sql.query(query).values(...values) },
  }) }
}

export function transcript(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    info: { id: `m${i}`, role: i % 3 === 0 ? "user" : "assistant", time: { created: i } },
    parts: [{ id: `p${i}`, messageID: `m${i}`, type: "text", text: `text ${i}` }],
  }))
}

async function synchronize(db: MessageDatabase, messages: ChatMessage[], session = "s") {
  for (;;) {
    const reply = await syncMessages(structuredClone(messages), await db.manifest(session, true))
    await db.apply(session, reply)
    if (!reply.pending) return reply
  }
}

describe("persistent conversation SQL + sync protocol", () => {
  test("cold sync paints the newest page, backfills without duplicates, and warm sync sends no message bodies", async () => {
    const { sql, db } = engine()
    try {
      await db.init()
      expect(await db.page("s")).toBeNull()
      const messages = transcript(275)
      const first = await syncMessages(structuredClone(messages), await db.manifest("s", true))
      expect(first.updates).toHaveLength(100)
      expect(first.pending).toBe(true)
      await db.apply("s", first)
      expect((await db.manifest("s", false)).digest).toBe("")
      const tail = await db.page("s")
      expect(tail?.messages).toEqual(messages.slice(-100))
      expect(tail?.startUserCount).toBe(59)
      expect(await db.page("s", 100, "m175")).toBeNull() // no skipping holes
      await synchronize(db, messages)
      const reopened = engine(sql).db
      await reopened.init()
      const request = await reopened.manifest("s", false)
      expect(request.known).toBeUndefined()
      const warm = await syncMessages(structuredClone(messages), request)
      expect(warm.unchanged).toBe(true)
      expect(warm.updates).toBeUndefined()
      expect(JSON.stringify(warm).length).toBeLessThan(110)
      const older = await reopened.page("s", 100, "m175")
      expect(older?.messages).toEqual(messages.slice(75, 175))
      expect(older?.startUserCount).toBe(25)
    } finally { sql.close() }
  })

  test("reconnect catches historical edits, removals, reordered history, and more than a page of missed messages", async () => {
    const { sql, db } = engine()
    try {
      await db.init()
      const original = transcript(200)
      await synchronize(db, original)
      const next = transcript(370).filter((message) => message.info?.id !== "m3")
      next[0].parts![0].text = "old history edited during disconnection"
      ;[next[1], next[2]] = [next[2], next[1]]
      const reply = await syncMessages(structuredClone(next), await db.manifest("s", true))
      expect(reply.updates).toHaveLength(100)
      const unchangedIds = new Set(original.slice(4).map((row) => row.info?.id))
      expect(reply.updates?.some((row) => unchangedIds.has(row.id))).toBe(false)
      await db.apply("s", reply)
      await synchronize(db, next)
      expect((await db.page("s", 500))?.messages).toEqual(next)
      expect((await db.page("s", 500))?.total).toBe(369)
    } finally { sql.close() }
  })

  test("a pending edit batch invalidates the digest and late updates cannot resurrect or cross sessions", async () => {
    const { sql, db } = engine()
    try {
      await db.init()
      const original = transcript(140)
      await synchronize(db, original)
      await synchronize(db, original, "other")
      const edited = structuredClone(original)
      for (const row of edited) row.parts![0].text += " edited"
      const first = await syncMessages(edited, await db.manifest("s", true))
      expect(first.pending).toBe(true)
      expect(first.order).toBeUndefined()
      await db.apply("s", first)
      // All rows already had versions. On interruption a new sync still needs
      // to compare the 40 older versions with the server.
      const partial = await db.manifest("s", true)
      expect(partial.digest).toBe("")
      expect(partial.known).toHaveLength(140)
      const last = await syncMessages(edited, partial)
      expect(last.updates).toHaveLength(40)
      await db.events("s", [{ type: "message.removed", properties: { messageID: "m0" } }])
      await db.apply("s", last)
      expect((await db.page("s", 140))?.messages).toEqual(edited.slice(1))
      expect((await db.manifest("s", false)).digest).not.toBe(last.digest)
      expect((await db.page("other", 140))?.messages).toEqual(original)
    } finally { sql.close() }
  })

  test("absolute streamed info/parts persist and replay safely over a stale HTTP snapshot", async () => {
    const { sql, db } = engine()
    try {
      await db.init()
      const messages = transcript(2)
      await synchronize(db, messages)
      const stale = structuredClone(messages)
      stale[1].parts![0].text = "HTTP snapshot in flight"
      const response = await syncMessages(stale, await db.manifest("s", true))
      const event = { type: "message.part.updated", properties: { part: { ...messages[1].parts![0], sessionID: "s", text: "newer streamed text" } } }
      await db.events("s", [event])
      await db.apply("s", response)
      await db.events("s", [event])
      expect((await db.page("s"))?.messages[1].parts?.[0].text).toBe("newer streamed text")
      const latest = (await db.page("s"))!.messages
      const reply = await syncMessages(latest, await db.manifest("s", true))
      expect(reply.updates).toEqual([]) // do not download SSE-delivered text again
      await db.events("s", [{ type: "message.part.removed", properties: { messageID: "m1", partID: "p1" } }])
      expect((await db.page("s"))?.messages[1].parts).toEqual([])
      await db.events("s", [{ type: "message.removed", properties: { messageID: "m0" } }])
      expect((await db.page("s"))?.messages.map((row) => row.info?.id)).toEqual(["m1"])
      await db.remove("s")
      expect(await db.page("s")).toBeNull()
    } finally { sql.close() }
  })

  test("transactions roll back a failed batch without advancing its digest", async () => {
    const { sql, db } = engine()
    try {
      await db.init()
      await synchronize(db, transcript(2))
      const before = await db.manifest("s", true)
      const messages = transcript(129)
      const first = await syncMessages(messages, before)
      // The duplicate arrives after the first 128 rows have been staged.
      const order = first.order!.slice(0, 128)
      order.push(order[0])
      await expect(db.apply("s", { ...first, order })).rejects.toThrow()
      expect(await db.manifest("s", true)).toEqual(before)
      await db.apply("s", first)
      expect((await db.page("s"))?.messages).toEqual(messages.slice(-100))
    } finally { sql.close() }
  })

  test("versions are canonical across key order and partial batches certify actual local content", async () => {
    expect(await contentVersion({ b: 1, a: { y: 2, x: 3 } })).toBe(await contentVersion({ a: { x: 3, y: 2 }, b: 1 }))
    const { sql, db } = engine()
    try {
      await db.init()
      const messages = transcript(150)
      const first = await syncMessages(messages, { known: [] })
      await db.apply("s", first)
      messages[149].parts![0].text = "changed again during backfill"
      const last = await syncMessages(messages, { want: first.remaining })
      await db.apply("s", last)
      expect((await db.manifest("s", false)).digest).not.toBe(last.digest)
      const missing = await syncMessages(messages, await db.manifest("s", true))
      expect(missing.updates?.map((row) => row.id)).toEqual(["m149"])
      await db.apply("s", missing)
      expect((await db.manifest("s", false)).digest).toBe(missing.digest)
    } finally { sql.close() }
  })

  test("persists screen outcomes across full syncs, warm unchanged syncs, and removes with the thread", async () => {
    const { sql, db } = engine()
    try {
      await db.init()
      // Writing an outcome before messages sync must not create an empty conversation page.
      await db.setScreenOutcome("s", { stamp: "id:m1", kind: "later" })
      expect(await db.page("s")).toBeNull()
      expect(await db.screenOutcome("s")).toEqual({ stamp: "id:m1", kind: "later" })

      const messages = transcript(3)
      const first = await syncMessages(structuredClone(messages), await db.manifest("s", true), { stamp: "id:m1", kind: "done" })
      await db.apply("s", first)
      expect(await db.screenOutcome("s")).toEqual({ stamp: "id:m1", kind: "done" })

      // Warm unchanged sync updates screenOutcome even when messages did not change.
      const warm = await syncMessages(structuredClone(messages), await db.manifest("s", false), null)
      expect(warm.unchanged).toBe(true)
      await db.apply("s", warm)
      expect(await db.screenOutcome("s")).toBeNull()

      const warmSet = await syncMessages(structuredClone(messages), await db.manifest("s", false), { stamp: "id:m2", kind: "later" })
      await db.apply("s", warmSet)
      expect(await db.screenOutcome("s")).toEqual({ stamp: "id:m2", kind: "later" })

      await db.remove("s")
      expect(await db.screenOutcome("s")).toBeNull()
    } finally { sql.close() }
  })
})

test("a burst of ordered live changes reads and writes each changed body once", async () => {
  const sql = new Database(":memory:")
  const statements: string[] = []
  const db = new MessageDatabase({ async query(query, values = []) {
    statements.push(query)
    return sql.query(query).values(...values)
  } })
  try {
    await db.init()
    await synchronize(db, transcript(2))
    statements.length = 0
    const event = (part: object) => ({
      type: "message.part.updated", properties: { part: { messageID: "m1", ...part } },
    })
    await db.events("s", [
      ...Array.from({ length: 50 }, (_, i) => event({ id: "p1", type: "text", text: String(i) })),
      ...["a", "b"].map(id => event({
        id: "work", type: "harness-steps", incremental: true,
        steps: [{ id, tool: "test", title: id, status: "running" }],
      })),
      { type: "message.part.removed", properties: { messageID: "m1", partID: "p1" } },
      event({ id: "p1", type: "text", text: "finished" }),
    ])
    expect(statements.filter(query => query.startsWith("SELECT payload"))).toHaveLength(1)
    expect(statements.filter(query => query.startsWith("INSERT INTO messages"))).toHaveLength(1)
    const messages = (await db.page("s"))!.messages
    expect(messages[1].parts?.[0].steps?.map(step => step.id)).toEqual(["a", "b"])
    expect(messages[1].parts?.[1].text).toBe("finished")
    expect((await db.manifest("s", true)).known?.[1][1]).toBe(await contentVersion(messages[1]))

    const add = (id: string) => ({ type: "message.updated", properties: { info: { id, role: "assistant" } } })
    await db.events("s", [
      event({ id: "discard", type: "text", text: "obsolete" }), add("new"),
      { type: "message.removed", properties: { messageID: "m1" } }, add("m1"),
    ])
    const after = (await db.page("s"))!.messages
    expect(after.map(m => m.info?.id)).toEqual(["m0", "new", "m1"])
    expect(after[2].parts).toBeUndefined()
  } finally { sql.close() }
})
