import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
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
