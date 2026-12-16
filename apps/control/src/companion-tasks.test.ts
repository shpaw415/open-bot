import { afterEach, expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { companionTasks } from "./companion-tasks"
import * as docker from "./docker"
import { EventHub } from "./events"
import * as screens from "./screens"
import { handleTours } from "./tours"

function row(role: string, id: string, text: string, info = {}) {
  return { info: { role, id, ...info }, parts: [{ type: "text", text }] }
}

function fixture() {
  const db = openDatabase(":memory:")
  const user = crypto.randomUUID()
  for (const id of [user, "other"]) {
    db.createUser({
      id,
      email: `${id}@example.org`,
      passwordHash: "unused",
      role: "user",
      createdAt: 1,
      disabled: false,
      mustChangePassword: false,
      marketplaceApiKey: null,
    })
  }
  db.ensureDesktop({
    userId: user,
    opencodePassword: "pw",
    llmToken: "agent",
    vikingKey: "unused",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  db.setSetting("language", "en")
  const hub = new EventHub(async () => null)
  const events = spyOn(hub, "emit")
  const chats: Record<string, { title: string; parentID?: string }> = {
    ses_chat: { title: "Ordinary" },
    ses_child: { title: "Child", parentID: "ses_chat" },
    ses_worker: { title: "worker: hidden" },
    ses_cron: { title: "cron-run: hidden" },
  }
  const messages: Record<string, unknown[]> = { ses_chat: [] }
  const prompts: {
    thread: string
    messageID: string
    parts: unknown[]
    system: string
    agent?: string
  }[] = []
  const busy: Record<string, { type: string }> = {}
  const aborts: string[] = []
  const flags = { unreadable: false, ack: 204 }
  const daemon = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.headers.get("authorization") !== `Basic ${btoa("opencode:pw")}`)
        return new Response(null, { status: 401 })
      if (path === "/session/status")
        return Response.json(flags.unreadable ? { error: "down" } : busy)
      if (path === "/session" && req.method === "POST") {
        const id = `ses_${Object.keys(chats).length}`
        chats[id] = await req.json()
        messages[id] = []
        return Response.json({ id })
      }
      const [, , id, verb] = path.split("/")
      if (!chats[id]) return new Response(null, { status: 404 })
      if (!verb) return Response.json({ id, ...chats[id] })
      if (verb === "message") return Response.json(messages[id])
      if (verb === "prompt_async") {
        const body = await req.json()
        prompts.push({ thread: id, ...body })
        messages[id].push(row("user", body.messageID, body.parts[0].text))
        return new Response(null, { status: flags.ack })
      }
      if (verb === "abort") {
        aborts.push(id)
        return Response.json(true)
      }
      return new Response(null, { status: 404 })
    },
  })
  const mocks = [
    spyOn(docker, "desktopPhase").mockResolvedValue("running"),
    spyOn(docker, "endpoint").mockResolvedValue(daemon.url.origin),
    spyOn(screens, "provisionScreenPrompt").mockResolvedValue(""),
    spyOn(screens, "screenHeld").mockResolvedValue(false),
    events,
  ]
  cleanup = () => {
    for (const m of mocks) m.mockRestore()
    daemon.stop(true)
    db.close()
  }
  async function call(
    name: string,
    args = {},
    threadId?: string,
    owner: string = user,
  ) {
    const req = new Request("http://control/api/companion/tasks", {
      method: "POST",
      body: JSON.stringify({ name, args, threadId }),
    })
    const res = await companionTasks(req, db, owner, hub)
    return { http: res.status, ...(await res.json()) }
  }
  function reply(index: number, text: string, finish = "stop") {
    const { thread, messageID } = prompts[index]
    messages[thread].push(
      row("assistant", `a${index}`, text, { parentID: messageID, finish }),
    )
  }
  const notices = () =>
    events.mock.calls.filter(([, e]) => e.type === "plugin.notice")
  return {
    user,
    db,
    call,
    reply,
    chats,
    messages,
    busy,
    prompts,
    aborts,
    flags,
    notices,
  }
}

let cleanup: () => void
afterEach(() => cleanup())

test("parallel jobs reserve different visible chats, dedupe retries and retain independent receipts", async () => {
  const w = fixture()
  const ask = (message: string) => w.call("agent_ask", { message }, "ses_chat")
  const [a, retry, b] = await Promise.all([
    ask("one"),
    ask(" one "),
    ask("two"),
  ])
  expect(a.status).toBe("running")
  expect(retry.taskId).toBe(a.taskId)
  expect(b.threadId).not.toBe(a.threadId)
  expect(w.prompts).toHaveLength(2)
  for (const p of w.prompts) {
    expect(p.thread).not.toBe("ses_chat")
    expect(w.chats[p.thread].title).toContain("Companion")
    expect(p.system).toContain("ob-ask")
    expect(p.agent).not.toBe("build-unlimited")
  }
  w.reply(1, "second")
  const list = await w.call("agent_list")
  expect(list.tasks).toEqual([
    { taskId: b.taskId, threadId: b.threadId, status: "done" },
    { taskId: a.taskId, threadId: a.threadId, status: "running" },
  ])
  const ref = { taskId: b.taskId }
  const next = await w.call("agent_follow_up", { ...ref, message: "more" })
  expect(next.threadId).toBe(b.threadId)
  expect(next.taskId).not.toBe(b.taskId)
  expect(await w.call("agent_result", { taskId: next.taskId })).toMatchObject({
    status: "running",
  })
  expect((await w.call("agent_result", ref)).text).toBe("second")
  w.reply(0, "first")
  expect((await ask("three")).threadId).toBe(a.threadId)
  expect((await w.call("agent_result", ref, undefined, "other")).http).toBe(404)
  expect((await w.call("agent_list", {}, undefined, "other")).tasks).toEqual([])
})

