import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { protectedVault } from "./protected-vault"
import * as browsers from "./website-browser"
import type { Login } from "./website-login"
import { type PrivateState, privateOwner } from "./website-private"

const original = process.env.OPEN_BOT_PRIVATE_LOGIN
beforeEach(() => {
  process.env.OPEN_BOT_PRIVATE_LOGIN = "1"
})
afterEach(() => {
  mock.restore()
  if (original === undefined) delete process.env.OPEN_BOT_PRIVATE_LOGIN
  else process.env.OPEN_BOT_PRIVATE_LOGIN = original
})

const origin = "https://shop.example.org"
const saved = { username: "owner", password: "private-value", revision: "r1" }
const proof = {
  phase: "account",
  identity: "Test Owner",
  clean: true,
  image: "private",
} as const
const frame = { generation: "first", image: "/9j/2Q==" }
function fixture(fields: "username" | "credentials" = "credentials") {
  const db = {} as Db
  const close = mock(() => {})
  const first = { phase: fields, recipient: origin }
  const commands: string[] = []
  const replies: Record<string, browsers.WebsiteView[]> = {}
  const run = mock(
    async (cmd: Record<string, unknown>): Promise<browsers.WebsiteView> => {
      const name = String(cmd.action)
      commands.push(name)
      const next = replies[name]?.shift()
      if (next) return next
      if (name === "verify" || name === "discover") return first
      if (name === "frame" || name === "editor") return frame
      return {}
    },
  )
  const chrome = { run, close }
  spyOn(browsers, "startWebsiteBrowser").mockReturnValue(chrome)
  spyOn(protectedVault, "website").mockReturnValue(saved)
  const write = spyOn(protectedVault, "updateWebsite").mockReturnValue(true)
  const row: Login = {
    owner: "user",
    thread: "thread",
    origin,
    recipient: origin,
    loginPath: "/sign-in",
    fields,
    browser: "browser",
    revision: "initial",
    saved: "r1",
    route: [],
    chrome,
    expires: Date.now() + 900000,
  }
  const s: PrivateState = {
    state: "ready",
    manual: false,
    attempts: 0,
    codes: 0,
    stamp: "stamp",
  }
  const pending = mock(() => true)
  const interrupt = mock(() => Response.json({ state: "interrupted" }))
  const settle = mock((_reason: string) => {})
  const share = mock(() => Response.json({ state: "shared" }))
  const call = async (action: string, props: Record<string, unknown> = {}) => {
    const response = await privateOwner(
      row,
      s,
      { action, revision: row.revision, ...props },
      {
        db,
        pending,
        interrupt,
        settle,
        share,
        limited: () => false,
        reply: (state, _status, data) => Response.json({ state, ...data }),
      },
    )
    return response.json() as Promise<Record<string, unknown>>
  }
  const attach = async () => {
    expect((await call("attach", { en: true })).state).toBe("ticket")
    const viewer = s.viewer
    if (!viewer || !row.browser) throw Error("Missing private viewer session")
    expect(
      viewer.claim(db, row.owner, row.browser, {
        send: () => 1,
        getBufferedAmount: () => 0,
        close: () => {},
      }),
    ).toBe(true)
    await Bun.sleep(1)
    if (s.viewer)
      viewer.receive({ type: "displayed", generation: "first", sequence: 0 })
    return { epoch: viewer.epoch, sequence: 0 }
  }
  const commit = async (editorValues: browsers.WebsiteView["editorValues"]) => {
    replies.commitEditor = [{ editorValues }]
    return call("commit", await attach())
  }
  return {
    call,
    row,
    s,
    commands,
    replies,
    commit,
    attach,
    write,
    share,
    settle,
    close,
    pending,
    interrupt,
    run,
  }
}

