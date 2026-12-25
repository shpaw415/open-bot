import { afterEach, expect, test } from "bun:test"
import {
  linkSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { sha256 } from "../passwords"
import {
  SHARED_VIKING_ROOT_KEY_SETTING,
  type SharedVikingUpstream,
  vikingEmployeeUserId,
} from "../viking-target"
import { account, personalMemory } from "./event-test-support"
import type { Assignment } from "./protocol"
import { teamDashboard } from "./team-dashboard"
import { teamFiles } from "./team-files"
import { teamNotes } from "./team-memory"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function fixture(
  deployment: "external" | "managed" = "external",
  path = ":memory:",
  discoverNotes = false,
  files?: ReturnType<typeof teamFiles>,
) {
  const db = openDatabase(path)
  cleanup.push(() => db.close())
  const { sessionTokenHash } = account(db, "alice")
  personalMemory(db)
  const state = {
    live: true,
    calls: [] as Request[],
    bootstrap: () => {},
    respond: (_req: Request): Response | Promise<Response> =>
      Response.json({ status: "ok", result: "approved" }),
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      state.calls.push(
        new Request(req.url, { headers: new Headers(req.headers) }),
      )
      if (new URL(req.url).pathname.startsWith("/api/v1/admin/")) {
        state.bootstrap()
        return Response.json({ status: "ok" })
      }
      return state.respond(req)
    },
  })
  cleanup.push(() => server.stop(true))
  const service: SharedVikingUpstream = {
    deployment,
    baseUrl: server.url.origin,
    rootKey: "fixture-secret",
    authMode: "trusted",
  }
  db.setSetting(SHARED_VIKING_ROOT_KEY_SETTING, service.rootKey)
  db.setSetting(
    "team_config",
    JSON.stringify({
      mode: "team",
      sharedViking: {
        enabled: true,
        deployment,
        ...(deployment === "external"
          ? {
              externalUrl: service.baseUrl,
              externalRootKey: service.rootKey,
              externalAuthMode: "trusted",
            }
          : {}),
      },
    }),
  )
  db.createVikingProject({
    id: "design",
    slug: "alpha",
    name: "Design",
    accountId: "proj_alpha",
    description: "",
    visibility: "restricted",
    createdBy: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
  })
  db.setVikingProjectMember({
    projectId: "design",
    userId: "alice",
    role: "editor",
    addedAt: 1,
    addedBy: null,
  })
  const row: Assignment = {
    generation: "launch",
    owner: "alice",
    workload: "alice",
    region: "east",
    node: "a",
    pinnedNode: "a",
    kind: "desktop",
    revision: 0,
    observed: "pending",
    desired: "running",
    memoryMiB: 4608,
    cpuMillis: 2500,
    diskMiB: 500,
    volumes: ["home", "tools"],
    teamStorage: {
      memoryMode: deployment,
      personalMemory: null,
      home: "home",
      usrLocal: "tools",
      projects: [
        { projectId: "design", volume: "ob-proj-alpha", readOnly: false },
      ],
    },
  }
  const controller = new AbortController()
  const open = (hash = sessionTokenHash, upstream = () => service) =>
    teamNotes(
      db,
      row,
      { sessionTokenHash: hash, upstream, ready: () => {}, discoverNotes },
      () => state.live,
      controller.signal,
      files,
    )
  const notes = open()
  const read = () => notes.read("design", "brief")
  return { db, state, notes, read, service, controller, open, row }
}

test("project notes use only the approved account and the current dashboard session", async () => {
  const { db, state, notes, read, open } = fixture()
  expect(() => open(account(db, "bob").sessionTokenHash)).toThrow("unavailable")
  db.createSession({
    id: "expired",
    userId: "alice",
    tokenHash: "old",
    expiresAt: Date.now() - 1,
  })
  expect(() => open("old")).toThrow("unavailable")
  expect(() =>
    open(undefined, () => {
      throw Error("fixture-secret")
    }),
  ).toThrow(/^Desktop supervisor unavailable$/)
  for (const name of [
    "",
    "../private",
    "skills/index",
    "x.md",
    "%2f",
    "a".repeat(64),
  ])
    await expect(notes.read("design", name)).rejects.toThrow("unavailable")
  await expect(notes.read("other", "brief")).rejects.toThrow("unavailable")
  await expect(
    notes.create("design", "brief", "💬".repeat(2050)),
  ).rejects.toThrow("unavailable")
  await expect(notes.create("design", "brief", "\ud800")).rejects.toThrow(
    "unavailable",
  )
  expect(state.calls).toHaveLength(0)
  expect(await read()).toBe("approved")
  const request = state.calls.at(-1)
  if (!request) throw Error("Missing request")
  expect(new URL(request.url).searchParams.get("uri")).toBe(
    "viking://resources/ob-team-note-brief.md",
  )
  expect(request.headers.get("x-openviking-account")).toBe("proj_alpha")
  expect(request.headers.get("x-openviking-user")).toBe(
    vikingEmployeeUserId("alice"),
  )
  const before = state.calls.length
  db.deleteSession("alice")
  await expect(read()).rejects.toThrow("unavailable")
  expect(state.calls).toHaveLength(before)
})

