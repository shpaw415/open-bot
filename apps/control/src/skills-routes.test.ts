import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import {
  flushPendingSkills,
  handleSkills,
  type VikingSkills,
} from "./skills-routes"
import type { SkillDetail } from "./viking-skills"

function open() {
  return openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
}

function seedUser(db: ReturnType<typeof openDatabase>, id = "u") {
  db.createUser({
    id,
    email: `${id}@localhost`,
    passwordHash: "hash",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  })
}

function userOf(db: ReturnType<typeof openDatabase>, id = "u") {
  const user = db.userById(id)
  if (!user) throw new Error(`missing user ${id}`)
  return user
}

const hubEvents: { userId: string; type: string }[] = []
const hub = {
  emit(userId: string, event: { type: string }) {
    hubEvents.push({ userId, type: event.type })
  },
} as unknown as EventHub

// In-memory stand-in for the desktop OpenViking client.
function fakeClient() {
  const store = new Map<string, SkillDetail>()
  const client: VikingSkills = {
    async list() {
      return [...store.values()].map(({ name, description }) => ({
        name,
        description,
      }))
    },
    async get(name: string) {
      const hit = store.get(name)
      if (!hit) throw new HttpError(404, "skill not found", "not_found")
      return { ...hit }
    },
    async save(input: SkillDetail, previousName = "") {
      if (previousName && previousName !== input.name) {
        store.delete(previousName)
      } else {
        store.delete(input.name)
      }
      store.set(input.name, { ...input })
      return undefined
    },
    async remove(name: string) {
      store.delete(name)
      return undefined
    },
  } as unknown as VikingSkills
  return { client, store }
}

