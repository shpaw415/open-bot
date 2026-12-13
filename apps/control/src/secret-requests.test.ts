import { expect, setSystemTime, test } from "bun:test"
import { executeSecret, SecretRequests } from "./secret-requests"

const origin = "https://dashboard.test"
const sessionId = "ses_123"
const token = "synthetic_credential_abc123"
const request = { sessionId, operation: "cloudflare.token.verify" }

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { ProtectedVault, slots } from "./protected-vault"

function fixture(ttl?: number, vault?: ProtectedVault) {
  const notices: string[] = []
  let count = 0
  const bucket = new SecretRequests(
    async (_, value) => {
      count++
      throw Error(value)
    },
    ttl,
    vault,
    async () => ["8.8.8.8"],
  )
  const agent = {
    origin: null,
    userId: "u",
    valid: async () => true,
    changed: () => {},
    wake: (_: string, text: string) => notices.push(text),
  }
  const dashboard = { ...agent, origin }
  async function call(
    path: string,
    ctx: Parameters<SecretRequests["handle"]>[2],
    data?: unknown,
  ) {
    const url = new URL(`/api/secrets/requests${path}`, origin)
    const body = JSON.stringify(data)
    return bucket.handle(
      new Request(url, {
        method: body ? "POST" : "GET",
        headers: {
          origin,
          "content-type": "application/json",
          "content-length": String(body?.length ?? 0),
        },
        body,
      }),
      url,
      ctx,
    )
  }
  async function create() {
    const res = await call("", agent, request)
    expect(res.status).toBe(201)
    return `/${((await res.json()) as { id: string }).id}`
  }
  return { call, create, bucket, agent, dashboard, notices, count: () => count }
}