test("identity setup and late results are fenced on withdrawal", async () => {
  const { state, read } = fixture()
  state.bootstrap = () => {
    state.live = false
  }
  await expect(read()).rejects.toThrow("unavailable")
  expect(state.calls).toHaveLength(1)
  state.live = true
  state.bootstrap = () => {}
  state.respond = () => {
    state.live = false
    return Response.json({ status: "ok", result: "private" })
  }
  await expect(read()).rejects.toThrow("unavailable")
  expect(state.live).toBe(false)
})

test("membership, deployment, endpoint, credentials and lifetime remain pinned", async () => {
  for (const revoke of [
    ({ db }: ReturnType<typeof fixture>) =>
      db.removeVikingProjectMember("design", "alice"),
    ({ db }: ReturnType<typeof fixture>) =>
      db.setSetting("team_config", '{"mode":"personal"}'),
    ({ db }: ReturnType<typeof fixture>) =>
      db.setSetting(SHARED_VIKING_ROOT_KEY_SETTING, "new"),
    ({ service }: ReturnType<typeof fixture>) => {
      service.baseUrl = "http://127.0.0.1:1"
    },
    ({ controller }: ReturnType<typeof fixture>) => controller.abort(),
  ]) {
    const f = fixture("managed")
    expect(await f.read()).toBe("approved")
    const before = f.state.calls.length
    revoke(f)
    await expect(f.read()).rejects.toThrow("unavailable")
    expect(f.state.calls).toHaveLength(before)
  }
})

test("bound replies, refuse redirects and require an exact creation receipt", async () => {
  const { state, service, notes, read } = fixture()
  await read()
  for (const respond of [
    () => Response.redirect(`${service.baseUrl}/unexpected`),
    () => Response.json({ status: "ok", result: "x".repeat(8193) }),
    () =>
      Response.json({ status: "ok", result: "x", padding: "x".repeat(65536) }),
    () => Response.json({ status: "ok", result: service.rootKey }),
    () => Response.json({ status: "error", result: "denied" }),
    () => Response.json({ status: "ok", result: [] }),
    () => Response.json({ status: "ok", result: "\ud800" }),
    () =>
      new Response(
        Buffer.concat([
          Buffer.from('{"status":"ok","result":"'),
          Buffer.from([0xff]),
          Buffer.from('"}'),
        ]),
      ),
  ]) {
    const before = state.calls.length
    state.respond = respond
    await expect(read()).rejects.toThrow("unavailable")
    expect(state.calls).toHaveLength(before + 1)
  }
  state.respond = () =>
    Response.json({
      status: "ok",
      result: { uri: "viking://resources/other.md" },
    })
  await expect(notes.create("design", "brief", "note")).rejects.toThrow(
    "unavailable",
  )
})

