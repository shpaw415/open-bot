import { expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { reactBuilder } from "../../../packages/plugin-build/src/runtime"
import {
  askLine,
  parseQuestion,
  questionTtlMs,
  threadContinuation,
} from "./agent-questions"
import { detachStandalone, handleDelegationIdle, recordDelegation } from "./delegations"
import * as docker from "./docker"
import * as middleware from "./message-middleware"
import { patchNotifyPolicy, readNotifyPolicy } from "./notify-policy"
import { sha256 } from "./passwords"
import * as promptSend from "./prompt-send"
import * as screens from "./screens"
import { secretRequests } from "./secret-requests"
import { createServer } from "./server"
import {
  REMIND_AFTER_MS,
  REMIND_EVERY_MS,
  remindPendingQuestions,
  resumeThread,
  resumeThreadAnswers,
  resumeVerdict,
} from "./thread-questions"
import { flushThreadQueue } from "./thread-queue"
import { cleanupDeletedThread } from "./threads"

/**
 * A thread's agent asks its user with `ob-ask`, ends its turn, and the
 * answer comes back as the thread's next prompt — only when the thread is
 * exactly as the agent left it. A managed thread (a council member, a
 * background job) asks the same way: the user answers in the dashboard,
 * the answer is posted back exactly as a post, and its coordinator is only
 * told it waits. The real CLI talks to the real listener; only the
 * desktop's daemon is a stub.
 */

const script = join(import.meta.dir, "../../../scripts/ob-ask.sh")
const SESSION = "ses_work"
const ASK = [
  "confirm",
  "--session",
  SESSION,
  "--title",
  "Publish the report",
  "--message",
  "Publish the December report to the team?",
]

type Step = { info: Record<string, unknown>; parts: unknown[] }
type Other = { info: unknown; tail?: Step[]; status?: string }

const said = (id: string, created: number, text = "Prepare the report") => ({
  info: { id, role: "user", time: { created } },
  parts: [{ type: "text", text }],
})
const step = (id: string, created: number, finish?: string) => ({
  info: {
    id,
    role: "assistant",
    finish,
    time: { created, completed: finish ? created + 10 : undefined },
  },
  parts: [],
})

async function cli(
  port: number,
  token: string,
  args: string[],
  executable = script,
  bin?: string,
) {
  const shell = executable.endsWith("/ob-secret.sh") ? "bash" : "sh"
  const proc = Bun.spawn([shell, executable, ...args], {
    env: {
      ...process.env,
      ...(bin && { PATH: `${bin}:${process.env.PATH}` }),
      OPEN_BOT_CONTROL_URL: `http://127.0.0.1:${port}`,
      OPEN_BOT_LLM_TOKEN: token,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

async function until(ready: () => boolean) {
  for (let i = 0; i < 150 && !ready(); i++) await Bun.sleep(20)
  expect(ready()).toBe(true)
}

function user(db: ReturnType<typeof openDatabase>, id: string) {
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

function world(catalog?: () => Response, owner = "u") {
  const db = openDatabase(":memory:")
  user(db, owner)
  user(db, "other")
  db.ensureDesktop({
    userId: owner,
    opencodePassword: "pw",
    llmToken: "agent",
    vikingKey: "unused",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  for (const id of ["phone", "other-phone"])
    db.createSession({
      id,
      userId: id === "other-phone" ? "other" : owner,
      tokenHash: sha256(id),
      expiresAt: Date.now() + 60000,
    })
  // The desktop daemon: one chat, any other thread a test stands up, and
  // every prompt it is handed.
  const daemon = {
    busy: true,
    info: { id: SESSION, title: "Report" } as Record<string, unknown>,
    tail: [] as Step[],
    others: new Map<string, Other>(),
    prompts: [] as { session: string; body: Record<string, unknown> }[],
  }
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/provider" && catalog) return catalog()
      const session = pathname.split("/")[2] ?? ""
      const other = session === SESSION ? undefined : daemon.others.get(session)
      if (pathname === "/session/status") {
        const map: Record<string, { type: string }> = {
          [SESSION]: { type: daemon.busy ? "busy" : "idle" },
        }
        for (const [id, row] of daemon.others)
          map[id] = { type: row.status ?? "idle" }
        return Response.json(map)
      }
      if (request.method === "POST" && pathname.endsWith("/prompt_async")) {
        daemon.prompts.push({
          session,
          body: (await request.json()) as Record<string, unknown>,
        })
        return Response.json({})
      }
      if (session === SESSION)
        return pathname === `/session/${SESSION}`
          ? Response.json(daemon.info)
          : pathname === `/session/${SESSION}/message`
            ? Response.json(daemon.tail)
            : new Response("not found", { status: 404 })
      if (other && pathname === `/session/${session}`)
        return Response.json(other.info)
      if (other && pathname === `/session/${session}/message`)
        return Response.json(other.tail ?? [])
      return new Response("not found", { status: 404 })
    },
  })
  const emit = mock(() => {})
  const hub = { emit } as never
  const control = createServer(db, {} as never, "127.0.0.1", hub, {
    port: 0,
  })
  const port = control.port
  if (port === undefined) throw new Error("control plane did not bind")
  const send = spyOn(promptSend, "sendDashboardPrompt").mockResolvedValue(true)
  const mocks = [
    spyOn(docker, "desktopPhase").mockResolvedValue("running"),
    spyOn(docker, "endpoint").mockResolvedValue(upstream.url.origin),
    send,
    spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined),
    spyOn(screens, "provisionScreenPrompt").mockResolvedValue(""),
  ]
  const base = `http://127.0.0.1:${port}`
  const cookie = (id: string) =>
    ({ cookie: `ob_session=${id}` }) as Record<string, string>
  const post = (path: string, who: string, body: unknown) =>
    fetch(base + path, {
      method: "POST",
      headers: { ...cookie(who), "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  return {
    db,
    daemon,
    hub,
    emit,
    base,
    cookie,
    ask: (args = ASK, token = "agent", executable = script) =>
      cli(port, token, args, executable),
    post,
    send,
    async close() {
      for (const mock of mocks) mock.mockRestore()
      control.stop(true)
      upstream.stop(true)
      db.close()
    },
  }
}

test("clearing history syncs across sessions and preserves pending requests and approvals", async () => {
  const w = world()
  const { db } = w
  const path = "/api/questions/history"
  const now = Date.now()
  db.createSession({
    id: "laptop",
    userId: "u",
    tokenHash: sha256("laptop"),
    expiresAt: now + 60000,
  })
  const laptopHistory = async () => {
    const res = await fetch(w.base + path, { headers: w.cookie("laptop") })
    expect(res.status).toBe(200)
    return (await res.json()).items
  }
  const add = (id: string, userId = "u", source = "thread") =>
    db.createAgentQuestion({
      id,
      userId,
      source,
      runId: id,
      messageId: id,
      threadId: SESSION,
      label: "Report",
      spec: {
        kind: "approval",
        title: "Publish",
        question: "Publish?",
        context: "",
        options: [],
        recommended: null,
      },
      createdAt: now,
      expiresAt: now + 60000,
    })
  try {
    for (let i = 0; i < 101; i++) {
      add(String(i), "u", "cron")
      db.answerQuestion(String(i), "u", null)
    }
    add("in-flight")
    db.answerQuestion("in-flight", "u", "Approved once")
    add("pending")
    add("private", "other")
    db.answerQuestion("private", "other", null)
    const clear = { action: "clear" }
    for (const [name, value] of [
      ["authorization", "Bearer agent"],
      ["sec-fetch-site", "cross-site"],
      ["content-type", "text/plain"],
    ] as const) {
      const response = await fetch(w.base + path, {
        method: "POST",
        headers: {
          ...w.cookie("phone"),
          "content-type": "application/json",
          [name]: value,
        },
        body: JSON.stringify(clear),
      })
      expect(response.status).toBe(403)
    }
    expect((await w.post(path, "phone", {})).status).toBe(400)
    expect(await laptopHistory()).toHaveLength(100)
    expect((await w.post(path, "phone", clear)).status).toBe(200)
    expect(w.emit).toHaveBeenCalledWith("u", { type: "questions.changed" })
    expect(await laptopHistory()).toEqual([])
    expect(db.questionHistory("other").map((q) => q.id)).toEqual(["private"])
    expect(db.undeliveredThreadAnswers()).toMatchObject([
      { id: "in-flight", answer: "Approved once", state: "answered" },
    ])
    expect(db.questionInbox("u", false).questions.map((q) => q.id)).toEqual([
      "pending",
    ])
    setSystemTime(now + 10000)
    db.answerQuestion("pending", "u", null)
    expect(await laptopHistory()).toMatchObject([{ id: "pending" }])
  } finally {
    setSystemTime()
    await w.close()
  }
})

for (const [lang, index, label, instruction] of [
  ["en", 0, "Show me how", "do not perform it"],
  ["fr", 1, "Faites-le pour moi", "obtain any required approvals"],
  ["en", null, "", ""],
] as const) {
  test(`help mode: ${label || "cancel"} applies only to the requesting conversation`, async () => {
    const w = world()
    const { db, daemon, send } = w
    const now = Date.now()
    const title = lang === "en" ? "Schedule a reminder" : "Planifier un rappel"
    try {
      const initial = said("msg_u", now - 5000, title)
      daemon.tail = [initial, step("msg_ask", now - 1000)]
      const args = [
        "help-mode",
        "--session",
        SESSION,
        "--title",
        title,
        "--lang",
        lang,
      ]
      expect((await w.ask([...args, "--option", "Approve"])).code).toBe(2)
      const filed = await w.ask(args)
      expect(filed.code).toBe(0)
      const id = JSON.parse(filed.stdout).question
      const route = `/api/questions/${id}/answer`
      const question = db.questionInbox("u", false).questions[0]
      expect(question?.spec).toMatchObject({
        kind: "decision",
        helpMode: lang,
        title,
        recommended: null,
      })
      expect(question?.spec.options).toHaveLength(2)
      expect(
        (await w.post(route, "other-phone", { action: "choice", index: 1 }))
          .status,
      ).toBe(404)
      for (const invalid of [
        { action: "approve" },
        { action: "reply", text: "Do it for me" },
        { action: "choice", index: 2 },
      ]) {
        expect((await w.post(route, "phone", invalid)).status).toBe(400)
      }
      expect(send).not.toHaveBeenCalled()
      daemon.tail = [
        initial,
        step("msg_ask", now - 1000, "tool-calls"),
        step("msg_end", now, "stop"),
      ]
      daemon.busy = false
      const answer =
        index === null ? { action: "reject" } : { action: "choice", index }
      expect((await w.post(route, "phone", answer)).status).toBe(202)
      expect((await w.post(route, "phone", answer)).status).toBe(409)
      if (index === null) {
        expect(db.userQuestion(id, "u")?.state).toBe("rejected")
        expect(send).not.toHaveBeenCalled()
        return
      }
      await until(() => db.userQuestion(id, "u")?.state === "resumed")
      expect(send).toHaveBeenCalledTimes(1)
      const call = send.mock.calls[0]
      expect(call?.[4]).toBe(SESSION)
      const prompt = (call?.[5] as { parts: { text: string }[] }).parts[0]?.text
      expect(prompt?.split("\n")[0]).toBe(`[ob-answer:${id}] ${label}`)
      expect(prompt).toContain(instruction)
      expect(prompt).toContain("This is not approval")
      expect(prompt).toContain(title)
    } finally {
      await w.close()
    }
  })
}

const PLAN = [
  "plugin-plan", "--session", SESSION, "--plugin", "stock-tracker",
  "--effort", "medium", "--title", "Stock Tracker", "--context",
]
const planBody = {
  kind: "plugin-plan", session: SESSION, plugin: "stock-tracker", effort: "medium",
  title: "Stock Tracker", context: "Private. Low at five units.",
}

test("a preselected effort, multiline revision, fresh start and independent installation refusal", async () => {
  const w = world()
  const { db, daemon, send } = w
  const wake = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  const begin = async (stepId: string, args: string[]) => {
    const now = Date.now()
    daemon.busy = true
    const user = said("msg_u", now - 5000, "Build a private stock tracker with medium review effort")
    daemon.tail = [user, step(stepId, now - 1000)]
    const filed = await w.ask(args)
    expect(filed.code).toBe(0)
    daemon.tail = [user, step(stepId, now - 1000, "tool-calls"), step(stepId + "_end", now, "stop")]
    daemon.busy = false
    const id = JSON.parse(filed.stdout).question
    return { id, path: `/api/questions/${id}/answer` }
  }
  const history = async (who = "phone", thread = SESSION) => {
    const result = await fetch(w.base + `/api/questions/history?plansFor=${thread}`, { headers: w.cookie(who) })
    expect(result.status).toBe(200)
    return (await result.json()).items
  }
  const prompt = (i: number) => (send.mock.calls[i]?.[5] as { parts: { text: string }[] }).parts[0]!.text
  try {
    const v1 = await begin("msg_v1", [...PLAN, planBody.context])
    const plan = db.userQuestion(v1.id, "u")?.spec
    expect(plan?.pluginPlan).toEqual({ version: 1, plugin: "stock-tracker", effort: "medium" })
    expect(plan?.recommended).toBeNull()
    expect(await history()).toEqual([])
    const start = { action: "start", version: 1 }
    expect((await w.post(v1.path, "other-phone", start)).status).toBe(404)
    for (const invalid of [
      { action: "start" }, { ...start, version: 2 }, { ...start, text: "Publish" },
      { action: "approve" }, { action: "reply", text: "Start development" },
      { action: "choice", index: 0 }, { action: "changes", version: 1, text: "  " },
      { action: "changes", version: 1, text: "x".repeat(2001) },
    ]) expect((await w.post(v1.path, "phone", invalid)).status).toBe(400)
    const ordinary = await w.post(`/api/opencode/session/${SESSION}/prompt_async`, "phone",
      { parts: [{ type: "text", text: "Start development" }] })
    expect(ordinary.status).toBe(409)
    expect((await ordinary.json()).code).toBe("question_pending")
    expect(daemon.prompts).toEqual([])
    const edits = "Use ten units.\nKeep it private.\nDo not Start development."
    const changes = { action: "changes", text: edits, version: 1 }
    expect((await w.post(v1.path, "phone", changes)).status).toBe(202)
    await until(() => db.userQuestion(v1.id, "u")?.state === "resumed")
    expect(prompt(0)).toContain("wait for a fresh explicit start")
    expect(JSON.parse(prompt(0).split("\n").at(-1)!).response).toEqual({ action: "changes", text: edits })
    const revised = "Private. Low at ten units."
    const v2 = await begin("msg_v2", [...PLAN, revised])
    expect((await w.post(v1.path, "phone", start)).status).toBe(409)
    expect((await w.post(v2.path, "phone", start)).status).toBe(400)
    const freshStart = { ...start, version: 2 }
    expect((await w.post(v2.path, "phone", freshStart)).status).toBe(202)
    expect((await w.post(v2.path, "phone", freshStart)).status).toBe(409)
    await until(() => db.userQuestion(v2.id, "u")?.state === "resumed")
    expect(prompt(1)).toContain("explicitly started development of this exact revision only")
    expect(prompt(1)).toContain("No installation, publication, credentials")
    expect(JSON.parse(prompt(1).split("\n").at(-1)!).request).toMatchObject({
      context: revised, effort: "medium", version: 2,
    })
    const install = await begin("msg_install", [
      "confirm", "--session", SESSION, "--title", "Install Stock Tracker",
      "--message", "Install the reviewed app and create its private database?",
    ])
    expect((await w.post(install.path, "phone", freshStart)).status).toBe(400)
    expect((await w.post(install.path, "phone", { action: "reject" })).status).toBe(202)
    expect(db.userQuestion(install.id, "u")?.state).toBe("rejected")
    expect(db.installedPlugins("u")).toHaveLength(0)
    expect(send).toHaveBeenCalledTimes(2)
    expect(await history()).toMatchObject([
      { id: v2.id, spec: { context: revised }, state: "resumed" },
      { id: v1.id, spec: { context: planBody.context }, answer: JSON.stringify({ action: "changes", text: edits }) },
    ])
    expect(await history("other-phone")).toEqual([])
    expect(await history("phone", "ses_other")).toEqual([])
    expect((await w.post("/api/questions/history", "phone", { action: "clear" })).status).toBe(200)
    expect(await history()).toEqual([])
    expect(db.nextPluginPlanVersion("u", SESSION, "different")).toBe(1)
    expect(db.nextPluginPlanVersion("u", SESSION, "stock-tracker")).toBe(3)
  } finally {
    wake.mockRestore()
    await w.close()
  }
})

test("plans reject extra authority, invalid metadata, expiry and non-foreground requests", async () => {
  const w = world()
  const { db, daemon } = w
  const now = Date.now()
  try {
    daemon.tail = [said("msg_u", now - 5000), step("msg_ask", now - 1000)]
    for (const extra of [
      { version: 17 }, { options: ["Start", "Reject"] }, { effort: "auto" }, { plugin: "frame" },
      { plugin: "../stock" }, { title: "one\ntwo" }, { context: " " }, { context: "a".repeat(2001) },
      { context: "Bearer " + "a".repeat(50) }, { screen: true }, { ui: {} }, { signIn: {} },
    ]) {
      const response = await fetch(w.base + "/api/ask", {
        method: "POST",
        headers: { authorization: "Bearer agent", "content-type": "application/json" },
        body: JSON.stringify({ ...planBody, ...extra }),
      })
      expect(response.status).toBe(400)
    }
    expect(parseQuestion("[ob-ask]" + JSON.stringify(planBody))).toBeNull()
    expect((await w.ask([...PLAN, "test", "--message", "Approve?"])).code).toBe(2)
    daemon.info.title = "worker:background"
    expect((await w.ask([...PLAN, "test"])).code).toBe(1)
    daemon.info.title = "Stock"
    const result = await w.ask([...PLAN, "a".repeat(2000), "--ttl", "5m"])
    expect(result.code).toBe(0)
    const id = JSON.parse(result.stdout).question
    setSystemTime(now + 301000)
    expect(db.answerQuestion(id, "u", '{"action":"start"}')).toBeUndefined()
    db.expireQuestions()
    expect(db.userQuestion(id, "u")?.state).toBe("expired")
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    setSystemTime()
    await w.close()
  }
})

test("a plan arriving during queue review holds the draft, even before duplicate detection", async () => {
  const w = world()
  const { db, daemon } = w
  const now = Date.now()
  daemon.tail = [said("msg_u", now - 5000), step("msg_ask", now - 1000)]
  const enabled = spyOn(middleware, "middlewareEnabled").mockReturnValue(true)
  const review = spyOn(middleware, "interceptMessage").mockImplementation(async (_db, _user, _thread, text) => {
    expect((await w.ask([...PLAN, planBody.context])).code).toBe(0)
    return { text }
  })
  try {
    const path = `/api/thread-queue/${SESSION}`
    const files = [{ name: "draft.txt", mime: "text/plain", url: "data:text/plain;base64,QQ==" }]
    const result = await w.post(path, "phone", { text: "Start development", files })
    expect(result.status).toBe(409)
    expect((await result.json()).code).toBe("question_pending")
    expect(db.threadQueue("u", SESSION)).toHaveLength(0)
    db.enqueueThreadMessage({
      id: "prior", userId: "u", sessionId: SESSION, text: "earlier", files: "[]", createdAt: now,
    })
    expect((await w.post(path, "phone", { text: "earlier" })).status).toBe(409)
    expect(review).toHaveBeenCalledTimes(1)
    const q = db.threadQuestion("u", SESSION)!
    const pause = { action: "pause", version: 1 }
    expect((await w.post(`/api/questions/${q.id}/answer`, "phone", pause)).status).toBe(202)
    expect(db.userQuestion(q.id, "u")?.state).toBe("rejected")
    expect(db.threadQueue("u", SESSION).map(row => row.id)).toEqual(["prior"])
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    enabled.mockRestore()
    review.mockRestore()
    await w.close()
  }
})

test("help mode refuses council members even when visible", async () => {
  const w = world()
  const { db, daemon } = w
  const now = Date.now()
  try {
    db.createCouncil({ id: "c1", name: "review", userId: "u", createdAt: now })
    db.setCouncilMember({
      userId: "u",
      sessionId: SESSION,
      councilId: "c1",
      role: "Reviewer",
      createdAt: now,
    })
    daemon.tail = [
      said("msg_u", now - 5000, "Help me"),
      step("msg_ask", now - 1000),
    ]
    const refused = await w.ask([
      "help-mode",
      "--session",
      SESSION,
      "--title",
      "Help me",
      "--lang",
      "en",
    ])
    expect(refused.code).toBe(1)
    expect((await w.ask([...PLAN, planBody.context])).code).toBe(1)
    expect(db.questionInbox("u", false).questions).toEqual([])
  } finally {
    await w.close()
  }
})

test("retired website requests cannot create cards, open a viewer or reach a desktop", async () => {
  const w = world()
  try {
    for (const kind of ["website", "website-action", "sign-in", "approval"]) {
      const response = await fetch(w.base + "/api/ask", {
        method: "POST",
        headers: { authorization: "Bearer agent", "content-type": "application/json" },
        body: JSON.stringify({
          session: SESSION, kind, title: "Old client", question: "Continue?",
          ...(kind === "approval" && { signIn: { origin: "https://example.com" } }),
        }),
      })
      expect(response.status).toBe(400)
    }
    const id = crypto.randomUUID()
    for (const path of [
      "/api/questions/websites", `/api/questions/${id}/website`,
      `/api/questions/${id}/sign-in`, `/api/desktop/chrome-profiles/${id}/website`,
    ]) {
      const response = await w.post(path, "phone", { action: "open" })
      expect([400, 403, 404, 405]).toContain(response.status)
    }
    for (const path of [
      "/api/questions/website-viewer",
      `/desktop/view/websockify?token=${SESSION}&login=${id}`,
    ]) {
      const response = await fetch(w.base + path, {
        headers: { ...w.cookie("phone"), origin: w.base, upgrade: "websocket",
          connection: "Upgrade", "sec-websocket-key": "ZHVtbXlEdW1teVRlc3RLZXk=", "sec-websocket-version": "13" },
      })
      expect(response.status).toBeGreaterThanOrEqual(400)
    }
    expect(w.db.questionInbox("u", false).questions).toHaveLength(0)
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    await w.close()
  }
})

test("upgrade retires pending and in-flight website questions without dispatch or replay", async () => {
  const w = world()
  try {
    const now = Date.now()
    for (const state of ["pending", "answered", "sending"] as const) {
      const spec = {
        kind: "approval" as const, title: "Old request", question: "Connect?",
        context: "", recommended: null, options: [],
        signIn: { origin: "https://example.com", report: "private" },
      }
      const row = w.db.createAgentQuestion({
        id: state, label: "Legacy", source: "thread", userId: "u", threadId: SESSION, runId: "u:" + SESSION,
        messageId: state, spec, state, createdAt: now - REMIND_AFTER_MS, expiresAt: now + 60_000,
      })!
      expect(w.db.questionInbox("u", true).questions).toHaveLength(0)
      if (state !== "pending") await resumeThread(w.db, w.hub, row)
    }
    w.db.retireWebsiteQuestions()
    w.db.retireWebsiteQuestions()
    for (const id of ["pending", "answered", "sending"])
      expect(w.db.userQuestion(id, "u")?.state).toBe("failed")
    expect(w.db.questionHistory("u")).toHaveLength(0)
    remindPendingQuestions(w.db, w.hub)
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    await w.close()
  }
})

test("an agent asks once; the answer is the thread's next turn, delivered exactly once", async () => {
  const w = world()
  const { db, daemon, hub, send } = w
  const now = Date.now()
  try {
    // Mid-turn: the newest message is the assistant step running the tool.
    daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
    const filed = await w.ask()
    expect(filed.code).toBe(0)
    const receipt = JSON.parse(filed.stdout)
    expect(receipt.waiting).toBe(true)
    expect(receipt.thread).toBe(SESSION)
    const q = db.threadQuestion("u", SESSION)
    if (!q) throw new Error("request not filed")
    expect(q).toMatchObject({
      id: receipt.question,
      state: "pending",
      source: "thread",
      label: "Report",
      messageId: "msg_a1",
      spec: { kind: "approval", title: "Publish the report" },
    })
    expect(db.questionInbox("u", false).questions[0]?.source).toBe("thread")
    // One request per turn.
    const again = await w.ask()
    expect(again.code).toBe(1)
    expect(again.stderr).toContain("already waits")

    // While the answer is owed, the queue waits behind it — send-now too.
    db.enqueueThreadMessage({
      id: "queued",
      userId: "u",
      sessionId: SESSION,
      text: "and then the summary",
      files: "[]",
      createdAt: now,
    })
    expect(await flushThreadQueue(db, hub, "u", SESSION, { force: true })).toBe(
      false,
    )
    expect(send).not.toHaveBeenCalled()

    // Only the owner answers; the answer route resumes the thread.
    expect(db.answerQuestion(q.id, "other", "Approved once")).toBeUndefined()
    const answered = await w.post(`/api/questions/${q.id}/answer`, "phone", {
      action: "approve",
    })
    expect(answered.status).toBe(202)
    await until(() => db.threadQuestion("u", SESSION)?.state === "answered")
    // The agent's own turn still runs: nothing is sent into it.
    await Bun.sleep(120)
    expect(send).not.toHaveBeenCalled()

    // The turn ends cleanly; nothing else was said in the thread.
    daemon.busy = false
    daemon.tail = [
      said("msg_u", now - 5000),
      step("msg_a1", now - 1000, "tool-calls"),
      step("msg_a2", now + 1000, "stop"),
    ]
    const row = db.userQuestion(q.id, "u")
    if (!row) throw new Error("request lost")
    await Promise.all([resumeThread(db, hub, row), resumeThread(db, hub, row)])
    resumeThreadAnswers(db, hub)
    resumeThreadAnswers(db, hub)
    expect(send).toHaveBeenCalledTimes(1)
    const [, , , , session, body] = send.mock.calls[0] as [
      unknown,
      unknown,
      unknown,
      unknown,
      string,
      { parts: { type: string; text: string }[] },
    ]
    expect(session).toBe(SESSION)
    expect(body.parts[0]?.type).toBe("text")
    expect(body.parts[0]?.text).toMatch(
      new RegExp(
        `^\\[ob-answer:${q.id}\\] Réponse du tableau de bord : approuvé une fois\\.\\nDashboard response for this run only\\.`,
      ),
    )
    expect(body.parts[0]?.text).toContain('"response":"Approved once"')
    expect(db.threadQuestion("u", SESSION)?.state).toBe("resumed")

    // The thread is free again: what waited in its queue goes.
    expect(await flushThreadQueue(db, hub, "u", SESSION)).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)

    // The history is the owner's alone and never answers a desktop token.
    const seen = await fetch(`${w.base}/api/questions/history`, {
      headers: w.cookie("phone"),
    })
    expect((await seen.json()).items).toEqual([
      expect.objectContaining({
        id: q.id,
        state: "resumed",
        answer: "Approved once",
      }),
    ])
    // No dashboard session: refused before the route, or by it.
    expect(
      [401, 403].includes(
        (
          await fetch(`${w.base}/api/questions/history`, {
            headers: { authorization: "Bearer agent" },
          })
        ).status,
      ),
    ).toBe(true)
    expect(
      await (
        await fetch(`${w.base}/api/questions/history`, {
          headers: w.cookie("other-phone"),
        })
      ).json(),
    ).toEqual({ items: [] })

    // A deleted conversation takes its requests along — and its notification
    // rule, leaving every other conversation's rule where it is.
    patchNotifyPolicy(db, "u", { threads: { [SESSION]: "mute", ses_kept: "mute" } })
    await cleanupDeletedThread(db, "u", SESSION)
    expect(db.threadQuestion("u", SESSION)).toBeUndefined()
    expect(db.questionHistory("u")).toEqual([])
    expect(readNotifyPolicy(db, "u").threads).toEqual({ ses_kept: "mute" })
  } finally {
    await w.close()
  }
})

test("a subagent asks for its root, a hidden worker for itself; a cron run and an idle thread cannot", async () => {
  const w = world()
  const { db, daemon } = w
  const now = Date.now()
  try {
    daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
    // An idle thread has no turn to come back to.
    daemon.busy = false
    const idle = await w.ask()
    expect(idle.code).toBe(1)
    expect(idle.stderr).toContain("Not a thread running a turn")
    daemon.busy = true
    // A cron run asks with the marker its own prompt teaches.
    daemon.info = { id: SESSION, title: "cron-run: report" }
    expect((await w.ask()).stderr).toContain("Not a thread that can ask")
    // A turn not yet started has no step to bind the request to.
    daemon.info = { id: SESSION, title: "Report" }
    daemon.tail = [said("msg_u", now - 500)]
    expect((await w.ask()).code).toBe(1)
    daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
    // A secret never becomes a request.
    const secret = await w.ask([
      "question",
      "--session",
      SESSION,
      "--title",
      "Key",
      "--message",
      "use key sk-live-aaaaaaaaaaaaaaaaaaaaaaaa",
    ])
    expect(secret.code).toBe(1)
    expect(secret.stderr).toContain("Invalid request")
    // A bad token or a bare dashboard session is not an agent.
    expect((await w.ask(ASK, "not-a-token")).code).toBe(1)
    const viaCookie = await w.post("/api/ask", "phone", {
      session: SESSION,
      kind: "approval",
      title: "Report",
      question: "Publish?",
    })
    expect(viaCookie.status).toBe(404)
    // A subagent's request belongs to the conversation that spawned it.
    daemon.others.set("ses_root", {
      info: { id: "ses_root", title: "Root conversation" },
      tail: [said("msg_r", now - 9000), step("msg_r1", now - 800)],
      status: "busy",
    })
    daemon.info = {
      id: SESSION,
      title: "worker: subagent",
      parentID: "ses_root",
    }
    const forRoot = await w.ask()
    expect(forRoot.code).toBe(0)
    expect(JSON.parse(forRoot.stdout).thread).toBe("ses_root")
    expect(db.threadQuestion("u", "ses_root")).toMatchObject({
      state: "pending",
      label: "Root conversation",
      messageId: "msg_r1",
    })
    expect(db.threadQuestion("u", SESSION)).toBeUndefined()
    // A hidden worker thread asks for itself, named without its prefix.
    daemon.info = { id: SESSION, title: "worker: nightly-ingest" }
    const worker = await w.ask()
    expect(worker.code).toBe(0)
    expect(db.threadQuestion("u", SESSION)).toMatchObject({
      state: "pending",
      label: "nightly-ingest",
    })
    expect(w.db.questionInbox("u", false).questions).toHaveLength(2)
    // A choice carries its options and recommendation verbatim.
    db.clearThreadQuestions("u", SESSION)
    const choice = await w.ask([
      "choice",
      "--session",
      SESSION,
      "--title",
      "Supplier",
      "--message",
      "Which supplier should I contact?",
      "--context",
      'He said "take the cheap one"',
      "--option",
      "Supplier A — $42",
      "--option",
      "Line one\nline two",
      "--recommended",
      "2",
      "--ttl",
      "90m",
    ])
    expect(choice.code).toBe(0)
    const asked = db.threadQuestion("u", SESSION)
    if (!asked) throw new Error("request not filed")
    expect(asked.spec).toEqual({
      kind: "decision",
      title: "Supplier",
      question: "Which supplier should I contact?",
      context: 'He said "take the cheap one"',
      options: ["Supplier A — $42", "Line one\nline two"],
      recommended: 2,
    })
    // The request waits as long as it was told to, not the default week.
    expect(asked.expiresAt).toBe(asked.createdAt + 90 * 60_000)
  } finally {
    await w.close()
  }
})

test("an answer never enters a conversation that moved on, or one that cannot be read back far enough", async () => {
  const now = Date.now()
  const done = (extra: Step[]) => [
    said("msg_u", now - 60_000),
    step("msg_a1", now - 1000, "tool-calls"),
    ...extra,
  ]
  expect(resumeVerdict(done([step("msg_a2", now + 500, "stop")]), now)).toBe(
    "ok",
  )
  // The turn that asked has not ended cleanly.
  expect(resumeVerdict(done([step("msg_a2", now + 500)]), now)).toBe(
    "turn-not-done",
  )
  expect(resumeVerdict(done([]), now)).toBe("turn-not-done")
  expect(resumeVerdict([], now)).toBe("unknown")
  // Something was said in the conversation after the request.
  expect(
    resumeVerdict(
      done([said("msg_u2", now + 300), step("msg_a2", now + 500, "stop")]),
      now,
    ),
  ).toBe("thread-moved-on")
  // A message with no time cannot be placed before the request.
  expect(
    resumeVerdict(
      done([
        { info: { id: "msg_x", role: "user" }, parts: [] },
        step("msg_a2", now + 500, "stop"),
      ]),
      now,
    ),
  ).toBe("thread-moved-on")
  // Forty messages, all newer than the request: the tail sees nothing of it.
  const long = Array.from({ length: 40 }, (_, i) =>
    step(`msg_${i}`, now + i, i === 39 ? "stop" : undefined),
  )
  expect(resumeVerdict(long, now)).toBe("unknown")
  // A short tail is the whole conversation, whatever its oldest message.
  expect(resumeVerdict([step("msg_a2", now + 500, "stop")], now)).toBe("ok")

  const w = world()
  const { db, daemon, hub, send } = w
  try {
    daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
    expect((await w.ask()).code).toBe(0)
    const q = db.threadQuestion("u", SESSION)
    if (!q) throw new Error("request not filed")
    const row = db.answerQuestion(q.id, "u", "yes")
    if (!row) throw new Error("not answered")
    // The user typed in the conversation instead (through another client):
    // the turn ended, but on their words, not on the request.
    daemon.busy = false
    daemon.tail = [
      said("msg_u", now - 5000),
      step("msg_a1", now - 1000, "tool-calls"),
      said("msg_u2", q.createdAt + 300, "forget it"),
      step("msg_a2", q.createdAt + 500, "stop"),
    ]
    await resumeThread(db, hub, row)
    resumeThreadAnswers(db, hub)
    expect(send).not.toHaveBeenCalled()
    expect(db.threadQuestion("u", SESSION)?.state).toBe("failed")
    expect(db.questionHistory("u")[0]).toMatchObject({
      id: q.id,
      state: "failed",
    })
    // Failed is final: the drain does not pick it up again.
    expect(db.undeliveredThreadAnswers()).toEqual([])
  } finally {
    await w.close()
  }
})

test("a send whose answer was lost is read back from the transcript, never repeated", async () => {
  const asked = async (w: ReturnType<typeof world>) => {
    const now = Date.now()
    w.daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
    expect((await w.ask()).code).toBe(0)
    const q = w.db.threadQuestion("u", SESSION)
    if (!q) throw new Error("request not filed")
    const row = w.db.answerQuestion(q.id, "u", "Approved once")
    if (!row) throw new Error("not answered")
    w.daemon.busy = false
    w.daemon.tail = [
      said("msg_u", now - 5000),
      step("msg_a1", now - 1000, "tool-calls"),
      step("msg_a2", now + 500, "stop"),
    ]
    return row
  }
  // The prompt landed, but its acknowledgement never came back.
  const landed = world()
  try {
    const row = await asked(landed)
    landed.send.mockResolvedValueOnce(false)
    await resumeThread(landed.db, landed.hub, row)
    expect(landed.send).toHaveBeenCalledTimes(1)
    expect(landed.db.threadQuestion("u", SESSION)?.state).toBe("sending")
    const current = landed.db.userQuestion(row.id, "u")
    if (!current) throw new Error("request lost")
    landed.daemon.tail = [
      ...landed.daemon.tail,
      {
        info: {
          id: "msg_answer",
          role: "user",
          time: { created: row.createdAt + 2000 },
        },
        parts: [{ type: "text", text: threadContinuation(current) }],
      },
    ]
    // What the drain picks up.
    expect(landed.db.undeliveredThreadAnswers().map((q) => q.id)).toEqual([
      row.id,
    ])
    await resumeThread(landed.db, landed.hub, current)
    expect(landed.db.threadQuestion("u", SESSION)?.state).toBe("resumed")
    expect(landed.send).toHaveBeenCalledTimes(1)
    expect(landed.db.undeliveredThreadAnswers()).toEqual([])
  } finally {
    await landed.close()
  }
  // It never landed: held through the grace, then given up — not sent twice.
  const lost = world()
  try {
    const row = await asked(lost)
    lost.send.mockResolvedValueOnce(false)
    await resumeThread(lost.db, lost.hub, row)
    const reserved = lost.db.userQuestion(row.id, "u")
    if (!reserved) throw new Error("request lost")
    await resumeThread(lost.db, lost.hub, reserved)
    expect(lost.db.threadQuestion("u", SESSION)?.state).toBe("sending")
    expect(lost.send).toHaveBeenCalledTimes(1)
    // Past the grace, inside the answer window. (This Bun freezes
    // Date.now() here, so nothing below waits on time.)
    setSystemTime(Date.now() + 3 * 60_000)
    try {
      await resumeThread(lost.db, lost.hub, reserved)
      expect(lost.db.threadQuestion("u", SESSION)?.state).toBe("failed")
    } finally {
      setSystemTime()
    }
    expect(lost.send).toHaveBeenCalledTimes(1)
  } finally {
    await lost.close()
  }
})

test("#671 detach cancels only the standalone relay and its unanswered question resumes in place", async () => {
  const w = world()
  const { db, daemon, hub, send } = w
  const parent = "ses_creator"
  const now = Date.now()
  const thread = (action: string) => w.ask(
    [action, SESSION], "agent", join(import.meta.dir, "../../../scripts/ob-thread.sh"),
  )
  try {
    recordDelegation(db, "u", "persona", parent, SESSION, null)
    recordDelegation(db, "other", "persona", "ses_private", SESSION, null)
    expect((await thread("parent")).stdout.trim()).toBe(parent)
    daemon.others.set(parent, { info: { id: parent, title: "Original" }, status: "busy" })
    daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
    expect((await w.ask()).code).toBe(0)
    const q = db.threadQuestion("u", SESSION)!
    daemon.busy = false
    daemon.tail = [
      said("msg_u", now - 5000), step("msg_a1", now - 1000, "tool-calls"),
      step("msg_a2", now, "stop"),
    ]
    await handleDelegationIdle(db, "u", SESSION)
    const queue = () => db.threadQueue("u", parent)
    expect(queue()[0]?.text).toContain("waiting for the user's answer")
    for (const [id, kind, subject] of [
      ["user", "", SESSION], ["keep", "holder", "other-subject"], ["fact", "notice", SESSION],
      ["setup", "plugin", SESSION],
      ["progress", "interim", SESSION], ["done", "delegation", SESSION],
    ] as const) {
      db.enqueueThreadMessage({
        id, userId: "u", sessionId: parent, text: id, files: "[]",
        meta: kind ? JSON.stringify({ kind, subject, emittedAt: now }) : null, createdAt: now,
      })
    }
    expect(JSON.parse((await thread("detach")).stdout)).toEqual({ id: SESSION, detached: true, parent: null })
    expect(JSON.parse((await thread("detach")).stdout).detached).toBe(false)
    expect((await thread("parent")).code).toBe(1)
    expect(db.delegationWatchesBySubject("other", SESSION)).toHaveLength(1)
    const kept = ["user", "keep", "fact", "setup"]
    expect(queue().map((r) => r.id)).toEqual(kept)
    expect(db.questionInbox("u", false).questions).toMatchObject([
      { id: q.id, threadId: SESSION },
    ])
    expect(db.threadQuestion("u", SESSION)?.state).toBe("pending")
    expect((await w.post(`/api/questions/${q.id}/answer`, "phone", { action: "approve" })).status).toBe(202)
    await until(() => db.userQuestion(q.id, "u")?.state === "resumed")
    expect(send.mock.calls.map((c) => c[4])).toEqual([SESSION])
    daemon.busy = true
    daemon.tail = [said("msg_again", now), step("msg_next", now + 100)]
    expect((await w.ask()).code).toBe(0)
    daemon.busy = false
    daemon.tail.push(step("msg_wait", now + 200, "stop"))
    await handleDelegationIdle(db, "u", SESSION, hub)
    expect(db.questionInbox("u", false).questions).toMatchObject([{ threadId: SESSION }])
    expect(db.threadQuestion("u", SESSION)?.state).toBe("pending")
    expect(queue().map((r) => r.id)).toEqual(kept)
    expect(send).toHaveBeenCalledTimes(1)
    // A sweep that already read the watch must also respect a racing detach.
    recordDelegation(db, "u", "persona", parent, SESSION, null)
    const flight = handleDelegationIdle(db, "u", SESSION)
    expect(detachStandalone(db, "u", SESSION)).toBe(true)
    await flight
    expect(queue().map((r) => r.id)).toEqual(kept)
  } finally {
    await w.close()
  }
})

test("a council member asks the user directly; its coordinator is only told it waits, and nothing says the council finished", async () => {
  const w = world()
  const { db, daemon, hub, send } = w
  const MEMBER = "ses_member"
  const COORDINATOR = "ses_coord"
  const now = Date.now()
  try {
    // Give the waiting notice a live recipient. The completion wake
    // supersedes an undelivered waiting notice for the same council.
    daemon.others.set(COORDINATOR, {
      info: { id: COORDINATOR, title: "Coordinator" },
      status: "idle",
      tail: [
        said("msg_task", now - 10_000),
        step("msg_ready", now - 9000, "stop"),
      ],
    })
    // The member: a hidden thread of one council, watched by a coordinator.
    db.createCouncil({
      id: "c1",
      userId: "u",
      name: "auth-review",
      createdAt: now,
    })
    db.setCouncilMember({
      councilId: "c1",
      userId: "u",
      sessionId: MEMBER,
      role: "Reviewer",
      briefAt: null,
      createdAt: now,
    })
    db.createDelegationWatch({
      id: "w1",
      userId: "u",
      kind: "council",
      creatorSessionId: COORDINATOR,
      subjectSessionId: MEMBER,
      councilId: "c1",
      createdAt: now,
      wokenAt: null,
      pending: false,
    })
    expect((await w.post(`/api/threads/${MEMBER}/detach`, "phone", {})).status).toBe(409)
    expect(db.delegationWatchesBySubject("u", MEMBER)).toHaveLength(1)
    const midTurn = [
      said("msg_b", now - 9000, "Review the plugin"),
      step("msg_m1", now - 800),
    ]
    daemon.others.set(MEMBER, {
      info: { id: MEMBER, title: "worker: Reviewer" },
      tail: midTurn,
      status: "busy",
    })
    const filed = await w.ask(
      [
        "question",
        "--session",
        MEMBER,
        "--title",
        "Which branch?",
        "--message",
        "The checkout has two release branches. Which one do I review?",
      ],
      "agent",
    )
    expect(filed.code).toBe(0)
    expect(JSON.parse(filed.stdout).thread).toBe(MEMBER)
    const q = db.threadQuestion("u", MEMBER)
    expect(q).toMatchObject({
      state: "pending",
      threadId: MEMBER,
      label: "auth-review · Reviewer",
    })
    // The dashboard's inbox names the coordinator, so the request is shown
    // in its conversation too.
    const inbox = await (
      await fetch(`${w.base}/api/questions`, { headers: w.cookie("phone") })
    ).json()
    expect(inbox.questions[0]).toMatchObject({
      id: q?.id,
      threadId: MEMBER,
      coordinator: COORDINATOR,
    })

    // The member ends its turn to wait. The coordinator hears that once —
    // never a completion wake — and the watch stays armed.
    const wakes = () =>
      send.mock.calls
        .filter((call) => call[4] === COORDINATOR)
        .map(
          (call) =>
            (call[5] as { parts: { text: string }[] }).parts[0]?.text ?? "",
        )
    // A hub being wired, a wake queued for an idle coordinator is delivered
    // at once; what the coordinator was told is either place.
    const toldSoFar = async () => {
      await Bun.sleep(80)
      return [
        ...wakes(),
        ...db.threadQueue("u", COORDINATOR).map((r) => r.text),
      ]
    }
    daemon.others.set(MEMBER, {
      info: { id: MEMBER, title: "worker: Reviewer" },
      tail: [...midTurn, step("msg_m2", now + 100, "stop")],
      status: "idle",
    })
    await handleDelegationIdle(db, "u", MEMBER, hub)
    await handleDelegationIdle(db, "u", MEMBER, hub)
    await until(() => wakes().length === 1)
    const first = await toldSoFar()
    expect(first).toHaveLength(1)
    const told = first[0] ?? ""
    expect(told).toContain("[council: auth-review] Member ses_member")
    expect(told).toContain(
      `is waiting for the user's answer to "Which branch?"`,
    )
    expect(told).toContain("This is not the completion wake")
    expect(told).not.toContain("finished their work")
    expect(db.delegationWatchesByCouncil("u", "c1")[0]?.wokenAt).toBeNull()
    // What a coordinator reads: the member waits, it is not stalled and not
    // done — in the council's status and in the member's own.
    const councilStatus = (await (
      await fetch(`${w.base}/api/councils/auth-review/status`, {
        headers: w.cookie("phone"),
      })
    ).json()) as { members: { question?: unknown; stalled: boolean }[] }
    expect(councilStatus.members[0]?.question).toEqual({
      id: q?.id,
      kind: "information",
      title: "Which branch?",
    })
    expect(councilStatus.members[0]?.stalled).toBe(false)
    const memberStatus = (await (
      await fetch(`${w.base}/api/threads/${MEMBER}/status`, {
        headers: { authorization: "Bearer agent" },
      })
    ).json()) as { state: string; waitingForUser?: unknown }
    expect(memberStatus.state).toBe("idle")
    expect(memberStatus.waitingForUser).toEqual({
      id: q?.id,
      title: "Which branch?",
    })

    // While the member waits, a post to it is refused: the answer is its
    // next turn.
    const postedWhileWaiting = await fetch(
      `${w.base}/api/threads/${MEMBER}/post`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer agent",
          "content-type": "application/json",
        },
        body: JSON.stringify({ message: "continue" }),
      },
    )
    expect(postedWhileWaiting.status).toBe(409)
    expect(((await postedWhileWaiting.json()) as { code?: string }).code).toBe(
      "question_pending",
    )

    // The user's answer is delivered as a post: the same system line a post
    // carries, to the member, never through the conversation's path.
    const answered = await w.post(`/api/questions/${q?.id}/answer`, "phone", {
      action: "reply",
      text: "review the release-2.1 branch",
    })
    expect(answered.status).toBe(202)
    await until(() => db.threadQuestion("u", MEMBER)?.state === "resumed")
    expect(send.mock.calls.map((call) => call[4])).not.toContain(MEMBER)
    expect(daemon.prompts).toHaveLength(1)
    const posted = daemon.prompts[0]
    expect(posted?.session).toBe(MEMBER)
    const text = (posted?.body.parts as { text: string }[])[0]?.text ?? ""
    expect(text).toContain(`[ob-answer:${q?.id}]`)
    expect(text).toContain("review the release-2.1 branch")
    expect(String(posted?.body.system)).toContain(
      `ob-ask question|choice|confirm|attention --session ${MEMBER}`,
    )

    // The member works again, then finishes: that — and only that — is
    // the completion wake.
    daemon.others.set(MEMBER, {
      info: { id: MEMBER, title: "worker: Reviewer" },
      tail: [
        said("msg_b", now - 9000, "Review the plugin"),
        step("msg_m1", now - 800, "tool-calls"),
        {
          info: { id: "msg_ans", role: "user", time: { created: now + 2000 } },
          parts: [{ type: "text", text }],
        },
        step("msg_m3", now + 3000, "stop"),
      ],
      status: "idle",
    })
    await handleDelegationIdle(db, "u", MEMBER, hub)
    const second = await toldSoFar()
    expect(second).toHaveLength(2)
    expect(second[1] ?? "").toContain("All 1 member finished their work")
    expect(db.delegationWatchesByCouncil("u", "c1")[0]?.wokenAt).not.toBeNull()
  } finally {
    await w.close()
  }
})

test("a request nobody answered is raised again after ten minutes, then hourly", () => {
  expect(questionTtlMs(undefined)).toBe(7 * 24 * 60 * 60_000)
  expect(questionTtlMs(null)).toBe(7 * 24 * 60 * 60_000)
  expect(questionTtlMs("45")).toBe(45 * 60_000)
  expect(questionTtlMs(5)).toBe(5 * 60_000)
  expect(questionTtlMs(4)).toBeNull()
  expect(questionTtlMs(10_081)).toBeNull()
  expect(questionTtlMs("soon")).toBeNull()
  const db = openDatabase(":memory:")
  user(db, "u")
  const emit = mock(() => {})
  const spec = parseQuestion(
    '[ob-ask]{"kind":"information","title":"Which branch?","question":"Which?","context":"","options":[],"recommended":null,"screen":true}',
  )
  expect(spec).toEqual({
    kind: "information",
    title: "Which branch?",
    question: "Which?",
    context: "",
    options: [],
    recommended: null,
    screen: true,
  })
  // A screen request approves nothing: no other kind may carry the flag.
  expect(
    parseQuestion(
      '[ob-ask]{"kind":"approval","title":"T","question":"Q","screen":true}',
    ),
  ).toBeNull()
  if (!spec) throw new Error("fixture")
  const createdAt = Date.now() - 1000
  db.createAgentQuestion({
    id: "q_old",
    userId: "u",
    source: "thread",
    runId: "u:ses_a",
    messageId: "m1",
    label: "Conversation",
    threadId: "ses_a",
    spec: { ...spec, screen: undefined },
    createdAt: createdAt - 20 * 60_000,
    expiresAt: createdAt + 7 * 24 * 3_600_000,
  })
  db.createAgentQuestion({
    id: "q_new",
    userId: "u",
    source: "thread",
    runId: "u:ses_b",
    messageId: "m2",
    label: "Conversation",
    threadId: "ses_b",
    spec: { ...spec, screen: undefined },
    createdAt: createdAt - 60_000,
    expiresAt: createdAt + 7 * 24 * 3_600_000,
  })
  try {
    // Ten minutes in: the old one is raised, the fresh one is not.
    remindPendingQuestions(db, { emit } as never, createdAt)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith("u", {
      type: "question.reminder",
      properties: {
        id: "q_old",
        title: "Which branch?",
        threadId: "ses_a",
        coordinator: undefined,
      },
    })
    // The old one is not raised again inside the hour; the other one, an
    // hour old by now, is raised for the first time.
    remindPendingQuestions(db, { emit } as never, createdAt + 30 * 60_000)
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith("u", {
      type: "question.reminder",
      properties: {
        id: "q_new",
        title: "Which branch?",
        threadId: "ses_b",
        coordinator: undefined,
      },
    })
    remindPendingQuestions(
      db,
      { emit } as never,
      createdAt + REMIND_EVERY_MS + 1000,
    )
    // Both by then: the old one again, the other one for the first time.
    expect(emit).toHaveBeenCalledTimes(3)
    expect(REMIND_AFTER_MS).toBe(10 * 60_000)
    // An answered request is not raised again, whatever its age: only the
    // other one is.
    db.answerQuestion("q_old", "u", "later")
    emit.mockClear()
    remindPendingQuestions(db, { emit } as never, createdAt + 3 * 3_600_000)
    expect(emit).toHaveBeenCalledTimes(1)
    expect((emit.mock.calls[0] as unknown[] | undefined)?.[1]).toMatchObject({
      properties: { id: "q_new" },
    })
    // The screen request's answer tells the agent what the user did.
    const settled = db.userQuestion("q_old", "u")
    if (!settled) throw new Error("request lost")
    expect(threadContinuation({ ...settled, spec })).toContain(
      "l’utilisateur a pris l’écran",
    )
  } finally {
    db.close()
  }
})

async function dialogCli(dir: string) {
  const builder = join(import.meta.dir, "../../../packages/plugin-build/src")
  for (const args of [
    [join(builder, "runtime.ts"), join(dir, reactBuilder().catalog)],
    [
      "build",
      join(builder, "dialog.ts"),
      "--target=bun",
      "--outfile",
      join(dir, "react-dialog.js"),
    ],
  ]) {
    const result = Bun.spawnSync([process.execPath, ...args])
    if (!result.success) throw Error(result.stderr.toString())
  }
  const path = join(dir, "ob-ask")
  await Bun.write(join(dir, "empty-bunfig.toml"), "")
  await Bun.write(
    path,
    (await Bun.file(script).text()).replaceAll("/opt/open-bot/", dir + "/"),
  )
  return path
}
for (const engine of ["json", "html", "react"] as const) {
  test(`agent UI ${engine} goes through the CLI, accepts only owner data and resumes once`, async () => {
    const { mkdtempSync, rmSync } = await import("node:fs")
    const tmp = mkdtempSync("/tmp/ob-dialog-builder-")
    const w = world()
    const { daemon, db, send } = w
    const now = Date.now()
    const file = join(
      import.meta.dir,
      "../../../examples/agent-dialogs",
      engine === "json"
        ? "design.json"
        : engine === "react"
          ? "preview.tsx"
          : "preview.html",
    )
    const args = [
      "ui",
      "--session",
      SESSION,
      "--" + engine,
      file,
      "--size",
      "large",
      "--ttl",
      "30m",
      ...(engine !== "json" ? ["--title", "Size"] : []),
    ]
    try {
      daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
      const executable = engine === "react" ? await dialogCli(tmp) : script
      const view = await w.ask([...args, "--display-only"], "agent", executable)
      expect(view.stderr).toBe("")
      expect(JSON.parse(view.stdout).waiting).toBe(false)
      expect(db.threadQuestion("u", SESSION)).toBeUndefined()
      const viewPath =
        "/api/questions/" + JSON.parse(view.stdout).question + "/answer"
      expect(
        (await w.post(viewPath, "phone", { action: "submit", data: {} }))
          .status,
      ).toBe(400)
      expect(
        (await w.post(viewPath, "phone", { action: "reject" })).status,
      ).toBe(202)
      daemon.tail = [said("msg_u", now - 5000), step("msg_a2", now - 900)]
      const filed = await w.ask(args, "agent", executable)
      expect(filed.stderr).toBe("")
      expect(JSON.parse(filed.stdout).waiting).toBe(true)
      const q = db.threadQuestion("u", SESSION)
      if (!q) throw Error("no dialog")
      expect(q.spec.ui).toMatchObject({
        engine,
        size: "large",
        displayOnly: false,
      })
      expect(q.expiresAt - q.createdAt).toBe(1800000)
      const path = "/api/questions/" + q.id + "/answer"
      const data =
        engine === "json"
          ? { name: "Garden", dark: true, style: "Minimal", brand: "#abcdef" }
          : { size: 36 }
      for (const body of [
        { action: "approve" },
        { action: "reply", text: "ok" },
        { action: "submit", data: [] },
        { action: "submit", data: { name: "sk-" + "a".repeat(24) } },
        ...(engine === "json"
          ? [
              { action: "submit", data: {} },
              { action: "submit", data: { ...data, style: "other" } },
              { action: "submit", data: { ...data, admin: true } },
            ]
          : []),
      ]) {
        expect((await w.post(path, "phone", body)).status).toBe(400)
      }
      const answer = { action: "submit", data }
      expect((await w.post(path, "other-phone", answer)).status).toBe(404)
      // Finish the tool turn before the owner submits. The answer route
      // itself should resume it, without racing a second manual drain.
      daemon.busy = false
      daemon.tail = [
        said("msg_u", now - 5000),
        step("msg_a2", now - 900, "tool-calls"),
        step("msg_a3", now + 900, "stop"),
      ]
      expect((await w.post(path, "phone", answer)).status).toBe(202)
      expect((await w.post(path, "phone", answer)).status).toBe(409)
      await until(() => db.userQuestion(q.id, "u")?.state === "resumed")
      const row = db.userQuestion(q.id, "u")
      if (!row) throw Error("no answer")
      const prompt = threadContinuation(row)
      expect(prompt).toContain('"response":' + JSON.stringify(data))
      expect(prompt).not.toContain("<script>")
      expect(prompt).not.toContain("components")
      expect(send).toHaveBeenCalledTimes(1)
      const history = await fetch(`${w.base}/api/questions/history`, {
        headers: w.cookie("phone"),
      })
      const { items } = await history.json()
      expect(items).toHaveLength(2)
      expect(items.map((item: { source: string }) => item.source).sort()).toEqual([
        "display", "thread",
      ])
      for (const item of items) {
        expect(item.spec.title).toBe(q.spec.title)
        expect(item.spec).not.toHaveProperty("ui")
        expect(item.hasForm).toBe(true)
        expect(item.answer).toBeNull()
      }
      expect(row.spec.ui?.engine).toBe(engine)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
      await w.close()
    }
  })
}

test("ob-secret connects a voice provider through the owner's dashboard and queues only a receipt", async () => {
  const w = world()
  const command = (args: string[]) =>
    w.ask(args, "agent", join(import.meta.dir, "../../../scripts/ob-secret.sh"))
  const target = "voice/groq-stt"
  const token = "private_test_speech_credential"
  try {
    expect(askLine(SESSION, true)).toContain(
      "ob-secret request --session ses_work --operation provider.store",
    )
    expect(askLine(SESSION, false)).not.toContain("provider.store")
    const list = await command(["providers"])
    expect(list.code, list.stderr).toBe(0)
    expect(list.stdout).toContain(target)
    const request = await command([
      "request",
      "--session",
      SESSION,
      "--operation",
      "provider.store",
      "--target",
      target,
    ])
    expect(request.code, request.stdout).toBe(0)
    const { id } = JSON.parse(request.stdout)
    const submit = (who: string) =>
      fetch(`${w.base}/api/secrets/requests/${id}/submit`, {
        method: "POST",
        headers: {
          ...w.cookie(who),
          origin: w.base,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sessionId: SESSION,
          providerTarget: target,
          token,
        }),
      })
    expect((await submit("other-phone")).status).toBe(404)
    const response = await submit("phone")
    expect(await response.json()).toMatchObject({ status: "accepted" })
    expect(w.db.getVoiceConfig("u").sttApiKey).toBe(token)
    expect(w.db.getUserKeys("u")).toHaveLength(0)
    const status = await command(["status", id])
    expect(status.stdout).toContain("accepted")
    const queue = w.db.threadQueue("u", SESSION)
    expect(queue[0]?.text).toContain("[secret request]")
    expect(
      JSON.stringify([
        queue,
        w.emit.mock.calls,
        status.stdout,
        (await command(["providers"])).stdout,
      ]),
    ).not.toContain(token)
  } finally {
    secretRequests.clear("u")
    await w.close()
  }
})

function configCommand(w: ReturnType<typeof world>, bin: string, args: string[]) {
  return cli(
    Number(new URL(w.base).port),
    "agent",
    args,
    join(import.meta.dir, "../../../scripts/ob-config.sh"),
    bin,
  )
}

test("ob-config speech tests require owner action and return only a result to the CLI and chat", async () => {
  const { mkdtempSync, copyFileSync, chmodSync, rmSync } = await import(
    "node:fs"
  )
  const bin = mkdtempSync("/tmp/ob-config-tests-")
  const w = world()
  const command = (...args: string[]) => configCommand(w, bin, args)
  const local = globalThis.fetch
  const token = "synthetic_speech_credential"
  const transcript = "private transcript"
  const recording = "private recording"
  const { speechWav } = await import("./speech-chunks")
  const marker = "private-sample"
  const sample = speechWav([Buffer.from(marker.repeat(200))])
  const prior = {
    ...w.db.getVoiceConfig("u"),
    language: "en",
    sttLanguage: "fr",
    sttProvider: "openai-stt",
    sttModel: "gpt-4o-transcribe",
    sttApiKey: token,
    ttsProvider: "xai-tts",
    ttsVoice: "private_custom_voice",
    ttsApiKey: token,
  }
  const sent: unknown[] = []
  let mode = "ok"
  try {
    copyFileSync(
      join(import.meta.dir, "../../../scripts/ob-secret.sh"),
      join(bin, "ob-secret"),
    )
    chmodSync(join(bin, "ob-secret"), 0o755)
    globalThis.fetch = (async (url, init) => {
      if (String(url).startsWith("http://127.0.0.1:")) return local(url, init)
      if (String(url) === "https://api.openai.com/v1/audio/transcriptions") {
        const form = init?.body as FormData
        sent.push([
          form.get("language"),
          form.get("model"),
          await (form.get("file") as File).text(),
        ])
        return Response.json({ text: mode === "silent" ? " " : transcript })
      }
      if (String(url) === "https://api.x.ai/v1/tts") {
        sent.push(JSON.parse(String(init?.body)))
        if (mode === "failed") return new Response(token, { status: 502 })
        return new Response(Buffer.from(sample), {
          headers: { "content-type": "audio/wav" },
        })
      }
      throw Error("Unexpected upstream")
    }) as typeof fetch
    expect((await command("test", "chat", "--session", SESSION)).code).toBe(2)
    expect(
      (await command("test", "tts", "--session", SESSION, "--text", "other"))
        .code,
    ).toBe(2)
    expect((await command("test", "stt", "--session", SESSION)).code).not.toBe(
      0,
    )
    w.db.setVoiceConfig("u", prior)
    const exposed: unknown[] = []
    const start = async (kind: string) => {
      const result = await command("test", kind, "--session", SESSION)
      expect(result.code, result.stdout + result.stderr).toBe(0)
      exposed.push(result)
      const card = JSON.parse(result.stdout)
      expect(card).toMatchObject({ speechTest: kind, status: "pending" })
      const path = w.base + "/api/secrets/requests/" + card.id
      const submit = (
        headers: Record<string, string> = {},
        body: string | undefined = kind === "stt" ? recording : undefined,
      ) =>
        local(path + "/test", {
          method: "POST",
          headers: {
            ...w.cookie("phone"),
            origin: w.base,
            "x-open-bot-session": SESSION,
            "x-open-bot-speech-test": kind,
            ...(kind === "stt" && { "content-type": "audio/webm" }),
            ...headers,
          },
          body,
        })
      const status = async () => {
        const answer = await w.ask(
          ["status", card.id],
          "agent",
          join(import.meta.dir, "../../../scripts/ob-secret.sh"),
        )
        expect(answer.code).toBe(0)
        exposed.push(answer)
        return JSON.parse(answer.stdout)
      }
      return { submit, status, path }
    }
    const stt = await start("stt")
    expect((await stt.submit(w.cookie("other-phone"))).status).toBe(404)
    expect((await stt.submit({ authorization: "Bearer agent" })).status).toBe(
      403,
    )
    expect((await stt.submit({ origin: "https://wrong.test" })).status).toBe(
      403,
    )
    expect(
      (await stt.submit({ "x-open-bot-session": "ses_wrong" })).status,
    ).toBe(403)
    expect((await stt.submit({ "x-open-bot-speech-test": "tts" })).status).toBe(
      403,
    )
    expect(
      (await stt.submit({ "content-type": "application/json" })).status,
    ).toBe(400)
    expect((await stt.submit({}, "")).status).toBe(400)
    expect((await stt.submit({}, "x".repeat(524289))).status).toBe(400)
    expect(
      (
        await local(stt.path + "/submit", {
          method: "POST",
          headers: {
            ...w.cookie("phone"),
            origin: w.base,
            "content-type": "application/json",
          },
          body: JSON.stringify({ sessionId: SESSION, token }),
        })
      ).status,
    ).toBe(400)
    expect(sent).toHaveLength(0)
    const responses = await Promise.all([stt.submit(), stt.submit()])
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await responses.find((r) => r.ok)!.json()).toEqual({
      text: transcript,
    })
    expect(sent).toEqual([["fr", prior.sttModel, recording]])
    expect((await stt.status()).speechResult).toContain("returned text")
    const tts = await start("tts")
    expect((await tts.submit({}, "unapproved")).status).toBe(400)
    const response = await tts.submit()
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("content-type")).toBe("audio/wav")
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(sample))
    expect(sent[1]).toEqual({
      language: "en",
      voice_id: prior.ttsVoice,
      text: "Hello, this is a voice test.",
    })
    expect((await tts.status()).speechResult).toContain(
      "generated an audio sample",
    )
    const stale = await start("tts")
    w.db.setTtsVoice("u", "ash")
    expect((await stale.submit()).status).toBe(409)
    expect((await stale.status()).status).toBe("refused")
    expect(sent).toHaveLength(2)
    mode = "silent"
    const silent = await start("stt")
    expect((await silent.submit()).status).toBe(422)
    expect((await silent.status()).speechResult).toContain("no speech")
    mode = "failed"
    const failed = await start("tts")
    const error = await failed.submit()
    expect(error.status).toBe(502)
    exposed.push(await error.text())
    expect((await failed.status()).status).toBe("unknown")
    const declined = await start("stt")
    await local(declined.path + "/decline", {
      method: "POST",
      headers: {
        ...w.cookie("phone"),
        origin: w.base,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionId: SESSION }),
    })
    expect((await declined.submit()).status).toBe(409)
    expect(sent).toHaveLength(4)
    expect(w.db.getVoiceConfig("u")).toEqual({ ...prior, ttsVoice: "ash" })
    exposed.push(w.db.threadQueue("u", SESSION), w.emit.mock.calls)
    expect(JSON.stringify(exposed)).toContain("Transcription returned text")
    for (const value of [token, transcript, marker, recording, prior.ttsVoice])
      expect(JSON.stringify(exposed)).not.toContain(value)
  } finally {
    globalThis.fetch = local
    secretRequests.clear("u")
    rmSync(bin, { recursive: true, force: true })
    await w.close()
  }
})

