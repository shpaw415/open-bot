import { expect, test } from "bun:test"
import { type Desktop, openDatabase, type User, type VikingProvider } from "@open-bot/db"
import { vikingConfig } from "./docker"
import { personalVikingEmbedding, pluginEmbedding } from "./plugin-embedding"
import { expectedVikingEmbedding } from "./viking-rebuild"
import { resolveVikingVlm } from "./viking-models"

const user = { id: "a" } as User
const db = openDatabase(":memory:")
const id = "obp-test-embed-123"
const model = "dense"
const row = { index: 0, embedding: [1, -2] }
const service = { id, model, dimension: 2, approvalRevision: () => "current", request: async () => Response.json({ data: [row] }).body! }
function req(extra: object = {}) {
  return new Request("http://control/embeddings", {
    method: "POST", body: JSON.stringify({ model, input: "hello", ...extra }),
  })
}

test("desktop pins broker URL and token while preserving custom VLM and saved settings", () => {
  const saved: VikingProvider = {
    embedProvider: "openai", embedAccountId: "", embedDimension: 512, embedModel: "old",
    apiKey: "vlm-key", baseURL: "https://vlm.example/v1", vlmProvider: "", vlmSource: "custom", vlmModel: "vision",
  }
  expect(personalVikingEmbedding(db, user.id, saved, () => null)).toBe(saved)
  expect(() => personalVikingEmbedding(db, user.id, saved, () => { throw Error("stale") })).toThrow("stale")
  const effective = personalVikingEmbedding(db, user.id, saved, () => service)
  const resolution = resolveVikingVlm(effective, null, () => "")
  if ("error" in resolution) throw Error(resolution.error)
  const desktop = { userId: user.id, llmToken: "desktop", vikingKey: "root" } as Desktop
  const config = vikingConfig(desktop, effective, resolution.vlm)
  expect(config.embedding.dense).toEqual({ provider: "openai", model, dimension: 2, input: "text",
    api_key: "desktop", api_base: expect.stringMatching(new RegExp(`/llm/v1/plugins/${id}$`)) })
  expect(config.vlm).toMatchObject({ api_key: saved.apiKey, api_base: saved.baseURL })
  expect(expectedVikingEmbedding(effective)).toEqual({ provider: "openai", model, dimension: 2 })
  expect(saved.embedModel).toBe("old")
})

test("invalid input, stale selection, provider, model and dimension never dispatch", async () => {
  let calls = 0
  const select = () => ({ ...service, request: async () => { calls++; throw Error() } })
  for (const extra of [{ input: [] }, { input: [1] }, { input: "x".repeat(1048576) }, { url: "override" }]) {
    expect((await pluginEmbedding(req(extra), db, user, id, select)).status).toBe(400)
  }
  for (const extra of [{ model: "other" }, { dimensions: 3 }]) {
    expect((await pluginEmbedding(req(extra), db, user, id, select)).status).toBe(409)
  }
  expect((await pluginEmbedding(req(), db, user, "old", select)).status).toBe(409)
  expect((await pluginEmbedding(req(), db, user, id, () => null)).status).toBe(409)
  expect((await pluginEmbedding(req(), db, user, id, () => { throw Error() })).status).toBe(409)
  expect(calls).toBe(0)
})

test("validates and reorders batches and serves the Python SDK base64 format", async () => {
  const input = ["one", "two"]
  const result = await pluginEmbedding(req({ input, encoding_format: "base64" }), db, user, id, () => ({
    ...service, request: async (body: unknown) => {
      expect(body).toEqual({ model, input, encoding_format: "float" })
      return Response.json({ data: [{ index: 1, embedding: [0, 0] }, row], secret: "hidden" }).body!
    },
  }))
  expect(await result.json()).toEqual({ object: "list", model, data: [
    { index: 0, object: "embedding", embedding: "AACAPwAAAMA=" },
    { index: 1, object: "embedding", embedding: "AAAAAAAAAAA=" },
  ] })
})

test("malformed vectors and provider errors are never relayed", async () => {
  for (const data of [[row], [row, row], [row, { index: 1, embedding: [1] }],
    [row, { index: 1, embedding: [1, "secret"] }], [row, { index: 1, embedding: [0, 1e99] }]]) {
    const result = await pluginEmbedding(req({ input: ["one", "two"] }), db, user, id, () => ({
      ...service, request: async () => Response.json({ data, detail: "secret" }).body!,
    }))
    expect(result.status).toBe(502)
    expect(await result.text()).not.toContain("secret")
  }
})
