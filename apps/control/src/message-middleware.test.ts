import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import * as transport from "./message-transport"
import { messageEvents } from "./message-events"
import {
  handleMessageMiddleware,
  hasMessageEvent,
  interceptMessage,
  observeMessage,
} from "./message-middleware"

const send = "message.beforeSend"
const dispatch = "message.beforeDispatch"
const url = "http://test/api/message-middleware"
afterEach(() => mock.restore())

function fixture() {
  const db = openDatabase(":memory:")
  const post = spyOn(transport, "postMiddleware").mockResolvedValue({
    action: "allow",
  })
  function install(pluginId: string, extra = {}, id = pluginId) {
    db.createInstalledPlugin({
      id,
      pluginId,
      userId: "u",
      version: "1.0.0",
      readme: null,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      manifest: JSON.stringify({
        name: pluginId,
        dashboard: { pages: { entry: "server" } },
        permissions: {
          messages: {
            read: true,
            events: [send, dispatch, "message.stream"],
            ...extra,
          },
        },
      }),
    })
  }
  async function enable(pluginId: string, overrides = {}, installId = pluginId) {
    const digest = (await list()).plugins.find(p => p.pluginId === pluginId)?.digest
    const settings = {
      enabled: true,
      priority: 1,
      scope: "all",
      target: "",
      failure: "block",
      ...overrides,
    }
    return handleMessageMiddleware(
      new Request(url, {
        method: "PUT",
        body: JSON.stringify({ pluginId, installId, digest, settings }),
      }),
      db,
      "u",
    )
  }
  async function list() {
    return (
      await handleMessageMiddleware(new Request(url), db, "u")
    ).json() as Promise<{
      plugins: { pluginId: string; digest: string; settings: { enabled: boolean }; last?: { action: string } }[]
    }>
  }
  const check = (token?: string) =>
    interceptMessage(db, "u", "t", "private", [send, dispatch], token)
  return { db, post, install, enable, list, check }
}

test("only assistant text streams, display edits preserve the real reply, completion is delivered once", async () => {
  const {db, post, install, enable} = fixture()
  install("a", {stream:true, modify:true, events:["thread.created", "message.stream", "message.beforeRender", "message.received"]})
  await enable("a")
  post.mockImplementation(async (_db,_user,_plugin,_install,payload) => payload.event === "message.beforeRender" ? {action:"modify",text:"display only"} : {action:"allow"})
  const outputs: unknown[] = []
  const dispatch = messageEvents(db, (_,e) => outputs.push(e.properties), async () => true)
  const info = {sessionID:"t",id:"m",role:"assistant"}
  const part = {sessionID:"t",messageID:"m",id:"p",type:"text",text:"hel"}
  await dispatch("u", {type:"session.created",properties:{info:{id:"t",title:"worker: hidden"}}})
  await dispatch("u", {type:"message.updated",properties:{info}})
  await dispatch("u", {type:"message.part.updated",properties:{part:{...part,type:"reasoning",text:"private"}}})
  await dispatch("u", {type:"message.part.updated",properties:{part}})
  await dispatch("u", {type:"message.part.delta",properties:{sessionID:"t",messageID:"m",partID:"p",field:"text",delta:"lo"}})
  await dispatch("u", {type:"message.part.updated",properties:{part:{...part,text:"hello"}}})
  for (let i=0;i<2;i++) await dispatch("u", {type:"message.updated",properties:{info:{...info,time:{completed:1}}}})
  expect(post.mock.calls.map(c => [c[4].event,c[4].text])).toEqual([["message.stream","hello"],["message.beforeRender","hello"],["message.received","hello"]])
  expect(outputs).toEqual([{thread:"t",id:"m",sources:["a"],text:"display only"}])
})

test("only current, explicitly approved installations receive messages", async () => {
  const { db, post, install, enable, list, check } = fixture()
  install("a")
  install("bad", { read: false })
  expect((await list()).plugins.map((p) => p.settings.enabled)).toEqual([false])
  expect((await enable("a", { scope: "thread" })).status).toBe(400)
  expect((await enable("a", {}, "old")).status).toBe(409)
  await check()
  expect((await enable("a")).ok).toBe(true)
  expect(hasMessageEvent(db, "u", send)).toBe(true)
  expect(hasMessageEvent(db, "other", send)).toBe(false)
  db.setInstalledPluginEnabled("u", "a", false)
  await check()
  db.setInstalledPluginEnabled("u", "a", true)
  const row = db.installedPlugin("u", "a")!
  db.updateInstalledPlugin("u", "a", {
    version: row.version,
    readme: null,
    manifest: JSON.stringify({ ...row.manifest, name: "updated" }),
  })
  expect((await list()).plugins[0]?.settings.enabled).toBe(false)
  await check()
  db.deleteInstalledPlugin("u", "a")
  install("a", {}, "new")
  await check()
  expect(post).not.toHaveBeenCalled()
})

