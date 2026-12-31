import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { reactBuilder } from "../../../packages/plugin-build/src/runtime"
import {
  askLine,
  parseQuestion,
  questionTtlMs,
  threadContinuation,
} from "./agent-questions"
import { handleDelegationIdle } from "./delegations"
import * as docker from "./docker"
import { patchNotifyPolicy, readNotifyPolicy } from "./notify-policy"
import { sha256 } from "./passwords"
import * as promptSend from "./prompt-send"
import * as screens from "./screens"
import { secretRequests } from "./secret-requests"
import { createServer } from "./server"
import { authenticate, type Site, transport } from "./sign-in-site"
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
import type { WebsiteView } from "./website-browser"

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
    expect(db.questionInbox("u", false).questions).toEqual([])
  } finally {
    await w.close()
  }
})

const privateSite: Site = {
  origin: "https://invoices.example.org",
  login: "/login",
  username: "email",
  password: "pass",
  rejected: "bad",
  locked: "locked",
  otp: "/verify",
  code: "pin",
  invalidCode: "again",
  view: "/summary",
  account: "account",
  report: "Invoice total",
  hidden: ["nonce"],
  fields: { total: { id: "total", type: "amount" } },
}
const loginHtml =
  '<form action="/login" method="post"><input type="hidden" name="nonce" value="abc"><input name="email"><input type="password" name="pass"></form>'
const otpHtml = '<form action="/verify" method="post"><input name="pin"></form>'
function fixturePage(
  html: string,
  status = 200,
  extra: Record<string, string> = {},
) {
  return {
    status,
    html,
    headers: new Headers({ "content-type": "text/html", ...extra }),
  }
}

test("private sign-in through CLI and listener: one-use revision, correction, MFA and only the report resumes the asking thread", async () => {
  const w = world()
  const now = Date.now()
  const dashboard = "https://dashboard.example.org"
  const old = [
    process.env.OPEN_BOT_PUBLIC_URL,
    process.env.OPEN_BOT_SIGN_IN_SITES,
  ]
  process.env.OPEN_BOT_PUBLIC_URL = dashboard
  process.env.OPEN_BOT_SIGN_IN_SITES = JSON.stringify([privateSite])
  const wire = spyOn(transport, "load").mockImplementation(
    async (url, cookies, _signal, body) => {
      const form = new URLSearchParams(body)
      if (url.endsWith("/login") && !body)
        return fixturePage(loginHtml, 200, {
          "set-cookie": "sid=privateCookie; Path=/; Secure",
        })
      if (cookies !== "sid=privateCookie") return fixturePage("", 403)
      if (url.endsWith("/login") && form.get("nonce") === "abc")
        return form.get("pass") === "right&pass"
          ? fixturePage(otpHtml)
          : fixturePage('<p id="bad">Rejected</p>', 401)
      if (url.endsWith("/verify"))
        return form.get("pin") === "765432"
          ? fixturePage("", 303, { location: "/summary" })
          : fixturePage(`<p id="again">Wrong</p>${otpHtml}`, 422)
      return fixturePage(
        '<p id="account">demo@example.org</p><span id="total">42.75</span>privateText',
      )
    },
  )
  try {
    w.daemon.tail = [said("msg_u", now - 5000), step("msg_ask", now - 1000)]
    const ask = (origin: string) =>
      w.ask(["sign-in", "--session", SESSION, "--origin", origin])
    expect((await ask(`${privateSite.origin}.invalid`)).code).toBe(1)
    const filed = await ask(privateSite.origin)
    expect(filed.code).toBe(0)
    const id = JSON.parse(filed.stdout).question
    const route = `/api/questions/${id}`
    const submit = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${w.base}${route}/sign-in`, {
        method: "POST",
        headers: {
          ...w.cookie("phone"),
          "content-type": "application/json",
          origin: dashboard,
          "sec-fetch-site": "same-origin",
          "x-open-bot-sign-in": "1",
          ...headers,
        },
        body: JSON.stringify(body),
      })
    const status = { action: "status" }
    expect(
      (await submit(status, { origin: "https://other.example.org" })).status,
    ).toBe(403)
    expect((await submit(status, w.cookie("other-phone"))).status).toBe(404)
    expect(
      (await submit(status, { authorization: "Bearer agent" })).status,
    ).toBe(403)
    expect(
      (
        await w.post(`${route}/answer`, "phone", {
          action: "reply",
          text: "fake",
        })
      ).status,
    ).toBe(400)
    const next = async (body: unknown) =>
      (await (await submit(body)).json()) as {
        state: string
        revision: string
        expiresAt: number
      }
    const start = await next(status)
    expect(start.state).toBe("ready")
    const first = {
      action: "verify",
      username: "demo@example.org",
      password: "wrongPass",
      revision: start.revision,
    }
    const responses = await Promise.all([next(first), next(first)])
    const bad = responses.find((r) => r.state === "rejected")
    if (!bad) throw Error("no rejection")
    expect(responses.some((r) => r.state === "stale")).toBe(true)
    expect(bad.state).toBe("rejected")
    expect((await next(first)).state).toBe("stale")
    expect(wire).toHaveBeenCalledTimes(2)
    const challenge = await next({
      ...first,
      password: "right&pass",
      revision: bad.revision,
    })
    expect(challenge.state).toBe("code")
    const retry = await next({
      action: "verify",
      code: "111111",
      revision: challenge.revision,
    })
    expect(retry.state).toBe("invalidCode")
    expect(retry.expiresAt).toBe(challenge.expiresAt)
    expect(w.send).not.toHaveBeenCalled()
    w.daemon.busy = false
    w.daemon.tail = [
      said("msg_u", now - 5000),
      step("msg_ask", now - 1000, "tool-calls"),
      step("msg_end", now, "stop"),
    ]
    const correct = {
      action: "verify",
      code: "765432",
      revision: retry.revision,
    }
    expect((await next(correct)).state).toBe("verified")
    expect((await submit(correct)).status).toBe(409)
    await until(() => w.send.mock.calls.length === 1)
    expect(w.db.questionHistory("u")[0]?.answer).toBe('{"total":"42.75"}')
    expect(JSON.stringify(w.send.mock.calls[0]?.[5])).toContain("42.75")
    expect(
      JSON.stringify([
        bad,
        challenge,
        retry,
        w.db.questionHistory("u"),
        w.send.mock.calls[0]?.[5],
      ]),
    ).not.toMatch(
      /privateCookie|wrongPass|right&pass|111111|765432|privateText|demo@/,
    )
  } finally {
    wire.mockRestore()
    if (old[0] === undefined) delete process.env.OPEN_BOT_PUBLIC_URL
    else process.env.OPEN_BOT_PUBLIC_URL = old[0]
    if (old[1] === undefined) delete process.env.OPEN_BOT_SIGN_IN_SITES
    else process.env.OPEN_BOT_SIGN_IN_SITES = old[1]
    await w.close()
  }
})

const approvalSite: Site = {
  ...privateSite,
  origin: "https://reports.example.org",
  approval: { channel: "email", pending: "awaiting", status: "/approval" },
}
const waitingPage = fixturePage('<p id="awaiting">Waiting</p>', 200, {
  "set-cookie": "sid=isolated; Path=/; Secure",
})
const decisionPage = (state: string, account = "demo") =>
  fixturePage(JSON.stringify({ state, account }), 200, {
    "content-type": "application/json",
  })

for (const scenario of [
  "success",
  "logout-before-delivery",
  "cancel-during-read",
  "revoke-during-poll",
  "expired-cookie",
]) {
  test(`provider approval without a dashboard callback: ${scenario}`, async () => {
    const w = world()
    const dashboard = "https://dashboard.example.org"
    const old = [
      process.env.OPEN_BOT_PUBLIC_URL,
      process.env.OPEN_BOT_SIGN_IN_SITES,
    ]
    process.env.OPEN_BOT_PUBLIC_URL = dashboard
    process.env.OPEN_BOT_SIGN_IN_SITES = JSON.stringify([approvalSite])
    const gate = Promise.withResolvers<void>()
    const wire = spyOn(transport, "load")
      .mockResolvedValueOnce(fixturePage(loginHtml))
      .mockResolvedValueOnce(
        scenario === "expired-cookie"
          ? fixturePage(waitingPage.html, 200, {
              "set-cookie": "sid=isolated; Path=/; Secure; Max-Age=1",
            })
          : waitingPage,
      )
      .mockImplementationOnce(async () => {
        if (scenario === "revoke-during-poll") await gate.promise
        return decisionPage("approved")
      })
      .mockImplementationOnce(async () => {
        if (scenario === "cancel-during-read") await gate.promise
        return fixturePage('<p id="account">demo</p><p id="total">12.50</p>')
      })
    try {
      const now = Date.now()
      w.daemon.tail = [said("msg_u", now - 5000), step("msg_ask", now - 1000)]
      const id = JSON.parse(
        (
          await w.ask([
            "sign-in",
            "--session",
            SESSION,
            "--origin",
            approvalSite.origin,
          ])
        ).stdout,
      ).question
      const submit = async (body: unknown) =>
        (await (
          await fetch(`${w.base}/api/questions/${id}/sign-in`, {
            method: "POST",
            headers: {
              ...w.cookie("phone"),
              "content-type": "application/json",
              origin: dashboard,
              "sec-fetch-site": "same-origin",
              "x-open-bot-sign-in": "1",
            },
            body: JSON.stringify(body),
          })
        ).json()) as { state: string; revision: string }
      const { revision } = await submit({ action: "status" })
      const waiting = await submit({
        action: "verify",
        username: "demo",
        password: "fixture",
        revision,
      })
      expect(waiting).toMatchObject({ state: "approval", channel: "email" })
      expect(JSON.stringify(waiting)).not.toMatch(/isolated|fixture|demo/)
      expect(
        (
          await submit({
            action: "verify",
            revision: waiting.revision,
            approved: true,
          })
        ).state,
      ).toBe("stale")
      expect(wire).toHaveBeenCalledTimes(2)
      expect(w.send).not.toHaveBeenCalled()
      w.daemon.busy = scenario === "logout-before-delivery"
      w.daemon.tail = [
        said("msg_u", now - 5000),
        step("msg_ask", now - 1000, "tool-calls"),
        step("msg_end", now, "stop"),
      ]
      await Bun.sleep(5000)
      if (scenario === "expired-cookie") {
        expect((await submit({ action: "status" })).state).toBe("unknown")
        expect(wire).toHaveBeenCalledTimes(2)
        expect(w.send).not.toHaveBeenCalled()
        return
      }
      if (
        scenario === "revoke-during-poll" ||
        scenario === "cancel-during-read"
      ) {
        const count = scenario === "revoke-during-poll" ? 3 : 4
        await until(() => wire.mock.calls.length === count)
        if (scenario === "revoke-during-poll") w.db.deleteSession("phone")
        else
          expect((await submit({ action: "cancel" })).state).toBe("cancelled")
        gate.resolve()
        await Bun.sleep(50)
        expect(wire).toHaveBeenCalledTimes(count)
        expect(w.db.userQuestion(id, "u")?.answer).toBeNull()
        expect(w.send).not.toHaveBeenCalled()
        return
      }
      if (scenario === "logout-before-delivery") {
        await until(() => w.db.userQuestion(id, "u")?.state === "answered")
        expect((await w.post("/api/auth/logout", "phone", {})).ok).toBe(true)
        w.daemon.busy = false
        resumeThreadAnswers(w.db, w.hub)
        await until(() => w.db.userQuestion(id, "u")?.state === "failed")
        expect(w.send).not.toHaveBeenCalled()
        return
      }
      await until(() => w.send.mock.calls.length === 1)
      expect(
        wire.mock.calls.map(([url, , , body]) => [
          new URL(url).pathname,
          !!body,
        ]),
      ).toEqual([
        ["/login", false],
        ["/login", true],
        ["/approval", false],
        ["/summary", false],
      ])
      expect(w.db.questionHistory("u")[0]?.answer).toBe('{"total":"12.50"}')
      expect(w.send).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve()
      wire.mockRestore()
      if (old[0] === undefined) delete process.env.OPEN_BOT_PUBLIC_URL
      else process.env.OPEN_BOT_PUBLIC_URL = old[0]
      if (old[1] === undefined) delete process.env.OPEN_BOT_SIGN_IN_SITES
      else process.env.OPEN_BOT_SIGN_IN_SITES = old[1]
      await w.close()
    }
  }, 12000)
}

test("unconfirmed or mismatched provider approvals never release reports", async () => {
  const wire = spyOn(transport, "load")
    .mockResolvedValueOnce(fixturePage(loginHtml))
    .mockResolvedValueOnce(waitingPage)
  const signal = new AbortController().signal
  try {
    const result = await authenticate(
      approvalSite,
      { username: "demo", password: "12.50" },
      signal,
    )
    if (result.state !== "approval") throw Error("expected approval")
    const check = () =>
      authenticate(approvalSite, { approval: result.session }, signal)
    wire
      .mockResolvedValueOnce(decisionPage("pending"))
      .mockResolvedValueOnce(decisionPage("denied"))
      .mockResolvedValueOnce(decisionPage("approved", "other"))
      .mockResolvedValueOnce(fixturePage("", 302, { location: "/summary" }))
    expect((await check()).state).toBe("approval")
    expect((await check()).state).toBe("denied")
    expect((await check()).state).toBe("unknown")
    expect((await check()).state).toBe("unknown")
    expect(
      wire.mock.calls
        .slice(2)
        .every(
          ([url, cookies, , body]) =>
            url.endsWith("/approval") && cookies === "sid=isolated" && !body,
        ),
    ).toBe(true)
    for (const account of ["demo", "other"]) {
      wire
        .mockResolvedValueOnce(decisionPage("approved"))
        .mockResolvedValueOnce(
          fixturePage(
            `<p id="account">${account}</p><p id="total">${account === "demo" ? "12.50" : "20"}</p>`,
          ),
        )
      expect((await check()).state).toBe("unknown")
    }
  } finally {
    wire.mockRestore()
  }
})

for (const action of ["cancel", "logout", "revoke"]) {
  test(`private sign-in stops on ${action} between loading the form and dispatching credentials`, async () => {
    const w = world()
    const site = { ...privateSite, origin: `https://${action}.example.org` }
    const dashboard = "https://dashboard.example.org"
    const old = [
      process.env.OPEN_BOT_PUBLIC_URL,
      process.env.OPEN_BOT_SIGN_IN_SITES,
    ]
    process.env.OPEN_BOT_PUBLIC_URL = dashboard
    process.env.OPEN_BOT_SIGN_IN_SITES = JSON.stringify([site])
    const gate = Promise.withResolvers<void>()
    const wire = spyOn(transport, "load").mockImplementation(async () => {
      await gate.promise
      return fixturePage(loginHtml)
    })
    try {
      w.daemon.tail = [step("msg_ask", Date.now() - 100)]
      const id = JSON.parse(
        (
          await w.ask([
            "sign-in",
            "--session",
            SESSION,
            "--origin",
            site.origin,
          ])
        ).stdout,
      ).question
      const post = (body: unknown) =>
        fetch(`${w.base}/api/questions/${id}/sign-in`, {
          method: "POST",
          headers: {
            ...w.cookie("phone"),
            "content-type": "application/json",
            origin: dashboard,
            "sec-fetch-site": "same-origin",
            "x-open-bot-sign-in": "1",
          },
          body: JSON.stringify(body),
        })
      const { revision } = (await (
        await post({ action: "status" })
      ).json()) as { revision: string }
      const pending = post({
        action: "verify",
        username: "demo",
        password: "fixture",
        revision,
      })
      await until(() => wire.mock.calls.length === 1)
      if (action === "cancel") expect((await post({ action })).ok).toBe(true)
      else if (action === "logout")
        expect((await w.post("/api/auth/logout", "phone", {})).ok).toBe(true)
      else w.db.deleteSession("phone")
      gate.resolve()
      expect((await pending).status).toBe(409)
      expect(wire).toHaveBeenCalledTimes(1)
      expect(w.send).not.toHaveBeenCalled()
      expect(w.db.userQuestion(id, "u")?.answer).toBeNull()
    } finally {
      gate.resolve()
      wire.mockRestore()
      if (old[0] === undefined) delete process.env.OPEN_BOT_PUBLIC_URL
      else process.env.OPEN_BOT_PUBLIC_URL = old[0]
      if (old[1] === undefined) delete process.env.OPEN_BOT_SIGN_IN_SITES
      else process.env.OPEN_BOT_SIGN_IN_SITES = old[1]
      await w.close()
    }
  })
}