test("approval is atomic; exception text cannot reach a wake, response or listing", async () => {
  const f = fixture()
  const id = await f.create()
  const send = () => f.call(`${id}/submit`, f.dashboard, { sessionId, token })
  const results = await Promise.all([send(), send()])
  expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  expect(f.count()).toBe(1)
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("unknown")
  expect(f.notices[0]).not.toContain(token)
  for (const r of [
    ...results,
    await f.call(`?sessionId=${sessionId}`, f.agent),
  ])
    expect(await r.text()).not.toContain(token)
  f.bucket.clear()
})
test("approval requires owner, chat, origin and dashboard principal; decline burns it", async () => {
  const f = fixture()
  expect(
    (await f.call("", f.agent, { ...request, url: "https://other.test" }))
      .status,
  ).toBe(400)
  const id = await f.create()
  const submit = `${id}/submit`
  for (const ctx of [
    f.agent,
    { ...f.dashboard, origin: "https://other.test" },
    { ...f.dashboard, userId: "other" },
  ])
    expect((await f.call(submit, ctx, { sessionId, token })).ok).toBe(false)
  expect(
    (await f.call(submit, f.dashboard, { sessionId: "ses_other", token }))
      .status,
  ).toBe(403)
  expect((await f.call(`${id}/decline`, f.dashboard, { sessionId })).ok).toBe(
    true,
  )
  expect((await f.call(submit, f.dashboard, { sessionId, token })).status).toBe(
    409,
  )
  expect(f.count()).toBe(0)
  f.bucket.clear()
})
test("expiry wakes once and deleted chats leave no request", async () => {
  const f = fixture(10)
  const id = await f.create()
  await Bun.sleep(30)
  expect(f.notices[0]).toContain("expired")
  expect(
    (await f.call(`${id}/submit`, f.dashboard, { sessionId, token })).status,
  ).toBe(409)
  f.bucket.clear("u", sessionId)
  expect((await f.call(id, f.agent)).status).toBe(404)
})
test("encrypted API links persist, stay provider-bound and invalidate outstanding approvals", async () => {
  const dir = mkdtempSync(`${tmpdir()}/ob-vault-`)
  const reopen = () => new ProtectedVault(`${dir}/data`, `${dir}/keys`)
  const f = fixture(undefined, reopen())
  const slot = slots[0],
    target = slot.target
  try {
    const start = async (
      operation: string,
      destination = target as string,
      source = "",
    ) => {
      const res = await f.call("", f.agent, {
        operation,
        target: destination,
        source,
        sessionId,
      })
      expect(res.status).toBe(201)
      return `/${((await res.json()) as { id: string }).id}/submit`
    }
    for (const operation of ["vault.store", "vault.link"]) {
      const path = await start(
        operation,
        operation === "vault.store" ? "protected/github" : target,
      )
      const res = await f.call(path, f.dashboard, {
        sessionId,
        token: operation === "vault.store" ? token : undefined,
      })
      const text = await res.text()
      expect(text).not.toContain(token)
      expect(JSON.parse(text).status).toBe("accepted")
    }
    expect(
      readFileSync(
        `${dir}/data/${readdirSync(`${dir}/data`)[0]}/github`,
      ).includes(token),
    ).toBe(false)
    const vault = reopen(),
      meta = vault.metadata("u", slot)
    expect(vault.apply("u", slot, meta.revision, "use")).toBe(token)
    expect(vault.metadata("other", slot).revision).toBeNull()
    expect(
      (await f.call("", f.agent, { ...request, source: target })).status,
    ).toBe(400)
    const path = await start("github.repo.check", "owner/repo", target)
    vault.apply("u", slot, meta.revision, "revoke")
    expect(
      await (await f.call(path, f.dashboard, { sessionId })).text(),
    ).toContain("refused")
    expect(f.count()).toBe(0)
  } finally {
    f.bucket.clear()
    rmSync(dir, { recursive: true, force: true })
  }
})
test("application scopes survive reopen and expire during pending approval", async () => {
  const dir = mkdtempSync(`${tmpdir()}/app-vault-`)
  const reopen = () => new ProtectedVault(`${dir}/data`, `${dir}/keys`)
  const f = fixture(undefined, reopen())
  const target = "quick-tool/inventory/READ_KEY"
  const store = {
    sessionId,
    operation: "vault.store",
    target,
    destination: "https://inventory.example.org/api/items",
    method: "GET",
    expiresIn: 90,
  }
  const use = { sessionId, operation: "quick-tool.use", source: target }
  async function start(input: unknown) {
    const res = await f.call("", f.agent, input)
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string; url: string; method: string }
  }
  try {
    for (const change of [
      { target: slots[0].target },
      { expiresIn: 0 },
      { method: "PATCH" },
      { destination: "http://localhost/" },
      { destination: "https://api.github.com/user" },
    ])
      expect((await f.call("", f.agent, { ...store, ...change })).status).toBe(
        400,
      )
    const first = await start(store)
    expect(reopen().application("u", target)).toBeNull()
    expect(
      await (
        await f.call(`/${first.id}/submit`, f.dashboard, { sessionId, token })
      ).text(),
    ).toContain("accepted")
    const list = reopen().list("u")
    expect(list).toHaveLength(3)
    expect(list[2]?.target).toBe("api/inventory/READ_KEY")
    expect(reopen().application("u", "api/inventory/READ_KEY")).toEqual(
      reopen().application("u", target),
    )
    expect(JSON.stringify(list)).not.toContain(token)
    expect(reopen().application("other", target)).toBeNull()
    for (const change of [
      { source: slots[0].target },
      { method: "POST" },
      { source: target + "2" },
    ])
      expect((await f.call("", f.agent, { ...use, ...change })).status).toBe(
        400,
      )
    const call = await start(use)
    expect(call.url).toBe(store.destination)
    expect(call.method).toBe("GET")
    await f.call(`/${call.id}/submit`, f.dashboard, { sessionId })
    expect(f.count()).toBe(1)
    const pending = await start(use)
    setSystemTime(new Date(Date.now() + 100000))
    expect(
      await (
        await f.call(`/${pending.id}/submit`, f.dashboard, { sessionId })
      ).text(),
    ).toContain("refused")
    expect(f.count()).toBe(1)
    expect((await f.call("", f.agent, use)).status).toBe(400)
  } finally {
    setSystemTime()
    f.bucket.clear()
    rmSync(dir, { recursive: true, force: true })
  }
})
test("custom header is bound at save; only public data varies at approval", async () => {
  const dir = mkdtempSync(`${tmpdir()}/app-http-`)
  const f = fixture(undefined, new ProtectedVault(`${dir}/data`, `${dir}/keys`))
  const target = "api/inventory/API_KEY"
  const destination = "https://inventory.example.org/products"
  const store = {
    sessionId,
    target,
    destination,
    method: "GET",
    operation: "vault.store",
    expiresIn: 3600,
    authHeader: "X-API-Key",
  }
  const use = { sessionId, source: target, operation: "api.request" }
  async function submit(input: unknown, save = false) {
    const res = await f.call("", f.agent, input)
    expect(res.status).toBe(201)
    const card = (await res.json()) as {
      id: string
      url: string
      jsonBody?: string
      vault: { slot: { binding: { authHeader: string } } }
    }
    expect(card.vault.slot.binding.authHeader).toBe("X-API-Key")
    await f.call(`/${card.id}/submit`, f.dashboard, {
      sessionId,
      token: save ? token : undefined,
    })
    return card
  }
  try {
    for (const authHeader of ["Host", "X-Key\r\nOther-Key", "Content-Length"])
      expect((await f.call("", f.agent, { ...store, authHeader })).status).toBe(
        400,
      )
    await submit(store, true)
    for (const change of [
      { authHeader: "Other-Key" },
      { json: "{}" },
      { query: ["missing"] },
    ])
      expect((await f.call("", f.agent, { ...use, ...change })).status).toBe(
        400,
      )
    const get = await submit({ ...use, query: ["q=a & b", "tag=1", "tag=2"] })
    expect(get.url).toBe(`${destination}?q=a+%26+b&tag=1&tag=2`)
    await submit({ ...store, method: "POST" }, true)
    expect((await f.call("", f.agent, { ...use, query: ["q=a"] })).status).toBe(
      400,
    )
    const post = await submit({ ...use, json: '{"count": 2}' })
    expect(post.jsonBody).toBe('{"count":2}')
    expect(f.count()).toBe(2)
  } finally {
    f.bucket.clear()
    rmSync(dir, { recursive: true, force: true })
  }
})
test("multiple endpoints require explicit selection and never mix methods and paths", async () => {
  const dir = mkdtempSync(`${tmpdir()}/routes-`)
  const vault = new ProtectedVault(`${dir}/data`, `${dir}/keys`)
  const f = fixture(undefined, vault)
  const target = "api/shop/API_KEY"
  const endpoints = [
    "GET https://api.example.org/items",
    "POST https://api.example.org/orders",
  ]
  const store = {
    sessionId,
    operation: "vault.store",
    target,
    endpoints,
    expiresIn: 3600,
  }
  const use = { sessionId, operation: "api.request", source: target }
  try {
    for (const extra of [
      endpoints[0],
      "GET http://localhost/test",
      "GET https://api.example.org/*",
    ])
      expect(
        (
          await f.call("", f.agent, {
            ...store,
            endpoints: [...endpoints, extra],
          })
        ).status,
      ).toBe(400)
    const save = await f.call("", f.agent, store)
    expect(save.status).toBe(201)
    const { id } = (await save.json()) as { id: string }
    await f.call(`/${id}/submit`, f.dashboard, { sessionId, token })
    expect(vault.application("u", target)?.binding.endpoints).toEqual(endpoints)
    for (const endpoint of [
      undefined,
      "GET https://api.example.org/orders",
      "POST https://api.example.org/items",
    ])
      expect((await f.call("", f.agent, { ...use, endpoint })).status).toBe(400)
    const post = await f.call("", f.agent, {
      ...use,
      endpoint: endpoints[1],
      json: '{"quantity":2}',
    })
    expect(await post.json()).toMatchObject({
      method: "POST",
      url: "https://api.example.org/orders",
      jsonBody: '{"quantity":2}',
    })
  } finally {
    f.bucket.clear()
    rmSync(dir, { recursive: true, force: true })
  }
})
test("trusted curl reads stdin and discards a reflected credential", async () => {
  let auth: string | null = null
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      auth = req.headers.get("authorization")
      return new Response(auth)
    },
  })
  try {
    expect(
      await executeSecret(
        {
          label: "GitHub token",
          action: "test",
          method: "GET",
          url: server.url.href,
        },
        token,
      ),
    ).toBe("accepted")
    expect(String(auth)).toBe(`Bearer ${token}`)
  } finally {
    server.stop(true)
  }
})
