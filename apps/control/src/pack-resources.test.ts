import { test, expect } from "bun:test"
import { openDatabase } from "@open-bot/db"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  validatePackResources,
  syncPackResources,
  syncPackControlResources,
  type ResourcePack,
} from "./pack-resources"
import { desktopPlan, reconcileScript } from "./pack-resources-desktop"
import { catalog, catalogKey } from "./pack-state"
import { receipt, reconcile } from "./pack-sync"
import {
  resolveUserProjectAccess,
  accessibleVikingProjects,
} from "./viking-projects"
import { handleTours } from "./tours"

function fixture() {
  const db = openDatabase(":memory:")
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  for (const id of ["a", "b"])
    db.createUser({
      id,
      email: id + "@example.org",
      role: "user",
      disabled: false,
      passwordHash: "",
      mustChangePassword: false,
      createdAt: 1,
    })
  db.createVikingProject({
    id: "p",
    slug: "demo",
    name: "Demo",
    accountId: "demo",
    description: "",
    createdBy: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    visibility: "restricted",
  })
  return db
}

test("reject unsafe or unresolved resources before distribution", () => {
  const db = fixture()
  expect(validatePackResources(db, {})).toEqual({})
  for (const input of [
    null,
    [],
    { plugins: [] },
    { projectGrants: [{ projectId: "p", role: "admin" }] },
    { projectGrants: [{ projectId: "gone" }] },
    { documents: [{ name: "../other.txt", content: "no" }] },
    {
      mcp: {
        demo: {
          type: "remote",
          url: "https://example.org",
          headers: { Authorization: "no" },
        },
      },
    },
    { cron: [{ id: "a", name: "A", message: "run", everySeconds: 1 }] },
    { tours: [{ id: "private" }] },
  ])
    expect(() => validatePackResources(db, input)).toThrow()
})

test("published pack tours with legacy step fields still sync alongside grants", async () => {
  const db = fixture()
  const step = {
    id: "read",
    title: "Read",
    description: "Look here",
    page: "/help",
  }
  const tour = {
    id: "hello",
    title: "Hello",
    version: 1,
    steps: [{ ...step, slug: "old-name", colour: "red" }],
  }
  const resources = { tours: [tour], projectGrants: [{ projectId: "p" }] }
  expect(() => validatePackResources(db, resources)).toThrow(
    'Invalid tour step 1 (id "read"): slug is not a step field',
  )
  const content = {
    name: "Demo",
    dependencies: [],
    personas: [],
    plugins: [],
    resources,
  }
  const pack = {
    id: "1",
    targets: ["*"],
    mode: "required",
    live: 1,
    history: [{ content }],
  }
  const stored = JSON.stringify({ groups: [], packs: [pack] })
  db.setSetting(catalogKey, stored)
  await reconcile(db, catalog(db), "a", false, true)
  expect(receipt(db, "a")).toMatchObject({ state: "synced", applied: "1@1" })
  const [lesson] = JSON.parse(db.getSetting("pack_tours:a") ?? "[]")
  expect(lesson.steps).toEqual([step])
  expect(JSON.parse(db.getSetting("pack_grants:a") ?? "[]")).toEqual([
    ["p", "viewer"],
  ])
  expect(db.getSetting(catalogKey)).toBe(stored)
})

test("project grants overlap without creating assignment sources or changing independent roles", () => {
  const db = fixture(),
    user = db.userById("a")!
  const viewer = {
    id: "1",
    name: "Same",
    resources: { projectGrants: [{ projectId: "p" }] },
  }
  const editor = {
    ...viewer,
    id: "2",
    resources: validatePackResources(db, {
      projectGrants: [{ projectId: "p", role: "editor" }],
    }),
  }
  syncPackControlResources(db, "a", [editor, viewer])
  expect(resolveUserProjectAccess(db, user, "demo")?.role).toBe("editor")
  expect(db.userVikingProjectMemberships("a")).toEqual([])
  expect(accessibleVikingProjects(db, db.userById("b")!)).toEqual([])
  syncPackControlResources(db, "a", [viewer])
  expect(accessibleVikingProjects(db, user)[0].role).toBe("viewer")
  syncPackControlResources(db, "a", [])
  expect(resolveUserProjectAccess(db, user, "demo")).toBeNull()
  db.setVikingProjectMember({
    projectId: "p",
    userId: "a",
    role: "admin",
    addedAt: 1,
    addedBy: null,
  })
  syncPackControlResources(db, "a", [editor])
  syncPackControlResources(db, "a", [])
  expect(resolveUserProjectAccess(db, user, "demo")?.role).toBe("admin")
})

