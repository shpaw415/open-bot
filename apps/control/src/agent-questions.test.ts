import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type QuestionSpec } from "@open-bot/db"
import { parseQuestion, questionAnswer } from "./agent-questions"
import { settleCronNotices } from "./cron"
import * as docker from "./docker"
import { sha256 } from "./passwords"
import * as screens from "./screens"
import { createServer } from "./server"

const spec: QuestionSpec = {
  kind: "approval",
  title: "Publish report",
  context: "Draft is ready",
  question: "Publish the December report to the team?",
  options: [],
  recommended: null,
}
const marker = `[ob-ask]${JSON.stringify(spec)}`

test("only explicit, well-formed requests and answers have meaning", () => {
  expect(parseQuestion(marker)).toEqual(spec)
  expect(parseQuestion(`Log: ${marker}`)).toBeNull()
  expect(parseQuestion(`${marker} other`)).toBeNull()
  expect(questionAnswer(spec, { action: "reply", text: "yes" })).toBeUndefined()
  const decision = {
    ...spec,
    kind: "decision" as const,
    options: ["Later", "Now"],
  }
  expect(
    parseQuestion(`[ob-ask]${JSON.stringify({ ...decision, recommended: 3 })}`),
  ).toBeNull()
  expect(questionAnswer(decision, { action: "choice", index: 1 })).toBe("Now")
  expect(
    questionAnswer(decision, { action: "choice", index: 2 }),
  ).toBeUndefined()
  expect(questionAnswer(decision, { action: "reply", text: "Tomorrow" })).toBe(
    "Tomorrow",
  )
  expect(
    questionAnswer(
      { ...spec, kind: "information" },
      { action: "reply", text: "  " },
    ),
  ).toBeUndefined()
})

