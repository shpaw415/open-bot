import { expect, test } from "bun:test"
import {
  bodyLimitResponse,
  limitRequestBody,
  WEBHOOK_BODY_MAX,
} from "./body-limit"
import { createServer } from "./server"

test("a declared oversized hook request cannot leave a cached refusal", async () => {
  const server = createServer(
    {} as never,
    {} as never,
    "127.0.0.1",
    {} as never,
    { port: 0 },
  )
  try {
    const response = await server.fetch(
      new Request(new URL("/hooks/test/", server.url), {
        method: "POST",
        headers: { "content-length": String(WEBHOOK_BODY_MAX + 1) },
      }),
    )
    expect(response.status).toBe(413)
    expect(response.headers.get("cache-control")).toBe("no-store")
  } finally {
    server.stop(true)
  }
})

test("streamed overflow selects the same uncacheable response", async () => {
  const { request, tracker } = limitRequestBody(
    new Request("http://control.test/hooks/test/", {
      method: "POST",
      body: "abcd",
    }),
    3,
  )
  await expect(request.text()).rejects.toThrow()
  expect(tracker.exceeded).toBe(true)
  const response = bodyLimitResponse(3)
  expect(response.status).toBe(413)
  expect(response.headers.get("cache-control")).toBe("no-store")
})
