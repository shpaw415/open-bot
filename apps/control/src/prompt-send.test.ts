import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { RESUME_PROMPT, SCREEN_DONE_PROMPT } from "../../../packages/message-sync"
import * as docker from "./docker"
import * as personas from "./personas"
import { prepareDashboardPrompt, sendDashboardPrompt } from "./prompt-send"
import * as references from "./references"
import * as screens from "./screens"
import * as staleWake from "./stale-wake"
import * as threadTitle from "./thread-title"

// Only the team, handover and stale-wake lines are under test here: the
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

test("only interactive foreground prompts offer Passwords and help-mode guidance", async () => {
  setup()
  const system = async (text: string) => {
    const body = await prepareDashboardPrompt(
      db,
      user,
      "pw",
      "http://opencode:4096",
      {},
      "branch",
      {
        parts: text ? [{ type: "text", text }] : [],
      },
    )
    return String(body.system)
  }
  const login = await system("Use my Bitwarden login for https://example.com")
  expect(login.match(/ob-password request --session branch --origin HTTPS_ORIGIN/g)).toHaveLength(1)
  expect(login).toContain("load the passwords skill")
  const continuations = [
    await system("  " + SCREEN_DONE_PROMPT + "\n"),
    await system(RESUME_PROMPT),
  ]
  expect(continuations.map(line => line.includes("ob-password request"))).toEqual([false, false])
  for (const continuation of continuations) {
    expect(continuation).toContain("ob-ask help-mode --session branch")
    expect(continuation).toContain("inline ![screen](open-bot://screen)")
  }
  const setupPrompt = await system("Set up an account and configure the plugin for me")
  expect(setupPrompt).toContain("only the original foreground conversation hands over VNC")
  expect(setupPrompt).not.toContain("login --list")
  expect(setupPrompt).toContain("Ask only for a missing email or sign-up service")
  expect(setupPrompt).toContain("shared Chrome is less secure and wait for browser-approved")
  expect(setupPrompt).toContain("already signed in before offering --key-site")
  expect(setupPrompt).toContain("fresh plugin.store card without --key-site")
  expect(await system("Help me configure this plugin")).toContain(
    "skip for plugin configuration help",
  )
  expect(await system("How do I set a reminder?")).toContain(
    "ob-ask help-mode --session branch",
  )
  for (const text of [
    "",
    "   ",
    "[ob-answer:q1] Show me how",
    "  [ob-answer:q1] Show me how",
    "[secret request] sr_a1: accepted",
    "[teammate] Teammate ses_1 finished its current work.",
    "[council: review] All 1 member finished their work.",
    "[tour: personal.weekly] completed",
    "[tour: openbot.automation] ended early",
  ]) {
    const out = await system(text)
    expect(out).not.toContain("ob-ask help-mode")
    expect(out).not.toContain("ob-password request")
    // Foreground continuations still stay in foreground chat mode (inline screen
    // handovers, no background-worker `ob-ask attention` or silent-turn rule).
    expect(out).toContain("inline ![screen](open-bot://screen)")
    expect(out).not.toContain("confirm|attention")
  }
  db.createCouncil({ id: "c1", name: "review", userId: user.id, createdAt: 1 })
  db.setCouncilMember({
    userId: user.id,
    sessionId: "branch",
    councilId: "c1",
    role: "Reviewer",
    createdAt: 1,
  })
  const memberOut = await system("How do I set a reminder?")
  expect(memberOut).not.toContain("ob-ask help-mode")
  expect(memberOut).not.toContain("ob-password request")
  expect(memberOut).toContain("confirm|attention")
  expect(memberOut).toContain("Workers and council members report the blocker to the coordinator")
  expect(memberOut).toContain("ordinary non-secret VNC handover, never website sign-in")
})

test("plugin-creator threads prioritize building plugins, suppress help-mode, and keep plugin creation in-thread", async () => {
  setup()
  db.setThreadPersona(user.id, "branch", personas.PLUGIN_CREATOR_ID)
  const scope = spyOn(personas, "applyPersonaScope").mockResolvedValue(
    undefined,
  )
  try {
    const body = await prepareDashboardPrompt(
      db,
      user,
      "pw",
      "http://opencode:4096",
      {},
      "branch",
      {
        parts: [{ type: "text", text: "How can I add a budget dashboard?" }],
      },
    )
    const system = String(body.system)
    expect(system).toContain("Open-bot Plugin Creator")
    expect(system).toContain("#1 priority is creating, extending, and maintaining OpenBot plugins")
    expect(system).toContain(
      "FIRST ACTION before replying, planning, or running other tools: load and read the plugin-creator skill's guide",
    )
    expect(system).toContain("Your active persona ID is plugin-creator.")
    expect(system).toContain("never delegate plugin creation away")
    expect(system).toContain("follow plugin/configure.md directly")
    expect(system).toContain("CLI configuration and verified first use")
    expect(system).toContain("autonomously through ob-plugin verify for every requested workflow")
    expect(system).toContain("Fix UI-only settings and re-review")
    expect(system).toContain("only the original foreground conversation hands over VNC")
    expect(system).toContain(
      "a qualified council member with a different roster ID",
    )
    expect(system).not.toContain("ob-ask help-mode")
    expect(system).toContain("inline ![screen](open-bot://screen)")
  } finally {
    scope.mockRestore()
  }
})

