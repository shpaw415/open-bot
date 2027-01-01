import { expect, setSystemTime, test } from "bun:test"
import { parseCouncilReceipt } from "../../web/src/council-receipt"
import type { PluginSecretTarget } from "./secret-requests"
import { executeSecret, SecretRequests } from "./secret-requests"

const origin = "https://dashboard.test"
const sessionId = "ses_123"
const token = "synthetic_credential_abc123"
const request = { sessionId, operation: "cloudflare.token.verify" }

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { ProtectedVault, slots } from "./protected-vault"

type PluginRow = {
  pluginId: string
  pluginName: string
  vaultSlugs: string[]
  configKeys: string[]
  state: { vault: Record<string, string>; config: Record<string, string> }
  gone?: boolean
}
const pluginFixture = () => {
  const plugins = new Map<string, PluginRow>()
  const writes: { target: PluginSecretTarget; token: string; meta: unknown }[] =
    []
  let moveRevision = false
  const adapter = {
    target: (
      owner: string,
      pluginId: string,
      kind: "vault" | "config",
      key: string,
    ): PluginSecretTarget | null => {
      const row = plugins.get(`${owner}/${pluginId}`)
      if (!row || row.gone) return null
      if (
        kind === "vault"
          ? !row.vaultSlugs.includes(key)
          : !row.configKeys.includes(key)
      )
        return null
      const stored =
        kind === "vault" ? row.state.vault[key] : row.state.config[key]
      const suffix = moveRevision ? "!moved" : ""
      return {
        pluginId,
        pluginName: row.pluginName,
        installation: "install-1",
        browserEligible: !stored,
        kind,
        key,
        revision: `${stored ? "set" : "empty"}:0${suffix}`,
      }
    },
    apply: async (
      owner: string,
      target: PluginSecretTarget,
      token: string,
      meta: unknown,
    ) => {
      writes.push({ target, token, meta })
      const row = plugins.get(`${owner}/${target.pluginId}`)
      if (!row || row.gone)
        return { result: "refused" as const, note: "unavailable" }
      const stored =
        target.kind === "vault"
          ? row.state.vault[target.key]
          : row.state.config[target.key]
      if (
        `${stored ? "set" : "empty"}:0${moveRevision ? "!moved" : ""}` !==
        target.revision
      )
        return { result: "refused" as const, note: "moved" }
      if (target.kind === "vault") row.state.vault[target.key] = token
      else row.state.config[target.key] = token
      return { result: "accepted" as const }
    },
  }
  return {
    plugins,
    writes,
    adapter,
    add: (
      owner: string,
      pluginId: string,
      pluginName = "Weather Pro",
      vaultSlugs: string[] = ["weather-key"],
      configKeys: string[] = ["apiKey"],
    ) => {
      const row: PluginRow = {
        pluginId,
        pluginName,
        vaultSlugs,
        configKeys,
        state: { vault: {}, config: {} },
      }
      plugins.set(`${owner}/${pluginId}`, row)
      return row
    },
    moved: (value: boolean) => {
      moveRevision = value
    },
  }
}

