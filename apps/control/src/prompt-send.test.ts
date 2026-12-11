import { afterEach, expect, spyOn, test } from "bun:test"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { prepareDashboardPrompt } from "./prompt-send"
import * as references from "./references"
import * as screens from "./screens"
import * as threadTitle from "./thread-title"

// Only the handover line is under test here: the rest of the prompt
// preparation (screen, references, title) is stubbed at its module boundary.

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

afterEach(() => {
  restore()
  db?.close()
})

function setup() {
  db = openDatabase(":memory:")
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
    for (const spy of [root, screen, held, reference, claim]) spy.mockRestore()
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
