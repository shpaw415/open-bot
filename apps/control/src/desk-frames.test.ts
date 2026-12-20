import { afterAll, beforeAll, expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { sweepDesktopLeases } from "./desktop-lease"
import { sha256 } from "./passwords"
import {
  clearPluginPageState,
  parsePageFramePath,
  touchPageFrameToken,
} from "./plugin-pages"
import { createServer } from "./server"

const db = openDatabase(":memory:")
const previous = process.env.OPEN_BOT_DESKTOP_MODE
const oldPort = process.env.PORT
const userId = crypto.randomUUID()
const pluginId = "stock-pro"
const tabId = "orders"
const childId = "child-pro"
let base: string
let server: ReturnType<typeof createServer>
const cookie = "ob_session=first"
const mintPath = "/api/pages/frame"
const renewPath = "/api/desk-frames/renew"
const retirePath = "/api/desk-frames/retire"
const embedPath = "/api/desk-frames/embed"

function install(id = pluginId) {
  db.createInstalledPlugin({
    id: crypto.randomUUID(),
    userId,
    pluginId: id,
    version: "1.0.0",
    readme: null,
    enabled: true,
    manifest: JSON.stringify({
      id,
      name: id,
      dashboard: {
        pages: { entry: "server.ts" },
        tabs: [{ id: tabId, kind: "app", title: "Orders" }],
      },
    }),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
}

beforeAll(() => {
  process.env.PORT = "0"
  process.env.OPEN_BOT_DESKTOP_MODE = "1"
  db.createUser({
    id: userId,
    email: "frames@example.com",
    passwordHash: "_",
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  })
  for (const token of ["first", "second"])
    db.createSession({
      id: token,
      userId,
      tokenHash: sha256(token),
      expiresAt: Date.now() + 3600_000,
    })
  install()
  install(childId)
  install("frame")
  server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new Proxy({}, { get: () => () => {} }) as never,
  )
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
  clearPluginPageState()
  db.close()
  if (previous === undefined) delete process.env.OPEN_BOT_DESKTOP_MODE
  else process.env.OPEN_BOT_DESKTOP_MODE = previous
  if (oldPort === undefined) delete process.env.PORT
  else process.env.PORT = oldPort
})

function post(path: string, body: unknown, extra: Record<string, string> = {}) {
  return fetch(base + path, {
    method: "POST",
    headers: {
      origin: base,
      cookie,
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      ...extra,
    },
    body: JSON.stringify(body),
  })
}
function mintBody() {
  const row = db.installedPlugin(userId, pluginId)!
  return {
    pluginId,
    path: "/",
    desktop: {
      version: 1,
      installId: row.id,
      frameRevision: row.frameRevision,
      tabId,
    },
  }
}
function token(url: string) {
  return parsePageFramePath(new URL(url, base).pathname)!.token
}
async function mint() {
  const response = await post(mintPath, mintBody())
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  const data = (await response.json()) as {
    frameUrl: string
    desktop: {
      handle: string
      proof: string
      expiresAt: number
      version: number
    }
  }
  expect(data.desktop.version).toBe(1)
  expect(data.frameUrl).not.toContain(data.desktop.proof)
  expect(data.frameUrl).not.toContain(data.desktop.handle)
  return { ...data.desktop, token: token(data.frameUrl) }
}
function embedBody(handle: string) {
  const row = db.installedPlugin(userId, childId)
  return {
    handle,
    pluginId: childId,
    tabId,
    path: "/",
    installId: row?.id,
    frameRevision: row?.frameRevision,
  }
}
async function ticket(handle: string) {
  const response = await post(embedPath, embedBody(handle))
  expect(response.status).toBe(200)
  return ((await response.json()) as { embedUrl: string }).embedUrl
}
function redeem(url: string) {
  return fetch(new URL(url, base), {
    redirect: "manual",
    headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
  })
}

test("Desktop variant fails closed behind flag, session, CSRF and exact app identity", async () => {
  const b = mintBody()
  process.env.OPEN_BOT_DESKTOP_MODE = "0"
  try {
    expect((await post(mintPath, b)).status).toBe(404)
    const classic = await post(mintPath, { pluginId })
    expect(classic.status).toBe(200)
    expect(await classic.json()).not.toHaveProperty("desktop")
  } finally {
    process.env.OPEN_BOT_DESKTOP_MODE = "1"
  }
  for (const path of [mintPath, renewPath, retirePath, embedPath]) {
    expect(
      (await post(path, b, { cookie: "", authorization: "Bearer agent" }))
        .status,
    ).toBe(401)
    expect(
      (await post(path, b, { origin: "https://evil.example" })).status,
    ).toBe(403)
    expect((await post(path, b, { origin: "null" })).status).toBe(403)
  }
  expect((await fetch(base + retirePath, { headers: { cookie } })).status).toBe(
    404,
  )
  for (const variant of [
    { version: 2 },
    { tabId: "missing" },
    { installId: "old" },
    { frameRevision: "old" },
  ]) {
    expect(
      (await post(mintPath, { ...b, desktop: { ...b.desktop, ...variant } }))
        .status,
    ).toBeGreaterThanOrEqual(400)
  }
  for (const variant of [
    { passive: true },
    { embed: true },
    { path: "/../secret" },
    { path: "//bad.test" },
  ]) {
    expect((await post(mintPath, { ...b, ...variant })).status).toBe(400)
  }
})

test("batch renewal and targeted retirement are bound to the exact cookie session", async () => {
  const a = await mint(),
    b = await mint()
  expect(a.handle).not.toBe(b.handle)
  expect(a.proof).not.toBe(b.proof)
  expect(touchPageFrameToken(a.token, a.expiresAt - 1)?.expiresAt).toBe(
    a.expiresAt,
  )
  const other = { cookie: "ob_session=second" }
  const handles = [a.handle, b.handle]
  expect((await post(renewPath, { handles }, other)).status).toBe(403)
  expect((await post(retirePath, { handle: a.handle }, other)).status).toBe(403)
  expect(
    (await post(renewPath, { handles: [a.handle, a.handle] })).status,
  ).toBe(400)
  const result = await post(renewPath, { handles })
  expect(await result.json()).toMatchObject({
    results: handles.map((handle) => ({ handle, status: "ok" })),
  })
  for (let i = 0; i < 2; i++)
    expect((await post(retirePath, { handle: a.handle })).status).toBe(200)
  expect(touchPageFrameToken(a.token)).toBeNull()
  expect(touchPageFrameToken(b.token)).toBeTruthy()
  sweepDesktopLeases(Date.now() + 120_001)
  expect(touchPageFrameToken(b.token)).toBeNull()
  expect(await (await post(renewPath, { handles })).json()).toMatchObject({
    results: [{ status: "revoked" }, { status: "expired" }],
  })
})

test("parent and child revisions bind outstanding tickets and redeemed descendants", async () => {
  const a = await mint()
  expect(
    (
      await post(embedPath, {
        handle: a.handle,
        pluginId: childId,
        tabId,
        fromPluginId: "forged",
      })
    ).status,
  ).toBe(400)
  const reviewed = embedBody(a.handle)
  const stale = await ticket(a.handle)
  install(childId)
  expect((await post(embedPath, reviewed)).status).toBe(403)
  expect((await redeem(stale)).status).toBe(401)
  const live = await ticket(a.handle),
    pending = await ticket(a.handle)
  const redirected = await redeem(live)
  expect(redirected.status).toBe(302)
  const child = token(redirected.headers.get("location")!)
  expect(touchPageFrameToken(child)?.embedFrom).toBe(pluginId)
  expect((await redeem(live)).status).toBe(401)
  await post(retirePath, { handle: a.handle })
  expect((await redeem(pending)).status).toBe(401)
  expect(touchPageFrameToken(child)).toBeNull()
})

test("same-version upsert, disable/re-enable, session loss invalidate current and future access", async () => {
  const original = mintBody()
  const a = await mint()
  const pending = await ticket(a.handle)
  install()
  expect(mintBody().desktop.installId).toBe(original.desktop.installId)
  expect(mintBody().desktop.frameRevision).not.toBe(
    original.desktop.frameRevision,
  )
  expect((await post(mintPath, original)).status).toBe(403)
  expect((await redeem(pending)).status).toBe(401)
  expect(touchPageFrameToken(a.token)).toBeNull()
  const b = await mint()
  db.setInstalledPluginEnabled(userId, pluginId, false)
  db.setInstalledPluginEnabled(userId, pluginId, true)
  expect(touchPageFrameToken(b.token)).toBeNull()
  const c = await mint()
  db.deleteSession("first")
  try {
    expect((await post(renewPath, { handles: [c.handle] })).status).toBe(401)
    expect(touchPageFrameToken(c.token)).toBeNull()
  } finally {
    db.createSession({
      id: "first",
      userId,
      tokenHash: sha256("first"),
      expiresAt: Date.now() + 3600_000,
    })
  }
})

test("vault approval is bound to the original session, document and target revision", async () => {
  const a = await mint()
  const headers = { "x-open-bot-desktop-handle": a.handle }
  const url = (id: string) => `/api/plugins/installed/${id}/vault/commit`
  // An empty body reaches ordinary input validation only for the approved
  // window. Stale or foreign handles are refused before processing any secret.
  expect((await post(url(pluginId), {}, headers)).status).toBe(400)
  expect((await post(url(childId), {}, headers)).status).toBe(403)
  expect(
    (await post(url(pluginId), {}, { ...headers, cookie: "ob_session=second" }))
      .status,
  ).toBe(403)
  install()
  const stale = await post(url(pluginId), {}, headers)
  expect(stale.status).toBe(403)
  expect(await stale.json()).toMatchObject({ code: "unavailable" })
})

test("Desktop dashboard calls refuse foreign cookies, sibling plugins and old revisions before renewal", async () => {
  const otherId = crypto.randomUUID()
  db.createUser({
    id: otherId,
    email: "other-frame@example.com",
    passwordHash: "_",
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  })
  db.createSession({
    id: "other",
    userId: otherId,
    tokenHash: sha256("other"),
    expiresAt: Date.now() + 3600_000,
  })

  const { handle } = await mint()
  const headers = { "x-open-bot-desktop-handle": handle, "x-open-bot-plugin-id": pluginId }
  const get = (path: string, extra: Record<string, string>) =>
    fetch(base + path, { headers: { cookie, ...extra } })
  const list = "/api/pack-db"
  const state = (plugin: string) => `/api/plugins/db/${plugin}/state`
  const files = "/api/workspace/files/exists"
  // Ordinary validation follows the lease check. The fixture has no DB.
  expect((await get(list, headers)).status).toBe(200)
  expect((await get(state(pluginId), headers)).status).toBe(404)
  expect((await post(files, {}, headers)).status).toBe(400)
  expect((await get(list, { "x-open-bot-desktop-handle": handle })).status).toBe(403)
  expect((await get(list, { ...headers, "x-open-bot-plugin-id": childId })).status).toBe(403)
  expect((await get(state(childId), headers)).status).toBe(403)
  const denied = async (extra: Record<string, string>) => {
    for (const response of await Promise.all([
      get(list, extra),
      post(list + "/example/notes/query", {}, extra),
      post(list + "/example/notes/exec", {}, extra),
      get(state(pluginId), extra),
      get(`/api/plugins/db/${pluginId}/pull`, extra),
      post(`/api/plugins/db/${pluginId}/push`, {}, extra),
      get(`/api/plugin-thread-images?plugin=${pluginId}`, extra),
      post(files, {}, extra),
      get("/api/opencode/file?path=docs", extra),
      get("/api/workspace/file?path=docs", extra),
    ])) {
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: "desktop_revoked" })
    }
  }
  await denied({ ...headers, cookie: "ob_session=other" })
  await denied({ ...headers, cookie: "ob_session=second" })
  expect((await get(list, headers)).status).toBe(200)
  install()
  await denied(headers)
  expect((await get(list, {})).status).toBe(200)
})
