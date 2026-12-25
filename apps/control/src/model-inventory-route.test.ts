import { expect, setSystemTime, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { EventHub } from "./events"
import { sha256 } from "./passwords"
import { createServer } from "./server"
import { saveTeamConfig } from "./team"

// Exercise both HTTP hops. Redirect only the expected vendor request to
// loopback; never let fixture credentials reach an external host.
async function exercise(
  run: (ctx: {
    read: (suffix?: string, status?: number) => Promise<Record<string, unknown>>
    reply: (fn: (req: Request) => Response | Promise<Response>) => void
    rotate: (apiKey: string, baseUrl?: string) => void
    calls: string[]
    revoke: () => void
  }) => Promise<void>,
) {
  const db = openDatabase(":memory:")
  const http = globalThis.fetch
  const calls: string[] = []
  let respond: (req: Request) => Response | Promise<Response> = () =>
    Response.json({ data: [{ id: "gpt-image-1" }] })
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      calls.push(req.headers.get("authorization") ?? "")
      return respond(req)
    },
  })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new EventHub(async () => null),
    { port: 0 },
  )
  try {
    db.createUser({
      id: "u",
      role: "user",
      email: "u@example.org",
      createdAt: 1,
      passwordHash: "unused",
      disabled: false,
      mustChangePassword: false,
      marketplaceApiKey: null,
    })
    db.createSession({
      id: "s",
      userId: "u",
      tokenHash: sha256("test"),
      expiresAt: Date.now() + 172800000,
    })
    const rotate = (apiKey: string, baseUrl = "") =>
      db.setUserKey("u", "openai", {
        apiKey,
        baseUrl,
        accountId: "",
        gatewayId: "",
        gatewaySlug: "",
        gatewayToken: "",
      })
    rotate("old-secret")
    globalThis.fetch = Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url) !== "https://api.openai.com/v1/models") {
          calls.push("unexpected destination")
          throw Error("unexpected destination")
        }
        return http(upstream.url, init)
      },
      { preconnect: http.preconnect },
    )
    const read = async (suffix = "", status = 200) => {
      const r = await http(
        `http://127.0.0.1:${server.port}/api/model-inventory?kind=image&provider=openai&scope=personal${suffix}`,
        { headers: { cookie: "ob_session=test" } },
      )
      expect(r.status).toBe(status)
      expect(r.headers.get("cache-control")).toBe("no-store")
      const body = await r.text()
      expect(body).not.toContain("secret")
      return JSON.parse(body)
    }
    await run({
      read,
      rotate,
      calls,
      reply: (fn) => {
        respond = fn
      },
      revoke: () => db.deleteSession("s"),
    })
  } finally {
    setSystemTime()
    globalThis.fetch = http
    upstream.stop(true)
    server.stop(true)
    db.close()
  }
}

test("rejects ambiguous requests and mismatched vault endpoints; rechecks rotation and logout before publishing", () =>
  exercise(async ({ read, rotate, calls, reply, revoke }) => {
    for (const extra of [
      "&provider=openai",
      "&scope=team",
      "&apiKey=secret",
      "&refresh=1&refresh=1",
    ])
      await read(extra, 400)
    rotate("old-secret", "https://secret.invalid/v1")
    expect((await read()).status).toBe("builtin")
    expect(calls).toEqual([])
    rotate("old-secret")
    reply(() => {
      rotate("new-secret")
      return Response.json({ data: [{ id: "gpt-image-old" }] })
    })
    expect(await read()).toEqual({
      status: "failed",
      models: [],
      updatedAt: null,
      source: "vault",
      hasVaultKey: true,
      hasAccountId: false,
    })
    reply(() => Response.json({ data: [{ id: "gpt-image-new" }] }))
    expect((await read()).models).toEqual([{ id: "gpt-image-new" }])
    rotate("old-secret")
    reply(() => {
      revoke()
      return Response.json({ data: [{ id: "gpt-image-old" }] })
    })
    await read("", 401)
    expect(calls).toEqual([
      "Bearer old-secret",
      "Bearer new-secret",
      "Bearer old-secret",
    ])
  }))

test("TTL, automatic backoff, malformed and secret-bearing pages, hard stale expiry", () =>
  exercise(async ({ read, calls, reply }) => {
    const live = await read()
    const cached = { ...live, status: "cached", error:"invalid" }
    const at = Number(live.updatedAt)
    setSystemTime(at + 899999)
    expect(await read()).toEqual({...live,status:"cached"})
    expect(calls.length).toBe(1)
    setSystemTime(at + 900000)
    reply(() => new Response("{secret"))
    expect(await read()).toEqual(cached)
    setSystemTime(at + 929999)
    expect(await read("&refresh=1")).toEqual(cached)
    expect(await read()).toEqual(cached)
    expect(calls.length).toBe(2)
    setSystemTime(at + 930000)
    reply(() =>
      Response.json({
        data: [{ id: "gpt-image-2", display_name: "old-secret" }],
      }),
    )
    expect(await read()).toEqual(cached)
    expect(calls.length).toBe(3)
    reply(() => new Response("secret", { status: 503 }))
    setSystemTime(at + 86400000)
    expect(await read()).toMatchObject({
      status: "failed",
      error: "upstream",
      models: [],
      updatedAt: null,
    })
  }))

