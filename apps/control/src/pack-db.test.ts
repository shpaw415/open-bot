import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase } from "@open-bot/db"
import type { PluginDatabase } from "@open-bot/plugin-kit"
import {
  createPackDbClient,
  createPluginDbClient,
} from "../../../packages/plugin-server/src/db"
import { snapshotPlugins } from "./backup-plugin-db"
import { clearDbEventSubscribersForTests } from "./db-events"
import { httpErrorResponse } from "./http-error"
import {
  handlePackDb,
  handlePluginPackDb,
  isPackDbPath,
  isPluginPackDbPath,
  resolveUserPackDatabases,
} from "./pack-db"
import { validatePackResources } from "./pack-resources"
import { catalogKey } from "./pack-state"
import {
  handlePluginDbPage,
  setPluginDbRootForTests,
  stopPluginDatabases,
} from "./plugin-db"
import { clearPluginPageState, registerPageTokenForTests } from "./plugin-pages"

const schema: PluginDatabase = {
  tables: [
    {
      name: "tasks",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "title", type: "text", notNull: true },
        { name: "owner", type: "text", notNull: true, default: "" },
      ],
    },
    {
      name: "audit_log",
      columns: [
        { name: "id", type: "text", primaryKey: true },
        { name: "note", type: "text", notNull: true },
      ],
    },
  ],
}

let tempDir = ""
let dbDir = ""
let db: Db
let alice: { id: string; email: string }
let bob: { id: string; email: string }
let carol: { id: string; email: string }

const emitted: { userId: string; type: string; properties: unknown }[] = []
const hub = {
  emit(userId: string, event: { type: string; properties?: unknown }) {
    emitted.push({ userId, type: event.type, properties: event.properties })
  },
}

const http = async (run: () => Promise<Response | null>) => {
  try {
    return (await run()) ?? new Response("not found", { status: 404 })
  } catch (error) {
    return httpErrorResponse(error)
  }
}

function seedCatalog(options?: {
  aliceInFinance?: boolean
  bobInPack?: boolean
  includeOrgPack2?: boolean
}) {
  const aliceInFinance = options?.aliceInFinance ?? true
  const bobInPack = options?.bobInPack ?? true
  const includeOrgPack2 = options?.includeOrgPack2 ?? true
  const pack1 = {
    id: "pack-ops",
    live: 1,
    targets: [
      `user:${alice.id}`,
      ...(bobInPack ? [`user:${bob.id}`] : []),
    ],
    editors: [],
    managers: [],
    requests: [],
    mode: "required",
    discoverable: false,
    auto: false,
    choices: {},
    inherit: [],
    draft: {
      name: "Operations Pack",
      description: "",
      priority: 10,
      dependencies: [],
      personas: [],
      plugins: [
        { id: "crm-app", version: "1.0.0" },
        { id: "billing-app", version: "1.0.0" },
        { id: "other-app", version: "1.0.0" },
      ],
      resources: {
        databases: [
          {
            id: "ops-sync",
            name: "Ops Sync",
            description: "Shared ops queue",
            scope: "pack",
            plugins: ["crm-app", "billing-app"],
            schema,
          },
          {
            id: "finance-ledger",
            name: "Finance Ledger",
            scope: "group",
            groupId: "grp-finance",
            schema,
          },
          {
            id: "org-directory",
            name: "Org Directory",
            scope: "organization",
            schema,
          },
        ],
      },
    },
    history: [] as unknown[],
  }
  pack1.history = [{ content: pack1.draft, actor: alice.id, at: Date.now() }]

  const pack2 = {
    id: "pack-sales",
    live: 1,
    targets: [`user:${carol.id}`],
    editors: [],
    managers: [],
    requests: [],
    mode: "required",
    discoverable: false,
    auto: false,
    choices: {},
    inherit: [],
    draft: {
      name: "Sales Pack",
      description: "",
      priority: 5,
      dependencies: [],
      personas: [],
      plugins: [{ id: "sales-app", version: "1.0.0" }],
      resources: {
        databases: [
          {
            id: "org-directory",
            name: "Org Directory",
            scope: "organization",
            schema,
          },
        ],
      },
    },
    history: [] as unknown[],
  }
  pack2.history = [{ content: pack2.draft, actor: alice.id, at: Date.now() }]

  db.setSetting(
    catalogKey,
    JSON.stringify({
      version: 1,
      groups: [
        {
          id: "grp-finance",
          name: "Finance",
          members: aliceInFinance ? [alice.id] : [],
        },
      ],
      packs: includeOrgPack2 ? [pack1, pack2] : [pack1],
      creators: [],
    }),
  )
}

