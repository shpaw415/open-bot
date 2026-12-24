import { afterEach, expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import type { PluginHook } from "@open-bot/plugin-kit"
import * as wake from "./desktop-wake"
import * as docker from "./docker"
import { dispatchPluginLifecycle } from "./plugin-hooks"
import * as pages from "./plugin-pages"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
})

function fixture(hook: PluginHook) {
  const db = openDatabase(":memory:")
  cleanup.push(() => db.close())
  const userId = crypto.randomUUID()
  db.createUser({
    id: userId,
    email: "hooks@example.org",
    role: "user",
    passwordHash: "unused",
    mustChangePassword: false,
    disabled: false,
    createdAt: 1,
  })
  db.ensureDesktop({
    userId,
    opencodePassword: "first",
    llmToken: "first",
    vikingKey: "first",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const manifest = JSON.stringify({
    hooks: [hook],
    dashboard: { pages: { entry: "server" } },
  })
  const plugin = {
    userId,
    pluginId: "example",
    id: "installed",
    version: "1.0.0",
    manifest,
    enabled: true,
    readme: null,
    createdAt: 1,
    updatedAt: 1,
  }
  db.createInstalledPlugin(plugin)
  function replace() {
    db.updateInstalledPlugin(userId, "example", {
      version: plugin.version,
      manifest,
      readme: null,
    })
  }
  const phase = spyOn(docker, "desktopPhase").mockResolvedValue("running")
  const setup = spyOn(docker, "pluginSetupDone").mockResolvedValue(undefined)
  cleanup.push(
    () => phase.mockRestore(),
    () => setup.mockRestore(),
  )
  return { db, userId, plugin, replace, phase, setup }
}

const scriptHook = {
  event: "user.login",
  run: "script",
  script: "true",
} as const

for (const change of ["reinstall", "toggle", "desktop", "password"] as const)
  test(`a ${change} change while login waits invalidates the reserved hook`, async () => {
    const { db, userId, setup, replace } = fixture(scriptHook)
    setup.mockImplementationOnce(async () => {
      if (change === "reinstall") replace()
      else if (change === "toggle") {
        db.setInstalledPluginEnabled(userId, "example", false)
        db.setInstalledPluginEnabled(userId, "example", true)
      } else
        db.rotateDesktopTokens(userId, {
          opencodePassword: "second",
          llmToken: change === "desktop" ? "second" : "first",
          vikingKey: "first",
        })
    })
    using script = spyOn(docker, "opencodeScript").mockResolvedValue({
      code: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      spawnError: null,
    })
    await dispatchPluginLifecycle(db, userId, "user.login")
    expect(script).not.toHaveBeenCalled()
    await dispatchPluginLifecycle(db, userId, "user.login")
    expect(script).toHaveBeenCalledTimes(1)
  })

test("a revoked login hook cannot wake a sleeping desktop", async () => {
  const { db, userId, phase } = fixture(scriptHook)
  phase.mockImplementationOnce(async () => {
    db.setDisabled(userId, true)
    return "sleeping"
  })
  using start = spyOn(wake, "wakeDesktop").mockResolvedValue(true)
  await dispatchPluginLifecycle(db, userId, "user.login")
  expect(start).not.toHaveBeenCalled()
})

test("a teardown never posts to a page from the previous install", async () => {
  const { db, userId } = fixture({
    event: "plugin.disable",
    endpoint: "/event",
  })
  using _state = spyOn(pages, "pageStateFor").mockReturnValue({
    revision: "retired",
    port: 4740,
    token: "page",
    ownerToken: "owner",
    alwaysOn: false,
    startedAt: 1,
  })
  using _base = spyOn(docker, "endpoint").mockResolvedValue("http://local.test")
  using send = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 204 }),
  )
  await dispatchPluginLifecycle(db, userId, "plugin.disable", "example")
  expect(send).not.toHaveBeenCalled()
})