test("ob-config requests a single approved language for transcription and playback", async () => {
  const { mkdtempSync, copyFileSync, chmodSync, rmSync } = await import("node:fs")
  const bin = mkdtempSync("/tmp/ob-config-language-")
  const w = world()
  const command = (...args: string[]) => configCommand(w, bin, args)
  const prior = {
    ...w.db.getVoiceConfig("u"),
    language: "fr-CA",
    sttProvider: "openai-stt",
    sttApiKey: "synthetic_prior_stt_key",
    sttModel: "whisper-1",
    ttsProvider: "xai-tts",
    ttsVoice: "private_custom_voice",
    ttsApiKey: "synthetic_prior_tts_key",
  }
  try {
    copyFileSync(
      join(import.meta.dir, "../../../scripts/ob-secret.sh"),
      join(bin, "ob-secret"),
    )
    chmodSync(join(bin, "ob-secret"), 0o755)
    w.db.setVoiceConfig("u", prior)
    expect(askLine(SESSION, true)).toContain("ob-config set-language KIND CODE --session ses_work")
    expect(askLine(SESSION, false)).not.toContain("ob-config set-language")
    expect((await command("languages", "extra")).code).toBe(2)
    expect((await command("set-language", "es")).code).toBe(2)
    expect((await command("set-language", "es", "--session", SESSION, "--default")).code).toBe(2)
    const list = await command("languages")
    expect(list.code, list.stderr).toBe(0)
    expect(JSON.parse(list.stdout)).toMatchObject({
      current: "fr",
      languages: expect.arrayContaining([{ code: "es", label: "Spanish" }]),
    })
    const request = await command("set-language", "es", "--session", SESSION)
    expect(request.code, request.stderr + request.stdout).toBe(0)
    const card = JSON.parse(request.stdout)
    expect(card.speechLanguage).toBe("es")
    expect(card.action).toContain("Spanish")
    expect(w.db.getVoiceConfig("u")).toEqual(prior)
    const submit = (who: string) =>
      fetch(w.base + "/api/secrets/requests/" + card.id + "/submit", {
        method: "POST",
        headers: { ...w.cookie(who), origin: w.base, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: SESSION, speechLanguage: "es" }),
      })
    expect((await submit("other-phone")).status).toBe(404)
    const receipt = await (await submit("phone")).json()
    expect(receipt.status).toBe("accepted")
    expect((await submit("phone")).status).toBe(409)
    expect(w.db.getVoiceConfig("u")).toEqual({ ...prior, language: "es" })
    expect(JSON.parse((await command("languages")).stdout).current).toBe("es")
    expect((await command("set-language", "chat", "fr", "--session", SESSION)).code).toBe(2)
    for (const [side, code, stt, tts] of [
      ["tts", "en", "es", "en"],
      ["stt", "fr", "fr", "en"],
      ["stt", "auto", "auto", "en"],
    ] as const) {
      const before = w.db.getVoiceConfig("u")
      const filed = await command("set-language", side, code, "--session", SESSION)
      expect(filed.code, filed.stdout + filed.stderr).toBe(0)
      const pending = JSON.parse(filed.stdout)
      expect(pending.speechLanguage).toBe(side + "/" + code)
      expect(pending.action).toContain(side === "stt" ? "Playback stays unchanged" : "Transcription stays unchanged")
      expect(w.db.getVoiceConfig("u")).toEqual(before)
      const answer = (speechLanguage: string) =>
        fetch(w.base + "/api/secrets/requests/" + pending.id + "/submit", {
          method: "POST",
          headers: { ...w.cookie("phone"), origin: w.base, "content-type": "application/json" },
          body: JSON.stringify({sessionId: SESSION, speechLanguage}),
        })
      expect((await answer(code)).status).toBe(400)
      expect((await (await answer(pending.speechLanguage)).json()).status).toBe("accepted")
      expect(JSON.parse((await command("languages", "stt")).stdout).current).toBe(stt)
      expect(JSON.parse((await command("languages", "tts")).stdout).current).toBe(tts)
      expect(w.db.getVoiceConfig("u")).toEqual({...prior, language: tts, sttLanguage: stt})
    }
    const output = JSON.stringify([list, request, receipt, w.db.threadQueue("u", SESSION), w.emit.mock.calls])
    for (const secret of [prior.sttApiKey, prior.ttsApiKey, prior.ttsVoice])
      expect(output).not.toContain(secret)
  } finally {
    secretRequests.clear("u")
    rmSync(bin, { recursive: true, force: true })
    await w.close()
  }
})