test("retry keeps schedule and editable preferences; only execution account gets organization job", async () => {
  const db = fixture()
  db.ensureDesktop({
    userId: "a",
    llmToken: "token",
    opencodePassword: "pass",
    vikingKey: "vk",
    selectedModel: null,
    selectedProvider: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const job = {
    id: "report",
    name: "Report",
    message: "hello",
    everySeconds: 600,
  }
  const pack = {
    id: "1",
    name: "Demo",
    resources: validatePackResources(db, {
      cron: [
        job,
        { ...job, id: "monthly", scope: "organization", executionUserId: "a" },
      ],
      defaults: {
        model: "example/model",
        threadFolders: ["Inbox"],
        thinkingEffort: "high",
      },
      tours: [
        {
          id: "hello",
          version: 1,
          title: "Hello",
          steps: [
            {
              id: "read",
              title: "Read",
              description: "Look here",
              page: "/help",
            },
          ],
        },
      ],
    }),
  }
  const url = new URL("http://localhost/api/tours")
  const tours = async (id: string) =>
    (
      await (
        await handleTours(new Request(url), url, db, db.userById(id)!)
      ).json()
    ).tours.filter((t: { id: string }) => t.id.startsWith("pack."))
  await syncPackResources(db, "a", [pack])
  await syncPackResources(db, "b", [pack])
  expect(await tours("a")).toHaveLength(1)
  expect(db.cronJobs("b")).toHaveLength(1)
  expect(db.desktop("a")?.selectedModel).toBe("model")
  db.setThinkingEffort("a", null)
  const before = db.cronJobs("a")
  expect(before).toHaveLength(2)
  await syncPackResources(db, "a", [pack])
  expect(db.cronJobs("a")).toEqual(before)
  expect(db.threadDirs("a")).toHaveLength(1)
  expect(db.desktop("a")?.thinkingEffort).toBeNull()
  await syncPackResources(db, "a", [])
  expect(await tours("a")).toHaveLength(0)
  expect(db.cronJobs("a").map((j) => j.enabled)).toEqual([false, false])
  expect(db.cronJobs("b")[0].enabled).toBe(true)
})

test("real desktop writer preserves personal config and edited templates across retries and removal", () => {
  const home = mkdtempSync(join(tmpdir(), "pack-test-"))
  try {
    const config = join(home, ".config/opencode/opencode.json")
    mkdirSync(join(home, ".config/opencode"), { recursive: true })
    const personal = {
      mcp: { demo: { type: "local", command: ["demo"] } },
      instructions: ["personal.md"],
    }
    writeFileSync(config, JSON.stringify(personal))
    const pack = {
      id: "1",
      name: "Demo",
      resources: validatePackResources(fixture(), {
        agentsMd: "Welcome",
        skills: [{ name: "demo", description: "A: B", body: "Read this" }],
        mcp: { demo: { type: "local", command: ["team"] } },
        documents: [
          { name: "guide.txt", content: "Guide" },
          { name: "edit.md", content: "Template", mode: "template" },
        ],
      }),
    }
    let old = {
      files: [] as string[],
      servers: [] as string[],
      instructions: [] as string[],
    }
    function apply(packs: ResourcePack[]) {
      const plan = desktopPlan(packs)
      const result = Bun.spawnSync(["python3", "-c", reconcileScript], {
        env: { ...process.env, HOME: home },
        stdin: Buffer.from(JSON.stringify({ ...plan, old })),
      })
      expect(result.stderr.toString()).toBe("")
      expect(result.exitCode).toBe(0)
      old = {
        files: Object.keys(plan.files),
        servers: Object.keys(plan.servers),
        instructions: plan.instructions,
      }
      return result.stdout.toString().trim()
    }
    expect(apply([pack])).toBe("reload")
    const files = old.files.map((n) => join(home, n))
    expect(files).toHaveLength(3)
    expect(files.every((n) => existsSync(n))).toBe(true)
    expect(
      Object.keys(JSON.parse(readFileSync(config, "utf8")).mcp),
    ).toHaveLength(2)
    const template = join(home, Object.keys(desktopPlan([pack]).templates)[0])
    writeFileSync(template, "My edit")
    expect(apply([pack])).toBe("ok")
    expect(apply([])).toBe("reload")
    expect(files.some((n) => existsSync(n))).toBe(false)
    expect(readFileSync(template, "utf8")).toBe("My edit")
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(personal)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
