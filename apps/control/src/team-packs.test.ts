import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { validatePluginManifest } from "@open-bot/plugin-kit"
import * as docker from "./docker"
import { HttpError } from "./http-error"
import { drainKnowledge, knowledge, queueKnowledge } from "./pack-knowledge"
import { reserve } from "./pack-license"
import { managedPlugin, saveManagedPlugin } from "./pack-plugin-state"
import * as packPlugins from "./pack-plugins"
import { audience, catalog, catalogKey, packBinding } from "./pack-state"
import { receipt, refreshPacks } from "./pack-sync"
import { resolvePersona } from "./personas"
import * as pluginCouncil from "./plugin-council"
import * as pluginLocal from "./plugin-local"
import * as pluginRevision from "./plugin-revision"
import * as plugins from "./plugins"
import { handlePacks } from "./team-packs"

afterEach(() => {
  mock.restore()
})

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

test("agent cannot create or populate a pack without approval", async () => {
  const { db, change } = fixture()
  const draft = {
    name: "Support",
    personas: [{ name: "Helper", instruction: "Draft replies" }],
  }
  for (const op of ["create", "import"])
    await change({ op, draft }, "a", 403, true)
  expect(catalog(db).packs).toHaveLength(0)
  const id = await change({ op: "create", name: "Support" })
  await change({ op: "save", id, draft, draftOnly: true }, "a", 403, true)
  await change({ op: "snapshot", id, source: "weather" }, "a", 403, true)
  expect(catalog(db).packs[0]?.draft).toMatchObject({
    personas: [],
    plugins: [],
  })
})
test.each(["group", "create"])(
  "admin agent confirms the exact %s change once",
  async (op) => {
    const { db } = fixture()
    const draft = {
      name: "Finance",
      personas: [{ name: "Ledger", instruction: "Summarize invoices" }],
    }
    const send = (args: object) =>
      handlePacks(
        new Request("http://localhost/api/team-packs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: 0,
            op,
            ...(op === "group"
              ? { name: "Finance", members: ["b"] }
              : { draft }),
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
    if (op === "create") expect(context).toContain("Personas: Ledger")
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
        question: op === "group" ? "Add b?" : "Create Finance with Ledger?",
        context,
        options: [],
        recommended: null,
      },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60000,
    })
    db.answerQuestion("q", "a", "Approved once")
    const altered =
      op === "group"
        ? { members: ["c"] }
        : {
            draft: { ...draft, plugins: [{ id: "weather", version: "1.0.0" }] },
          }
    expect((await send({ approval: "q", ...altered })).status).toBe(403)
    expect((await send({ approval: "q" })).status).toBe(200)
    expect((await send({ approval: "q" })).status).toBe(409)
  },
)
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

test("#388 empty body and missing version return typed 400 errors", async () => {
  const { db } = fixture()
  const admin = required(db.userById("a"))
  const emptyRes = await handlePacks(
    new Request("http://localhost/api/team-packs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "",
    }),
    db,
    admin,
  )
  expect(emptyRes.status).toBe(400)
  expect(await emptyRes.json()).toMatchObject({ code: "invalid_json" })

  const missingVer = await handlePacks(
    new Request("http://localhost/api/team-packs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "create", name: "NoVersion" }),
    }),
    db,
    admin,
  )
  expect(missingVer.status).toBe(400)
  expect(await missingVer.json()).toMatchObject({ code: "missing_version" })
})

