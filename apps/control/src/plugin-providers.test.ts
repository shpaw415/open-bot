import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inferenceMergeScript } from "./docker"
import { openDatabase, type User } from "@open-bot/db"
import example from "../../../examples/inference-provider/open-bot.plugin.json"
import adapter from "../../../examples/inference-adapter/open-bot.plugin.json"
import runtimes from "../../../examples/inference-runtime/open-bot.plugin.json"
import { inferenceConfig, inferenceChat, inferenceSettings, selectedService } from "./plugin-providers"
import serviceExample from "../../../examples/inference-services/open-bot.plugin.json"
import { services } from "@open-bot/plugin-kit"
import { checkProviderHeaders, providerAddress, type providerRequest } from "./plugin-provider-network"

const user: User = {id:"a",email:"a@localhost",role:"user",passwordHash:"hash",createdAt:1,mustChangePassword:false,disabled:false}
const signal = new AbortController().signal
const model = example.providers[0].models[0].id

async function fixture(sync = async () => {}) {
  const db = openDatabase(":memory:")
  db.createUser(user)
  db.createInstalledPlugin({id:"row",userId:user.id,pluginId:example.id,version:example.version,
    manifest:JSON.stringify(example),readme:null,enabled:true,applied:"{}",createdAt:1,updatedAt:1})
  const url = "https://dashboard/api/providers/plugins"
  const status = await inferenceSettings(new Request(url),db,user)
  const [{id,baseUrl}] = (await status.json()).providers
  const calls: {base:string;key:string;body:object|null}[] = []
  const request: typeof providerRequest = async (base,key,body,_probe,current) => {
    if (!current()) throw Error()
    calls.push({base,key,body})
    return Response.json(body ? {choices:[{message:{content:"ok"}}]} : {data:[{id:model},{id:"new"},{id:"new"},{id:"{env:SECRET}"},{id:key}]}).body!
  }
  const post = (action:string,extra:object={}) => inferenceSettings(new Request(url, {
    method:"POST",headers:{"x-open-bot-provider":"1"},body:JSON.stringify({id,baseUrl,action,key:"fixture-secret",...extra}),
  }),db,user,undefined,request,sync)
  const chat = (name = model) => inferenceChat(db,user,id,{model:name},signal,request)
  return {db,id,chat,post,calls,baseUrl}
}

test("failed desktop sync reports persisted consent and team lock still allows revocation", async () => {
  const {db, post, chat} = await fixture(async () => { throw Error("offline") })
  const saved = await (await post("authorize")).json()
  expect(saved.syncPending).toBe(true)
  expect(saved.providers[0].authorized).toBe(true)
  db.setSetting("team_config", JSON.stringify({mode:"team"}))
  expect((await post("test")).status).toBe(403)
  const revoked = await (await post("revoke")).json()
  expect(revoked.providers[0].authorized).toBe(false)
  db.setSetting("team_config", "{}")
  expect((await chat()).status).toBe(403)
})

test("no requests until destination-bound authorization, no reuse of ordinary keys", async () => {
  const {db,post,chat,calls} = await fixture()
  db.setUserKey("a","example-chat",{apiKey:"unrelated",accountId:"",gatewayToken:"",gatewayId:"",gatewaySlug:"",baseUrl:""})
  expect((await chat()).status).toBe(403)
  expect((await post("discover")).status).toBe(403)
  expect((await post("authorize",{baseUrl:"https://elsewhere.com"})).status).toBe(409)
  expect((await post("authorize",{key:"x\r\nx"})).status).toBe(400)
  expect(await (await post("authorize")).text()).not.toContain("fixture-secret")
  expect(calls).toHaveLength(0)
  expect((await chat()).ok).toBe(true)
  expect(calls[0].key).toBe("fixture-secret")
  expect(JSON.stringify(inferenceConfig(db,user))).not.toContain("fixture-secret")
  await post("revoke")
  expect((await chat()).status).toBe(403)
  expect(db.getUserKeys("a").map(k=>k.slug)).toEqual(["example-chat"])
})

