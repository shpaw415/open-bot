import { describe, expect, test } from "bun:test"
import { parseSyncRequest, serveMessageSync, syncMessages } from "./messages-sync"
import { contentVersion } from "../../../packages/message-sync"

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
