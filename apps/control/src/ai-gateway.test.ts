import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { registerPageTokenForTests, clearPluginPageState } from "./plugin-pages"
import { handleGateway, grantSettings } from "./ai-gateway"
import { createPluginHandler } from "@open-bot/plugin-server"
import type { AiConfig } from "@open-bot/ai"
import { hashPassword } from "./passwords"
import { createServer } from "./server"

const EMAIL = "connector@example.com"
const PASSWORD = "correct horse battery"
const PATH = "/api/providers/grants"

let dir: string
let db: Db
let base: string
let server: ReturnType<typeof createServer>
let userId: string
const emitted: Array<[string, { type: string; properties?: unknown }]> = []

process.env.PORT = "0"

const ai: AiConfig = {
  models: {
    chat: { id: "upstream", name: "test", context: 2048, output: 256 },
    embed: { id: "embed", name: "vector", dimension: 2 },
  } as AiConfig["models"],
  api: {
    async chat(input) {
      if (input.stream)
        return {
          stream: new Response(
            'data: {"choices":[{"delta":{"content":"yes"}}],"usage":{"total_tokens":5}}\n\ndata: [DONE]\n\n',
          ).body!,
        }
      return {
        json: {
          choices: [{ message: { content: "yes" } }],
          usage: { total_tokens: 3 },
        },
      }
    },
    async embed() {
      return { vectors: [[1, 2]] }
    },
  },
}
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ob-connector-server-"))
  db = openDatabase(join(dir, "test.sqlite"))
  userId = crypto.randomUUID()
  const u: User = {
    id: userId,
    email: EMAIL,
    passwordHash: hashPassword(PASSWORD),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(u)
  db.ensureDesktop({
    userId,
    llmToken: "agent-token",
    opencodePassword: "pw",
    vikingKey: "vk",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  } as never)
  // Only `emit` matters here; every other hub member is a stand-in.
  const hub = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "emit"
          ? (id: string, event: { type: string; properties?: unknown }) => {
              emitted.push([id, event])
            }
          : () => {},
    },
  )
  server = createServer(db, ai, "127.0.0.1", hub as never)
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  clearPluginPageState()
  server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

async function loginCookie(): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  expect(res.status).toBe(200)
  const match = (res.headers.get("set-cookie") ?? "").match(/ob_session=[^;]+/)
  if (!match) throw new Error("missing session cookie")
  return match[0]
}

const sameOrigin = (cookie: string, extra: Record<string, string> = {}) => ({
  cookie,
  "content-type": "application/json",
  "sec-fetch-site": "same-origin",
  origin: base,
  ...extra,
})

const auth = (key: string) => ({ authorization: "Bearer " + key })
const post = (headers: Record<string, string>, body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
})
async function settings(cookie: string, body?: unknown) {
  const headers = sameOrigin(cookie)
  const res = await fetch(base + PATH, body ? post(headers, body) : { headers })
  expect(res.status).toBe(200)
  return res.json()
}
const api = (path: string, headers: Record<string, string>, body?: unknown) =>
  fetch(base + "/api/ai/v1/" + path, body ? post(headers, body) : { headers })