test("failure classification covers rate_limited, invalid, timeout, network and never logs secrets", async () => {
  const db = openDatabase(":memory:")
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new EventHub(async () => null),
    { port: 0 },
  )
  const http = globalThis.fetch
  const realWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  let nextFetch: () => Promise<Response> = async () =>
    new Response("secret-rate-limit", { status: 429 })
  try {
    db.createUser({
      id: "u",
      role: "user",
      email: "u@example.org",
      createdAt: 1,
      passwordHash: "unused",
      disabled: false,
      mustChangePassword: false,
      marketplaceApiKey: null,
    })
    db.createSession({
      id: "s",
      userId: "u",
      tokenHash: sha256("test"),
      expiresAt: Date.now() + 172800000,
    })
    db.setUserKey("u", "openai", {
      apiKey: "old-secret",
      baseUrl: "",
      accountId: "",
      gatewayId: "",
      gatewaySlug: "",
      gatewayToken: "",
    })
    globalThis.fetch = Object.assign(
      async () => nextFetch(),
      { preconnect: http.preconnect },
    )
    const read = async () => {
      const r = await http(
        `http://127.0.0.1:${server.port}/api/model-inventory?kind=image&provider=openai&scope=personal`,
        { headers: { cookie: "ob_session=test" } },
      )
      expect(r.status).toBe(200)
      const body = await r.text()
      expect(body).not.toContain("secret")
      return JSON.parse(body)
    }
    expect(await read()).toMatchObject({
      status: "failed",
      error: "rate_limited",
    })
    setSystemTime(Date.now() + 31000)
    nextFetch = async () => new Response("{secret-broken-json")
    expect(await read()).toMatchObject({
      status: "failed",
      error: "invalid",
    })
    setSystemTime(Date.now() + 31000)
    nextFetch = async () => {
      const err = new Error("secret-timeout-detail")
      err.name = "TimeoutError"
      throw err
    }
    expect(await read()).toMatchObject({
      status: "failed",
      error: "timeout",
    })
    setSystemTime(Date.now() + 31000)
    nextFetch = async () => {
      throw new Error("Invalid TLS handshake secret-net-detail")
    }
    expect(await read()).toMatchObject({
      status: "failed",
      error: "network",
    })
    expect(warnings.length).toBe(4)
    for (const line of warnings) {
      expect(line).not.toContain("secret")
    }
  } finally {
    setSystemTime()
    console.warn = realWarn
    globalThis.fetch = http
    server.stop(true)
    db.close()
  }
})

test("invalid Cloudflare account ID reports invalid_account without hitting network", async () => {
  const db = openDatabase(":memory:")
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new EventHub(async () => null),
    { port: 0 },
  )
  const http = globalThis.fetch
  let externalCalls = 0
  try {
    db.createUser({
      id: "u",
      role: "user",
      email: "u@example.org",
      createdAt: 1,
      passwordHash: "unused",
      disabled: false,
      mustChangePassword: false,
      marketplaceApiKey: null,
    })
    db.createSession({
      id: "s",
      userId: "u",
      tokenHash: sha256("test"),
      expiresAt: Date.now() + 3600_000,
    })
    db.setUserKey("u", "cloudflare", {
      apiKey: "cf-secret-token",
      accountId: "../bad-account",
      gatewayId: "",
      gatewaySlug: "",
      gatewayToken: "",
      baseUrl: "",
    })
    globalThis.fetch = Object.assign(
      async () => {
        externalCalls++
        throw new Error("should not fetch")
      },
      { preconnect: http.preconnect },
    )
    const res = await http(
      `http://127.0.0.1:${server.port}/api/model-inventory?scope=personal&kind=stt&provider=cloudflare-stt`,
      { headers: { cookie: "ob_session=test" } },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      status: "failed",
      error: "invalid_account",
      models: [],
      updatedAt: null,
      source: "vault",
      hasVaultKey: true,
      hasAccountId: true,
    })
    expect(externalCalls).toBe(0)
  } finally {
    globalThis.fetch = http
    server.stop(true)
    db.close()
  }
})