test("ob-config lists and switches exact speech models independently through private approval", async () => {
  const { mkdtempSync, copyFileSync, chmodSync, rmSync } = await import("node:fs")
  const bin = mkdtempSync("/tmp/ob-config-speech-")
  const w = world()
  const command = (...args: string[]) => configCommand(w, bin, args)
  const token = "synthetic_new_stt_credential"
  const prior = {
    ...w.db.getVoiceConfig("u"),
    language: "fr-CA",
    ttsProvider: "openai-tts",
    ttsVoice: "nova",
    ttsApiKey: "synthetic_existing_tts_key",
    ttsModel: "tts-1",
  }
  try {
    copyFileSync(join(import.meta.dir, "../../../scripts/ob-secret.sh"), join(bin, "ob-secret"))
    chmodSync(join(bin, "ob-secret"), 0o755)
    w.db.setVoiceConfig("u", prior)
    expect(askLine(SESSION, true)).toContain("ob-config models")
    for (const kind of ["stt", "tts"] as const) {
      const pair = kind === "stt" ? "groq-stt/whisper-large-v3-turbo" : "openai-tts/tts-1-hd"
      const list = await command("models", kind)
      expect(list.code, list.stderr).toBe(0)
      expect(JSON.parse(list.stdout)).toContain(pair)
      const args = ["set-model", kind, pair, "--session", SESSION]
      expect((await command(...args, "--default")).code).toBe(2)
      const before = w.db.getVoiceConfig("u")
      const request = await command(...args)
      expect(request.code, request.stderr + request.stdout).toBe(0)
      const card = JSON.parse(request.stdout)
      expect(card.provider).toMatchObject({target: kind + "/" + pair, modelKind: kind, configured: kind === "tts"})
      expect(w.db.getVoiceConfig("u")).toEqual(before)
      const submit = await fetch(w.base + "/api/secrets/requests/" + card.id + "/submit", {
        method: "POST",
        headers: { ...w.cookie("phone"), origin: w.base, "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: SESSION,
          providerTarget: card.provider.target,
          modelKind: kind,
          ...(kind === "stt" && { token }),
        }),
      })
      const receipt = await submit.json()
      expect(receipt).toMatchObject({status: "accepted"})
      const output = JSON.stringify([list, request, receipt, w.db.threadQueue("u", SESSION), w.emit.mock.calls])
      expect(output).not.toContain(token)
      expect(output).not.toContain(prior.ttsApiKey)
    }
    expect(w.db.getVoiceConfig("u")).toEqual({
      ...prior,
      sttProvider: "groq-stt",
      sttApiKey: token,
      sttModel: "whisper-large-v3-turbo",
      ttsModel: "tts-1-hd",
    })
    expect(askLine(SESSION, true)).toContain("ob-config set-voice")
    const list = await command("voices")
    expect(list.code, list.stderr).toBe(0)
    expect(JSON.parse(list.stdout)).toMatchObject({
      provider: "openai-tts", model: "tts-1-hd", current: "nova",
      voices: expect.arrayContaining(["alloy", "echo", "nova"]),
    })
    const before = w.db.getVoiceConfig("u")
    const args = ["set-voice", "echo", "--session", SESSION]
    expect((await command(...args, "--default")).code).toBe(2)
    const request = await command(...args)
    expect(request.code, request.stderr + request.stdout).toBe(0)
    const card = JSON.parse(request.stdout)
    expect(card.provider).toMatchObject({target: "openai-tts/tts-1-hd", speaker: "echo"})
    expect(w.db.getVoiceConfig("u")).toEqual(before)
    const submit = await fetch(w.base + "/api/secrets/requests/" + card.id + "/submit", {
      method: "POST",
      headers: { ...w.cookie("phone"), origin: w.base, "content-type": "application/json" },
      body: JSON.stringify({sessionId: SESSION, providerTarget: card.provider.target, speaker: "echo"}),
    })
    const receipt = await submit.json()
    expect(receipt).toMatchObject({status: "accepted"})
    expect(w.db.getVoiceConfig("u")).toEqual({...before, ttsVoice: "echo"})
    const output = JSON.stringify([list, request, receipt, w.db.threadQueue("u", SESSION), w.emit.mock.calls])
    expect(output).not.toContain(token)
    expect(output).not.toContain(prior.ttsApiKey)
    expect(w.db.getUserKeys("u")).toHaveLength(0)
  } finally {
    secretRequests.clear("u")
    rmSync(bin, { recursive: true, force: true })
    await w.close()
  }
})

