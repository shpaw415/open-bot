import { afterEach, expect, test } from "bun:test"
import { sha256 } from "../passwords"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { handoffAccess, matchesHandoffWorkspace } from "./handoff"
import { chatFingerprint } from "./handoff-chat"
import { handoffUri, matchesHandoffMemory } from "./memory"
import { binding } from "./protocol"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const close of cleanups.splice(0)) close()
})

function setup() {
  const { db, store, request, close } = fixture()
  cleanups.push(close)
  const owner = "bob"
  account(db, owner)
  personalMemory(db, owner)
  store.register({
    id: "next",
    region: "east",
    kinds: ["desktop"],
    cpuMillis: 8000,
    memoryMiB: 16384,
    diskMiB: 10000,
    volumeSlots: 3,
  })
  const volumes = ["profile", "tools", "index"]
  const { placement } = store.reserve(
    {
      ...request,
      owner,
      workload: owner,
      volumes,
      pinnedNode: null,
      generation: "old",
    },
    ["node"],
  )
  store.desktopIntent(placement, "sleeping")
  store.observe("node", "old", "sleeping", "sleeping", 1)
  const reserved = store.reserveMove(
    {
      owner,
      source: "old",
      generation: "new",
      revision: 1,
      node: "node",
      destination: "next",
      home: "profile",
      usrLocal: "tools",
      personalMemory: "index",
    },
    ["next"],
  )
  store.stopped("node", "old")
  const { move } = store.commitMove(
    {
      ...reserved.move,
      detached: volumes,
      sourceRemoved: true,
      destinationVerified: true,
    },
    ["next"],
  )
  const row = store.started("next", "new")
  const digest = binding(row)
  const services = {
    chat: "/chat",
    memory: "/memory",
    screen: "/screen",
    files: "/files",
  }
  const grant = {
    owner,
    generation: "new",
    digest,
    lifecycle: "/lifecycle",
    services,
  }
  const host = {
    node: "next",
    grants: [grant],
    port: 2222,
    address: "127.0.0.1",
    knownHosts: "/known",
    user: "pilot",
  }
  const approval = {
    move,
    digest,
    revision: 0,
    expiresAt: Date.now() + 60000,
    workspaceSha256: sha256("file"),
    memorySha256: sha256("memory"),
  }
  let allowed = true
  const access = (value: unknown = approval, withChat = false) =>
    handoffAccess(db, [host], value, () => allowed, withChat)
  return {
    db,
    store,
    row,
    move,
    grant,
    approval,
    access,
    withdraw: () => {
      allowed = false
    },
  }
}

test("requires the committed row, role mapping, current revision, dedicated keys and independent expiring fingerprints", () => {
  const { access, grant, approval, move } = setup()
  expect(access().authorized()).toBe(true)
  for (const patch of [
    { move: { ...move, state: "reserved" } },
    { move: { ...move, source: "earlier" } },
    { move: { ...move, home: move.usrLocal, usrLocal: move.home } },
    { revision: 2 },
    { digest: "0".repeat(64) },
    { extra: true },
    { workspaceSha256: approval.memorySha256 },
    { memorySha256: "short" },
    { expiresAt: Date.now() - 1 },
    { expiresAt: Date.now() + 16 * 60_000 },
  ])
    expect(() => access({ ...approval, ...patch })).toThrow()
  grant.services.files = grant.services.memory
  expect(() => access()).toThrow()
  Reflect.deleteProperty(grant.services, "files")
  expect(() => access()).toThrow()
})

test("a revoked check stays withdrawn through re-enable and cannot follow a later revision", () => {
  const { access, db, store, row } = setup()
  const check = access()
  db.setDisabled("bob", true)
  expect(check.authorized()).toBe(false)
  db.setDisabled("bob", false)
  expect(check.authorized()).toBe(false)
  const before = access()
  store.desktopIntent(row, "sleeping")
  expect(before.authorized()).toBe(false)
  expect(() => access()).toThrow()
})

test("withdrawal, team mode and provider changes retire a running check", () => {
  const { access, db, withdraw } = setup()
  const probe = access()
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect(probe.authorized()).toBe(false)
  db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
  const next = access()
  const provider = db.getVikingProvider("bob")
  if (!provider) throw Error("missing fixture provider")
  db.setUserVikingProvider("bob", { ...provider, embedModel: "replacement" })
  expect(next.authorized()).toBe(false)
  const last = access()
  withdraw()
  expect(last.authorized()).toBe(false)
})

