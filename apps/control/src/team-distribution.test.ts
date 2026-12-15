import { expect, spyOn, test } from "bun:test"
import * as docker from "./docker"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type User } from "@open-bot/db"
import { handleAdmin } from "./admin"
import { saveTeamConfig, setTeamOpencodeAuth } from "./team"
import { applyTeamChange, pushTeamOpencodeAuth, refreshTeamOpencodeAuth } from "./team-apply"

test("legacy snapshot rotation and empty capture clean members on wake, preserving source and personal keys", async () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-team-"))
  const path = join(root, "db.sqlite")
  const db = openDatabase(path)
  const api = (key: string) => ({ type: "api", key })
  const old = { rotate: api("SECRET-old"), drop: api("SECRET-drop"), keep: api("SECRET-keep"), same: api("SECRET-same") }
  const personal = { other: old.drop, keep: api("personal"), same: old.same, oauth: { type: "oauth", refresh: "private" } }
  const file = (id: string) => join(root, id, ".local/share/opencode/auth.json")
  const read = (id: string) => JSON.parse(readFileSync(file(id), "utf8"))
  for (const id of ["admin", "awake", "asleep"]) {
    db.createUser({ id, role: id === "admin" ? "admin" : "user", email: `${id}@test`, passwordHash: "-", createdAt: 1, disabled: false, mustChangePassword: false, marketplaceApiKey: null })
    db.ensureDesktop({ userId: id, llmToken: `token-${id}`, opencodePassword: "pw", vikingKey: "vk", selectedProvider: null, selectedModel: null, thinkingEffort: null, lastActiveAt: 1 })
    db.setUserKey(id, "same", { apiKey: old.same.key, accountId: "", gatewayId: "", gatewayToken: "", gatewaySlug: "", baseUrl: "" })
    mkdirSync(join(root, id, ".local/share/opencode"), { recursive: true })
    writeFileSync(file(id), JSON.stringify(id === "admin" ? old : { ...old, ...personal }))
  }
  saveTeamConfig(db, { mode: "team" })
  setTeamOpencodeAuth(db, old)
  const next = { rotate: api("SECRET-new"), keep: api("SECRET-replacement"), same: old.same }
  const capture = spyOn(docker, "captureOpencodeAuth").mockResolvedValue(next)
  const phase = spyOn(docker, "desktopPhase").mockImplementation(async id => id === "asleep" ? "sleeping" : "running")
  const restart = spyOn(docker, "restartOpencode").mockResolvedValue(undefined)
  const config = spyOn(docker, "syncOpenAiBrokerConfig").mockResolvedValue(false)
  const cleanup = spyOn(docker, "removeBrokerOpenAiAuth").mockResolvedValue(false)
  let sleeping = true
  const sync = spyOn(docker, "syncOpencodeAuth").mockImplementation(async (id, entries, adminGrant, legacy) => {
    if (sleeping && id === "asleep") throw new Error("desktop unavailable")
    const proc = Bun.spawnSync(["sh", join(import.meta.dir, "../../../images/opencode/apply-opencode-auth.sh")], {
      env: { ...process.env, HOME: join(root, id) },
      stdin: Buffer.from(JSON.stringify({ entries, adminGrant, legacy, verify: true })),
    })
    expect(proc.exitCode).toBe(0)
    const result = JSON.parse(proc.stdout.toString())
    expect(result.legacyChecked).toBe(true)
    return result
  })
  try {
    const rotated = await refreshTeamOpencodeAuth(db, "admin")
    expect(rotated?.pending).toBe(1)
    expect(sync.mock.calls.some(([id]) => id === "asleep")).toBe(false)
    expect(read("awake")).toEqual({ ...personal, ...next })
    expect(read("asleep")).toEqual({ ...old, ...personal })
    capture.mockResolvedValue({})
    await refreshTeamOpencodeAuth(db, "admin")
    expect(read("awake")).toEqual(personal)
    expect(read("admin")).toEqual(old)
    sleeping = false
    const reopened = openDatabase(path)
    const pending = reopened.getSetting("team_auth_legacy:asleep")
    expect(pending).not.toContain("SECRET")
    reopened.setRole("asleep", "admin")
    sync.mockRejectedValueOnce(new Error("offline"))
    await expect(pushTeamOpencodeAuth(reopened, "asleep")).rejects.toThrow("offline")
    expect(reopened.getSetting("team_auth_legacy:asleep")).toBe(pending)
    await pushTeamOpencodeAuth(reopened, "asleep")
    expect(reopened.getSetting("team_auth_legacy:asleep")).toBe("")
    expect(read("asleep")).toEqual(personal)
    reopened.setRole("asleep", "user")
    expect(await pushTeamOpencodeAuth(reopened, "asleep")).toBeNull()
  } finally {
    for (const method of [capture, phase, restart, config, cleanup, sync]) method.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

test("overlapping media jobs resolve queued writes after vault revocation", async () => {
  const db = openDatabase(":memory:")
  const id = crypto.randomUUID()
  db.createUser({id,role:"user",email:"media@test",passwordHash:"-",createdAt:1,disabled:false,mustChangePassword:false,marketplaceApiKey:null})
  db.ensureDesktop({userId:id,llmToken:"local",opencodePassword:"pw",vikingKey:"vk",selectedProvider:null,selectedModel:null,thinkingEffort:null,lastActiveAt:1})
  const provider = {provider:"replicate" as const, model:"", accountId:"", apiKey:""}
  saveTeamConfig(db, {mode:"team",providers:{image:provider,video:provider,model3d:provider}})
  const rotate = (apiKey:string) => db.setTeamKey("replicate", {apiKey,accountId:"",gatewayId:"",gatewaySlug:"",gatewayToken:"",baseUrl:""})
  const apply = () => applyTeamChange(db, undefined, {slugs:["replicate"],skipSharedViking:true})
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const phase = spyOn(docker,"desktopPhase").mockResolvedValue("running")
  const writes: (string | null)[] = []
  const image = spyOn(docker,"syncImageAuth").mockImplementation(async (_, value) => {
    if (value?.token === "first") {
      entered.resolve()
      await release.promise
    }
    writes.push(value?.token ?? null)
    return true
  })
  const video = spyOn(docker,"syncVideoAuth").mockResolvedValue(true)
  const model = spyOn(docker,"syncModel3dAuth").mockResolvedValue(true)
  try {
    rotate("first")
    const first = apply()
    await entered.promise
    rotate("second")
    const second = apply()
    await Promise.resolve()
    rotate("")
    const removal = apply()
    await Promise.resolve()
    release.resolve()
    const results = await Promise.all([first,second,removal])
    expect(results.flat().map(r => r.status)).toEqual(["applied","applied","applied"])
    expect(writes).toEqual(["first",null,null])
    for (const method of [video,model]) expect(method.mock.calls.at(-1)?.[1]).toBeNull()
  } finally {
    release.resolve()
    for (const method of [phase,image,video,model]) method.mockRestore()
  }
})

test("real helper rotates, restores only owned entries and reports OAuth conflicts", () => {
  const home = mkdtempSync(join(tmpdir(), "team-auth-"))
  const dir = join(home, ".local/share/opencode")
  const file = join(dir, "auth.json")
  const api = (key: string) => ({ type: "api", key })
  const read = () => JSON.parse(readFileSync(file, "utf8"))
  const apply = (entries: object) => {
    const result = Bun.spawnSync(["sh", join(import.meta.dir, "../../../images/opencode/apply-opencode-auth.sh")], {
      env: {...process.env, HOME: home}, stdin: Buffer.from(JSON.stringify({entries, verify:true})),
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).not.toContain("SECRET")
    return JSON.parse(result.stdout.toString())
  }
  try {
    mkdirSync(dir, {recursive:true})
    const original = {a:api("SECRET-personal"), login:{type:"oauth", refresh:"SECRET"}, same:api("SECRET-same")}
    writeFileSync(file, JSON.stringify(original))
    const desired = {a:api("SECRET-one"), b:api("SECRET-two"), c:api("SECRET-three"), login:api("SECRET"), same:original.same}
    expect(apply(desired)).toEqual({changed:["a","b","c"], verified:true, blocked:1})
    expect(apply(desired).changed).toEqual([])
    apply({...desired, a:api("SECRET-rotated")})
    expect(read().a.key).toBe("SECRET-rotated")
    writeFileSync(file, JSON.stringify({...read(), b:api("SECRET-later")}))
    expect(apply({}).changed).toEqual(["a","c"])
    expect(read()).toEqual({...original, b:api("SECRET-later")})
  } finally { rmSync(home, {recursive:true, force:true}) }
})

test("admin removal, pending, failure redaction and retry against SQLite", async () => {
  const db = openDatabase(":memory:")
  const actor = {id: crypto.randomUUID(), role:"admin", email:"fixture@test", passwordHash:"-", createdAt:1, disabled:false, mustChangePassword:false, marketplaceApiKey:null} satisfies User
  db.createUser(actor)
  db.ensureDesktop({userId:actor.id, llmToken:"SECRET-token", opencodePassword:"SECRET-pw", vikingKey:"vk", selectedProvider:null, selectedModel:null, thinkingEffort:null,lastActiveAt:1})
  saveTeamConfig(db, {mode:"team"})
  const request = async (path:string, method:string, body?:object) => {
    const url = new URL(`http://localhost/api/admin/team/${path}`)
    const response = await handleAdmin(new Request(url, {method, body:JSON.stringify(body)}), url, db, actor)
    expect(response?.status).toBe(200)
    const text = await response!.text()
    expect(text).not.toContain("SECRET")
    return JSON.parse(text)
  }
  const slug = "openai"
  const phase = spyOn(docker, "desktopPhase").mockResolvedValue("running")
  const sync = spyOn(docker, "syncOpencodeAuth").mockRejectedValue(new Error("SECRET-runtime"))
  const config = spyOn(docker, "syncOpenAiBrokerConfig").mockResolvedValue(false)
  const cleanup = spyOn(docker, "removeBrokerOpenAiAuth").mockResolvedValue(false)
  try {
  const failure = await request("keys", "PUT", {slug,apiKey:"SECRET-key"})
  expect(failure.receipt.failed).toBe(1)
  expect(failure.receipt.applied).toBe(0)
  expect(sync.mock.calls[0]?.[1]).toEqual({openai:{type:"api",key:"SECRET-key"}})
  phase.mockResolvedValue("sleeping")
  const saved = await request("keys", "PUT", {slug,apiKey:"SECRET-key"})
  expect(saved.receipt.pending).toBe(1)
  expect(saved.receipt.applied).toBe(0)
  await request("keys", "DELETE", {slug})
  expect(db.getTeamKey(slug)?.apiKey).toBe("")
  expect((await request("apply","GET")).receipt.pending).toBe(1)
  const retry = await request("apply","POST")
  expect(retry.receipt.pending).toBe(1)
  expect(sync).toHaveBeenCalledTimes(1)
  expect(db.getSetting("team_apply_receipt")).not.toContain("SECRET")
  } finally {
    for (const method of [phase, sync, config, cleanup]) method.mockRestore()
  }
})

test("queued wake reads the latest revision and retries a failed reload only once", async () => {
  const db = openDatabase(":memory:")
  const id = crypto.randomUUID()
  db.createUser({id, role:"admin", email:"queue@test", passwordHash:"-", createdAt:1, disabled:false, mustChangePassword:false, marketplaceApiKey:null})
  db.ensureDesktop({userId:id,llmToken:"local",opencodePassword:"pw",vikingKey:"vk",selectedProvider:null,selectedModel:null,thinkingEffort:null,lastActiveAt:1})
  saveTeamConfig(db, {mode:"team"})
  setTeamOpencodeAuth(db, {foo:{type:"api",key:"one"}})
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const sync = spyOn(docker, "syncOpencodeAuth").mockResolvedValue({changed:[]})
    .mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return {changed:["foo"]}
    })
  const restart = spyOn(docker,"restartOpencode").mockResolvedValue(undefined).mockRejectedValueOnce(new Error("reload failed"))
  try {
    const first = pushTeamOpencodeAuth(db,id)
    await entered.promise
    const second = pushTeamOpencodeAuth(db,id)
    setTeamOpencodeAuth(db,{foo:{type:"api",key:"two"}})
    await Promise.resolve()
    expect(sync).toHaveBeenCalledTimes(1)
    release.resolve()
    await expect(first).rejects.toThrow("reload failed")
    await second
    expect(sync.mock.calls[1]?.[1]).toEqual({foo:{type:"api",key:"two"}})
    await pushTeamOpencodeAuth(db,id)
    expect(restart).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve()
    sync.mockRestore()
    restart.mockRestore()
  }
})

test("actual broker edit refuses a stale file and preserves unrelated credentials", () => {
  const home = mkdtempSync(join(tmpdir(), "broker-cas-"))
  const dir = join(home,".local/share/opencode")
  const file = join(dir,"auth.json")
  const next = {other:{type:"api",key:"SECRET"}}
  const expected = {...next,openai:{type:"api",key:"local"}}
  const edit = () => Bun.spawnSync(["sh",join(import.meta.dir,"../../../images/opencode/apply-opencode-auth.sh")],{
    env:{HOME:home,PATH:process.env.PATH},stdin:Buffer.from(JSON.stringify({entries:{},brokerEdit:{expected,next}})),
  })
  try {
    mkdirSync(dir,{recursive:true})
    writeFileSync(file,JSON.stringify(expected))
    expect(JSON.parse(edit().stdout.toString())).toEqual({brokerVerified:true})
    expect(JSON.parse(readFileSync(file,"utf8"))).toEqual(next)
    const concurrent = {...expected,newLogin:{type:"oauth",refresh:"SECRET"}}
    writeFileSync(file,JSON.stringify(concurrent))
    expect(edit().exitCode).not.toBe(0)
    expect(JSON.parse(readFileSync(file,"utf8"))).toEqual(concurrent)
  } finally {rmSync(home,{recursive:true,force:true})}
})
