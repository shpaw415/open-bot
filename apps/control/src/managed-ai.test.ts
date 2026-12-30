import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import { managedSettings, managedKey, managedModels, managedProfiles, managedCatalog, managedProviderConfig } from "./managed-ai"

test("claim uses JSON and keeps the issued credential private through a catalog outage", async () => {
  const settings = new Map<string, string>()
  const db = {
    getSetting: (k: string) => settings.get(k) ?? null,
    setSetting: (k: string, v: string) => settings.set(k, v),
  } as unknown as Db
  const user = { id: "pair-test", role: "admin" }
  const send = (method: string, action: string) => managedSettings(new Request("https://test/api/managed-ai", {
    method, body: JSON.stringify({ team: false, action }),
  }), db, user)
  const { url, code } = await (await send("POST", "pair")).json()
  const stale = await managedSettings(new Request("https://test/api/managed-ai", {
    method: "PUT", body: JSON.stringify({team:false,action:"claim",code:"stale"}),
  }),db,user)
  expect(await stale.json()).toEqual({error:"expired"})
  const key = `obai_${"x".repeat(43)}`
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.endsWith("/v1/capabilities")) return new Response(null, {status:503})
      expect(req.url).toBe("https://ai.m2-tech.cloud/pair/claim")
      expect(req.headers.get("content-type")).toBe("application/json")
      const {proof} = await req.json()
      expect(url).toBe(`https://ai.m2-tech.cloud/#pair=${code}.${createHash("sha256").update(proof).digest("base64url")}`)
      return Response.json({key})
    }) as typeof fetch
    const response = await send("PUT", "claim")
    expect(await response.json()).toEqual({team:false, editable:true, connected:true, suite:false, unavailable:true, origin:"https://ai.m2-tech.cloud"})
    expect(managedKey(db,user.id)).toBe(key)
  } finally {
    globalThis.fetch = original
  }
})

test("managed provider is opt-in and team mode isolates the member's personal credential", async () => {
  const settings = new Map<string, string>()
  const db = {
    getSetting: (k: string) => settings.get(k) ?? null,
    setSetting: (k: string, v: string) => settings.set(k, v),
  } as unknown as Db
  const user = { id: "member", role: "user" }
  expect(await managedModels(db, user.id)).toEqual([])
  settings.set("managed_ai:member", "personal-fixture")
  settings.set("team_config", JSON.stringify({ mode: "team" }))
  expect(managedKey(db, user.id)).toBeNull()
  settings.set("managed_ai_team", "shared-fixture")
  const req = new Request("https://test/api/managed-ai")
  const status = await managedSettings(req, db, user)
  expect(await status.json()).toEqual({ team: true, connected: true, suite: false, editable: false, origin: "https://ai.m2-tech.cloud" })
  const remove = () => new Request(req, { method: "DELETE", body: JSON.stringify({ team: true }) })
  expect((await managedSettings(remove(), db, user)).status).toBe(403)
  expect(managedKey(db, user.id)).toBe("shared-fixture")
  expect((await managedSettings(remove(), db, { id: "owner", role: "admin" })).status).toBe(200)
  expect(managedKey(db, user.id)).toBeNull()
  settings.delete("team_config")
  expect(managedKey(db, user.id)).toBe("personal-fixture")
})

