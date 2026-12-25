import { afterEach, expect, test } from "bun:test"
import { sha256 } from "../passwords"
import { createServer } from "../server"
import { desktopCoordinator } from "./coordinator"
import { account } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopHistory } from "./history"
import { installPage, pageBody, pageManifest } from "./page-test-support"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
const endpoint = "/api/preview/frame"
const html = "<!doctype html><p>Bonjour 🌍</p>"
const sessionId = "ses_demo"
function response(
  data: string,
  mime = "text/html; charset=utf-8",
  headers = "",
) {
  return `HTTP/1.1 200 OK\r\nContent-Type: ${mime}\r\nContent-Length: ${Buffer.byteLength(data)}\r\n${headers}\r\n${data}`
}

async function setup(ready = true) {
  const { db, store, placement, close } = fixture()
  const login = account(db, "alice", "one")
  account(db, "alice", "two")
  account(db, "bob")
  const calls: string[] = []
  const actions: string[] = []
  const state = {
    approved: true,
    generation: "wake1" as string | null,
    sessions: [{ id: sessionId, title: "Main" }] as unknown,
    reply: response(
      html,
      "text/html",
      "Set-Cookie: private=1\r\nLocation: /redirect\r\nContent-Security-Policy: default-src *\r\nAccess-Control-Allow-Origin: *\r\n",
    ),
    before: async (_service: string) => {},
  }
  let probing = true
  const coordinator = desktopCoordinator(store, {
    approved: () => state.approved,
    lifecycle: () => async (line) => {
      actions.push(line)
      return `${line} running\n`
    },
    password: () => "secret",
    routes: {
      async open({ service }) {
        const probe = probing
        const written = Promise.withResolvers<void>()
        let sent = false
        return {
          async write(chunk: Uint8Array) {
            if (!probe) calls.push(Buffer.from(chunk).toString())
            written.resolve()
          },
          async read() {
            if (sent) return null
            sent = true
            await written.promise
            if (probe) return Buffer.from(response(""))
            await state.before(service)
            return Buffer.from(
              service === "preview" || service === "page"
                ? state.reply
                : response(JSON.stringify(state.sessions), "application/json"),
            )
          },
          close() {
            written.resolve()
          },
        }
      },
      shutdown() {},
    },
  })
  if (ready) await coordinator.ensure(placement)
  probing = false
  actions.length = 0
  const pilot = desktopHistory(db, coordinator, () => state.generation, {
    previews: true,
    pages: true,
  })
  const server = createServer(db, {} as never, "127.0.0.1", pilot.hub, {
    port: 0,
    historyPilot: pilot,
  })
  cleanups.push(async () => {
    await server.stop(true)
    await coordinator.shutdown()
    close()
    expect(actions).toHaveLength(0)
  })
  const origin = `http://127.0.0.1:${server.port}`
  const preview = pilot.preview
  if (!preview) throw Error("preview pilot missing")
  const approve = (digest = sha256(html)) =>
    preview.approve({
      owner: "alice",
      generation: "wake1",
      tokenHash: login.sessionTokenHash,
      thread: sessionId,
      sha256: digest,
    })
  const mint = (
    body: unknown = { sessionId },
    headers: Record<string, string> = {},
    path = endpoint,
  ) =>
    fetch(origin + path, {
      method: "POST",
      headers: {
        cookie: "ob_session=one",
        origin,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    })
  const get = (
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
  ) =>
    fetch(origin + path, {
      method,
      headers: { cookie: "ob_session=one", ...headers },
    })
  async function frame() {
    const reply = await mint()
    expect(reply.status).toBe(200)
    expect(reply.headers.get("cache-control")).toBe("no-store")
    const { frameUrl, expiresAt } = await reply.json()
    expect(expiresAt).toBeLessThanOrEqual(login.sessionExpiresAt)
    expect(frameUrl).toMatch(/^\/api\/preview\/frame\/[\w-]{43}\/$/)
    return frameUrl as string
  }
  return {
    db,
    calls,
    state,
    approve,
    mint,
    get,
    frame,
    pages: pilot.pages,
    login,
  }
}

test("approved frame uses only the assigned root and isolates headers and contents", async () => {
  const { get, frame, calls, approve } = await setup()
  approve()
  const url = await frame()
  expect((await get(url, {}, "HEAD")).status).toBe(200)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toStartWith("GET /session HTTP/1.1")
  const res = await get(url, {
    "sec-fetch-site": "same-origin",
    "sec-fetch-dest": "iframe",
    referer: "https://private.invalid/",
  })
  expect(res.status).toBe(200)
  expect(await res.text()).toBe(html)
  expect(res.headers.get("content-security-policy")).toContain(
    "sandbox; default-src 'none'",
  )
  expect(res.headers.get("cache-control")).toBe("no-store")
  expect(res.headers.get("referrer-policy")).toBe("no-referrer")
  for (const name of ["set-cookie", "location", "access-control-allow-origin"])
    expect(res.headers.has(name)).toBe(false)
  expect(calls).toHaveLength(2)
  expect(calls[1]).toStartWith("GET / HTTP/1.1")
  expect(calls[1]).not.toMatch(
    /cookie|authorization|secret|origin|referer|ob_session|ses_demo/i,
  )
})

test("no public approval, local fallback, arbitrary path, second login or cross-origin access", async () => {
  const { get, frame, calls, approve, mint } = await setup()
  expect((await mint()).status).toBe(401)
  expect(() => approve("bad")).toThrow()
  approve()
  for (const bad of [
    { sessionId: "ses_other" },
    { sessionId, port: 4701 },
    { sessionId, url: "http://localhost/" },
    { sessionId, extra: "x".repeat(1100) },
  ])
    expect((await mint(bad)).ok).toBe(false)
  const mintHeaders: Record<string, string>[] = [
    { origin: "https://other.invalid" },
    { "content-type": "text/plain" },
    { authorization: "Bearer secret" },
    { cookie: "ob_session=two" },
    { "sec-fetch-site": "cross-site" },
  ]
  for (const headers of mintHeaders)
    expect((await mint({ sessionId }, headers)).ok).toBe(false)
  expect(calls).toHaveLength(0)
  const url = await frame()
  for (const path of [
    `${url}asset`,
    `${url}?port=4096`,
    `${url}%2f`,
    `${url}%2e%2e%2f`,
    url.replace(/.{5}\/$/, "!!!!!/"),
    "/api/preview/status",
  ])
    expect((await get(path)).ok).toBe(false)
  const readHeaders: Record<string, string>[] = [
    { cookie: "" },
    { cookie: "ob_session=two" },
    { cookie: "ob_session=bob" },
    { authorization: "Bearer secret" },
    { "sec-fetch-site": "cross-site" },
    { "x-open-bot-page-token": "test" },
  ]
  for (const headers of readHeaders)
    expect((await get(url, headers)).ok).toBe(false)
  expect((await get(url, {}, "POST")).ok).toBe(false)
  expect(calls).toHaveLength(1)
})

test("inactive, non-root, missing and sandbox sessions cannot mint a frame", async () => {
  expect((await setup(false)).approve).toThrow()
  const { approve, state, mint, db, calls } = await setup()
  approve()
  for (const row of [
    { id: "ses_other", title: "Main" },
    { id: sessionId, title: "Main", parentID: "ses_other" },
    { id: sessionId, title: "worker:job" },
  ]) {
    state.sessions = [row]
    expect((await mint()).status).toBe(403)
  }
  db.createSandboxThread({
    id: "box",
    userId: "alice",
    sessionId,
    profileId: null,
    profile: "{}",
    container: "box",
    network: "net",
    tokenHash: "hash",
    state: "destroyed",
    createdAt: 1,
    expiresAt: 2,
    lastActiveAt: 1,
  })
  expect((await mint()).status).toBe(401)
  expect(calls).toHaveLength(3)
})

test("unapproved or malformed upstream replies fail closed without bytes or retries", async () => {
  const { get, frame, calls, approve, state } = await setup()
  approve()
  const url = await frame()
  const bad = [
    response("private"),
    response(html, "text/plain"),
    response(html, "text/html; charset=utf-16"),
    response(html, "text/html", "Content-Range: bytes 0-1/20\r\n"),
    response(html, "text/html", "Content-Encoding: gzip\r\n"),
    response(html).replace("200 OK", "302 Found"),
    response(html).slice(0, -1),
    response("x".repeat(2097153)),
    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\nprivate",
  ]
  for (const reply of bad) {
    state.reply = reply
    const res = await get(url)
    expect(res.status).toBe(502)
    expect(await res.text()).not.toMatch(/private|Bonjour|secret/)
  }
  expect(calls).toHaveLength(1 + bad.length)
  state.reply = `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(html).toString(16)}\r\n${html}\r\n0\r\n\r\n`
  expect(await (await get(url)).text()).toBe(html)
})

test("withdrawal, replacement, team mode and reassignment fence pending mints and reads", async () => {
  for (const change of [
    "login",
    "approval",
    "replace",
    "assigned",
    "team",
    "node",
  ]) {
    const { get, frame, approve, state, db, mint } = await setup()
    const revoke = approve()
    const url = await frame()
    state.before = async () => {
      if (change === "login") db.deleteSession("one")
      if (change === "approval") revoke()
      if (change === "replace") approve()
      if (change === "assigned") state.generation = null
      if (change === "team")
        db.setSetting("team_config", JSON.stringify({ mode: "team" }))
      if (change === "node") state.approved = false
    }
    const reply = change === "approval" ? await mint() : await get(url)
    expect(reply.ok).toBe(false)
    expect(await reply.text()).not.toMatch(/frameUrl|Bonjour/)
    expect((await get(url, {}, "HEAD")).status).toBe(401)
  }
})

test("local HEAD remains available during transfers and expires on revocation", async () => {
  const { get, frame, approve, state, calls } = await setup()
  const revoke = approve()
  const url = await frame()
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let started = 0
  state.before = async () => {
    if (++started === 2) held.resolve()
    await release.promise
  }
  const pending = Promise.all([get(url), get(url)])
  try {
    await held.promise
    expect((await get(url)).status).toBe(503)
    expect((await get(url, {}, "HEAD")).status).toBe(200)
    revoke()
    expect((await get(url, {}, "HEAD")).status).toBe(401)
    expect(calls).toHaveLength(3)
  } finally {
    release.resolve()
  }
  for (const response of await pending) expect(response.ok).toBe(false)
})

async function pluginSetup(manifest: unknown = pageManifest) {
  const fixture = await setup()
  const { pages, login, db, mint } = fixture
  if (!pages) throw Error("missing page pilot")
  const approval = {
    ...installPage(db, manifest),
    owner: "alice",
    tokenHash: login.sessionTokenHash,
    generation: "wake1",
    sha256: sha256(html),
  }
  const mintPage = (
    patch: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) => mint({ ...pageBody(approval), ...patch }, headers, "/api/pages/frame")
  async function pageUrl() {
    const res = await mintPage()
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    const data = await res.json()
    expect(data).toMatchObject({
      passive: false,
      isolated: false,
      staticFrame: 1,
    })
    expect(data.frameUrl).toMatch(/^\/api\/pages\/_frame\/[\w-]{43}\/$/)
    return data.frameUrl as string
  }
  return { ...fixture, approval, pages, mintPage, pageUrl }
}

test("Classic plugin pages and previews use independent login-bound grants and SSH keys", async () => {
  const { approve, frame, approval, pages, pageUrl, get, state, calls } =
    await pluginSetup()
  const installed = await get("/api/plugins/installed?preview=0")
  expect(installed.status).toBe(200)
  expect((await installed.json()).plugins).toMatchObject([
    {
      pluginId: "report",
      id: approval.installId,
      frameRevision: approval.frameRevision,
    },
  ])
  expect((await get("/api/plugins/installed", { cookie: "" })).status).toBe(401)
  const seen: string[] = []
  state.before = async (service) => {
    seen.push(service)
  }
  approve()
  const previewUrl = await frame()
  const revoke = pages.approve(approval)
  const url = await pageUrl()
  expect((await get(url, {}, "HEAD")).status).toBe(200)
  expect(calls).toHaveLength(1)
  expect((await get(url, { cookie: "ob_session=two" })).status).toBe(401)
  expect((await get(url, { cookie: "ob_session=bob" })).status).toBe(401)
  expect(
    (await get(previewUrl.replace("/preview/frame/", "/pages/_frame/"))).status,
  ).toBe(401)
  expect(
    (await get(url.replace("/pages/_frame/", "/preview/frame/"))).status,
  ).toBe(401)
  const reply = await get(url, {
    "sec-fetch-site": "same-origin",
    "sec-fetch-dest": "iframe",
  })
  expect(await reply.text()).toBe(html)
  expect(reply.headers.get("content-security-policy")).toContain(
    "sandbox; default-src 'none'",
  )
  expect(reply.headers.has("set-cookie")).toBe(false)
  expect(calls[1]).toStartWith("GET / HTTP/1.1")
  expect(calls[1]).not.toMatch(
    /authorization|cookie|secret|report|obplugin|origin|tab-example/i,
  )
  revoke()
  expect((await get(url, {}, "HEAD")).status).toBe(401)
  expect(await (await get(previewUrl)).text()).toBe(html)
  expect(seen).toEqual(["chat", "page", "preview"])
})

test("only approved installed root pages qualify and there is no direct or local route", async () => {
  const { calls, approval, pages, mintPage, pageUrl, get } = await pluginSetup()
  expect((await mintPage()).status).toBe(401)
  for (const patch of [
    { pluginId: "other" },
    { installId: "other" },
    { frameRevision: "0".repeat(32) },
    { owner: "bob" },
  ])
    expect(() => pages.approve({ ...approval, ...patch })).toThrow()
  pages.approve(approval)
  for (const patch of [
    { pluginId: "other" },
    { path: "/secret" },
    { passive: true },
    { desktop: {} },
    { staticFrame: undefined },
    { staticFrame: { ...pageBody(approval).staticFrame, version: 2 } },
    { staticFrame: { ...pageBody(approval).staticFrame, tabId: "other" } },
    {
      staticFrame: {
        ...pageBody(approval).staticFrame,
        frameRevision: "0".repeat(32),
      },
    },
    { embed: true },
    { params: {} },
    { port: 4741 },
    { tabContextId: "../tab" },
  ])
    expect((await mintPage(patch)).status).toBe(403)
  expect(
    (await mintPage({}, { origin: "https://not-local.invalid" })).status,
  ).toBe(403)
  const url = await pageUrl()
  expect((await get(`${url}asset`)).status).toBe(401)
  for (const path of [
    "/api/plugin-action-badge?plugin=report&action=count",
    "/hooks/report/",
    "/api/pages",
    "/api/pages/report/",
    "/api/pages/_embed/ticket",
    `${url}?obplugin=other`,
    `${url}?obthread=secret`,
    `${url}?obplugin=report`,
  ])
    expect((await get(path)).status).toBe(403)
  for (const path of [
    "/api/desk-frames/embed",
    "/api/plugins/installed/report/page/restart",
    "/api/plugins/installed/report/page/owner-token/rotate",
    url,
  ])
    expect((await get(path, {}, "POST")).status).toBe(403)
  expect(calls).toHaveLength(0)
})

test("Workers, missing servers, non-root tabs and UI runtimes require separate adapters", async () => {
  const { dashboard } = pageManifest
  for (const manifest of [
    { ...pageManifest, worker: {} },
    {
      id: "report",
      dashboard: { ...dashboard, pages: { entry: "server.ts", public: true } },
    },
    { ...pageManifest, id: "different" },
    { id: "report" },
    {
      id: "report",
      dashboard: { ...dashboard, tabs: [{ kind: "app", path: "/admin" }] },
    },
    {
      id: "report",
      dashboard: {
        ...dashboard,
        pages: { entry: "server.ts", uiRuntime: "react-v1" },
      },
    },
    {
      id: "report",
      dashboard: {
        ...dashboard,
        pages: { entry: "server.ts", ui: "index.html" },
      },
    },
  ]) {
    const { pages, approval } = await pluginSetup(manifest)
    expect(() => pages.approve(approval)).toThrow()
  }
})

test("a plugin update, disable cycle or reinstall fences an in-flight page and its previous approval", async () => {
  for (const change of ["replace", "toggle", "reinstall"]) {
    const { pages, approval, get, pageUrl, db, state } = await pluginSetup()
    pages.approve(approval)
    const url = await pageUrl()
    state.before = async () => {
      if (change === "replace")
        db.updateInstalledPlugin("alice", "report", {
          version: "1.0.0",
          manifest: JSON.stringify(pageManifest),
          readme: null,
        })
      if (change === "toggle") {
        db.setInstalledPluginEnabled("alice", "report", false)
        db.setInstalledPluginEnabled("alice", "report", true)
      }
      if (change === "reinstall") {
        db.deleteInstalledPlugin("alice", "report")
        installPage(db)
      }
    }
    expect((await get(url)).status).toBe(502)
    expect((await get(url, {}, "HEAD")).status).toBe(401)
    expect(() => pages.approve(approval)).toThrow()
  }
})
