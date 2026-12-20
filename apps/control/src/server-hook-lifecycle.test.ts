import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { Db, InstalledPlugin } from "@open-bot/db"
import * as wake from "./desktop-wake"
import * as docker from "./docker"
import * as pages from "./plugin-pages"
import { clearWebhookState } from "./plugin-webhooks"
import { createServer } from "./server"

// Real listener, webhook proxy and HTTP upstream. Stage only the desktop and
// its page process so a wake or an install can pause at a known boundary.
const userId = crypto.randomUUID()
const pluginId = "reader"
const prefix = `/hooks/${userId}/${pluginId}`
const routes = ["/ping", "/ingest", "/dl-signed/*"]
function install(publicRoutes = routes, version = "1.0.0") {
  return {
    id: "install",
    userId,
    pluginId,
    version,
    enabled: true,
    webhookToken: null,
    manifest: {
      dashboard: { pages: { public: true, entry: "server.ts", publicRoutes } },
    },
  } as unknown as InstalledPlugin
}
let row: InstalledPlugin
const db = {
  installedPlugin: () => row,
  userById: () => ({ id: userId, disabled: false }),
  desktop: () => ({ userId }),
} as unknown as Db
const seen: string[] = []
const bytes = new Uint8Array([0, 255, 1, 0, 2])
let restoring = false
let setup: Promise<void>
let onWake: () => void
let onResolve: () => void
let wakes = 0
let boots = 0
let control: ReturnType<typeof createServer>
let upstream: ReturnType<typeof Bun.serve>
const restore: (() => void)[] = []

beforeEach(() => {
  row = install()
  seen.length = wakes = boots = 0
  restoring = false
  setup = Promise.resolve()
  onWake = onResolve = () => {}
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      seen.push(`${req.method} ${path} ${await req.text()}`.trim())
      if (req.headers.get("x-open-bot-page-token") !== "page")
        return new Response(null, { status: 401 })
      if (path === "/ping" && req.method === "GET") return new Response("pong")
      if (path === "/ingest" && req.method === "POST") return new Response("ok")
      if (path.startsWith("/dl-signed/"))
        return path.includes("/expired/")
          ? new Response(null, { status: 404 })
          : new Response(bytes)
      return new Response("method not allowed", { status: 405 })
    },
  })
  const spies = [
    spyOn(wake, "wakeDesktop").mockImplementation(async () => {
      wakes++
      onWake()
      return true
    }),
    spyOn(docker, "pluginSetupInFlight").mockImplementation(() => restoring),
    spyOn(docker, "pluginSetupDone").mockImplementation(async () => {
      await setup
      restoring = false
    }),
    spyOn(pages, "ensurePluginPageServer").mockImplementation(
      async (_, current) => {
        if (restoring) throw new Error("launched before payload restored")
        if (current.version !== row.version)
          throw new Error("started the old release")
        if (!pages.pageStateFor(userId, pluginId)) {
          boots++
          pages.registerPageTokenForTests(userId, pluginId, "page")
        }
        return 4741
      },
    ),
    spyOn(docker, "endpoint").mockImplementation(async () => {
      onResolve()
      return upstream.url.origin
    }),
  ]
  for (const spy of spies) restore.push(() => spy.mockRestore())
  control = createServer(db, {} as never, "127.0.0.1", {} as never, { port: 0 })
})
afterEach(() => {
  control.stop(true)
  upstream.stop(true)
  for (const undo of restore.splice(0)) undo()
  pages.clearPluginPageState()
  clearWebhookState()
})
const hit = (path: string, init?: RequestInit) =>
  fetch(new URL(prefix + path, control.url), init)

test("#403 waits for boot setup, forwards each cold or warm request once and preserves a real 405", async () => {
  restoring = true
  expect(await (await hit("/ping")).text()).toBe("pong")
  expect(await (await hit("/ping")).text()).toBe("pong")
  pages.clearPluginPageState()
  restoring = true
  expect(
    await (await hit("/ingest", { method: "POST", body: "sample" })).text(),
  ).toBe("ok")
  const refusal = await hit("/ingest")
  expect(refusal.status).toBe(405)
  expect(refusal.headers.get("cache-control")).toContain("no-store")
  expect(boots).toBe(2)
  expect(seen).toEqual([
    "GET /ping",
    "GET /ping",
    "POST /ingest sample",
    "GET /ingest",
  ])
})

