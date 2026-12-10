import { describe, expect, test } from "bun:test"
import { ApiHttpError, api, getJson } from "./api"

/**
 * Identical GETs issued in the same task share one request (the shell, a
 * view and its mount effects ask for the same list in the same tick); a
 * read asked for later is always a new round trip.
 */

type Call = { url: string; init?: RequestInit | undefined }

function stubFetch() {
  const calls: Call[] = []
  let responder: (call: Call) => Promise<Response> = () =>
    Promise.resolve(Response.json({ ok: true }))
  const original = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const call = {
      url: typeof input === "string" ? input : input.toString(),
      init,
    }
    calls.push(call)
    return responder(call)
  }) as typeof fetch
  return {
    calls,
    answer(next: (call: Call) => Promise<Response>) {
      responder = next
    },
    restore() {
      globalThis.fetch = original
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

describe("api GET single-flight", () => {
  test("concurrent identical GETs share one request and one answer", async () => {
    const fetch = stubFetch()
    const gate = deferred<Response>()
    fetch.answer(() => gate.promise)
    try {
      const first = api<{ n: number }>("/api/personas")
      const second = api<{ n: number }>("/api/personas")
      const third = api<{ n: number }>("/api/personas")
      expect(fetch.calls).toHaveLength(1)
      gate.resolve(Response.json({ n: 7 }))
      expect(await Promise.all([first, second, third])).toEqual([
        { n: 7 },
        { n: 7 },
        { n: 7 },
      ])
      // Settled: the next read is a real request again.
      fetch.answer(() => Promise.resolve(Response.json({ n: 8 })))
      expect(await api<{ n: number }>("/api/personas")).toEqual({ n: 8 })
      expect(fetch.calls).toHaveLength(2)
    } finally {
      fetch.restore()
    }
  })

  test("a read asked for in a later task is a new request", async () => {
    const fetch = stubFetch()
    const first = deferred<Response>()
    let count = 0
    fetch.answer(() => {
      count += 1
      return count === 1
        ? first.promise
        : Promise.resolve(Response.json({ n: 2 }))
    })
    try {
      const older = api<{ n: number }>("/api/opencode/session")
      // A later task: the write settled, the page came back, the user hit
      // Retry. The older request is still in flight and is not joined.
      await new Promise((resolve) => setTimeout(resolve, 5))
      const fresh = await api<{ n: number }>("/api/opencode/session")
      expect(fresh).toEqual({ n: 2 })
      expect(fetch.calls).toHaveLength(2)
      first.resolve(Response.json({ n: 1 }))
      expect(await older).toEqual({ n: 1 })
    } finally {
      fetch.restore()
    }
  })

  test("different addresses, writes and abortable reads are never shared", async () => {
    const fetch = stubFetch()
    try {
      await Promise.all([
        api("/api/personas"),
        api("/api/personas/threads"),
        api("/api/personas", { method: "POST", body: "{}" }),
        api("/api/personas", { signal: AbortSignal.timeout(5000) }),
      ])
      expect(fetch.calls.map((call) => call.init?.method ?? "GET")).toEqual([
        "GET",
        "GET",
        "POST",
        "GET",
      ])
    } finally {
      fetch.restore()
    }
  })

  test("a failed shared read fails every caller and is not cached", async () => {
    const fetch = stubFetch()
    const gate = deferred<Response>()
    fetch.answer(() => gate.promise)
    try {
      const first = api("/api/models")
      const second = api("/api/models")
      const outcome = Promise.allSettled([first, second])
      gate.reject(new Error("connection reset"))
      const settled = await outcome
      expect(settled.map((item) => item.status)).toEqual([
        "rejected",
        "rejected",
      ])
      expect(
        settled.map((item) => (item as PromiseRejectedResult).reason.message),
      ).toEqual(["connection reset", "connection reset"])
      await tick()
      fetch.answer(() => Promise.resolve(Response.json({ models: [] })))
      expect(await api<{ models: unknown[] }>("/api/models")).toEqual({
        models: [],
      })
      expect(fetch.calls).toHaveLength(2)
    } finally {
      fetch.restore()
    }
  })
})

describe("getJson", () => {
  test("answers the body on OK and `HTTP <status>` otherwise", async () => {
    const fetch = stubFetch()
    try {
      fetch.answer(() => Promise.resolve(Response.json({ a: 1 })))
      expect(
        await getJson<{ a: number }>("/api/opencode/session/status"),
      ).toEqual({ a: 1 })
      fetch.answer(() =>
        Promise.resolve(
          Response.json({ error: "desktop starting" }, { status: 503 }),
        ),
      )
      await expect(getJson("/api/opencode/session/status")).rejects.toThrow(
        "HTTP 503",
      )
    } finally {
      fetch.restore()
    }
  })

  test("shares one request with api() for the same address", async () => {
    const fetch = stubFetch()
    const gate = deferred<Response>()
    fetch.answer(() => gate.promise)
    try {
      const status = getJson<{ type: string }>("/api/opencode/session/status")
      const parsed = api<{ type?: string }>("/api/opencode/session/status")
      expect(fetch.calls).toHaveLength(1)
      gate.resolve(Response.json({ type: "idle" }))
      expect(await status).toEqual({ type: "idle" })
      expect(await parsed).toEqual({ type: "idle" })
    } finally {
      fetch.restore()
    }
  })

  test("api() still surfaces a structured error body", async () => {
    const fetch = stubFetch()
    try {
      fetch.answer(() =>
        Promise.resolve(
          Response.json({ error: "team_locked" }, { status: 403 }),
        ),
      )
      const caught = (await api("/api/keys").catch(
        (error: unknown) => error,
      )) as ApiHttpError
      expect(caught).toBeInstanceOf(ApiHttpError)
      expect(caught.status).toBe(403)
      expect(caught.body.error).toBe("team_locked")
    } finally {
      fetch.restore()
    }
  })
})