function seed(db: ReturnType<typeof openDatabase>) {
  db.createUser({
    id: "u",
    email: "u@example.org",
    passwordHash: "unused",
    role: "user",
    createdAt: 1,
    disabled: false,
    mustChangePassword: false,
    marketplaceApiKey: null,
  })
  db.ensureDesktop({
    userId: "u",
    opencodePassword: "pw",
    llmToken: "agent",
    vikingKey: "unused",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  db.createCronNotice({
    id: "run",
    userId: "u",
    jobId: "job",
    jobName: "Report",
    runSessionId: "child",
    deliverySessionId: "thread",
    summary: null,
    createdAt: Date.now() - 3600000,
    viewedAt: null,
    runContext: { modelId: "m", providerId: "p", personaId: null },
  })
}

test("one popup across devices; deferral preserves pending state; exactly one signed-in answer wins", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  const question = {
    id: "q",
    userId: "u",
    runId: "http-only",
    source: "cron",
    threadId: "thread",
    messageId: "msg",
    label: "Report",
    spec,
    createdAt: 1,
    expiresAt: Date.now() + 60000,
  }
  db.createAgentQuestion(question)
  db.createAgentQuestion({ ...question, id: "old", runId: "old", expiresAt: 2 })
  const owner = db.userById("u")
  if (!owner) throw new Error("missing owner")
  db.createUser({
    ...owner,
    id: "other",
    email: "other@example.org",
  })
  for (const id of ["phone", "laptop", "other"])
    db.createSession({
      id,
      userId: id === "other" ? id : "u",
      tokenHash: sha256(id),
      expiresAt: Date.now() + 60000,
    })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit() {} } as never,
    { port: 0 },
  )
  const post = (device: string, path: string, action = "approve") =>
    fetch(`http://127.0.0.1:${server.port}/api/questions/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(device === "agent"
          ? { authorization: "Bearer agent" }
          : { cookie: `ob_session=${device}` }),
      },
      body: JSON.stringify({ action }),
    })
  try {
    const claims = await Promise.all(
      ["phone", "laptop"].map(
        async (d) =>
          (await (await post(d, "claim")).json()) as ReturnType<
            typeof db.questionInbox
          >,
      ),
    )
    expect(claims.flatMap((c) => c.claimed)).toEqual(["q"])
    expect(claims.every((c) => c.questions.length === 1)).toBe(true)
    expect((await post("other", "q/answer")).status).toBe(404)
    expect((await post("agent", "q/answer")).status).toBe(401)
    expect((await post("phone", "old/answer")).status).toBe(409)
    expect((await post("phone", "q/answer", "reply")).status).toBe(400)
    const replies = await Promise.all([
      post("phone", "q/answer"),
      post("laptop", "q/answer", "reject"),
    ])
    expect(replies.map((r) => r.status).sort()).toEqual([202, 409])
    expect(db.questionInbox("u", false).questions).toHaveLength(0)
    expect(db.expireQuestions()).toEqual([{ userId: "u" }])
    expect(db.userQuestion("old", "u")?.state).toBe("expired")
  } finally {
    await server.stop(true)
    db.close()
  }
})

test("a paused run survives restart and a lost continuation receipt without resending approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-questions-"))
  const file = join(dir, "test.sqlite")
  let db = openDatabase(file)
  seed(db)
  const assistant = (id: string, text: string) => ({
    info: {
      role: "assistant",
      id,
      finish: "stop",
      time: { created: Date.now(), completed: Date.now() },
    },
    parts: [{ type: "text", text }],
  })
  const messages: unknown[] = [assistant("ask", marker)]
  const records: string[] = []
  let dispatches = 0
  let reads = 0
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      reads++
      const path = new URL(req.url).pathname
      if (path.endsWith("/message")) return Response.json(messages)
      if (path.endsWith("/prompt_async")) {
        const body = (await req.json()) as {
          parts: { text: string }[]
          noReply?: boolean
          model?: { modelID: string }
        }
        if (body.noReply) records.push(body.parts[0]?.text ?? "")
        else {
          dispatches++
          if (
            path !== "/session/child/prompt_async" ||
            body.model?.modelID !== "m"
          )
            return new Response(null, { status: 400 })
          messages.push({ info: { role: "user" }, parts: body.parts })
          return new Response(null, { status: 502 })
        }
      }
      return Response.json({})
    },
  })
  const mocks = [
    spyOn(docker, "desktopPhase").mockResolvedValue("running"),
    spyOn(docker, "endpoint").mockResolvedValue(
      `http://127.0.0.1:${upstream.port}`,
    ),
    spyOn(docker, "startDesktop").mockResolvedValue(undefined),
    spyOn(screens, "ensureThreadScreen").mockResolvedValue({
      system: "screen",
    } as never),
    spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined),
  ]
  try {
    await settleCronNotices(db)
    const q = db.latestRunQuestion("cron", "run")
    if (!q) throw new Error("missing question")
    expect(q.state).toBe("pending")
    expect(db.hasActiveCronRun("job", "u")).toBe(true)
    expect(db.claimCronNotices("u")).toEqual([])
    const before = reads
    db.close()
    db = openDatabase(file)
    await settleCronNotices(db)
    expect(reads).toBe(before)
    db.answerQuestion(q.id, "u", "Approved once")
    await settleCronNotices(db)
    expect(db.userQuestion(q.id, "u")?.state).toBe("sending")
    await settleCronNotices(db)
    expect(db.userQuestion(q.id, "u")?.state).toBe("resumed")
    await settleCronNotices(db)
    expect(db.claimCronNotices("u")).toEqual([])
    messages.push(assistant("done", "Report published"))
    await settleCronNotices(db)
    expect(dispatches).toBe(1)
    expect(records).toHaveLength(3)
    expect(records[1]).toContain("Approuvé une fois")
    expect(db.claimCronNotices("u")[0]?.summary).toBe("Report published")
    expect(db.hasActiveCronRun("job", "u")).toBe(false)

    // No approval may transfer to another assistant turn, even if the
    // wording is identical. Rejection and expiry never send an agent prompt.
    for (const state of ["changed", "rejected", "expired"] as const) {
      const notice = db.cronNoticeById("run")
      if (!notice) throw new Error("missing original notice")
      db.createCronNotice({
        ...notice,
        id: state,
        summary: null,
        viewedAt: null,
      })
      db.createAgentQuestion({
        ...q,
        id: state,
        runId: state,
        expiresAt: state === "expired" ? 1 : q.expiresAt,
      })
      messages.splice(0, messages.length, assistant("different", marker))
      if (state !== "expired")
        db.answerQuestion(
          state,
          "u",
          state === "changed" ? "Approved once" : null,
        )
      await settleCronNotices(db)
      await settleCronNotices(db)
      expect(db.userQuestion(state, "u")?.state).toBe(
        state === "changed" ? "failed" : state,
      )
      expect(db.claimCronNotices("u")[0]?.summary).toContain(
        state === "changed"
          ? "non confirmée"
          : state === "expired"
            ? "expirée"
            : "refusée",
      )
      expect(dispatches).toBe(1)
    }
  } finally {
    for (const mock of mocks) mock.mockRestore()
    await upstream.stop(true)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)