const chat = {
  model: "instance/chat",
  messages: [{ role: "user", content: "hello" }],
}
test("only the session can issue grants, scoped keys support OpenAI calls, metering and revocation", async () => {
  const cookie = await loginCookie()
  expect(
    (await fetch(base + PATH, { headers: auth("agent-token") })).status,
  ).toBe(401)
  expect(
    (
      await fetch(
        base + PATH,
        post({ cookie, origin: "https://wrong.example" }, {}),
      )
    ).status,
  ).toBe(403)
  const { models } = await settings(cookie)
  const grant = await settings(cookie, {
    action: "grant",
    plugin: null,
    binding: models[0].binding,
    minutes: 5,
  })
  const headers = auth(grant.token)
  expect(
    (
      await fetch(base + "/api/ai/v1/chat/completions", {
        method: "POST",
        headers,
        body: "{",
      })
    ).status,
  ).toBe(400)
  expect(grant.token).toStartWith("oba_")
  expect(JSON.stringify(await settings(cookie))).not.toContain(grant.token)
  expect(db.getSetting("ai_grants:" + userId)).not.toContain(grant.token)
  expect((await api("models", auth("agent-token"))).status).toBe(401)
  expect(
    (await (await api("models", headers)).json()).data.map((m: any) => m.id),
  ).toEqual(["instance/chat"])
  expect(
    (await api("embeddings", headers, { model: "instance/embed", input: "a" }))
      .status,
  ).toBe(403)
  expect(
    (await (await api("chat/completions", headers, chat)).json()).choices[0]
      .message.content,
  ).toBe("yes")
  expect(
    await (
      await api("responses", headers, {
        model: chat.model,
        input: "hello",
        stream: true,
      })
    ).text(),
  ).toContain("response.completed")
  expect((await (await api("usage", headers)).json()).data[0]).toMatchObject({
    calls: 2,
    tokens: 8,
  })
  await settings(cookie, { action: "revoke", id: grant.id })
  expect((await api("models", headers)).status).toBe(403)
  const vectors = await settings(cookie, {
    action: "grant",
    plugin: null,
    binding: models[1].binding,
    minutes: 15,
  })
  expect(
    (
      await (
        await api("embeddings", auth(vectors.token), {
          model: "instance/embed",
          input: "a",
        })
      ).json()
    ).data[0].embedding,
  ).toEqual([1, 2])
})
test("frame and installed page SDK get only the declared live grant, disabled installs lose it", async () => {
  const cookie = await loginCookie()
  const plugin = "test-consumer"
  db.createInstalledPlugin({
    id: "test",
    userId,
    pluginId: plugin,
    version: "1.0.0",
    enabled: true,
    manifest: JSON.stringify({
      id: plugin,
      permissions: { ai: ["chat", "models"] },
    }),
    applied: "{}",
    createdAt: 1,
    updatedAt: 1,
    readme: null,
  })
  const { models, consumers } = await settings(cookie)
  const grant = await settings(cookie, {
    action: "grant",
    ...consumers[0],
    binding: models[0].binding,
    minutes: 5,
  })
  expect(grant.token).toBeUndefined()
  const frame = sameOrigin(cookie, { "x-open-bot-plugin-id": plugin })
  expect((await api("chat/completions", frame, chat)).status).toBe(200)
  expect(
    (await api("models", { ...frame, "x-open-bot-desktop-handle": "expired" }))
      .status,
  ).toBe(403)
  const token = "a".repeat(64)
  registerPageTokenForTests(userId, plugin, token)
  const handler = await createPluginHandler(
    {
      routes: {
        "GET /ask": async (ctx) => {
          const model = await ctx.ai.select({ requires: ["streaming"] })
          return Response.json(await ctx.ai.chat({ ...chat, model: model.id }))
        },
      },
    },
    {
      env: {
        OPEN_BOT_CONTROL_URL: base,
        OPEN_BOT_PAGE_TOKEN: token,
        OPEN_BOT_PAGE_OWNER_TOKEN: "owner",
      },
    },
  )
  try {
    const res = await handler.fetch(
      new Request("http://plugin/ask", {
        headers: { "x-open-bot-owner-token": "owner" },
      }),
    )
    expect((await res!.json()).choices[0].message.content).toBe("yes")
  } finally {
    await handler.close()
  }
  db.setInstalledPluginEnabled(userId, plugin, false)
  expect((await api("chat/completions", frame, chat)).status).toBe(403)
  db.setInstalledPluginEnabled(userId, plugin, true)
  expect(
    (await api("chat/completions", { "x-open-bot-page-token": token }, chat))
      .status,
  ).toBe(403)
})
test("desktop sessions require separate confirmation and invalid calls preserve the grant", async () => {
  const catalog = async () => [{ providerID: "codex", modelID: "demo" }]
  const user = db.userById(userId)!
  const settings = (body?: unknown) =>
    grantSettings(
      new Request("http://dashboard/", body ? post({}, body) : {}),
      db,
      user,
      ai,
      catalog,
      () => true,
    )
  const model = (await (await settings()).json()).models.find(
    (m: any) => m.id === "codex/demo",
  )
  const body = {
    action: "grant",
    plugin: null,
    binding: model.binding,
    minutes: 5,
  }
  expect((await settings(body)).status).toBe(409)
  const { token } = await (
    await settings({ ...body, confirmDesktop: true })
  ).json()
  // Unsupported generation constraints stop the task before reserving a desktop turn.
  const call = () =>
    handleGateway(
      new Request(
        "http://dashboard/api/ai/v1/chat/completions",
        post(auth(token), { ...chat, model: model.id, max_tokens: 1 }),
      ),
      db,
      ai,
      catalog,
    )
  expect(
    (await Promise.all([call(), call()])).map((r) => r.status).sort(),
  ).toEqual([400, 400])
})