test("discovery supplements static metadata, test sends a fixed probe, rotation invalidates discovery", async () => {
  const {db,id,post,chat,calls,baseUrl} = await fixture()
  await post("authorize")
  expect((await chat("new")).status).toBe(403)
  expect((await post("discover")).ok).toBe(true)
  const config = inferenceConfig(db,user)[id]
  expect(Object.keys(config.models)).toEqual([model,"new"])
  expect(config.models[model].limit.context).toBe(64000)
  expect(config.options.baseURL).toBe(`{env:OPEN_BOT_LLM_URL}/plugins/${id}`)
  expect((await chat("new")).ok).toBe(true)
  expect((await post("test",{messages:["private"]})).ok).toBe(true)
  expect(calls[2]).toEqual({base:baseUrl,key:"fixture-secret",body:{model,messages:[{role:"user",content:"Hi"}],max_tokens:1,stream:false}})
  await post("authorize",{key:"rotated"})
  expect((await chat("new")).status).toBe(403)
  await chat()
  expect(calls.at(-1)?.key).toBe("rotated")
})

test("live broker fails closed after disable, team lock, destination upgrade and removal", async () => {
  const {db,post,chat} = await fixture()
  await post("authorize")
  db.setInstalledPluginEnabled("a",example.id,false)
  expect((await chat()).status).toBe(403)
  db.setInstalledPluginEnabled("a",example.id,true)
  expect((await chat()).ok).toBe(true)
  db.setSetting("team_config",JSON.stringify({mode:"team"}))
  expect((await chat()).status).toBe(403)
  expect((await post("authorize")).status).toBe(403)
  db.setSetting("team_config","{}")
  const changed = structuredClone(example)
  changed.providers[0].baseUrl += "/other"
  db.updateInstalledPlugin("a",example.id,{manifest:JSON.stringify(changed),version:"2.0.0",readme:null})
  expect((await chat()).status).toBe(403)
  expect(inferenceConfig(db,user)).toEqual({})
  db.deleteInstalledPlugin("a",example.id)
  expect((await chat()).status).toBe(403)
})

for (const [protocol, path, sdk] of [
  ["anthropic-messages", "messages", "@ai-sdk/anthropic"],
  ["openai-responses", "responses", "@ai-sdk/openai"],
] as const) {
  test(`${protocol} requires new consent and only accepts its native endpoint`, async () => {
    const {db, post, id: previous, baseUrl} = await fixture()
    await post("authorize")
    const manifest = structuredClone(example)
    manifest.providers[0].protocol = protocol
    db.updateInstalledPlugin(user.id, example.id, {manifest: JSON.stringify(manifest), version:"2.0.0", readme:null})
    expect(inferenceConfig(db, user)).toEqual({})
    const url = "https://dashboard/api/providers/plugins"
    const [row] = (await (await inferenceSettings(new Request(url), db, user)).json()).providers
    expect(row.id).not.toBe(previous)
    expect(row.protocol).toBe(protocol)
    const calls: unknown[] = []
    const request: typeof providerRequest = async (_, key, body, probe, current, _signal, wire) => {
      if (!current() || key !== "new-secret" || wire !== protocol) throw Error()
      calls.push(body)
      return Response.json(path === "messages" ? {type:"message", content:[]} :
        {object:"response", status:probe ? "incomplete" : "completed", output:[]}).body!
    }
    const action = (action: string) => inferenceSettings(new Request(url, {
      method:"POST", headers:{"x-open-bot-provider":"1"},
      body:JSON.stringify({id:row.id, baseUrl, action, key:"new-secret"}),
    }), db, user, undefined, request, async () => {})
    expect((await action("authorize")).ok).toBe(true)
    expect(inferenceConfig(db,user)[row.id].npm).toBe(sdk)
    expect((await action("test")).ok).toBe(true)
    expect(calls[0]).toMatchObject(path === "messages" ? {max_tokens:1} : {max_output_tokens:16,store:false})
    expect((await inferenceChat(db,user,row.id,{model},signal,request)).status).toBe(403)
    const body = path === "responses" ? {model, input:"hello", store:true} : {model, messages:[]}
    expect((await inferenceChat(db,user,row.id,body,signal,request,path)).ok).toBe(true)
    expect(calls).toHaveLength(2)
    if (path === "responses") expect(calls[1]).toMatchObject({store:false})
  })
}

