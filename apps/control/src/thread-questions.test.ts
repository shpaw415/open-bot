import { expect, setSystemTime, spyOn, test } from "bun:test"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { threadContinuation } from "./agent-questions"
import * as docker from "./docker"
import { sha256 } from "./passwords"
import * as promptSend from "./prompt-send"
import * as screens from "./screens"
import { createServer } from "./server"
import {
  resumeThread,
  resumeThreadAnswers,
  resumeVerdict,
} from "./thread-questions"
import { flushThreadQueue } from "./thread-queue"
import { cleanupDeletedThread } from "./threads"

/**
 * A conversation's agent asks its user with `ob-ask`, ends its turn, and the
 * answer comes back as the thread's next prompt — only when the thread is
 * exactly as the agent left it. The real CLI talks to the real listener;
 * only the desktop's daemon is a stub.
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

async function cli(port: number, token: string, args: string[]) {
  const proc = Bun.spawn(["sh", script, ...args], {
    env: {
      ...process.env,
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
  for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(20)
  expect(ready()).toBe(true)
}

function world() {
  const db = openDatabase(":memory:")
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
  db.createUser({
    id: "other",
    email: "other@example.org",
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
  for (const id of ["phone", "other-phone"])
    db.createSession({
      id,
      userId: id === "other-phone" ? "other" : "u",
      tokenHash: sha256(id),
      expiresAt: Date.now() + 60000,
    })
  // The desktop daemon: one chat and its newest messages.
  const daemon = {
    busy: true,
    info: { id: SESSION, title: "Report" } as Record<string, unknown>,
    tail: [] as Step[],
  }
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/session/status")
        return Response.json({
          [SESSION]: { type: daemon.busy ? "busy" : "idle" },
        })
      if (pathname === `/session/${SESSION}`) return Response.json(daemon.info)
      if (pathname === `/session/${SESSION}/message`)
        return Response.json(daemon.tail)
      return new Response("not found", { status: 404 })
    },
  })
  const hub = { emit() {} } as never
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
  ]
  const base = `http://127.0.0.1:${port}`
  const post = (path: string, cookie: string, body: unknown) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        cookie: `ob_session=${cookie}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    })
  return {
    db,
    daemon,
    hub,
    base,
    ask: (args = ASK, token = "agent") => cli(port, token, args),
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
      headers: { cookie: "ob_session=phone" },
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
          headers: { cookie: "ob_session=other-phone" },
        })
      ).json(),
    ).toEqual({ items: [] })

    // A deleted conversation takes its requests along.
    await cleanupDeletedThread(db, "u", SESSION)
    expect(db.threadQuestion("u", SESSION)).toBeUndefined()
    expect(db.questionHistory("u")).toEqual([])
  } finally {
    await w.close()
  }
})

test("only a conversation that is running a turn can ask, and never for a secret", async () => {
  const w = world()
  const { daemon } = w
  const now = Date.now()
  try {
    daemon.tail = [said("msg_u", now - 5000), step("msg_a1", now - 1000)]
    // An idle conversation has no turn to come back to.
    daemon.busy = false
    const idle = await w.ask()
    expect(idle.code).toBe(1)
    expect(idle.stderr).toContain("Not a conversation running a turn")
    daemon.busy = true
    // Neither has a subagent, a hidden worker, or a turn not yet started.
    daemon.info = { id: SESSION, title: "Helper", parentID: "ses_root" }
    expect((await w.ask()).code).toBe(1)
    daemon.info = { id: SESSION, title: "worker: helper" }
    expect((await w.ask()).code).toBe(1)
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
    const cookie = await w.post("/api/ask", "phone", {
      session: SESSION,
      kind: "approval",
      title: "Report",
      question: "Publish?",
    })
    expect(cookie.status).toBe(404)
    // Nothing of that reached the inbox.
    expect(w.db.questionInbox("u", false).questions).toEqual([])
    // A choice carries its options and recommendation verbatim.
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
    ])
    expect(choice.code).toBe(0)
    expect(w.db.threadQuestion("u", SESSION)?.spec).toEqual({
      kind: "decision",
      title: "Supplier",
      question: "Which supplier should I contact?",
      context: 'He said "take the cheap one"',
      options: ["Supplier A — $42", "Line one\nline two"],
      recommended: 2,
    })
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
