import { describe, expect, setSystemTime, test } from "bun:test"
import { parseSyncRequest, serveMessageSync, syncMessages } from "./messages-sync"
import { contentVersion } from "../../../packages/message-sync"
import { browserKeyApproval } from "../../../packages/message-sync/plugin-key"
import { pageMessages } from "./messages-page"

test("a page containing just the reply retains its key approval parent", async () => {
  const text = browserKeyApproval("sr_a1", new Date().toISOString())
  const rows = () => [
    { info: { id: "notice", role: "user" }, parts: [{ type: "text", text }] },
    { info: { id: "reply", role: "assistant", parentID: "notice" },
      parts: [{ type: "text", text: "![screen](open-bot://screen)" }] },
  ]
  const page = pageMessages(rows(), { before: null, limit: 1 })
  const sync = await syncMessages(rows(), { want: ["reply"] })
  for (const reply of [page?.messages[0], sync.updates?.[0]?.message]) {
    expect(reply).toMatchObject({ keyApprovalParent: "notice" })
    expect(JSON.stringify(reply)).not.toContain("sr_a1")
  }
})

describe("message sync HTTP contract", () => {
  test("validates manifests and digests at the boundary", () => {
    for (const body of [null, [], { digest: "arbitrary" }, { known: [["m", "bad"]] }, { known: [[null, "a".repeat(64)]] }, { want: [12] }]) {
      expect(() => parseSyncRequest(body)).toThrow()
    }
    expect(parseSyncRequest({ digest: "", known: [] })).toEqual({ digest: "", known: [] })
  })

  test("empty conversations sync and known messages never ship again", async () => {
    const empty = await syncMessages([], { known: [] })
    expect(empty.order).toEqual([])
    expect(empty.updates).toEqual([])
    expect(await syncMessages([], { digest: empty.digest })).toEqual({ digest: empty.digest, unchanged: true })
    const message = { info: { id: "m", role: "user" }, parts: [{ type: "text", text: "long text".repeat(10000) }] }
    const known: [string, string][] = [["m", await contentVersion(message)]]
    const reply = await syncMessages([message], { known, orderDigest: await contentVersion([["m", true]]) })
    expect(reply.updates).toEqual([])
    expect(reply.order).toBeUndefined()
    expect(JSON.stringify(reply).length).toBeLessThan(250)
  })

  test("uses the authenticated daemon path, trims output before hashing, and never forwards sync params upstream", async () => {
    const requests: { path: string; auth: string | null; method: string }[] = []
    const daemon = Bun.serve({ port: 0, fetch(req) {
      requests.push({ path: new URL(req.url).pathname, method: req.method, auth: req.headers.get("authorization") })
      return Response.json([{ info: { id: "m", role: "assistant" }, parts: [{ type: "tool", state: { output: "x".repeat(40_000) } }] }])
    } })
    try {
      const response = await serveMessageSync(new Request("http://control/api/opencode/session/s/message/sync", { method: "POST", body: JSON.stringify({ known: [] }) }), daemon.url.href, { authorization: "Basic test" }, "s")
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(requests).toEqual([{ path: "/session/s/message", method: "GET", auth: "Basic test" }])
      expect(body.updates[0].message.parts[0].state.output.length).toBeLessThan(8100)
      expect(body.updates[0].version).toBe(await contentVersion(body.updates[0].message))
      expect(response.headers.get("cache-control")).toBe("no-store")
    } finally { daemon.stop(true) }
  })

  test("want-only backfill omits newer order so concurrent tip messages never create NULL-payload holes, and skips id-less entries", async () => {
    const m1 = { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "old" }] }
    const m2 = { info: { id: "m2", role: "user" }, parts: [{ type: "text", text: "new tip" }] }
    const malformed = { info: { role: "assistant" }, parts: [] }
    const oldOrderDigest = await contentVersion([["m1", true]])
    const reply = await syncMessages([malformed, m1, m2], {
      want: ["m1"],
      orderDigest: oldOrderDigest,
    })
    expect(reply.updates?.map((row) => row.id)).toEqual(["m1"])
    expect(reply.order).toBeUndefined()
  })

  test("carries persisted screenOutcome on both full and unchanged warm syncs", async () => {
    const m1 = { info: { id: "m1", role: "assistant" }, parts: [{ type: "text", text: "open-bot://screen" }] }
    const outcome = { stamp: "id:m1", kind: "later" as const }
    const full = await syncMessages([m1], { known: [] }, outcome)
    expect(full.screenOutcome).toEqual(outcome)
    const warm = await syncMessages([m1], { digest: full.digest }, outcome)
    expect(warm.unchanged).toBe(true)
    expect(warm.screenOutcome).toEqual(outcome)
    const cleared = await syncMessages([m1], { digest: full.digest }, null)
    expect(cleared.unchanged).toBe(true)
    expect(cleared.screenOutcome).toBeNull()
  })
})

