import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import * as docker from "./docker"
import { sha256 } from "./passwords"
import * as screens from "./screens"
import { createServer } from "./server"

function fixture(path = ":memory:") {
  const db = openDatabase(path)
  if (!db.userById("alice")) {
    for (const id of ["alice", "bob"]) {
      db.createUser({
        id,
        role: "user",
        email: `${id}@example.org`,
        createdAt: 1,
        passwordHash: "unused",
        disabled: false,
        mustChangePassword: false,
        marketplaceApiKey: null,
      })
      db.createSession({
        id,
        userId: id,
        tokenHash: sha256(id),
        expiresAt: Date.now() + 60_000,
      })
    }
    db.ensureDesktop({
      userId: "alice",
      opencodePassword: "pw",
      llmToken: "agent",
      vikingKey: "vk",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: Date.now(),
    })
  }
  let finish!: () => void
  const finished = new Promise<void>((resolve) => {
    finish = resolve
  })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    {
      emit(userId: string, event: { type: string }) {
        if (userId === "alice" && event.type === "threads.changed") finish()
      },
    } as never,
    { port: 0 },
  )
  const url = `${server.url.origin}/api/thread-deletions`
  const call = (ids?: string[], token = "alice", site = "same-origin") =>
    fetch(url, {
      method: ids ? "POST" : "GET",
      headers: {
        ...(token
          ? { cookie: `ob_session=${token}` }
          : { authorization: "Bearer agent" }),
        "sec-fetch-site": site,
        "content-type": "application/json",
        connection: "close",
      },
      body: ids && JSON.stringify({ ids }),
    })
  return {
    db,
    call,
    finished,
    async close() {
      await server.stop(true)
      db.close()
    },
  }
}

test("cookie only, same origin, bounded session ids, passive status", async () => {
  const { call, close } = fixture()
  const wake = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  try {
    expect((await call(undefined, "")).status).toBe(401)
    expect((await call(["ses_a"], "")).status).toBe(401)
    expect((await call(["ses_a"], "alice", "cross-site")).status).toBe(403)
    for (const invalid of [
      [],
      ["ses_a", "../"],
      ["ses_a/abort"],
      Array(4097).fill("ses_a"),
    ]) {
      expect((await call(invalid)).status).toBe(400)
    }
    const status = await call()
    expect(status.headers.get("cache-control")).toBe("no-store")
    expect(await status.json()).toEqual({ job: null })
    expect(wake).not.toHaveBeenCalled()
  } finally {
    wake.mockRestore()
    await close()
  }
})

