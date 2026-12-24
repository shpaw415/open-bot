import { expect, spyOn, test } from "bun:test"
import type { Db } from "@open-bot/db"
import type { PluginHook } from "@open-bot/plugin-kit"
import * as wake from "./desktop-wake"
import * as docker from "./docker"
import { dispatchPluginHooks, dispatchPluginLifecycle } from "./plugin-hooks"
import * as pages from "./plugin-pages"
import { createPresenceTracker, pluginPresence } from "./plugin-presence"

test("presence counts distinct sockets, absorbs reconnects and isolates accounts", async () => {
  expect(pluginPresence("absent")).toEqual({
    online: false,
    connections: 0,
    graceMs: 60000,
  })
  const { update, snapshot } = createPresenceTracker(10)
  const events: string[] = []
  const emit = (e: string) => {
    events.push(e)
  }
  const a = {},
    b = {}
  update("u", a, true, emit)
  update("u", a, true, emit)
  update("u", b, true, emit)
  expect(snapshot("u").connections).toBe(2)
  update("u", a, false, emit)
  update("u", a, false, emit)
  expect(snapshot("u").connections).toBe(1)
  update("u", b, false, emit)
  expect(snapshot("u").online).toBe(true)
  update("u", a, true, emit)
  await Bun.sleep(30)
  expect(events).toEqual(["user.online"])
  expect(snapshot("another").online).toBe(false)
  update("u", a, false, emit)
  await Bun.sleep(30)
  expect(events).toEqual(["user.online", "user.offline"])
  expect(snapshot("u").online).toBe(false)
})

function fixture(hooks: PluginHook[]) {
  const userId = crypto.randomUUID()
  const row = {
    userId,
    pluginId: "example",
    id: "install",
    enabled: true,
    manifest: { hooks, dashboard: { pages: { entry: "server" } } },
  }
  const rows = [
    row,
    { ...row, pluginId: "other" },
    { ...row, userId: "foreign" },
    { ...row, pluginId: "disabled", enabled: false },
  ]
  const db = {
    pluginHookCandidates: (user: string, _event: string, target?: string) =>
      rows.filter(
        (r) =>
          r.enabled && r.userId === user && (!target || target === r.pluginId),
      ),
    pluginHookActive: (r: typeof row) => r.enabled,
    userById: () => ({ password: "private" }),
    desktop: () => ({ opencodePassword: "private" }),
  } as unknown as Db
  return { userId, db, row }
}

test("plugin events require their own enabled install; teardown never wakes; script receives only event JSON", async () => {
  const { userId, db, row } = fixture(
    [
      "plugin.disable",
      "user.logout",
      "user.offline",
      "desktop.stop",
      "session.idle",
    ].map((event) => ({
      event: event as PluginHook["event"],
      run: "script",
      script: "true",
    })),
  )
  using phase = spyOn(docker, "desktopPhase").mockResolvedValue("sleeping")
  using start = spyOn(wake, "wakeDesktop").mockResolvedValue(true)
  using script = spyOn(docker, "opencodeScript").mockResolvedValue({
    code: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    spawnError: null,
  })
  for (const e of ["user.logout", "user.offline", "desktop.stop"] as const)
    await dispatchPluginLifecycle(db, userId, e)
  await dispatchPluginLifecycle(db, userId, "plugin.disable", row.pluginId)
  expect(start).not.toHaveBeenCalled()
  expect(script).not.toHaveBeenCalled()
  phase.mockResolvedValue("running")
  await dispatchPluginLifecycle(db, userId, "plugin.disable")
  await dispatchPluginLifecycle(db, userId, "plugin.disable", row.pluginId)
  expect(script).toHaveBeenCalledTimes(1)
  expect(JSON.parse(script.mock.calls[0]?.[3] ?? "")).toEqual({
    event: "plugin.disable",
    pluginId: "example",
    at: expect.any(Number),
    presence: pluginPresence(userId),
  })
  dispatchPluginHooks(db, userId, {
    type: "session.created",
    properties: { info: { id: "worker", title: "worker: hidden" } },
  })
  dispatchPluginHooks(db, userId, {
    type: "session.idle",
    properties: { sessionID: "worker" },
  })
  row.enabled = false
  await dispatchPluginLifecycle(db, userId, "plugin.disable", row.pluginId)
  expect(script).toHaveBeenCalledTimes(1)
})

test("endpoint posts only to its own server, without following redirects or starting a page on teardown", async () => {
  const { userId, db } = fixture([
    { event: "plugin.disable", endpoint: "/event" },
    { event: "plugin.disable", endpoint: "//foreign.invalid" },
  ])
  const requests: Request[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push(
        new Request(req.url, {
          method: req.method,
          headers: req.headers,
          body: await req.text(),
        }),
      )
      return new Response(null, { status: 204 })
    },
  })
  try {
    using _phase = spyOn(docker, "desktopPhase").mockResolvedValue("running")
    using _base = spyOn(docker, "endpoint").mockResolvedValue(server.url.origin)
    using _state = spyOn(pages, "pageStateFor").mockReturnValue({
      port: server.port,
      token: "page",
      ownerToken: "owner",
    } as ReturnType<typeof pages.pageStateFor>)
    using launch = spyOn(pages, "ensurePluginPageServer").mockResolvedValue(
      4740,
    )
    await dispatchPluginLifecycle(db, userId, "plugin.disable", "example")
    expect(launch).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe("POST")
    expect(requests[0]?.headers.get("x-open-bot-owner-token")).toBe("owner")
    expect(requests[0]?.url).toBe(`${server.url.origin}/event`)
    expect(await requests[0]?.json()).toEqual({
      event: "plugin.disable",
      at: expect.any(Number),
      pluginId: "example",
      presence: pluginPresence(userId),
    })
  } finally {
    server.stop(true)
  }
})

test("session.idle hook carries the thread's folder and inherited team project", async () => {
  const { userId, db } = fixture([
    { event: "session.idle", run: "script", script: "true" },
  ])
  const richDb = {
    ...db,
    userById: () => ({ id: userId, role: "user", disabled: false }),
    getSetting: (key: string) =>
      key === "team_config"
        ? JSON.stringify({ mode: "team", sharedViking: { enabled: true } })
        : null,
    threadDirAssignment: () => ({ userId, sessionId: "ses-1", dirId: "d1" }),
    threadDirById: () => ({
      id: "d1",
      userId,
      name: "Billing team",
      projectId: "p-billing",
      createdAt: 1,
    }),
    threadVikingProject: () => null,
    vikingProjectById: () => ({
      id: "p-billing",
      slug: "billing",
      name: "Billing Platform",
      description: "",
      visibility: "company",
      accountId: "proj_billing",
      createdBy: "admin",
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
    }),
    vikingProjectMember: () => null,
  } as unknown as Db
  using _phase = spyOn(docker, "desktopPhase").mockResolvedValue("running")
  using _setup = spyOn(docker, "pluginSetupDone").mockResolvedValue(undefined)
  using script = spyOn(docker, "opencodeScript").mockResolvedValue({
    code: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    spawnError: null,
  })
  dispatchPluginHooks(richDb, userId, {
    type: "session.idle",
    properties: { sessionID: "ses-1" },
  })
  await Bun.sleep(40)
  expect(script).toHaveBeenCalledTimes(2)
  expect(JSON.parse(script.mock.calls[0]?.[3] ?? "")).toMatchObject({
    event: "session.idle",
    sessionId: "ses-1",
    folder: { id: "d1", name: "Billing team" },
    project: {
      id: "p-billing",
      slug: "billing",
      name: "Billing Platform",
      inherited: true,
    },
  })
})