test("#390 snapshot accepts checkout path in preview and apply, preserves scope/group/settings, and stages atomically", async () => {
  const { db, change } = fixture()
  const admin = required(db.userById("a"))
  const groupId = await change({ op: "group", name: "Core", members: ["b"] })
  const packId = await change({ op: "create", name: "DevPack" })
  const parsed1 = validatePluginManifest({
    id: "frame-master",
    version: "1.0.0",
    name: "Frame Master",
    description: "Demo",
    author: "open-bot",
    repo: "shpaw415/frame-master",
    category: "utilities",
    tags: [],
    configs: [{ key: "mode", label: "Mode", def: "fast" }],
  })
  const parsed2 = validatePluginManifest({
    id: "frame-master",
    version: "1.1.0",
    name: "Frame Master",
    description: "Demo",
    author: "open-bot",
    repo: "shpaw415/frame-master",
    category: "utilities",
    tags: [],
    configs: [{ key: "mode", label: "Mode", def: "fast" }],
  })
  if (!parsed1.ok || !parsed2.ok) throw Error("manifest")

  const checkoutPath = "/home/agent/plugins-create/frame-master"
  let activeManifest = parsed1.manifest
  let activeRev = "1".repeat(64)
  spyOn(pluginRevision, "pluginRevision").mockImplementation(
    async (_uid, _p, freeze) => ({
      path: checkoutPath,
      manifest: activeManifest,
      readme: null,
      files: new Map(),
      revision: activeRev,
      snapshot: freeze ? "/home/agent/.open-bot/reviewed-plugins/tmp-test" : null,
    }),
  )
  spyOn(pluginRevision, "discardSnapshot").mockResolvedValue(undefined)
  spyOn(pluginCouncil, "approvedSource").mockImplementation(
    async (_db, _uid, _p, freeze) => ({
      path: checkoutPath,
      manifest: activeManifest,
      readme: null,
      files: new Map(),
      revision: activeRev,
      snapshot: freeze ? "/home/agent/.open-bot/reviewed-plugins/tmp-test" : null,
    }),
  )
  spyOn(pluginLocal, "readLocalPluginFiles").mockResolvedValue([])
  spyOn(pluginLocal, "readLocalPluginConfigGuide").mockResolvedValue(null)
  spyOn(docker, "syncPluginAuth").mockResolvedValue(true)

  // Preview rejects unknown installed plugin ID (parity with apply).
  const badPreview = await handlePacks(
    new Request("http://localhost/api/team-packs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "snapshot",
        id: packId,
        source: "not-installed",
        version: catalog(db).version,
        preview: true,
      }),
    }),
    db,
    admin,
    true,
  )
  expect(badPreview.status).toBe(404)

  // Apply 1.0.0 from checkout path directly (dashboard admin).
  await change({ op: "snapshot", id: packId, source: checkoutPath })
  const pack1 = catalog(db).packs.find((p) => p.id === packId)!
  const pin1 = pack1.draft.plugins[0]!
  expect(pin1.id).toBe("frame-master")
  expect(pin1.version).toBe("1.0.0")
  expect(pin1.snapshot).toBeTruthy()
  expect(db.getSetting(`pack_snapshot:${pin1.snapshot}`)).toBeTruthy()

  // Set scope, groupId, and settings via save.
  await change({
    op: "save",
    id: packId,
    draft: {
      ...pack1.draft,
      plugins: [
        {
          ...pin1,
          scope: "group",
          groupId,
          settings: { mode: { mode: "enforced", value: "strict" } },
        },
      ],
    },
  })

  // Refresh to 1.1.0 from checkout path (agent preview + approval + apply).
  activeManifest = parsed2.manifest
  activeRev = "2".repeat(64)
  const ver = catalog(db).version
  const previewRes = await handlePacks(
    new Request("http://localhost/api/team-packs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "snapshot",
        id: packId,
        source: { path: checkoutPath },
        version: ver,
        preview: true,
      }),
    }),
    db,
    admin,
    true,
  )
  expect(previewRes.status).toBe(200)
  const previewBody = (await previewRes.json()) as {
    context: string
    snapshot: { id: string; version: string; revision: string }
  }
  expect(previewBody.snapshot).toMatchObject({
    id: "frame-master",
    version: "1.1.0",
    revision: activeRev,
  })
  const qid = "q-snap-1"
  db.createAgentQuestion({
    id: qid,
    userId: admin.id,
    source: "thread",
    runId: "run",
    messageId: "step",
    label: "Pack",
    threadId: "ses_1",
    state: "pending",
    spec: {
      kind: "approval",
      title: "Team Packs",
      question: "Refresh frame-master?",
      context: previewBody.context,
      options: [],
      recommended: null,
    },
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  })
  db.answerQuestion(qid, admin.id, "Approved once")
  const applyRes = await handlePacks(
    new Request("http://localhost/api/team-packs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "snapshot",
        id: packId,
        source: { path: checkoutPath },
        version: ver,
        approval: qid,
      }),
    }),
    db,
    admin,
    true,
  )
  expect(applyRes.status).toBe(200)
  const pack2 = catalog(db).packs.find((p) => p.id === packId)!
  const pin2 = pack2.draft.plugins[0]!
  expect(pin2).toMatchObject({
    id: "frame-master",
    version: "1.1.0",
    scope: "group",
    groupId,
    settings: { mode: { mode: "enforced", value: "strict" } },
  })
  expect(pin2.snapshot).not.toBe(pin1.snapshot)
  expect(db.getSetting(`pack_snapshot:${pin2.snapshot}`)).toBeTruthy()
  void packPlugins
})

