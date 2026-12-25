import { expect, test } from "bun:test"
import {
  contentVersion,
  type SyncReply,
  type SyncRequest,
} from "../../../packages/message-sync"
import { serveMessageSync, syncMessages } from "./messages-sync"

function message(id: string, text: string) {
  return {
    parts: [{ text, type: "text" }],
    info: { role: "assistant", id, time: { completed: 42, created: 24 } },
  }
}

test("the native control path matches browser versions for sorted, escaped and multilingual JSON", async () => {
  const samples = ["plain", "àéÿ", "漢字", "🎉", 'quoted"\\\n', "\ud800"]
  const messages = samples.map((text, i) => ({
    ...message(`id\n${i}`, text),
    extra: [i, -0, null, true, JSON.parse('{"z":0,"__proto__":1,"a":2}')],
  }))
  const versions: [string, string][] = []
  for (const row of messages)
    versions.push([row.info.id, await contentVersion(row)])
  const digest = await contentVersion(versions)
  const full = await syncMessages(messages, { known: [] })
  expect(full.digest).toBe(digest)
  expect(
    full.updates?.map(({ id, version }) => [id, version]).reverse(),
  ).toEqual(versions)
  expect(await syncMessages(messages, { digest })).toEqual({
    digest,
    unchanged: true,
  })
  expect(await syncMessages(messages, {})).toEqual({
    digest,
    needsManifest: true,
  })
  expect((await syncMessages(messages, { known: versions })).updates).toEqual(
    [],
  )
})

test("a canceled large sync yields before processing the last message", async () => {
  const controller = new AbortController()
  const stop = Error("client disconnected")
  let serialized = 0
  const messages = Array.from({ length: 10_000 }, (_, i) => ({
    ...message(String(i), "x".repeat(128)),
    get counter() {
      return ++serialized
    },
  }))
  const timer = setTimeout(() => controller.abort(stop), 0)
  try {
    await expect(
      syncMessages(messages, { known: [] }, undefined, undefined, {
        signal: controller.signal,
      }),
    ).rejects.toThrow(stop)
    expect(serialized).toBeLessThan(messages.length)
    serialized = 0
    await expect(
      syncMessages(messages, {}, undefined, undefined, {
        signal: controller.signal,
      }),
    ).rejects.toThrow(stop)
    expect(serialized).toBe(0)
  } finally {
    clearTimeout(timer)
  }
})

// A continuation only needs its authenticated scope. A cache miss would
// fall through to the daemon, which this fixture deliberately rejects.
async function cached(
  messages: unknown[],
  run: (
    first: SyncReply,
    read: (request: SyncRequest) => Promise<SyncReply>,
  ) => Promise<void>,
) {
  let reads = 0
  const daemon = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      reads++
      return reads === 1
        ? Response.json(messages)
        : new Response(null, { status: 503 })
    },
  })
  const read = async (request: SyncRequest) => {
    const req = new Request("http://control/sync", {
      method: "POST",
      body: JSON.stringify(request),
    })
    const result = await serveMessageSync(
      req,
      daemon.url.href,
      { authorization: "Basic fixture" },
      "session",
      undefined,
      undefined,
      { userId: "fixture", kind: "desktop" },
    )
    expect(result.status).toBe(200)
    return (await result.json()) as SyncReply
  }
  try {
    await run(await read({ known: [] }), read)
    expect(reads).toBe(1)
  } finally {
    daemon.stop(true)
  }
}

test("live and cached batches count message payloads in UTF-8 bytes and always advance", async () => {
  const messages = ["a", "b", "c"].map((id) =>
    message(id, "界".repeat(340_000)),
  )
  await cached(messages, async (first, read) => {
    expect(first.updates?.map((row) => row.id)).toEqual(["c"])
    const { backfill, orderDigest } = first
    expect(backfill).toBeString()
    const second = await read({ backfill, orderDigest, want: first.remaining })
    expect(second.updates?.map((row) => row.id)).toEqual(["b"])
    expect(second.remaining).toEqual(["a"])
    const last = await read({ backfill, orderDigest, want: second.remaining })
    expect(last.updates?.map((row) => row.id)).toEqual(["a"])
    expect(last.pending).toBe(false)
  })
  const huge = message("large", "界".repeat(700_000))
  const first = await syncMessages([message("old", "ok"), huge], { known: [] })
  expect(first.updates?.map((row) => row.id)).toEqual(["large"])
  expect(first.remaining).toEqual(["old"])
})

test("already delivered rows no longer evict a still-active backfill", async () => {
  // Each pending snapshot consumes roughly 23 MiB of the 64 MiB budget.
  // Three fit after the first transfers four of its remaining rows.
  const text = "x".repeat(1_000_000)
  const messages = Array.from({ length: 13 }, (_, i) =>
    message(String(i), text),
  )
  await cached(messages, async ({ backfill, orderDigest }, read) => {
    for (let i = 0; i < 4; i++) {
      const page = await read({ backfill, orderDigest, want: [String(i)] })
      expect(page.updates?.[0]?.id).toBe(String(i))
    }
    for (const cacheScope of ["second", "third"]) {
      const next = await syncMessages(
        messages,
        { known: [] },
        undefined,
        undefined,
        { cacheScope },
      )
      expect(next.backfill).toBeString()
    }
    expect(
      (await read({ backfill, orderDigest, want: ["4"] })).updates?.[0]?.id,
    ).toBe("4")
  })
})

test("a canceled snapshot cannot displace a live continuation", async () => {
  const rows = [message("one", "first"), message("two", "next")]
  const seed = async (cacheScope: string) =>
    syncMessages(rows, { known: [], limit: 1 }, undefined, undefined, {
      cacheScope,
    })
  await cached(
    [
      ...rows,
      ...Array.from({ length: 100 }, (_, i) => message(`more${i}`, "hello")),
    ],
    async (first, read) => {
      // Make our active snapshot the oldest of the 16 entries.
      for (let i = 1; i < 16; i++) await seed(String(i))
      const controller = new AbortController()
      let copies = 0
      const canceled = {
        ...rows[0],
        get data() {
          // First read computes the version. The second stages the snapshot.
          if (++copies === 2)
            controller.abort(new Error("canceled during staging"))
          return "payload"
        },
      }
      await expect(
        syncMessages(
          [canceled, rows[1]],
          { known: [], limit: 1 },
          undefined,
          undefined,
          { cacheScope: "canceled", signal: controller.signal },
        ),
      ).rejects.toThrow("canceled during staging")
      const last = await read({
        backfill: first.backfill,
        orderDigest: first.orderDigest,
        want: first.remaining,
      })
      expect(last.updates?.map((row) => row.id)).toEqual(["two", "one"])
    },
  )
})
