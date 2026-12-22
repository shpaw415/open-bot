import { afterEach, beforeEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { type Db, openDatabase } from "@open-bot/db"
import { validatePluginManifest } from "@open-bot/plugin-kit"
import { app } from "../../../../examples/plugin-services/invoicing/server"
import {
  createPluginHandler,
  OWNER_TOKEN_HEADER,
} from "../../../../packages/plugin-server/src"
import { automaticUpdateAllowed } from "../plugin-dependencies"
import { sha256 } from "../passwords"
import {
  clearPluginPageState,
  registerPageTokenForTests,
} from "../plugin-pages"
import { handlePlugins } from "../plugins"
import { applyPluginInstall } from "../plugins-apply"
import { invokeService, serviceCatalog } from "./broker"
import { runService } from "./service-runtime"

const read = (path: string) =>
  readFileSync(
    new URL("../../../../examples/plugin-services/" + path, import.meta.url),
    "utf8",
  )
function manifest(name: string) {
  const parsed = validatePluginManifest(
    JSON.parse(read(name + "/open-bot.plugin.json")),
  )
  if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
  return parsed.manifest
}
const consumer = manifest("invoicing")
const provider = manifest("accounting")
const files = provider.files!.map((f) => ({
  name: f.name,
  content: read("accounting/" + f.source),
  exec: false,
}))
const pins = files
  .map((f) => "accounting@3.0.0/" + f.name + "=" + sha256(f.content))
  .join(",")
const initial = process.env.OPEN_BOT_SERVICE_WORKERS
const token = "a".repeat(64)
const callBody = { binding: "LEGACY", method: "quote", input: { cents: 1000 } }
const user = {
  id: "alice",
  email: "alice@localhost",
  role: "user" as const,
  passwordHash: "hash",
  createdAt: 1,
  mustChangePassword: false,
  disabled: false,
}
let db: Db
const url = new URL("https://dashboard.test/api/plugins/services")
const headers = {
  "content-type": "application/json",
  cookie: "session=test",
  origin: url.origin,
}
const put = (body: unknown, agent = false, origin = url.origin) =>
  handlePlugins(
    new Request(url, {
      method: "PUT",
      headers: { ...headers, origin },
      body: JSON.stringify(body),
    }),
    url,
    db,
    user,
    { emit() {} },
    undefined,
    agent,
  )
const call = (body: unknown = callBody, t = token) =>
  new Request(url + "/call", {
    method: "POST",
    headers: { "content-type": "application/json", "x-open-bot-page-token": t },
    body: JSON.stringify(body),
  })
const catalog = () => serviceCatalog(db, user.id).imports
function change(index = 0, revoke = false) {
  const item = catalog()[index]!
  return {
    consumer: consumer.id,
    binding: item.binding,
    provider: revoke ? null : provider.id,
    revision: item.choices[0]?.revision,
    current: item.current?.id ?? null,
  }
}
const install = (payload = files) =>
  applyPluginInstall(
    db,
    user,
    {
      id: provider.id,
      version: provider.version,
      status: "approved",
      manifest: provider,
      readme: null,
      downloads: 0,
    },
    {
      source: "local",
      localPath: "/home/agent/accounting",
      guide: null,
      files: payload,
    },
  )
beforeEach(async () => {
  process.env.OPEN_BOT_SERVICE_WORKERS = pins
  db = openDatabase(":memory:")
  db.createUser(user)
  db.createInstalledPlugin({
    id: "inv",
    userId: user.id,
    pluginId: consumer.id,
    version: consumer.version,
    manifest: JSON.stringify(consumer),
    source: "marketplace",
    readme: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  registerPageTokenForTests(
    user.id,
    consumer.id,
    token,
    db.installedPlugin(user.id, consumer.id)!.frameRevision,
  )
  await install()
})
afterEach(() => {
  clearPluginPageState()
  db.close()
  if (initial === undefined) delete process.env.OPEN_BOT_SERVICE_WORKERS
  else process.env.OPEN_BOT_SERVICE_WORKERS = initial
})

test("explicit per-account selection, CSRF protection and stale edits", async () => {
  expect(catalog().map((i) => i.choices.length)).toEqual([1, 1])
  expect(serviceCatalog(db, "bob")).toEqual({ imports: [], providers: [] })
  expect(JSON.stringify(catalog())).not.toContain("export default")
  const first = change()
  expect((await put(first, true))?.status).toBe(403)
  expect((await put(first, false, "https://other.test"))?.status).toBe(403)
  await expect(invokeService(call(), db)).rejects.toMatchObject({ status: 403 })
  expect((await put(first))?.status).toBe(200)
  expect(catalog().map((i) => i.current?.active)).toEqual([true, undefined])
  await expect(put(first)).rejects.toMatchObject({ status: 409 })
  expect(automaticUpdateAllowed(db, user.id, consumer.id)).toBe(false)
  await put(change(0, true))
  expect(automaticUpdateAllowed(db, user.id, consumer.id)).toBe(true)
  expect(catalog()[0]?.current).toBeNull()
})

test("pin, team mode, same-version replacement and page revision all gate access", async () => {
  const first = change()
  await put(first)
  process.env.OPEN_BOT_SERVICE_WORKERS = ""
  expect(catalog()[0]?.choices).toHaveLength(0)
  await expect(invokeService(call(), db)).rejects.toMatchObject({ status: 403 })
  process.env.OPEN_BOT_SERVICE_WORKERS = pins
  await expect(
    install(files.map((f) => ({ ...f, content: f.content + " " }))),
  ).rejects.toMatchObject({ code: "service_not_approved" })
  expect(catalog()[0]?.current?.active).toBe(true)
  await install()
  expect(catalog()[0]?.current).toBeNull()
  await expect(put(first)).rejects.toMatchObject({ status: 409 })
  await put(change())
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect(catalog()[0]?.choices).toHaveLength(0)
  db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
  db.updateInstalledPlugin(user.id, consumer.id, {
    version: consumer.version,
    manifest: JSON.stringify(consumer),
    readme: null,
  })
  expect(catalog()[0]?.current?.active).toBe(false)
  await put(change())
  await expect(invokeService(call(), db)).rejects.toMatchObject({ status: 403 })
})

test("the broker accepts only the grant's methods, inputs and outputs", async () => {
  await put(change())
  const run = async () => ({ total: 1100 })
  for (const body of [
    { ...callBody, provider: "other" },
    { ...callBody, input: { cents: "1" } },
    { ...callBody, input: { cents: 1, note: "extra" } },
  ])
    await expect(invokeService(call(body), db, run)).rejects.toMatchObject({
      status: 400,
    })
  for (const body of [
    { ...callBody, method: "admin" },
    { ...callBody, binding: "CURRENT" },
  ])
    await expect(invokeService(call(body), db, run)).rejects.toMatchObject({
      status: 403,
    })
  await expect(
    invokeService(call(callBody, "b".repeat(64)), db, run),
  ).rejects.toMatchObject({ status: 403 })
  await expect(
    invokeService(call("x".repeat(33000)), db, run),
  ).rejects.toMatchObject({ status: 413 })
  await expect(
    invokeService(call(), db, async () => ({ total: "wrong" })),
  ).rejects.toMatchObject({ code: "service_output" })
  expect(await (await invokeService(call(), db, run)).json()).toEqual({
    output: { total: 1100 },
  })
})

test("switching providers and disabling the selected one never silently falls back", async () => {
  const alternative = { ...provider, id: "alternative" }
  process.env.OPEN_BOT_SERVICE_WORKERS =
    pins + "," + pins.replaceAll("accounting@", "alternative@")
  await applyPluginInstall(
    db,
    user,
    {
      id: alternative.id,
      version: alternative.version,
      status: "approved",
      manifest: alternative,
      readme: null,
      downloads: 0,
    },
    {
      source: "local",
      localPath: "/home/agent/alternative",
      files,
      guide: null,
    },
  )
  const options = catalog()[0]!.choices
  expect(options).toHaveLength(2)
  for (const choice of options) {
    await put({ ...change(), provider: choice.id, revision: choice.revision })
    expect(catalog()[0]?.current?.provider).toBe(choice.id)
  }
  db.setInstalledPluginEnabled(user.id, options[1]!.id, false)
  expect(catalog()[0]?.current?.active).toBe(false)
  await expect(invokeService(call(), db)).rejects.toMatchObject({ status: 403 })
})

test("an account can have two outstanding calls and recovers capacity afterwards", async () => {
  await put(change())
  const gate = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  let count = 0
  const slow = async () => {
    if (++count === 2) ready.resolve()
    await gate.promise
    return { total: 1100 }
  }
  const running = [
    invokeService(call(), db, slow),
    invokeService(call(), db, slow),
  ]
  await ready.promise
  try {
    await expect(invokeService(call(), db, slow)).rejects.toMatchObject({
      status: 429,
    })
  } finally {
    gate.resolve()
    await Promise.all(running)
  }
  expect((await invokeService(call(), db, slow)).status).toBe(200)
  await expect(
    invokeService(call(), db, slow, () => false),
  ).rejects.toMatchObject({ status: 429 })
})

test("revoke and immediately rebind aborts and discards an outstanding response", async () => {
  await put(change())
  let aborted = false
  await expect(
    invokeService(call(), db, async (_src, _method, _input, signal) => {
      await put(change(0, true))
      await put(change())
      aborted = signal.aborted
      return { total: 1100 }
    }),
  ).rejects.toMatchObject({ status: 403 })
  expect(aborted).toBe(true)
})

test.skipIf(process.env.TEST_SERVICE_DOCKER !== "1")(
  "one provider serves two interfaces concurrently in disposable containers",
  async () => {
    await put(change())
    await put(change(1))
    const { createServer } = await import("../server")
    const hub = new Proxy({}, { get: () => () => {} })
    const server = createServer(db, {} as never, "127.0.0.1", hub as never, {
      port: 0,
    })
    const ownerToken = "b".repeat(64)
    const page = await createPluginHandler(app, {
      env: {
        OPEN_BOT_CONTROL_URL: `http://127.0.0.1:${server.port}`,
        OPEN_BOT_PAGE_TOKEN: token,
        OPEN_BOT_PAGE_OWNER_TOKEN: ownerToken,
      },
    })
    try {
      const result = await page.fetch(
        new Request("http://page.test/api/quotes", {
          headers: { [OWNER_TOKEN_HEADER]: ownerToken },
        }),
      )
      expect(await result?.json()).toEqual({
        legacy: { total: 1100 },
        current: { total: 1150 },
      })
    } finally {
      server.stop(true)
      await page.close()
    }
    const probe =
      'let n=0; export default { probe(){ console.log("noise"); return {n:++n} } }'
    for (let i = 0; i < 2; i++)
      expect(
        await runService(probe, "probe", {}, AbortSignal.timeout(10000)),
      ).toEqual({ n: 1 })
    await expect(
      runService(
        'export default {probe(){return "x".repeat(33000)}}',
        "probe",
        {},
        AbortSignal.timeout(10000),
      ),
    ).rejects.toMatchObject({ status: 503 })
  },
  30000,
)