function req(url: string, method: string, body?: unknown): Request {
  return new Request(`http://control${url}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe("handleSkills", () => {
  test("save stores the skill and emits catalog.changed; get reads it back", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    const call = (url: string, method: string, body?: unknown) =>
      handleSkills(
        req(url, method, body),
        new URL(`http://control${url}`),
        db,
        user,
        hub,
        async () => fake.client,
      )

    const saved = await call("/api/skills", "PUT", {
      name: "logo-cutout",
      description: "Cut a logo out",
      body: "# Logo cutout\n\nsteps",
    })
    expect(saved.status).toBe(200)
    expect(hubEvents.at(-1)).toEqual({
      userId: "u",
      type: "catalog.changed",
    })

    const detail = await call("/api/skills?name=logo-cutout", "GET")
    expect(await detail.json()).toMatchObject({
      name: "logo-cutout",
      description: "Cut a logo out",
      body: "# Logo cutout\n\nsteps",
    })

    const list = await call("/api/skills", "GET")
    const listed = (await list.json()).skills as {
      name: string
      seed: boolean
      group: string | null
    }[]
    const hit = listed.find((skill) => skill.name === "logo-cutout")
    expect(hit?.seed).toBe(false)
    expect(hit?.group).toBeNull()
  })

  test("get warns when an installed skill references missing companion files (#131)", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    // Written straight into OpenViking before the guard: reads must name
    // the dead end instead of letting the agent hit it mid-task.
    fake.store.set("github", {
      name: "github",
      description: "GitHub work",
      body: "Read `references/repo-management.md` before creating a repo.",
    })
    const call = (url: string, method: string, body?: unknown) =>
      handleSkills(
        req(url, method, body),
        new URL(`http://control${url}`),
        db,
        user,
        hub,
        async () => fake.client,
      )
    const detail = await call("/api/skills?name=github", "GET")
    const json = (await detail.json()) as {
      danglingRefs?: string[]
      warning?: string
    }
    expect(json.danglingRefs).toEqual(["references/repo-management.md"])
    expect(json.warning).toContain("references/repo-management.md")
    expect(json.warning).toContain("inline")
  })

  test("rename carries directory membership; delete drops it", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    fake.store.set("old-name", {
      name: "old-name",
      description: "d",
      body: "b",
    })
    db.createCatalogDir({
      id: "dir_1",
      userId: "u",
      kind: "skill",
      label: "Research",
      position: 0,
      createdAt: 1,
    })
    db.setCatalogDirItem("u", "skill", "old-name", "dir_1")
    const call = (url: string, method: string, body?: unknown) =>
      handleSkills(
        req(url, method, body),
        new URL(`http://control${url}`),
        db,
        user,
        hub,
        async () => fake.client,
      )

    const renamed = await call("/api/skills", "PUT", {
      name: "new-name",
      description: "d",
      body: "b",
      previousName: "old-name",
    })
    expect(renamed.status).toBe(200)
    expect(fake.store.has("old-name")).toBe(false)
    expect(fake.store.has("new-name")).toBe(true)
    expect(
      db.catalogDirItems("u", "skill").find((row) => row.name === "new-name")
        ?.dirId,
    ).toBe("dir_1")
    expect(db.catalogDirItems("u", "skill").length).toBe(1)

    await call("/api/skills", "DELETE", { name: "new-name" })
    expect(db.catalogDirItems("u", "skill").length).toBe(0)
    expect(hubEvents.at(-1)).toEqual({
      userId: "u",
      type: "catalog.changed",
    })
  })

  test("a quota-blocked save is stored pending, reads back, and syncs on later get (#135)", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    let quotaBlocked = true
    const flaky = {
      ...fake.client,
      async save(input: SkillDetail, previousName = "") {
        if (quotaBlocked)
          throw new HttpError(429, "model quota exceeded", "viking_skills")
        return fake.client.save(input, previousName)
      },
    } as VikingSkills
    const call = (url: string, method: string, body?: unknown) =>
      handleSkills(
        req(url, method, body),
        new URL(`http://control${url}`),
        db,
        user,
        hub,
        async () => flaky,
      )

    const saved = await call("/api/skills", "PUT", {
      name: "quota-skill",
      description: "Saved under quota",
      body: "# Quota\n\nsteps",
    })
    expect(saved.status).toBe(200)
    const receipt = (await saved.json()) as Record<string, unknown>
    expect(receipt.status).toBe("pending")
    expect(receipt.pending).toBe(true)
    expect(fake.store.has("quota-skill")).toBe(false)
    expect(db.pendingSkill("u", "quota-skill")?.body).toContain("steps")

    // Read-back serves the durable pending copy while OpenViking still 429s.
    const pendingRead = await call("/api/skills?name=quota-skill", "GET")
    expect(pendingRead.status).toBe(200)
    const pendingDetail = (await pendingRead.json()) as Record<string, unknown>
    expect(pendingDetail.body).toContain("steps")
    expect(pendingDetail.pending).toBe(true)
    await flushPendingSkills(db, user, async () => flaky)

    // Once quota clears, the next get flushes the pending save upstream.
    quotaBlocked = false
    const synced = await call("/api/skills?name=quota-skill", "GET")
    expect(synced.status).toBe(200)
    await flushPendingSkills(db, user, async () => flaky)
    expect(fake.store.get("quota-skill")?.body).toContain("steps")
    expect(db.pendingSkill("u", "quota-skill")).toBeNull()

    // A non-retryable rejection stores nothing pending.
    const bad = {
      ...fake.client,
      async save() {
        throw new HttpError(400, "skill is invalid", "skill_invalid")
      },
    } as VikingSkills
    const rejected = await handleSkills(
      req("/api/skills", "PUT", {
        name: "bad-skill",
        description: "d",
        body: "b",
      }),
      new URL("http://control/api/skills"),
      db,
      user,
      hub,
      async () => bad,
    )
    expect(rejected.status).toBe(400)
    expect(db.pendingSkill("u", "bad-skill")).toBeNull()
  })

  test("save acknowledges durable input before client acquisition and pending get/list remain available", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    const gate = Promise.withResolvers<VikingSkills>()
    const makeClient = () => gate.promise
    const call = (url: string, method: string, body?: unknown) =>
      handleSkills(
        req(url, method, body),
        new URL(`http://control${url}`),
        db,
        user,
        hub,
        makeClient,
      )
    try {
      const saved = await Promise.race([
        call("/api/skills", "PUT", {
          name: "offline-skill",
          description: "d",
          body: "accepted body",
        }),
        Bun.sleep(1500).then(() => {
          throw new Error("save waited on client acquisition")
        }),
      ])
      expect((await saved.json()).pending).toBe(true)
      expect(db.pendingSkill("u", "offline-skill")?.body).toBe("accepted body")
      const read = await call("/api/skills?name=offline-skill", "GET")
      expect(await read.json()).toMatchObject({
        body: "accepted body",
        pending: true,
      })
      const list = await call("/api/skills", "GET")
      expect(await list.json()).toMatchObject({
        partial: true,
        skills: [{ name: "offline-skill", pending: true }],
      })
    } finally {
      gate.resolve(fake.client)
      await flushPendingSkills(db, user, async () => fake.client)
    }
    expect(fake.store.get("offline-skill")?.body).toBe("accepted body")
  })

  test("older sync failures cannot overwrite or delete a newer accepted edit", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    const first = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let active = 0
    let peak = 0
    const client = {
      ...fake.client,
      async save(input: SkillDetail, previousName = "") {
        active++
        peak = Math.max(peak, active)
        try {
          if (input.body === "old") {
            entered.resolve()
            await first.promise
            throw new HttpError(429, "old write failed", "quota")
          }
          return await fake.client.save(input, previousName)
        } finally {
          active--
        }
      },
    } as VikingSkills
    const call = (body: string) =>
      handleSkills(
        req("/api/skills", "PUT", {
          name: "serial-skill",
          description: "d",
          body,
        }),
        new URL("http://control/api/skills"),
        db,
        user,
        hub,
        async () => client,
      )
    const older = call("old")
    await entered.promise
    expect((await (await older).json()).pending).toBe(true)
    const newer = await call("new")
    expect((await newer.json()).pending).toBe(true)
    const accepted = db.pendingSkill("u", "serial-skill")
    expect(accepted?.body).toBe("new")
    expect(accepted?.lastError).toBe("")
    first.resolve()
    await flushPendingSkills(db, user, async () => client)
    expect(peak).toBe(1)
    expect(fake.store.get("serial-skill")?.body).toBe("new")
    expect(db.pendingSkill("u", "serial-skill")).toBeNull()
  })

  test("unconfirmed upstream writes retain local reads and reconcile without replacing again", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    let writes = 0
    const client = {
      ...fake.client,
      async save() {
        writes++
        return { confirmed: false }
      },
    } as VikingSkills
    const input = {
      name: "indexing-skill",
      description: "d",
      body: "---\r\nname: indexing-skill\r\n---\r\n\r\nindexed later\r\n",
    }
    const saved = await handleSkills(
      req("/api/skills", "PUT", input),
      new URL("http://control/api/skills"),
      db,
      user,
      hub,
      async () => client,
    )
    expect((await saved.json()).pending).toBe(true)
    expect(db.pendingSkill("u", input.name)?.body).toBe(input.body)
    await flushPendingSkills(db, user, async () => client)
    expect(writes).toBe(1)
    expect(db.pendingSkill("u", input.name)).not.toBeNull()
    fake.store.set(input.name, { ...input, body: "indexed later" })
    await flushPendingSkills(db, user, async () => client)
    expect(writes).toBe(1)
    expect(db.pendingSkill("u", input.name)).toBeNull()
  })

  test("a save accepted during an upstream read overrides its stale not-found", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    const remoteRead = Promise.withResolvers<SkillDetail>()
    const saveGate = Promise.withResolvers<void>()
    const readEntered = Promise.withResolvers<void>()
    const client = {
      ...fake.client,
      async get() {
        readEntered.resolve()
        return remoteRead.promise
      },
      async save(input: SkillDetail) {
        await saveGate.promise
        return fake.client.save(input)
      },
    } as VikingSkills
    const read = handleSkills(
      req("/api/skills?name=racing-skill", "GET"),
      new URL("http://control/api/skills?name=racing-skill"),
      db,
      user,
      hub,
      async () => client,
    )
    await readEntered.promise
    const saved = await handleSkills(
      req("/api/skills", "PUT", {
        name: "racing-skill",
        description: "d",
        body: "newly accepted",
      }),
      new URL("http://control/api/skills"),
      db,
      user,
      hub,
      async () => client,
    )
    expect((await saved.json()).pending).toBe(true)
    remoteRead.reject(new HttpError(404, "replacement gap", "not_found"))
    expect(await (await read).json()).toMatchObject({
      body: "newly accepted",
      pending: true,
    })
    saveGate.resolve()
    await flushPendingSkills(db, user, async () => client)
  })

  test("revision-conditional DB completions preserve newer bodies and attempt metadata", () => {
    const db = open()
    seedUser(db)
    const row = {
      userId: "u",
      name: "cas-skill",
      previousName: "",
      description: "d",
      body: "old",
      attempts: 0,
      lastError: "",
      createdAt: 1,
      updatedAt: 1,
    }
    db.setPendingSkill(row)
    db.setPendingSkill({ ...row, body: "new", updatedAt: 2 })
    expect(db.updatePendingSkillAttempt(row, "stale error")).toBe(false)
    expect(db.deletePendingSkillRevision(row)).toBe(false)
    expect(db.pendingSkill("u", row.name)).toMatchObject({
      body: "new",
      updatedAt: 2,
      lastError: "",
      attempts: 0,
    })
    expect(db.pendingSkillUserIds()).toEqual(["u"])
  })

  test("background save and reconciliation acquire a passive client rather than awaiting their own wake hook", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    const factory = async (options?: { wake?: boolean }) => {
      expect(options?.wake).toBe(false)
      return fake.client
    }
    const saved = await handleSkills(
      req("/api/skills", "PUT", {
        name: "passive-skill",
        description: "d",
        body: "body",
      }),
      new URL("http://control/api/skills"),
      db,
      user,
      hub,
      factory,
    )
    expect(saved.status).toBe(200)
    await flushPendingSkills(db, user, factory)
    expect(fake.store.get("passive-skill")?.body).toBe("body")
  })

  test("delete waits for the active writer and prevents a new writer from resurrecting it", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const client = {
      ...fake.client,
      async save(input: SkillDetail) {
        entered.resolve()
        await gate.promise
        return fake.client.save(input)
      },
    } as VikingSkills
    const call = (method: string, body: unknown) =>
      handleSkills(
        req("/api/skills", method, body),
        new URL("http://control/api/skills"),
        db,
        user,
        hub,
        async () => client,
      )
    const save = call("PUT", {
      name: "deleted-skill",
      description: "d",
      body: "body",
    })
    await entered.promise
    expect((await (await save).json()).pending).toBe(true)
    const deletion = call("DELETE", { name: "deleted-skill" })
    // Let DELETE parse its body and acquire the mutation guard.
    await Bun.sleep(0)
    const raced = await call("PUT", {
      name: "deleted-skill",
      description: "d",
      body: "new",
    })
    expect(raced.status).toBe(409)
    gate.resolve()
    expect((await deletion).status).toBe(200)
    await flushPendingSkills(db, user, async () => client)
    expect(fake.store.has("deleted-skill")).toBe(false)
    expect(db.pendingSkill("u", "deleted-skill")).toBeNull()
  })

  test("a late hard rejection remains readable with a diagnostic and is not repeatedly resubmitted", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()
    const gate = Promise.withResolvers<void>()
    let attempts = 0
    const client = {
      ...fake.client,
      async save() {
        attempts++
        await gate.promise
        throw new HttpError(
          400,
          "remote validator rejected it",
          "skill_invalid",
        )
      },
    } as VikingSkills
    const saved = await handleSkills(
      req("/api/skills", "PUT", {
        name: "rejected-skill",
        description: "d",
        body: "authored body",
      }),
      new URL("http://control/api/skills"),
      db,
      user,
      hub,
      async () => client,
    )
    expect((await saved.json()).pending).toBe(true)
    gate.resolve()
    await flushPendingSkills(db, user, async () => client)
    expect(db.pendingSkill("u", "rejected-skill")).toMatchObject({
      body: "authored body",
      lastError: expect.stringContaining("rejected this revision"),
    })
    expect(attempts).toBe(1)
  })

  test("invalid names and bodies are rejected without touching OpenViking", async () => {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const fake = fakeClient()

    const reserved = await handleSkills(
      req("/api/skills", "PUT", {
        name: "cron",
        description: "d",
        body: "b",
      }),
      new URL("http://control/api/skills"),
      db,
      user,
      hub,
      async () => fake.client,
    )
    expect(reserved.status).toBe(400)

    const missingDescription = await handleSkills(
      req("/api/skills", "PUT", {
        name: "okay-name",
        description: "",
        body: "b",
      }),
      new URL("http://control/api/skills"),
      db,
      user,
      hub,
      async () => {
        throw new Error("must not be called")
      },
    )
    expect(missingDescription.status).toBe(400)
    expect(fake.store.size).toBe(0)
  })
})
