import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { drainKnowledge, knowledge, queueKnowledge } from "./pack-knowledge"
import { reserve } from "./pack-license"
import { saveManagedPlugin } from "./pack-plugin-state"
import { audience, catalog, catalogKey, packBinding } from "./pack-state"
import { refreshPacks } from "./pack-sync"
import { resolvePersona } from "./personas"
import { handlePacks } from "./team-packs"

function required<T>(value: T | null | undefined): T {
  if (value == null) throw Error("Missing fixture row")
  return value
}
function fixture() {
  const db = openDatabase(":memory:")
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  function add(id: string) {
    db.createUser({
      id,
      email: `${id}@example.org`,
      role: id === "a" ? "admin" : "user",
      disabled: false,
      passwordHash: "",
      mustChangePassword: false,
      createdAt: 1,
    })
  }
  for (const id of ["a", "b", "c"]) add(id)
  async function change(
    body: object,
    actor = "a",
    status = 200,
    agent = false,
  ) {
    const res = await handlePacks(
      new Request("http://localhost/api/team-packs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: catalog(db).version, ...body }),
      }),
      db,
      required(db.userById(actor)),
      agent,
    )
    const data = (await res.json()) as { changed: string; error?: string }
    expect(res.status, data.error).toBe(status)
    return data.changed
  }
  return { db, change, add }
}
test("pack review counts overlapping targets once and publishing includes edits", async () => {
  const { db, change } = fixture()
  const group = await change({ op: "group", name: "Test", members: ["b"] })
  const id = await change({ op: "create", name: "Original" })
  await change({ op: "assign", id, targets: [], discoverable: true })
  await change({ op: "publish", id })
  await change({ op: "request", id }, "b")
  await change({ op: "assign", id, targets: ["*", `group:${group}`] })
  await change({ op: "publish", id, draft: { name: "Edited" }, trial: group })
  const read = async (user: string) => {
    const actor = db.userById(user)
    if (!actor) throw Error("missing user")
    const res = await handlePacks(
      new Request("http://localhost/api/team-packs"),
      db,
      actor,
    )
    return (
      (await res.json()) as {
        packs: {
          reach?: object
          name: string
          policy?: { requests: string[] }
        }[]
      }
    ).packs[0]
  }
  const admin = await read("a")
  expect(admin?.reach).toEqual({
    direct: 3,
    active: 3,
    inherited: 0,
    trials: { [group]: 1 },
    eligibleTrials: { [group]: 1 },
  })
  expect(admin?.policy?.requests).toEqual([])
  expect((await read("b"))?.reach).toBeUndefined()
  expect((await read("b"))?.name).toBe("Edited")
  expect((await read("c"))?.name).toBe("Original")
  await change({ op: "assign", id, targets: ["*"], mode: "recommended" })
  await change({ op: "choose", id, enabled: false }, "b")
  expect((await read("a"))?.reach).toMatchObject({
    eligibleTrials: { [group]: 1 },
    trials: {},
    active: 2,
  })
  await change({ op: "assign", id, targets: ["*"], mode: "available" })
  expect((await read("a"))?.reach).toMatchObject({ trials: {}, active: 0 })
})

test("draft-only bypasses auto publication, never authorization", async () => {
  const { db, change } = fixture()
  await change({ op: "creators", members: ["b"] })
  const draft = { name: "Manual", resources: { agentsMd: "first" } }
  const id = await change({ op: "import", draft, snapshots: {} }, "b")
  await change({ op: "import", draft, snapshots: { x: "bytes" } }, "b", 403)
  await change(
    {
      op: "import",
      draft: { ...draft, plugins: [{ snapshot: "x" }] },
      snapshots: {},
    },
    "b",
    403,
  )
  await change({ op: "assign", id, targets: [], auto: true, managers: ["b"] })
  await change({ op: "publish", id })
  await change(
    { op: "save", id, draft: { ...draft, name: "Local" }, draftOnly: true },
    "b",
  )
  await change({ op: "save", id }, "b", 403)
  await change({ op: "rollback", id, revision: 1, draftOnly: true }, "b", 403)
  await change({ op: "publish", id, draftOnly: true }, "b", 403)
  expect(catalog(db).packs[0]).toMatchObject({
    live: 1,
    draft: { name: "Local" },
  })
})