test("ob-config switches an ordinary chat or its account default only after a current owner approval", async () => {
  const { mkdtempSync, copyFileSync, chmodSync, rmSync } = await import(
    "node:fs"
  )
  const { saveTeamConfig } = await import("./team")
  const bin = mkdtempSync("/tmp/ob-config-chat-")
  const provider = "openrouter"
  const model = "vendor/model:free"
  const target = `${provider}/${model}`
  let connected = true
  const w = world(() =>
    Response.json({
      connected: connected ? [provider] : [],
      all: [{ id: provider, models: { [model]: { variants: { high: {} } } } }],
    }),
  )
  const running = spyOn(docker, "isRunning").mockResolvedValue(true)
  const exec = spyOn(docker, "opencodeExec").mockResolvedValue({
    code: 0,
    stdout: "",
    stderr: "",
  })
  const restart = spyOn(docker, "restartOpencode").mockResolvedValue(undefined)
  const command = (args: string[]) =>
    configCommand(w, bin, ["set-model", "chat", ...args])
  const request = async (scope: "thread" | "default") => {
    const result = await command([
      target,
      "--session",
      SESSION,
      ...(scope === "default" ? ["--default"] : []),
    ])
    expect(result.code, result.stdout + result.stderr).toBe(0)
    const card = JSON.parse(result.stdout)
    expect(card).toMatchObject({
      status: "pending",
      chat: { scope, providerID: provider, modelID: model },
    })
    const answer = (changes: object = {}, action = "submit", who = "phone") =>
      fetch(`${w.base}/api/secrets/requests/${card.id}/${action}`, {
        method: "POST",
        headers: {
          ...w.cookie(who),
          origin: w.base,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sessionId: SESSION,
          chatScope: scope,
          providerTarget: target,
          ...changes,
        }),
      })
    return answer
  }
  try {
    copyFileSync(
      join(import.meta.dir, "../../../scripts/ob-secret.sh"),
      join(bin, "ob-secret"),
    )
    chmodSync(join(bin, "ob-secret"), 0o755)
    const { db } = w
    db.setModel("u", "openai", "prior")
    db.setThinkingEffort("u", "high")
    db.setThreadModel({
      userId: "u",
      sessionId: SESSION,
      providerId: "openai",
      modelId: "pinned",
      effort: "low",
      agent: "build-unlimited",
    })
    expect((await command([target])).code).toBe(2)
    expect(
      (await command([target, "--session", SESSION, "--key", "invalid"])).code,
    ).toBe(2)
    const apply = await request("thread")
    expect(db.threadModel("u", SESSION)?.modelId).toBe("pinned")
    expect((await apply({}, "submit", "other-phone")).status).toBe(404)
    expect((await apply({ chatScope: "default" })).status).toBe(400)
    expect((await apply({ providerTarget: "other/model" })).status).toBe(400)
    expect((await apply({ token: "unexpected" })).status).toBe(400)
    expect(await (await apply()).json()).toMatchObject({ status: "accepted" })
    expect((await apply()).status).toBe(409)
    expect(db.threadModel("u", SESSION)).toMatchObject({
      providerId: provider,
      modelId: model,
      effort: null,
      agent: "build-unlimited",
    })
    expect(db.desktop("u")?.selectedModel).toBe("prior")
    expect(restart).not.toHaveBeenCalled()
    const declined = await request("default")
    expect(await (await declined({}, "decline")).json()).toMatchObject({
      status: "declined",
    })
    expect(db.desktop("u")?.selectedModel).toBe("prior")
    const gone = await request("default")
    connected = false
    expect(await (await gone()).json()).toMatchObject({ status: "refused" })
    connected = true
    const stale = await request("thread")
    db.setThreadModel({
      userId: "u",
      sessionId: SESSION,
      providerId: "other",
      modelId: "updated",
      effort: null,
    })
    expect(await (await stale()).json()).toMatchObject({ status: "refused" })
    const change = await request("default")
    expect(await (await change()).json()).toMatchObject({ status: "accepted" })
    expect(db.desktop("u")).toMatchObject({
      selectedProvider: provider,
      selectedModel: model,
      thinkingEffort: "high",
    })
    expect(db.threadModel("u", SESSION)?.modelId).toBe("updated")
    expect(restart).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(exec.mock.calls)).toContain(model)
    const locked = await request("thread")
    saveTeamConfig(db, { mode: "team", lockModelPicker: true })
    expect(await (await locked()).json()).toMatchObject({ status: "refused" })
    expect(db.threadModel("u", SESSION)?.modelId).toBe("updated")
    expect(JSON.stringify(w.emit.mock.calls)).toContain("chat.model.changed")
  } finally {
    restart.mockRestore()
    exec.mockRestore()
    running.mockRestore()
    secretRequests.clear("u")
    await w.close()
    rmSync(bin, { recursive: true, force: true })
  }
})