test("local field errors name the missing value without spending an attempt or posting dashboard values", async () => {
  const { call, commit, commands, s, run } = fixture()
  await call("status")
  for (const action of ["login", "username", "code", "commit"]) {
    expect(
      (await call(action, { username: "user", password: "bad" })).error,
    ).toBe("invalid")
  }
  expect((await commit({ password: "bad" })).error).toBe("invalid_username")
  expect((await commit({ username: "owner" })).error).toBe("invalid_password")
  expect(s.attempts).toBe(0)
  expect(JSON.stringify(await call("status"))).not.toContain("owner")
  await commit({})
  expect(
    run.mock.calls.filter(([cmd]) => cmd.action === "editor").at(-1)?.[0],
  ).toMatchObject({ username: "owner", focus: "password" })
  expect(commands).not.toContain("login")
})

test("saved split, explicit correction and rejection exhaust two tries even across status and stale commands", async () => {
  const { call, s, commands, replies, commit, row, write } = fixture("username")
  await call("status")
  replies.username = [{ phase: "password" }, { phase: "password" }]
  replies.login = Array(2).fill({
    phase: "rejected",
    reason: "password",
    siteError: "untrusted detail",
  })
  const rejected = await call("open", { saved: true })
  expect(rejected).toMatchObject({
    state: "rejected",
    attemptsUsed: 1,
    reason: "password",
  })
  expect(JSON.stringify(rejected)).not.toContain("untrusted")
  expect((await call("open", { saved: true, revision: "initial" })).state).toBe(
    "stale",
  )
  expect(await call("correct")).toMatchObject({
    state: "ready",
    attemptsUsed: 1,
    saved: false,
  })
  expect((await call("open", { saved: true })).error).toBe("invalid")
  expect(await commit({ username: "user2" })).toMatchObject({
    state: "password",
    attemptsUsed: 2,
  })
  expect(await commit({ password: "again" })).toMatchObject({
    state: "manual_ready",
    reason: "password",
    attemptsUsed: 2,
  })
  expect(row.credentials).toBeUndefined()
  for (const action of [
    "correct",
    "login",
    "commit",
    "observe",
    "attach",
    "open",
    "code",
    "share",
  ]) {
    expect((await call(action)).state).toBe("manual_ready")
  }
  expect((await call("manual")).state).toBe("manual")
  expect(s.manual).toBe(true)
  expect(commands.filter((c) => c === "login")).toHaveLength(2)
  expect(commands.filter((c) => c === "username")).toHaveLength(2)
  expect(write).not.toHaveBeenCalled()
})

test("a late split observation cannot send a saved password", async () => {
  const { call, replies, s, commands } = fixture("username")
  await call("status")
  replies.username = [{ phase: "unknown" }]
  expect((await call("open", { saved: true })).state).toBe("checking")
  s.deadline = Date.now() - 90000
  replies.read = [{ phase: "password" }]
  expect(await call("observe")).toMatchObject({
    state: "manual_ready",
    reason: "unknown",
    attemptsUsed: 1,
  })
  expect(commands).not.toContain("login")
  expect(s.savedPending).toBe(false)
  expect(await call("manual")).toMatchObject({
    state: "manual",
    readOnly: true,
  })
})

test("device approval keeps its first deadline across a spinner and distinguishes timeout from denial", async () => {
  const { call, replies, s, commands } = fixture()
  await call("status")
  replies.login = [{ phase: "device" }]
  expect((await call("open", { saved: true })).state).toBe("device")
  const until = Date.now() + 10000
  s.approvalUntil = until
  replies.read = [
    { phase: "unknown" },
    { phase: "device" },
    { phase: "device" },
  ]
  expect((await call("observe")).state).toBe("checking")
  expect((await call("observe")).state).toBe("device")
  expect(s.deadline).toBe(until)
  s.approvalUntil = Date.now() - 1
  expect(await call("observe")).toMatchObject({
    state: "manual_ready",
    reason: "timeout",
  })
  expect(commands.filter((c) => c === "login")).toHaveLength(1)
})

