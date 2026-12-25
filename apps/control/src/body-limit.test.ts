import { describe, expect, test } from "bun:test"
import {
  bodyLimitResponse,
  LARGE_ROUTE_BODY_MAX,
  limitRequestBody,
  readBoundedBytes,
  routeBodyLimitBytes,
  VIKING_TEMP_UPLOAD_PATH,
} from "./body-limit"

import { createServer } from "./server"

const MIB = 1024 * 1024

describe("OpenViking route body limits", () => {
  test("the upload route takes the large tier, other /viking routes keep 32 MiB", () => {
    expect(VIKING_TEMP_UPLOAD_PATH).toBe("/viking/api/v1/resources/temp_upload")
    // A 35 MiB file (the reported 413) fits the upload route.
    expect(routeBodyLimitBytes(VIKING_TEMP_UPLOAD_PATH)).toBe(
      LARGE_ROUTE_BODY_MAX,
    )
    expect(routeBodyLimitBytes(VIKING_TEMP_UPLOAD_PATH)).toBeGreaterThan(
      35 * MIB,
    )
    expect(routeBodyLimitBytes("/viking/api/v1/resources")).toBe(32 * MIB)
    expect(routeBodyLimitBytes("/viking/mcp")).toBe(32 * MIB)
    expect(routeBodyLimitBytes("/viking/api/v1/resources/temp_upload/x")).toBe(
      32 * MIB,
    )
  })

  test("the control plane names the multipart limit before gateway dispatch", async () => {
    const server = createServer(
      {} as never,
      {} as never,
      "127.0.0.1",
      {} as never,
      { port: 0 },
    )
    try {
      // Call the real handler directly to exercise the application refusal
      // without Bun rejecting the oversized upload before dispatch.
      const refused = await server.fetch(
        new Request(new URL(VIKING_TEMP_UPLOAD_PATH, server.url), {
          method: "POST",
          headers: { "content-length": String(LARGE_ROUTE_BODY_MAX + 1) },
        }),
      )
      expect(refused.status).toBe(413)
      expect((await refused.json()).error).toContain("140 MiB")
    } finally {
      server.stop(true)
    }
  })

  test("35 MiB reaches the upload route, a body past the tier is refused with 413", async () => {
    const limit = routeBodyLimitBytes(VIKING_TEMP_UPLOAD_PATH)
    // Past the tier the server's own maxRequestBodySize refuses (as server.ts sets it).
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      maxRequestBodySize: LARGE_ROUTE_BODY_MAX,
      async fetch(rawReq) {
        const bodyLimit = routeBodyLimitBytes(new URL(rawReq.url).pathname)
        const declared = Number(rawReq.headers.get("content-length") ?? "0")
        if (declared > bodyLimit) {
          return bodyLimitResponse(bodyLimit)
        }
        const { request } = limitRequestBody(rawReq, bodyLimit)
        const bytes = await request.arrayBuffer()
        return Response.json({ bytes: bytes.byteLength })
      },
    })
    try {
      const base = `http://127.0.0.1:${server.port}`
      const ok = await fetch(`${base}${VIKING_TEMP_UPLOAD_PATH}`, {
        method: "POST",
        body: new Uint8Array(35 * MIB),
      })
      expect(ok.status).toBe(200)
      expect(((await ok.json()) as { bytes: number }).bytes).toBe(35 * MIB)

      const over = await fetch(`${base}${VIKING_TEMP_UPLOAD_PATH}`, {
        method: "POST",
        body: new Uint8Array(limit + 1),
      })
      // Bun can reject this before dispatch with an empty 413.
      expect(over.status).toBe(413)
      const other = await fetch(`${base}/viking/api/v1/resources`, {
        method: "POST",
        body: new Uint8Array(35 * MIB),
      })
      expect(other.status).toBe(413)
      expect((await other.json()).error).toContain("32 MiB")
    } finally {
      server.stop(true)
    }
  })
})

test("declared and streamed overflows cancel upstream without waiting for teardown", async () => {
  for (const declared of [true, false]) {
    let cancelled = false
    const response = new Response(
      new ReadableStream({
        start(controller) {
          if (!declared) controller.enqueue(new Uint8Array(1025))
        },
        cancel() {
          cancelled = true
          return new Promise<void>(() => {})
        },
      }),
      declared ? { headers: { "content-length": "1025" } } : {},
    )
    await expect(readBoundedBytes(response, 1024)).rejects.toMatchObject({
      status: 413,
    })
    expect(cancelled).toBe(true)
    expect(response.body?.locked).toBe(false)
  }
})

test("an aborted body read cancels a stalled stream instead of accepting a prefix", async () => {
  const stop = new AbortController()
  let cancelled = false
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"))
      },
      cancel() {
        cancelled = true
      },
    }),
  )
  const read = readBoundedBytes(
    response,
    8192,
    undefined,
    undefined,
    stop.signal,
  )
  await Promise.resolve()
  stop.abort()
  await expect(read).rejects.toThrow()
  expect(cancelled).toBe(true)
})

test("an upstream response is released even if its owner stopped before the read", async () => {
  const stop = AbortSignal.abort(new Error("already stopped"))
  let cancelled = false
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true
        return new Promise<void>(() => {})
      },
    }),
  )
  await expect(
    readBoundedBytes(response, 1024, undefined, undefined, stop),
  ).rejects.toThrow("already stopped")
  expect(response.body?.locked).toBe(false)
  expect(cancelled).toBe(true)
})