for (const change of ["lookup", "create", "rename", "none"] as const) {
  test(`a hook rechecks the installation around session operations and drops unused responses (${change})`, async () => {
    const { db, userId, replace } = fixture({
      event: "user.login",
      run: "prompt",
      message: "test",
    })
    using _base = spyOn(docker, "endpoint").mockImplementation(async () => {
      if (change === "lookup") replace()
      return "http://local.test"
    })
    let cancelled = false
    const calls: string[] = []
    using send = spyOn(globalThis, "fetch").mockImplementation((async (url) => {
      const path = new URL(String(url)).pathname
      calls.push(path)
      if (path === "/session") {
        if (change === "create") replace()
        return Response.json({ id: "ses_a" })
      }
      if (path === "/session/ses_a") {
        if (change === "rename") replace()
        return new Response(null, { status: 204 })
      }
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true
          },
        }),
      )
    }) as typeof fetch)
    await dispatchPluginLifecycle(db, userId, "user.login")
    const expected = [
      "/session",
      "/session/ses_a",
      "/session/ses_a/prompt_async",
    ]
    expect(calls).toEqual(
      expected.slice(0, ["lookup", "create", "rename", "none"].indexOf(change)),
    )
    if (change === "none") {
      expect(cancelled).toBe(true)
      expect(send.mock.calls.at(-1)?.[1]?.redirect).toBe("error")
    }
  })
}

test("a teardown waiting on phase cannot start a script after its grace period", async () => {
  const { db, userId, phase } = fixture({
    event: "desktop.stop",
    script: "true",
    run: "script",
  })
  const paused = Promise.withResolvers<"running">()
  phase.mockReturnValueOnce(paused.promise)
  using script = spyOn(docker, "opencodeScript").mockResolvedValue({
    code: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    spawnError: null,
  })
  await dispatchPluginLifecycle(db, userId, "desktop.stop")
  paused.resolve("running")
  await Bun.sleep(0)
  expect(script).not.toHaveBeenCalled()
})

test("filters malformed, disabled, foreign and unrelated plugin rows before delivery", () => {
  const { db, userId, plugin } = fixture(scriptHook)
  const add = (id: string, edits: Partial<typeof plugin>) =>
    db.createInstalledPlugin({ ...plugin, id, pluginId: id, ...edits })
  add("bad", { manifest: "{" })
  add("strange", { manifest: JSON.stringify({ hooks: ["unknown"] }) })
  add("unrelated", {
    manifest: JSON.stringify({ hooks: [{ event: "user.logout" }] }),
  })
  add("disabled", { enabled: false })
  add("foreign", { userId: crypto.randomUUID() })
  add("second", { createdAt: 2 })
  expect(
    db.pluginHookCandidates(userId, "user.login").map((x) => x.pluginId),
  ).toEqual(["example", "second"])
  expect(
    db
      .pluginHookCandidates(userId, "user.login", "second")
      .map((x) => x.pluginId),
  ).toEqual(["second"])
})

test("an oversized session response is cancelled without a rename or prompt", async () => {
  const { db, userId } = fixture({
    event: "user.login",
    run: "prompt",
    message: "test",
  })
  using _base = spyOn(docker, "endpoint").mockResolvedValue("http://local.test")
  let cancelled = false
  using send = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1000001))
        },
        cancel() {
          cancelled = true
        },
      }),
    ),
  )
  using _log = spyOn(console, "error").mockImplementation(() => {})
  await dispatchPluginLifecycle(db, userId, "user.login")
  expect(send).toHaveBeenCalledTimes(1)
  expect(cancelled).toBe(true)
})

test("a session id must be a single bounded string segment before rename or prompt", async () => {
  const { db, userId } = fixture({
    event: "user.login",
    run: "prompt",
    message: "test",
  })
  using _base = spyOn(docker, "endpoint").mockResolvedValue("http://local.test")
  using send = spyOn(globalThis, "fetch")
  using _log = spyOn(console, "error").mockImplementation(() => {})
  for (const id of [{ invalid: true }, "ses_a/b", `ses_${"x".repeat(129)}`]) {
    send.mockResolvedValue(Response.json({ id }))
    await dispatchPluginLifecycle(db, userId, "user.login")
    expect(send).toHaveBeenCalledTimes(1)
    send.mockClear()
  }
})