test("only one exact indexed personal marker counts, with every hit scoped and checked", () => {
  const marker = `Open Bot handoff ${crypto.randomUUID()}`
  const hit = { uri: handoffUri, abstract: marker }
  const matches = (...memories: unknown[]) =>
    matchesHandoffMemory(
      { status: "ok", result: { memories } },
      sha256(marker),
      ["secret"],
    )
  expect(matches(hit)).toBe(true)
  expect(matches()).toBe(false)
  expect(matches(hit, hit)).toBe(false)
  expect(matches({ ...hit, abstract: `${marker} ` })).toBe(false)
  expect(matches({ ...hit, uri: `${handoffUri}x` })).toBe(false)
  expect(matches({ uri: handoffUri, content: marker })).toBe(false)
  expect(() =>
    matches(hit, { ...hit, uri: "viking://user/other/memories/example.md" }),
  ).toThrow()
  expect(() => matches(hit, { ...hit, abstract: "secret" })).toThrow()
  expect(() => matches(...Array(7).fill(hit))).toThrow()
})

test("workspace bytes must be an independent lowercase UUID v4 even if the supplied hashes match", () => {
  const nonce = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  const check = (value: string, memory = crypto.randomUUID()) =>
    matchesHandoffWorkspace(
      Buffer.from(value),
      sha256(value),
      sha256(`Open Bot handoff ${memory}`),
    )
  expect(check(nonce)).toBe(true)
  expect(check(nonce, nonce)).toBe(false)
  for (const invalid of [
    nonce.toUpperCase(),
    nonce.replace("-4", "-5"),
    `${nonce}\n`,
    "x".repeat(36),
  ])
    expect(check(invalid)).toBe(false)
})

test("chat verification needs an explicit mode, a distinct digest and an eligible thread throughout", () => {
  const { db, approval, access } = setup()
  const check = {
    ...approval,
    thread: "ses_demo",
    chatSha256: sha256("history"),
  }
  expect(() => access(check)).toThrow()
  expect(() => access(approval, true)).toThrow()
  for (const patch of [
    { thread: "ses_demo/../other" },
    { thread: ["ses_demo"] },
    { thread: null },
    { chatSha256: approval.memorySha256 },
    { chatSha256: approval.workspaceSha256 },
    { chatSha256: "not a fingerprint" },
  ])
    expect(() => access({ ...check, ...patch }, true)).toThrow()
  const probe = access(check, true)
  expect(probe.chat?.source).toBe(approval.move.source)
  expect(probe.authorized()).toBeTrue()
  db.createSandboxThread({
    id: "box",
    userId: "bob",
    sessionId: check.thread,
    profileId: null,
    profile: "{}",
    container: "box",
    network: "net",
    tokenHash: "hash",
    state: "destroyed",
    createdAt: 1,
    expiresAt: 2,
    lastActiveAt: 1,
  })
  expect(probe.authorized()).toBeFalse()
  expect(() => access(check, true)).toThrow()
  expect(access().authorized()).toBeTrue()
})

test("only outstanding deletions of the approved conversation retire the check", () => {
  const { db, approval, access } = setup()
  const check = {
    ...approval,
    thread: "ses_demo",
    chatSha256: sha256("history"),
  }
  const job = {
    userId: "bob",
    id: "batch",
    ids: ["ses_other", check.thread],
    done: 0,
    failed: [],
    phase: "queued" as const,
    expiresAt: null,
  }
  db.saveThreadDeletion({ ...job, ids: ["ses_other"] })
  const probe = access(check, true)
  db.saveThreadDeletion({ ...job, done: 2, expiresAt: Date.now() + 60000 })
  expect(probe.authorized()).toBeTrue()
  db.saveThreadDeletion({ ...job, done: 1 })
  expect(probe.authorized()).toBeFalse()
  expect(() => access(check, true)).toThrow()
  db.clearThreadDeletion(job.userId)
  expect(probe.authorized()).toBeFalse()
  expect(access(check, true).authorized()).toBeTrue()
})

test("an outstanding agent question blocks chat evidence until continuation settles", () => {
  const { db, approval, access } = setup()
  const check = {
    ...approval,
    thread: "ses_demo",
    chatSha256: sha256("history"),
  }
  const probe = access(check, true)
  db.createAgentQuestion({
    id: "ask",
    userId: "bob",
    threadId: check.thread,
    source: "thread",
    runId: "run",
    messageId: "msg",
    label: "Agent",
    spec: {
      kind: "approval",
      title: "Publish",
      question: "Publish?",
      context: "",
      options: [],
      recommended: null,
    },
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  })
  expect(probe.authorized()).toBeFalse()
  expect(() => access(check, true)).toThrow()
  expect(db.answerQuestion("ask", "bob", "Yes")).toBeTruthy()
  expect(() => access(check, true)).toThrow()
  db.clearThreadQuestions("bob", check.thread)
  expect(probe.authorized()).toBeFalse()
  expect(access(check, true).authorized()).toBeTrue()
})

