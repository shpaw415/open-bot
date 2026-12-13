import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, type Desktop, openDatabase, type User } from "@open-bot/db"
import { hashPassword } from "./passwords"
import * as shellModule from "./shell"

// Team mode with the model picker unlocked, through the real HTTP server:
// a member's per-thread model pick is honored while the lock is off, the
// lock itself only ever binds non-admins, and an admin flipping it is
// announced so already-open dashboards drop their cached lock state.

mock.module("./shell", () => ({
  ...shellModule,
  sh: async () => ({ code: 1, stdout: "", stderr: "" }),
}))

const dockerModule = await import("./docker")
let restarts = 0
let fakeOpencode = ""
mock.module("./docker", () => ({
  ...dockerModule,
  startDesktop: async () => {},
  endpoint: async () => fakeOpencode,
  restartOpencode: async () => {
    restarts += 1
  },
}))

const { createServer } = await import("./server")
const { EventHub } = await import("./events")
const { saveTeamConfig } = await import("./team")

const PASSWORD = "correct horse battery"
let db: Db
let server: ReturnType<typeof createServer>
let provider: ReturnType<typeof Bun.serve>
let hub: InstanceType<typeof EventHub>
let base: string
const cookies: Record<string, string> = {}

function captureSocket() {
  const frames: string[] = []
  return {
    socket: {
      send(data: string) {
        frames.push(data)
      },
    },
    frames,
  }
}

function desktopRow(userId: string): Desktop {
  return {
    userId,
    llmToken: `llm-${userId}`,
    opencodePassword: "pw",
    vikingKey: "vk",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 0,
    memoryMb: null,
    diskGb: null,
    cpuCores: null,
    agentStepCap: null,
  }
}

beforeAll(() => {
  process.env.PORT = "0"
  const dir = mkdtempSync(join(tmpdir(), "ob-team-thread-model-"))
  db = openDatabase(join(dir, "test.sqlite"))
  provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname !== "/provider")
        return new Response("nope", { status: 404 })
      return Response.json({
        connected: ["openai", "zai-coding-plan"],
        all: [
          {
            id: "openai",
            models: { "gpt-x": { variants: { low: {}, high: {} } } },
          },
          {
            id: "zai-coding-plan",
            models: { "glm-5.3-flash": { variants: { low: {}, high: {} } } },
          },
        ],
      })
    },
  })
  fakeOpencode = `http://127.0.0.1:${provider.port}`
  for (const [id, role] of [
    ["member", "user"],
    ["owner", "admin"],
  ] as const) {
    const user: User = {
      id,
      email: `${id}@example.com`,
      passwordHash: hashPassword(PASSWORD),
      role,
      createdAt: Date.now(),
      mustChangePassword: false,
      disabled: false,
      marketplaceApiKey: null,
    }
    db.createUser(user)
    db.ensureDesktop(desktopRow(id))
  }
  saveTeamConfig(db, {
    mode: "team",
    lockModelPicker: false,
    providers: {
      chat: { provider: "zai-coding-plan", model: "glm-5.3-flash" },
    },
  })
  hub = new EventHub(async () => null)
  server = createServer(db, {} as never, "127.0.0.1", hub)
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  provider.stop(true)
  for (const id of ["member", "owner"]) hub.forget(id)
})