test("a disconnected dashboard leaves a single serial job that finishes without polling", async () => {
  const { db, call, finished, close } = fixture()
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const calls: string[] = []
  const daemon = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path}`)
      if (path.endsWith("ses_a")) await blocked
      return Response.json({}, { status: path.endsWith("ses_b") ? 503 : 200 })
    },
  })
  const mocks = [
    spyOn(docker, "startDesktop").mockResolvedValue(undefined),
    spyOn(docker, "endpoint").mockResolvedValue(daemon.url.origin),
    spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined),
  ]
  try {
    for (const sessionId of ["ses_a", "ses_b", "ses_c"]) {
      db.setThreadTitle({
        userId: "alice",
        sessionId,
        title: "kept on failure",
        author: "user",
        createdAt: 1,
      })
    }
    const accepted = await call(["ses_a", "ses_b", "ses_a"])
    expect(accepted.status).toBe(202)
    const { job } = (await accepted.json()) as { job: { id: string } }
    expect(job).toMatchObject({ ids: ["ses_a", "ses_b"], done: 0 })
    expect(await (await call(undefined, "bob")).json()).toEqual({ job: null })
    expect(await (await call(["ses_b", "ses_c"])).json()).toEqual({
      job: { ...job, ids: ["ses_a", "ses_b", "ses_c"] },
    })
    expect(calls).not.toContain("DELETE /session/ses_b")
    db.deleteSession("alice")
    release()
    await finished
    expect(calls).toEqual([
      "DELETE /session/ses_a",
      "DELETE /session/ses_b",
      "DELETE /session/ses_c",
    ])
    expect(db.threadTitle("alice", "ses_a")).toBeNull()
    expect(db.threadTitle("alice", "ses_b")?.title).toBe("kept on failure")
    expect(db.threadTitle("alice", "ses_c")).toBeNull()
    db.createSession({
      id: "new",
      userId: "alice",
      tokenHash: sha256("return"),
      expiresAt: Date.now() + 60000,
    })
    expect(await (await call(undefined, "return")).json()).toEqual({
      job: {
        id: job.id,
        ids: ["ses_a", "ses_b", "ses_c"],
        done: 3,
        failed: ["ses_b"],
      },
    })
  } finally {
    release()
    for (const mock of mocks) mock.mockRestore()
    await daemon.stop(true)
    await close()
  }
})

test("only the owner's sandbox is cleaned up and neither sandbox wakes the desktop", async () => {
  const { db, call, finished, close } = fixture()
  const sandbox = await import("./sandbox")
  const destroy = spyOn(sandbox, "destroySandboxBySession").mockResolvedValue(
    true,
  )
  const wake = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  const stop = spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined)
  const lookup = spyOn(db, "sandboxBySession").mockImplementation(
    (id) => ({ userId: id === "ses_mine" ? "alice" : "bob" }) as never,
  )
  try {
    expect((await call(["ses_mine", "ses_other"])).status).toBe(202)
    await finished
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledWith(db, "alice", "ses_mine")
    expect(wake).not.toHaveBeenCalled()
    expect(await (await call()).json()).toMatchObject({
      job: { done: 2, failed: ["ses_other"] },
    })
  } finally {
    for (const mock of [lookup, wake, stop, destroy]) mock.mockRestore()
    await close()
  }
})

for (const alreadyDeleted of [true, false]) {
  test(`restart resumes the interrupted item (daemon already deleted: ${alreadyDeleted}) and preserves the tail`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-deletion-restart-"))
    const path = join(dir, "control.sqlite")
    let control = fixture(path)
    let reached!: () => void
    const started = new Promise<void>((resolve) => {
      reached = resolve
    })
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    const calls: string[] = []
    const daemon = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const id = new URL(req.url).pathname.split("/").pop()
        calls.push(`${req.method} ${id}`)
        if (req.method === "GET")
          return Response.json({ id }, { status: alreadyDeleted ? 404 : 200 })
        if (id === "ses_pending" && first) {
          first = false
          reached()
          await hold
        }
        return Response.json({}, { status: id === "ses_failed" ? 503 : 200 })
      },
    })
    const mocks = [
      spyOn(docker, "startDesktop").mockResolvedValue(undefined),
      spyOn(docker, "endpoint").mockResolvedValue(daemon.url.origin),
      spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined),
    ]
    try {
      control.db.setThreadTitle({
        userId: "alice",
        sessionId: "ses_pending",
        title: "remove this",
        author: "user",
        createdAt: 1,
      })
      const ids = ["ses_done", "ses_failed", "ses_pending", "ses_tail"]
      const response = await control.call(ids.slice(0, 3))
      const { job } = (await response.json()) as { job: { id: string } }
      await started
      expect(
        await (await control.call(["ses_pending", "ses_tail"])).json(),
      ).toEqual({
        job: { id: job.id, ids, done: 2, failed: ["ses_failed"] },
      })
      expect(control.db.threadDeletion("alice")?.phase).toBe("deleting")
      await control.close()
      release()
      // Reopen from disk. No GET, POST or dashboard socket drives recovery.
      control = fixture(path)
      await control.finished
      expect(calls).toEqual([
        "DELETE ses_done",
        "DELETE ses_failed",
        "DELETE ses_pending",
        "GET ses_pending",
        ...(alreadyDeleted ? [] : ["DELETE ses_pending"]),
        "DELETE ses_tail",
      ])
      expect(control.db.threadTitle("alice", "ses_pending")).toBeNull()
      await control.close()
      control = fixture(path)
      expect(await (await control.call()).json()).toEqual({
        job: { id: job.id, ids, done: 4, failed: ["ses_failed"] },
      })
      expect(control.db.pendingThreadDeletions()).toEqual([])
      const receipt = control.db.threadDeletion("alice")
      expect(receipt?.expiresAt).toBeGreaterThan(Date.now())
      control.db.expireThreadDeletions(Date.now() + 31 * 60000)
      expect(await (await control.call()).json()).toEqual({ job: null })
    } finally {
      release()
      await control.close()
      for (const mock of mocks) mock.mockRestore()
      await daemon.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test("restart after a confirmed delete resumes cleanup without a second daemon request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-deletion-cleanup-"))
  const path = join(dir, "control.sqlite")
  const seed = fixture(path)
  const wake = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  const stop = spyOn(screens, "stopThreadScreen").mockResolvedValue(undefined)
  seed.db.saveThreadDeletion({
    userId: "alice",
    id: "receipt",
    ids: ["ses_a"],
    done: 0,
    failed: [],
    phase: "cleanup",
    expiresAt: null,
  })
  seed.db.setThreadTitle({
    userId: "alice",
    sessionId: "ses_a",
    title: "remove",
    author: "user",
    createdAt: 1,
  })
  await seed.close()
  const control = fixture(path)
  try {
    await control.finished
    expect(wake).not.toHaveBeenCalled()
    expect(control.db.threadTitle("alice", "ses_a")).toBeNull()
    expect(await (await control.call()).json()).toEqual({
      job: { id: "receipt", ids: ["ses_a"], done: 1, failed: [] },
    })
  } finally {
    await control.close()
    wake.mockRestore()
    stop.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})