test("knowledge cursor rolls back atomically, resumes failures and skips superseded work", async () => {
  const { db, change } = fixture()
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
  const id = await change({ op: "create", name: "Guide" })
  const c = catalog(db),
    pack = c.packs[0]
  if (!pack) throw Error()
  function publish(prefix: string) {
    if (!pack) throw Error()
    pack.history.push({
      actor: "a",
      at: 1,
      content: {
        ...pack.draft,
        resources: {
          documents: ["a", "b"].map((name) => ({
            name: `${name}.md`,
            mode: "knowledge",
            projectId: "p",
            content: prefix + name,
          })),
        },
      },
    })
    pack.live++
    db.setSetting(catalogKey, JSON.stringify(c))
    queueKnowledge(db, pack, "a", false)
  }
  expect(() =>
    db.atomic(() => {
      publish("rollback")
      throw Error()
    }),
  ).toThrow()
  expect(knowledge(db, id)).toBeNull()
  expect(catalog(db).packs[0]?.live).toBe(0)
  db.atomic(() => publish("before"))
  const upstream = async () =>
    ({
      deployment: "managed",
      authMode: "trusted",
      baseUrl: "",
      rootKey: "",
    }) as const
  const writes: unknown[] = []
  await drainKnowledge(db, id, upstream, async (_, __, payload) => {
    writes.push(payload.content)
    return { status: writes.length === 2 ? 503 : 200, body: {} }
  })
  expect(knowledge(db, id)).toMatchObject({
    index: 1,
    error: expect.stringContaining("503"),
  })
  const retry = drainKnowledge(db, id, upstream, async (_, __, payload) => {
    writes.push(payload.content)
    return { status: 200, body: {} }
  })
  db.atomic(() => publish("latest"))
  await retry
  expect(writes).toEqual(["beforea", "beforeb", "latesta", "latestb"])
  expect(knowledge(db, id)).toBeNull()
})