test("two confirmed code errors stay on the same attempt and never trigger another password", async () => {
  const { call, replies, commit, commands } = fixture()
  await call("status")
  replies.login = [{ phase: "code" }]
  await call("open", { saved: true })
  expect((await commit({ code: "1" })).error).toBe("invalid_code_format")
  replies.code = [
    { phase: "code", reason: "expired_code" },
    { phase: "code", reason: "invalid_code" },
  ]
  expect(await commit({ code: "123456" })).toMatchObject({
    state: "code",
    reason: "expired_code",
  })
  expect(await commit({ code: "654321" })).toMatchObject({
    state: "manual_ready",
    reason: "invalid_code",
    attemptsUsed: 1,
  })
  expect(commands.filter((c) => c === "code")).toHaveLength(2)
  expect(commands.filter((c) => c === "login")).toHaveLength(1)
})

test("a welcome landing gets one clean read and a changed account cannot be shared or saved", async () => {
  const { call, replies, s, share, commit, commands, write, settle } = fixture()
  await call("status")
  replies.login = [{ phase: "unknown" }]
  await commit({ username: "owner", password: "private" })
  s.deadline = Date.now() - 1
  replies.read = [{ phase: "unknown" }]
  replies.review = [proof]
  expect(await call("observe")).toMatchObject({
    state: "review",
    canSave: true,
    identity: proof.identity,
  })
  expect(commands.filter((c) => c === "review")).toHaveLength(1)
  replies.confirm = [{ refused: true, reason: "changed" }]
  expect((await call("share", { save: true })).state).toBe("stopped")
  expect(share).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(settle).toHaveBeenCalledWith("changed")
})

test("unchanged form never invents a rejection or retries, manual mode never saves or goes back to guided", async () => {
  const { call, replies, s, attach, share, write, commands } = fixture()
  await call("status")
  replies.login = [{ phase: "credentials" }]
  await call("open", { saved: true })
  s.deadline = 0
  replies.read = [{ phase: "credentials", siteError: "arbitrary" }]
  expect(await call("observe")).toMatchObject({
    state: "manual_ready",
    reason: "unknown",
  })
  expect(await call("manual")).toMatchObject({
    state: "manual",
    readOnly: true,
  })
  await call("continue")
  replies.manualReview = [{ refused: true }, proof, proof]
  expect((await call("finish", await attach())).state).toBe("manual")
  expect(await call("finish", await attach())).toMatchObject({
    state: "review",
    canSave: false,
  })
  expect((await call("share", { save: true })).error).toBe("invalid")
  expect((await call("correct")).state).toBe("manual")
  expect((await call("finish", await attach())).state).toBe("review")
  replies.confirm = [{ confirmed: true }]
  expect((await call("share", { save: false })).state).toBe("shared")
  expect(write).not.toHaveBeenCalled()
  expect(share).toHaveBeenCalledTimes(1)
  expect(commands.filter((c) => c === "login")).toHaveLength(1)
})

for (const reason of [
  "denied",
  "locked",
  "limited",
  "recovery",
  "destination",
] as const) {
  test(
    reason + " closes Chrome, settles the request and blocks manual login",
    async () => {
      const { call, replies, close, settle } = fixture()
      await call("status")
      replies.login = [
        reason === "destination"
          ? { external: true }
          : { reason, phase: "rejected" },
      ]
      expect(await call("open", { saved: true })).toMatchObject({
        state: "stopped",
        reason,
        canManual: false,
      })
      expect(close).toHaveBeenCalledTimes(1)
      expect(settle).toHaveBeenCalledWith(reason)
      expect((await call("manual")).state).toBe("stopped")
    },
  )
}