async function readSseEvents(
  res: Response,
  count: number,
  timeoutMs = 3000,
): Promise<{ event: string; data: Record<string, unknown> }[]> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const out: { event: string; data: Record<string, unknown> }[] = []
  let buffer = ""
  const deadline = Date.now() + timeoutMs
  try {
    while (out.length < count && Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now())
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ])
      if (next.done || !next.value) break
      buffer += decoder.decode(next.value, { stream: true })
      for (;;) {
        const sep = buffer.indexOf("\n\n")
        if (sep === -1) break
        const block = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        let event = "message"
        const dataLines: string[] = []
        for (const line of block.split("\n")) {
          if (!line || line.startsWith(":")) continue
          if (line.startsWith("event:")) event = line.slice(6).trim()
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim())
        }
        if (dataLines.length > 0) {
          out.push({ event, data: JSON.parse(dataLines.join("\n")) })
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return out
}

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "pack-db-test-"))
  dbDir = join(tempDir, "plugin-db")
  setPluginDbRootForTests(dbDir)
  process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS = "3000"
  db = openDatabase(join(tempDir, "control.sqlite"))
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  const makeUser = (id: string, email: string, role: "admin" | "user") => {
    db.createUser({
      id,
      email,
      role,
      disabled: false,
      passwordHash: "",
      mustChangePassword: false,
      createdAt: Date.now(),
    })
    return { id, email }
  }
  alice = makeUser("u-alice", "alice@example.com", "admin")
  bob = makeUser("u-bob", "bob@example.com", "user")
  carol = makeUser("u-carol", "carol@example.com", "user")
})

beforeEach(() => {
  emitted.length = 0
  clearDbEventSubscribersForTests()
  clearPluginPageState()
  seedCatalog()
})

afterAll(() => {
  stopPluginDatabases()
  clearDbEventSubscribersForTests()
  clearPluginPageState()
  delete process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS
  db.close()
  rmSync(tempDir, { force: true, recursive: true })
})

describe("pack resources.databases validation", () => {
  test("accepts valid pack, group, and organization databases", () => {
    const validated = validatePackResources(db, {
      databases: [
        { id: "shared-a", name: "Shared A", scope: "pack", schema },
        {
          id: "shared-b",
          scope: "group",
          groupId: "grp-1",
          plugins: ["crm-app", "billing-app"],
          schema,
        },
        { id: "shared-c", scope: "organization", schema },
      ],
    })
    expect(validated.databases?.length).toBe(3)
  })

  test("rejects invalid ids, groupId mismatches, duplicates, and bad schemas", () => {
    expect(() =>
      validatePackResources(db, {
        databases: [{ id: "BAD_ID", schema }],
      }),
    ).toThrow(/database id/)

    expect(() =>
      validatePackResources(db, {
        databases: [{ id: "grp-db", scope: "group", schema }],
      }),
    ).toThrow(/Pack resources/)

    expect(() =>
      validatePackResources(db, {
        databases: [{ id: "pack-db", scope: "pack", groupId: "g1", schema }],
      }),
    ).toThrow(/groupId/)

    expect(() =>
      validatePackResources(db, {
        databases: [
          { id: "dup-db", schema },
          { id: "dup-db", schema },
        ],
      }),
    ).toThrow(/duplicate/)

    expect(() =>
      validatePackResources(db, {
        databases: [{ id: "bad-schema", schema: { tables: [] } }],
      }),
    ).toThrow(/1-32 tables/)
  })
})

