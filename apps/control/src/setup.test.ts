import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import * as daemonModule from "./desktop-daemon"
import { everydayAssistant } from "./setup-profile"
import * as targets from "./viking-target"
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
    expect(setupState(db, admin).required).toBe(false)
    initializeSetup(db, admin.id)
    expect(setupState(db, admin).required).toBe(true)
    expect(setupMe(db, admin)).toEqual({
      assistant: undefined,
      required: true,
      voiceMode: "off",
      skipped: [],
      step: "welcome",
    })
  })

  test("selecting a model never silently completes a new installation", () => {
    const db = freshDb()
    initializeSetup(db, admin.id)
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
    const state = setupState(db, admin)
    expect(state.required).toBe(true)
    expect(state.completedAt).toBeNull()
  })

  test("team auth snapshot or team mode counts as configured", () => {
    const db = freshDb()
    db.setSetting("team_opencode_auth", '{"entries":{},"capturedAt":1}')
    expect(setupState(db, admin).required).toBe(false)
    const db2 = freshDb()
    db2.setSetting("team_config", JSON.stringify({ mode: "team" }))
    expect(setupState(db2, admin).required).toBe(false)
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
    expect(setupState(db, admin).voiceMode).toBe("laya")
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

  test("member completion and assistant are private and cannot change admin settings", async () => {
    const db = freshDb()
    const member = user({ id: "u2", role: "user" })
    db.createUser(admin)
    db.setSetting("setup_state", JSON.stringify({ completedAt: null, step: "mode" }))
    db.createUser(member)
    expect(setupState(db,member).required).toBe(false)
    initializeSetup(db,member.id)
    const put = (body:object) => call(db, member, "PUT", "/api/setup/state", body)
    expect((await put({step:"mode"})).status).toBe(400)
    expect((await put({assistant:{guide:"custom",variant:"male",lang:"en"}})).status).toBe(400)
    await put({userId:admin.id,assistant:{guide:"Yuri",variant:"female",lang:"fr"},step:"profile"})
    await put({completed:true})
    expect(setupMe(db,member).required).toBe(false)
    expect(everydayAssistant(db,member.id)).toContain("You are Yuna")
    expect(everydayAssistant(db,admin.id)).toBe("")
    expect(setupMe(db,admin)).toMatchObject({required:true,step:"mode"})
  })

  test("memory is explicit, bounded and scoped to the employee on a team server", async () => {
    const db = freshDb()
    db.createUser(admin)
    const save = (answers:object) => call(db,admin,"PUT","/api/setup/profile",{answers})
    for (const invalid of [{}, {name:" "}, {style:"a".repeat(501)}, {uri:"public"}]) {
      await expect(save(invalid)).rejects.toMatchObject({status:400})
    }
    await expect(save({goals:"Music"})).rejects.toMatchObject({status:409})
    db.setSetting("team_config",JSON.stringify({mode:"team", sharedViking:{enabled:true}, providers:{viking:{embedProvider:"openai",embedModel:"embed",apiKey:"fixture",vlmModel:"model",embedDimension:1536}}}))
    const seen: unknown[] = []
    const upstream = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
      seen.push(await req.json())
      if (seen.length === 2) return Response.json({status:"error",error:{code:"ALREADY_EXISTS"}},{status:409})
      return Response.json({status:seen.length <= 3 ? "ok" : "error"})
    }})
    const spy = spyOn(targets,"resolveVikingTargetForUser").mockResolvedValue({shared:true,baseUrl:upstream.url.origin,headersFor:async()=>({})} as never)
    try {
      expect((await save({name:" Sam ",goals:"Music",style:" "})).status).toBe(200)
      expect(spy).toHaveBeenCalledWith(db,admin.id,"user")
      expect(seen[0]).toMatchObject({mode:"create",uri:`viking://user/${targets.vikingEmployeeUserId(admin.id)}/memories/preferences/open-bot-setup.md`,content:"# Open-bot setup preferences\n- Preferred name: Sam\n- Goals: Music"})
      expect((await save({style:"short"})).status).toBe(200)
      expect(seen[2]).toMatchObject({mode:"replace",content:"# Open-bot setup preferences\n- Preferred response style: short"})
      await expect(save({goals:"Music"})).rejects.toMatchObject({status:503})
      expect(seen).toHaveLength(4)
    } finally {spy.mockRestore();upstream.stop(true)}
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
      await expect(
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