// The marketplace as an administrator updating a pack finds it: the listing
// answers with every release, a pinned one with its own manifest. `listing`
// and `release` are mutated by a test to change what it vouches for. The
// desktop calls a sync makes are answered without a desktop.
function marketplace() {
  spyOn(docker, "desktopPhase").mockResolvedValue("sleeping")
  spyOn(docker, "syncPluginAuth").mockResolvedValue(true)
  const parsed = validatePluginManifest({
    id: "weather",
    version: "1.0.0",
    name: "Weather",
    description: "Demo",
    author: "open-bot",
    repo: "shpaw415/weather",
    category: "utilities",
    tags: [],
    configs: [{ key: "city", label: "City", def: "Paris" }],
  })
  if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
  const state = { approved: true, city: true }
  spyOn(plugins, "fetchDetail").mockImplementation(
    async (_db, _id, version) => {
      const current = version ?? "2.0.0"
      const release = (v: string) => {
        const manifest = { ...parsed.manifest, version: v }
        return state.city ? manifest : { ...manifest, configs: [] }
      }
      return {
        plugin: {
          ...parsed.manifest,
          version: current,
          status: state.approved ? "approved" : "pending",
          downloads: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        manifest: release(current),
        readme: null,
        versions: [
          {
            version: "2.0.0",
            securityStatus: state.approved ? "pass" : "concern",
            createdAt: 2,
            notes: null,
          },
          {
            version: "1.1.0",
            securityStatus: "error",
            createdAt: 2,
            notes: null,
          },
          {
            version: "1.0.0",
            securityStatus: "pass",
            createdAt: 1,
            notes: null,
          },
          {
            version: "beta-1",
            securityStatus: "pass",
            createdAt: 3,
            notes: null,
          },
        ],
      }
    },
  )
  return state
}

test("an administrator moves a pack plugin to an approved release and every recipient follows", async () => {
  const { db, change } = fixture()
  const market = marketplace()
  // The author holds the plugin personally; the pack adopts that install.
  const own = validatePluginManifest({
    id: "weather",
    version: "1.0.0",
    name: "Weather",
    description: "Demo",
    author: "open-bot",
    repo: "shpaw415/weather",
    category: "utilities",
    tags: [],
    configs: [{ key: "city", label: "City", def: "Paris" }],
  })
  if (!own.ok) throw Error(JSON.stringify(own.issues))
  db.createInstalledPlugin({
    id: "own",
    userId: "a",
    pluginId: "weather",
    version: "1.0.0",
    manifest: JSON.stringify(own.manifest),
    source: "marketplace",
    readme: null,
    applied: "{}",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  const group = await change({
    op: "group",
    name: "Core",
    members: ["a", "b", "c"],
  })
  const id = await change({
    op: "create",
    draft: {
      name: "Ops",
      plugins: [
        {
          id: "weather",
          version: "1.0.0",
          scope: "group",
          groupId: group,
          settings: { city: { mode: "enforced", value: "Paris" } },
        },
      ],
    },
  })
  // A group-scoped database reaches the group's members.
  await change({
    op: "assign",
    id,
    targets: [`group:${group}`],
    managers: ["b"],
  })
  await change({ op: "publish", id })
  const sync = async () => {
    for (const uid of ["a", "b", "c"]) await refreshPacks(db, undefined, uid)
  }
  await sync()
  for (const uid of ["a", "b", "c"])
    expect(db.installedPlugin(uid, "weather"), uid).toMatchObject({
      version: "1.0.0",
      enabled: true,
    })
  expect(db.installedPlugin("a", "weather")?.id).toBe("own")
  expect(managedPlugin(db, "a", "weather")).toMatchObject({
    personalEnabled: true,
  })
  expect(managedPlugin(db, "b", "weather")?.personalEnabled).toBeUndefined()

  // What the marketplace offers, for the administrators and the managers.
  const releases = async (actor: string) => {
    const res = await handlePacks(
      new Request(`http://localhost/api/team-packs?releases=${id}`),
      db,
      required(db.userById(actor)),
    )
    return { status: res.status, body: await res.json() }
  }
  const offered = {
    status: 200,
    body: {
      id,
      plugins: [
        {
          id: "weather",
          current: "1.0.0",
          latest: "2.0.0",
          releases: [
            { version: "2.0.0", createdAt: 2, eligible: true },
            { version: "1.1.0", createdAt: 2, eligible: false },
            { version: "1.0.0", createdAt: 1, eligible: true },
          ],
        },
      ],
    },
  }
  expect(await releases("a")).toEqual(offered)
  expect(await releases("b")).toEqual(offered)
  expect((await releases("c")).status).toBe(404)

  const attempt = async (body: object, actor = "a") => {
    const res = await handlePacks(
      new Request("http://localhost/api/team-packs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: catalog(db).version, ...body }),
      }),
      db,
      required(db.userById(actor)),
    )
    return {
      status: res.status,
      body: (await res.json()) as { error?: string; code?: string },
    }
  }
  const move = { op: "update", id, plugin: "weather", target: "latest" }
  // Only an administrator moves a plugin; a manager edits the draft, not this.
  expect(await attempt({ ...move, publish: true }, "b")).toMatchObject({
    status: 403,
  })
  expect(await attempt({ ...move, plugin: "rain" })).toMatchObject({
    status: 404,
    body: { code: "pack_plugin_missing" },
  })
  expect(await attempt({ ...move, target: "1.0.0" })).toMatchObject({
    status: 409,
    body: { code: "pack_plugin_same" },
  })
  expect(await attempt({ ...move, target: "beta-1" })).toMatchObject({
    status: 400,
    body: { code: "pack_plugin_invalid" },
  })
  expect(await attempt({ ...move, target: "1.1.0" })).toMatchObject({
    status: 403,
    body: { code: "pack_review" },
  })
  // The marketplace stops vouching for the newest release.
  market.approved = false
  expect(await attempt({ ...move, target: "2.0.0" })).toMatchObject({
    status: 403,
    body: { code: "pack_review" },
  })
  expect((await attempt(move)).body.code).toBe("pack_review")
  market.approved = true
  // A release that drops a configured field is refused by name.
  market.city = false
  expect(await attempt(move)).toMatchObject({
    status: 400,
    body: {
      code: "pack_plugin_settings",
      error: expect.stringContaining("city"),
    },
  })
  market.city = true
  // Nothing moved: the pack is as it was published.
  expect(catalog(db).packs[0]).toMatchObject({ live: 1 })

  // The update, published in the same call.
  await change({ ...move, publish: true })
  const pack = required(catalog(db).packs[0])
  expect(pack).toMatchObject({ live: 2 })
  expect(pack.history).toHaveLength(2)
  // The binding and the settings travel with the pin.
  expect(pack.draft.plugins).toEqual([
    {
      id: "weather",
      version: "2.0.0",
      scope: "group",
      groupId: group,
      settings: { city: { mode: "enforced", value: "Paris" } },
    },
  ])
  expect(JSON.parse(db.getSetting("pack_audit") ?? "[]")[0]).toMatchObject({
    op: "update",
    id,
    detail: "weather 1.0.0 → 2.0.0",
  })
  // Every recipient follows at their sync: the pack's installs and the one it
  // adopted from the author, which stays the author's own.
  await sync()
  for (const uid of ["a", "b", "c"])
    expect(db.installedPlugin(uid, "weather"), uid).toMatchObject({
      version: "2.0.0",
      enabled: true,
    })
  expect(db.installedPlugin("a", "weather")?.id).toBe("own")
  expect(managedPlugin(db, "a", "weather")).toMatchObject({
    personalEnabled: true,
  })
  for (const uid of ["a", "b", "c"])
    expect(receipt(db, uid)).toMatchObject({
      target: `${id}@2`,
      applied: `${id}@2`,
      state: "synced",
    })

  // Without `publish` the moved pin waits in the draft, as any edit does.
  await change({ ...move, target: "1.0.0" })
  expect(catalog(db).packs[0]).toMatchObject({
    live: 2,
    draft: { plugins: [{ version: "1.0.0" }] },
  })
  expect(
    required(catalog(db).packs[0]).history[1]?.content.plugins[0]?.version,
  ).toBe("2.0.0")

  // A frozen local pin is not moved from the marketplace.
  const c = catalog(db)
  required(c.packs[0]).draft.plugins.push({
    id: "frozen",
    version: "1.0.0",
    snapshot: "a".repeat(64),
  })
  db.setSetting(catalogKey, JSON.stringify(c))
  expect(await attempt({ ...move, plugin: "frozen" })).toMatchObject({
    status: 409,
    body: { code: "pack_snapshot_pin" },
  })
})

test("a release listing names the plugin it could not read and leaves the others", async () => {
  const { db, change } = fixture()
  const market = marketplace()
  const id = await change({
    op: "create",
    draft: { name: "Ops", plugins: [{ id: "weather", version: "1.0.0" }] },
  })
  // A frozen pin and a second marketplace pin, as a saved draft carries them.
  const c = catalog(db)
  required(c.packs[0]).draft.plugins.push(
    { id: "frozen", version: "1.0.0", snapshot: "a".repeat(64) },
    { id: "rain", version: "1.0.0" },
  )
  db.setSetting(catalogKey, JSON.stringify(c))
  const list = async () => {
    const res = await handlePacks(
      new Request(`http://localhost/api/team-packs?releases=${id}`),
      db,
      required(db.userById("a")),
    )
    return {
      status: res.status,
      body: (await res.json()) as { plugins: Record<string, unknown>[] },
    }
  }
  // A frozen pin is named as what it is; the marketplace is not asked for it.
  expect((await list()).body.plugins[1]).toEqual({
    id: "frozen",
    current: "1.0.0",
    frozen: true,
  })
  // A listing that approves nothing offers nothing; that is not a failure.
  market.approved = false
  expect((await list()).body.plugins[0]).toMatchObject({
    id: "weather",
    current: "1.0.0",
    latest: null,
  })
  market.approved = true
  // A listing that cannot be read is named on its plugin, with the reason.
  const read = packPlugins.packReleases
  spyOn(packPlugins, "packReleases").mockImplementation(async (db, plugin) => {
    if (plugin === "rain")
      throw new HttpError(
        502,
        "marketplace unreachable: connection refused",
        "marketplace_unreachable",
      )
    return read(db, plugin)
  })
  const listed = await list()
  expect(listed.status).toBe(200)
  expect(listed.body.plugins.map((x) => x.id)).toEqual([
    "weather",
    "frozen",
    "rain",
  ])
  expect(listed.body.plugins[0]).toMatchObject({ latest: "2.0.0" })
  expect(listed.body.plugins[2]).toEqual({
    id: "rain",
    current: "1.0.0",
    error: "marketplace unreachable: connection refused",
  })
  // A failure with no words of its own still reads as an unreadable listing.
  spyOn(packPlugins, "packReleases").mockRejectedValue(
    new TypeError("fetch failed"),
  )
  expect((await list()).body.plugins[2]).toMatchObject({
    id: "rain",
    error: "Marketplace unreachable",
  })
})

test("an agent moves a pack plugin only on the confirmation of the exact release", async () => {
  const { db, change } = fixture()
  marketplace()
  const id = await change({
    op: "create",
    draft: { name: "Ops", plugins: [{ id: "weather", version: "1.0.0" }] },
  })
  const admin = required(db.userById("a"))
  const send = (args: object) =>
    handlePacks(
      new Request("http://localhost/api/team-packs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: catalog(db).version,
          op: "update",
          id,
          plugin: "weather",
          target: "latest",
          publish: true,
          ...args,
        }),
      }),
      db,
      admin,
      true,
    )
  // The preview names the release the pin moves to, resolved.
  const preview = (await (await send({ preview: true })).json()) as {
    context: string
    update: object
  }
  expect(preview.context).toContain("weather: 1.0.0 → 2.0.0 · publish")
  expect(preview.update).toEqual({
    plugin: "weather",
    from: "1.0.0",
    to: "2.0.0",
    publish: true,
  })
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
      question: "Move weather to 2.0.0 for everyone?",
      context: preview.context,
      options: [],
      recommended: null,
    },
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  })
  db.answerQuestion("q", "a", "Approved once")
  // A draft-only move is not what was confirmed.
  expect((await send({ approval: "q", publish: false })).status).toBe(403)
  expect(catalog(db).packs[0]?.live).toBe(0)
  expect((await send({ approval: "q" })).status).toBe(200)
  expect(catalog(db).packs[0]).toMatchObject({
    live: 1,
    draft: { plugins: [{ version: "2.0.0" }] },
  })
  expect(JSON.parse(db.getSetting("pack_audit") ?? "[]")[0]).toMatchObject({
    op: "update",
    origin: "agent",
    detail: "weather 1.0.0 → 2.0.0",
  })
})
