import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import {
  applyOpenAiBrokerToOpencodeConfig,
  mergeOpencodeAuth,
  OPENAI_BROKER_BASE_URL,
} from "./docker"
import { handleLlm } from "./llm"
import {
  clearTeamOpenAiOauth,
  collectResponsesFromSse,
  extractAccountIdFromJwt,
  extractCodexResidencyFromJwt,
  extractOpenAiOauthEntry,
  getFreshOpenAiAccess,
  getTeamOpenAiOauth,
  handleOpenAiBroker,
  isCodexOauthModel,
  OpenAiOauthBrokerError,
  openaiOauthBrokerActive,
  prepareCodexRequestBody,
  setTeamOpenAiOauth,
  teamOpenAiOauthPublic,
} from "./openai-oauth-broker"
import { saveTeamConfig, setTeamOpencodeAuth } from "./team"
import { ingestAdminOpenAiOauth, stripBrokerOpenAiEntries } from "./team-apply"
import { readUsage } from "./usage"

function fakeJwt(payload: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: "none" })).toString(
    "base64url",
  )
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${head}.${body}.sig`
}

function freshDb() {
  const db = openDatabase(
    join(mkdtempSync(join(tmpdir(), "ob-oa-broker-")), "bot.sqlite"),
  )
  db.createUser({
    id: "admin",
    email: "admin@localhost",
    passwordHash: "hash",
    role: "admin",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  })
  db.createUser({
    id: "member",
    email: "member@localhost",
    passwordHash: "hash",
    role: "user",
    createdAt: 2,
    mustChangePassword: false,
    disabled: false,
  })
  for (const userId of ["admin", "member"]) {
    db.ensureDesktop({
      userId,
      llmToken: `llm-${userId}`,
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
  }
  return db
}

describe("OpenAI OAuth token store and model filter", () => {
  test("extracts accountId and compute residency from JWT and redacts public state", () => {
    const jwt = fakeJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-jwt-1",
        chatgpt_compute_residency: "us",
      },
    })
    expect(extractAccountIdFromJwt(jwt)).toBe("acct-jwt-1")
    expect(extractCodexResidencyFromJwt(jwt)).toBe("us")
    expect(
      extractCodexResidencyFromJwt(
        fakeJwt({ chatgpt_compute_residency: "no_constraint" }),
      ),
    ).toBeUndefined()

    const extracted = extractOpenAiOauthEntry({
      openai: {
        type: "oauth",
        refresh: "rt-1",
        access: jwt,
        expires: 9999999999999,
      },
    })
    expect(extracted).toEqual({
      refresh: "rt-1",
      access: jwt,
      expires: 9999999999999,
      accountId: "acct-jwt-1",
    })

    const db = freshDb()
    const saved = setTeamOpenAiOauth(db, {
      refresh: "rt-1",
      access: jwt,
      expires: 5000,
      accountId: "acct-jwt-1",
      capturedAt: 1000,
    })
    expect(getTeamOpenAiOauth(db)).toEqual(saved)
    const pub = teamOpenAiOauthPublic(saved)
    expect(pub).toEqual({
      connected: true,
      accountId: "acct-jwt-1",
      expiresAt: 5000,
      capturedAt: 1000,
    })
    expect(JSON.stringify(pub)).not.toContain("rt-1")
    expect(JSON.stringify(pub)).not.toContain(jwt)

    clearTeamOpenAiOauth(db)
    expect(getTeamOpenAiOauth(db)).toBeNull()
    expect(teamOpenAiOauthPublic(null)).toEqual({
      connected: false,
      accountId: null,
      expiresAt: null,
      capturedAt: null,
    })
  })

  test("broker activates only in team mode when OAuth exists and no direct OpenAI API key exists", () => {
    const db = freshDb()
    setTeamOpenAiOauth(db, {
      refresh: "rt-1",
      access: "at-1",
      expires: Date.now() + 3_600_000,
    })
    expect(openaiOauthBrokerActive(db)).toBe(false)

    saveTeamConfig(db, { mode: "team" })
    expect(openaiOauthBrokerActive(db)).toBe(true)

    db.setTeamKey("openai", {
      apiKey: "sk-direct",
      accountId: "",
      gatewayId: "",
      gatewayToken: "",
      gatewaySlug: "",
      baseUrl: "",
    })
    expect(openaiOauthBrokerActive(db)).toBe(false)
  })

  test("isCodexOauthModel mirrors OpenCode's Codex model filter", () => {
    expect(isCodexOauthModel("gpt-5.4")).toBe(true)
    expect(isCodexOauthModel("gpt-5.4-mini")).toBe(true)
    expect(isCodexOauthModel("gpt-5.5")).toBe(true)
    expect(isCodexOauthModel("gpt-5.3-codex-spark")).toBe(true)
    expect(isCodexOauthModel("gpt-6-sol")).toBe(true)
    expect(isCodexOauthModel("gpt-6.2-astra")).toBe(true)
    expect(isCodexOauthModel("gpt-5.6-sol")).toBe(true)
    expect(isCodexOauthModel("gpt-5.6")).toBe(false)
    expect(isCodexOauthModel("gpt-5.5-pro")).toBe(false)
    expect(isCodexOauthModel("gpt-6-astra", "pro")).toBe(false)
    expect(isCodexOauthModel("gpt-4o")).toBe(false)
    expect(isCodexOauthModel("o3-mini")).toBe(false)
    expect(isCodexOauthModel("gpt-5-mini")).toBe(false)
  })
})

describe("Codex request and response transforms", () => {
  test("prepareCodexRequestBody lifts system/developer items into instructions and strips unsupported fields", () => {
    const { body, wantsStream } = prepareCodexRequestBody({
      model: "gpt-6.1-sol",
      stream: true,
      max_output_tokens: 4096,
      max_tokens: 2048,
      store: true,
      input: [
        { role: "developer", content: "You are an assistant." },
        {
          role: "system",
          content: [{ type: "input_text", text: "Be concise." }],
        },
        { role: "user", content: [{ type: "input_text", text: "Hi" }] },
      ],
    })
    expect(wantsStream).toBe(true)
    expect(body.instructions).toBe("You are an assistant.\n\nBe concise.")
    expect(body.store).toBe(false)
    expect(body.stream).toBe(true)
    expect("max_output_tokens" in body).toBe(false)
    expect("max_tokens" in body).toBe(false)
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "Hi" }] },
    ])
  })

  test("collectResponsesFromSse and readUsage parse Responses API events", () => {
    const sse = [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[],"usage":{"input_tokens":120,"output_tokens":30,"total_tokens":150}}}\n\n',
    ].join("")
    const collected = collectResponsesFromSse(sse)
    expect(collected.error).toBeNull()
    expect(collected.response?.id).toBe("resp_1")
    expect(readUsage(collected.response)).toEqual({
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
    })
  })
})

describe("single-flight refresh and broker HTTP handling", () => {
  test("refreshes share work only within a database and the same grant", async () => {
    const db = freshDb()
    const other = freshDb()
    const expired = { refresh: "rt", access: "at", expires: 0, capturedAt: 1 }
    setTeamOpenAiOauth(db, expired)
    setTeamOpenAiOauth(other, expired)
    const late = Promise.withResolvers<Response>()
    const original = getFreshOpenAiAccess(db, {
      fetchImpl: (() => late.promise) as unknown as typeof fetch,
    })
    const otherRefresh = getFreshOpenAiAccess(other, {
      fetchImpl: (async () =>
        Response.json({ access_token: "other" })) as unknown as typeof fetch,
    })
    clearTeamOpenAiOauth(db)
    setTeamOpenAiOauth(db, expired)
    const replacement = getFreshOpenAiAccess(db, {
      fetchImpl: (async () =>
        Response.json({ access_token: "new" })) as unknown as typeof fetch,
    })
    late.resolve(Response.json({ access_token: "old" }))
    await expect(original).rejects.toMatchObject({ status: 401 })
    expect((await otherRefresh).access).toBe("other")
    expect((await replacement).access).toBe("new")
    expect(getTeamOpenAiOauth(db)?.access).toBe("new")
    expect(getTeamOpenAiOauth(other)?.access).toBe("other")
    db.close()
    other.close()
  })

  test("disconnect blocks a pending rotation and errors omit provider detail", async () => {
    const db = freshDb()
    setTeamOpenAiOauth(db, { refresh: "rt", access: "at", expires: 0 })
    await expect(
      getFreshOpenAiAccess(db, {
        fetchImpl: (async () =>
          new Response("private detail", {
            status: 503,
          })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      status: 502,
      message: "OpenAI OAuth token refresh failed (503)",
    })
    const pending = getFreshOpenAiAccess(db, {
      fetchImpl: (async () =>
        Response.json({ access_token: "new" })) as unknown as typeof fetch,
    })
    clearTeamOpenAiOauth(db)
    await expect(pending).rejects.toMatchObject({ status: 401 })
    expect(getTeamOpenAiOauth(db)).toBeNull()
    db.close()
  })

  test("a superseded response cannot retry or publish rate limits on the next grant", async () => {
    const db = freshDb()
    saveTeamConfig(db, { mode: "team" })
    const grant = {
      refresh: "rt",
      access: "at",
      expires: Date.now() + 3600_000,
    }
    setTeamOpenAiOauth(db, grant)
    let calls = 0
    let captured = false
    const response = await handleOpenAiBroker(
      new Request("http://localhost/", { method: "POST", body: "{}" }),
      db,
      false,
      () => {},
      {
        fetchImpl: (async () => {
          calls++
          setTeamOpenAiOauth(db, { ...grant, access: "new" })
          return new Response("private detail", { status: 401 })
        }) as unknown as typeof fetch,
        onRateLimitHeaders() {
          captured = true
        },
      },
    )
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain("private detail")
    expect(calls).toBe(1)
    expect(captured).toBe(false)
    db.close()
  })

  test("concurrent expired requests trigger exactly one refresh and persist the rotated refresh token", async () => {
    const db = freshDb()
    saveTeamConfig(db, { mode: "team" })
    setTeamOpenAiOauth(db, {
      refresh: "rt-old",
      access: "at-old",
      expires: 1000,
      accountId: "acct-1",
      capturedAt: 500,
    })
    let refreshCalls = 0
    const fetchImpl = (async () => {
      refreshCalls += 1
      await Bun.sleep(20)
      return Response.json({
        access_token: "at-new",
        refresh_token: "rt-new",
        expires_in: 3600,
      })
    }) as unknown as typeof fetch

    const now = () => 10_000
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        getFreshOpenAiAccess(db, { fetchImpl, now }),
      ),
    )
    expect(refreshCalls).toBe(1)
    for (const row of results) {
      expect(row.access).toBe("at-new")
      expect(row.refresh).toBe("rt-new")
    }
    expect(getTeamOpenAiOauth(db)?.refresh).toBe("rt-new")
  })

  test("revoked refresh token throws a 401 OpenAiOauthBrokerError", async () => {
    const db = freshDb()
    setTeamOpenAiOauth(db, {
      refresh: "rt-dead",
      access: "at-old",
      expires: 0,
    })
    const fetchImpl = (async () =>
      new Response("refresh_token_reused", {
        status: 401,
      })) as unknown as typeof fetch
    await expect(
      getFreshOpenAiAccess(db, { fetchImpl, now: () => 5000 }),
    ).rejects.toThrow(OpenAiOauthBrokerError)
  })

  test("handleLlm brokers streaming Responses calls, retries once on 401, enforces quotas, and blocks sandboxes", async () => {
    const db = freshDb()
    saveTeamConfig(db, {
      mode: "team",
      quotaDefaultTokens: 100,
      quotaBehavior: "warn",
    })
    const access1 = fakeJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-team",
        chatgpt_compute_residency: "eu",
      },
    })
    const access2 = fakeJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-team",
        chatgpt_compute_residency: "eu",
      },
    })
    setTeamOpenAiOauth(db, {
      refresh: "rt-1",
      access: access1,
      expires: Date.now() + 3_600_000,
      accountId: "acct-team",
    })
    db.recordUsage({
      userId: "member",
      createdAt: Date.now(),
      kind: "chat",
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
    })

    let codexCalls = 0
    let refreshCalls = 0
    const seenHeaders: Headers[] = []
    const seenBodies: Record<string, unknown>[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      expect(init?.redirect).toBe("error")
      if (url.endsWith("/oauth/token")) {
        expect(init?.signal).toBeInstanceOf(AbortSignal)
        refreshCalls += 1
        return Response.json({
          access_token: access2,
          refresh_token: "rt-2",
          expires_in: 3600,
        })
      }
      codexCalls += 1
      seenHeaders.push(new Headers(init?.headers))
      seenBodies.push(JSON.parse(String(init?.body ?? "{}")))
      if (codexCalls === 1) {
        return Response.json({ error: { message: "expired" } }, { status: 401 })
      }
      const sse =
        'data: {"type":"response.output_text.delta","delta":"ok"}\n\n' +
        'data: {"type":"response.completed","response":{"id":"resp_9","usage":{"input_tokens":40,"output_tokens":10,"total_tokens":50}}}\n\n'
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }) as unknown as typeof fetch

    const res = await handleLlm(
      new Request("http://localhost/llm/openai/v1/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer llm-member",
          "content-type": "application/json",
          "session-id": "ses_1",
        },
        body: JSON.stringify({
          model: "gpt-6.1-sol",
          stream: true,
          max_output_tokens: 1024,
          input: [
            { role: "system", content: "System rule." },
            { role: "user", content: [{ type: "input_text", text: "Hello" }] },
          ],
        }),
      }),
      new URL("http://localhost/llm/openai/v1/responses"),
      {} as never,
      db,
      { fetchImpl },
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("x-open-bot-quota")).toBe("warn")
    const streamText = await res.text()
    expect(streamText).toContain("response.completed")
    expect(refreshCalls).toBe(1)
    expect(codexCalls).toBe(2)
    expect(seenHeaders[1]?.get("authorization")).toBe(`Bearer ${access2}`)
    expect(seenHeaders[1]?.get("chatgpt-account-id")).toBe("acct-team")
    expect(seenHeaders[1]?.get("x-openai-internal-codex-residency")).toBe("eu")
    expect(seenHeaders[1]?.get("originator")).toBe("opencode")
    expect(seenHeaders[1]?.get("session-id")).toBe("ses_1")
    expect(seenBodies[0]?.instructions).toBe("System rule.")
    expect(seenBodies[0]?.store).toBe(false)
    expect("max_output_tokens" in (seenBodies[0] ?? {})).toBe(false)
    await Bun.sleep(10)
    expect(db.usageSumSince("member", 0)).toBe(200)

    const nonStream = await handleLlm(
      new Request("http://localhost/llm/openai/v1/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer llm-admin",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-6.1-sol",
          stream: false,
          input: "Ping",
        }),
      }),
      new URL("http://localhost/llm/openai/v1/responses"),
      {} as never,
      db,
      { fetchImpl },
    )
    expect(nonStream.status).toBe(200)
    expect(((await nonStream.json()) as { id?: string }).id).toBe("resp_9")

    const sbToken = "sb-tok-1"
    db.createSandboxThread({
      id: "sb-1",
      userId: "member",
      sessionId: "ses_sb",
      profileId: null,
      profile: "{}",
      container: "ob-sb-1",
      network: "ob-sb-net-1",
      tokenHash: createHash("sha256").update(sbToken).digest("hex"),
      state: "running",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      lastActiveAt: Date.now(),
    })
    const blockedSandbox = await handleLlm(
      new Request("http://localhost/llm/openai/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${sbToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "gpt-6.1-sol", input: "Hi" }),
      }),
      new URL("http://localhost/llm/openai/v1/responses"),
      {} as never,
      db,
      { fetchImpl },
    )
    expect(blockedSandbox.status).toBe(403)
  })
})

describe("desktop opencode config and auth broker helpers", () => {
  test("applyOpenAiBrokerToOpencodeConfig sets and cleans only the broker baseURL", () => {
    const config: Record<string, unknown> = {
      disabled_providers: ["openai", "other"],
      provider: {
        meta: { options: { baseURL: "https://api.meta.ai/v1" } },
      },
    }
    expect(applyOpenAiBrokerToOpencodeConfig(config, true)).toBe(true)
    expect(config.disabled_providers).toEqual(["other"])
    expect(
      (config.provider as Record<string, { options?: { baseURL?: string } }>)
        .openai?.options?.baseURL,
    ).toBe(OPENAI_BROKER_BASE_URL)
    expect(applyOpenAiBrokerToOpencodeConfig(config, true)).toBe(false)

    expect(applyOpenAiBrokerToOpencodeConfig(config, false)).toBe(true)
    expect((config.provider as Record<string, unknown>).openai).toBeUndefined()
    expect(applyOpenAiBrokerToOpencodeConfig(config, false)).toBe(false)

    const custom: Record<string, unknown> = {
      provider: {
        openai: { options: { baseURL: "https://my-proxy.example/v1" } },
      },
    }
    expect(applyOpenAiBrokerToOpencodeConfig(custom, false)).toBe(false)
    expect(
      (custom.provider as Record<string, { options?: { baseURL?: string } }>)
        .openai?.options?.baseURL,
    ).toBe("https://my-proxy.example/v1")
  })

  test("stripBrokerOpenAiEntries and ingestAdminOpenAiOauth keep broker tokens out of team_opencode_auth", () => {
    const db = freshDb()
    saveTeamConfig(db, { mode: "team" })
    const jwt = fakeJwt({ chatgpt_account_id: "acct-9" })

    ingestAdminOpenAiOauth(
      db,
      {
        openai: { type: "oauth", refresh: "rt-1", access: jwt, expires: 9999 },
        "zai-coding-plan": { type: "api", key: "zai-key" },
      },
      "llm-admin",
    )
    expect(getTeamOpenAiOauth(db)?.refresh).toBe("rt-1")

    const afterBroker = {
      openai: { type: "api", key: "llm-admin" },
      "zai-coding-plan": { type: "api", key: "zai-key" },
    }
    ingestAdminOpenAiOauth(db, afterBroker, "llm-admin")
    expect(getTeamOpenAiOauth(db)?.refresh).toBe("rt-1")
    const stripped = stripBrokerOpenAiEntries(db, afterBroker, "llm-admin")
    expect(stripped.openai).toBeUndefined()
    setTeamOpencodeAuth(db, stripped)
    expect(openaiOauthBrokerActive(db)).toBe(true)

    ingestAdminOpenAiOauth(
      db,
      { openai: { type: "api", key: "sk-real-key" } },
      "llm-admin",
    )
    expect(getTeamOpenAiOauth(db)).toBeNull()

    expect(
      mergeOpencodeAuth(
        { openai: { type: "api", key: "llm-admin" } },
        null,
        "llm-admin",
      ),
    ).toEqual({})
  })
})