test("a lost response reports the exact joined text to the queue", async () => {
  setup()
  const upload = spyOn(docker, "writeAgentUpload").mockResolvedValue(undefined)
  const send = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("connection lost"),
  )
  const result: unknown[] = []
  try {
    const sent = await sendDashboardPrompt(
      db,
      user,
      "pw",
      "http://fixture",
      "branch",
      {
        parts: [
          {
            type: "file",
            mime: "text/plain",
            filename: "abc.txt",
            url: "data:text/plain;base64,YWJj",
          },
          { type: "text", text: "caption" },
        ],
      },
      () => true,
      { privateReport: false, onStatus: (...args) => result.push(...args) },
    )
    expect(sent).toBe(false)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(result).toEqual([
      null,
      `caption\n\nJoined file: ${upload.mock.calls[0]?.[1]}`,
    ])
  } finally {
    send.mockRestore()
    upload.mockRestore()
  }
})

test("revocation during prompt preparation prevents private report dispatch", async () => {
  setup()
  let permitted = true
  const requests: { url: string; body: Record<string, unknown> }[] = []
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push({
        url: req.url,
        body: (await req.json()) as Record<string, unknown>,
      })
      return Response.json({})
    },
  })
  try {
    const pending = sendDashboardPrompt(
      db,
      user,
      "pw",
      upstream.url.origin,
      "branch",
      { parts: [{ type: "text", text: "private report" }] },
      () => permitted,
    )
    permitted = false
    expect(await pending).toBe(false)
    expect(requests).toEqual([])
    expect(
      await sendDashboardPrompt(
        db,
        user,
        "pw",
        upstream.url.origin,
        "branch",
        { parts: [{ type: "text", text: "private report" }] },
        () => true,
      ),
    ).toBe(true)
    expect(requests).toHaveLength(1)
    expect(String(requests[0]?.body.system)).not.toContain("ob-ask help-mode")
  } finally {
    upstream.stop(true)
  }
})

test("a coordinator can hand off even when its own skill loader is blocked", async () => {
  setup()
  db.createUser(user)
  db.setSetting(
    `setup_state:${user.id}`,
    JSON.stringify({
      assistant: { guide: "Ero", variant: "female", lang: "fr" },
    }),
  )
  expect(String((await prepare()).system)).toContain("You are Elena.")
  db.createPersona({
    id: "limited",
    userId: user.id,
    name: "Writer",
    instruction: "Write concise copy.",
    skills: null,
    skillsExtra: null,
    skillsNone: true,
    mcp: null,
    mcpExtra: null,
    mcpNone: true,
    createdAt: 1,
  })
  db.setThreadPersona(user.id, "branch", "limited")
  const scope = spyOn(personas, "applyPersonaScope").mockResolvedValue(
    undefined,
  )
  try {
    const system = String((await prepare()).system)
    expect(system).not.toContain("You are Elena.")
    expect(system).toContain("Your active persona ID is limited.")
    expect(system).toContain("Do work within your expertise and scope here")
    expect(system).toContain(
      "a qualified council member with a different roster ID",
    )
    expect(system).toContain('open-bot-persona-scope skills="" mcp=""')
    expect(system).toContain("ob-persona list --verbose")
    expect(system).toContain("ob-thread start --council")
    expect(system).not.toContain("say this personality does not include")
  } finally {
    scope.mockRestore()
  }
})

test("an unbound coordinator gets the roster and a member returns blockers instead", async () => {
  setup()
  const coordinator = String((await prepare()).system)
  expect(coordinator).toContain(
    "the default Assistant (roster ID assistant) as yourself",
  )
  expect(coordinator).toContain(
    "Start a separate thread only when the user explicitly asks for one",
  )
  expect(coordinator).toContain("ob-persona list --verbose")
  expect(coordinator).toContain(
    "ob-thread start --council SLUG --persona ID --from SESSION",
  )
  db.createCouncil({
    id: "c1",
    name: "research",
    userId: user.id,
    createdAt: 1,
  })
  db.setCouncilMember({
    userId: user.id,
    sessionId: "branch",
    councilId: "c1",
    role: "Researcher",
    createdAt: 1,
  })
  const member = String((await prepare()).system)
  expect(member).toContain("report the gap to your coordinator")
  expect(member).toContain(
    "Never re-delegate this brief or start a separate conversation",
  )
  expect(member).not.toContain("ob-thread start")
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
  const system = String(body.system)
  expect(system).toContain("screen line")
  expect(system).toContain("Forked thread:")
  expect(system).toContain("never reuse source for --from or --session")
  expect(system).not.toContain("Thread handover")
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