const assets = { script: "fixture", style: "" }
async function dashboardFixture(
  path?: string,
  discoverNotes = false,
  files?: ReturnType<typeof teamFiles>,
) {
  const f = fixture("external", path, discoverNotes, files)
  const listener = teamDashboard([f.notes], assets, f.controller.signal)
  cleanup.push(() => {
    void listener.close()
  })
  const origin = `http://127.0.0.1:${listener.port}`
  const cookie = "ob_session=alice"
  const page = await fetch(origin, {
    headers: {
      cookie,
      "sec-fetch-site": "none",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  })
  const shell = await page.text()
  const key = shell.match(/name="ob-fleet" content="([^"]+)"/)?.[1]
  if (!key) throw new Error("No dashboard key")
  const post = (
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${origin}/fleet/${path}`, {
      method: "POST",
      headers: {
        cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "x-ob-fleet": key,
        "content-type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  return { ...f, listener, shell, post }
}

test("Team dashboard grants cannot be duplicated or redirected and expose only mounted projects", async () => {
  const { notes, open, listener, shell, post, state, service } =
    await dashboardFixture()
  const controller = new AbortController()
  expect(() => teamDashboard([notes], assets, controller.signal)).toThrow()
  expect(() =>
    teamDashboard([open(), open()], assets, controller.signal),
  ).toThrow()
  expect(() =>
    teamDashboard([{ ...notes }], assets, controller.signal),
  ).toThrow()
  expect(shell).toContain('name="ob-team"')
  expect(shell).not.toContain(service.rootKey)
  expect(shell).not.toContain(service.baseUrl)
  const invalidHeaders: Record<string, string>[] = [
    { cookie: "ob_session=alice; ob_session=alice" },
    { cookie: "ob_session=bob" },
    { origin: "https://other.test" },
    { "x-ob-fleet": "other" },
    { "sec-fetch-site": "cross-site" },
    { authorization: "Bearer unrelated" },
  ]
  for (const headers of invalidHeaders) {
    expect((await post("projects", undefined, headers)).ok).toBe(false)
  }
  for (const path of [
    "send",
    "memory",
    "screen",
    "app",
    "messages",
    "conversations",
    "projects?other=1",
  ])
    expect((await post(path)).ok).toBe(false)
  expect(await (await post("projects")).json()).toEqual([
    { id: "design", slug: "alpha", readOnly: false },
  ])
  expect((await post("notes", { id: "design", query: "" })).status).toBe(403)
  expect(
    (await post("project-file", { id: "design", name: "README.md" })).status,
  ).toBe(403)
  const target = { id: "design", name: "brief" }
  for (const input of [
    { ...target, name: "../other" },
    { ...target, id: "private" },
    { ...target, text: "write" },
    '{"id":"other","id":"design","name":"brief"}',
  ])
    expect((await post("read", input)).ok).toBe(false)
  expect(state.calls).toHaveLength(0)
  const read = await post("read", target)
  expect(read.headers.get("cache-control")).toBe("no-store")
  expect(await read.json()).toEqual({ text: "approved" })
  await listener.close()
  expect(() => teamDashboard([notes], assets, controller.signal)).toThrow()
})

test("approved project file reads stay bound to a current Team lease and never query memory", async () => {
  const target = { id: "design", name: "README.md" }
  const files = teamFiles(
    [{ projectId: target.id, name: target.name, sha256: sha256("file") }],
    new AbortController().signal,
  )
  const { post, state } = await dashboardFixture(undefined, false, files)
  expect(await (await post("projects")).json()).toEqual([
    { id: "design", slug: "alpha", readOnly: false, files: ["README.md"] },
  ])
  for (const input of [
    { ...target, name: "../README.md" },
    { ...target, id: "private" },
    { ...target, index: 0 },
    { ...target, text: "x" },
  ]) {
    expect((await post("project-file", input)).ok).toBeFalse()
    expect(files.exchange()).toBe("-")
  }
  const first = post("project-file", target)
  await expect.poll(() => files.exchange()).toBe("0")
  expect((await post("project-file", target)).status).toBe(409)
  files.exchange(Buffer.from("file").toString("base64"))
  const result = await first
  expect(result.headers.get("cache-control")).toBe("no-store")
  expect(await result.json()).toEqual({ text: "file" })
  const stale = post("project-file", target)
  await expect.poll(() => files.exchange()).toBe("0")
  state.live = false
  files.exchange(Buffer.from("file").toString("base64"))
  expect((await stale).status).toBe(403)
  expect(state.calls).toHaveLength(0)
})

test("Team note discovery limits every query to the selected project and returns only note names", async () => {
  const { state, post, service } = await dashboardFixture(undefined, true)
  expect(await (await post("projects")).json()).toEqual([
    { id: "design", slug: "alpha", readOnly: false, discover: true },
  ])
  const target = { id: "design", query: "" }
  for (const bad of [
    { id: "other", query: "" },
    { id: "design" },
    { ...target, uri: "viking://resources" },
    { ...target, query: null },
    ...[
      " leading",
      "a\nb",
      "a\u2028b",
      "a\u2029b",
      "\ud800",
      "🌍".repeat(65),
      service.rootKey,
    ].map((query) => ({ ...target, query })),
  ])
    expect((await post("notes", bad)).ok).toBeFalse()
  expect(state.calls).toHaveLength(0)
  const hit = (name: string) => ({
    uri: `viking://resources/ob-team-note-${name}.md`,
    abstract: service.rootKey,
  })
  const rows = [
    hit("z"),
    hit("a"),
    hit("a"),
    hit("nested/path"),
    hit(""),
    hit("x".repeat(64)),
    hit(service.rootKey),
    { ...hit("folder"), isDir: true },
    { ...hit("other-folder"), is_dir: true },
    { ...hit("misplaced"), context_type: "memory" },
    { ...hit("wrong-type"), context_type: "skill" },
    null,
    { uri: "viking://user/ob-team-note-private.md" },
    { uri: "viking://resources/projects/alpha/ob-team-note-nested.md" },
  ]
  state.respond = () => Response.json({ status: "ok", result: rows })
  const browse = await post("notes", target)
  expect(browse.headers.get("cache-control")).toBe("no-store")
  expect(await browse.json()).toEqual({ names: ["a", "z"] })
  const url = new URL(state.calls.at(-1)?.url ?? "")
  expect(url.pathname).toBe("/api/v1/fs/ls")
  expect(url.searchParams.get("uri")).toBe("viking://resources")
  let payload: unknown
  state.respond = async (req) => {
    payload = await req.json()
    return Response.json({
      status: "ok",
      result: {
        resources: [
          ...rows,
          { ...hit("summary"), level: 1 },
          { ...hit("valid"), context_type: "resource", level: 2 },
        ],
        memories: [hit("private")],
        skills: [hit("unrelated")],
      },
    })
  }
  const query = "réunion"
  const found = await post("notes", { ...target, query })
  expect(await found.json()).toEqual({ names: ["z", "a", "valid"] })
  expect(payload).toEqual({
    query,
    target_uri: "viking://resources",
    limit: 32,
  })
  for (const req of state.calls.filter((req) => !req.url.includes("/admin/")))
    expect(req.headers.get("x-openviking-account")).toBe("proj_alpha")
  state.respond = () =>
    Response.json({
      status: "ok",
      result: Array.from({ length: 55 }, (_, i) => hit(String(i))),
    })
  expect((await (await post("notes", target)).json()).names).toHaveLength(32)
  expect((await post("notes", { ...target, query })).status).toBe(400)
})

