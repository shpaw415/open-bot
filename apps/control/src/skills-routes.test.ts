import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { packSkillRuntimeName } from "./pack-resources-desktop"
import { type Catalog, catalogKey } from "./pack-state"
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

    db.createInstalledPlugin({
      id: "demo", pluginId: "demo", userId: user.id, enabled: true, version: "1.0.0",
      createdAt: 1, updatedAt: 1, readme: null, manifest: "{}",
      applied: JSON.stringify({warnings: ['persona "Art" allows unknown skill "logo-cutout"', 'persona "Art" allows unknown skill "other"']}),
    })
    const detail = await call("/api/skills?name=logo-cutout", "GET")
    expect(db.installedPlugin(user.id, "demo")?.applied.warnings).toEqual(['persona "Art" allows unknown skill "other"'])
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

describe("skill read receipts", () => {
  // Tight budgets: the reconcile-first wait and the read retry are exercised
  // without real delays.
  const budgets = {
    reconcile: process.env.OPEN_BOT_SKILL_RECONCILE_BUDGET_MS,
    retry: process.env.OPEN_BOT_SKILL_READ_RETRY_MS,
  }
  beforeEach(() => {
    process.env.OPEN_BOT_SKILL_RECONCILE_BUDGET_MS = "40"
    process.env.OPEN_BOT_SKILL_READ_RETRY_MS = "1"
  })
  afterEach(() => {
    for (const [key, value] of [
      ["OPEN_BOT_SKILL_RECONCILE_BUDGET_MS", budgets.reconcile],
      ["OPEN_BOT_SKILL_READ_RETRY_MS", budgets.retry],
    ] as const)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
  })

  function harness(client: VikingSkills) {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const call = (url: string, method: string, body?: unknown) =>
      handleSkills(
        req(url, method, body),
        new URL(`http://control${url}`),
        db,
        user,
        hub,
        async () => client,
      )
    return { db, user, call }
  }

  test("a pending read reconciles first: a revision that landed answers synced, not the stale failure (#234)", async () => {
    const fake = fakeClient()
    let failOnce = true
    const flaky = {
      ...fake.client,
      async save(input: SkillDetail, previousName = "") {
        if (failOnce) {
          failOnce = false
          throw new HttpError(429, "model quota exceeded", "viking_skills")
        }
        return fake.client.save(input, previousName)
      },
    } as VikingSkills
    const { db, call } = harness(flaky)
    const saved = (await (
      await call("/api/skills", "PUT", {
        name: "late-landing",
        description: "d",
        body: "# Late\n\nlanded anyway",
      })
    ).json()) as Record<string, unknown>
    expect(saved).toMatchObject({ state: "accepted", pending: true })
    expect(db.pendingSkill("u", "late-landing")?.lastError).toContain(
      "model quota exceeded",
    )

    // The write completes server-side after the client gave up: one read now
    // proves it, so the answer is the plain synced skill.
    fake.store.set("late-landing", {
      name: "late-landing",
      description: "d",
      body: "# Late\n\nlanded anyway",
    })
    const read = await call("/api/skills?name=late-landing", "GET")
    expect(read.status).toBe(200)
    const detail = (await read.json()) as Record<string, unknown>
    expect(detail).toMatchObject({
      state: "synced",
      body: "# Late\n\nlanded anyway",
    })
    expect(detail.pending).toBeUndefined()
    expect(detail.syncError).toBeUndefined()
    expect(db.pendingSkill("u", "late-landing")).toBeNull()
  })

  test("a pending read that cannot reconcile yet keeps the durable copy and names the sync state", async () => {
    const fake = fakeClient()
    const blocked = {
      ...fake.client,
      async save() {
        throw new HttpError(429, "model quota exceeded", "viking_skills")
      },
    } as VikingSkills
    const { db, call } = harness(blocked)
    await call("/api/skills", "PUT", {
      name: "waiting-skill",
      description: "d",
      body: "accepted body",
    })
    const read = await call("/api/skills?name=waiting-skill", "GET")
    expect(read.status).toBe(200)
    const detail = (await read.json()) as {
      body: string
      state: string
      pending: boolean
      sync: Record<string, unknown>
    }
    expect(detail.body).toBe("accepted body")
    expect(detail.state).toBe("accepted")
    expect(detail.pending).toBe(true)
    expect(detail.sync).toMatchObject({ status: "retrying" })
    expect(String(detail.sync.lastError)).toContain("model quota exceeded")
    expect(db.pendingSkill("u", "waiting-skill")).not.toBeNull()
  })

  test("a hard rejection is not retried: the receipt says blocked, not retrying", async () => {
    const fake = fakeClient()
    harness(fake.client)
    // Seeded directly: no earlier flush can rewrite the diagnostic.
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const row = {
      userId: "u",
      name: "rejected-skill",
      previousName: "",
      description: "d",
      body: "authored body",
      attempts: 2,
      lastError: "OpenViking rejected this revision: skill is invalid",
      createdAt: 1,
      updatedAt: 2,
    }
    db.setPendingSkill(row)
    const read = await handleSkills(
      req("/api/skills?name=rejected-skill", "GET"),
      new URL("http://control/api/skills?name=rejected-skill"),
      db,
      user,
      hub,
      async () => fake.client,
    )
    expect(read.status).toBe(200)
    const detail = (await read.json()) as {
      body: string
      state: string
      sync: Record<string, unknown>
    }
    expect(detail.body).toBe("authored body")
    expect(detail.state).toBe("accepted")
    expect(detail.sync).toMatchObject({ status: "blocked", attempts: 2 })
    // A rejected revision is never resubmitted behind the caller's back.
    expect(fake.store.has("rejected-skill")).toBe(false)
    expect(db.pendingSkill("u", "rejected-skill")?.attempts).toBe(2)
  })

  test("a committed save clears the pending row and reads back as synced", async () => {
    const fake = fakeClient()
    const { db, user, call } = harness(fake.client)
    const saved = (await (
      await call("/api/skills", "PUT", {
        name: "plain-skill",
        description: "d",
        body: "b",
      })
    ).json()) as Record<string, unknown>
    // The fast receipt answers before the sync queue has drained, or with
    // the committed result when it finished inside the receipt budget.
    expect(["accepted", "synced"]).toContain(String(saved.state))
    // Drain the serialized queue behind the save.
    await flushPendingSkills(db, user, async () => fake.client)
    expect(fake.store.get("plain-skill")?.body).toBe("b")
    expect(db.pendingSkill("u", "plain-skill")).toBeNull()
    const read = await call("/api/skills?name=plain-skill", "GET")
    expect(await read.json()).toMatchObject({ state: "synced", body: "b" })
  })

  test("a listed skill without a body is a typed stale-index answer, not a missing skill (#179)", async () => {
    const fake = fakeClient()
    const ghost = {
      ...fake.client,
      async get(name: string) {
        throw new HttpError(
          404,
          `Skill not found: viking://user/agent/skills/${name}`,
          "viking_skills",
        )
      },
      async list() {
        return [{ name: "ghost-skill", description: "listed by search" }]
      },
    } as VikingSkills
    const { call } = harness(ghost)
    const stale = await call("/api/skills?name=ghost-skill", "GET")
    expect(stale.status).toBe(404)
    expect(await stale.json()).toMatchObject({
      code: "skill_stale_index",
      staleIndex: true,
      retryable: true,
    })
    // A skill that is nowhere is an ordinary not-found.
    const absent = await call("/api/skills?name=absent-skill", "GET")
    expect(absent.status).toBe(404)
    expect(await absent.json()).toMatchObject({ code: "skill_not_found" })
  })

  test("a transient read failure is retried once before it surfaces (#179)", async () => {
    const fake = fakeClient()
    fake.store.set("flaky-skill", {
      name: "flaky-skill",
      description: "d",
      body: "b",
    })
    let failures = 1
    const flaky = {
      ...fake.client,
      async get(name: string) {
        if (failures-- > 0)
          throw new HttpError(502, "Empty reply from server", "viking_skills")
        return fake.client.get(name)
      },
    } as VikingSkills
    const { call } = harness(flaky)
    const read = await call("/api/skills?name=flaky-skill", "GET")
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ state: "synced", body: "b" })
    expect(failures).toBe(-1)
  })
})

