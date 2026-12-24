import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { Db, InstalledPlugin } from "@open-bot/db"
import * as wake from "./desktop-wake"
import * as docker from "./docker"
import * as pages from "./plugin-pages"
import { clearWebhookState, handlePluginWebhook } from "./plugin-webhooks"
import type { UpgradeServer } from "./preview"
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
    frameRevision: version,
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
  publicWebhookActive: (
    uid: string,
    plugin: string,
    id: string,
    revision: string,
    token: string | null,
  ) =>
    uid === row.userId &&
    plugin === row.pluginId &&
    row.enabled &&
    id === row.id &&
    revision === row.frameRevision &&
    token === row.webhookToken,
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
          pages.registerPageTokenForTests(
            userId,
            pluginId,
            "page",
            current.frameRevision,
          )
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

function dispatch(
  path: string,
  init?: RequestInit,
  server: UpgradeServer = { upgrade: () => false },
) {
  const url = new URL(prefix + path, control.url)
  return handlePluginWebhook(new Request(url, init), url, db, server)
}

test("a cancelled wake never boots a page or hands off a queued POST", async () => {
  const stop = new AbortController()
  onWake = () => stop.abort()
  await expect(
    dispatch("/ingest?ob_async=1", {
      method: "POST",
      body: "abandoned",
      signal: stop.signal,
    }),
  ).rejects.toMatchObject({ status: 499 })
  expect(boots).toBe(0)
  expect(seen).toHaveLength(0)
})

test("an accepted delivery outlives its caller and releases its unused reply", async () => {
  const stop = new AbortController()
  const upstream = Promise.withResolvers<Response>()
  const cancelled = Promise.withResolvers<void>()
  const send = spyOn(globalThis, "fetch").mockReturnValue(upstream.promise)
  try {
    const res = await dispatch("/ingest?ob_async=1", {
      method: "POST",
      body: "accepted",
      signal: stop.signal,
    })
    expect(res?.status).toBe(202)
    stop.abort()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
    upstream.resolve(
      new Response(
        new ReadableStream({
          cancel() {
            cancelled.resolve()
          },
        }),
      ),
    )
    await cancelled.promise
  } finally {
    send.mockRestore()
  }
}, 2000)

test("a foreground delivery follows disconnects even after streaming starts", async () => {
  const stop = new AbortController()
  const send = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("body"),
  )
  try {
    const res = await dispatch("/ping", { signal: stop.signal })
    expect(res?.status).toBe(200)
    const signal = send.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    stop.abort()
    expect(signal?.aborted).toBe(true)
  } finally {
    send.mockRestore()
  }
})

test("credentials rotated during a slow POST hide the reply and never replay it", async () => {
  row.webhookToken = "old"
  let cancelled = false
  const send = spyOn(globalThis, "fetch").mockImplementation((async () => {
    row = { ...row, webhookToken: "new" }
    return new Response(
      new ReadableStream({
        cancel() {
          cancelled = true
        },
      }),
    )
  }) as unknown as typeof fetch)
  try {
    const res = await dispatch("/ingest", {
      method: "POST",
      body: "once",
      headers: { "x-open-bot-webhook-secret": "old" },
    })
    expect(res?.status).toBe(404)
    expect(res?.headers.get("cache-control")).toBe("no-store")
    expect(cancelled).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    send.mockRestore()
  }
})

test("the same release installed again during address resolution does not inherit a delivery", async () => {
  onResolve = () => {
    row = { ...row, frameRevision: "replacement" }
  }
  const res = await hit("/ingest", { method: "POST", body: "once" })
  expect(res.status).toBe(503)
  expect(seen).toHaveLength(0)
})

test("public socket ownership expires with the exact install revision or secret", async () => {
  const sockets: Parameters<UpgradeServer["upgrade"]>[1]["data"][] = []
  const open = async () => {
    await dispatch(
      "/ping",
      { headers: { upgrade: "websocket", "x-open-bot-webhook-secret": "old" } },
      {
        upgrade(_req, { data }) {
          sockets.push(data)
          return true
        },
      },
    )
    const socket = sockets.pop()
    if (!socket) throw Error("expected upgrade")
    return socket
  }
  row.webhookToken = "old"
  const pending = await open()
  const active = await open()
  expect(active.onOpen?.(() => {})).toBe(true)
  expect(active.onActivity?.()).toBe(true)
  row = { ...row, webhookToken: "new" }
  expect(active.onActivity?.()).toBe(false)
  expect(pending.onOpen?.(() => {})).toBe(false)
  active.onClose?.()
  row = { ...row, webhookToken: "old" }
  const next = await open()
  expect(next.onOpen?.(() => {})).toBe(true)
  row = { ...row, frameRevision: "new" }
  expect(next.onActivity?.()).toBe(false)
  next.onClose?.()
})

test("a declared oversized body never wakes the desktop", async () => {
  await expect(
    dispatch("/ingest", {
      method: "POST",
      headers: { "content-length": "25000001" },
    }),
  ).rejects.toMatchObject({ status: 413 })
  expect(wakes).toBe(0)
})

test("a cancelled upload never forwards its prefix", async () => {
  const stop = new AbortController()
  const sent = Promise.withResolvers<void>()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array([1]))
        sent.resolve()
      },
      cancel() {
        cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  const result = dispatch("/ingest?ob_async=1", {
    method: "POST",
    body,
    signal: stop.signal,
  })
  await sent.promise
  stop.abort()
  await expect(result).rejects.toMatchObject({ status: 499 })
  expect(cancelled).toBe(true)
  expect(seen).toHaveLength(0)
})

for (const rotate of [false, true]) {
  test(`queued WebSocket frames ${rotate ? "expire after a secret change" : "reach the approved page once"}`, async () => {
    const dialing = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const queued = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<number>()
    const messages: string[] = []
    upstream.stop(true)
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, server) {
        dialing.resolve()
        await proceed.promise
        if (server.upgrade(req, { data: undefined })) return
        return new Response(null, { status: 400 })
      },
      websocket: {
        message(ws, message) {
          messages.push(String(message))
          ws.close(1000)
        },
      },
    })
    const client = new WebSocket(
      `${control.url.origin.replace(/^http/, "ws") + prefix}/ping`,
    )
    client.onclose = (event) => closed.resolve(event.code)
    const active = spyOn(db, "publicWebhookActive")
    try {
      await dialing.promise
      active.mockImplementationOnce(() => {
        queued.resolve()
        return true
      })
      client.send("during-handshake")
      await queued.promise
      if (rotate) row = { ...row, webhookToken: "changed" }
      proceed.resolve()
      expect(await closed.promise).toBe(rotate ? 1008 : 1000)
      expect(messages).toEqual(rotate ? [] : ["during-handshake"])
    } finally {
      active.mockRestore()
      proceed.resolve()
      client.close()
    }
  })
}