test("adapter consent binds the installed source, even on same-version reinstall", async () => {
  const db = openDatabase(":memory:")
  db.createUser(user)
  const source = await Bun.file(import.meta.dir + "/../../../examples/inference-adapter/adapter.ts").text()
  db.createInstalledPlugin({id:"adapter",userId:user.id,pluginId:adapter.id,version:adapter.version,
    manifest:JSON.stringify(adapter),readme:null,enabled:true,applied:"{}",createdAt:1,updatedAt:1})
  const url = "https://dashboard/api/providers/plugins"
  const rows = async () => (await (await inferenceSettings(new Request(url),db,user)).json()).providers
  expect(await rows()).toEqual([])
  const install = (code: string) => db.setInstalledPluginApplied(user.id, adapter.id, {
    ...db.installedPlugin(user.id, adapter.id)!.applied, inferenceAdapters:{"adapter.ts":code},
  })
  install(source)
  const [{id,baseUrl,digest}] = await rows()
  expect(digest).toHaveLength(64)
  const calls: unknown[] = []
  const request: typeof providerRequest = async (url,key,payload,probe,current,_signal,protocol) => {
    if (!current() || key !== "isolated-key" || url !== baseUrl || protocol !== "adapter") throw Error()
    calls.push(payload)
    const result = {message:{content:"fixture reply"},done:true}
    return probe ? Response.json(result).body! : new Response(JSON.stringify(result)+"\n").body!
  }
  const action = (action:string) => inferenceSettings(new Request(url, {
    method:"POST", headers:{"x-open-bot-provider":"1"},
    body:JSON.stringify({id,baseUrl,action,key:"isolated-key"}),
  }),db,user,undefined,request,async () => {})
  expect((await action("authorize")).ok).toBe(true)
  expect(inferenceConfig(db,user)[id].npm).toBe("@ai-sdk/openai-compatible")
  const chat = {model:adapter.providers[0].models[0].id, messages:[{role:"user",content:"hello"}], stream:true}
  if (process.env.TEST_ADAPTER_DOCKER === "1") {
    expect((await action("test")).status).toBe(200)
    const reply = await (await inferenceChat(db,user,id,chat,signal,request)).text()
    expect(reply).toContain("fixture reply")
    expect(reply).toEndWith("data: [DONE]\n\n")
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(chat)
    // Revoke after entering the offline adapter but before it produces its
    // upstream request. The original destination consent remains valid.
    let granted = true
    const delayed = inferenceChat(db, user, id, chat, signal, request, "chat/completions", () => granted)
    granted = false
    expect((await delayed).status).toBe(502)
    expect(calls).toHaveLength(2)
  }
  install(source + "\n// new revision")
  expect((await rows())[0].authorized).toBe(false)
  expect((await action("authorize")).status).toBe(409)
  expect((await inferenceChat(db,user,id,chat,signal,request)).status).toBe(403)
}, 35000)

test("desktop grants bind exact operator argv; removed commands stay revocable", async () => {
  const db = openDatabase(":memory:")
  db.createUser(user)
  db.createInstalledPlugin({id:"runtime",userId:user.id,pluginId:runtimes.id,version:runtimes.version,
    manifest:JSON.stringify(runtimes),readme:null,enabled:true,applied:"{}",createdAt:1,updatedAt:1})
  const url = "https://dashboard/api/providers/plugins"
  const rows = async () => (await (await inferenceSettings(new Request(url), db, user)).json()).providers
  const post = (row: {id:string;baseUrl:string}, action = "authorize") => inferenceSettings(new Request(url, {
    method:"POST", headers:{"x-open-bot-provider":"1"},
    body:JSON.stringify({id:row.id, baseUrl:row.baseUrl, action}),
  }), db, user, undefined, undefined, async () => {})
  const previous = process.env.OPEN_BOT_PLUGIN_RUNTIMES
  try {
    const register = (arg:string) => {
      process.env.OPEN_BOT_PLUGIN_RUNTIMES = JSON.stringify({
        "desktop-agent":{protocol:"cli",argv:["/bin/wrong-protocol"]},
        "desktop-writer":{protocol:"cli",argv:["/bin/writer",arg]},
      })
    }
    register("--first")
    const [agent, writer] = await rows()
    expect((await post(agent)).status).toBe(409)
    expect(writer.argv).toEqual(["/bin/writer","--first"])
    expect((await post(writer)).ok).toBe(true)
    expect(inferenceConfig(db,user)[writer.id].models.writer.tool_call).toBe(false)
    register("--second")
    expect(inferenceConfig(db,user)).toEqual({})
    expect((await post(writer)).status).toBe(409)
    delete process.env.OPEN_BOT_PLUGIN_RUNTIMES
    const missing = (await rows())[1]
    expect(missing.staleGrant).toBe(true)
    expect((await post(missing,"revoke")).ok).toBe(true)
    register("--first")
    expect(inferenceConfig(db,user)).toEqual({})
  } finally {
    if (previous === undefined) delete process.env.OPEN_BOT_PLUGIN_RUNTIMES
    else process.env.OPEN_BOT_PLUGIN_RUNTIMES = previous
  }
})