test("discovery drops results after a lease ends and shares the per-login request limit", async () => {
  const { state, post } = await dashboardFixture(undefined, true)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<Response>()
  state.respond = () => {
    started.resolve()
    return release.promise
  }
  const result = post("notes", { id: "design", query: "test" })
  await started.promise
  try {
    expect((await post("read", { id: "design", name: "a" })).status).toBe(409)
  } finally {
    state.live = false
    release.resolve(
      Response.json({
        status: "ok",
        result: {
          resources: [{ uri: "viking://resources/ob-team-note-private.md" }],
        },
      }),
    )
  }
  const response = await result
  expect(response.status).toBe(403)
  expect(await response.text()).toBe("")
})

test("a lost Team write stays spent, including concurrent submits and malformed receipts", async () => {
  const { state, post } = await dashboardFixture()
  const data = { id: "design", name: "new", text: "hello" }
  for (const text of ["", "a".repeat(8193), "\ud800"])
    expect((await post("create", { ...data, text })).status).toBe(400)
  expect(state.calls).toHaveLength(0)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<Response>()
  state.respond = () => {
    started.resolve()
    return release.promise
  }
  const first = post("create", data)
  await started.promise
  try {
    expect((await post("create", data)).status).toBe(409)
  } finally {
    release.resolve(
      Response.json({
        status: "ok",
        result: { uri: "viking://resources/wrong.md" },
      }),
    )
  }
  expect((await first).ok).toBe(false)
  const before = state.calls.length
  expect((await post("create", { ...data, text: "other" })).status).toBe(409)
  expect(state.calls).toHaveLength(before)
})

test("a lost Team lease clears the listener and withholds late replies", async () => {
  const { state, post, listener } = await dashboardFixture()
  state.respond = () => {
    state.live = false
    return Response.json({ status: "ok", result: "private" })
  }
  const result = await post("read", { id: "design", name: "brief" })
  expect(result.status).toBe(403)
  expect(await result.text()).toBe("")
  await listener.closed
})

test("Team dashboard pins the original controller and checks standby holds before and during use", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-team-dashboard-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "control.sqlite")
  const { post, state, open } = await dashboardFixture(path)
  const hold = join(dir, ".standby-hold")
  const start = () =>
    teamDashboard([open()], assets, new AbortController().signal)
  writeFileSync(hold, "hold")
  expect(start).toThrow()
  rmSync(hold)
  const alias = join(dir, "alias")
  linkSync(path, alias)
  expect(start).toThrow()
  rmSync(alias)
  state.bootstrap = () => writeFileSync(hold, "hold")
  const res = await post("read", { id: "design", name: "brief" })
  expect(res.status).toBe(403)
  expect(state.calls).toHaveLength(1)
  rmSync(hold)
  expect((await post("projects")).status).toBe(401)
  renameSync(path, alias)
  writeFileSync(path, "changed")
  expect(start).toThrow()
})

test("the Team dashboard refuses mixed managed OpenViking origins", async () => {
  const { db, service, row, notes, controller } = fixture("managed")
  const login = account(db, "bob")
  db.setVikingProjectMember({
    projectId: "design",
    userId: "bob",
    role: "editor",
    addedAt: 1,
    addedBy: null,
  })
  const other = teamNotes(
    db,
    { ...row, owner: "bob", workload: "bob" },
    {
      sessionTokenHash: login.sessionTokenHash,
      upstream: () => ({ ...service, baseUrl: "https://other.test" }),
      ready() {},
    },
    () => true,
    controller.signal,
  )
  expect(() =>
    teamDashboard([notes, other], assets, controller.signal),
  ).toThrow()
  expect(() =>
    teamDashboard([other, notes], assets, controller.signal),
  ).toThrow()
})