test("a superseded 401 still invalidates the old credential without setting a cooldown", () =>
  exercise(async ({ read, rotate, calls, reply }) => {
    expect((await read()).status).toBe("live")
    reply(() => {
      rotate("new-secret")
      return new Response(null, { status: 401 })
    })
    expect((await read("&refresh=1")).status).toBe("failed")
    rotate("old-secret")
    reply(() => new Response(null, { status: 503 }))
    expect(await read()).toMatchObject({ status: "failed", error: "upstream" })
    expect(calls).toHaveLength(3)
  }))

for (const [status, expectedError] of [
  [401, "unauthorized"],
  [403, "forbidden"],
] as const)
  test(`upstream ${status} invalidates both caches even inside TTL`, () =>
    exercise(async ({ read, calls, reply }) => {
      expect((await read()).status).toBe("live")
      reply(() => new Response("old-secret", { status }))
      const failed = {
        source: "vault",
        hasVaultKey: true,
        status: "failed",
        error: expectedError,
        hasAccountId: false,
        models: [],
        updatedAt: null,
      }
      expect(await read("&refresh=1")).toEqual(failed)
      expect(await read()).toEqual(failed)
      expect(calls.length).toBe(2)
      setSystemTime(Date.now() + 31000)
      reply(() => new Response("secret", { status: 503 }))
      expect(await read()).toEqual({ ...failed, error: "upstream" })
      expect(calls.length).toBe(3)
    }))

test("session inventory isolates probes, coalesces refreshes and retains last good on failure", async () => {
  const db = openDatabase(":memory:")
  const hub = new EventHub(async () => null)
  const server = createServer(db, {} as never, "127.0.0.1", hub, { port: 0 })
  const http = globalThis.fetch
  const key = {
    apiKey: "vault-secret",
    accountId: "",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
    baseUrl: "",
  }
  let calls = 0
  let fail = false
  const get = async (
    id = "member",
    scope = "personal",
    suffix = "",
    status = 200,
  ) => {
    const res = await http(
      `http://127.0.0.1:${server.port}/api/model-inventory?scope=${scope}&kind=image&provider=openai${suffix}`,
      {
        headers: { cookie: `ob_session=${id}` },
      },
    )
    expect(res.status).toBe(status)
    expect(res.headers.get("cache-control")).toBe("no-store")
    const text = await res.text()
    expect(text).not.toContain("secret")
    return JSON.parse(text)
  }
  try {
    for (const role of ["admin", "user"] as const) {
      const id = role === "admin" ? "admin" : "member"
      db.createUser({
        id,
        role,
        email: `${id}@example.org`,
        createdAt: Date.now(),
        passwordHash: "unused",
        disabled: false,
        mustChangePassword: false,
        marketplaceApiKey: null,
      })
      db.createSession({
        id,
        userId: id,
        tokenHash: sha256(id),
        expiresAt: Date.now() + 3600_000,
      })
    }
    globalThis.fetch = Object.assign(
      async () => {
        calls++
        await Bun.sleep(20)
        if (fail) throw Error("vault-secret")
        return Response.json({ data: [{ id: "gpt-image-2" }] })
      },
      { preconnect: http.preconnect },
    )
    await get("anonymous", "personal", "", 401)
    await get("member", "team", "", 403)
    await get("member", "personal", "&refresh=true", 400)
    expect(await get()).toEqual({
      source: "none",
      hasVaultKey: false,
      status: "missing",
      hasAccountId: false,
      models: [],
      updatedAt: null,
    })
    expect(calls).toBe(0)
    for (const id of ["member", "admin"]) db.setUserKey(id, "openai", key)
    db.setTeamKey("openai", key)
    const live = await get()
    expect(live).toEqual({
      source: "vault",
      hasVaultKey: true,
      status: "live",
      hasAccountId: false,
      models: [{ id: "gpt-image-2" }],
      updatedAt: expect.any(Number),
    })
    expect((await get()).status).toBe("cached")
    expect((await get("admin")).status).toBe("live")
    expect((await get("admin", "team")).status).toBe("live")
    expect(calls).toBe(3)
    const refresh = () => get("member", "personal", "&refresh=1")
    const [a, b] = await Promise.all([refresh(), refresh()])
    expect(a.status).toBe("live")
    expect(b).toEqual(a)
    const cached = { ...a, status: "cached" }
    expect(await refresh()).toEqual(cached)
    expect(calls).toBe(4)
    fail = true
    setSystemTime(a.updatedAt + 900_000)
    expect(await get()).toEqual({...cached,error:"network"})
    expect(calls).toBe(5)
    db.setUserKey("member", "openai", { ...key, apiKey: "rotated-secret" })
    expect(await get()).toMatchObject({
      status: "failed",
      models: [],
      updatedAt: null,
    })
    saveTeamConfig(db, { mode: "team" })
    await get("member", "personal", "&refresh=1", 403)
    expect(calls).toBe(6)
  } finally {
    setSystemTime()
    globalThis.fetch = http
    server.stop(true)
    db.close()
  }
})
