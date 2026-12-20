import { expect, test } from "bun:test"
import adapter from "../../../examples/inference-adapter/adapter"
import plugin from "../../../examples/inference-adapter/open-bot.plugin.json"
import example from "../../../examples/inference-provider/open-bot.plugin.json"
import runtimes from "../../../examples/inference-runtime/open-bot.plugin.json"
import services from "../../../examples/inference-services/open-bot.plugin.json"
import schema from "../schema/open-bot.plugin.schema.json"
import { pluginPermissionSummary, validatePluginManifest, validPluginProviders } from "./manifest"

const [provider] = example.providers
test("service consent identifies each destination and separate model selection", () => {
  const result = validatePluginManifest(services)
  if (!result.ok) throw new Error(JSON.stringify(result.issues))
  expect(result.manifest.providers as unknown).toEqual(services.providers)
  const summary = pluginPermissionSummary(result.manifest)
  const paths = ["images/generations", "videos/generations", "models3d/generations", "audio/speech", "audio/transcriptions", "embeddings"]
  for (const [i, path] of paths.entries()) {
    const service = services.providers[i]!
    const line = summary.find(s => s.includes(`${service.baseUrl}/${path}`))
    expect(line).toContain(service.auth.vault)
    expect(line).toContain("Config → Providers, then select a model")
    expect(line).toContain("personal account")
  }
})

test("services require static models and the shared HTTP destination and auth rules", () => {
  for (const service of services.providers) {
    expect(validPluginProviders([provider, { ...service, auth: { type: "none" } }])).toBe(true)
    for (const patch of [
      { kind: "constructor" }, { protocol: "anthropic-messages" }, { protocol: "cli" },
      { runtime: "agent" }, { entry: "adapter.ts" }, { discovery: { path: "/models" } },
      { baseUrl: "https://api.internal" }, { baseUrl: "http://api.example.com" }, { auth: { type: "api-key" } },
      { models: [] }, { models: undefined }, { models: [...service.models, ...service.models] },
      ...[{ context: 1024 }, { output: 1 }, { capabilities: {} }, { extra: true }].map(field => ({ models: [{ ...service.models[0], ...field }] })),
    ]) expect(validPluginProviders([{ ...service, ...patch }])).toBe(false)
  }
})

test("every embedding model requires a bounded integer dimension, other kinds forbid it", () => {
  const embedding = services.providers.find(p => p.kind === "embedding")!
  for (const dimension of [undefined, null, "1", 0, 1.5, 65537, 1, 65536]) {
    const models = [...embedding.models, { id: "second", dimension }]
    expect(validatePluginManifest({ ...services, providers: [{ ...embedding, models }] }).ok).toBe(dimension === 1 || dimension === 65536)
  }
  for (const other of [provider, ...services.providers.filter(p => p.kind !== "embedding")])
    expect(validPluginProviders([{ ...other, models: embedding.models }])).toBe(false)
})

const protocols = ["openai-compatible", "anthropic-messages", "openai-responses"]
test("schema offers exactly the supported chat protocols", () => {
  expect([...schema.properties.providers.items.properties.protocol.enum].sort()).toEqual([...protocols, "adapter", "acp", "cli"].sort())
})

test("runtime example discloses desktop access for both protocols", () => {
  const result = validatePluginManifest(runtimes)
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  expect(result.manifest.providers as unknown).toEqual(runtimes.providers)
  const consent = pluginPermissionSummary(result.manifest)
  for (const [i, chat] of runtimes.providers.entries()) {
    for (const text of [chat.protocol, chat.runtime, "as agent", "existing login", "desktop files", "network access", "reauthorize"])
      expect(consent[i]).toContain(text)
  }
})

test.each(["acp", "cli"])("%s requires an operator slug and static text-only models", protocol => {
  const chat = { ...runtimes.providers[0]!, protocol }
  const capabilities = { tools: false, vision: false, reasoning: false }
  expect(validPluginProviders([{ ...chat, models: [{ id: "default", capabilities }] }])).toBe(true)
  for (const patch of [
    ...[undefined, null, "", "../agent", "Agent", "-x", "x y", "constructor", "x".repeat(65)].map(runtime => ({ runtime })),
    { argv: ["/bin/example"] }, { baseUrl: provider.baseUrl }, { entry: "agent.ts" }, { discovery: { path: "/models" } },
    { auth: undefined }, { auth: provider.auth }, { auth: { type: "none", vault: "key" } },
    { models: undefined }, { models: [] }, { models: [{ id: "x" }, { id: "x" }] },
    ...Object.keys(capabilities).map(key => ({ models: [{ id: "x" }, { id: "y", capabilities: { [key]: true } }] })),
  ]) {
    const providers = [{ ...chat, ...patch }]
    expect(validPluginProviders(providers)).toBe(false)
    expect(validatePluginManifest({ ...runtimes, providers }).ok).toBe(false)
  }
})

test("HTTP providers reject runtime slugs", () => {
  for (const chat of [...protocols.map(protocol => ({ ...provider, protocol })), ...plugin.providers])
    expect(validPluginProviders([{ ...chat, runtime: "desktop-agent" }])).toBe(false)
})

test.each(protocols)("%s preserves model metadata and identifies the protocol in consent", protocol => {
  const chat = { ...provider, protocol }
  expect(validPluginProviders([{ ...chat, entry: "adapter.ts" }])).toBe(false)
  const result = validatePluginManifest({ ...example, providers: [chat] })
  if (!result.ok) throw Error(JSON.stringify(result))
  expect(result.manifest.providers as unknown).toEqual([chat])
  const consent = pluginPermissionSummary(result.manifest).join(" ")
  expect(consent).toContain(provider.baseUrl)
  expect(consent).toContain(protocol)
  expect(consent).toContain("reauthorize")
  expect(validatePluginManifest({ ...example, providers: [{ ...chat, auth: { type: "none" }, models: [] }] }).ok).toBe(true)
  expect(validatePluginManifest({ ...example, providers: [{ ...chat, discovery: undefined }] }).ok).toBe(true)
  expect(validatePluginManifest({ ...example, providers: [{ ...chat, discovery: { path: "/v1/models" } }] }).ok).toBe(false)
})