test("only the originating account, session, daemon and order can consume pending bodies", async () => {
  let reads = 0
  const daemon = Bun.serve({ port: 0, fetch() {
    reads++
    return Response.json(["a", "b", "c"].map(id => ({
      info: { id, role: "user" }, parts: [{ type: "text", text: String(reads) }],
    })))
  } })
  const get = async (body: unknown, userId = "a", session = "s",
    kind: "desktop" | "sandbox" = "desktop", authorization = "Basic first") => {
    const response = await serveMessageSync(
      new Request("http://control/sync", { method: "POST", body: JSON.stringify(body) }),
      daemon.url.href, { authorization }, session,
      { stamp: String(reads), kind: "later" }, undefined, { userId, kind },
    )
    expect(response.status).toBe(200)
    return response.json()
  }
  try {
    const { backfill, orderDigest } = await get({ known: [], limit: 1 })
    expect(backfill).toBeString()
    const req = { backfill, orderDigest, want: ["a", "b"], limit: 1 }
    expect((await get(req, "b")).backfill).toBeUndefined()
    expect((await get(req, "a", "other")).backfill).toBeUndefined()
    expect((await get(req, "a", "s", "sandbox")).backfill).toBeUndefined()
    expect((await get(req, "a", "s", "desktop", "Basic second")).backfill).toBeUndefined()
    expect((await get({ ...req, orderDigest: "" })).backfill).toBeUndefined()
    expect((await get({ ...req, want: ["c"] })).backfill).toBeUndefined()
    const before = reads
    const first = await get(req)
    expect(first.screenOutcome.stamp).toBe(String(before))
    expect(first.updates[0].id).toBe("b")
    expect(first.updates[0].message.parts[0].text).toBe("1")
    expect(first.remaining).toEqual(["a"])
    const last = await get({ ...req, want: first.remaining })
    expect(last.backfill).toBe(backfill)
    expect(last.pending).toBe(false)
    expect(reads).toBe(before)
    expect((await get(req)).backfill).toBeUndefined()
    expect(reads).toBe(before + 1)
    expect(() => parseSyncRequest({ backfill })).toThrow()
    expect(() => parseSyncRequest({ ...req, known: [] })).toThrow()
    expect(() => parseSyncRequest({ ...req, backfill: 1 })).toThrow()

    const expired = await get({ known: [], limit: 1 })
    setSystemTime(Date.now() + 31_000)
    const afterExpiry = await get({ ...req, backfill: expired.backfill })
    expect(afterExpiry.backfill).toBeUndefined()
    expect(afterExpiry.updates[0].message.parts[0].text).toBe(String(reads))
    const oldest = await get({ known: [], limit: 1 })
    for (let i = 0; i < 16; i++) await get({ known: [], limit: 1 })
    const afterEviction = await get({ ...req, backfill: oldest.backfill })
    expect(afterEviction.backfill).toBeUndefined()
    expect(afterEviction.updates[0].message.parts[0].text).toBe(String(reads))
  } finally {
    setSystemTime()
    daemon.stop(true)
  }
})