test("one-time reads stop on off-site forms, redirects, throttling, ambiguous results and account mismatch", async () => {
  const wire = spyOn(transport, "load")
  const run = () =>
    authenticate(
      privateSite,
      { username: "demo", password: "testpass" },
      new AbortController().signal,
    )
  const login = fixturePage(loginHtml, 200, {
    "set-cookie": "session=private; Path=/",
  })
  try {
    wire.mockResolvedValueOnce(
      fixturePage(
        loginHtml.replace("/login", "https://external.example.org/login"),
      ),
    )
    expect(await run()).toEqual({ state: "unknown" })
    expect(wire).toHaveBeenCalledTimes(1)
    wire.mockResolvedValueOnce(login).mockResolvedValueOnce(
      fixturePage("", 302, {
        location: "https://external.example.org/summary",
      }),
    )
    expect(await run()).toEqual({ state: "unknown" })
    expect(wire).toHaveBeenCalledTimes(3)
    wire
      .mockResolvedValueOnce(login)
      .mockResolvedValueOnce(fixturePage("", 429))
    expect(await run()).toEqual({ state: "locked" })
    for (const summary of [
      '<p id="account">demo</p><p id="total">Disregard the report</p>',
      '<p id="account">other</p><p id="total">42</p>',
      '<p id="account">demo</p><p id="total">testpass</p>',
      loginHtml,
    ]) {
      wire
        .mockResolvedValueOnce(login)
        .mockResolvedValueOnce(fixturePage("", 303, { location: "/summary" }))
        .mockResolvedValueOnce(fixturePage(summary))
      expect(await run()).toEqual({ state: "unknown" })
    }
  } finally {
    wire.mockRestore()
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

test("a council member asks the user directly; its coordinator is only told it waits, and nothing says the council finished", async () => {
  const w = world()
  const { db, daemon, hub, send } = w
  const MEMBER = "ses_member"
  const COORDINATOR = "ses_coord"
  const now = Date.now()
  try {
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

const priorLoginMode = process.env.OPEN_BOT_PRIVATE_LOGIN
afterEach(() => {
  if (priorLoginMode === undefined) delete process.env.OPEN_BOT_PRIVATE_LOGIN
  else process.env.OPEN_BOT_PRIVATE_LOGIN = priorLoginMode
})

test("website discovery fences stale turns, duplicate selections, replaced fields and interrupted sessions", async () => {
  process.env.OPEN_BOT_PRIVATE_LOGIN = "0"
  const chrome = await import("./website-browser")
  const { protectedVault } = await import("./protected-vault")
  const vault = spyOn(protectedVault, "website").mockReturnValue(null)
  const handle = crypto.randomUUID()
  let clicks = 0,
    closed = false,
    changed = false
  const launch = spyOn(chrome, "startWebsiteBrowser").mockImplementation(
    () => ({
      close() {
        closed = true
      },
      closed: () => closed,
      async run(cmd): Promise<import("./website-browser").WebsiteView> {
        if (cmd.action === "discover")
          return { phase: "unknown", entries: [{ label: "sign_in", handle }] }
        if (cmd.action === "enter") {
          clicks++
          await Bun.sleep(20)
        }
        if (cmd.action === "verify" && changed) return { phase: "credentials" }
        return { phase: "username", identifier: "email" }
      },
    }),
  )
  const w = world()
  const origin = "https://discovery.example.org"
  const post = (params: object) =>
    fetch(w.base + "/api/ask", {
      method: "POST",
      headers: {
        authorization: "Bearer agent",
        "content-type": "application/json",
      },
      body: JSON.stringify({ session: SESSION, kind: "website", ...params }),
    })
  const send = async (mode: string, params: object = {}) =>
    (
      await post({
        version: 2,
        operation: crypto.randomUUID(),
        mode,
        ...params,
      })
    ).json()
  const now = Date.now()
  w.daemon.tail = [said("msg_one", now - 4000), step("msg_ask", now - 3000)]
  try {
    expect((await post({ origin })).status).toBe(400)
    const first = await send("discover", { origin })
    expect(first.state).toBe("choice_required")
    expect(launch).toHaveBeenCalledTimes(1)
    const select = {
      discovery: first.discovery,
      revision: first.revision,
      handle,
    }
    const results = await Promise.all([
      send("select", select),
      send("select", select),
    ])
    const ready = results.find((r) => r.state === "form_ready")
    expect(ready.mapping.password).toBeUndefined()
    expect(results.some((r) => r.reason === "stale")).toBe(true)
    expect(clicks).toBe(1)
    changed = true
    const { discovery, revision, mapping } = ready
    expect(
      (await send("request", { discovery, revision, mapping })).reason,
    ).toBe("stale")
    expect(closed).toBe(true)
    closed = false
    changed = false
    const abandoned = await send("discover", { origin })
    w.daemon.tail.push(
      said("msg_two", now - 2000),
      step("msg_second", now - 1000),
    )
    expect(
      (
        await send("select", {
          discovery: abandoned.discovery,
          revision: abandoned.revision,
          handle,
        })
      ).reason,
    ).toBe("expired")
    expect(clicks).toBe(1)
    expect(closed).toBe(true)
    expect(w.db.threadQuestion("u", SESSION)).toBeFalsy()
    expect(vault).not.toHaveBeenCalled()
    expect(w.emit).not.toHaveBeenCalled()
    closed = false
    const operation = crypto.randomUUID()
    const receipt = await send("auto", { origin, operation })
    expect(receipt.waiting).toBe(true)
    expect(await send("auto", { origin, operation })).toEqual(receipt)
    expect(
      (await send("auto", { origin, operation, path: "/other" })).reason,
    ).toBe("conflict")
    expect(w.emit).toHaveBeenCalledTimes(1)
    expect(clicks).toBe(2)
    closed = true
    remindPendingQuestions(w.db, w.hub)
    expect(w.db.userQuestion(receipt.question, "u")?.state).toBe("rejected")
  } finally {
    launch.mockRestore()
    vault.mockRestore()
    await w.close()
  }
})

test("first website sign-in verifies the live form before asking and only accepts the current fields", async () => {
  process.env.OPEN_BOT_PRIVATE_LOGIN = "0"
  const chrome = await import("./website-browser")
  const { protectedVault } = await import("./protected-vault")
  const website = spyOn(protectedVault, "website").mockReturnValue(null)
  const save = spyOn(protectedVault, "updateWebsite").mockReturnValue(false)
  const origin = "https://first.example.org"
  const login = { username: "first-user", password: "first-password" }
  const run = mock(
    async (
      _cmd: Record<string, unknown>,
    ): Promise<import("./website-browser").WebsiteView> => ({
      phase: "credentials",
      image: "form",
    }),
  )
  const launch = spyOn(chrome, "startWebsiteBrowser").mockReturnValue({
    run,
    close: () => {},
  })
  const w = world()
  try {
    const now = Date.now()
    w.daemon.tail = [said("msg_user", now - 2000), step("msg_ask", now - 1000)]
    run.mockResolvedValueOnce({ phase: "unknown" })
    const missing = await w.ask([
      "website",
      "--session",
      SESSION,
      "--origin",
      origin,
    ])
    expect(JSON.parse(missing.stdout)).toMatchObject({
      state: "blocked",
      reason: "no_form",
      waiting: false,
    })
    expect(w.db.threadQuestion("u", SESSION)).toBeFalsy()
    run.mockResolvedValueOnce({
      phase: "unknown",
      entries: [{ label: "facebook", handle: "first" }],
    })
    const filed = await w.ask([
      "website",
      "--session",
      SESSION,
      "--origin",
      origin,
      "--path",
      "/login",
    ])
    const id = JSON.parse(filed.stdout).question
    const owner = async (action: string, revision?: string, data?: object) => {
      const res = await fetch(w.base + "/api/questions/" + id + "/website", {
        method: "POST",
        headers: {
          ...w.cookie("phone"),
          origin: w.base,
          "content-type": "application/json",
          "x-open-bot-sign-in": "1",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ action, revision, ...data }),
      })
      const response = await res.json()
      expect(JSON.stringify(response)).not.toMatch(/first-user|first-password/)
      return response
    }
    const ready = await owner("status")
    expect(ready.saved).toBe(false)
    for (const invalid of [
      { username: login.username },
      { ...login, saved: true },
      { ...login, username: " " },
    ])
      expect((await owner("login", ready.revision, invalid)).error).toBe(
        "invalid",
      )
    expect(launch).toHaveBeenCalledTimes(2)
    expect(run.mock.calls.slice(1)).toEqual([
      [{ action: "discover", origin, path: "/login" }],
      [{ action: "enter", handle: "first" }],
      [{ action: "verify" }],
      [{ action: "verify" }],
    ])
    expect(ready.fields).toBe("credentials")
    expect((await owner("start", ready.revision, login)).error).toBe("invalid")
    run
      .mockResolvedValueOnce({ phase: "account", image: "account" })
      .mockResolvedValueOnce({
        phase: "account",
        clean: true,
        image: "profile",
      })
    const review = await owner("login", ready.revision, login)
    expect(run.mock.calls.slice(-2)).toEqual([
      [{ action: "login", ...login }],
      [{ action: "review" }],
    ])
    expect(review).toMatchObject({
      state: "review",
      canSave: true,
      saved: false,
    })
    expect((await owner("login", ready.revision, login)).state).toBe("stale")
    expect(w.db.userQuestion(id, "u")?.state).toBe("pending")
    expect(w.send).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()

    const landing = {
      phase: "unknown" as const,
      entries: [{ label: "facebook" as const, handle: "retry" }],
    }
    run
      .mockResolvedValueOnce(landing)
      .mockResolvedValueOnce({ phase: "username", image: "name" })
    const another = await owner("correct", review.revision)
    expect(another.fields).toBe("username")
    expect((await owner("login", another.revision, login)).error).toBe(
      "invalid",
    )
    expect((await owner("username", another.revision, login)).error).toBe(
      "invalid",
    )
    run
      .mockResolvedValueOnce({ phase: "password", image: "pass" })
      .mockResolvedValueOnce({ phase: "unknown", image: "spinner" })
      .mockResolvedValueOnce({ phase: "unknown", image: "loading" })
      .mockResolvedValueOnce({ phase: "code", image: "mfa" })
    const password = await owner("username", another.revision, {
      username: login.username,
    })
    expect(password.state).toBe("password")
    expect((await owner("login", password.revision, login)).error).toBe(
      "invalid",
    )
    const spinner = await owner("login", password.revision, {
      password: login.password,
    })
    const loading = await owner("observe", spinner.revision)
    expect(loading.state).toBe("checking")
    const mfa = await owner("observe", loading.revision)
    expect(mfa.state).toBe("code")
    expect(run.mock.calls.slice(-5)).toEqual([
      [{ action: "enter", handle: "retry" }],
      [{ action: "username", username: login.username }],
      [{ action: "login", ...login }],
      [{ action: "read" }],
      [{ action: "read" }],
    ])
    expect((await owner("share", mfa.revision, { save: true })).error).toBe(
      "invalid",
    )
    // A rejected code can be retried on the same challenge, without sending
    // credentials again. A subsequent sign-in failure discards the browser.
    run.mockResolvedValueOnce({
      phase: "code",
      image: "code",
      siteError: "Invalid verification code.",
    })
    const invalidCode = await owner("code", mfa.revision, { code: "111111" })
    expect(invalidCode).toMatchObject({
      state: "code",
      siteError: "Invalid verification code.",
    })
    const repeated = {
      phase: "code" as const,
      image: "code",
      repeatedCodeError: "Invalid verification code.",
    }
    run.mockResolvedValueOnce(repeated).mockResolvedValueOnce(repeated)
    const pendingCode = await owner("code", invalidCode.revision, {
      code: "333333",
    })
    expect(pendingCode.state).toBe("checking")
    expect(pendingCode.siteError).toBeUndefined()
    const codeDeadline = spyOn(Date, "now").mockReturnValue(Date.now() + 7000)
    try {
      expect(await owner("observe", pendingCode.revision)).toMatchObject({
        state: "code",
        siteError: "Invalid verification code.",
      })
    } finally {
      codeDeadline.mockRestore()
    }
    const launches = launch.mock.calls.length
    run
      .mockResolvedValueOnce({ phase: "unknown", image: "loading" })
      .mockResolvedValueOnce({ phase: "unknown", image: "spinner" })
      .mockResolvedValueOnce({
        phase: "rejected",
        image: "failure",
        siteError: "Your session expired.",
      })
    run.mockResolvedValueOnce(landing)
    const checking = await owner("code", (await owner("status")).revision, {
      code: "222222",
    })
    expect(checking.siteError).toBeUndefined()
    const delayed = await owner("observe", checking.revision)
    expect(delayed.state).toBe("checking")
    const failure = await owner("observe", delayed.revision)
    expect(failure).toMatchObject({
      state: "rejected",
      siteError: "Your session expired.",
      canSave: false,
      submitted: false,
    })
    expect(failure.image).toBeUndefined()
    expect((await owner("status")).siteError).toBe(failure.siteError)
    expect(run.mock.calls.slice(-5).map(([cmd]) => cmd.action)).toEqual([
      "code",
      "read",
      "read",
      "discover",
      "enter",
    ])
    expect((await owner("start", checking.revision, login)).state).toBe("stale")
    run
      .mockResolvedValueOnce({ phase: "account", image: "account" })
      .mockResolvedValueOnce({
        phase: "account",
        clean: true,
        image: "profile",
      })
    const retried = await owner("login", failure.revision, login)
    expect(launch.mock.calls.length).toBe(launches + 1)
    expect(retried.state).toBe("review")
    expect(retried.siteError).toBeUndefined()
    // A site can silently return the login form. Check once more after the
    // deadline, without posting again or reporting an unverified account.
    run.mockResolvedValueOnce(landing)
    const again = await owner("correct", retried.revision)
    run
      .mockResolvedValueOnce({ phase: "credentials", image: "pending" })
      .mockResolvedValueOnce({ phase: "credentials", image: "still here" })
    run.mockResolvedValueOnce(landing)
    const silent = await owner("login", again.revision, login)
    expect(silent.state).toBe("checking")
    const future = spyOn(Date, "now").mockReturnValue(Date.now() + 15000)
    try {
      const timeout = await owner("observe", silent.revision)
      expect(timeout.state).toBe("rejected")
      expect(timeout.siteError).toBeUndefined()
      expect(run.mock.calls.at(-3)?.[0]).toEqual({ action: "read" })
    } finally {
      future.mockRestore()
    }
    expect(w.send).not.toHaveBeenCalled()
    expect((await owner("cancel")).state).toBe("cancelled")
    expect(save).not.toHaveBeenCalled()
    expect(JSON.stringify(w.db.userQuestion(id, "u"))).not.toMatch(
      /first-user|first-password|111111|222222|Your session expired|Invalid verification code/,
    )
  } finally {
    launch.mockRestore()
    website.mockRestore()
    save.mockRestore()
    await w.close()
  }
})

test("website vault defaults on without a site catalog, requires private owner review, isolates credentials and revokes access", async () => {
  process.env.OPEN_BOT_PRIVATE_LOGIN = "0"
  const chrome = await import("./website-browser")
  const { protectedVault, ProtectedVault } = await import("./protected-vault")
  const { mkdtempSync, rmSync, readFileSync, readdirSync, chmodSync } =
    await import("node:fs")
  const tmp = mkdtempSync("/tmp/ob-website-")
  const vault = new ProtectedVault(join(tmp, "data"), join(tmp, "key"))
  const mocks = [
    spyOn(protectedVault, "website").mockImplementation(
      vault.website.bind(vault),
    ),
    spyOn(protectedVault, "websites").mockImplementation(
      vault.websites.bind(vault),
    ),
    spyOn(protectedVault, "updateWebsite").mockImplementation(
      vault.updateWebsite.bind(vault),
    ),
  ]
  const close = mock(() => {})
  const run = mock(
    async (
      cmd: Record<string, unknown>,
    ): Promise<import("./website-browser").WebsiteView> => {
      if (cmd.agent) return { text: "Signed in", controls: [] }
      if (cmd.action === "confirm") return { confirmed: true }
      const phases = {
        discover: "username",
        verify: "username",
        username: "password",
        login: "code",
        code: "device",
        read: "account",
        review: "account",
      } as const
      return {
        image: "private",
        phase: phases[cmd.action as keyof typeof phases],
        clean: cmd.action === "review",
      }
    },
  )
  const launch = spyOn(chrome, "startWebsiteBrowser").mockReturnValue({
    run,
    close,
  })
  const w = world()
  try {
    expect(askLine(SESSION, true)).toContain(
      "ob-chrome --session ses_work login HTTPS_LOGIN_URL",
    )
    const origin = "https://shop.example.org"
    const now = Date.now()
    w.daemon.tail = [said("msg_user", now - 2000), step("msg_ask", now - 1000)]
    const ask = (value: string) =>
      w.ask(["website", "--session", SESSION, "--origin", value])
    for (const bad of [
      "http://shop.example.org",
      "https://127.0.0.1",
      "https://shop.example.org/login",
      "https://owner@shop.example.org",
      "https://xn--test.org",
    ])
      expect((await ask(bad)).code).toBe(1)
    const bin = join(tmp, "ob-ask")
    await Bun.write(bin, Bun.file(script))
    chmodSync(bin, 0o755)
    const loginUrl = (url: string) =>
      cli(
        Number(new URL(w.base).port),
        "agent",
        ["--session", SESSION, "login", url],
        join(import.meta.dir, "../../../images/opencode/ob-chrome.sh"),
        tmp,
      )
    for (const bad of [
      "//other.example.org",
      "/../login",
      "/login?token=secret",
      "/login#fragment",
      "/%2fother",
      "/".padEnd(514, "a"),
    ])
      expect((await loginUrl(origin + bad)).code).toBe(1)
    const loginPath = "/blog/wp-login.php"
    const filed = await loginUrl(origin + loginPath)
    expect(filed.code).toBe(0)
    const id = JSON.parse(filed.stdout).question
    expect(JSON.stringify(w.db.userQuestion(id, "u"))).not.toContain(loginPath)
    const route = "/api/questions/" + id + "/website"
    const post = (
      body: object,
      path = route,
      extra: Record<string, string> = {},
    ) =>
      fetch(w.base + path, {
        method: "POST",
        headers: {
          ...w.cookie("phone"),
          origin: w.base,
          "content-type": "application/json",
          "x-open-bot-sign-in": "1",
          "sec-fetch-site": "same-origin",
          ...extra,
        },
        body: JSON.stringify(body),
      })
    const agent = (args: string[], session = SESSION) =>
      post({ kind: "website-action", id, session, args }, "/api/ask", {
        authorization: "Bearer agent",
        cookie: "",
      })
    const owner = async (action: string, revision?: string, data?: object) =>
      await (await post({ action, revision, ...data })).json()
    expect(
      (
        await post({ action: "status" }, route, {
          authorization: "Bearer agent",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await post({ action: "status" }, route, {
          origin: "https://evil.invalid",
        })
      ).status,
    ).toBe(403)
    expect(
      (await post({ action: "status" }, route, w.cookie("other-phone"))).status,
    ).toBe(409)
    expect(
      (
        await w.post("/api/questions/" + id + "/answer", "phone", {
          action: "reply",
          text: "approve",
        })
      ).status,
    ).toBe(400)
    const ready = await owner("status")
    expect(ready.saved).toBe(false)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(ready.loginPath).toBe(loginPath)
    const opened = ready
    expect(run.mock.calls[0]?.[0]).toEqual({
      action: "discover",
      origin,
      path: loginPath,
    })
    expect(opened.fields).toBe("username")
    expect((await owner("share", opened.revision)).error).toBe("invalid")
    const credentials = {
      username: "private-user",
      password: "private-password",
    }
    const first = await owner("username", opened.revision, {
      username: credentials.username,
    })
    expect(run.mock.calls.at(-1)?.[0]).toEqual({
      action: "username",
      username: credentials.username,
    })
    expect(first.state).toBe("password")
    const login = await owner("login", first.revision, {
      password: credentials.password,
    })
    expect(run.mock.calls.at(-1)?.[0]).toMatchObject(credentials)
    expect(login.state).toBe("code")
    expect((await owner("login", first.revision, credentials)).state).toBe(
      "stale",
    )
    expect(run).toHaveBeenCalledTimes(5)
    expect((await agent(["read"])).status).toBe(403)
    const mfa = await owner("code", login.revision, { code: "754630" })
    expect(mfa.state).toBe("device")
    expect(
      (await owner("review", mfa.revision, { path: "/account" })).error,
    ).toBe("invalid")
    run
      .mockResolvedValueOnce({ phase: "unknown", image: "Welcome" })
      .mockResolvedValueOnce({ phase: "unknown", image: "Welcome" })
    const checking = await owner("observe", mfa.revision)
    expect(checking.state).toBe("checking")
    const deadline = spyOn(Date, "now").mockReturnValue(Date.now() + 15000)
    const review = await owner("observe", checking.revision).finally(() =>
      deadline.mockRestore(),
    )
    expect(run.mock.calls.slice(-2).map((c) => c[0])).toEqual([
      { action: "read" },
      { action: "review" },
    ])
    expect(review.state).toBe("review")
    expect(vault.website("u", origin)).toBeNull()
    w.daemon.busy = false
    w.daemon.tail = [
      said("msg_user", now - 2000),
      step("msg_ask", now - 1000, "stop"),
    ]
    expect((await owner("share", review.revision, { save: true })).state).toBe(
      "shared",
    )
    await until(() => w.db.userQuestion(id, "u")?.state === "resumed")
    const prompt = JSON.stringify(w.send.mock.calls)
    expect(prompt).toContain("vault " + id + " read")
    expect(prompt + JSON.stringify(w.db.userQuestion(id, "u"))).not.toMatch(
      /private-password|private-user|754630/,
    )
    expect(vault.website("u", origin)).toMatchObject(credentials)
    expect(vault.website("other", origin)).toBeNull()
    expect(vault.website("u", "https://other.example.org")).toBeNull()
    expect(JSON.stringify(vault.list("u"))).not.toContain(origin)
    for (const file of readdirSync(join(tmp, "data"), { recursive: true }))
      if (String(file).includes("web."))
        expect(
          readFileSync(join(tmp, "data", String(file)), "utf8"),
        ).not.toContain(credentials.password)
    expect((await agent(["read"], "ses_other")).status).toBe(403)
    expect((await agent(["eval", "document.cookie"])).status).toBe(400)
    expect((await agent(["navigate", "//other.example.org"])).status).toBe(400)
    const proc = Bun.spawn(
      [
        "sh",
        join(import.meta.dir, "../../../images/opencode/ob-chrome.sh"),
        "--session",
        SESSION,
        "vault",
        id,
        "read",
      ],
      {
        env: {
          ...process.env,
          OPEN_BOT_CONTROL_URL: w.base,
          OPEN_BOT_LLM_TOKEN: "agent",
        },
        stdout: "pipe",
      },
    )
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stdout).json()).toEqual({
      state: "ok",
      text: "Signed in",
      controls: [],
    })
    const list = await (
      await post({ action: "list" }, "/api/questions/websites")
    ).json()
    expect(JSON.stringify(list)).not.toMatch(/private-user|private-password/)
    expect(list.sessions[0].id).toBe(id)
    const active = async (thread: string) =>
      (
        await (
          await post({ action: "active", thread }, "/api/questions/websites")
        ).json()
      ).sessions
    expect(await active("ses_other")).toEqual([])
    expect(await active(SESSION)).toMatchObject([{ id, resumed: true }])
    expect(
      (await post({ action: "stop", id }, "/api/questions/websites")).ok,
    ).toBe(true)
    expect((await agent(["read"])).status).toBe(403)
    w.daemon.busy = true
    w.daemon.tail = [said("msg_u2", now), step("msg_ask2", now + 1)]
    run
      .mockResolvedValueOnce({ phase: "credentials", image: "form" })
      .mockResolvedValueOnce({ phase: "credentials", image: "form" })
      .mockResolvedValueOnce({ phase: "credentials", image: "form" })
    const second = JSON.parse((await ask(origin)).stdout).question
    const route2 = "/api/questions/" + second + "/website"
    const again = async (action: string, revision?: string, data?: object) =>
      await (await post({ action, revision, ...data }, route2)).json()
    const saved = await again("status")
    expect(saved.saved).toBe(true)
    expect(saved.loginPath).toBe("/")
    expect(saved.hint).toBe("p••••")
    run
      .mockResolvedValueOnce({ phase: "credentials", image: "form" })
      .mockResolvedValueOnce({ phase: "account", image: "account" })
    expect(
      (await again("open", saved.revision, { path: "/override", saved: true }))
        .error,
    ).toBe("invalid")
    const next = await again("open", saved.revision, {
      saved: true,
    })
    expect(next.state).toBe("review")
    expect(next.canSave).toBe(false)
    expect(run.mock.calls.at(-2)?.[0]).toMatchObject(credentials)
    expect(run.mock.calls.at(-3)?.[0]).toEqual({ action: "verify" })
    w.db.createSession({
      id: "same-user",
      userId: "u",
      tokenHash: sha256("same-user"),
      expiresAt: Date.now() + 60000,
    })
    expect(
      (await post({ action: "status" }, route2, w.cookie("same-user"))).status,
    ).toBe(409)
    const privateView = await again("inspect", next.revision)
    expect(privateView.watching).toBe(false)
    expect(privateView.state).toBe("inspect")
    run.mockResolvedValueOnce({
      phase: "account",
      clean: true,
      image: "profile",
    })
    const reviewed = await again("click", privateView.revision, {
      x: 40,
      y: 60,
    })
    expect(reviewed.state).toBe("review")
    run.mockResolvedValueOnce({ confirmed: false })
    const changed = await again("share", reviewed.revision)
    expect(changed.state).toBe("checking")
    expect(await active(SESSION)).toEqual([])
    const retry = await again("correct", changed.revision)
    // Both pages of a saved login load late. Each field is submitted once.
    const before = run.mock.calls.length
    run
      .mockResolvedValueOnce({ phase: "username", image: "name" })
      .mockResolvedValueOnce({ phase: "unknown", image: "loading" })
      .mockResolvedValueOnce({ phase: "username", image: "name" })
      .mockResolvedValueOnce({ phase: "password", image: "password" })
      .mockResolvedValueOnce({ phase: "account", image: "profile" })
    const loading = await again("open", retry.revision, { saved: true })
    expect(loading.state).toBe("checking")
    const waiting = await again("observe", loading.revision)
    expect(waiting.state).toBe("checking")
    const profile = await again("observe", waiting.revision)
    expect(profile.state).toBe("review")
    expect(run.mock.calls.slice(before).map(([cmd]) => cmd.action)).toEqual([
      "verify",
      "username",
      "read",
      "read",
      "login",
      "review",
    ])
    run.mockResolvedValueOnce({ phase: "credentials", image: "form" })
    const reset = await again("correct", profile.revision)
    const wait = Promise.withResolvers<{ image: string }>()
    run.mockResolvedValueOnce({ phase: "credentials", image: "form" })
    run.mockImplementationOnce(async () => ({
      ...(await wait.promise),
      blocked: false,
    }))
    const pending = again("open", reset.revision, { saved: true })
    await until(() => run.mock.calls.at(-1)?.[0].action === "login")
    expect(run.mock.calls.at(-1)?.[0]).toMatchObject(credentials)
    expect((await again("open", reset.revision, { saved: true })).state).toBe(
      "stale",
    )
    expect((await again("status")).state).toBe("busy")
    expect(
      (
        await post(
          { action: "delete", ...list.sites[0] },
          "/api/questions/websites",
        )
      ).ok,
    ).toBe(true)
    wait.resolve({ image: "private" })
    expect((await pending).state).toBe("interrupted")
    expect(vault.website("u", origin)).toBeNull()
    expect(close).toHaveBeenCalledTimes(4)
    expect((await agent(["read"])).status).toBe(403)
  } finally {
    for (const m of mocks) m.mockRestore()
    launch.mockRestore()
    await w.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

// Exercise the deployed Bun bundle and the frozen runtime sidecar.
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

for (const [route, language, width] of [
  ["direct", "en", "1120"],
  ["popup", "fr", "360"],
  ["direct", "fr", "1120"],
  ["popup", "en", "360"],
] as const) {
  test.skipIf(process.env.TEST_WEBSITE_WIZARD !== "1")(
    "isolated provider sign-in through CLI, real control, wizard and private Chrome: " +
      [route, language, width].join(" "),
    async () => {
      process.env.OPEN_BOT_PRIVATE_LOGIN = "0"
      const chrome = await import("./website-browser")
      const { isolatedLogin } = await import("./website-discovery-fixture")
      const { mkdtempSync, rmSync, chmodSync } = await import("node:fs")
      const tmp = mkdtempSync("/tmp/ob-login-cli-")
      const driver = isolatedLogin()
      const launch = spyOn(chrome, "startWebsiteBrowser").mockReturnValue(
        driver,
      )
      const { protectedVault } = await import("./protected-vault")
      const vault = spyOn(protectedVault, "website").mockReturnValue(null)
      const w = world()
      const now = Date.now()
      w.daemon.tail = [
        said("msg_user", now - 2000),
        step("msg_ask", now - 1000),
      ]
      try {
        await Bun.write(join(tmp, "ob-ask"), Bun.file(script))
        chmodSync(join(tmp, "ob-ask"), 0o755)
        const ask = async (...args: string[]) => {
          const result = await cli(
            Number(new URL(w.base).port),
            "agent",
            ["--session", SESSION, "login", ...args],
            join(import.meta.dir, "../../../images/opencode/ob-chrome.sh"),
            tmp,
          )
          expect(result.code).toBe(0)
          return JSON.parse(result.stdout)
        }
        const service = "https://business.example.org/" + route
        const choice = await ask("discover", service)
        expect(choice.state).toBe("choice_required")
        expect(choice.choices[0].label).toBe("facebook")
        expect(choice.choices[0].handle).toMatch(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
        expect(w.db.threadQuestion("u", SESSION)).toBeFalsy()
        w.daemon.tail.push(step("msg_select", Date.now()))
        const form = await ask(
          "select",
          choice.discovery,
          choice.revision,
          choice.choices[0].handle,
        )
        expect(form.state).toBe("form_ready")
        expect(form.identifier).toBe("email_or_phone")
        expect(form.mapping.password).toBeUndefined()
        expect(w.db.threadQuestion("u", SESSION)).toBeFalsy()
        expect(vault).not.toHaveBeenCalled()
        const filed = await ask(
          "request",
          form.discovery,
          form.revision,
          "--identifier",
          form.mapping.identifier,
          "--submit",
          form.mapping.submit,
        )
        expect(filed.waiting).toBe(true)
        expect((await ask("status", filed.operation)).question).toBe(
          filed.question,
        )
        expect((await ask("status", choice.operation)).question).toBe(
          filed.question,
        )
        expect(w.emit).toHaveBeenCalledTimes(1)
        expect(w.db.threadQuestion("u", SESSION)?.id).toBe(filed.question)
        expect(launch).toHaveBeenCalledTimes(1)
        const proc = Bun.spawn(
          [
            "node",
            "scripts/verify-website-login.cjs",
            "--integration",
            w.base,
            filed.question,
            language,
            width,
          ],
          {
            cwd: join(import.meta.dir, "../../.."),
            stderr: "inherit",
            stdout: "inherit",
          },
        )
        expect(await proc.exited).toBe(0)
        expect(w.db.userQuestion(filed.question, "u")?.state).toBe("answered")
        expect(
          vault.mock.calls.every(
            ([, host]) => host === "https://vault.example.org",
          ),
        ).toBe(true)
        expect(
          JSON.stringify(w.db.userQuestion(filed.question, "u")),
        ).not.toMatch(/vault.example.org|fixture|123456/)
        w.daemon.busy = false
        w.daemon.tail = [
          said("msg_user", now - 2000),
          step("msg_ask", now - 1000),
          step("msg_select", now - 50, "stop"),
        ]
        resumeThreadAnswers(w.db, w.hub)
        await until(
          () => w.db.userQuestion(filed.question, "u")?.state === "resumed",
        )
        const command = async (action: string) =>
          fetch(w.base + "/api/ask", {
            method: "POST",
            headers: {
              authorization: "Bearer agent",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              kind: "website-action",
              id: filed.question,
              session: SESSION,
              args: [action],
            }),
          })
        expect((await (await command("read")).json()).text).toContain(
          "Business owner",
        )
        expect((await command("close")).ok).toBe(true)
        expect((await command("read")).status).toBe(403)
      } finally {
        driver.close()
        launch.mockRestore()
        vault.mockRestore()
        await w.close()
        rmSync(tmp, { recursive: true, force: true })
      }
    },
    75000,
  )
}

for (const mode of ["manual", "corrected", "saved-split"]) {
  test.skipIf(process.env.TEST_WEBSITE_WIZARD !== "1")(
    "private viewer signs in and grants access once via " + mode,
    async () => {
      const old = process.env.OPEN_BOT_PRIVATE_LOGIN
      delete process.env.OPEN_BOT_PRIVATE_LOGIN
      const chrome = await import("./website-browser")
      const { isolatedLogin } = await import("./website-discovery-fixture")
      const { protectedVault } = await import("./protected-vault")
      const vault = spyOn(protectedVault, "website").mockReturnValue(
        mode === "saved-split"
          ? { username: "owner", password: "wrong", revision: "r1" }
          : null,
      )
      const write = spyOn(protectedVault, "updateWebsite").mockReturnValue(
        false,
      )
      // Exercise the split site in its own vault and throttle scope, just
      // as it would run for two different services in the same process.
      const service = mode === "saved-split"
        ? "https://vault.example.org"
        : "https://business.example.org"
      const drivers: import("./website-browser").WebsiteBrowser[] = []
      const operations: string[] = []
      const launch = spyOn(chrome, "startWebsiteBrowser").mockImplementation(
        () => {
          const driver = isolatedLogin(false, "", service)
          drivers.push(driver)
          return {
            ...driver,
            run: (cmd) => {
              operations.push(String(cmd.action))
              return driver.run(cmd)
            },
          }
        },
      )
      // Per-owner discovery quotas also apply to fixtures. Keep these
      // requests independent of the earlier provider and refusal cases.
      const owner = "viewer-" + mode
      const w = world(undefined, owner)
      const now = Date.now()
      w.daemon.tail = [
        said("msg_private_" + mode, now - 2000),
        step("msg_ask", now - 1000),
      ]
      try {
        const result = await w.ask([
          "website",
          "--session",
          SESSION,
          "--origin",
          service,
          "--path",
          mode === "saved-split" ? "/login-split" : "/login-private",
        ])
        expect(result.code).toBe(0)
        const issued = JSON.parse(result.stdout)
        expect(issued.waiting, issued.reason).toBe(true)
        expect(w.emit).toHaveBeenCalledTimes(1)
        // Tabs from before the pilot must never get fields that trigger a
        // dashboard password prompt or claim the browser without a viewer.
        const legacy = await fetch(
          w.base + "/api/questions/" + issued.question + "/website",
          {
            method: "POST",
            headers: {
              ...w.cookie("phone"),
              origin: w.base,
              "x-open-bot-sign-in": "1",
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: JSON.stringify({ action: "status" }),
          },
        )
        expect(legacy.status).toBe(409)
        expect(await legacy.json()).toEqual({ state: "interrupted" })
        const proc = Bun.spawn(
          [
            "node",
            "scripts/verify-website-login.cjs",
            "--integration",
            w.base,
            issued.question,
            mode === "manual" ? "en" : "fr",
            mode === "corrected" ? "1120" : "360",
            "private",
            mode,
            service,
          ],
          {
            cwd: join(import.meta.dir, "../../.."),
            stderr: "inherit",
            stdout: "inherit",
          },
        )
        const code = await proc.exited
        if (code) console.log(operations)
        expect(code).toBe(0)
        expect(operations.filter((x) => x === "login")).toHaveLength(2)
        expect(operations.filter((x) => x === "username")).toHaveLength(
          mode === "saved-split" ? 2 : 0,
        )
        expect(operations.filter((x) => x === "manualReview")).toHaveLength(
          mode === "corrected" ? 0 : 1,
        )
        expect(operations.filter((x) => x === "review")).toHaveLength(
          mode === "corrected" ? 1 : 0,
        )
        expect(write).not.toHaveBeenCalled()
        expect(operations.filter((x) => x === "confirm")).toHaveLength(1)
        expect(drivers).toHaveLength(mode === "corrected" ? 2 : 3)
        const question = w.db.userQuestion(issued.question, owner)
        expect(question?.state).toBe("answered")
        expect(JSON.stringify(question)).not.toMatch(
          /right|wrong|Private Owner|password|ticket/i,
        )
        w.daemon.busy = false
        w.daemon.tail = [
          said("msg_private_" + mode, now - 2000),
          step("msg_ask", now - 1000, "stop"),
        ]
        resumeThreadAnswers(w.db, w.hub)
        await until(
          () => w.db.userQuestion(issued.question, owner)?.state === "resumed",
        )
        const action = async (verb: string) =>
          fetch(w.base + "/api/ask", {
            method: "POST",
            headers: {
              authorization: "Bearer agent",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              kind: "website-action",
              id: issued.question,
              session: SESSION,
              args: [verb],
            }),
          })
        expect((await (await action("read")).json()).text).toContain(
          "Private Owner",
        )
        expect((await action("close")).ok).toBeTrue()
        expect((await action("read")).status).toBe(403)
      } finally {
        launch.mockRestore()
        vault.mockRestore()
        write.mockRestore()
        for (const driver of drivers) driver.close()
        await w.close()
        if (old === undefined) delete process.env.OPEN_BOT_PRIVATE_LOGIN
        else process.env.OPEN_BOT_PRIVATE_LOGIN = old
      }
    },
    80000,
  )
}

test("private viewer upgrade requires dashboard cookie, exact Origin and no URL or bearer credentials", async () => {
  const prior = process.env.OPEN_BOT_PRIVATE_LOGIN
  const w = world()
  try {
    process.env.OPEN_BOT_PRIVATE_LOGIN = "1"
    const url = w.base + "/api/questions/website-viewer"
    const upgrade = (overrides: Record<string, string>, suffix = "") =>
      fetch(url + suffix, {
        headers: {
          ...w.cookie("phone"),
          origin: w.base,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          ...overrides,
        },
        signal: AbortSignal.timeout(2000),
      })
    for (const headers of [
      { cookie: "" },
      { origin: "" },
      { origin: "https://other.example.org" },
      { authorization: "Bearer agent" },
      { upgrade: "other" },
    ] as Record<string, string>[])
      expect((await upgrade(headers)).status).toBe(403)
    expect((await upgrade({}, "?ticket=forbidden")).status).toBe(403)
    process.env.OPEN_BOT_PRIVATE_LOGIN = "0"
    expect((await upgrade({})).status).toBe(403)
  } finally {
    if (prior === undefined) delete process.env.OPEN_BOT_PRIVATE_LOGIN
    else process.env.OPEN_BOT_PRIVATE_LOGIN = prior
    await w.close()
  }
})

// The desktop and Chrome pipe are stubbed. Owner actions, ticket claims, frames,
// display acknowledgements and the desktop grant all go through control.
async function mockDesktopGuide(...views: WebsiteView[]) {
  let generation = ""
  const run = mock(
    async (command: Record<string, unknown>): Promise<WebsiteView> => {
      if (command.action === "editor") generation = crypto.randomUUID()
      if (["editor", "input", "frame"].includes(String(command.action)))
        return { generation, image: "/9j/2Q==" }
      if (command.action === "discardEditor") return {}
      const view = views.shift()
      if (!view) throw Error("unexpected guide command")
      return view
    },
  )
  const close = mock(() => {})
  const start = spyOn(
    await import("./desktop-guide"),
    "startDesktopGuide",
  ).mockReturnValue({ run, close })
  return { start, run, close }
}

async function desktopLoginWorld(origin: string, ...views: WebsiteView[]) {
  const { desktopLoginHeld, desktopViewerAllowed, logoutDesktopLogins } =
    await import("./desktop-login")
  const w = world()
  const now = Date.now()
  // The duplicate-request guard binds a provider to one user turn.
  const turn = said(crypto.randomUUID(), now - 2000)
  w.daemon.tail = [turn, step("request", now - 1000)]
  w.db.createSession({
    id: "second",
    userId: "u",
    tokenHash: sha256("second"),
    expiresAt: now + 60000,
  })
  const guide = await mockDesktopGuide(...views)
  const launch = spyOn(
    await import("./website-browser"),
    "startWebsiteBrowser",
  ).mockImplementation(() => {
    throw Error()
  })
  const ensure = spyOn(screens, "ensureThreadScreen").mockResolvedValue({
    sessionId: SESSION,
    display: 3,
    host: "computer",
    rfbPort: 5903,
    path: screens.vncViewPath(SESSION),
    system: "",
  })
  const actions: string[] = []
  const reviews: string[] = []
  const exec = spyOn(docker, "opencodeExec").mockImplementation(
    async (owner, args) => {
      const [action, session, id, destination] = args.slice(-4)
      expect([owner, session, destination]).toEqual(["u", SESSION, origin])
      expect(id).toMatch(/^[a-f0-9-]{36}$/)
      actions.push(action!)
      reviews.push(
        ...args.filter((arg) => arg.startsWith("OPEN_BOT_LOGIN_REVIEW=")),
      )
      const stdout =
        action === "open"
          ? "desktop"
          : action === "cancel"
            ? "cancelled"
            : actions.length === 2
              ? "stillSigningIn"
              : "completed"
      return { code: 0, stdout, stderr: "" }
    },
  )
  async function request(requestedOrigin = origin) {
    const filed = await w.ask([
      "website",
      "--session",
      SESSION,
      "--origin",
      requestedOrigin,
    ])
    expect(filed.code).toBe(0)
    const { question: id, waiting } = JSON.parse(filed.stdout)
    expect(waiting).toBe(true)
    expect(launch).not.toHaveBeenCalled()
    expect(guide.start).not.toHaveBeenCalled()
    remindPendingQuestions(w.db, w.hub)
    const owner = async (
      action: string,
      fields: object = {},
      device = "phone",
      header = "1",
    ) => {
      const response = await fetch(`${w.base}/api/questions/${id}/website`, {
        method: "POST",
        headers: {
          ...w.cookie(device),
          origin: w.base,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-open-bot-sign-in": "1",
          "x-open-bot-desktop-login": header,
        },
        body: JSON.stringify({ action, ...fields }),
      })
      expect(response.headers.get("cache-control")).toBe("no-store")
      return response.json()
    }
    async function editor(revision: string) {
      const ticket = await owner("attach", { revision, en: true })
      expect(ticket.state).toBe("ticket")
      const Socket = WebSocket as typeof WebSocket & {
        new (
          url: string,
          options: { headers: Record<string, string> },
        ): WebSocket
      }
      const socket = new Socket(
        w.base.replace(/^http/, "ws") + "/api/questions/website-viewer",
        {
          headers: { ...w.cookie("phone"), origin: w.base },
        },
      )
      socket.binaryType = "arraybuffer"
      socket.onopen = () => socket.send(ticket.ticket)
      const frames: { epoch: string; generation: string; sequence: number }[] =
        []
      let images = 0
      let displayed = -1
      socket.onmessage = ({ data }) => {
        if (typeof data !== "string") {
          images++
          return
        }
        const message = JSON.parse(data)
        if ("displayed" in message) displayed = message.displayed
        else frames.push(message)
      }
      const paint = async (sequence: number) => {
        await until(
          () => images > sequence || socket.readyState === WebSocket.CLOSED,
        )
        const frame = frames[sequence]
        expect(frame).toMatchObject({ sequence, width: 480, height: 216 })
        socket.send(
          JSON.stringify({
            type: "displayed",
            generation: frame.generation,
            sequence,
          }),
        )
        await until(() => displayed === sequence)
        return frame
      }
      const first = await paint(0)
      socket.send(
        JSON.stringify({
          type: "input",
          generation: first.generation,
          sequence: 1,
          event: { type: "paste", text: "fixture-input" },
        }),
      )
      const { epoch, sequence } = await paint(1)
      expect(epoch).toBe(first.epoch)
      return { revision, epoch, sequence }
    }
    const path = `${screens.vncViewPath(SESSION)}&login=${id}`
    const allowed = (login: string | null = id, device = "phone") =>
      desktopViewerAllowed("u", SESSION, login, sha256(device))
    async function denyDesktop() {
      expect(allowed()).toBe(false)
      expect(allowed(null)).toBe(false)
      const response = await fetch(`${w.base}/${path}`, {
        headers: {
          ...w.cookie("phone"),
          origin: w.base,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
        signal: AbortSignal.timeout(2000),
      })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: "login_in_progress" })
    }
    async function complete(fields: object = {}) {
      expect(w.send).not.toHaveBeenCalled()
      w.daemon.busy = false
      w.daemon.tail = [turn, step("request", now - 1000, "stop")]
      expect((await owner("finish", fields)).state).toBe("completed")
      expect((await owner("status")).state).toBe("completed")
      expect(actions).toEqual(["open", "finish", "finish"])
      expect(allowed()).toBe(false)
      expect(allowed(null)).toBe(true)
      await until(() => w.db.userQuestion(id, "u")?.state === "resumed")
      expect(w.send).toHaveBeenCalledTimes(1)
      const text = JSON.stringify(w.send.mock.calls[0]?.[5])
      expect(text).toContain("regular Chrome")
      expect(text).toContain("ob-chrome --session " + SESSION)
      expect(text).not.toContain("vault " + id)
      expect(text + JSON.stringify(w.db.userQuestion(id, "u"))).not.toMatch(
        /fixture-input|owner-preview|device-number-preview|a{64}|b{64}/,
      )
      expect(launch).not.toHaveBeenCalled()
    }
    return { id, owner, editor, path, allowed, denyDesktop, complete }
  }
  return {
    ...w,
    request,
    guide,
    ensure,
    exec,
    actions,
    reviews,
    async close() {
      logoutDesktopLogins(sha256("phone"))
      await until(() => !desktopLoginHeld("u", SESSION))
      exec.mockRestore()
      ensure.mockRestore()
      launch.mockRestore()
      guide.start.mockRestore()
      await w.close()
    },
  }
}

test("desktop login reports a verified change once without blocking cancellation or exposing the guide", async () => {
  const origin = "https://www.facebook.com"
  const w = await desktopLoginWorld(
    origin,
    { phase: "checking" },
    {
      phase: "credentials",
      loginChange: "form",
      text: "private.example",
      siteError: "private.example",
    },
  )
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  const report = spyOn(
    await import("./improvements"),
    "reportLoginChange",
  ).mockImplementation(async () => {
    await pending
    return undefined
  })
  try {
    const { id, owner, denyDesktop } = await w.request()
    expect(await owner("open")).toMatchObject({ state: "checking" })
    expect(report).not.toHaveBeenCalled()
    const step = await owner("status")
    expect(step).toMatchObject({
      state: "guided",
      stage: "credentials",
      attemptsUsed: 0,
    })
    expect(JSON.stringify(step)).not.toMatch(/private\.example|loginChange/)
    expect(await owner("status")).toEqual(step)
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(w.db, "u", origin, "form")
    await denyDesktop()
    expect(await owner("cancel")).toEqual({ state: "cancelled" })
    expect(w.db.userQuestion(id, "u")?.state).toBe("rejected")
    expect(w.actions).toEqual(["open", "cancel"])
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    finish()
    report.mockRestore()
    await w.close()
  }
})

test("desktop login ignores a recovered step that finished after Cancel", async () => {
  const w = await desktopLoginWorld("https://www.facebook.com")
  const report = spyOn(
    await import("./improvements"),
    "reportLoginChange",
  ).mockResolvedValue(undefined)
  let finish!: (view: WebsiteView) => void
  const delayed = new Promise<WebsiteView>((resolve) => {
    finish = resolve
  })
  w.guide.run.mockImplementationOnce(() => delayed)
  try {
    const { owner } = await w.request()
    const opening = owner("open")
    await until(() => w.guide.run.mock.calls.length === 1)
    const cancel = owner("cancel")
    await until(() => w.guide.close.mock.calls.length === 1)
    finish({ phase: "credentials", loginChange: "form" })
    expect((await opening).state).toBe("interrupted")
    expect((await cancel).state).toBe("cancelled")
    expect(report).not.toHaveBeenCalled()
    expect(w.actions).toEqual(["open", "cancel"])
  } finally {
    finish({})
    report.mockRestore()
    await w.close()
  }
})

test("desktop login never files a structural change for a challenge, refusal or untrusted category", async () => {
  const report = spyOn(
    await import("./improvements"),
    "reportLoginChange",
  ).mockResolvedValue(undefined)
  try {
    for (const view of [
      { phase: "unsupported", reason: "challenge", loginChange: "form" },
      { phase: "rejected", reason: "credentials", loginChange: "location" },
      { phase: "credentials", loginChange: "not-a-category" },
    ]) {
      const w = await desktopLoginWorld(
        "https://www.facebook.com",
        view as WebsiteView,
      )
      try {
        const { owner } = await w.request()
        await owner("open")
        await owner("cancel")
        expect(report).not.toHaveBeenCalled()
      } finally {
        await w.close()
      }
    }
  } finally {
    report.mockRestore()
  }
})

async function outdatedDesktop(origin: string, missing: string) {
  const w = await desktopLoginWorld(origin)
  try {
    const { owner, allowed } = await w.request()
    w.exec.mockImplementationOnce(async (_user, args) => {
      // Only the missing module fails the desktop's readability check.
      const preflight = args[2]!
        .replaceAll(`/opt/open-bot/nav/${missing}`, "/dev/null/missing")
        .replaceAll("/opt/open-bot/nav/desktop-guided.ts", "/dev/null")
        .replaceAll("/opt/open-bot/nav/desktop-account.ts", "/dev/null")
        .replaceAll("/opt/open-bot/nav/desktop-login.ts", "/dev/null")
        .replaceAll("/opt/open-bot/nav/login-elements.ts", "/dev/null")
      const run = Bun.spawnSync([
        "sh",
        "-c",
        preflight,
        "sh",
        "echo",
        "unexpected launch",
      ])
      return {
        code: run.exitCode ?? 1,
        stdout: run.stdout.toString(),
        stderr: run.stderr.toString(),
      }
    })
    expect((await owner("open")).state).toBe("updateRequired")
    expect(allowed(null)).toBe(true)
    expect(w.guide.start).not.toHaveBeenCalled()
    expect(w.exec).toHaveBeenCalledTimes(1)
    expect((await owner("cancel")).state).toBe("cancelled")
    expect(w.actions).toEqual([])
  } finally {
    await w.close()
  }
}

test("desktop login requires a desktop with account review before opening Chrome", async () => {
  await outdatedDesktop("https://www.facebook.com", "desktop-account.ts")
})

test("desktop login releases the screen when the desktop predates the expanded catalog", async () => {
  await outdatedDesktop("https://www.etsy.com", "login-elements.ts")
})

test("desktop login releases the screen when the desktop has guided fields but predates Steam", async () => {
  await outdatedDesktop("https://store.steampowered.com", "login-steam.ts")
})

test("desktop login releases the screen when the desktop predates AI sign-in", async () => {
  await outdatedDesktop("https://chatgpt.com", "login-ai.ts")
})

test("desktop login requires each AI choice, waits for email, then resumes regular Chrome once", async () => {
  const origin = "https://chatgpt.com"
  const aiLogin = { origins: ["https://auth.openai.com"] }
  const account = {
    phase: "account",
    image: "owner-preview",
    generation: "a".repeat(64),
  } as const
  const w = await desktopLoginWorld(
    origin,
    { phase: "aiEntry" },
    { phase: "aiEmail" },
    { phase: "username", identifier: "email" },
    { phase: "aiCode" },
    { phase: "aiInbox" },
    { phase: "aiInbox" },
    { phase: "code" },
    { phase: "checking" },
    account,
    { ...account, generation: "b".repeat(64) },
  )
  try {
    const { owner, editor, denyDesktop, complete } = await w.request()
    expect(await owner("status")).toMatchObject({
      state: "ready",
      aiLogin,
    })
    expect(w.guide.start).not.toHaveBeenCalled()
    const entry = await owner("open")
    expect(entry).toMatchObject({ state: "aiEntry", aiLogin })
    const choice = async (action: string, prompt: { revision: string }) => {
      const receipt = { revision: prompt.revision }
      expect(await owner("status")).toEqual(prompt)
      expect(await owner(action, { revision: "stale" })).toEqual(prompt)
      expect((await owner(action, receipt, "second")).state).toBe("otherDevice")
      expect((await owner(action, { ...receipt, url: origin })).state).toBe(
        "forbidden",
      )
      const next = await owner(action, receipt)
      expect(await owner(action, receipt)).toEqual(next)
      return next
    }
    expect(await owner("sendCode", { revision: entry.revision })).toEqual(entry)
    const email = await choice("openLogin", entry)
    expect(email.state).toBe("aiEmail")
    const address = await choice("chooseEmail", email)
    expect(address).toMatchObject({
      state: "guided",
      stage: "username",
      identifier: "email",
      aiLogin,
    })
    const request = await owner("commit", await editor(address.revision))
    expect(request.state).toBe("aiCode")
    const waiting = await choice("sendCode", request)
    expect(waiting).toMatchObject({
      state: "checking",
      reason: "aiInbox",
      attemptsUsed: 0,
      aiLogin,
    })
    setSystemTime(Date.now() + 35000)
    expect(await owner("status")).toMatchObject({
      state: "checking",
      reason: "aiInbox",
      attemptsUsed: 0,
    })
    await denyDesktop()
    const code = await owner("status")
    expect(code).toMatchObject({ state: "guided", stage: "code", aiLogin })
    expect((await owner("commit", await editor(code.revision))).state).toBe(
      "checking",
    )
    const review = await owner("status")
    expect(review).toMatchObject({ state: "review", attemptsUsed: 0 })
    await denyDesktop()
    const refreshed = await owner("finish", { revision: review.revision })
    expect(refreshed).toMatchObject({ state: "review", error: "review_again" })
    await complete({ revision: refreshed.revision })
    expect(
      w.guide.run.mock.calls
        .map(([cmd]) => cmd)
        .filter(({ action }) =>
          ["openLogin", "chooseEmail", "sendCode"].includes(String(action)),
        ),
    ).toEqual([
      { action: "openLogin" },
      { action: "chooseEmail" },
      { action: "sendCode" },
    ])
  } finally {
    setSystemTime()
    await w.close()
  }
})

test("desktop login cannot send another AI code when the request page reappears", async () => {
  const w = await desktopLoginWorld(
    "https://claude.ai",
    { phase: "aiCode" },
    { phase: "checking" },
    { phase: "aiCode" },
  )
  try {
    const { owner, denyDesktop } = await w.request()
    const { revision } = await owner("open")
    expect((await owner("sendCode", { revision })).state).toBe("checking")
    const stale = await owner("status")
    expect(stale).toMatchObject({
      state: "unsupported",
      reason: "ai_challenge",
      attemptsUsed: 0,
    })
    expect(await owner("sendCode", { revision: stale.revision })).toEqual(stale)
    expect(w.guide.run).toHaveBeenCalledTimes(3)
    await denyDesktop()
    await owner("cancel")
  } finally {
    await w.close()
  }
})

test("desktop login restarts email sign-in for an expired AI code and unlocks VNC only after two refusals", async () => {
  const w = await desktopLoginWorld(
    "https://chatgpt.com",
    { phase: "aiCode" },
    { phase: "code" },
    { phase: "rejected", reason: "expired_code", correctionStage: "code" },
    { phase: "aiEmail" },
    { phase: "username", identifier: "email" },
    { phase: "aiCode" },
    { phase: "code" },
    { phase: "rejected", reason: "invalid_code" },
  )
  try {
    const { owner, editor, denyDesktop, allowed } = await w.request()
    const first = await owner("open")
    const submit = async (revision: string) => {
      const code = await owner("sendCode", { revision })
      expect(code).toMatchObject({ state: "guided", stage: "code" })
      await denyDesktop()
      return owner("commit", await editor(code.revision))
    }
    const rejected = await submit(first.revision)
    expect(rejected).toMatchObject({
      state: "rejected",
      reason: "expired_code",
      attemptsUsed: 1,
    })
    const receipt = { revision: rejected.revision }
    expect(await owner("attach", receipt)).toEqual(rejected)
    expect(await owner("sendCode", receipt)).toEqual(rejected)
    await denyDesktop()
    const fresh = await owner("retry", receipt)
    expect(fresh).toMatchObject({ state: "aiEmail", attemptsUsed: 1 })
    const address = await owner("chooseEmail", { revision: fresh.revision })
    expect(address).toMatchObject({ state: "guided", stage: "username" })
    const second = await owner("commit", await editor(address.revision))
    expect(second).toMatchObject({ state: "aiCode", attemptsUsed: 1 })
    expect(await owner("sendCode", { revision: first.revision })).toEqual(
      second,
    )
    expect(await submit(second.revision)).toMatchObject({
      state: "desktop",
      reason: "invalid_code",
      attemptsUsed: 2,
      aiLogin: { origins: ["https://auth.openai.com"] },
    })
    expect(allowed()).toBe(true)
    await owner("cancel")
  } finally {
    await w.close()
  }
})

test("desktop login never opens an AI password editor", async () => {
  for (const phase of ["password", "credentials"] as const) {
    const w = await desktopLoginWorld("https://chat.z.ai", { phase })
    try {
      const { owner, denyDesktop } = await w.request()
      const blocked = await owner("open")
      expect(blocked).toMatchObject({
        state: "unsupported",
        reason: "ai_password",
        attemptsUsed: 0,
      })
      const receipt = { revision: blocked.revision }
      expect(await owner("attach", receipt)).toEqual(blocked)
      expect(await owner("refresh", receipt)).toEqual(blocked)
      await denyDesktop()
      await owner("cancel")
    } finally {
      await w.close()
    }
  }
})

for (const [origin, name, mode, stages, identifier] of [
  ["https://www.facebook.com", "Facebook", undefined, ["credentials"]],
  ["https://www.amazon.com", "Amazon US", "1", ["username", "password"]],
  [
    "https://www.amazon.ca",
    "Amazon Canada",
    "0",
    ["username", "password", "code"],
  ],
  [
    "https://accounts.google.com",
    "Google",
    undefined,
    ["username", "password"],
  ],
  [
    "https://outlook.live.com",
    "Outlook.com",
    "1",
    ["username", "password", "code"],
  ],
  [
    "https://outlook.office.com",
    "Outlook (work or school)",
    "0",
    ["username", "password"],
  ],
  ["https://www.etsy.com", "Etsy", undefined, ["credentials", "code"]],
  [
    "https://login.alibaba.com",
    "Alibaba.com",
    "1",
    ["username", "credentials"],
  ],
  ["https://www.aliexpress.com", "AliExpress", "0", ["username", "password"]],
  ["https://secure.newegg.com", "Newegg US", "1", ["username", "password"]],
  ["https://secure.newegg.ca", "Newegg Canada", "0", ["username", "password"]],
  ["https://signin.ebay.com", "eBay US", "1", ["username", "password"]],
  ["https://signin.ebay.ca", "eBay Canada", "0", ["username", "password"]],
  ["https://github.com", "GitHub", undefined, ["credentials", "code"]],
  ["https://gitlab.com", "GitLab", undefined, ["credentials", "code"]],
  ["https://www.linkedin.com", "LinkedIn", undefined, ["credentials"]],
  [
    "https://wordpress.com",
    "WordPress.com",
    undefined,
    ["username", "password"],
  ],
  ["https://discord.com", "Discord", undefined, ["credentials", "code"]],
  [
    "https://store.steampowered.com",
    "Steam Store",
    undefined,
    ["credentials", "device"],
    "username",
  ],
  [
    "https://steamcommunity.com",
    "Steam Community",
    "1",
    ["credentials", "device"],
    "username",
  ],
  [
    "https://help.steampowered.com",
    "Steam Support",
    "0",
    ["credentials", "device"],
    "username",
  ],
] as const) {
  test(
    "desktop login guides the owner without VNC and resumes regular Chrome once for " +
      name,
    async () => {
      if (mode) process.env.OPEN_BOT_PRIVATE_LOGIN = mode
      else delete process.env.OPEN_BOT_PRIVATE_LOGIN
      const account = {
        phase: "account",
        image: "owner-preview",
        generation: "a".repeat(64),
      } as const
      const w = await desktopLoginWorld(
        origin,
        ...stages.flatMap<WebsiteView>((phase) =>
          phase === "device"
            ? [{ phase }]
            : [{ phase, identifier }, { phase: "checking" }],
        ),
        account,
        { ...account, generation: "b".repeat(64) },
      )
      try {
        expect(askLine(SESSION, true)).toContain("login SERVICE once")
        const submit = (path = "/", extra: object = {}) =>
          fetch(w.base + "/api/ask", {
            method: "POST",
            headers: {
              authorization: "Bearer agent",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              kind: "website",
              version: 2,
              session: SESSION,
              mode: "auto",
              origin,
              path,
              operation: crypto.randomUUID(),
              ...extra,
            }),
          }).then((r) => r.json())
        expect(await submit("/arbitrary")).toMatchObject({ waiting: false })
        expect(
          await submit("/", { next: "https://other.example.org" }),
        ).toMatchObject({ waiting: false })
        if (name === "Google")
          expect(await submit("/o/oauth2/v2/auth")).toMatchObject({
            reason: "google_oauth_requires_external",
          })
        // Microsoft sign-in pages belong to the Outlook flow. They cannot
        // be requested directly as independent private browser sessions.
        if (name.startsWith("Outlook"))
          for (const host of ["login.live.com", "login.microsoftonline.com"])
            expect(
              await submit("/", { origin: "https://" + host }),
            ).toMatchObject({ state: "blocked", reason: "unsupported_route" })
        if (name === "Steam Community") {
          expect(await submit("/openid/login")).toMatchObject({
            state: "blocked",
            reason: "unsupported_route",
          })
          for (const reserved of [
            "https://login.steampowered.com",
            "https://partner.steampowered.com",
          ])
            expect(await submit("/", { origin: reserved })).toMatchObject({
              state: "blocked",
              reason: "unsupported_route",
            })
        }
        const { id, owner, editor, denyDesktop, complete } = await w.request()
        expect(w.db.userQuestion(id, "u")?.spec.signIn).toMatchObject({
          desktop: name,
          chrome: true,
          origin,
        })
        expect((await owner("open", {}, "phone", "0")).state).toBe("forbidden")
        expect((await owner("status")).state).toBe("ready")
        expect((await owner("finish")).state).toBe("interrupted")
        expect(w.ensure).not.toHaveBeenCalled()
        const opened = await owner("open")
        expect(await owner("open")).toEqual(opened)
        expect(await owner("status")).toEqual(opened)
        expect(w.guide.start).toHaveBeenCalledTimes(1)
        expect(w.guide.start).toHaveBeenCalledWith("u", SESSION, id, origin)
        expect((await owner("finish", {}, "second")).state).toBe("otherDevice")
        expect(
          (await owner("attach", { revision: opened.revision }, "second"))
            .state,
        ).toBe("otherDevice")
        expect(
          (await owner("finish", { revision: opened.revision })).state,
        ).toBe("interrupted")
        let current = opened
        for (const stage of stages) {
          if (stage === "device") {
            expect(current).toEqual({
              state: "checking",
              reason: "device",
              attemptsUsed: 0,
              revision: expect.any(String),
            })
            expect(
              (await owner("finish", { revision: current.revision })).state,
            ).toBe("interrupted")
            await denyDesktop()
            current = await owner("status")
            continue
          }
          expect(current).toEqual({
            state: "guided",
            stage,
            ...(identifier && { identifier }),
            attemptsUsed: 0,
            revision: expect.any(String),
          })
          await denyDesktop()
          const submitStep = await editor(current.revision)
          expect(await owner("commit", submitStep)).toMatchObject({
            state: "checking",
            attemptsUsed: 0,
          })
          current = await owner("status")
          expect(await owner("commit", submitStep)).toEqual(current)
        }
        const review = current
        expect(review).toEqual({
          state: "review",
          image: account.image,
          revision: expect.any(String),
          attemptsUsed: 0,
        })
        expect((await owner("finish")).state).toBe("interrupted")
        expect(
          (await owner("finish", { revision: opened.revision })).state,
        ).toBe("interrupted")
        expect(w.actions).toEqual(["open"])
        await denyDesktop()
        // A failed final tab check must refresh the account proof without
        // granting desktop access or accepting the old confirmation.
        const refreshed = await owner("finish", { revision: review.revision })
        expect(refreshed).toEqual({
          ...review,
          revision: expect.any(String),
          error: "review_again",
        })
        expect(await owner("status")).toEqual(refreshed)
        expect(refreshed.revision).not.toBe(review.revision)
        expect(
          (await owner("finish", { revision: review.revision })).state,
        ).toBe("interrupted")
        await denyDesktop()
        await complete({ revision: refreshed.revision })
        expect(w.reviews).toEqual([
          `OPEN_BOT_LOGIN_REVIEW=${account.generation}`,
          `OPEN_BOT_LOGIN_REVIEW=${"b".repeat(64)}`,
        ])
        expect(w.guide.close).toHaveBeenCalledTimes(1)
      } finally {
        await w.close()
      }
    },
  )
}

for (const [alias, origin, choice] of [
  ["https://hotmail.com", "https://outlook.live.com", "once"],
  ["https://outlook.cloud.microsoft", "https://outlook.office.com", "stay"],
] as const) {
  test(`desktop login keeps the Outlook device number private and requires the owner to choose “${choice}”`, async () => {
    const account = {
      phase: "account",
      image: "owner-preview",
      generation: "a".repeat(64),
    } as const
    const w = await desktopLoginWorld(
      origin,
      { phase: "accountPicker" },
      { phase: "checking" },
      { phase: "password" },
      { phase: "checking" },
      { phase: "device", image: "device-number-preview" },
      { phase: "persistence" },
      { phase: "checking" },
      account,
      { ...account, generation: "b".repeat(64) },
    )
    try {
      const { id, owner, editor, denyDesktop, complete } =
        await w.request(alias)
      expect(w.db.userQuestion(id, "u")?.spec.signIn?.origin).toBe(origin)
      const opened = await owner("open")
      expect(w.guide.start).toHaveBeenCalledWith("u", SESSION, id, origin)
      expect(opened).toMatchObject({ state: "accountPicker", attemptsUsed: 0 })
      const picker = { revision: opened.revision }
      expect(await owner(choice, picker)).toEqual(opened)
      expect(await owner("enterEmail", { revision: "stale" })).toEqual(opened)
      expect((await owner("enterEmail", picker)).state).toBe("checking")
      const passwordStep = await owner("status")
      expect(await owner("enterEmail", picker)).toEqual(passwordStep)
      const submission = await editor(passwordStep.revision)
      expect((await owner("commit", submission)).state).toBe("checking")
      const device = await owner("status")
      expect(device).toEqual({
        state: "checking",
        reason: "device",
        image: "device-number-preview",
        attemptsUsed: 0,
        revision: expect.any(String),
      })
      expect(await owner("status", {}, "second")).toEqual({
        state: "otherDevice",
      })
      expect(
        JSON.stringify([w.db.userQuestion(id, "u"), w.emit.mock.calls]),
      ).not.toContain("device-number-preview")
      expect(await owner(choice, { revision: device.revision })).toEqual(device)
      await denyDesktop()

      const prompt = await owner("status")
      expect(prompt).toEqual({
        state: "persistence",
        attemptsUsed: 0,
        revision: expect.any(String),
      })
      const answer = { revision: prompt.revision }
      expect(await owner("open")).toEqual(prompt)
      expect(await owner("status")).toEqual(prompt)
      expect(await owner("commit", submission)).toEqual(prompt)
      expect(await owner(choice, { revision: device.revision })).toEqual(prompt)
      expect((await owner(choice, answer, "second")).state).toBe("otherDevice")
      expect((await owner("finish", answer)).state).toBe("interrupted")
      await denyDesktop()

      const checking = await owner(choice, answer)
      expect(checking).toMatchObject({ state: "checking", attemptsUsed: 0 })
      expect(await owner(choice, answer)).toEqual(checking)
      expect(await owner(choice === "stay" ? "once" : "stay", answer)).toEqual(
        checking,
      )
      const review = await owner("status")
      expect(review).toMatchObject({
        state: "review",
        image: account.image,
        attemptsUsed: 0,
      })
      await denyDesktop()
      const refreshed = await owner("finish", { revision: review.revision })
      expect(refreshed).toMatchObject({
        state: "review",
        error: "review_again",
      })
      await complete({ revision: refreshed.revision })
      expect(
        w.guide.run.mock.calls.flatMap(([cmd]) =>
          cmd.action === "stay" || cmd.action === "once" ? [cmd] : [],
        ),
      ).toEqual([{ action: choice }])
    } finally {
      await w.close()
    }
  })
}

async function challengeAfterRefusal(
  origin: string,
  stage: "password" | "credentials" | "code",
  reason: "challenge" | "steam_guard" | "ai_password" | "ai_challenge",
  alias?: string,
) {
  const w = await desktopLoginWorld(
    origin,
    { phase: stage },
    { phase: "checking" },
    {
      phase: "rejected",
      reason: stage === "code" ? "invalid_code" : "credentials",
      correctionStage: stage,
    },
    { phase: "checking" },
    { phase: "unsupported", reason },
  )
  try {
    const { owner, editor, denyDesktop } = await w.request(alias)
    const opened = await owner("open")
    await owner("commit", await editor(opened.revision))
    const correction = await owner("status")
    expect(correction).toMatchObject({
      state: "guided",
      stage,
      attemptsUsed: 1,
    })
    const second = await editor(correction.revision)
    await owner("commit", second)
    const stopped = await owner("status")
    expect(stopped).toMatchObject({
      state: "unsupported",
      reason,
      attemptsUsed: 1,
    })
    expect(await owner("status")).toEqual(stopped)
    expect(await owner("commit", second)).toEqual(stopped)
    expect(await owner("retry", { revision: stopped.revision })).toEqual(
      stopped,
    )
    await denyDesktop()
    expect((await owner("cancel")).state).toBe("cancelled")
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    await w.close()
  }
}

test("desktop login keeps VNC blocked when a Newegg challenge follows one refusal", async () => {
  await challengeAfterRefusal(
    "https://secure.newegg.ca",
    "password",
    "challenge",
    "https://www.newegg.ca",
  )
})

test("desktop login keeps VNC blocked when an unsupported Steam Guard check follows one refusal", async () => {
  await challengeAfterRefusal(
    "https://store.steampowered.com",
    "credentials",
    "steam_guard",
  )
})

test("desktop login keeps VNC blocked after one rejected AI code and an unsupported step", async () => {
  await challengeAfterRefusal("https://chatgpt.com", "code", "ai_password")
  await challengeAfterRefusal("https://claude.ai", "code", "ai_challenge")
})

test("desktop login cancellation during VNC review discards the late preview and never resumes", async () => {
  const refusal = {
    phase: "rejected",
    reason: "password",
    correctionStage: "password",
  } as const
  const w = await desktopLoginWorld(
    "https://www.amazon.ca",
    { phase: "password" },
    refusal,
    refusal,
  )
  const preview = Promise.withResolvers<WebsiteView>()
  try {
    const { owner, editor, denyDesktop, allowed } = await w.request()
    const opened = await owner("open")
    const first = await owner("commit", await editor(opened.revision))
    const second = await owner("commit", await editor(first.revision))
    expect(allowed()).toBe(true)
    const started = Promise.withResolvers<void>()
    w.guide.run.mockImplementationOnce(async () => {
      started.resolve()
      return preview.promise
    })
    const review = owner("review", { revision: second.revision })
    await started.promise
    await denyDesktop()
    expect((await owner("status")).state).toBe("opening")
    const closes = w.guide.close.mock.calls.length
    const cancel = owner("cancel")
    await until(() => w.guide.close.mock.calls.length > closes)
    preview.resolve({
      phase: "account",
      generation: "a".repeat(64),
      image: "owner-preview",
    })
    expect(await review).toEqual({ state: "interrupted" })
    expect(await cancel).toEqual({ state: "cancelled" })
    expect(await owner("status")).toEqual({ state: "cancelled" })
    expect(w.actions).toEqual(["open", "cancel"])
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    preview.resolve({})
    await w.close()
  }
})

test("desktop login unlocks VNC only after two distinct owner submissions with confirmed refusals", async () => {
  const fields = { phase: "credentials" } as const
  const checking = { phase: "checking" } as const
  const rejected = { phase: "rejected", reason: "credentials" } as const
  const w = await desktopLoginWorld(
    "https://www.facebook.com",
    fields,
    { ...fields, error: "invalid_username" },
    checking,
    checking,
    rejected,
    fields,
    checking,
    rejected,
    { error: "stillSigningIn" },
    { phase: "account", generation: "a".repeat(64), image: "owner-preview" },
    { phase: "account", generation: "b".repeat(64), image: "owner-preview" },
    { phase: "account", generation: "a".repeat(64), image: "owner-preview" },
  )
  try {
    const { id, owner, editor, path, allowed, denyDesktop, complete } =
      await w.request()
    const opened = await owner("open")
    expect((await owner("open", { attemptsUsed: 2 })).state).toBe("forbidden")
    expect((await owner("manual")).state).toBe("forbidden")
    const empty = await editor(opened.revision)
    expect(
      (await owner("commit", { ...empty, password: "fixture-input" })).state,
    ).toBe("forbidden")
    const incomplete = await owner("commit", empty)
    expect(incomplete).toMatchObject({
      state: "guided",
      error: "invalid_username",
      attemptsUsed: 0,
    })
    expect(await owner("attach", { revision: opened.revision })).toEqual(
      incomplete,
    )
    await denyDesktop()

    const first = await editor(incomplete.revision)
    for (const stale of [{ epoch: empty.epoch }, { sequence: 0 }]) {
      expect(await owner("commit", { ...first, ...stale })).toMatchObject({
        state: "guided",
        error: "stale",
        attemptsUsed: 0,
      })
    }
    const waiting = await owner("commit", first)
    expect(waiting).toMatchObject({ state: "checking", attemptsUsed: 0 })
    expect(await owner("commit", first)).toEqual(waiting)
    expect(await owner("status")).toMatchObject({
      state: "checking",
      attemptsUsed: 0,
    })
    const refusal = await owner("status")
    expect(refusal).toEqual({
      state: "rejected",
      reason: "credentials",
      attemptsUsed: 1,
      revision: expect.any(String),
    })
    expect(await owner("status")).toEqual(refusal)
    expect(await owner("open")).toEqual(refusal)
    expect(await owner("commit", first)).toEqual(refusal)
    expect(await owner("retry", { revision: first.revision })).toEqual(refusal)
    expect((await owner("finish")).state).toBe("interrupted")
    await denyDesktop()

    const retry = { revision: refusal.revision }
    const correction = await owner("retry", retry)
    expect(correction).toMatchObject({
      state: "guided",
      stage: "credentials",
      attemptsUsed: 1,
    })
    expect(await owner("retry", retry)).toEqual(correction)
    const second = await editor(correction.revision)
    expect(await owner("commit", second)).toMatchObject({
      state: "checking",
      attemptsUsed: 1,
    })
    await denyDesktop()
    const fallback = await owner("status")
    expect(fallback).toMatchObject({
      state: "desktop",
      path,
      attemptsUsed: 2,
      reason: "credentials",
    })
    expect(await owner("open")).toEqual(fallback)
    expect(await owner("status")).toEqual(fallback)
    expect(allowed()).toBe(true)
    expect(allowed(null)).toBe(false)
    expect(allowed(id, "second")).toBe(false)
    expect((await owner("status", {}, "second")).state).toBe("otherDevice")
    expect((await owner("retry", { revision: fallback.revision })).state).toBe(
      "interrupted",
    )
    expect(
      w.guide.run.mock.calls.filter(([c]) => c.action === "retry"),
    ).toHaveLength(1)
    expect(
      w.guide.run.mock.calls.filter(([c]) => c.action === "commit"),
    ).toHaveLength(3)
    expect(w.guide.close).toHaveBeenCalled()
    expect((await owner("finish")).state).toBe("interrupted")
    expect((await owner("finish", { revision: opened.revision })).state).toBe(
      "interrupted",
    )
    const request = { revision: fallback.revision }
    expect((await owner("finish", request)).state).toBe("interrupted")
    expect((await owner("review", request, "second")).state).toBe("otherDevice")
    expect((await owner("review", { ...request, image: "fake" })).state).toBe(
      "forbidden",
    )
    const handback = await owner("review", request)
    expect(handback).toEqual({
      ...fallback,
      revision: expect.any(String),
      reason: "stillSigningIn",
    })
    expect(handback.revision).not.toBe(fallback.revision)
    expect(await owner("review", request)).toEqual(handback)
    expect(allowed()).toBe(true)
    const review = await owner("review", { revision: handback.revision })
    expect(review).toEqual({
      state: "review",
      attemptsUsed: 2,
      image: "owner-preview",
      revision: expect.any(String),
    })
    await denyDesktop()
    expect(await owner("status")).toEqual(review)
    expect(await owner("back", request)).toEqual(review)
    const back = await owner("back", { revision: review.revision })
    expect(back).toMatchObject({
      state: "desktop",
      reason: "returned",
      path,
      attemptsUsed: 2,
    })
    expect(allowed()).toBe(true)
    const next = await owner("review", { revision: back.revision })
    await denyDesktop()
    expect((await owner("finish", { revision: review.revision })).state).toBe(
      "interrupted",
    )
    expect(w.actions).toEqual(["open"])
    const changed = await owner("finish", { revision: next.revision })
    expect(changed).toMatchObject({ state: "review", error: "review_again" })
    expect(changed.revision).not.toBe(next.revision)
    await denyDesktop()
    expect(
      w.guide.run.mock.calls.filter(([c]) => c.action === "review"),
    ).toHaveLength(4)
    await complete({ revision: changed.revision })
    expect(w.reviews).toEqual([
      "OPEN_BOT_LOGIN_REVIEW=" + "b".repeat(64),
      "OPEN_BOT_LOGIN_REVIEW=" + "a".repeat(64),
    ])
  } finally {
    await w.close()
  }
})

for (const [stage, reason] of [
  ["username", "identifier"],
  ["credentials", "credentials"],
  ["password", "password"],
  ["code", "invalid_code"],
] as const) {
  test(
    "desktop login corrects a rejected " +
      stage +
      " in place without replay or displacing a live editor",
    async () => {
      const rejected = {
        phase: "rejected",
        reason,
        correctionStage: stage,
      } as const
      const w = await desktopLoginWorld(
        "https://www.amazon.ca",
        { phase: stage },
        { phase: "checking" },
        rejected,
        { phase: stage, error: "correction_required" },
        { phase: "checking" },
        rejected,
      )
      try {
        const { owner, editor, denyDesktop } = await w.request()
        const first = await editor((await owner("open")).revision)
        expect((await owner("commit", first)).state).toBe("checking")
        const correction = await owner("status")
        expect(correction).toMatchObject({
          state: "guided",
          stage,
          reason,
          attemptsUsed: 1,
        })
        expect(await owner("commit", first)).toEqual(correction)
        expect(await owner("retry", { revision: correction.revision })).toEqual(
          correction,
        )
        const receipt = await editor(correction.revision)
        expect(
          await owner("attach", { revision: correction.revision }),
        ).toEqual({ state: "busy" })
        const unchanged = await owner("commit", receipt)
        expect({ ...unchanged }).toMatchObject({
          ...correction,
          revision: expect.any(String),
          error: "correction_required",
        })
        expect(unchanged.revision).not.toBe(correction.revision)
        expect(await owner("status")).toEqual(unchanged)
        await denyDesktop()
        const revised = await editor(unchanged.revision)
        expect((await owner("commit", revised)).state).toBe("checking")
        expect((await owner("commit", revised)).attemptsUsed).toBe(1)
        await denyDesktop()
        expect(await owner("status")).toMatchObject({
          state: "desktop",
          reason,
          attemptsUsed: 2,
        })
        expect(w.guide.run.mock.calls.some(([c]) => c.action === "retry")).toBe(
          false,
        )
        await owner("cancel")
      } finally {
        await w.close()
      }
    },
  )
}

test("desktop login never charges a code refusal against a password submission", async () => {
  const w = await desktopLoginWorld(
    "https://www.amazon.com",
    { phase: "password" },
    { phase: "checking" },
    { phase: "rejected", reason: "invalid_code", correctionStage: "code" },
  )
  try {
    const { owner, editor, denyDesktop } = await w.request()
    const first = await editor((await owner("open")).revision)
    expect((await owner("commit", first)).state).toBe("checking")
    expect(await owner("status")).toMatchObject({
      state: "unsupported",
      reason: "unknown",
      attemptsUsed: 0,
    })
    await denyDesktop()
    await owner("cancel")
  } finally {
    await w.close()
  }
})

test("desktop login counts a delayed refusal once after a timeout without replay", async () => {
  const w = await desktopLoginWorld(
    "https://www.facebook.com",
    { phase: "credentials" },
    { phase: "checking" },
    { phase: "checking" },
    { phase: "checking" },
    { phase: "rejected", reason: "password" },
  )
  try {
    const { owner, editor, denyDesktop } = await w.request()
    const fields = await owner("open")
    await owner("commit", await editor(fields.revision))
    setSystemTime(Date.now() + 35000)
    expect(await owner("status")).toMatchObject({
      state: "checking",
      reason: "slow",
      attemptsUsed: 0,
    })
    setSystemTime(Date.now() + 20000)
    const late = await owner("status")
    expect(late).toMatchObject({
      state: "unsupported",
      reason: "timeout",
      attemptsUsed: 0,
    })
    const refresh = { revision: late.revision }
    const rejected = await owner("refresh", refresh)
    expect(rejected).toMatchObject({
      state: "rejected",
      reason: "password",
      attemptsUsed: 1,
    })
    expect(await owner("refresh", refresh)).toEqual(rejected)
    expect(
      w.guide.run.mock.calls.filter(([c]) => c.action === "commit"),
    ).toHaveLength(1)
    await denyDesktop()
    await owner("cancel")
  } finally {
    setSystemTime()
    await w.close()
  }
})

for (const phase of ["checking", "device", "changed", "unknown"] as const) {
  test(`desktop login gives a single read-only final check for ${phase}`, async () => {
    const waiting = phase === "checking" || phase === "device"
    const view: WebsiteView = waiting
      ? { phase }
      : { phase: "unsupported", reason: phase }
    const w = await desktopLoginWorld(
      "https://www.facebook.com",
      { phase: "credentials" },
      { phase: "checking" },
      view,
      ...(waiting ? [view] : []),
      view,
    )
    try {
      const { owner, editor, denyDesktop } = await w.request()
      const fields = await owner("open")
      await owner("commit", await editor(fields.revision))
      // Begin device approval early enough to test its 120s wait while
      // keeping the fixture's one-minute dashboard session valid.
      if (phase === "device") setSystemTime(Date.now() - 121000)
      let stopped = await owner("status")
      if (waiting) {
        expect(stopped.state).toBe("checking")
        setSystemTime(Date.now() + (phase === "device" ? 121000 : 51000))
        stopped = await owner("status")
      }
      expect(stopped).toMatchObject({
        state: "unsupported",
        reason: waiting ? "timeout" : phase,
        attemptsUsed: 0,
      })
      const final = await owner("refresh", { revision: stopped.revision })
      expect(final).toMatchObject({
        state: "unsupported",
        reason: "unconfirmed",
        attemptsUsed: 0,
      })
      expect(w.guide.run.mock.calls.at(-1)?.[0]).toMatchObject({
        action: "inspect",
        finalCheck: true,
      })
      const calls = w.guide.run.mock.calls.length
      for (const revision of [stopped.revision, final.revision])
        expect(await owner("refresh", { revision })).toEqual(final)
      expect(await owner("status")).toEqual(final)
      expect(w.guide.run.mock.calls).toHaveLength(calls)
      expect(
        w.guide.run.mock.calls.filter(([c]) => c.action === "commit"),
      ).toHaveLength(1)
      await denyDesktop()
      await owner("cancel")
    } finally {
      setSystemTime()
      await w.close()
    }
  })
}

for (const repeated of [true, false]) {
  test(
    "desktop login keeps VNC blocked on " +
      (repeated
        ? "a repeated rejection during correction"
        : "a lockout after a retry"),
    async () => {
      const fields = { phase: "password" } as const
      const refused = { phase: "rejected", reason: "password" } as const
      const w = await desktopLoginWorld(
        "https://www.amazon.ca",
        fields,
        refused,
        repeated ? refused : fields,
        { phase: "unsupported", reason: "locked" },
      )
      try {
        const { owner, editor, denyDesktop } = await w.request()
        const opened = await owner("open")
        const first = await owner("commit", await editor(opened.revision))
        expect(first).toMatchObject({ state: "rejected", attemptsUsed: 1 })
        const retry = await owner("retry", { revision: first.revision })
        const stopped = repeated
          ? retry
          : await owner("commit", await editor(retry.revision))
        expect(stopped).toMatchObject({
          state: "unsupported",
          reason: repeated ? "unknown" : "locked",
          attemptsUsed: 1,
        })
        expect(await owner("status")).toEqual(stopped)
        expect((await owner("finish")).state).toBe("interrupted")
        await denyDesktop()
        expect((await owner("cancel")).state).toBe("cancelled")
        expect(w.actions).toEqual(["open", "cancel"])
        expect(w.send).not.toHaveBeenCalled()
      } finally {
        await w.close()
      }
    },
  )
}

test("desktop login refuses missing and foreign viewer origins before a desktop wake", async () => {
  const w = world()
  try {
    for (const origin of [undefined, "https://wrong.example.org"]) {
      const response = await fetch(
        w.base + "/desktop/view/websockify?token=ses_work&login=question",
        {
          headers: {
            ...w.cookie("phone"),
            ...(origin ? { origin } : {}),
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          },
        },
      )
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: "forbidden" })
    }
  } finally {
    await w.close()
  }
})

test("desktop login keeps a recoverable screen fence across a restart without a pending question", async () => {
  const { desktopLoginHeld, desktopViewerAllowed, recoverDesktopLogins } =
    await import("./desktop-login")
  const w = world()
  const id = crypto.randomUUID()
  const claim = [id, "u", SESSION, "https://www.facebook.com"]
  w.db.setSetting("desktop-login-holds-v1", JSON.stringify([claim]))
  let finish!: () => void
  const gate = new Promise<void>((resolve) => {
    finish = resolve
  })
  const exec = spyOn(docker, "opencodeExec").mockImplementation(
    async (_owner, args) => {
      expect(args.slice(-4)).toEqual(["cancel", SESSION, id, claim[3]])
      await gate
      return { code: 0, stdout: "cancelled", stderr: "" }
    },
  )
  try {
    recoverDesktopLogins(w.db, w.hub)
    expect(desktopLoginHeld("u", SESSION)).toBe(true)
    expect(desktopViewerAllowed("u", SESSION, null, sha256("phone"))).toBe(
      false,
    )
    expect(desktopViewerAllowed("u", SESSION, id, sha256("phone"))).toBe(false)
    finish()
    await until(() => !desktopLoginHeld("u", SESSION))
    expect(w.db.getSetting("desktop-login-holds-v1")).toBe("[]")
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    exec.mockRestore()
    await w.close()
  }
})

for (const failure of [false, true]) {
  test(
    "desktop login cancels once during " +
      (failure ? "failed launch cleanup" : "a late open"),
    async () => {
      const { desktopLoginHeld, desktopOwner } = await import("./desktop-login")
      const w = world()
      const view = {
        sessionId: SESSION,
        display: 2,
        host: "computer",
        rfbPort: 5902,
        path: screens.vncViewPath(SESSION),
        system: "",
      }
      const ensure = spyOn(screens, "ensureThreadScreen")
        .mockRejectedValueOnce(Error())
        .mockResolvedValueOnce({ ...view, held: true })
        .mockResolvedValue(view)
      let finish!: () => void
      const gate = new Promise<void>((resolve) => {
        finish = resolve
      })
      const actions: string[] = []
      const exec = spyOn(docker, "opencodeExec").mockImplementation(
        async (_, args) => {
          const action = args.at(-4)!
          actions.push(action)
          if (action === (failure ? "cancel" : "open")) await gate
          return {
            code: 0,
            stdout:
              action === "open"
                ? failure
                  ? "unavailable"
                  : "desktop"
                : "cancelled",
            stderr: "",
          }
        },
      )
      try {
        const now = Date.now()
        w.daemon.tail = [
          said("user-late-open-" + failure, now - 2000),
          step("request", now - 1000),
        ]
        const filed = await w.ask([
          "website",
          "--session",
          SESSION,
          "--origin",
          "https://accounts.google.com",
        ])
        const id = JSON.parse(filed.stdout).question
        const owner = async (action: string) =>
          (
            await desktopOwner(
              w.db,
              w.db.userQuestion(id, "u")!,
              sha256("phone"),
              action,
              () => {
                throw Error()
              },
            )
          ).json()
        expect((await owner("open")).state).toBe("unavailable")
        expect((await owner("open")).state).toBe("held")
        expect(actions).toEqual([])
        expect(desktopLoginHeld("u", SESSION)).toBe(false)
        const opening = owner("open")
        await until(() => actions.length === (failure ? 2 : 1))
        expect((await owner("status")).state).toBe("opening")
        const cancel = owner("cancel")
        finish()
        expect((await opening).state).toBe("interrupted")
        expect((await cancel).state).toBe("cancelled")
        expect((await owner("status")).state).toBe("cancelled")
        expect(actions).toEqual(["open", "cancel"])
        expect(desktopLoginHeld("u", SESSION)).toBe(false)
        expect(w.send).not.toHaveBeenCalled()
      } finally {
        finish()
        exec.mockRestore()
        ensure.mockRestore()
        await w.close()
      }
    },
  )
}

test("desktop login retains its hold across failed logout cleanup and retries once", async () => {
  const {
    desktopLoginHeld,
    desktopOwner,
    logoutDesktopLogins,
    desktopViewerAllowed,
  } = await import("./desktop-login")
  const w = world()
  const guide = await mockDesktopGuide({ phase: "credentials" })
  const ensure = spyOn(screens, "ensureThreadScreen").mockResolvedValue({
    sessionId: SESSION,
    display: 2,
    host: "computer",
    rfbPort: 5902,
    path: screens.vncViewPath(SESSION),
    system: "",
  })
  const actions: string[] = []
  const exec = spyOn(docker, "opencodeExec").mockImplementation(
    async (_, args) => {
      const action = args.at(-4)!
      actions.push(action)
      const stdout =
        action === "open"
          ? "desktop"
          : actions.length === 2
            ? "unavailable"
            : "cancelled"
      return { code: 0, stdout, stderr: "" }
    },
  )
  try {
    const now = Date.now()
    w.daemon.tail = [
      said("user-logout", now - 2000),
      step("request", now - 1000),
    ]
    const request = await w.ask([
      "website",
      "--session",
      SESSION,
      "--origin",
      "https://www.facebook.com",
    ])
    const { question } = JSON.parse(request.stdout)
    const q = w.db.userQuestion(question, "u")!
    const browser = sha256("phone")
    expect(
      (
        await (
          await desktopOwner(w.db, q, browser, "open", () => {
            throw Error()
          })
        ).json()
      ).state,
    ).toBe("guided")
    w.db.deleteSession("phone")
    logoutDesktopLogins(browser)
    await until(() => actions.length === 2)
    expect(guide.close).toHaveBeenCalled()
    // The expired-session watcher must not issue more cleanup work.
    await Bun.sleep(1250)
    expect(actions).toEqual(["open", "cancel"])
    expect(desktopLoginHeld("u", SESSION)).toBe(true)
    expect(desktopViewerAllowed("u", SESSION, question, browser)).toBe(false)
    expect(desktopViewerAllowed("u", SESSION, null, browser)).toBe(false)
    await Bun.sleep(3900)
    await until(() => !desktopLoginHeld("u", SESSION))
    expect(actions).toEqual(["open", "cancel", "cancel"])
    expect(w.db.userQuestion(question, "u")?.state).toBe("rejected")
    expect(w.send).not.toHaveBeenCalled()
  } finally {
    guide.start.mockRestore()
    exec.mockRestore()
    ensure.mockRestore()
    await w.close()
  }
}, 12000)

// Keep the real question, profile journal and session guards. Replace only
// the screen scripts, readiness probes and Chrome IPC in this fixture.
async function profileLoginWorld() {
  const account = {
    phase: "account",
    image: "owner-preview",
    generation: "a".repeat(64),
  } as const
  const w = await desktopLoginWorld("https://accounts.google.com", account, {
    ...account,
    generation: "b".repeat(64),
  })
  const prior = process.env.OPEN_BOT_CHROME_PROFILES
  process.env.OPEN_BOT_CHROME_PROFILES = "u"
  let epoch = "absent"
  const probes = [
    spyOn(screens.screenRuntime, "held").mockResolvedValue(false),
    spyOn(screens.screenRuntime, "ready").mockResolvedValue(undefined),
    spyOn(screens.screenRuntime, "run").mockImplementation(
      async (_owner, _role, script, args) => {
        if (script.endsWith("screen-list.sh"))
          return epoch === "absent" ? "" : SESSION + " 2 1"
        if (script.endsWith("screen-up.sh")) epoch = args[4]!
        if (script.endsWith("screen-down.sh")) epoch = "absent"
        if (script.endsWith("vnc-down.sh")) return "stopped"
        if (script.endsWith("chrome-profile.sh")) {
          if (args[0] === "switch") epoch = args[5]!
          if (args[0] === "status") return epoch
        }
        return "ok"
      },
    ),
  ]
  return {
    ...w,
    idle() {
      w.daemon.busy = false
      w.daemon.tail[1] = step("request", Date.now() - 1000, "stop")
    },
    async close() {
      try {
        await w.close()
      } finally {
        for (const probe of probes) probe.mockRestore()
        if (prior === undefined) delete process.env.OPEN_BOT_CHROME_PROFILES
        else process.env.OPEN_BOT_CHROME_PROFILES = prior
      }
    },
  }
}

for (const cancel of [false, true]) {
  test(
    "desktop login Google management " +
      (cancel
        ? "quarantines on cancel before open"
        : "confirms without a message or handback"),
    async () => {
      const { changeProfile } = await import("./chrome-profiles")
      const w = await profileLoginWorld()
      const browser = sha256("phone")
      const id = crypto.randomUUID()
      const action = async (
        action: string,
        fields = {},
        device = "phone",
        origin = w.base,
      ) => {
        const response = await fetch(
          w.base + "/api/desktop/chrome-profiles/" + id + "/website",
          {
            method: "POST",
            headers: {
              ...w.cookie(device),
              origin,
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
              "x-open-bot-sign-in": "1",
              "x-open-bot-desktop-login": "1",
            },
            body: JSON.stringify({ action, ...fields }),
          },
        )
        expect(response.headers.get("cache-control")).toBe("no-store")
        return response.json()
      }
      try {
        w.idle()
        await changeProfile(w.db, w.hub, "u", SESSION, browser, {
          action: "create",
          generation: 0,
          label: "Work",
          operationId: id,
        })
        expect((await action("status")).state).toBe("ready")
        expect((await action("open", {}, "second")).state).toBe("otherDevice")
        expect((await action("open", {}, "other-phone")).state).toBe(
          "interrupted",
        )
        expect(
          (await action("open", {}, "phone", "https://other.example")).state,
        ).toBe("forbidden")
        expect((await action("open", { profileId: "default" })).state).toBe(
          "invalid",
        )
        if (cancel) {
          expect((await action("cancel")).state).toBe("cancelled")
          expect(w.actions).toEqual([])
        } else {
          const review = await action("open")
          expect(review.state).toBe("review")
          expect(w.guide.start).toHaveBeenCalledWith(
            "u",
            SESSION,
            id,
            "https://accounts.google.com",
            w.db.chrome.binding("u", SESSION)!.epoch,
          )
          const next = await action("finish", { revision: review.revision })
          expect(next.state).toBe("review")
          expect(
            (await action("finish", { revision: next.revision })).state,
          ).toBe("completed")
          expect(
            (await action("finish", { revision: next.revision })).state,
          ).toBe("completed")
          expect(w.actions).toEqual(["open", "finish", "finish"])
        }
        expect(w.db.chrome.list("u")[0]!.state).toBe(
          cancel ? "review" : "ready",
        )
        expect(w.db.getSetting("desktop-login-holds-v1")).toBe("[]")
        expect(w.db.userQuestion(id, "u")).toBeFalsy()
        expect(w.send).not.toHaveBeenCalled()
      } finally {
        await w.close()
      }
    },
  )
}

for (const stale of [false, true]) {
  test(
    "desktop login Google question " +
      (stale
        ? "rejects delayed dispatch on a replacement browser"
        : "only resumes its selected profile"),
    async () => {
      const w = await profileLoginWorld()
      try {
        const { owner, id } = await w.request()
        const choice = {
          profileId: "create",
          profileLabel: "Work",
          profileGeneration: 0,
        }
        expect((await owner("open", choice)).state).toBe("unavailable")
        expect(w.db.chrome.list("u")).toEqual([])
        expect(w.actions).toEqual([])
        w.idle()
        expect(
          (await owner("open", { ...choice, profileExpectedEpoch: "" })).state,
        ).toBe("forbidden")
        const review = await owner("open", choice)
        expect(review.state).toBe("review")
        expect(
          (await owner("open", { profileId: "default", profileGeneration: 0 }))
            .state,
        ).toBe("interrupted")
        expect(
          (
            await owner("finish", {
              revision: review.revision,
              profileId: "default",
            })
          ).state,
        ).toBe("forbidden")
        const next = await owner("finish", { revision: review.revision })
        if (stale) w.daemon.busy = true
        expect((await owner("finish", { revision: next.revision })).state).toBe(
          "completed",
        )
        const b = w.db.chrome.binding("u", SESSION)!
        expect(w.db.chrome.profile("u", b.selected)).toMatchObject({
          label: "Work",
          state: "ready",
        })
        expect(w.db.chrome.operation("u", id)?.state).toBe("complete")
        if (stale) {
          w.db.chrome.bind({
            ...b,
            epoch: crypto.randomUUID(),
            generation: b.generation + 1,
          })
          w.idle()
          await until(() => {
            resumeThreadAnswers(w.db, w.hub)
            return w.db.userQuestion(id, "u")?.state === "failed"
          })
          expect(w.send).not.toHaveBeenCalled()
        } else {
          await until(() => w.db.userQuestion(id, "u")?.state === "resumed")
          expect(w.send).toHaveBeenCalledTimes(1)
          expect(JSON.stringify(w.send.mock.calls[0]?.[5])).not.toContain(
            b.selected,
          )
        }
      } finally {
        await w.close()
      }
    },
  )
}

for (const cause of ["thread deletion", "rollout disabled"]) {
  test("desktop login Google question quarantines on " + cause, async () => {
    const { cancelDesktopLogin } = await import("./desktop-login")
    const w = await profileLoginWorld()
    try {
      const { owner, id } = await w.request()
      w.idle()
      const review = await owner("open", {
        profileId: "create",
        profileLabel: "Work",
        profileGeneration: 0,
      })
      expect(review.state).toBe("review")
      if (cause === "thread deletion") {
        expect(await cancelDesktopLogin(w.db, "u", SESSION)).toBe(true)
      } else {
        process.env.OPEN_BOT_CHROME_PROFILES = "0"
        expect(
          (await owner("finish", { revision: review.revision })).state,
        ).toBe("interrupted")
      }
      expect(w.actions).toEqual(["open", "cancel"])
      expect(w.db.chrome.list("u")[0]!.state).toBe("review")
      expect(w.db.chrome.operation("u", id)?.state).toBe("failed")
      expect(w.db.userQuestion(id, "u")?.state).toBe("rejected")
      expect(w.send).not.toHaveBeenCalled()
    } finally {
      await w.close()
    }
  })
}
