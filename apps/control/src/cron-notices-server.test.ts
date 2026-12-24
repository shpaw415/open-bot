import { expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { settleCronNotices } from "./cron"
import * as docker from "./docker"
import * as screens from "./screens"
import { sha256 } from "./passwords"
import { createServer } from "./server"

test("two dashboard sessions race for one account's automation results", async () => {
  const db = openDatabase(":memory:")
  const events: string[] = []
  const hub = {
    emit(userId: string, event: { type: string }) {
      events.push(`${userId}:${event.type}`)
    },
  }
  const server = createServer(db, {} as never, "127.0.0.1", hub as never, {
    port: 0,
  })
  const path = `http://127.0.0.1:${server.port}/api/cron/notices`
  async function claim(device: string) {
    const response = await fetch(`${path}/claim`, {
      method: "POST",
      headers: { cookie: `ob_session=${device}` },
    })
    expect(response.status).toBe(200)
    return (await response.json()) as ReturnType<typeof db.claimCronNotices>
  }
  try {
    for (const id of ["a", "b"]) {
      db.createUser({
        id,
        email: `${id}@example.com`,
        passwordHash: "unused",
        createdAt: 1,
        mustChangePassword: false,
        role: "user",
        disabled: false,
        marketplaceApiKey: null,
      })
    }
    for (const id of ["laptop", "phone", "other"]) {
      db.createSession({
        id,
        userId: id === "other" ? "b" : "a",
        tokenHash: sha256(id),
        expiresAt: Date.now() + 60_000,
      })
    }
    const notice = {
      userId: "a",
      jobId: "j",
      jobName: "daily",
      runSessionId: "private-run",
      deliverySessionId: "thread",
      summary: "output",
      createdAt: 1,
      viewedAt: null,
    }
    db.createCronNotice({ ...notice, id: "pending", summary: null })
    db.createCronNotice({ ...notice, id: "empty", summary: " \n\t" })
    db.createCronNotice({ ...notice, id: "viewed", viewedAt: 2 })
    db.createCronNotice({ ...notice, id: "other", userId: "b" })
    for (let i = 1; i <= 25; i++) {
      db.createCronNotice({ ...notice, id: `n${i}`, createdAt: i })
    }
    expect((await fetch(`${path}/claim`, { method: "POST" })).status).toBe(401)
    const history = await fetch(path, {
      headers: { cookie: "ob_session=phone" },
    })
    expect(await history.json()).toHaveLength(20)
    const batches = await Promise.all([claim("laptop"), claim("phone")])
    expect(batches.map((rows) => rows.length).sort()).toEqual([0, 25])
    expect(batches.flat()[0]).toEqual({
      id: "n25",
      jobId: "j",
      jobName: "daily",
      createdAt: 25,
      summary: "output",
      deliverySessionId: "thread",
    })
    expect(await claim("phone")).toEqual([])
    expect(events).toEqual(["a:cron.notices"])
    expect(db.cronNoticeById("viewed")?.viewedAt).toBe(2)
    expect(db.cronNoticeById("pending")?.viewedAt).toBeNull()
    db.settleCronNotice("pending", "finished later", "new-thread")
    expect(await claim("phone")).toMatchObject([
      {
        id: "pending",
        summary: "finished later",
        deliverySessionId: "new-thread",
      },
    ])
    expect(await claim("laptop")).toEqual([])
    expect(await claim("other")).toMatchObject([{ id: "other" }])
  } finally {
    await server.stop(true)
    db.close()
  }
})

test("polls only the latest message and suppresses delivery after account or desktop changes", async () => {
  const db = openDatabase(":memory:")
  const userId = "scheduler"
  db.createUser({
    id: userId,
    email: "cron@example.org",
    passwordHash: "unused",
    role: "user",
    createdAt: 1,
    disabled: false,
    mustChangePassword: false,
    marketplaceApiKey: null,
  })
  db.ensureDesktop({
    userId,
    opencodePassword: "pw",
    llmToken: "token",
    vikingKey: "unused",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const notice = {
    id: "run",
    userId,
    jobId: "task",
    jobName: "Report",
    runSessionId: "child",
    deliverySessionId: "thread",
    summary: null,
    createdAt: Date.now(),
    viewedAt: null,
  }
  db.createCronNotice(notice)
  const now = Date.now()
  const answer = {
    info: {
      role: "assistant",
      id: "reply",
      time: { created: now, completed: now },
    },
    parts: [{ type: "text", text: "report" }],
  }
  const requested: string[] = []
  let released = 0
  let missing = false
  let invalidateAt = "/session/child/message?limit=1"
  let invalidate: () => void = () => db.setDisabled(userId, true)
  const mocks = [
    spyOn(docker, "desktopPhase").mockResolvedValue("running"),
    spyOn(docker, "endpoint").mockResolvedValue("http://cron.test"),
    spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined),
    spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      const path = url.slice("http://cron.test".length)
      requested.push(path)
      if (path === invalidateAt) invalidate()
      if (path === "/session/status") return Response.json({})
      if (path.startsWith("/session/child/message"))
        return Response.json([answer])
      if (missing && path === "/session/thread")
        return new Response(null, { status: 404 })
      if (path === "/session") return Response.json({ id: "replacement" })
      return new Response(
        new ReadableStream({
          cancel() {
            released++
            return new Promise<void>(() => {})
          },
        }),
      )
    }) as typeof fetch),
  ]
  try {
    await settleCronNotices(db)
    expect(requested).not.toContain("/session/thread/prompt_async")
    expect(requested).toContain("/session/child/message?limit=1")
    expect(db.cronNoticeById("run")?.summary).toBeNull()
    db.setDisabled(userId, false)
    invalidate = () =>
      db.rotateDesktopTokens(userId, {
        llmToken: "new",
        opencodePassword: "new",
        vikingKey: "new",
      })
    await settleCronNotices(db)
    expect(requested).not.toContain("/session/thread/prompt_async")
    invalidate = () => {}
    await settleCronNotices(db)
    expect(
      requested.filter((url) => url.endsWith("/prompt_async")),
    ).toHaveLength(1)
    expect(db.cronNoticeById("run")?.summary).toBe("report")
    expect(released).toBe(6) // three probes, delivery thread, result and cleanup

    // Revocation while probing or recreating a missing thread must stop
    // before the next write, including the title PATCH.
    db.viewCronNotice("run", userId)
    db.createCronNotice({ ...notice, id: "later" })
    missing = true
    invalidateAt = "/session/thread"
    invalidate = () => db.setDisabled(userId, true)
    await settleCronNotices(db)
    expect(requested).not.toContain("/session")
    db.setDisabled(userId, false)
    invalidateAt = "/session"
    await settleCronNotices(db)
    expect(requested).toContain("/session")
    expect(requested).not.toContain("/session/replacement")
    expect(db.cronNoticeById("later")?.summary).toBeNull()

    // A result the desktop already accepted must not be delivered twice
    // after the owner re-enables their account.
    db.setDisabled(userId, false)
    missing = false
    invalidateAt = "/session/thread/prompt_async"
    await settleCronNotices(db)
    expect(db.cronNoticeById("later")?.summary).toBe("report")
    db.setDisabled(userId, false)
    await settleCronNotices(db)
    expect(
      requested.filter((url) => url.endsWith("/prompt_async")),
    ).toHaveLength(2)
  } finally {
    for (const mock of mocks) mock.mockRestore()
    db.close()
  }
})