test("event order then priority then ID; review accepts the final output once without replay", async () => {
  const { post, install, enable, check, list } = fixture()
  for (const id of ["b", "a", "c"]) {
    install(id, { modify: true })
    await enable(id, { priority: id === "c" ? 0 : 1 })
  }
  post
    .mockResolvedValueOnce({ action: "modify", text: "edited" })
    .mockResolvedValueOnce({ action: "confirm", reason: "check" })
  const { response } = await check()
  expect(response?.status).toBe(409)
  const review = (await response!.json()) as {
    token: string
    reasons: string[]
  }
  expect(review).toMatchObject({
    code: "middleware_review",
    original: "private",
    text: "edited",
  })
  expect(review.reasons).toHaveLength(2)
  expect(post.mock.calls.map((c) => [c[2], c[4].event, c[4].text])).toEqual([
    ["c", send, "private"],
    ["a", send, "edited"],
    ["b", send, "edited"],
    ["c", dispatch, "edited"],
    ["a", dispatch, "edited"],
    ["b", dispatch, "edited"],
  ])
  expect(await check(review.token)).toEqual({ text: "edited" })
  expect((await check(review.token)).response?.status).toBe(409)
  expect(post).toHaveBeenCalledTimes(6)
  expect(JSON.stringify(await list())).not.toMatch(/private|edited/)
})

test("review is bound to account, thread, bytes, ordered events, configuration and time", async () => {
  const { db, post, install, enable, check } = fixture()
  install("a")
  await enable("a")
  post.mockResolvedValue({ action: "confirm" })
  async function issue() {
    return ((await (await check()).response!.json()) as { token: string }).token
  }
  for (const [user, thread, text, events] of [
    ["other", "t", "private", [send, dispatch]],
    ["u", "x", "private", [send, dispatch]],
    ["u", "t", "private ", [send, dispatch]],
    ["u", "t", "private", [dispatch, send]],
  ] as const) {
    const res = await interceptMessage(
      db,
      user,
      thread,
      text,
      [...events],
      await issue(),
    )
    expect(res.response?.status).toBe(409)
  }
  const token = await issue()
  await enable("a", { priority: 2 })
  expect((await check(token)).response?.status).toBe(409)
  const expired = await issue()
  spyOn(Date, "now").mockReturnValue(Date.now() + 120001)
  expect((await check(expired)).response?.status).toBe(409)
  expect(post).toHaveBeenCalledTimes(12)
})

test("invalid and unauthorized actions follow failure policy; permitted cancellation stops dispatch", async () => {
  const { install, enable, post, check } = fixture()
  install("a")
  await enable("a")
  for (const reply of [
    null,
    { action: "cancel" },
    { action: "modify", text: "x" },
    { action: "allow", text: "x" },
    { action: "confirm", reason: 7 },
    { action: "oops" },
  ]) {
    post.mockResolvedValueOnce(reply)
    expect((await check()).response?.status).toBe(502)
  }
  await enable("a", { failure: "skip" })
  post.mockRejectedValueOnce(new Error("private"))
  expect(await check()).toEqual({ text: "private" })
  install("b", { cancel: true })
  await enable("b", { priority: 0 })
  post.mockResolvedValueOnce({ action: "cancel", reason: "stop" })
  const { response } = await check()
  expect(response?.status).toBe(422)
  expect(await response!.json()).toEqual({
    code: "middleware_cancelled",
    error: "stop",
  })
})

test("scope and stream permission gate read-only observation; internal and sandbox traffic stays private", async () => {
  const { db, post, install, enable, list } = fixture()
  install("a", { modify: true, stream: true })
  install("b")
  await enable("b")
  expect(hasMessageEvent(db, "u", "message.stream")).toBe(false)
  db.setThreadPersona("u", "t", "p")
  db.setThreadDir("u", "t", "d")
  db.createSandboxThread({
    id: "box",
    userId: "u",
    sessionId: "sandbox",
    profileId: "p",
    profile: "{}",
    container: "c",
    network: "n",
    tokenHash: "h",
    state: "running",
    createdAt: 1,
    expiresAt: 100,
    lastActiveAt: 1,
  })
  const observe = (thread: string, text = "private") =>
    observeMessage(db, "u", thread, "message.stream", text, "mid")
  post.mockResolvedValue({ action: "modify", text: "ignored" })
  for (const [scope, target] of [
    ["thread", "t"],
    ["folder", "d"],
    ["persona", "p"],
  ]) {
    await enable("a", { scope, target })
    await observe("other")
    await observe("t")
  }
  expect((await list()).plugins.some((p) => p.last?.action === "invalid")).toBe(
    true,
  )
  await enable("a")
  await observe("sandbox")
  await observe("t", "[teammate] Teammate Sam finished its current work.")
  expect(
    post.mock.calls.map((c) => [c[2], c[4].threadId, c[4].messageId]),
  ).toEqual(Array(3).fill(["a", "t", "mid"]))
})

test("a hung page is aborted even if it ignores cancellation", async () => {
  const { install, enable, check, post, list } = fixture()
  install("a")
  await enable("a")
  post.mockImplementation(() => new Promise(() => {}))
  expect((await check()).response?.status).toBe(502)
  expect(post.mock.calls[0]?.[5].aborted).toBe(true)
  expect((await list()).plugins[0]?.last?.action).toBe("timeout")
})