test("adapter requires static models and a safe TypeScript entry", () => {
  const chat = plugin.providers[0]!
  const result = validatePluginManifest(plugin)
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  const consent = pluginPermissionSummary(result.manifest).join(" ")
  for (const text of [chat.entry, `POST ${chat.baseUrl}`, "Bearer", "without network access"])
    expect(consent).toContain(text)
  expect(validPluginProviders([{ ...chat, auth: { type: "none" } }])).toBe(true)
  for (const patch of [
    { models: undefined }, { models: [] }, { discovery: { path: "/models" } },
    { baseUrl: "https://a.internal/chat" }, { auth: { type: "api-key" } },
    ...[undefined, "../a.ts", "a.js", ".ts", "A.ts", "a".repeat(62) + ".ts"].map(entry => ({ entry })),
  ]) expect(validPluginProviders([{ ...chat, ...patch }])).toBe(false)
})

test("adapter binds by file name, never by source or executable default", () => {
  const file = plugin.files[0]!
  expect(validatePluginManifest({ ...plugin, files: [{ ...file, source: "src/chat.ts" }] }).ok).toBe(true)
  for (const files of [undefined, [], [{ ...file, name: "other.ts" }], [{ ...file, exec: true }],
    [{ name: file.name, source: file.source }],
    [{ ...file, vendored: { name: "example", version: "1.0.0", path: "adapter.ts" } }],
  ]) {
    const result = validatePluginManifest({ ...plugin, files })
    if (result.ok) throw Error("Accepted invalid entry")
    expect(result.issues.map(issue => issue.path)).toContain("providers[0].entry")
  }
})

test("Ollama example translates JSON and raw NDJSON to OpenAI objects", async () => {
  const chat = { model: "test", messages: [{ role: "user", content: "Hi" }], stream: true }
  expect(adapter.request(chat)).toEqual(chat)
  expect(adapter.request({ ...chat, stream: false }).stream).toBe(false)
  const end = { message: { content: "!" }, done: true }
  expect(adapter.response(end, chat).choices).toEqual([
    { index: 0, message: { role: "assistant", content: "!" }, finish_reason: "stop" },
  ])
  async function* lines() {
    yield '{"message":{"content":"Hé"},"done":false}'
    yield ""
    yield JSON.stringify(end)
  }
  const chunks = []
  for await (const chunk of adapter.stream(lines(), chat)) {
    expect(chunk.object).toBe("chat.completion.chunk")
    chunks.push(chunk)
  }
  expect(chunks.map(c => c.choices[0])).toEqual([
    { index: 0, delta: { role: "assistant", content: "Hé" }, finish_reason: null },
    { index: 0, delta: { content: "!" }, finish_reason: "stop" },
  ])
  expect(chunks[0]!.id).toBe(chunks[1]!.id)
})

test("refuses ambiguous, unsafe or malformed declarations", () => {
  for (const patch of [
    {protocol:"anthropic"}, {protocol:"openai-response"}, {protocol:undefined}, {protocol:["openai-compatible"]},
    ...["http://example.com", "https://127.0.0.1", "https://a.internal", "https://x@example.com", "https://example.com/a/../b", "https://example.com/?key=x"].map(baseUrl => ({baseUrl})),
    {auth:{type:"api-key",vault:"inference:other"}}, {auth:{type:"none",vault:"api"}},
    {discovery:{path:"//other.com"}}, {models:[], discovery:undefined}, {headers:{}},
    {models:[{id:"x",context:10,output:11}]}, {models:[{id:"x",capabilities:{tools:1}}]},
    {models:[{id:"x",name:"{env:SECRET}"}]}, {models:[{id:"x"},{id:"x"}]},
  ]) expect(validatePluginManifest({...example, providers:[{...provider,...patch}]}).ok).toBe(false)
  expect(validatePluginManifest({...example, providers:[provider,provider]}).ok).toBe(false)
})

test("connector grants, discovery, authentication and sandbox execution are explicit", () => {
  const auth = { ...provider.auth, header: "x-example-key" }
  const discovery = { path: "/catalog", list: "items", id: "slug" }
  const manifest = { ...example, permissions: { ai: ["chat", "sandbox"] }, providers: [{ ...provider, auth, discovery }] }
  const result = validatePluginManifest(manifest)
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  expect(pluginPermissionSummary(result.manifest).join(" ")).toContain("x-example-key")
  expect(validPluginProviders([{ ...provider, auth: { ...provider.auth, oauth: "chat" } }])).toBe(true)
  for (const ai of [[], true, ["chat", "chat"], ["files"]])
    expect(validatePluginManifest({ ...manifest, permissions: { ai } }).ok).toBe(false)
  for (const patch of [
    { auth: { ...auth, header: "host" } }, { auth: { ...auth, oauth: "chat" } },
    { discovery: { ...discovery, path: "/../keys" } }, { discovery: { ...discovery, id: "constructor" } },
    { execution: "sandbox" },
  ]) expect(validPluginProviders([{ ...provider, ...patch }])).toBe(false)
  const runtime = runtimes.providers[0]!
  expect(validPluginProviders([{ ...runtime, execution: "sandbox" }])).toBe(true)
  expect(validPluginProviders([{ ...runtime, execution: "host" }])).toBe(false)
})