test("dashboard reads and switches the Open-bot AI chat provider with the stored key", async () => {
  const key = `obai_${"p".repeat(43)}`
  const settings = new Map<string, string>([["managed_ai:owner", key]])
  const db = {
    getSetting: (k: string) => settings.get(k) ?? null,
    setSetting: (k: string, v: string) => settings.set(k, v),
  } as unknown as Db
  const user = { id: "owner", role: "admin" }
  const send = (method: string, body?: unknown) => managedSettings(new Request("https://test/api/managed-ai", {
    method, body: body === undefined ? undefined : JSON.stringify(body),
  }), db, user)
  let plan = "basic", provider = "all"
  const posts: unknown[] = []
  const providers = () => [
    { id: "workers-ai", plus: false, available: true, models: ["inkling", "mistral"] },
    { id: "openai", plus: true, available: plan === "plus", models: ["gpt-5", "BAD ID"] },
    { id: "bogus", plus: false, available: true, models: [] },
  ]
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      expect(req.headers.get("authorization")).toBe(`Bearer ${key}`)
      if (req.url.endsWith("/v1/capabilities"))
        return Response.json({ plan, credits: 5, chat: provider === "openai" ? [{ id: "gpt-5", model: "gpt-5" }] : [{ id: "inkling", model: "x" }] })
      expect(req.url).toBe("https://ai.m2-tech.cloud/v1/provider")
      if (req.method === "POST") {
        const body = await req.json()
        posts.push(body)
        if (body.provider === "openai" && plan !== "plus") return Response.json({ code: "plus_required" }, { status: 403 })
        provider = body.provider
      }
      return Response.json({ provider, providers: providers(), chat: [] })
    }) as typeof fetch

    const initial = await (await send("GET")).json()
    expect(initial.provider).toBe("all")
    expect(initial.providers).toEqual([
      { id: "workers-ai", plus: false, available: true, models: ["inkling", "mistral"] },
      { id: "openai", plus: true, available: false, models: ["gpt-5"] },
    ])

    expect((await send("PUT", { team: false, action: "provider", provider: "unknown" })).status).toBe(400)
    const denied = await send("PUT", { team: false, action: "provider", provider: "openai" })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toEqual({ error: "plus_required" })

    plan = "plus"
    const switched = await send("PUT", { team: false, action: "provider", provider: "openai" })
    expect(switched.status).toBe(200)
    expect(await switched.json()).toMatchObject({ connected: true, provider: "openai", chat: [{ id: "gpt-5" }] })
    expect(posts).toEqual([{ provider: "openai" }, { provider: "openai" }])
    expect(await managedModels(db, user.id)).toEqual(["obai-auto", "obai-gpt-5"])

    // A portal without /v1/provider keeps the dashboard working and hides the picker.
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith("/v1/capabilities") ? Response.json({ plan, credits: 5, chat: [] }) : new Response(null, { status: 404 })) as typeof fetch
    const legacy = await (await send("GET")).json()
    expect(legacy.provider).toBeUndefined()
    expect(legacy.connected).toBe(true)
    expect((await send("PUT", { team: false, action: "provider", provider: "all" })).status).toBe(502)
  } finally {
    globalThis.fetch = original
  }
})

test("team members cannot switch the shared provider", async () => {
  const settings = new Map<string, string>([["team_config", JSON.stringify({ mode: "team" })], ["managed_ai_team", "shared"]])
  const db = { getSetting: (k: string) => settings.get(k) ?? null, setSetting: () => {} } as unknown as Db
  const response = await managedSettings(new Request("https://test/api/managed-ai", {
    method: "PUT", body: JSON.stringify({ team: true, action: "provider", provider: "all" }),
  }), db, { id: "member", role: "user" })
  expect(response.status).toBe(403)
})

test("desktop uses verified profiles, omits unsupported models and honors Auto availability", async () => {
  const db = { getSetting: (k: string) => k === "managed_ai:member" ? "test" : "" } as unknown as Db
  const original = globalThis.fetch
  const model = { id: "custom-acme.fast", model: "custom-acme.fast", tools: false, vision: false,
    streaming: true, context: 8192, output: 512 }
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      expect(req.headers.get("x-open-bot-chat-profiles")).toBe("1")
      if (req.url.endsWith("/provider")) return Response.json({ provider: "custom-acme",
        providers: [{ id: "custom-acme", plus: true, available: true, models: [model.id] }] })
      return Response.json({ plan: "plus", credits: 5, chat: [], autoAvailable: false,
        chatProfiles: [model, { ...model, id: "custom-acme.text", streaming: false },
          { ...model, id: "custom-acme.broken", context: -1 }] })
    }) as typeof fetch
    const { ids, profiles } = await managedProfiles(db, "member")
    expect(ids).toEqual(["obai-custom-acme.fast"])
    expect(managedCatalog(ids, profiles).models[ids[0]!]).toMatchObject({
      tool_call: false, attachment: false, limit: { context: 8192, output: 512 },
    })
    expect(managedCatalog(ids).models).toEqual({})
    const status = await managedSettings(new Request("https://test/api/managed-ai"), db, { id: "member", role: "admin" })
    expect(await status.json()).toMatchObject({ provider: "custom-acme", autoAvailable: false })
  } finally { globalThis.fetch = original }
})

test("catalog outages preserve desktop defaults, explicit empty snapshots remove unavailable models", async () => {
  const db = { getSetting: (k: string) => k === "managed_ai:member" ? "test" : "" } as unknown as Db
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async (_input: RequestInfo | URL) => new Response(null, { status: 503 })) as typeof fetch
    expect(await managedProviderConfig(db, "member")).toEqual({})
    await expect(managedModels(db, "member")).rejects.toThrow()
    const empty = { credits: 5, chat: [], autoAvailable: false }
    globalThis.fetch = (async (_input: RequestInfo | URL) => Response.json({ ...empty, chatProfiles: null })) as typeof fetch
    expect(await managedProviderConfig(db, "member")).toEqual({})
    globalThis.fetch = (async (_input: RequestInfo | URL) => Response.json({ ...empty, chatProfiles: [] })) as typeof fetch
    expect(await managedProviderConfig(db, "member")).toMatchObject({ "open-bot-ai": { models: {} } })
  } finally { globalThis.fetch = original }
})