test("service grants require selection, never authorize chat and fail closed until reset", async () => {
  const db = openDatabase(":memory:")
  db.createUser(user)
  db.createInstalledPlugin({id:"services",userId:user.id,pluginId:serviceExample.id,version:serviceExample.version,
    manifest:JSON.stringify(serviceExample),readme:null,enabled:true,applied:"{}",createdAt:1,updatedAt:1})
  const url = "https://dashboard/api/providers/plugins"
  const {providers} = await (await inferenceSettings(new Request(url), db, user)).json()
  expect(providers).toHaveLength(6)
  for (const kind of Object.keys(services) as (keyof typeof services)[]) {
    const {id,baseUrl,models,path} = providers.find((p:{kind:string}) => p.kind === kind)
    const model = models[0]
    const post = (action:string) => inferenceSettings(new Request(url, {
      method:"POST",headers:{"x-open-bot-provider":"1"},
      body:JSON.stringify({action,id,baseUrl,model,kind,key:"test-key"}),
    }),db,user)
    expect(path).toBe(services[kind].path)
    expect((await post("select")).status).toBe(409)
    expect((await post("authorize")).ok).toBe(true)
    expect(selectedService(db,user.id,kind)).toBeNull()
    expect((await post("select")).ok).toBe(true)
    expect(inferenceConfig(db,user)).toEqual({})
    expect((await inferenceChat(db,user,id,{model},signal)).status).toBe(403)
    const active = selectedService(db,user.id,kind)!
    expect(active.model).toBe(model)
    db.setSetting("team_config", JSON.stringify({mode:"team"}))
    expect(selectedService(db,user.id,kind)).toBeNull()
    db.setSetting("team_config", "{}")
    expect((await post("revoke")).ok).toBe(true)
    await expect(active.request({model},signal)).rejects.toThrow("changed")
    expect(() => selectedService(db,user.id,kind)).toThrow("unavailable")
    expect((await post("reset")).ok).toBe(true)
    expect(selectedService(db,user.id,kind)).toBeNull()
  }
  db.close()
})

test("broker honors Retry-After, preserves backups on rotation and clears them on revoke", async () => {
  const {db,id,post} = await fixture()
  await post("authorize")
  const backup = "spare-fixture-key"
  expect(await (await post("addKey", {key:backup})).text()).not.toContain(backup)
  expect((await post("poolMode", {mode:"failover"})).ok).toBe(true)
  const seen: string[] = []
  const request: typeof providerRequest = async (_, key) => {
    seen.push(key)
    if (key !== backup) checkProviderHeaders("HTTP/1.1 429 Too Many Requests\r\nrEtRy-AfTeR: 75")
    return Response.json({choices:[{message:{content:"ok"}}]}).body!
  }
  const before = Date.now()
  for (let i=0;i<2;i++) expect((await inferenceChat(db,user,id,{model},signal,request)).ok).toBe(true)
  expect(seen).toEqual(["fixture-secret",backup,backup])
  const status = await (await inferenceSettings(new Request("https://dashboard/api/providers/plugins"),db,user)).json()
  expect(status.providers[0].pool.keys[0].cooldownUntil).toBeGreaterThanOrEqual(before+75000)
  expect((await post("authorize", {key:backup})).status).toBe(400)
  const rotated = await (await post("authorize", {key:"replaced"})).json()
  expect(rotated.providers[0].pool.keys).toHaveLength(2)
  expect(rotated.providers[0].pool.keys[0].cooldownUntil).toBe(0)
  await post("revoke")
  const fresh = await (await post("authorize")).json()
  expect(fresh.providers[0].pool.keys).toHaveLength(1)
  expect(fresh.providers[0].pool.mode).toBe("primary")
  db.close()
})

