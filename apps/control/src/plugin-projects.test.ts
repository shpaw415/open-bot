import { afterEach, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { EventHub } from "./events"
import { clearPluginPageState, registerPageTokenForTests } from "./plugin-pages"
import { handlePluginProjects } from "./plugin-projects"
import { PROJECTS_ROOT } from "./projects"
import { createServer } from "./server"
import { sh } from "./shell"

const token = "a".repeat(64)
const headers = { "x-open-bot-page-token": token }
const endpoint = "/api/plugins/projects"
const cleanup: (() => void)[] = []
afterEach(() => {
  clearPluginPageState()
  for (const close of cleanup.splice(0)) close()
})

function setup(projects: unknown, version = "1.11.0") {
  const db = openDatabase(":memory:")
  const root = mkdtempSync(join(tmpdir(), "plugin-project-"))
  cleanup.push(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  for (const id of ["me", "other"]) {
    db.createUser({
      id,
      email: `${id}@example.org`,
      passwordHash: "_",
      role: "user",
      createdAt: Date.now(),
      mustChangePassword: false,
      disabled: false,
      marketplaceApiKey: null,
    })
  }
  db.createInstalledPlugin({
    id: "installation",
    userId: "me",
    pluginId: "project-app",
    enabled: true,
    version: "1.0.0",
    manifest: JSON.stringify({
      compatibility: { minApiVersion: version },
      permissions: { projects },
      dashboard: { pages: { entry: "server.ts" } },
    }),
    readme: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const revision = db.installedPlugin("me", "project-app")?.frameRevision
  registerPageTokenForTests("me", "project-app", token, revision)
  const events: string[] = []
  const hub = new EventHub(
    async () => null,
    undefined,
    undefined,
    undefined,
    (id, event) => events.push(`${id}:${event.type}`),
  )
  const exec = async (userId: string, args: string[]) => {
    expect(userId).toBe("me")
    expect(args.at(-2)).toBe(PROJECTS_ROOT)
    return sh([...args.slice(0, -2), root, ...args.slice(-1)])
  }
  const call = (method: string, body?: unknown, id?: string, run = exec) =>
    handlePluginProjects(
      new Request(`http://control.test${endpoint}`, {
        method,
        headers,
        body: JSON.stringify(body),
      }),
      id,
      db,
      hub,
      () => true,
      run,
    )
  return { db, root, hub, events, call }
}

test("create a new folder, list only personal IDs and names and rename without moving it", async () => {
  const { db, root, events, call } = setup(["read", "create", "edit"])
  const created = await call("POST", { name: " My  App " })
  expect(created.status).toBe(200)
  const { project } = (await created.json()) as {
    project: { id: string; name: string }
  }
  expect(project).toEqual({ id: expect.any(String), name: "My App" })
  expect(existsSync(join(root, "my-app"))).toBe(true)
  for (const [id, userId, path] of [
    ["private", "other", "/hidden"],
    ["legacy", "me", `${PROJECTS_ROOT}/shared/foo`],
    ["shared-team", "me", "/team"],
  ] as const) {
    db.createProject({ id, userId, path, name: id, createdAt: 1 })
    expect((await call("PATCH", { name: "Renamed" }, id)).status).toBe(404)
    expect(db.projectById(id, userId)?.name).toBe(id)
  }
  expect(await (await call("GET")).json()).toEqual({ projects: [project] })
  const edited = await call("PATCH", { name: "New Name" }, project.id)
  expect(await edited.json()).toEqual({
    project: { id: project.id, name: "New Name" },
  })
  expect(db.projectById(project.id, "me")?.path).toBe(`${PROJECTS_ROOT}/my-app`)
  expect(events).toEqual([
    "me:projects.changed",
    "me:projects.changed",
    "me:threads.changed",
  ])
  expect((await call("POST", { name: "My App" })).status).toBe(409)
  expect((await call("POST", { name: "New Name" })).status).toBe(409)
  expect((await call("POST", { name: "Second" })).status).toBe(200)
  expect((await call("PATCH", { name: "Second" }, project.id)).status).toBe(409)
})

test("real HTTP routes reject mixed auth, old tokens, unsupported methods and invalid bodies", async () => {
  const { db, hub } = setup(["read", "edit"])
  db.createProject({
    id: "mine",
    userId: "me",
    path: "/personal",
    name: "Before",
    createdAt: 1,
  })
  const server = createServer(db, {} as never, "127.0.0.1", hub, { port: 0 })
  const url = `http://127.0.0.1:${server.port}${endpoint}`
  try {
    for (const h of [
      {},
      { ...headers, authorization: "Bearer bad" },
      { ...headers, cookie: "session=bad" },
      { ...headers, "x-open-bot-owner-token": "bad" },
    ])
      expect((await fetch(url, { headers: h })).status).toBe(401)
    expect((await fetch(url, { headers })).headers.get("cache-control")).toBe(
      "no-store",
    )
    const patch = (body: string) =>
      fetch(`${url}/mine`, { method: "PATCH", headers, body })
    expect((await patch("{")).status).toBe(400)
    expect((await patch("x".repeat(4097))).status).toBe(413)
    expect((await patch('{"name":"After"}')).status).toBe(200)
    expect(db.projectById("mine", "me")?.name).toBe("After")
    expect(
      (await fetch(`${url}/mine`, { method: "DELETE", headers })).status,
    ).toBe(405)
    expect(
      (await fetch(url, { method: "POST", headers, body: '{"name":"Test"}' }))
        .status,
    ).toBe(403)
    db.setInstalledPluginEnabled("me", "project-app", false)
    db.setInstalledPluginEnabled("me", "project-app", true)
    expect((await fetch(url, { headers })).status).toBe(403)
    clearPluginPageState()
    expect((await fetch(url, { headers })).status).toBe(401)
  } finally {
    server.stop(true)
  }
})

test("missing, malformed, old and independent grants fail closed", async () => {
  for (const grant of [
    undefined,
    true,
    "create",
    ["create", "delete"],
    ["create", "create"],
    ["read"],
    ["edit"],
  ]) {
    const { call } = setup(grant)
    expect((await call("POST", { name: "No" })).status).toBe(403)
  }
  expect(
    (await setup(["edit"], "1.10.0").call("PATCH", { name: "No" }, "mine"))
      .status,
  ).toBe(403)
  const { db, call } = setup(["create"])
  expect((await call("GET")).status).toBe(403)
  expect((await call("PATCH", { name: "No" }, "mine")).status).toBe(403)
  db.setDisabled("me", true)
  expect((await call("POST", { name: "No" })).status).toBe(403)
})

test("no custom paths, shared folders, symlinks or adoption, and no writes on desktop failures", async () => {
  const { db, root, events, call } = setup(["create"])
  for (const body of [
    null,
    [],
    {},
    { name: "///" },
    { name: "Shared!" },
    { name: "Test", path: "/home/agent" },
    { name: "Test", shared: true },
  ])
    expect((await call("POST", body)).status).toBe(400)
  mkdirSync(join(root, "already"))
  symlinkSync("missing", join(root, "link"))
  for (const name of ["Already", "Link"])
    expect((await call("POST", { name })).status).toBe(409)
  expect(
    (
      await call("POST", { name: "Fail" }, undefined, async () => {
        throw Error("offline")
      })
    ).status,
  ).toBe(502)
  expect(db.projects("me")).toEqual([])
  expect(events).toEqual([])
})

test("recheck authority and project conflicts after desktop execution", async () => {
  for (const revoke of [true, false]) {
    const { db, events, call } = setup(["create"])
    const res = await call("POST", { name: "Race" }, undefined, async () => {
      if (revoke) db.setInstalledPluginEnabled("me", "project-app", false)
      else
        db.createProject({
          id: "first",
          name: "Race",
          userId: "me",
          path: "/other",
          createdAt: 1,
        })
      return { code: 0, stdout: "", stderr: "" }
    })
    expect(res.status).toBe(revoke ? 403 : 409)
    expect(db.projects("me").length).toBe(revoke ? 0 : 1)
    expect(events).toEqual([])
  }
})

test("rate limits apply before execution and a revoked in-flight edit cannot commit", async () => {
  const { db, hub, events } = setup(["edit"])
  db.createProject({
    id: "mine",
    userId: "me",
    path: "/personal",
    name: "Before",
    createdAt: 1,
  })
  const patch = () =>
    new Request(`http://control.test${endpoint}/mine`, {
      method: "PATCH",
      headers,
      body: '{"name":"After"}',
    })
  expect(
    (await handlePluginProjects(patch(), "mine", db, hub, () => false)).status,
  ).toBe(429)
  const pending = handlePluginProjects(patch(), "mine", db, hub, () => true)
  clearPluginPageState()
  expect((await pending).status).toBe(403)
  expect(db.projectById("mine", "me")?.name).toBe("Before")
  expect(events).toEqual([])
})