test("chat evidence covers the full exchange and binds its owner, source and session", async () => {
  const { db } = setup()
  async function read(
    owner = "bob",
    source = "old",
    thread = "ses_demo",
    extra = "",
  ) {
    return chatFingerprint(
      db,
      owner,
      source,
      thread,
      () => true,
      async (query) => {
        if (query.kind === "sessions") return [{ id: thread, title: "Hello" }]
        if (query.kind === "status") return {}
        expect(query.session).toBe(thread)
        return [
          {
            info: {
              id: "a",
              role: "user",
              sessionID: thread,
              summary: { diffs: [] },
            },
            parts: [{ type: "text", text: "Hello" }],
          },
          {
            info: {
              id: "b",
              role: "assistant",
              sessionID: thread,
              parentID: "a",
              finish: "stop",
              time: { completed: 3 },
            },
            parts: [
              { type: "tool", state: { output: extra } },
              { type: "text", text: "Bonjour 🌍" },
            ],
          },
        ]
      },
    )
  }
  const expected = await read()
  expect(expected).toMatch(/^[a-f0-9]{64}$/)
  expect(await read()).toBe(expected)
  expect(await read("eve")).not.toBe(expected)
  expect(await read("bob", "older")).not.toBe(expected)
  expect(await read("bob", "old", "ses_other")).not.toBe(expected)
  expect(await read("bob", "old", "ses_demo", "changed")).not.toBe(expected)
})

test("chat evidence rejects incomplete transcripts, redirects, busy threads and withdrawal during any read", async () => {
  const { db } = setup()
  const thread = "ses_demo"
  const message = (role: string) => ({
    info: { sessionID: thread, id: role, role },
    parts: [{ type: "text", text: "hello" }],
  })
  const user = message("user")
  const assistant = {
    ...message("assistant"),
    info: {
      ...message("assistant").info,
      parentID: "user",
      finish: "stop",
      time: { completed: 3 },
    },
  }
  const rows = [{ id: thread, title: "Chat" }]
  const messages = [user, assistant]
  const busy = { [thread]: { type: "busy" } }
  const verify = (responses: unknown[], revoke = 0) => {
    let calls = 0
    return chatFingerprint(
      db,
      "bob",
      "old",
      thread,
      () => !revoke || calls < revoke,
      async () => responses[calls++],
    )
  }
  for (const status of [{}, { [thread]: { type: "idle" } }]) {
    await expect(verify([rows, status, messages, status])).resolves.toMatch(
      /^[a-f0-9]{64}$/,
    )
    // The earlier exchange must not stand in for a missing second reply.
    const followup = { ...user, info: { ...user.info, id: "followup" } }
    const replyTo = (parentID: string) => ({
      ...assistant,
      info: { ...assistant.info, id: "reply", parentID },
    })
    const twoTurns = (parentID: string) =>
      verify([rows, status, [...messages, followup, replyTo(parentID)], status])
    await expect(twoTurns(followup.info.id)).resolves.toMatch(/^[a-f0-9]{64}$/)
    await expect(twoTurns(user.info.id)).rejects.toThrow()
    for (const patch of [
      { finish: undefined },
      { time: {} },
      { time: { completed: Infinity } },
      { parentID: "other" },
      { summary: true },
      { summary: { diffs: [] } },
      { error: {} },
      { finish: "tool-calls" },
    ]) {
      const reply = { ...assistant, info: { ...assistant.info, ...patch } }
      await expect(
        verify([rows, status, [user, reply], status]),
      ).rejects.toThrow()
    }
  }
  for (const flag of ["synthetic", "ignored"]) {
    const parts = [{ type: "text", text: "hidden", [flag]: true }]
    await expect(
      verify([rows, {}, [{ ...user, parts }, assistant], {}]),
    ).rejects.toThrow()
    await expect(
      verify([rows, {}, [user, { ...assistant, parts }], {}]),
    ).rejects.toThrow()
  }
  for (const bad of [
    [],
    [assistant],
    [user],
    [assistant, user],
    [user, user, assistant],
    [user, { ...assistant, parts: [] }],
    [
      user,
      { ...assistant, info: { ...assistant.info, sessionID: "ses_other" } },
    ],
    [
      user,
      {
        ...assistant,
        parts: [{ type: "text", text: "hi", messageID: "wrong" }],
      },
    ],
  ])
    await expect(verify([rows, {}, bad, {}])).rejects.toThrow()
  for (const bad of [
    [],
    [{ ...rows[0], parentID: "ses_parent" }],
    [{ id: thread, title: "worker:x" }],
  ])
    await expect(verify([bad, {}, messages, {}])).rejects.toThrow()
  await expect(verify([rows, busy, messages, {}])).rejects.toThrow()
  await expect(verify([rows, {}, messages, busy])).rejects.toThrow()
  for (let revoke = 1; revoke <= 4; revoke++)
    await expect(verify([rows, {}, messages, {}], revoke)).rejects.toThrow()
})
