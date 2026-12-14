import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import * as daemonModule from "./desktop-daemon"
import { HttpError } from "./http-error"
import {
  handleSetup,
  initializeSetup,
  LAYA_SESSION_TITLE,
  layaSystemPrompt,
  setupMe,
  setupState,
} from "./setup"

const admin: User = {
  id: "u1",
  email: "u1@localhost",
  passwordHash: "x",
  role: "admin",
  createdAt: 1,
  mustChangePassword: false,
  disabled: false,
}

function freshDb() {
  return openDatabase(
    join(mkdtempSync(join(tmpdir(), "ob-setup-")), "b.sqlite"),
  )
}

function call(
  db: Db,
  user: User,
  method: string,
  path: string,
  body?: unknown,
) {
  return handleSetup(
    new Request(`http://test${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    new URL(`http://test${path}`),
    db,
    user,
  )
}

function user(partial: Partial<User> & Pick<User, "id" | "role">): User {
  return {
    email: `${partial.id}@localhost`,
    passwordHash: "x",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
    ...partial,
  } as User
}

describe("setupState", () => {
  test("a fresh instance requires setup", () => {
    const db = freshDb()
    expect(setupState(db).required).toBe(false)
    initializeSetup(db)
    expect(setupState(db).required).toBe(true)
    expect(setupMe(db)).toEqual({
      required: true,
      voiceMode: "off",
      skipped: [],
      step: "welcome",
    })
  })

  test("selecting a model never silently completes a new installation", () => {
    const db = freshDb()
    initializeSetup(db)
    db.createUser(user({ id: "u1", role: "user" }))
    db.ensureDesktop({
      userId: "u1",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: "openai",
      selectedModel: "gpt",
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const state = setupState(db)
    expect(state.required).toBe(true)
    expect(state.completedAt).toBeNull()
  })

  test("team auth snapshot or team mode counts as configured", () => {
    const db = freshDb()
    db.setSetting("team_opencode_auth", '{"entries":{},"capturedAt":1}')
    expect(setupState(db).required).toBe(false)
    const db2 = freshDb()
    db2.setSetting("team_config", JSON.stringify({ mode: "team" }))
    expect(setupState(db2).required).toBe(false)
  })

  test("PUT state validates and persists voice mode and skips", async () => {
    const db = freshDb()
    db.createUser(admin)
    const bad = await call(db, admin, "PUT", "/api/setup/state", {
      voiceMode: "loud",
    })
    expect(bad.status).toBe(400)
    const ok = await call(db, admin, "PUT", "/api/setup/state", {
      voiceMode: "laya",
      skipped: ["media", "media"],
    })
    const body = (await ok.json()) as { voiceMode: string; skipped: string[] }
    expect(body.voiceMode).toBe("laya")
    expect(body.skipped).toEqual(["media"])
    expect(setupState(db).voiceMode).toBe("laya")
  })

  test("complete stamps and un-stamps", async () => {
    const db = freshDb()
    db.createUser(admin)
    const done = await call(db, admin, "PUT", "/api/setup/state", {
      completed: true,
    })
    expect(((await done.json()) as { required: boolean }).required).toBe(false)
    const reopened = await call(db, admin, "PUT", "/api/setup/state", {
      completed: false,
    })
    expect(((await reopened.json()) as { required: boolean }).required).toBe(
      true,
    )
  })

  test("non-admin is refused before any state read", async () => {
    const db = freshDb()
    const member = user({ id: "u2", role: "user" })
    db.createUser(member)
    expect(call(db, member, "GET", "/api/setup")).rejects.toBeInstanceOf(
      HttpError,
    )
  })
})

describe("handleSetup laya chat", () => {
  afterEach(() => {
    Bun.gc(false)
  })

  test("sends through a lazily created hidden session and reads the reply", async () => {
    const db = freshDb()
    db.createUser(admin)
    let created = 0
    let fail = false
    const prompts: string[] = []
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const route = new URL(req.url).pathname
        if (route === "/session") {
          const body = (await req.json()) as { title?: string }
          expect(body.title).toBe(LAYA_SESSION_TITLE)
          return Response.json({ id: `ses_${++created}` })
        }
        if (route === "/session/ses_1") return Response.json({ id: "ses_1" })
        if (route === "/session/ses_1" && req.method === "PATCH")
          return Response.json({})
        if (route.endsWith("/message") && req.method === "POST") {
          const body = (await req.json()) as {
            parts: { text: string }[]
            system: string
          }
          expect(body.system).toContain("setup assistant")
          expect(body.system).toContain('step "viking"')
          prompts.push(body.parts[0].text)
          return Response.json({
            info: {
              role: "assistant",
              time: { completed: 2 },
              error: fail ? { name: "ModelError" } : undefined,
            },
            parts: [{ type: "text", text: "Bien sûr, maître." }],
          })
        }
        return new Response(null, { status: 404 })
      },
    })
    const spy = spyOn(daemonModule, "resolveDesktopDaemon").mockResolvedValue({
      ready: true,
      phase: "running",
      base: upstream.url.origin,
      headers: { authorization: "test" },
    } as never)
    try {
      const sent = await call(db, admin, "POST", "/api/setup/laya", {
        text: "Comment je configure OpenViking ?",
        step: "viking",
      })
      expect(sent.status).toBe(200)
      expect(prompts).toHaveLength(1)
      expect(await sent.json()).toEqual({ text: "Bien sûr, maître." })
      expect(db.getSetting("setup_laya:u1")).toBe("ses_1")
      fail = true
      await expect(
        call(db, admin, "POST", "/api/setup/laya", {
          text: "merci",
          step: "viking",
        }),
      ).rejects.toMatchObject({ status: 502 })
      expect(created).toBe(1)
    } finally {
      spy.mockRestore()
      upstream.stop(true)
    }
  })

  test("a dead desktop refuses with the daemon's status", async () => {
    const db = freshDb()
    db.createUser(admin)
    const spy = spyOn(daemonModule, "resolveDesktopDaemon").mockResolvedValue({
      ready: false,
      status: 503,
      error: "desktop asleep",
    } as never)
    try {
      expect(
        call(db, admin, "POST", "/api/setup/laya", {
          text: "hi",
          step: "chat",
        }),
      ).rejects.toMatchObject({ status: 503 })
    } finally {
      spy.mockRestore()
    }
  })
})

test("layaSystemPrompt is language- and step-scoped and refuses secrets", () => {
  const fr = layaSystemPrompt("fr", "chat")
  expect(fr).toContain("French")
  expect(fr).toContain('step "chat"')
  expect(fr).toContain("Never ask for an API key")
  expect(layaSystemPrompt("en", "voice")).toContain("English")
})
