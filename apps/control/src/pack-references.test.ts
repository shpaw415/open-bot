import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import * as docker from "./docker"
import * as mcpMod from "./mcp"
import { listReferenceMcp } from "./pack-references"
import { syncPackControlResources } from "./pack-resources"
import { packMcpRuntimeName } from "./pack-resources-desktop"
import { type Catalog, catalogKey } from "./pack-state"
import { reconcile } from "./pack-sync"
import { hashPassword } from "./passwords"
import { createServer } from "./server"

const EMAIL = "packref@example.com"
const PASSWORD = "correct horse battery"

let db: Db
let user: User
let base: string
let cookie: string
let server: ReturnType<typeof createServer>

process.env.PORT = "0"

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-pack-refs-"))
  db = openDatabase(join(dir, "test.sqlite"))
  user = {
    id: crypto.randomUUID(),
    email: EMAIL,
    passwordHash: hashPassword(PASSWORD),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(user)
  server = createServer(db, {} as never, "127.0.0.1", {
    emit() {},
  } as never)
  base = `http://127.0.0.1:${server.port}`

  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  expect(login.status).toBe(200)
  const setCookie = login.headers.get("set-cookie") ?? ""
  cookie = setCookie.split(";")[0] ?? ""
  expect(cookie).toContain("ob_session=")
})

afterAll(() => server.stop(true))

afterEach(() => {
  mock.restore()
})

function seedCatalog(packs: Catalog["packs"]) {
  const c: Catalog = { version: 1, groups: [], creators: [], packs }
  db.setSetting(catalogKey, JSON.stringify(c))
  return c
}