describe("team pack skills in handleSkills", () => {
  function harness(client: VikingSkills) {
    const db = open()
    seedUser(db)
    const user = userOf(db)
    const call = (url: string, method: string, body?: unknown) =>
      handleSkills(
        req(url, method, body),
        new URL(`http://control${url}`),
        db,
        user,
        hub,
        async () => client,
      )
    return { db, user, call }
  }

  function seedPacks(
    db: ReturnType<typeof openDatabase>,
    packs: Catalog["packs"],
  ) {
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    db.setSetting(
      catalogKey,
      JSON.stringify({ version: 1, groups: [], creators: [], packs }),
    )
  }

  function packWithSkills(
    id: string,
    name: string,
    skills: { name: string; description: string; body: string }[],
  ): Catalog["packs"][number] {
    const draft = {
      name,
      description: "",
      dependencies: [],
      priority: 10,
      personas: [],
      plugins: [],
      resources: { skills },
    }
    return {
      id,
      draft,
      live: 1,
      history: [{ content: draft, actor: "admin", at: 1 }],
      targets: ["*"],
      editors: [],
      managers: [],
      requests: [],
      mode: "required",
      discoverable: false,
      auto: false,
      choices: {},
      inherit: [],
    }
  }

  test("lists and reads active team pack skills read-only by human name, runtime name, and reserved name", async () => {
    const fake = fakeClient()
    const { db, call } = harness(fake.client)
    seedPacks(db, [
      packWithSkills("pack-sales", "Sales", [
        {
          name: "my-team-skill",
          description: "Sales checklist",
          body: "# Sales checklist\n\nStep 1",
        },
        {
          name: "cron",
          description: "Pack-scoped cron helper",
          body: "# Cron helper",
        },
      ]),
    ])

    const listRes = await call("/api/skills", "GET")
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as {
      skills: {
        name: string
        runtimeName?: string
        aliases?: string[]
        scope?: string
        teamPack?: { id: string; name: string }
        writable?: boolean
        deletable?: boolean
        seed?: boolean
      }[]
    }
    const runtime = packSkillRuntimeName("pack-sales", "my-team-skill")
    const entry = listed.skills.find((s) => s.name === "my-team-skill")
    expect(entry).toMatchObject({
      name: "my-team-skill",
      runtimeName: runtime,
      scope: "pack",
      teamPack: { id: "pack-sales", name: "Sales" },
      writable: false,
      deletable: false,
      seed: false,
    })
    expect(entry?.aliases).toContain(runtime)
    expect(entry?.aliases).toContain("sales/my-team-skill")

    // Read by bare name, runtime name, pack-qualified alias, explicit scope=pack, and reserved name
    for (const path of [
      "/api/skills?name=my-team-skill",
      `/api/skills?name=${runtime}`,
      "/api/skills?name=sales/my-team-skill",
      "/api/skills?scope=pack&name=my-team-skill",
      "/api/skills?scope=pack&name=sales/my-team-skill",
      "/api/skills?name=cron",
    ]) {
      const res = await call(path, "GET")
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body).toMatchObject({
        scope: "pack",
        writable: false,
        deletable: false,
        state: "synced",
      })
    }

    // Personal skills also expose scope-qualified aliases for cross-scope disambiguation
    fake.store.set("my-team-skill", {
      name: "my-team-skill",
      description: "Personal version",
      body: "# Personal",
    })
    const listWithPersonal = (await (await call("/api/skills", "GET")).json()) as {
      skills: { name: string; scope?: string; aliases?: string[] }[]
    }
    const personalEntry = listWithPersonal.skills.find(
      (s) => s.name === "my-team-skill" && s.scope === "personal",
    )
    expect(personalEntry?.aliases).toEqual(["personal/my-team-skill"])

    // Mutations against scope=pack AND personal-scope overwrites/deletes of pack runtime names are refused
    for (const reqSpec of [
      {
        method: "PUT",
        body: {
          scope: "pack",
          name: "my-team-skill",
          description: "nope",
          body: "nope",
        },
      },
      {
        method: "DELETE",
        body: { scope: "pack", name: "my-team-skill" },
      },
      {
        method: "PUT",
        body: {
          name: runtime,
          description: "overwrite pack runtime",
          body: "pwned",
        },
      },
      {
        method: "PUT",
        body: {
          name: "other-skill",
          previousName: runtime,
          description: "rename pack runtime",
          body: "pwned",
        },
      },
      {
        method: "DELETE",
        body: { name: runtime },
      },
    ]) {
      const res = await call("/api/skills", reqSpec.method, reqSpec.body)
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ code: "skill_forbidden" })
    }

    // Stale pack_desktop inventory also blocks personal PUT/DELETE even after pack removal
    const retiredRuntime = packSkillRuntimeName("pack-retired", "legacy-skill")
    db.setSetting(
      "pack_desktop:u",
      JSON.stringify({
        files: [`.config/opencode/skills/${retiredRuntime}/SKILL.md`],
        servers: [],
        instructions: [],
      }),
    )
    const stalePut = await call("/api/skills", "PUT", {
      name: retiredRuntime,
      description: "overwrite stale",
      body: "nope",
    })
    expect(stalePut.status).toBe(403)
    const staleDel = await call("/api/skills", "DELETE", {
      name: retiredRuntime,
    })
    expect(staleDel.status).toBe(403)
  })

  test("returns team pack skills when OpenViking is down and reports 409 on ambiguous pack skill reads", async () => {
    const broken = {
      async list() {
        throw new Error("desktop asleep")
      },
      async get() {
        throw new Error("desktop asleep")
      },
      async save() {
        throw new Error("desktop asleep")
      },
      async remove() {
        throw new Error("desktop asleep")
      },
    } as unknown as VikingSkills
    const { db, call } = harness(broken)
    seedPacks(db, [
      packWithSkills("pack-a", "Alpha", [
        { name: "deploy", description: "Alpha deploy", body: "a" },
      ]),
      packWithSkills("pack-b", "Beta", [
        { name: "deploy", description: "Beta deploy", body: "b" },
      ]),
    ])

    const listRes = await call("/api/skills", "GET")
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as {
      partial?: boolean
      note?: string
      skills: { name: string; teamPack?: { id: string } }[]
    }
    expect(listed.partial).toBe(true)
    expect(listed.note).toContain("team pack skills")
    expect(listed.skills.filter((s) => s.name === "deploy")).toHaveLength(2)

    const ambig = await call("/api/skills?scope=pack&name=deploy", "GET")
    expect(ambig.status).toBe(409)
    expect(await ambig.json()).toMatchObject({ code: "skill_ambiguous" })

    const byAlias = await call("/api/skills?scope=pack&name=beta/deploy", "GET")
    expect(byAlias.status).toBe(200)
    expect(await byAlias.json()).toMatchObject({
      name: "deploy",
      body: "b",
      teamPack: { id: "pack-b", name: "Beta" },
    })

    const exact = await call(
      `/api/skills?scope=pack&name=${packSkillRuntimeName("pack-b", "deploy")}`,
      "GET",
    )
    expect(exact.status).toBe(200)
    expect(await exact.json()).toMatchObject({
      name: "deploy",
      body: "b",
      teamPack: { id: "pack-b", name: "Beta" },
    })
  })
})
