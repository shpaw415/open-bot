import { afterEach, expect, onTestFinished, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { searchSettings, webSearch } from "./web-search"

const original = globalThis.fetch
afterEach(() => {
  globalThis.fetch = original
})
const member = { id: "member", role: "user" } as const
const admin = { id: "admin", role: "admin" } as const
const accountId = "a".repeat(32)
const hit = { title: "Docs", url: "https://example.org/page#one" }
const result = { ...hit, snippet: "A snippet" }
const input = { query: "hello", limit: 2 }

function fixture() {
  const db = openDatabase(":memory:")
  onTestFinished(() => db.close())
  const calls: Request[] = []
  function upstream(reply: (request: Request) => Response) {
    globalThis.fetch = (async (url, init) => {
      const req = new Request(url, init)
      calls.push(req)
      return reply(req)
    }) as typeof fetch
  }
  const settings = (
    body?: object,
    actor: typeof member | typeof admin = member,
  ) =>
    searchSettings(
      new Request(
        "http://control/api/web-search/settings",
        body && {
          method: "PUT",
          body: JSON.stringify({ team: false, ...body }),
        },
      ),
      db,
      actor.id,
      () => ({ ...actor, disabled: false, mustChangePassword: false }),
    )
  const run = (body: object = input) =>
    webSearch(
      new Request("http://control/api/web-search", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      db,
      member.id,
      () => ({ ...member, disabled: false, mustChangePassword: false }),
    )
  return { db, settings, run, calls, upstream }
}

test("managed search follows service consent and capability, with member attribution and unique paid operations", async () => {
  const { db, settings, run, calls, upstream } = fixture()
  let webSearch = false
  upstream((req) =>
    Response.json(
      req.url.endsWith("/capabilities")
        ? { credits: 10, chat: [], webSearch }
        : { results: [result] },
    ),
  )
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  db.setSetting("managed_ai_team", "paired-key")
  expect((await run()).status).toBe(409)
  expect(calls).toHaveLength(0)
  db.setSetting("managed_ai_team:suite", "1")
  expect((await run()).status).toBe(503)
  expect(calls).toHaveLength(1)
  webSearch = true
  expect(await (await run({ query: "  hello  " })).json()).toEqual({
    provider: "open-bot-ai",
    results: [result],
  })
  expect((await run()).ok).toBeTrue()
  const requests = calls.filter((req) => req.method === "POST")
  expect(requests).toHaveLength(2)
  expect(requests[0].url).toBe("https://ai.m2-tech.cloud/v1/web/search")
  expect(await requests[0].json()).toEqual({ query: "hello", limit: 5 })
  expect(requests[0].headers.get("authorization")).toBe("Bearer paired-key")
  expect(requests[0].headers.get("x-open-bot-member")).toBe("member")
  const ids = requests.map((req) => req.headers.get("idempotency-key"))
  expect(ids[0]).toBeTruthy()
  expect(ids[0]).not.toBe(ids[1])
  await settings({ team: true, provider: "off" }, admin)
  expect((await run()).status).toBe(409)
  expect(calls).toHaveLength(5)
})

test("recheck pairing after discovery before spending credits", async () => {
  const { db, run, calls, upstream } = fixture()
  db.setSetting("managed_ai:member", "paired-key")
  db.setSetting("managed_ai:member:suite", "1")
  upstream(() => {
    db.setSetting("managed_ai:member", "")
    return Response.json({ credits: 10, chat: [], webSearch: true })
  })
  expect((await run()).status).toBe(409)
  expect(calls).toHaveLength(1)
})

for (const spec of [
  {
    provider: "brave",
    url: "https://api.search.brave.com/res/v1/web/search",
    header: "X-Subscription-Token",
    body: { q: "hello", count: 2, result_filter: ["web"] },
    data: { web: { results: [{ ...hit, description: result.snippet }] } },
  },
  {
    provider: "cloudflare",
    url: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/websearch/`,
    body: {
      ...input,
      provider: "ceramic",
      options: { gateway: { id: "default" } },
    },
    data: { items: [{ ...hit, description: result.snippet }] },
  },
  {
    provider: "tavily",
    url: "https://api.tavily.com/search",
    body: { query: "hello", max_results: 2 },
    data: { results: [{ ...hit, content: result.snippet }] },
  },
  {
    provider: "exa",
    url: "https://api.exa.ai/search",
    header: "x-api-key",
    body: { query: "hello", numResults: 2, contents: { highlights: true } },
    data: { results: [{ ...hit, highlights: ["A", "snippet"] }] },
  },
])
  test(`${spec.provider} sends one authenticated request and normalizes sources`, async () => {
    const { settings, run, calls, upstream } = fixture()
    upstream(() => Response.json(spec.data))
    const { provider } = spec
    const saved = await settings({
      provider,
      accountId,
      apiKey: "private-key",
    })
    expect(saved.ok).toBeTrue()
    expect(await saved.text()).not.toContain("private-key")
    expect(await (await settings()).text()).not.toContain("private-key")
    expect(await (await run()).json()).toEqual({
      provider,
      results: [result],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(spec.url)
    expect(calls[0].redirect).toBe("error")
    expect(calls[0].headers.get(spec.header ?? "authorization")).toBe(
      spec.header ? "private-key" : "Bearer private-key",
    )
    expect(await calls[0].json()).toMatchObject(spec.body)
  })

test("scope, destination changes, team locks and personal reset protect provider keys", async () => {
  const { db, settings, run, calls, upstream } = fixture()
  upstream(() => Response.json({ items: [] }))
  const cloud = { provider: "cloudflare", accountId }
  expect((await settings({ ...cloud, apiKey: "personal" })).ok).toBeTrue()
  expect((await settings({ ...cloud, gatewayId: "other" })).status).toBe(400)
  expect((await settings({ provider: "brave" })).status).toBe(400)
  expect(
    (await settings({ ...cloud, accountId: "../evil", apiKey: "token" }))
      .status,
  ).toBe(400)
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect(
    (await settings({ ...cloud, team: true, apiKey: "member" })).status,
  ).toBe(403)
  expect((await settings({ ...cloud, apiKey: "stale" }, admin)).status).toBe(
    409,
  )
  expect((await run()).ok).toBeFalse()
  expect(
    (await settings({ ...cloud, team: true, apiKey: "shared" }, admin)).ok,
  ).toBeTrue()
  expect(await (await settings()).json()).toEqual({
    provider: "cloudflare",
    team: true,
    editable: false,
    hasKey: true,
  })
  expect(await (await run()).json()).toEqual({
    provider: "cloudflare",
    results: [],
  })
  db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
  expect((await run()).ok).toBeTrue()
  expect(calls.map((req) => req.headers.get("authorization"))).toEqual([
    "Bearer shared",
    "Bearer personal",
  ])
  db.resetDesktopState(member.id)
  expect(db.getSetting("web_search:member")).toBeNull()
})

test("reject overrides, bound provider data, deduplicate, and never relay upstream failures", async () => {
  const { settings, run, calls, upstream } = fixture()
  await settings({ provider: "tavily", apiKey: "secret" })
  upstream(() =>
    Response.json({
      results: [
        { ...hit, url: "javascript:alert(1)" },
        { ...hit, url: "https://user:pw@host.test/" },
        { ...hit, title: "test\u001b", content: "a".repeat(1500) },
        { ...hit, url: `${hit.url}two` },
        { ...hit, url: "https://other.test" },
        { ...hit, url: "https://ignored.test" },
      ],
    }),
  )
  for (const bad of [
    { query: " " },
    { query: "a".repeat(1025) },
    { ...input, limit: 1.5 },
    { ...input, limit: 11 },
    { ...input, limit: 0 },
    { ...input, provider: "brave" },
  ])
    expect((await run(bad)).status).toBe(400)
  expect(calls).toHaveLength(0)
  const { results } = await (await run()).json()
  expect(results).toHaveLength(2)
  expect(results[0].snippet).toHaveLength(1000)
  expect(results[0].title).not.toContain("\u001b")
  expect(results[1].url).toBe("https://other.test/")
  upstream(() => Response.json({ error: "secret" }, { status: 401 }))
  const denied = await run()
  expect(denied.status).toBe(502)
  expect(await denied.text()).not.toContain("secret")
  upstream(() => Response.json({ results: [], junk: "a".repeat(1024 * 1024) }))
  expect((await run()).status).toBe(502)
  expect(calls).toHaveLength(3)
})

test("Brave limits and a blocking team quota stop before dispatch", async () => {
  const { db, settings, run, calls, upstream } = fixture()
  upstream(() => Response.json({ web: { results: [] } }))
  db.createUser({
    ...member,
    role: "user",
    email: "member@example.org",
    createdAt: 1,
    passwordHash: "unused",
    disabled: false,
    mustChangePassword: false,
    marketplaceApiKey: null,
  })
  db.setSetting(
    "team_config",
    JSON.stringify({
      mode: "team",
      quotaDefaultTokens: 10,
      quotaBehavior: "block",
    }),
  )
  await settings({ team: true, provider: "brave", apiKey: "secret" }, admin)
  expect((await run({ query: "q ".repeat(76) })).status).toBe(400)
  db.recordUsage({
    userId: member.id,
    createdAt: Date.now(),
    kind: "chat",
    promptTokens: 10,
    completionTokens: 0,
    totalTokens: 10,
  })
  expect((await run()).status).toBe(429)
  expect(calls).toHaveLength(0)
})

test("unavailable or changed managed service cannot discard a working provider", async () => {
  const { db, settings, upstream, calls } = fixture()
  await settings({ provider: "brave", apiKey: "saved-secret" })
  const previous = db.getSetting("web_search:member")
  const change = () => settings({ provider: "open-bot-ai" })
  expect((await change()).status).toBe(409)
  db.setSetting("managed_ai:member", "pair")
  expect((await change()).status).toBe(409)
  expect(calls).toHaveLength(0)
  db.setSetting("managed_ai:member:suite", "1")
  for (const webSearch of [false, undefined]) {
    upstream(() => Response.json({ credits: 5, chat: [], webSearch }))
    expect(await (await change()).json()).toMatchObject({
      error: "managed_unavailable",
      managed: "unsupported",
    })
  }
  upstream(() => new Response(null, { status: 503 }))
  expect((await change()).status).toBe(409)
  upstream(() => {
    db.setSetting("managed_ai:member", "different-pair")
    return Response.json({ credits: 5, chat: [], webSearch: true })
  })
  expect((await change()).status).toBe(409)
  expect(db.getSetting("web_search:member")).toBe(previous)
  expect(
    calls.every((r) => r.method === "GET" && r.url.endsWith("/capabilities")),
  ).toBeTrue()
})

test("shared settings require a live admin session after reading the body and checking availability", async () => {
  const { db, upstream } = fixture()
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  db.setSetting("managed_ai_team", "team-key")
  db.setSetting("managed_ai_team:suite", "1")
  const owner = { ...admin, disabled: false, mustChangePassword: false }
  let current: {
    id: string
    role: "admin" | "user"
    disabled: boolean
    mustChangePassword: boolean
  } | null = owner
  const change = (provider: string) =>
    searchSettings(
      new Request("http://control/api/web-search/settings", {
        method: "PUT",
        body: JSON.stringify({ provider, team: true }),
      }),
      db,
      admin.id,
      () => current,
    )
  const pending = change("off")
  current = null
  expect((await pending).status).toBe(401)
  current = owner
  upstream(() => {
    current = { ...owner, role: "user" }
    return Response.json({ credits: 5, chat: [], webSearch: true })
  })
  expect((await change("open-bot-ai")).status).toBe(403)
  expect(db.getSetting("web_search_team")).toBeNull()
})

test("only the dashboard can configure search and only the desktop can run it through the CLI", async () => {
  const { createServer } = await import("./server")
  const { EventHub } = await import("./events")
  const { sha256 } = await import("./passwords")
  const db = openDatabase(":memory:")
  db.createUser({
    id: "member",
    role: "user",
    email: "user@example.org",
    createdAt: 1,
    passwordHash: "unused",
    disabled: false,
    mustChangePassword: false,
    marketplaceApiKey: null,
  })
  db.createSession({
    id: "s",
    userId: "member",
    tokenHash: sha256("browser"),
    expiresAt: Date.now() + 60000,
  })
  db.ensureDesktop({
    userId: "member",
    llmToken: "desktop",
    opencodePassword: "pw",
    vikingKey: "vk",
    lastActiveAt: Date.now(),
  } as never)
  db.setSetting("managed_ai:member", "paired-key")
  db.setSetting("managed_ai:member:suite", "1")
  const received: object[] = []
  let onDiscovery = () => {}
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== "Bearer paired-key")
        return new Response(null, { status: 401 })
      if (new URL(req.url).pathname === "/v1/capabilities") {
        onDiscovery()
        return Response.json({ chat: [], credits: 10, webSearch: true })
      }
      received.push({
        path: new URL(req.url).pathname,
        member: req.headers.get("x-open-bot-member"),
        input: await req.json(),
      })
      return Response.json({ results: [result] })
    },
  })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new EventHub(async () => null),
    { port: 0 },
  )
  const base = `http://127.0.0.1:${server.port}`
  const prior = process.env.OPEN_BOT_AI_ORIGIN
  try {
    process.env.OPEN_BOT_AI_ORIGIN = upstream.url.origin
    const save = (headers: Record<string, string>) =>
      fetch(`${base}/api/web-search/settings`, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ team: false, provider: "open-bot-ai" }),
      })
    expect((await save({ authorization: "Bearer desktop" })).status).toBe(401)
    const cookie = { cookie: "ob_session=browser" }
    const check = await fetch(`${base}/api/web-search/settings?check=managed`, {
      headers: cookie,
    })
    expect(await check.json()).toEqual({ managed: "available" })
    expect((await save(cookie)).status).toBe(200)
    expect(
      (
        await fetch(`${base}/api/web-search`, {
          method: "POST",
          headers: cookie,
          body: JSON.stringify(input),
        })
      ).status,
    ).toBe(401)
    const cli = Bun.spawn(
      [
        "sh",
        `${import.meta.dir}/../../../scripts/ob-web-search.sh`,
        "--limit",
        "2",
        "--json",
        "hello",
      ],
      {
        env: {
          ...process.env,
          OPEN_BOT_CONTROL_URL: base,
          OPEN_BOT_LLM_TOKEN: "desktop",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    expect(await new Response(cli.stderr).text()).toBe("")
    expect(await cli.exited).toBe(0)
    expect(await new Response(cli.stdout).json()).toEqual({
      provider: "open-bot-ai",
      results: [result],
    })
    const query = () =>
      fetch(`${base}/api/web-search`, {
        method: "POST",
        headers: { authorization: "Bearer desktop" },
        body: JSON.stringify(input),
      })
    onDiscovery = () => db.setDisabled("member", true)
    expect((await query()).status).toBe(401)
    db.setDisabled("member", false)
    onDiscovery = () => {
      db.setSetting(
        "team_config",
        JSON.stringify({ quotaDefaultTokens: 5, quotaBehavior: "block" }),
      )
      db.recordUsage({
        userId: "member",
        createdAt: Date.now(),
        kind: "chat",
        promptTokens: 10,
        completionTokens: 0,
        totalTokens: 10,
      })
    }
    expect((await query()).status).toBe(429)
    db.setSetting("team_config", "{}")
    onDiscovery = () =>
      db.rotateDesktopTokens("member", {
        llmToken: "new",
        opencodePassword: "pw",
        vikingKey: "vk",
      })
    expect((await query()).status).toBe(401)
    onDiscovery = () => db.deleteSession("s")
    expect((await save(cookie)).status).toBe(403)
    expect(received).toEqual([
      { path: "/v1/web/search", member: "member", input },
    ])
  } finally {
    if (prior === undefined) delete process.env.OPEN_BOT_AI_ORIGIN
    else process.env.OPEN_BOT_AI_ORIGIN = prior
    server.stop(true)
    upstream.stop(true)
    db.close()
  }
})