describe("HTTP routes for team pack references and cron metadata", () => {
  test("GET /api/team-packs/references enforces auth, omits raw MCP commands, and returns active pack content", async () => {
    const unauth = await fetch(`${base}/api/team-packs/references`)
    expect(unauth.status).toBe(401)

    // Personal mode -> empty arrays
    db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
    const personalRes = await fetch(`${base}/api/team-packs/references`, {
      headers: { cookie },
    })
    expect(personalRes.status).toBe(200)
    expect(await personalRes.json()).toEqual({
      packs: [],
      docs: [],
      mcp: [],
      tours: [],
    })

    // Team mode -> returns pack, doc, mcp (sanitized), and tours
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    const draft: Catalog["packs"][number]["draft"] = {
      name: "Finance Pack",
      description: "Close the books",
      dependencies: [],
      priority: 10,
      personas: [],
      plugins: [],
      resources: {
        agentsMd: "Follow GAAP.",
        documents: [{ name: "Close.md", content: "Steps", mode: "managed" }],
        mcp: {
          ledger: {
            type: "local",
            command: ["node", "ledger.js", "--api-key=secret-token-value"],
          },
        },
        tours: [
          {
            id: "close-walkthrough",
            version: 1,
            title: { en: "Month End Close", fr: "Clôture Mensuelle" },
            steps: [
              {
                id: "s1",
                title: "Start",
                description: "Open help",
                page: "/help",
              },
            ],
          },
        ],
      },
    }
    seedCatalog([
      {
        id: "pack-fin",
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
      },
    ])

    const teamRes = await fetch(`${base}/api/team-packs/references`, {
      headers: { cookie },
    })
    expect(teamRes.status).toBe(200)
    const body = (await teamRes.json()) as {
      packs: { id: string; name: string; path?: string }[]
      docs: { name: string; path?: string }[]
      mcp: { name: string; description: string }[]
      tours: { name: string; aliases?: string[] }[]
    }
    expect(body.packs).toHaveLength(1)
    expect(body.packs[0]?.name).toBe("Finance Pack")
    expect(body.packs[0]?.path).toBeUndefined()
    expect(body.docs).toHaveLength(1)
    expect(body.docs[0]?.name).toBe("Close.md")
    expect(body.mcp).toHaveLength(1)
    expect(body.mcp[0]?.description).toBe("Finance Pack · local MCP")
    expect(JSON.stringify(body)).not.toContain("secret-token-value")
    expect(body.tours[0]?.name).toBe("Month End Close")
    expect(body.tours[0]?.aliases).toContain("Clôture Mensuelle")
  })

  test("GET /api/cron annotates active pack cron jobs and clears metadata once retired", async () => {
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    const draft: Catalog["packs"][number]["draft"] = {
      name: "Ops Pack",
      description: "",
      dependencies: [],
      priority: 10,
      personas: [],
      plugins: [],
      resources: {
        cron: [
          {
            id: "nightly-check",
            name: "Nightly Check",
            message: "Check systems",
            everySeconds: 3600,
          },
        ],
      },
    }
    seedCatalog([
      {
        id: "pack-ops",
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
      },
    ])
    syncPackControlResources(db, user.id, [
      { id: "pack-ops", name: draft.name, resources: draft.resources },
    ])

    const activeRes = await fetch(`${base}/api/cron`, { headers: { cookie } })
    expect(activeRes.status).toBe(200)
    const activeJobs = (await activeRes.json()) as {
      name: string
      teamPack?: string
      aliases?: string[]
    }[]
    const job = activeJobs.find((j) => j.name === "[Ops Pack] Nightly Check")
    expect(job).toBeDefined()
    expect(job?.teamPack).toBe("Ops Pack")
    expect(job?.aliases).toEqual(["Nightly Check"])

    // Retire the pack -> stale pack_delivery row must NOT keep tagging the disabled job
    syncPackControlResources(db, user.id, [])
    seedCatalog([])
    const retiredRes = await fetch(`${base}/api/cron`, { headers: { cookie } })
    expect(retiredRes.status).toBe(200)
    const retiredJobs = (await retiredRes.json()) as {
      name: string
      teamPack?: string
      aliases?: string[]
    }[]
    const retired = retiredJobs.find(
      (j) => j.name === "[Ops Pack] Nightly Check",
    )
    expect(retired).toBeDefined()
    expect(retired?.teamPack).toBeUndefined()
    expect(retired?.aliases).toBeUndefined()
  })

  test("pack reconcile emits cron.changed, projects.changed, and personas.changed alongside catalog/plugins", async () => {
    spyOn(docker, "desktopPhase").mockResolvedValue("sleeping")
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    const draft: Catalog["packs"][number]["draft"] = {
      name: "Notify Pack",
      description: "",
      dependencies: [],
      priority: 10,
      personas: [
        {
          id: "p1",
          name: "Pack Helper",
          instruction: "Help the team",
          skills: null,
          skillsNone: false,
          mcp: null,
          mcpNone: false,
        },
      ],
      plugins: [],
      resources: {},
    }
    const c = seedCatalog([
      {
        id: "pack-notify",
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
      },
    ])
    const emitted: string[] = []
    const hub = {
      emit(_userId: string, event: { type: string }) {
        emitted.push(event.type)
      },
    }
    await reconcile(db, c, user.id, true, false, hub as never)
    expect(emitted).toContain("plugins.changed")
    expect(emitted).toContain("catalog.changed")
    expect(emitted).toContain("cron.changed")
    expect(emitted).toContain("projects.changed")
    expect(emitted).toContain("personas.changed")
  })

  test("listReferenceMcp excludes stale pack_desktop managed MCP keys from desktop config", async () => {
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    seedCatalog([])
    db.ensureDesktop({
      userId: user.id,
      llmToken: "tok",
      opencodePassword: "pw",
      vikingKey: "vk",
      selectedModel: null,
      selectedProvider: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const staleKey = packMcpRuntimeName("pack-removed", "erp")
    db.setSetting(
      `pack_desktop:${user.id}`,
      JSON.stringify({
        files: [],
        servers: [staleKey],
        instructions: [],
      }),
    )
    spyOn(docker, "isRunning").mockResolvedValue(true)
    spyOn(mcpMod, "readMcpConfig").mockResolvedValue({
      [staleKey]: { type: "remote", url: "https://erp.example.org" },
      personalServer: { type: "local", command: ["echo", "ok"] },
    })

    const servers = await listReferenceMcp(db, user.id)
    expect(servers.map((s) => s.id)).toEqual(["personalServer"])
    expect(servers[0]?.source).toBe("desktop")
  })
})