test("mixed public/private A records fail closed", async () => {
  for (const ip of ["127.0.0.1","169.254.169.254","10.0.0.1","172.17.0.1","100.64.0.1","::1"])
    await expect(providerAddress("example.com",async()=>["8.8.8.8",ip])).rejects.toThrow()
})

test("desktop merge is idempotent, drops removed defaults and preserves other providers", async () => {
  const { db, post, id } = await fixture()
  await post("authorize")
  const home = mkdtempSync(join(tmpdir(), "ob-inference-"))
  try {
    const dir = join(home, ".config/opencode")
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "opencode.json")
    const original = { provider: { "open-bot-ai": { name: "AI" } }, mcp: {}, small_model: "other/model" }
    writeFileSync(path, JSON.stringify({ ...original, model: `${id}/${model}` }))
    function merge(config: object = inferenceConfig(db, user)) {
      const proc = Bun.spawnSync([process.execPath, "-e", inferenceMergeScript], {
        env: { HOME: home }, stdin: Buffer.from(JSON.stringify(config)),
      })
      expect(proc.exitCode).toBe(0)
      return proc.stdout.toString().trim()
    }
    expect(merge()).toBe("changed")
    expect(merge()).toBe("")
    expect(readFileSync(path,"utf8")).not.toContain("fixture-secret")
    await post("revoke")
    expect(merge()).toBe("changed")
    expect(JSON.parse(readFileSync(path,"utf8"))).toEqual(original)
    writeFileSync(path, JSON.stringify({ ...original, model: "open-bot-ai/obai-auto" }))
    const provider = { "open-bot-ai": { name: "AI", models: {} } }
    expect(merge(provider)).toBe("changed")
    expect(JSON.parse(readFileSync(path,"utf8"))).toEqual({ ...original, provider })
  } finally { rmSync(home,{recursive:true,force:true}) }
})

test("a pending microphone test cannot follow a plugin credential change", async () => {
  const { speechTestsFor } = await import("./speech-test")
  const db = openDatabase(":memory:")
  try {
    db.createUser(user)
    db.ensureDesktop({
      userId: user.id, llmToken: "t", opencodePassword: "p", vikingKey: "v",
      selectedProvider: null, selectedModel: null, thinkingEffort: null, lastActiveAt: 1,
    })
    db.createInstalledPlugin({
      id: "services", userId: user.id, pluginId: serviceExample.id,
      version: serviceExample.version, manifest: JSON.stringify(serviceExample),
      readme: null, enabled: true, applied: "{}", createdAt: 1, updatedAt: 1,
    })
    const url = "https://dashboard/api/providers/plugins"
    const { providers } = await (await inferenceSettings(new Request(url), db, user)).json()
    const { id, baseUrl, models } = providers.find((p: { kind: string }) => p.kind === "stt")
    const post = (action: string, key: string) => inferenceSettings(new Request(url, {
      method: "POST", headers: { "x-open-bot-provider": "1" },
      body: JSON.stringify({ action, id, baseUrl, model: models[0], kind: "stt", key }),
    }), db, user)
    expect((await post("authorize", "first-key")).ok).toBe(true)
    expect((await post("select", "first-key")).ok).toBe(true)
    const tests = speechTestsFor(db, user.id, () => true)
    const first = tests.review("stt")!
    expect(first.destination).toBe(id + "/" + models[0])
    expect((await post("authorize", "second-key")).ok).toBe(true)
    const second = tests.review("stt")!
    expect(second.destination).toBe(first.destination)
    expect(second.revision).not.toBe(first.revision)
    expect(tests.run("stt", first.revision, signal)).toBeNull()
    db.updateInstalledPlugin(user.id, serviceExample.id, {
      version: serviceExample.version, manifest: JSON.stringify(serviceExample), readme: null,
    })
    expect(tests.review("stt")?.destination).toBe(first.destination)
    expect(tests.run("stt", second.revision, signal)).toBeNull()
  } finally {
    db.close()
  }
})
