import { describe, expect, test } from "bun:test"
import {
  LARGE_ROUTE_BODY_MAX,
  limitRequestBody,
  routeBodyLimitBytes,
  VIKING_TEMP_UPLOAD_PATH,
} from "./body-limit"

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

  test("35 MiB reaches the upload route, a body past the tier is refused with 413", async () => {
    const limit = routeBodyLimitBytes(VIKING_TEMP_UPLOAD_PATH)
    // Past the tier the server's own maxRequestBodySize refuses (as server.ts sets it).
    const server = Bun.serve({
      port: 0,
      maxRequestBodySize: LARGE_ROUTE_BODY_MAX,
      async fetch(rawReq) {
        const bodyLimit = routeBodyLimitBytes(new URL(rawReq.url).pathname)
        const declared = Number(rawReq.headers.get("content-length") ?? "0")
        if (declared > bodyLimit) {
          return Response.json(
            { error: "request body too large", code: "body_too_large" },
            { status: 413 },
          )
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
      expect(over.status).toBe(413)

      const other = await fetch(`${base}/viking/api/v1/resources`, {
        method: "POST",
        body: new Uint8Array(35 * MIB),
      })
      expect(other.status).toBe(413)
    } finally {
      server.stop(true)
    }
  })
})