test("admin agent confirms the exact membership change once", async () => {
  const { db } = fixture()
  const send = (args: object) =>
    handlePacks(
      new Request("http://localhost/api/team-packs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: 0,
          op: "group",
          name: "Finance",
          members: ["b"],
          ...args,
        }),
      }),
      db,
      required(db.userById("a")),
      true,
    )
  const { context } = (await (await send({ preview: true })).json()) as {
    context: string
  }
  expect((await send({})).status).toBe(403)
  db.createAgentQuestion({
    id: "q",
    userId: "a",
    source: "thread",
    runId: "run",
    messageId: "step",
    label: "Pack",
    threadId: "t",
    state: "pending",
    spec: {
      kind: "approval",
      title: "Team",
      question: "Add b?",
      context,
      options: [],
      recommended: null,
    },
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  })
  db.answerQuestion("q", "a", "Approved once")
  expect((await send({ approval: "q", members: ["c"] })).status).toBe(403)
  expect((await send({ approval: "q" })).status).toBe(200)
  expect((await send({ approval: "q" })).status).toBe(409)
})
test("approved shared bindings require installation and membership; licensing counts distinct users and releases seats", async () => {
  const { change, db } = fixture()
  const id = await change({
    op: "create",
    draft: {
      name: "Ledger",
      plugins: [{ id: "ledger", version: "1.0.0", scope: "organization" }],
    },
  })
  await change({ op: "publish", id })
  const c = catalog(db),
    pack = required(c.packs[0])
  pack.targets = ["user:a", "user:b", "group:staff"]
  c.groups.push({ id: "staff", name: "Staff", members: ["b"] })
  db.setSetting(catalogKey, JSON.stringify(c))
  for (const uid of ["a", "b", "c"]) {
    db.createInstalledPlugin({
      id: uid,
      userId: uid,
      pluginId: "ledger",
      version: "1.0.0",
      manifest: "{}",
      source: "marketplace",
      readme: null,
      applied: "{}",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    })
    expect(packBinding(db, uid, "ledger")).toBe(uid)
    saveManagedPlugin(db, uid, "ledger", {})
  }
  expect(packBinding(db, "a", "ledger")).toBe("organization")
  expect(packBinding(db, "b", "ledger")).toBe("organization")
  expect(packBinding(db, "c", "ledger")).toBeNull()
  expect(audience(db, c, "b").plugins.size).toBe(1)
  db.setSetting("marketplace_api_key", "test-only")
  const writes: number[] = []
  async function remote(url: URL, init: RequestInit) {
    const allocated = init.body ? JSON.parse(String(init.body)).seats : 0
    if (init.body) {
      expect(url.searchParams.get("organizationId")).toBe("team")
      writes.push(allocated)
    }
    return Response.json({
      allocated,
      organizationId: "team",
      pluginId: "ledger",
      version: "1.0.0",
      licensed: allocated > 0,
    })
  }
  await reserve(db, "ledger", "1.0.0", false, remote, "https://example.org")
  pack.targets = []
  db.setSetting(catalogKey, JSON.stringify(c))
  expect(packBinding(db, "b", "ledger")).toBeNull()
  await reserve(db, "ledger", "1.0.0", true, remote, "https://example.org")
  expect(writes).toEqual([2, 0])
})
test("group distribution, trial, rollback, new account and last grant", async () => {
  const { change, db, add } = fixture()
  const group = await change({ op: "group", name: "Beta", members: ["b"] })
  const draft = {
    name: "Accounting",
    personas: [{ id: "ledger", name: "Ledger", instruction: "First" }],
  }
  const id = await change({ op: "create", draft })
  await change({ op: "assign", id, targets: ["*"], editors: ["b"] })
  await change({ op: "publish", id })
  const pid = required(db.personas("b")[0]).id
  await change({ op: "save", id, draft }, "b", 403, true)
  required(draft.personas[0]).instruction = "Second"
  await change({ op: "save", id, draft }, "b")
  expect(resolvePersona(db, "b", pid)?.instruction).toBe("First")
  await change({ op: "publish", id, trial: group })
  expect(resolvePersona(db, "b", pid)?.instruction).toBe("Second")
  expect(db.personas("c")[0]?.instruction).toBe("First")
  await change({ op: "promote", id })
  add("d")
  refreshPacks(db, undefined, "d")
  expect(db.personas("d")[0]?.instruction).toBe("Second")
  await change({ op: "rollback", id, revision: 1 })
  expect(resolvePersona(db, "b", pid)?.instruction).toBe("First")
  await change({ op: "assign", id, targets: [`group:${group}`, "user:b"] })
  expect(db.personas("c")).toHaveLength(0)
  await change({ op: "group", id: group, name: "Beta", members: [] })
  expect(db.personas("b")).toHaveLength(1)
  await change({ op: "assign", id, targets: [] })
  expect(db.personas("b")).toHaveLength(0)
})
test("private dependencies require inheritance; reject cycles and stale writes", async () => {
  const { change, db } = fixture()
  const dep = await change({ op: "create", name: "Private" })
  await change({ op: "publish", id: dep })
  const id = await change({
    op: "create",
    draft: { name: "Parent", dependencies: [dep] },
  })
  await change({ op: "publish", id })
  await change({ op: "assign", id, targets: ["user:b"] }, "a", 400)
  await change({ op: "assign", id, targets: ["user:b"], inherit: [dep] })
  await change(
    { op: "save", id: dep, draft: { name: "Private", dependencies: [id] } },
    "a",
    400,
  )
  await change({ op: "delete", id, version: 0 }, "a", 409)
  const res = await handlePacks(
    new Request("http://localhost/api/team-packs"),
    db,
    required(db.userById("c")),
    true,
  )
  expect(await res.text()).not.toContain("Private")
})