describe("pack shared SQLite databases & live listeners", () => {
  test("path matchers recognize list and action routes", () => {
    expect(isPackDbPath("/api/pack-db")).toBe(true)
    expect(isPackDbPath("/api/pack-db/pack-ops/ops-sync/query")).toBe(true)
    expect(isPackDbPath("/api/pack-db/pack-ops/ops-sync/events")).toBe(true)
    expect(isPackDbPath("/api/pack-db/pack-ops/ops-sync/nope")).toBe(false)
    expect(isPluginPackDbPath("/api/plugins/pack-db")).toBe(true)
    expect(isPluginPackDbPath("/api/plugins/pack-db/pack-ops/ops-sync/exec")).toBe(true)
    expect(isPluginPackDbPath("/api/plugins/pack-db/pack-ops/ops-sync/events")).toBe(true)
  })

  test("enforces pack, group, organization, and plugin allowlist scopes", () => {
    const aliceDbs = resolveUserPackDatabases(db, alice.id)
    expect(aliceDbs.map((d) => d.dbId)).toEqual([
      "ops-sync",
      "finance-ledger",
      "org-directory",
    ])

    // Bob is in pack-ops but NOT in grp-finance
    const bobDbs = resolveUserPackDatabases(db, bob.id)
    expect(bobDbs.map((d) => d.dbId)).toEqual(["ops-sync", "org-directory"])

    // Carol is only in pack-sales (shares org-directory)
    const carolDbs = resolveUserPackDatabases(db, carol.id)
    expect(carolDbs.map((d) => d.dbId)).toEqual(["org-directory"])

    // Plugin allowlist: crm-app and billing-app can access ops-sync; other-app cannot
    expect(
      resolveUserPackDatabases(db, alice.id, "crm-app").map((d) => d.dbId),
    ).toContain("ops-sync")
    expect(
      resolveUserPackDatabases(db, alice.id, "billing-app").map((d) => d.dbId),
    ).toContain("ops-sync")
    expect(
      resolveUserPackDatabases(db, alice.id, "other-app").map((d) => d.dbId),
    ).not.toContain("ops-sync")
    // Unrelated plugin not in pack sees nothing
    expect(resolveUserPackDatabases(db, alice.id, "stranger-app")).toEqual([])
  })

  test("cross-user and cross-plugin write/read/pull + EventHub notifications + backup", async () => {
    const tokCrmAlice = "a".repeat(64)
    const tokBillingBob = "b".repeat(64)
    const tokOtherBob = "c".repeat(64)
    // Register page tokens for crm-app (Alice) and billing-app (Bob)
    registerPageTokenForTests(alice.id, "crm-app", tokCrmAlice)
    registerPageTokenForTests(bob.id, "billing-app", tokBillingBob)
    registerPageTokenForTests(bob.id, "other-app", tokOtherBob)

    // Alice's crm-app writes a task into pack-ops/ops-sync
    const writeRes = await http(() =>
      handlePluginPackDb(
        new Request("http://x/api/plugins/pack-db/pack-ops/ops-sync/exec", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-open-bot-page-token": tokCrmAlice,
          },
          body: JSON.stringify({
            sql: "INSERT INTO tasks (id, title, owner) VALUES (?, ?, ?)",
            params: ["t-1", "Approve Q4 invoice", "alice"],
            source: "crm-server",
          }),
        }),
        new URL("http://x/api/plugins/pack-db/pack-ops/ops-sync/exec"),
        db,
        hub,
      ),
    )
    expect(writeRes.status).toBe(200)
    const written = (await writeRes.json()) as {
      seq: number
      tables: string[]
    }
    expect(written.seq).toBeGreaterThan(0)
    expect(written.tables).toEqual(["tasks"])

    // Both Alice and Bob received live pack-db.changed notifications; Carol did not
    const notifiedUsers = emitted
      .filter((e) => e.type === "pack-db.changed")
      .map((e) => e.userId)
      .sort()
    expect(notifiedUsers).toEqual([alice.id, bob.id].sort())
    const noticeProps = emitted.find((e) => e.userId === bob.id)?.properties as {
      packId: string
      dbId: string
      tables: string[]
      source: string
    }
    expect(noticeProps.packId).toBe("pack-ops")
    expect(noticeProps.dbId).toBe("ops-sync")
    expect(noticeProps.tables).toEqual(["tasks"])
    expect(noticeProps.source).toBe("crm-server")

    // Bob's billing-app reads the exact row written by Alice's crm-app
    const readRes = await http(() =>
      handlePluginPackDb(
        new Request("http://x/api/plugins/pack-db/pack-ops/ops-sync/query", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-open-bot-page-token": tokBillingBob,
          },
          body: JSON.stringify({
            sql: "SELECT id, title, owner FROM tasks",
          }),
        }),
        new URL("http://x/api/plugins/pack-db/pack-ops/ops-sync/query"),
        db,
        hub,
      ),
    )
    expect(readRes.status).toBe(200)
    const rows = (await readRes.json()) as {
      columns: string[]
      rows: unknown[][]
    }
    expect(rows.rows).toEqual([["t-1", "Approve Q4 invoice", "alice"]])

    // Bob's other-app (not in plugins allowlist) is denied
    const deniedRes = await http(() =>
      handlePluginPackDb(
        new Request("http://x/api/plugins/pack-db/pack-ops/ops-sync/query", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-open-bot-page-token": tokOtherBob,
          },
          body: JSON.stringify({ sql: "SELECT * FROM tasks" }),
        }),
        new URL("http://x/api/plugins/pack-db/pack-ops/ops-sync/query"),
        db,
        hub,
      ),
    )
    expect(deniedRes.status).toBe(404)

    // Organization-scoped DB shares data across pack-ops (Alice) and pack-sales (Carol)
    const orgWrite = await http(() =>
      handlePackDb(
        new Request("http://x/api/pack-db/pack-ops/org-directory/exec", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sql: "INSERT INTO tasks (id, title, owner) VALUES (?, ?, ?)",
            params: ["org-1", "Company handbook", "ops"],
          }),
        }),
        new URL("http://x/api/pack-db/pack-ops/org-directory/exec"),
        db,
        alice,
        hub,
        true,
      ),
    )
    expect(orgWrite.status).toBe(200)

    const carolRead = await http(() =>
      handlePackDb(
        new Request("http://x/api/pack-db/pack-sales/org-directory/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sql: "SELECT id, title FROM tasks WHERE id = ?",
            params: ["org-1"],
          }),
        }),
        new URL("http://x/api/pack-db/pack-sales/org-directory/query"),
        db,
        carol,
        hub,
        true,
      ),
    )
    expect(carolRead.status).toBe(200)
    expect(((await carolRead.json()) as { rows: unknown[][] }).rows).toEqual([
      ["org-1", "Company handbook"],
    ])

    // Full-instance shared plugin DB backup snapshots pack shared databases cleanly
    const snapDir = mkdtempSync(join(tmpdir(), "pack-db-snap-"))
    try {
      const snaps = snapshotPlugins(snapDir)
      const ids = snaps.map((s) => s.pluginId).sort()
      expect(ids).toContain("ops-sync")
      expect(ids).toContain("org-directory")
    } finally {
      rmSync(snapDir, { force: true, recursive: true })
    }
  })

  test("SSE live listener filters by table/excludeSource, catches up on since, and revokes immediately", async () => {
    const ac = new AbortController()
    const sseRes = await http(() =>
      handlePackDb(
        new Request(
          "http://x/api/pack-db/pack-ops/ops-sync/events?tables=tasks&excludeSource=self-bot",
          { method: "GET", signal: ac.signal },
        ),
        new URL(
          "http://x/api/pack-db/pack-ops/ops-sync/events?tables=tasks&excludeSource=self-bot",
        ),
        db,
        bob,
        hub,
        true,
      ),
    )
    expect(sseRes.status).toBe(200)

    const readerPromise = readSseEvents(sseRes, 3, 4000)

    // Give the SSE start() microtask a tick
    await Bun.sleep(20)

    // 1. Write to unrelated table (audit_log) -> should be filtered out
    await handlePackDb(
      new Request("http://x/api/pack-db/pack-ops/ops-sync/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sql: "INSERT INTO audit_log (id, note) VALUES (?, ?)",
          params: ["a-1", "ignored table"],
        }),
      }),
      new URL("http://x/api/pack-db/pack-ops/ops-sync/exec"),
      db,
      alice,
      hub,
      true,
    )

    // 2. Write to tasks with excluded source -> should be filtered out
    await handlePackDb(
      new Request("http://x/api/pack-db/pack-ops/ops-sync/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sql: "INSERT INTO tasks (id, title, owner) VALUES (?, ?, ?)",
          params: ["t-self", "Self write", "bob"],
          source: "self-bot",
        }),
      }),
      new URL("http://x/api/pack-db/pack-ops/ops-sync/exec"),
      db,
      bob,
      hub,
      true,
    )

    // 3. Write to tasks from another source -> SHOULD arrive!
    await handlePackDb(
      new Request("http://x/api/pack-db/pack-ops/ops-sync/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sql: "INSERT INTO tasks (id, title, owner) VALUES (?, ?, ?)",
          params: ["t-live", "Live update", "alice"],
          source: "alice-bot",
        }),
      }),
      new URL("http://x/api/pack-db/pack-ops/ops-sync/exec"),
      db,
      alice,
      hub,
      true,
    )

    // 4. Revoke Bob's access to pack-ops, then write again -> Bob's SSE emits revoked!
    seedCatalog({ bobInPack: false })
    await handlePackDb(
      new Request("http://x/api/pack-db/pack-ops/ops-sync/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sql: "INSERT INTO tasks (id, title, owner) VALUES (?, ?, ?)",
          params: ["t-after-revoke", "Secret", "alice"],
          source: "alice-bot",
        }),
      }),
      new URL("http://x/api/pack-db/pack-ops/ops-sync/exec"),
      db,
      alice,
      hub,
      true,
    )

    const received = await readerPromise
    ac.abort()

    expect(received.map((e) => e.event)).toEqual(["ready", "change", "revoked"])
    expect(received[1]?.data.tables).toEqual(["tasks"])
    expect(received[1]?.data.source).toBe("alice-bot")
    expect(received[2]?.data.code).toBe("db_access_revoked")

    // Re-enable Bob and verify `?since=0` emits catchUp immediately on connect
    seedCatalog({ bobInPack: true })
    const catchupRes = await http(() =>
      handlePackDb(
        new Request("http://x/api/pack-db/pack-ops/ops-sync/events?since=0", {
          method: "GET",
        }),
        new URL("http://x/api/pack-db/pack-ops/ops-sync/events?since=0"),
        db,
        bob,
        hub,
        true,
      ),
    )
    const catchupEvents = await readSseEvents(catchupRes, 2, 2000)
    expect(catchupEvents.map((e) => e.event)).toEqual(["ready", "change"])
    expect(catchupEvents[1]?.data.catchUp).toBe(true)
  })

  test("plugin-server createPackDbClient and createPluginDbClient.onChange work over real HTTP SSE", async () => {
    const tokCrmLive = "d".repeat(64)
    const tokBillingLive = "e".repeat(64)
    registerPageTokenForTests(alice.id, "crm-app", tokCrmLive)
    registerPageTokenForTests(bob.id, "billing-app", tokBillingLive)

    // Also install a personal plugin DB for Alice to test /api/plugins/db/events
    const mockDb = Object.create(db) as Db
    mockDb.installedPlugin = (userId: string, pluginId: string) =>
      userId === alice.id && pluginId === "crm-app"
        ? ({
            pluginId: "crm-app",
            enabled: true,
            manifest: { dashboard: { database: schema } },
          } as unknown as ReturnType<Db["installedPlugin"]>)
        : null

    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (isPluginPackDbPath(url.pathname)) {
          return (
            (await handlePluginPackDb(req, url, db, hub)) ??
            new Response("not found", { status: 404 })
          )
        }
        if (url.pathname.startsWith("/api/plugins/db/")) {
          return await handlePluginDbPage(
            req,
            url,
            mockDb,
            hub,
            (_d, uid) => uid,
          )
        }
        return new Response("not found", { status: 404 })
      },
    })

    try {
      const controlUrl = `http://127.0.0.1:${server.port}`
      const crmPackDb = createPackDbClient({
        controlUrl,
        pageToken: tokCrmLive,
      })
      const billingPackDb = createPackDbClient({
        controlUrl,
        pageToken: tokBillingLive,
      })
      const crmOwnDb = createPluginDbClient({
        controlUrl,
        pageToken: tokCrmLive,
      })

      const listed = await crmPackDb.list()
      expect(listed.map((d) => d.dbId)).toContain("ops-sync")

      // Subscribe billingPackDb to live changes on pack-ops/ops-sync
      const packReceived: { seq: number; tables: string[]; source?: string }[] =
        []
      const unsubPack = billingPackDb.onChange(
        "pack-ops",
        "ops-sync",
        (ev) => packReceived.push(ev),
        { tables: ["tasks"], excludeSource: "billing" },
      )

      // Subscribe crmOwnDb to live changes on its own plugin DB
      const ownReceived: { seq: number; tables: string[]; source?: string }[] =
        []
      const unsubOwn = crmOwnDb.onChange((ev) => ownReceived.push(ev), {
        tables: ["tasks"],
      })

      await Bun.sleep(60)

      // Write via crmPackDb
      const res = await crmPackDb.run(
        "pack-ops",
        "ops-sync",
        "INSERT INTO tasks (id, title, owner) VALUES (?, ?, ?)",
        ["t-sdk-1", "Via plugin-server SDK", "alice"],
        { source: "crm" },
      )
      expect(res.tables).toEqual(["tasks"])

      // Write via crmOwnDb
      const ownRes = await crmOwnDb.run(
        "INSERT INTO tasks (id, title, owner) VALUES (?, ?, ?)",
        ["own-1", "Personal task", "alice"],
        { source: "crm" },
      )
      expect(ownRes.tables).toEqual(["tasks"])

      await Bun.sleep(80)
      unsubPack()
      unsubOwn()

      expect(packReceived.length).toBeGreaterThanOrEqual(1)
      expect(packReceived[0]?.tables).toEqual(["tasks"])
      expect(packReceived[0]?.source).toBe("crm")

      expect(ownReceived.length).toBeGreaterThanOrEqual(1)
      expect(ownReceived[0]?.tables).toEqual(["tasks"])

      const row = await billingPackDb.get<{ id: string; title: string }>(
        "pack-ops",
        "ops-sync",
        "SELECT id, title FROM tasks WHERE id = ?",
        ["t-sdk-1"],
      )
      expect(row?.title).toBe("Via plugin-server SDK")
    } finally {
      server.stop(true)
    }
  })
})