test("stale editor is a page change, a revoked viewer interrupts instead of reconnecting", async () => {
  const stale = fixture()
  await stale.call("status")
  stale.replies.editor = [{ refused: true, reason: "changed" }]
  await stale.attach()
  expect(await stale.call("status")).toMatchObject({
    state: "manual_ready",
    reason: "changed",
  })
  const revoked = fixture()
  await revoked.call("status")
  await revoked.attach()
  const viewer = revoked.s.viewer
  if (!viewer) throw Error("Missing viewer before revocation")
  revoked.pending.mockReturnValue(false)
  expect(() =>
    viewer.receive({
      type: "displayed",
      sequence: 0,
      generation: "first",
    }),
  ).toThrow()
  expect(revoked.interrupt).toHaveBeenCalledTimes(1)
  revoked.s.viewer?.close()
})

test("a closed driver between calls settles the question and leaves a precise receipt only for the original session", async () => {
  const { prepareWebsite, websiteOwner, hasWebsiteBrowser } = await import(
    "./website-login"
  )
  const id = crypto.randomUUID()
  const dashboard = "https://dashboard.example.org"
  const question = {
    id,
    userId: "user",
    threadId: "thread",
    state: "pending",
    expiresAt: Date.now() + 900000,
    spec: { signIn: { chrome: true, origin } },
  }
  const db = {
    userById: () => ({ disabled: false, mustChangePassword: false }),
    userQuestion: () => question,
    sessionByHash: () => ({ userId: "user", expiresAt: question.expiresAt }),
    answerQuestion: mock(() => {
      question.state = "cancelled"
      return question
    }),
  }
  let closed = false
  const close = mock(() => {})
  spyOn(protectedVault, "website").mockReturnValue(null)
  spyOn(protectedVault, "websiteStamp").mockReturnValue(null)
  prepareWebsite("user", "/", {
    chrome: {
      closed: () => closed,
      close,
      run: async () => ({ phase: "credentials", recipient: origin }),
    },
    privateLogin: true,
    fields: "credentials",
    route: [],
    recipient: origin,
  })(question as unknown as import("@open-bot/db").AgentQuestion)
  const status = async (browser: string, legacy = false) => {
    const body = JSON.stringify({ action: "status" })
    const req = new Request(dashboard + "/api/questions/" + id + "/website", {
      method: "POST",
      body,
      headers: {
        origin: dashboard,
        "sec-fetch-site": "same-origin",
        "x-open-bot-sign-in": "1",
        "content-length": String(body.length),
        ...(!legacy ? { "x-open-bot-website-viewer": "1" } : {}),
      },
    })
    const result = await websiteOwner(
      req,
      db as unknown as Db,
      { emit: () => {} } as unknown as import("./events").EventHub,
      id,
      "user",
      browser,
      dashboard,
      () => {},
    )
    return result.json()
  }
  expect(await status("old-tab", true)).toEqual({ state: "interrupted" })
  expect(await status("tab")).toMatchObject({ state: "ready" })
  expect(await status("other")).toMatchObject({ state: "otherDevice" })
  closed = true
  await Bun.sleep(1150)
  expect(hasWebsiteBrowser(id)).toBe(false)
  expect(close).toHaveBeenCalledTimes(1)
  expect(db.answerQuestion).toHaveBeenCalledTimes(1)
  expect(await status("other")).toEqual({ state: "gone" })
  expect(await status("tab")).toEqual({
    state: "stopped",
    privateLogin: true,
    reason: "closed",
  })
})

test("the owner's second account change opens fresh manual sign-in without reporting a changed site", async () => {
  for (const state of ["password", "review"] as const) {
    const { call, s, commands, row } = fixture("username")
    await call("status")
    s.state = state
    s.attempts = 2
    row.username = "previous"
    expect(await call("correct")).toMatchObject({
      state: "manual_ready",
      reason: "different_account",
      attemptsUsed: 2,
    })
    expect(commands).not.toContain("discover")
    expect(row.username).toBeUndefined()
    expect(await call("manual")).toMatchObject({
      state: "manual",
      readOnly: false,
    })
    expect(commands.filter((c) => c === "discover")).toHaveLength(1)
    expect(commands).not.toContain("login")
  }
})
