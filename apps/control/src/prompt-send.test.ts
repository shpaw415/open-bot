import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { prepareDashboardPrompt } from "./prompt-send"
import * as references from "./references"
import * as screens from "./screens"
import * as staleWake from "./stale-wake"
import * as threadTitle from "./thread-title"

// Only the handover line and the stale-wake line are under test here: the
// rest of the prompt preparation (screen, references, title) is stubbed at
// its module boundary.

const user: User = {
  id: "u1",
  email: "u1@localhost",
  passwordHash: "x",
  role: "user",
  createdAt: 1,
  mustChangePassword: false,
  disabled: false,
}

let db: Db
let restore = () => {}
// The thread's newest messages as opencode would answer them; none unless
// a test says otherwise, so no test here reaches a daemon.
let tail: ReturnType<typeof spyOn>

afterEach(() => {
  restore()
  db?.close()
})

function setup() {
  db = openDatabase(":memory:")
  tail = spyOn(staleWake, "readThreadTail").mockResolvedValue([])
  const root = spyOn(screens, "resolveRootSession").mockResolvedValue("branch")
  const screen = spyOn(screens, "provisionScreenPrompt").mockResolvedValue(
    "screen line",
  )
  const held = spyOn(screens, "screenHeld").mockResolvedValue(false)
  const reference = spyOn(references, "resolveReferenceLine").mockResolvedValue(
    "",
  )
  const claim = spyOn(threadTitle, "claimThreadTitle").mockResolvedValue(false)
  restore = () => {
    for (const spy of [root, screen, held, reference, claim, tail])
      spy.mockRestore()
  }
}

const prepare = () =>
  prepareDashboardPrompt(db, user, "pw", "http://opencode:4096", {}, "branch", {
    parts: [{ type: "text", text: "continue" }],
  })

test("a branch holding inherited delegations is told where the wakes go", async () => {
  setup()
  db.setThreadFork({
    userId: "u1",
    sessionId: "branch",
    sourceSessionId: "source",
    messageId: "m",
    createdAt: 1000,
  })
  db.createDelegationWatch({
    id: "w1",
    userId: "u1",
    kind: "council",
    creatorSessionId: "branch",
    subjectSessionId: "member",
    councilId: "c1",
    createdAt: 10,
    wokenAt: null,
    pending: false,
  })
  const body = await prepare()
  const system = String(body.system)
  expect(system).toContain("screen line")
  expect(system).toContain("Thread handover: this conversation is a branch")
  expect(system).toContain("Your session id is branch")
})

test("a thread with nothing handed over carries no handover line", async () => {
  setup()
  db.setThreadFork({
    userId: "u1",
    sessionId: "branch",
    sourceSessionId: "source",
    messageId: "m",
    createdAt: 1000,
  })
  // The branch's own council, started after the split.
  db.createDelegationWatch({
    id: "w1",
    userId: "u1",
    kind: "council",
    creatorSessionId: "branch",
    subjectSessionId: "member",
    councilId: "c1",
    createdAt: 1500,
    wokenAt: null,
    pending: false,
  })
  const body = await prepare()
  expect(String(body.system)).toContain("screen line")
  expect(String(body.system)).not.toContain("Thread handover")
})

describe("an unanswered wake is named in the next prompt (#341)", () => {
  const OLD = Date.parse("2026-12-08T05:13:44Z")
  // A wake written before the stamp existed: only its message time tells.
  const WAKE =
    "[council: linked-notes-parity-18] All 1 member finished their work. This is an automatic wake-up, not a user reply."
  const asked = (text: string, created: number) => ({
    info: { role: "user", time: { created } },
    parts: [{ type: "text", text }],
  })
  const replied = (finish?: string) => ({
    info: { role: "assistant", ...(finish ? { finish } : {}) },
    parts: [],
  })

  test("a branch whose history ends on an old wake is told it is history", async () => {
    setup()
    // The fork: a finished turn, then the wake the split stopped at.
    tail.mockResolvedValue([
      asked("ship the plugin", OLD - 60_000),
      replied("stop"),
      asked(WAKE, OLD),
    ])
    const body = await prepare()
    const system = String(body.system)
    expect(system).toContain(
      "Stale wake: the previous prompt in this thread is an automatic wake",
    )
    expect(system).toContain("emitted at 2026-12-08T05:13:44.000Z")
    expect(system).toContain("`ob-thread councils`")
    // The rest of the line is unchanged, and the tail is the root's.
    expect(system).toContain("screen line")
    expect(tail).toHaveBeenCalledWith("http://opencode:4096", {}, "branch")
  })

  test("a completed turn, or a tail that cannot be read, adds no line", async () => {
    setup()
    tail.mockResolvedValue([asked(WAKE, OLD), replied("stop")])
    expect(String((await prepare()).system)).not.toContain("Stale wake")
    tail.mockResolvedValue(null)
    expect(String((await prepare()).system)).toContain("screen line")
    expect(String((await prepare()).system)).not.toContain("Stale wake")
  })
})
