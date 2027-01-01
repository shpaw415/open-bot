import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type QuestionSpec } from "@open-bot/db"
import { askLine, parseQuestion, questionAnswer } from "./agent-questions"
import { fireCronJob, settleCronNotices, supervised } from "./cron"
import { CRON_FINAL_REPLY } from "./cli-bridge/providers"
import { EventHub } from "./events"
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

test("website sign-in separates foreground Passwords from VNC and ordinary questions", () => {
  for (const line of [askLine("ses_a"), askLine("ses_a", true), screens.vncSystemLine("ses_a")]) {
    expect(line).toContain("VNC")
    expect(line).toContain("only the original foreground conversation")
    expect(line).toContain("Workers and council members report")
    expect(line).toContain("Scheduled jobs leave a note")
    expect(line).toContain("credentials")
    expect(line).not.toMatch(/login --list|login SERVICE|sign-in HTTPS|login HTTPS|connection modal|OPERATION_ID/)
  }
  const foreground = askLine("ses_a", true)
  expect(foreground).toContain("load the passwords skill")
  expect(foreground).toContain("ob-password request --session ses_a --origin HTTPS_ORIGIN")
  expect(foreground).toContain("at least 270 seconds")
  expect(foreground).toContain("trusted consumer")
  for (const line of [askLine("ses_a"), screens.vncSystemLine("ses_a")])
    expect(line).not.toContain("ob-password request")
  expect(askLine("ses_a")).toContain("attention requests an ordinary non-secret VNC handover")
  expect(screens.vncSystemLine("ses_a")).toContain("![screen](open-bot://screen)")
  expect(screens.holdSystemLine()).toContain("hand control back")
  const legacy = { ...spec, signIn: {} }
  expect(parseQuestion(`[ob-ask]${JSON.stringify(legacy)}`)).toBeNull()
  expect(questionAnswer(legacy, { action: "approve" })).toBeUndefined()
})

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

test("a taught schedule dispatches only the reviewed procedure, once and after approval", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  db.settleCronNotice("run", "fixture")
  const submitted: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/session") return Response.json({ id: "child" })
      if (path.endsWith("/message")) return Response.json([])
      if (path.endsWith("/prompt_async")) {
        const body = (await req.json()) as {
          noReply?: boolean
          parts: { text: string }[]
        }
        if (!body.noReply) submitted.push(body.parts[0]?.text ?? "")
      }
      return Response.json({})
    },
  })
  const mocks = [
    spyOn(docker, "desktopPhase").mockResolvedValue("running"),
    spyOn(docker, "endpoint").mockResolvedValue(server.url.origin),
    spyOn(docker, "startDesktop").mockResolvedValue(undefined),
    spyOn(screens, "ensureThreadScreen").mockResolvedValue({
      system: "screen",
    } as never),
    spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined),
  ]
  try {
    for (const id of ["edited", "denied", "approved"]) {
      db.createCronJob({
        id,
        userId: "u",
        name: "Teach · Report",
        message: supervised + "Compare supplier prices.",
        kind: "cron",
        cronExpr: "0 9 * * 1",
        everySeconds: null,
        atMs: null,
        enabled: true,
        deleteAfterRun: false,
        sessionId: "thread",
        createdAt: Date.now(),
        lastRunAt: null,
        nextRunAt: null,
        runCount: 0,
        lastError: null,
        providerId: "p",
        modelId: "m",
        personaId: null,
        runKind: "prompt",
        script: null,
      })
      const job = db.cronJobById(id, "u")
      if (!job) throw new Error("missing job")
      expect(await fireCronJob(db, job, true)).toBeNull()
      const run = db.pendingCronNotices().find((row) => row.jobId === id)
      const q = db.latestRunQuestion("cron", run?.id ?? "")
      if (!q) throw new Error("missing approval")
      expect(q.spec.context).toBe("Compare supplier prices.")
      expect(await fireCronJob(db, job, true)).toContain("already running")
      expect(submitted).toHaveLength(0)
      db.answerQuestion(q.id, "u", id === "denied" ? null : "Approved once")
      if (id === "edited")
        db.updateCronJob(id, "u", { message: supervised + "different task" })
      await settleCronNotices(db)
      expect(db.userQuestion(q.id, "u")?.state).toBe(
        id === "denied" ? "rejected" : id === "edited" ? "failed" : "resumed",
      )
    }
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toContain("Compare supplier prices.")
  } finally {
    for (const mock of mocks) mock.mockRestore()
    await server.stop(true)
    db.close()
  }
})