test("#416 a pack refresh during wake uses the current release and refuses a revoked path", async () => {
  onWake = () => {
    row = install(["/ping"], "2.0.0")
  }
  expect((await hit("/ping")).status).toBe(200)
  row = install()
  expect((await hit("/dl-signed/fresh/file")).status).toBe(404)
  expect(seen).toEqual(["GET /ping"])
})

test("#417 a changed page process or access rule during address lookup cannot receive the request", async () => {
  onResolve = () => {
    pages.registerPageTokenForTests(userId, pluginId, "page")
  }
  const changing = await hit("/ingest", { method: "POST", body: "once" })
  expect(changing.status).toBe(503)
  expect(changing.headers.get("retry-after")).toBeTruthy()
  expect(changing.headers.get("cache-control")).toBe("no-store")
  onResolve = () => {
    row = install(["/ping"])
  }
  expect((await hit("/dl-signed/fresh/file")).status).toBe(404)
  expect(seen).toEqual([])
})

test("#416 #417 wildcard additions and removals take effect immediately across overlapping downloads", async () => {
  row = install(["/ping"])
  const denied = await hit("/dl-signed/first/file")
  expect(denied.status).toBe(404)
  expect(denied.headers.get("cache-control")).toBe("no-store")
  expect(wakes).toBe(0)
  row = install(routes, "2.0.0")
  async function download(i: number) {
    const res = await hit(`/dl-signed/token-${i}/file`)
    expect(res.status).toBe(200)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  }
  await download(0)
  await Promise.all(Array.from({ length: 8 }, (_, i) => download(i + 1)))
  expect((await hit("/dl-signed/expired/file")).status).toBe(404)
  expect((await hit("/dl-signed-other/secret")).status).toBe(404)
  row = install(["/ping"], "3.0.0")
  expect((await hit("/dl-signed/last/file")).status).toBe(404)
  expect(wakes).toBe(10)
  expect(seen).toHaveLength(10)
})

test("an update blocks this plugin only and never accepts a stale async delivery", async () => {
  await pages.withPluginPageUpdate(userId, pluginId, async () => {
    const res = await hit("/ingest?ob_async=1", {
      method: "POST",
      body: "sample",
    })
    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).toBeTruthy()
    expect(wakes).toBe(0)
    expect(seen).toEqual([])
  })
  await pages.withPluginPageUpdate(userId, "other", async () => {
    expect((await hit("/ping")).status).toBe(200)
  })
  expect(seen).toEqual(["GET /ping"])
})

test("a webhook secret rotated during wake invalidates the request before launch", async () => {
  row.webhookToken = "previous"
  onWake = () => {
    row = { ...row, webhookToken: "current" }
  }
  const res = await hit("/ping", {
    headers: { "x-open-bot-webhook-secret": "previous" },
  })
  expect(res.status).toBe(404)
  expect(boots).toBe(0)
  expect(seen).toEqual([])
})

test("#403 slow boot returns a retry hint without queuing the POST for later", async () => {
  const pending = Promise.withResolvers<void>()
  setup = pending.promise
  restoring = true
  const res = await hit("/ingest", { method: "POST", body: "sample" })
  expect(res.status).toBe(503)
  expect(res.headers.get("retry-after")).toBe("2")
  expect(await res.json()).toMatchObject({
    code: "plugin_page_starting",
    retryable: true,
  })
  pending.resolve()
  await Promise.resolve()
  expect(boots).toBe(0)
  expect(seen).toEqual([])
  expect(
    (await hit("/ingest", { method: "POST", body: "sample" })).status,
  ).toBe(200)
  expect(seen).toEqual(["POST /ingest sample"])
}, 8000)