test("operator-approved local API receives only selected model and cancels on revoke", async () => {
  const old = process.env.OPEN_BOT_LOCAL_CONNECTORS
  const seen = Promise.withResolvers<string>()
  const cancelled = Promise.withResolvers<void>()
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json()
      seen.resolve(body.model)
      req.signal.addEventListener("abort", () => cancelled.resolve())
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'))
          },
          cancel() {
            cancelled.resolve()
          },
        }),
      )
    },
  })
  try {
    process.env.OPEN_BOT_LOCAL_CONNECTORS = JSON.stringify({
      demo: {
        baseUrl: "http://127.0.0.1:" + upstream.port + "/v1",
        models: ["foo/bar"],
      },
    })
    const cookie = await loginCookie()
    const { models } = await settings(cookie)
    const model = models.find((m: any) => m.id === "local-demo/foo/bar")
    const grant = await settings(cookie, {
      action: "grant",
      plugin: null,
      binding: model.binding,
      minutes: 5,
    })
    const reply = await api("chat/completions", auth(grant.token), {
      ...chat,
      model: model.id,
      stream: true,
    })
    expect(await seen.promise).toBe("foo/bar")
    expect(reply.ok).toBe(true)
    await settings(cookie, { action: "revoke", id: grant.id })
    await cancelled.promise
  } finally {
    upstream.stop(true)
    if (old === undefined) delete process.env.OPEN_BOT_LOCAL_CONNECTORS
    else process.env.OPEN_BOT_LOCAL_CONNECTORS = old
  }
})

test.if(process.env.TEST_ADAPTER_DOCKER === "1")(
  "granted plugin CLI runs in an offline disposable sandbox through the real HTTP endpoint",
  async () => {
    const old = process.env.OPEN_BOT_PLUGIN_RUNTIMES
    try {
      const { inferenceSettings } = await import("./plugin-providers")
      process.env.OPEN_BOT_PLUGIN_RUNTIMES = JSON.stringify({
        demo: {
          protocol: "cli",
          execution: "sandbox",
          argv: [
            "/usr/bin/python3",
            "-c",
            'import os,json,sys; assert os.getuid()==65534; print(json.load(sys.stdin)["messages"][0]["content"])',
          ],
        },
      })
      const pluginId = "test-runtime"
      const manifest = {
        id: pluginId,
        providers: [
          {
            kind: "chat",
            id: "demo",
            name: "Demo",
            protocol: "cli",
            runtime: "demo",
            execution: "sandbox",
            auth: { type: "none" },
            models: [{ id: "offline" }],
          },
        ],
      }
      db.createInstalledPlugin({
        id: "demo",
        userId,
        pluginId,
        version: "1.0.0",
        enabled: true,
        manifest: JSON.stringify(manifest),
        applied: "{}",
        readme: null,
        createdAt: 1,
        updatedAt: 1,
      })
      const user = db.userById(userId)!
      const url = base + "/api/providers/plugins"
      const { providers } = await (
        await inferenceSettings(new Request(url), db, user)
      ).json()
      const { id, baseUrl } = providers[0]
      const result = await inferenceSettings(
        new Request(
          url,
          post(
            { "x-open-bot-provider": "1" },
            { action: "authorize", id, baseUrl },
          ),
        ),
        db,
        user,
        undefined,
        undefined,
        async () => {},
      )
      expect(result.ok).toBe(true)
      const cookie = await loginCookie()
      const { models } = await settings(cookie)
      const model = models.find((m: any) => m.plugin === pluginId)
      expect(model.execution).toBe("sandbox")
      const grant = await settings(cookie, {
        action: "grant",
        plugin: null,
        binding: model.binding,
        minutes: 5,
      })
      const res = await api("chat/completions", auth(grant.token), {
        ...chat,
        model: model.id,
      })
      expect((await res.json()).choices[0].message.content.trim()).toBe("hello")
      delete process.env.OPEN_BOT_PLUGIN_RUNTIMES
      expect(
        (
          await api("chat/completions", auth(grant.token), {
            ...chat,
            model: model.id,
          })
        ).status,
      ).toBe(403)
    } finally {
      if (old === undefined) delete process.env.OPEN_BOT_PLUGIN_RUNTIMES
      else process.env.OPEN_BOT_PLUGIN_RUNTIMES = old
    }
  },
  20000,
)