async function call(
  path: string,
  init: { method?: string; body?: unknown; as?: string } = {},
) {
  return fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.as ? { cookie: cookies[init.as] } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

async function login(as: string) {
  const res = await call("/api/auth/login", {
    method: "POST",
    body: { email: `${as}@example.com`, password: PASSWORD },
  })
  expect(res.status).toBe(200)
  const cookie = res.headers.get("set-cookie") ?? ""
  const match = cookie.match(/ob_session=[^;]+/)
  if (!match) throw new Error("no session cookie")
  cookies[as] = match[0]
}

async function setLock(lockModelPicker: boolean) {
  const res = await call("/api/admin/team", {
    method: "PUT",
    as: "owner",
    body: { lockModelPicker },
  })
  expect(res.status).toBe(200)
  expect((await res.json()).config.lockModelPicker).toBe(lockModelPicker)
}

const overlay = { providerID: "zai-coding-plan", modelID: "glm-5.3-flash" }

describe("team mode, model picker unlocked: per-thread picks", () => {
  test("a non-admin member picks a model on one thread", async () => {
    await login("member")
    restarts = 0
    const before = await call("/api/thread-model?sessionId=s1", {
      as: "member",
    })
    expect(await before.json()).toEqual({
      model: { ...overlay, thinkingEffort: null },
      thread: null,
    })
    const put = await call("/api/model", {
      method: "PUT",
      as: "member",
      body: { providerID: "openai", modelID: "gpt-x", sessionId: "s1" },
    })
    expect(put.status).toBe(200)
    const saved = await put.json()
    expect(saved.thread).toEqual({
      providerID: "openai",
      modelID: "gpt-x",
      thinkingEffort: null,
    })
    expect(saved.model).toMatchObject({
      providerID: "openai",
      modelID: "gpt-x",
    })
    const after = await call("/api/thread-model?sessionId=s1", {
      as: "member",
    })
    expect((await after.json()).model).toMatchObject({
      providerID: "openai",
      modelID: "gpt-x",
    })
    // Another thread still starts from the team default; the desktop
    // default itself is untouched and opencode was not restarted.
    const other = await call("/api/thread-model?sessionId=s2", {
      as: "member",
    })
    expect((await other.json()).model).toMatchObject(overlay)
    const me = await (await call("/api/me", { as: "member" })).json()
    expect(me.model).toMatchObject(overlay)
    expect(restarts).toBe(0)
  })

  test("a member can set a thinking effort on that thread", async () => {
    const put = await call("/api/thinking", {
      method: "PUT",
      as: "member",
      body: { effort: "high", sessionId: "s1" },
    })
    expect(put.status).toBe(200)
    expect((await put.json()).thread).toEqual({
      providerID: "openai",
      modelID: "gpt-x",
      thinkingEffort: "high",
    })
  })

  test("with the lock on the member is refused and reads the team model", async () => {
    await login("owner")
    await setLock(true)
    const put = await call("/api/model", {
      method: "PUT",
      as: "member",
      body: { providerID: "openai", modelID: "gpt-x", sessionId: "s3" },
    })
    expect(put.status).toBe(403)
    expect(await put.json()).toEqual({ error: "team_locked" })
    const read = await call("/api/thread-model?sessionId=s1", {
      as: "member",
    })
    expect(await read.json()).toEqual({
      model: { ...overlay, thinkingEffort: null },
      thread: null,
    })
  })

  test("the admin is never locked, even with the lock on", async () => {
    const put = await call("/api/model", {
      method: "PUT",
      as: "owner",
      body: { providerID: "openai", modelID: "gpt-x", sessionId: "a1" },
    })
    expect(put.status).toBe(200)
    const read = await call("/api/thread-model?sessionId=a1", { as: "owner" })
    expect((await read.json()).thread).toEqual({
      providerID: "openai",
      modelID: "gpt-x",
      thinkingEffort: null,
    })
  })

  test("unlocking again restores the member's stored pick", async () => {
    await setLock(false)
    const read = await call("/api/thread-model?sessionId=s1", {
      as: "member",
    })
    expect(await read.json()).toEqual({
      model: {
        providerID: "openai",
        modelID: "gpt-x",
        thinkingEffort: "high",
      },
      thread: {
        providerID: "openai",
        modelID: "gpt-x",
        thinkingEffort: "high",
      },
    })
  })
})

describe("team changes reach already-open dashboards", () => {
  const member = captureSocket()
  const owner = captureSocket()

  test("a lock change is announced to every user's open dashboard", async () => {
    hub.attach(member.socket, "member")
    hub.attach(owner.socket, "owner")
    await Bun.sleep(50)
    member.frames.length = 0
    owner.frames.length = 0

    await setLock(true)
    await Bun.sleep(50)
    for (const frames of [member.frames, owner.frames]) {
      const types = frames.map((frame) => JSON.parse(frame).type)
      expect(types.filter((type: string) => type === "team.changed")).toEqual([
        "team.changed",
      ])
    }

    // A quota-only save changes nothing the dashboards cache.
    member.frames.length = 0
    owner.frames.length = 0
    const quota = await call("/api/admin/team", {
      method: "PUT",
      as: "owner",
      body: { quotaDefaultTokens: 5000 },
    })
    expect(quota.status).toBe(200)
    await Bun.sleep(50)
    expect(member.frames.map((frame) => JSON.parse(frame).type)).not.toContain(
      "team.changed",
    )
    expect(owner.frames.map((frame) => JSON.parse(frame).type)).not.toContain(
      "team.changed",
    )
  })

  afterAll(() => {
    hub.detach(member.socket)
    hub.detach(owner.socket)
    saveTeamConfig(db, { lockModelPicker: false })
  })
})
