import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

// Exercise only the trusted image entrypoint. The fake guest can finish
// synchronously, before the supervisor would otherwise have received headers.
function channel() {
  const source = readFileSync(
    `${import.meta.dir}/../../../../images/worker/main/index.js`,
    "utf8",
  )
  type Handler = (request: Request) => Promise<Response>
  const calls: Request[] = []
  let handle!: Handler
  const env = new Map([
    ["OB_SLOTS", '["one","two"]'],
    ["OB_CHANNEL", "channel"],
  ])
  new Function("Deno", "EdgeRuntime", source)(
    {
      env,
      serve(handler: Handler) {
        handle = handler
      },
    },
    {
      applySupabaseTag() {},
      userWorkers: {
        create: async () => ({
          fetch(request: Request) {
            calls.push(request)
            return new Response("{}", { headers: { "x-private": "guest" } })
          },
        }),
      },
    },
  )
  const start = (slot: number, signal?: AbortSignal) =>
    handle(
      new Request(`http://localhost/${slot}`, {
        method: "POST",
        headers: { authorization: "channel" },
        body: JSON.stringify({ slot }),
        signal,
      }),
    )
  const accept = (key: string, authorization = "channel") =>
    handle(
      new Request("http://localhost/accept", {
        method: "POST",
        headers: { authorization, "x-ob-invocation": key },
      }),
    )
  return { calls, start, accept }
}

function key(response: Response) {
  const id = response.headers.get("x-ob-invocation")
  if (!id) throw Error("Missing acknowledgement key")
  return id
}

test("only the authenticated supervisor can release each response once and out of order", async () => {
  const { calls, start, accept } = channel()
  const [one, two] = await Promise.all([start(0), start(1)])
  expect(calls).toHaveLength(0)
  expect(key(one)).not.toBe(key(two))
  expect((await accept("invalid")).status).toBe(403)
  expect((await accept(key(two), "wrong")).status).toBe(403)
  expect(calls).toHaveLength(0)
  expect((await accept(key(two))).status).toBe(204)
  expect(await two.text()).toBe("{}")
  expect(two.headers.has("x-private")).toBeFalse()
  expect((await accept(key(two))).status).toBe(403)
  expect(calls).toHaveLength(1)
  expect((await accept(key(one))).status).toBe(204)
  expect(await one.text()).toBe("{}")
  expect(await Promise.all(calls.map((r) => r.json()))).toEqual([
    { slot: 1 },
    { slot: 0 },
  ])
  for (const request of calls) {
    expect(request.headers.has("authorization")).toBeFalse()
    expect(request.headers.has("x-ob-invocation")).toBeFalse()
  }
})

test("cancellation before acknowledgement discards the pending call and frees capacity", async () => {
  const { calls, start, accept } = channel()
  const cancel = new AbortController()
  const abandoned = await start(0, cancel.signal)
  const other = await start(1)
  expect((await start(0)).status).toBe(403)
  cancel.abort()
  await abandoned.text().catch(() => {})
  expect((await accept(key(abandoned))).status).toBe(403)
  expect(calls).toHaveLength(0)
  const next = await start(0)
  for (const response of [other, next]) {
    expect((await accept(key(response))).status).toBe(204)
    expect(await response.text()).toBe("{}")
  }
  expect(calls).toHaveLength(2)
})