test("only the host can select an owned ordinary chat; context excludes hidden parts and redacts before clipping", async () => {
  const w = fixture()
  for (const id of [
    undefined,
    "..",
    "ses_child",
    "ses_worker",
    "ses_cron",
    "ses_missing",
  ]) {
    expect(
      (await w.call("thread_context", {}, id)).http,
    ).toBeGreaterThanOrEqual(400)
    expect(
      (await w.call("thread_message", { message: "hello" }, id)).http,
    ).toBeGreaterThanOrEqual(400)
  }
  expect(
    (await w.call("agent_ask", { message: "ok", threadId: "ses_chat" })).http,
  ).toBe(400)
  expect(
    (await w.call("thread_message", { message: "ok", model: "x" }, "ses_chat"))
      .http,
  ).toBe(400)
  expect(
    (await w.call("tour_create", { message: "x", target: "split" })).http,
  ).toBe(400)
  expect((await w.call("agent_ask", { message: "x".repeat(8001) })).http).toBe(
    400,
  )
  expect(w.prompts).toHaveLength(0)
  w.messages.ses_chat.push(
    row("assistant", "summary", "private", { summary: true }),
    row("user", "answer", "[ob-answer:xyz] private"),
    row(
      "user",
      "u",
      "<openviking-context>private</openviking-context>Question",
    ),
    {
      info: { role: "assistant", id: "a" },
      parts: [
        { type: "text", text: "private", ignored: true },
        { type: "text", text: "private", synthetic: true },
        { type: "tool", text: "private" },
        { type: "reasoning", text: "private" },
        {
          type: "text",
          text:
            "Answer https://private@example.org/?q=private\nBearer private\npassword='private value'\n" +
            "a".repeat(600),
        },
      ],
    },
  )
  const full = await w.call("thread_context", {}, "ses_chat")
  expect(full.text).toContain("user: Question\nassistant: Answer")
  expect(full.text).not.toContain("private")
  expect(full.text.length).toBeLessThan(500)
  expect(
    (await w.call("thread_summary", {}, "ses_chat")).text.length,
  ).toBeLessThan(full.text.length)
  expect(
    (await w.call("thread_message", { message: "hello" }, "ses_chat")).threadId,
  ).toBe("ses_chat")
  expect(w.prompts[0].parts).toEqual([{ type: "text", text: "hello" }])
})

test("a stale reply, an unavailable map or a later dashboard turn cannot supply a result or authorize abort", async () => {
  const w = fixture()
  w.messages.ses_chat.push(
    row("assistant", "prev", "old", { finish: "stop", parentID: "older" }),
  )
  const { taskId } = await w.call(
    "thread_message",
    { message: "hello" },
    "ses_chat",
  )
  expect((await w.call("agent_result", { taskId })).text).toBeUndefined()
  w.flags.unreadable = true
  expect((await w.call("agent_cancel", { taskId })).status).toBe("unknown")
  w.flags.unreadable = false
  w.busy.ses_chat = { type: "busy" }
  w.messages.ses_chat.push(
    row("user", "outside", "hi"),
    row("assistant", "a", "different", { finish: "stop", parentID: "outside" }),
  )
  const cancelled = await w.call("agent_cancel", { taskId })
  expect(cancelled.status).not.toBe("cancelled")
  expect(cancelled.text).toBeUndefined()
  expect(w.aborts).toHaveLength(0)
})

test("cancel only a verified live task, once, never another user's or a sibling", async () => {
  const w = fixture()
  const a = await w.call("agent_ask", { message: "a" })
  const b = await w.call("agent_ask", { message: "b" })
  w.busy[a.threadId] = w.busy[b.threadId] = { type: "busy" }
  const ref = { taskId: a.taskId }
  expect((await w.call("agent_cancel", ref, undefined, "other")).http).toBe(404)
  const results = await Promise.all([
    w.call("agent_cancel", ref, b.threadId),
    w.call("agent_cancel", ref),
  ])
  expect(results.map((r) => r.status)).toEqual(["cancelled", "cancelled"])
  expect(w.aborts).toEqual([a.threadId])
  expect((await w.call("agent_status", { taskId: b.taskId })).status).toBe(
    "running",
  )
})