test.if(process.env.TEST_ADAPTER_DOCKER === "1")(
  "only one concurrent request can use an approved desktop model",
  async () => {
    const { names } = await import("./env")
    const name = names(userId).opencode
    const fixture = Bun.spawnSync([
      "docker",
      "run",
      "--pull=never",
      "--rm",
      "-d",
      "--network=none",
      "--name",
      name,
      "--entrypoint",
      "/bin/sh",
      "open-bot-opencode:local",
      "-c",
      'mkdir -p /home/agent/workspace && rm /usr/local/bin/opencode && printf "#!/bin/sh\ncat\n" > /usr/local/bin/opencode && chmod +x /usr/local/bin/opencode && exec sleep 45',
    ])
    expect(fixture.success).toBe(true)
    try {
      const catalog = async () => [{ providerID: "codex", modelID: "demo" }]
      const user = db.userById(userId)!
      const manage = (body?: unknown) =>
        grantSettings(
          new Request("http://dashboard/", body ? post({}, body) : {}),
          db,
          user,
          ai,
          catalog,
          () => true,
        )
      const model = (await (await manage()).json()).models.find(
        (m: any) => m.id === "codex/demo",
      )
      const { token } = await (
        await manage({
          action: "grant",
          plugin: null,
          binding: model.binding,
          minutes: 5,
          confirmDesktop: true,
        })
      ).json()
      const call = () =>
        handleGateway(
          new Request(
            "http://dashboard/api/ai/v1/chat/completions",
            post(auth(token), { ...chat, model: model.id }),
          ),
          db,
          ai,
          catalog,
        )
      const results = await Promise.all([call(), call()])
      expect(results.map((r) => r.status).sort()).toEqual([200, 403])
      expect(
        (await results.find((r) => r.ok)!.json()).choices[0].message.content,
      ).toContain("user: hello")
    } finally {
      Bun.spawnSync(["docker", "rm", "-f", fixture.stdout.toString().trim()])
    }
  },
  20000,
)

test.if(!!process.env.TEST_OPENAI_SDK)(
  "official OpenAI SDK lists, chats, streams, responds and embeds",
  async () => {
    const { default: OpenAI } = await import(process.env.TEST_OPENAI_SDK!)
    const cookie = await loginCookie()
    const { models } = await settings(cookie)
    async function client(model: string) {
      const grant = await settings(cookie, {
        action: "grant",
        plugin: null,
        binding: models.find((m: any) => m.id === model).binding,
        minutes: 5,
      })
      return new OpenAI({
        baseURL: base + "/api/ai/v1",
        apiKey: grant.token,
        maxRetries: 0,
      })
    }
    const openai = await client("instance/chat")
    expect((await openai.models.list()).data[0].id).toBe("instance/chat")
    expect(
      (await openai.chat.completions.create(chat)).choices[0].message.content,
    ).toBe("yes")
    const stream = await openai.chat.completions.create({
      ...chat,
      stream: true,
    })
    let text = ""
    for await (const item of stream) text += item.choices[0].delta.content
    expect(text).toBe("yes")
    expect(
      (await openai.responses.create({ model: chat.model, input: "hello" }))
        .output_text,
    ).toBe("yes")
    const responses = await openai.responses.create({
      model: chat.model,
      input: "hi",
      stream: true,
    })
    const events = []
    for await (const event of responses) events.push(event.type)
    expect(events.at(-1)).toBe("response.completed")
    const vectors = await client("instance/embed")
    expect(
      Array.from(
        (
          await vectors.embeddings.create({
            model: "instance/embed",
            input: "abc",
          })
        ).data[0].embedding,
      ),
    ).toEqual([1, 2])
  },
)

test("the shared request rate limit cannot prevent revocation", async () => {
  const cookie = await loginCookie()
  const { models } = await settings(cookie)
  const grant = await settings(cookie, {
    action: "grant",
    plugin: null,
    binding: models[0].binding,
    minutes: 5,
  })
  let status = 200
  for (let n = 0; n < 121 && status === 200; n++)
    status = (await api("models", auth(grant.token))).status
  expect(status).toBe(429)
  await settings(cookie, { action: "revoke", id: grant.id })
  expect((await api("models", auth(grant.token))).status).toBe(403)
})
