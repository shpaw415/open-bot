import { expect, spyOn, test } from "bun:test"
import * as docker from "./docker"
import * as power from "./desktop-wake"
import * as team from "./team"
import * as targets from "./viking-target"
import { openDatabase } from "@open-bot/db"
import { experienceStore, experiences, initial, lifecycle, rank } from "./experiences"

test("only personal Viking wakes before resolving the experience target", async () => {
  const { db } = fixture()
  const user = db.userById("u")!
  const phase = spyOn(docker, "desktopPhase").mockResolvedValue("sleeping")
  const wake = spyOn(power, "wakeDesktop").mockResolvedValue(true)
  const shared = spyOn(team, "sharedVikingActive").mockReturnValue(false)
  const target = spyOn(targets, "resolveVikingTargetForUser").mockRejectedValue(Error("offline"))
  try {
    await experiences(new Request("http://local", { method: "POST", body: '{"action":"settings"}' }), db, user)
    expect(wake).not.toHaveBeenCalled()
    await expect(experienceStore(db, user)).rejects.toThrow("offline")
    expect(wake).toHaveBeenCalledWith(db, user.id)
    shared.mockReturnValue(true)
    await expect(experienceStore(db, user)).rejects.toThrow("offline")
    expect(phase).toHaveBeenCalledTimes(1)
    expect(wake).toHaveBeenCalledTimes(1)
  } finally {
    target.mockRestore()
    shared.mockRestore()
    wake.mockRestore()
    phase.mockRestore()
  }
})

function fixture() {
  const db = openDatabase(":memory:")
  db.createUser({
    id: "u",
    email: "u@localhost",
    passwordHash: "hash",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  })
  const user = db.userById("u")
  if (!user) throw Error("missing fixture")
  const files = new Map<string, string>()
  const turn = { key: "first", steps: 14, restricted: false }
  const store = {
    root: "fixture",
    list: async () => ({
      partial: false,
      files: [...files.keys()].map((id) => ({ id, modified: Date.now() })),
    }),
    read: async (id: string) => files.get(id) ?? null,
    find: async () =>
      [...files.keys()].slice(0, 5).map((id) => ({ id, score: 0.9 })),
    write: async (id: string, text: string) => {
      files.set(id, text)
      return null
    },
    remove: async (id: string) => {
      files.delete(id)
      return null
    },
  }
  const send = (action: string, params: object = {}, agent = false) =>
    experiences(
      new Request("http://local", {
        method: "POST",
        body: JSON.stringify({ action, session: "ses_demo", ...params }),
      }),
      db,
      user,
      agent,
      async () => store,
      async () => turn,
    )
  return {
    db,
    turn,
    files,
    send,
    agent: (action: string, params: object = {}) => send(action, params, true),
  }
}
const lesson = {
  title: "Acme invoice export",
  body: "For Acme invoice export choose PDF and check the billing date.",
}
test("queued learning, deduplication, independent reuses, staleness and review", async () => {
  const { send, agent, turn, files } = fixture()
  expect((await agent("learn", lesson)).status).toBe(202)
  const { id, duplicate } = await (
    await send("import", { ...lesson, title: "Export Acme invoice" })
  ).json()
  expect(duplicate).toBe(true)
  expect(files.size).toBe(1)
  expect((await agent("result", { id, result: "ok" })).status).toBe(409)
  const query = lesson.title
  for (const [i, status] of [
    "candidate",
    "verified",
    "preferred",
    "verified",
    "stale",
  ].entries()) {
    turn.key = `turn${i}`
    turn.steps = 5
    expect((await (await agent("find", { query })).json()).items).toHaveLength(
      1,
    )
    const report = () =>
      agent("result", { id, result: i < 3 ? "ok" : "failed" })
    await Promise.all([report(), report()])
    const row = (await (await send("list")).json()).items[0]
    expect(row.status).toBe(status)
    expect(row.ok + row.failed).toBe(i + 1)
  }
  turn.key = "next"
  expect((await (await agent("find", { query })).json()).items).toHaveLength(0)
  const { revision } = await (await send("read", { id })).json()
  expect((await send("verify", { id, revision })).ok).toBe(true)
  expect((await (await agent("find", { query })).json()).items).toHaveLength(1)
  expect(
    (
      await send("edit", {
        id,
        revision,
        body: "New verified Acme invoice export",
      })
    ).ok,
  ).toBe(true)
  expect((await agent("result", { id, result: "ok" })).status).toBe(409)
  expect((await send("delete", { id, confirm: id, revision })).status).toBe(409)
  expect(files.size).toBe(1)
})
test("personal controls and bounded recall under noisy matches", async () => {
  const { send, agent, files, turn, db } = fixture()
  for (let i = 0; i < 10; i++)
    files.set(`acme_${i}.md`, `${lesson.body}${i}${"x".repeat(1350)}`)
  expect((await agent("delete", { id: "acme_0.md" })).status).toBe(403)
  expect(
    (await agent("learn", { ...lesson, body: "password=example" })).status,
  ).toBe(400)
  const response = await agent("find", { query: lesson.title })
  const text = await response.text()
  expect(Buffer.byteLength(text)).toBeLessThan(4250)
  expect(JSON.parse(text).items).toHaveLength(2)
  turn.restricted = true
  expect((await agent("find", { query: lesson.title })).status).toBe(403)
  await send("settings", { enabled: false })
  expect(await (await agent("find", { query: lesson.title })).json()).toEqual({
    disabled: true,
  })
  db.resetDesktopState("u")
  expect(db.getSetting("experiences:u")).toBeNull()
})
test("domain, version and expiry reject misleading matches", () => {
  const s = initial("x")
  s.plugin = "invoice"
  s.version = "1"
  expect(lifecycle(s, Date.now(), "2")).toBe("stale")
  expect(lifecycle(s, Date.now(), undefined)).toBe("stale")
  expect(
    lifecycle(s, Date.now() - 15 * 86400000, "1", Date.now(), "browser"),
  ).toBe("stale")
  expect(
    rank(
      "other.example invoice export",
      "acme.example invoice export",
      0.99,
      s,
      0,
    ),
  ).toBe(0)
})