test("only a dashboard session can schedule a lesson and editing it cannot remove supervision", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  db.createSession({
    id: "web",
    userId: "u",
    tokenHash: sha256("web"),
    expiresAt: Date.now() + 60000,
  })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit() {} } as never,
    { port: 0 },
  )
  const request = (body: object, agent = false, id = "") =>
    fetch(`${server.url.origin}/api/${id ? `cron/${id}` : "teach/schedule"}`, {
      method: id ? "PATCH" : "POST",
      headers: {
        "content-type": "application/json",
        ...(agent
          ? { authorization: "Bearer agent" }
          : { cookie: "ob_session=web" }),
      },
      body: JSON.stringify(body),
    })
  try {
    const lesson = {
      sessionId: "ses_test",
      mode: "supervised",
      procedure: "Compare lists.",
      name: "report",
      cronExpr: "0 9 * * 1",
    }
    expect((await request(lesson, true)).status).toBe(401)
    expect(
      (await request({ ...lesson, procedure: "Read {{folder}}" })).status,
    ).toBe(400)
    const response = await request(lesson)
    expect(response.status).toBe(201)
    const { id } = (await response.json()) as { id: string }
    expect(
      (await request({ message: "Run immediately" }, false, id)).status,
    ).toBe(400)
    expect(
      (await request({ runKind: "script", script: "date" }, false, id)).status,
    ).toBe(400)
    expect(db.cronJobById(id, "u")?.message).toBe(`${supervised}Compare lists.`)
  } finally {
    await server.stop(true)
    db.close()
  }
})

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

test("#673 only a standalone final decision creates a notification, malformed requests never become previews", async () => {
  const db = openDatabase(":memory:")
  seed(db)
  const notice = db.cronNoticeById("run")!
  const decision = { ...spec, kind: "decision", options: ["Publish", "Edit", "Cancel"], recommended: 2 }
  const ask = `[ob-ask]${JSON.stringify(decision)}`
  const parts: Record<string, unknown>[] = [
    { type: "text", text: "Checking records. ".repeat(600) },
    { type: "tool", state: { output: marker } },
    { type: "text", text: "One more check.", phase: "commentary" },
    { type: "text", text: ask, phase: "final_answer" },
    { type: "text", text: marker, synthetic: true },
  ]
  const posted: string[] = []
  const hub = new EventHub(async () => null)
  const events = spyOn(hub, "emit")
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith("/message"))
        return Response.json([{
          info: { role: "assistant", id: "final", finish: "stop", time: { created: Date.now(), completed: Date.now() } },
          parts,
        }])
      if (path.endsWith("/prompt_async")) posted.push((await req.json()).parts[0].text)
      return Response.json({})
    },
  })
  const mocks = [
    spyOn(docker, "desktopPhase").mockResolvedValue("running"),
    spyOn(docker, "endpoint").mockResolvedValue(upstream.url.origin),
    spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined),
  ]
  try {
    await settleCronNotices(db, hub)
    await settleCronNotices(db, hub)
    expect(db.latestRunQuestion("cron", "run")).toMatchObject({
      spec: decision, threadId: "thread", messageId: "final", state: "pending",
    })
    expect(db.claimCronNotices("u")).toEqual([])
    expect(posted).toHaveLength(1)
    expect(posted[0]).not.toContain("Checking records")
    for (const [id, text] of [
      ["choice", ask.replace('"decision"', '"choice"')],
      ["mixed", "Checking first." + ask],
      ["long", "A".repeat(8100) + ask],
      ["malformed", "[ob-ask]{bad"],
      ["trailing", ask + " trailing prose"],
      ["guard", ask],
    ] as const) {
      db.createCronNotice({ ...notice, id, jobId: id, jobName: id === "guard" ? "plugin:test:guard" : id })
      parts.splice(0, parts.length, { type: "text", text })
      await settleCronNotices(db, hub)
      expect(db.latestRunQuestion("cron", id)).toBeFalsy()
      const summary = db.cronNoticeById(id)?.summary
      expect(summary).toContain("Demande de décision invalide")
      expect(summary).toContain("decision")
      expect(summary).not.toContain("[ob-ask]")
      expect(posted.at(-1)).toContain(summary!)
    }
    expect(events.mock.calls.filter(([, e]) => e.type === "questions.changed")).toHaveLength(1)
  } finally {
    for (const mock of mocks) mock.mockRestore()
    upstream.stop(true)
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
  let resumeSystem = ""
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
          system: string
        }
        if (body.noReply) records.push(body.parts[0]?.text ?? "")
        else {
          dispatches++
          resumeSystem = body.system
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
    expect(resumeSystem).toContain(CRON_FINAL_REPLY)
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