function fixture(
  ttl?: number,
  vault?: ProtectedVault,
  send?: ConstructorParameters<typeof SecretRequests>[4],
) {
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
    send,
  )
  const pf = pluginFixture()
  const agent = {
    origin: null,
    userId: "u",
    valid: async () => true,
    changed: () => {},
    wake: (_: string, text: string) => notices.push(text),
    plugins: pf.adapter,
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
  return {
    call,
    create,
    bucket,
    agent,
    dashboard,
    notices,
    count: () => count,
    pf,
  }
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
  expect(parseCouncilReceipt(f.notices[0] ?? "", "en")).toEqual({
    title: "Secure request",
    label: "Result unknown",
    tone: "warning",
  })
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
  expect(parseCouncilReceipt(f.notices[0] ?? "", "fr")).toEqual({
    title: "Demande sécurisée",
    label: "Déclinée",
    tone: "warning",
  })
  f.bucket.clear()
})
test("expiry wakes once and deleted chats leave no request", async () => {
  const f = fixture(10)
  const id = await f.create()
  await Bun.sleep(30)
  expect(f.notices[0]).toContain("expired")
  expect(parseCouncilReceipt(f.notices[0] ?? "", "en")).toEqual({
    title: "Secure request",
    label: "Expired",
    tone: "warning",
  })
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
      { source: `${target}2` },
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
test("only dashboard consent grants headless scoped calls; uses survive reopen and revocation", async () => {
  const root = mkdtempSync(`${tmpdir()}/automation-`)
  const open = () => new ProtectedVault(root, `${root}/keys`)
  let sends = 0
  const { bucket, call, agent, dashboard } = fixture(
    undefined,
    open(),
    async (op, key, ip) => {
      sends++
      if (ip !== "8.8.8.8" || key !== token) throw Error("unexpected dispatch")
      return {
        status: 200,
        body: JSON.stringify({
          hidden: key,
          current: { temp: op.url.includes("echo") ? key : 10 },
        }),
      }
    },
  )
  const target = "api/weather/KEY"
  const source = "quick-tool/weather/KEY"
  const store = {
    sessionId,
    operation: "vault.store",
    target,
    method: "GET",
    destination: "https://api.example.org/weather",
    expiresIn: 120,
  }
  const grant = {
    parameters: ["city"],
    fields: ["current.temp"],
    untilRevoked: true,
    maxUses: 2,
  }
  const fetch = (city: string) =>
    call("/../fetch", agent, { source, query: [`city=${city}`] })
  async function save(automation?: typeof grant) {
    const { id } = (await (await call("", agent, store)).json()) as {
      id: string
    }
    const path = `/${id}/submit`
    expect(
      (await call(path, agent, { sessionId, token, automation })).status,
    ).toBe(403)
    expect(
      (
        await call(path, dashboard, {
          sessionId,
          token,
          automation: { ...grant, fields: ["x", "x.y"] },
        })
      ).status,
    ).toBe(400)
    expect(
      await (
        await call(path, dashboard, { sessionId, token, automation })
      ).json(),
    ).toMatchObject({ status: "accepted" })
  }
  try {
    expect(
      (await call("", agent, { ...store, automation: grant })).status,
    ).toBe(400)
    await save()
    expect((await fetch("a")).status).toBe(403)
    await save(grant)
    for (const extra of [
      { query: ["other=a"] },
      { query: ["city=a", "city=b"] },
      { endpoint: "GET https://example.org/" },
      { automation: grant },
    ])
      expect((await call("/../fetch", agent, { source, ...extra })).ok).toBe(
        false,
      )
    expect(
      (await call("/../fetch", { ...agent, userId: "other" }, { source })).ok,
    ).toBe(false)
    expect(sends).toBe(0)
    expect(await (await fetch("Montreal")).json()).toEqual({
      status: 200,
      data: { current: { temp: 10 } },
    })
    const echo = await fetch("echo")
    expect(echo.status).toBe(502)
    expect(await echo.text()).not.toContain(token)
    expect((await fetch("a")).status).toBe(403)
    const metadata = open()
      .list("u")
      .find((s) => s.target === target)
    expect(metadata).toMatchObject({ uses: 2, linked: false, exhausted: true })
    expect(JSON.stringify(metadata)).not.toContain("Montreal")
    await save({ ...grant, maxUses: 5 })
    const revoke = {
      target,
      revision: open()
        .list("u")
        .find((s) => s.target === target)?.revision,
      mode: "revoke",
    }
    expect((await call("/../vault", dashboard, revoke)).ok).toBe(true)
    expect((await fetch("a")).status).toBe(403)
    expect(
      (await call("", agent, { sessionId, operation: "vault.link", target }))
        .ok,
    ).toBe(false)
    await save({ ...grant, maxUses: 1 })
    expect(
      (await Promise.all([fetch("a"), fetch("b")])).filter((r) => r.ok),
    ).toHaveLength(1)
    expect(open().application("u", target)).toBeNull()
    expect(sends).toBe(3)
  } finally {
    bucket.clear()
    rmSync(root, { recursive: true, force: true })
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
test("plugin.store saves into the plugin's own configuration and never dispatches", async () => {
  const f = fixture()
  const row = f.pf.add("u", "weather-pro")
  const vaultRequest = {
    sessionId,
    operation: "plugin.store",
    target: "plugin/weather-pro",
    source: "weather-key",
    account: "acct_1",
  }
  const configRequest = {
    sessionId,
    operation: "plugin.store",
    target: "plugin/weather-pro",
    source: "config/apiKey",
  }
  for (const bad of [
    { ...vaultRequest, target: "plugin/Weather_Pro" },
    { ...vaultRequest, target: "weather-pro" },
    { ...vaultRequest, source: "undeclared" },
    { ...vaultRequest, source: "vault/other" },
    { ...configRequest, source: "config/notSecret", account: "a" },
    { ...vaultRequest, source: "", target: "plugin/weather-pro" },
    { ...vaultRequest, account: "bad account\n" },
    { ...vaultRequest, target: "plugin/missing-plugin" },
    {
      ...vaultRequest,
      destination: "https://api.example.org/x",
      expiresIn: 3600,
    },
  ])
    expect((await f.call("", f.agent, bad)).status).toBe(400)
  expect(f.count()).toBe(0)
  const res = await f.call("", f.agent, vaultRequest)
  expect(res.status).toBe(201)
  const card = (await res.json()) as {
    id: string
    label: string
    action: string
    url: string
    method: string
  }
  expect(card.label).toBe("Weather Pro · vault key")
  expect(card.action).toBe("Save API key for Weather Pro (weather-key)")
  expect(card.url).toBe("plugin/weather-pro/weather-key")
  expect(card.method).toBe("POST")
  expect(JSON.stringify(card)).not.toContain(token)
  const submit = await f.call(`/${card.id}/submit`, f.dashboard, {
    sessionId,
    token,
  })
  expect((await submit.json()).status).toBe("accepted")
  expect(row.state.vault["weather-key"]).toBe(token)
  expect(f.pf.writes[0]?.meta).toEqual({
    account: "acct_1",
    baseUrl: undefined,
  })
  expect(f.notices[0]).toContain("accepted")
  expect(f.notices[0]).not.toContain(token)
  expect(parseCouncilReceipt(f.notices[0] ?? "", "en")).toEqual({
    title: "Secure request",
    label: "Accepted",
    tone: "success",
  })

  // Secret-typed config setting path, plus the token never reaches execute.
  const configRes = await f.call("", f.agent, configRequest)
  expect(configRes.status).toBe(201)
  const configCard = (await configRes.json()) as { id: string; label: string }
  expect(configCard.label).toBe("Weather Pro · setting")
  await f.call(`/${configCard.id}/submit`, f.dashboard, { sessionId, token })
  expect(row.state.config.apiKey).toBe(token)
  expect(f.count()).toBe(0)
  f.bucket.clear()
})
const keySite = "https://console.weather.test"
const keyRequest = {
  sessionId,
  operation: "plugin.store",
  target: "plugin/weather-pro",
  source: "weather-key",
  keySite,
}
const approval = { sessionId, origin: keySite }
const keySave = { ...approval, key: token }

test("only the owner can authorize one browser key, with no private input or automatic dispatch", async () => {
  const f = fixture()
  const row = f.pf.add("u", "weather-pro")
  try {
    for (const site of [
      "http://example.org",
      "https://user@example.org",
      "https://example.org/path",
      "https://example.org?x",
      "https://127.0.0.1",
      "https://xn--p.test",
      "https://github.com",
    ])
      expect(
        (await f.call("", f.agent, { ...keyRequest, keySite: site })).status,
      ).toBe(400)
    for (const invalid of [
      { ...request, keySite },
      { ...keyRequest, baseUrl: keySite },
      { ...keyRequest, account: "a" },
    ])
      expect((await f.call("", f.agent, invalid)).status).toBe(400)
    const card = await (await f.call("", f.agent, keyRequest)).json()
    const path = "/" + card.id
    const approve = () => f.call(path + "/browser", f.dashboard, approval)
    const save = () => f.call(path + "/plugin-key", f.agent, keySave)
    expect((await save()).status).toBe(409)
    expect((await f.call(path + "/browser", f.agent, approval)).status).toBe(
      403,
    )
    expect((await f.call(path + "/browser", f.dashboard, keySave)).status).toBe(
      400,
    )
    expect(
      (
        await f.call(
          path + "/browser",
          { ...f.dashboard, userId: "other" },
          approval,
        )
      ).status,
    ).toBe(404)
    expect(
      (await Promise.all([approve(), approve()])).map((r) => r.status).sort(),
    ).toEqual([200, 409])
    expect(f.notices).toHaveLength(1)
    expect(parseCouncilReceipt(f.notices[0]!, "en")?.label).toBe(
      "One key approved",
    )
    expect(f.pf.writes).toHaveLength(0)
    expect(
      (await f.call(path + "/submit", f.dashboard, { sessionId, token }))
        .status,
    ).toBe(409)
    expect(
      (await f.call(path + "/plugin-key", f.dashboard, keySave)).status,
    ).toBe(403)
    for (const bad of [
      { sessionId: "ses_other" },
      { origin: "https://other.test" },
      { source: "new" },
      { key: "bad key" },
      { key: "x".repeat(8193) },
    ])
      expect(
        (await f.call(path + "/plugin-key", f.agent, { ...keySave, ...bad }))
          .status,
      ).toBe(400)
    const results = await Promise.all([save(), save()])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(row.state.vault["weather-key"]).toBe(token)
    expect(f.pf.writes).toHaveLength(1)
    expect(f.notices).toHaveLength(1)
    expect(f.count()).toBe(0)
    for (const response of [...results, await f.call(path, f.agent)])
      expect(await response.text()).not.toContain(token)
    expect((await f.call("", f.agent, keyRequest)).status).toBe(400)
  } finally {
    f.bucket.clear()
  }
})

test("verification cancels only the approved request and private entry needs a new card", async () => {
  const f = fixture()
  f.pf.add("u", "weather-pro")
  try {
    const card = await (await f.call("", f.agent, keyRequest)).json()
    const path = "/" + card.id
    const approved = await (await f.call(path + "/browser", f.dashboard, approval)).json()
    expect(approved.expiresAt).toBe(card.expiresAt)
    expect(f.notices[0]).toContain("without using credentials, VNC or a screen marker")
    expect(f.notices[0]).toContain(`ob-secret cancel ${card.id} and confirm cancelled`)
    expect(f.notices[0]).toContain("Only if the user opts in")
    const cancel = () => {
      const url = new URL("/api/secrets/requests" + path, origin)
      return f.bucket.handle(new Request(url, { method: "DELETE" }), url, f.agent)
    }
    let resume!: (value: boolean) => void
    let started!: () => void
    const checking = new Promise<void>(resolve => { started = resolve })
    const saving = f.call(path + "/plugin-key", {
      ...f.agent,
      valid: () => new Promise<boolean>(resolve => { resume = resolve; started() }),
    }, keySave)
    await checking
    expect((await (await cancel()).json()).status).toBe("cancelled")
    resume(true)
    expect((await saving).status).toBe(409)
    expect((await f.call(path + "/plugin-key", f.agent, keySave)).status).toBe(409)
    expect((await f.call(path + "/submit", f.dashboard, { sessionId, token })).status).toBe(409)
    expect(f.notices).toHaveLength(1)
    expect(f.pf.writes).toHaveLength(0)
    const fresh = await (await f.call("", f.agent, { ...keyRequest, keySite: undefined })).json()
    expect(fresh.id).not.toBe(card.id)
    expect(fresh.plugin.keySite).toBeUndefined()
    expect((await f.call("/" + fresh.id + "/browser", f.dashboard, approval)).status).toBe(403)
    const saved = await f.call("/" + fresh.id + "/submit", f.dashboard, { sessionId, token })
    expect((await saved.json()).status).toBe("accepted")
    expect(f.pf.writes).toHaveLength(1)
    expect(f.notices.join(" ")).not.toContain(token)
  } finally {
    f.bucket.clear()
  }
})

test("browser approval cannot replace a saved key, survive cancellation or outlive the card", async () => {
  for (const reason of ["cancel", "expire", "change", "private", "ordinary"]) {
    const f = fixture()
    const row = f.pf.add("u", "weather-pro")
    try {
      const req = {
        ...keyRequest,
        source: "config/apiKey",
        keySite: reason === "ordinary" ? undefined : keySite,
      }
      const card = await (await f.call("", f.agent, req)).json()
      const path = "/" + card.id
      if (reason === "private") {
        expect(
          (
            await f.call(path + "/submit", f.dashboard, {
              sessionId,
              token: "private",
            })
          ).ok,
        ).toBe(true)
        expect(row.state.config.apiKey).toBe("private")
      }
      const approved = await f.call(path + "/browser", f.dashboard, approval)
      expect(approved.ok).toBe(!["private", "ordinary"].includes(reason))
      if (reason === "cancel")
        expect(
          (await f.call(path + "/decline", f.dashboard, { sessionId })).ok,
        ).toBe(true)
      if (reason === "expire") setSystemTime(card.expiresAt + 1)
      if (reason === "change") f.pf.moved(true)
      if (reason === "expire" || reason === "change") {
        expect((await f.call(path, f.agent)).status).toBe(409)
        expect((await f.call("", f.agent, request)).status).toBe(201)
        expect(f.notices).toHaveLength(1)
      }
      expect((await f.call(path + "/plugin-key", f.agent, keySave)).ok).toBe(
        false,
      )
      expect(row.state.config.apiKey).not.toBe(token)
    } finally {
      setSystemTime()
      f.bucket.clear()
    }
  }
})

test("plugin.store refuses stale values, unavailable plugins and bad tokens", async () => {
  const f = fixture()
  const row = f.pf.add("u", "weather-pro")
  const input = {
    sessionId,
    operation: "plugin.store",
    target: "plugin/weather-pro",
    source: "weather-key",
  }
  const make = async () => {
    const res = await f.call("", f.agent, input)
    expect(res.status).toBe(201)
    return `/${((await res.json()) as { id: string }).id}`
  }
  // Invalid token format refuses before anything is written and leaves the
  // request pending (a mistyped value must not burn the approval).
  let path = await make()
  expect(
    (
      await f.call(`${path}/submit`, f.dashboard, {
        sessionId,
        token: "bad token!",
      })
    ).status,
  ).toBe(400)
  expect(row.state.vault["weather-key"]).toBeUndefined()
  await f.call(`${path}/decline`, f.dashboard, { sessionId })
  // A value that moved between request and submit refuses without a write.
  path = await make()
  f.pf.moved(true)
  const stale = await f.call(`${path}/submit`, f.dashboard, {
    sessionId,
    token,
  })
  expect((await stale.json()).status).toBe("refused")
  expect(f.notices.at(-1)).toContain("moved")
  expect(parseCouncilReceipt(f.notices.at(-1) ?? "", "en")).toEqual({
    title: "Secure request",
    label: "Refused",
    tone: "danger",
  })
  expect(row.state.vault["weather-key"]).toBeUndefined()
  f.pf.moved(false)
  // Plugin uninstalled between request and submit refuses without a write.
  path = await make()
  row.gone = true
  const gone = await f.call(`${path}/submit`, f.dashboard, { sessionId, token })
  expect((await gone.json()).status).toBe("refused")
  expect(row.state.vault["weather-key"]).toBeUndefined()
  // Another owner's plugin is invisible to the request.
  row.gone = false
  expect(
    (
      await f.call(
        "",
        { ...f.agent, userId: "other" },
        {
          ...input,
          sessionId: "ses_other",
        },
      )
    ).status,
  ).toBe(400)
  f.bucket.clear()
})

test("#380 capabilities endpoint and vault headers detect stale ob-secret CLI", async () => {
  const f = fixture()
  try {
    const staleReq = new Request("http://control/api/secrets/capabilities", {
      method: "GET",
    })
    const staleRes = await f.bucket.handle(
      staleReq,
      new URL("http://control/api/secrets/capabilities"),
      f.agent,
    )
    expect(staleRes.status).toBe(200)
    expect(staleRes.headers.get("x-open-bot-cli-stale")).toBe("1")
    const staleBody = (await staleRes.json()) as {
      stale: boolean
      missing: string[]
      refreshGuidance: string
    }
    expect(staleBody.stale).toBe(true)
    expect(staleBody.missing).toContain("custom-slots")
    expect(staleBody.refreshGuidance).toContain("bun run images && bun run update")

    const freshReq = new Request("http://control/api/secrets/capabilities", {
      method: "GET",
      headers: {
        "x-open-bot-cli-capabilities":
          "custom-slots,endpoints,plugin-store,plugin-key-site,provider-store,fetch,list-vault,capabilities,github-git",
      },
    })
    const freshRes = await f.bucket.handle(
      freshReq,
      new URL("http://control/api/secrets/capabilities"),
      f.agent,
    )
    expect(freshRes.status).toBe(200)
    expect(freshRes.headers.get("x-open-bot-cli-stale")).toBeNull()
    expect(await freshRes.json()).toMatchObject({ stale: false, missing: [] })
  } finally {
    f.bucket.clear()
  }
})