test("an ob-ask holds the chat through answer delivery, then follows only its own resumed prompt", async () => {
  const w = fixture()
  const { taskId, threadId } = await w.call("agent_ask", { message: "Draft" })
  w.reply(0, "paused")
  w.db.createAgentQuestion({
    id: "q",
    source: "thread",
    threadId,
    userId: w.user,
    runId: "job",
    messageId: "a0",
    label: "Choose",
    spec: {
      kind: "approval",
      title: "Publish?",
      question: "Approve publish?",
      context: "",
      options: [],
      recommended: null,
    },
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  })
  expect((await w.call("agent_cancel", { taskId })).status).toBe("waiting")
  expect(
    (await w.call("agent_follow_up", { taskId, message: "go" })).code,
  ).toBe("question_pending")
  w.db.answerQuestion("q", w.user, "yes")
  expect(
    (await w.call("thread_message", { message: "go" }, threadId)).code,
  ).toBe("question_pending")
  expect(w.prompts).toHaveLength(1)
  w.db.transitionQuestion("q", "answered", "sending")
  w.messages[threadId].push(row("user", "continue", "[ob-answer:q] private"))
  expect((await w.call("agent_status", { taskId })).status).toBe("waiting")
  w.db.transitionQuestion("q", "sending", "resumed")
  w.messages[threadId].push(
    row("assistant", "final", "published", {
      parentID: "continue",
      finish: "stop",
    }),
  )
  expect(await w.call("agent_result", { taskId })).toMatchObject({
    status: "done",
    text: "published",
  })
  expect(w.aborts).toHaveLength(0)
})

test("tour creation accepts a new catalog ID or real highlight, never an invented ID or an older tour", async () => {
  const w = fixture()
  const start = (message: string) => w.call("tour_create", { message })
  const result = (taskId: string) => w.call("agent_result", { taskId })
  const a = await start("create")
  expect(w.prompts[0].system).toContain("ob-tour validate")
  expect(w.prompts[0].system).toContain("ob-tour create")
  const url = new URL("http://control/api/tours")
  const tour = {
    id: "weekly",
    title: "Weekly",
    version: 1,
    steps: [
      {
        id: "write",
        title: "Write",
        description: "Type here",
        page: "/chat",
        target: "chat.write",
      },
    ],
  }
  const saved = await handleTours(
    new Request(url, {
      method: "POST",
      body: JSON.stringify({ op: "create", tour }),
    }),
    url,
    w.db,
    w.db.userById(w.user)!,
    true,
  )
  expect(await saved.json()).toEqual({ id: "personal.weekly" })
  w.reply(0, "Ready\n[[ob-tour:personal.weekly]]")
  expect(await result(a.taskId)).toMatchObject({
    status: "done",
    tourId: "personal.weekly",
    text: "Ready",
  })
  const b = await start("older")
  w.reply(1, "[[ob-tour:personal.weekly]]")
  expect((await result(b.taskId)).status).toBe("failed")
  const c = await start("invented")
  w.reply(2, "[[ob-tour:personal.fake]]")
  expect((await result(c.taskId)).status).toBe("failed")
  const d = await start("highlight")
  w.reply(3, "[[ob-tour:target.chat.write:highlight]]")
  expect(await result(d.taskId)).toMatchObject({
    status: "done",
    target: "chat.write",
  })
  const e = await w.call("agent_follow_up", {
    taskId: a.taskId,
    message: "add a second step",
  })
  expect(w.prompts[4].system).toContain("ob-tour create")
  const tour2 = {
    id: "weekly2",
    title: "Weekly 2",
    version: 1,
    steps: [
      { id: "write", title: "Write", description: "Type here", page: "/chat", target: "chat.write" },
    ],
  }
  await handleTours(
    new Request(url, { method: "POST", body: JSON.stringify({ op: "create", tour: tour2 }) }),
    url,
    w.db,
    w.db.userById(w.user)!,
    true,
  )
  w.reply(4, "Updated\n[[ob-tour:personal.weekly2]]")
  expect(await result(e.taskId)).toMatchObject({
    status: "done",
    tourId: "personal.weekly2",
  })
})

test("lost acknowledgement is reconciled without re-sending or waiting for the caller to poll", async () => {
  const w = fixture()
  w.flags.ack = 502
  const args = { message: "one-time send" }
  const a = await w.call("agent_ask", args)
  expect(a.status).toBe("unknown")
  expect((await w.call("agent_ask", args)).taskId).toBe(a.taskId)
  expect(w.prompts).toHaveLength(1)
  w.reply(0, "complete\npassword=private")
  for (let i = 0; i < 80 && !w.notices().length; i++) await Bun.sleep(50)
  expect(w.notices()).toHaveLength(1)
  expect(w.notices()[0][0]).toBe(w.user)
  expect(JSON.stringify(w.notices())).not.toContain("private")
  expect((await w.call("agent_result", { taskId: a.taskId })).text).toContain(
    "complete",
  )
  expect(w.notices()).toHaveLength(1)
  expect(w.db.getSetting(`companion_tasks:${w.user}`)).not.toContain("private")
})
