import { afterEach, expect, spyOn, test } from "bun:test"
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { openDatabase } from "@open-bot/db"
import { type Site, sitesPath } from "../../../../packages/hosting"
import * as wake from "../desktop-wake"
import * as docker from "../docker"
import { docker as dockerNode } from "../nodes/ssh-test-support"
import { workerDigest } from "../nodes/worker-grant"
import { workerNode } from "../nodes/worker-test-support"
import { hashPassword, sha256 } from "../passwords"
import * as hooks from "../plugin-hooks"
import * as pages from "../plugin-pages"
import { createServer } from "../server"
import { generateRecoveryCodes, normalizeRecoveryCode } from "../totp"
import { connect } from "../workers/room.test-support"
import * as runner from "../workers/runner"
import { siteBudget } from "./access"
import { assignedSitePilot } from "./assigned"
import { verifyDomain } from "./domains"
import { type SiteConfig, startSites } from "./index"
import { sitePilot } from "./pilot"
import type { SiteRuntime } from "./runtime"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})
const dashboard = "https://control.example.test"
const owner = { cookie: "ob_session=alice", origin: dashboard }
const tar = { "content-type": "application/x-tar" }

function harness(
  domain = "hosted.test",
  options: Partial<SiteConfig> = {},
  pilotDb?: ReturnType<typeof openDatabase>,
) {
  const dir = mkdtempSync(join(tmpdir(), "hosting-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "control.sqlite")
  const db = pilotDb ?? openDatabase(path)
  const cert = join(dir, "leaf.pem")
  const key = join(dir, "key.pem")
  const result = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=*.hosted.test",
    "-addext",
    "subjectAltName=DNS:*.hosted.test,DNS:localhost,DNS:notes.custom.test",
    "-keyout",
    key,
    "-out",
    cert,
  ])
  expect(result.exitCode).toBe(0)
  for (const id of ["alice", "bob"]) {
    db.createUser({
      id,
      role: "user",
      email: `${id}@invalid`,
      passwordHash: "-",
      createdAt: 1,
      disabled: false,
      mustChangePassword: false,
    })
    db.createSession({
      id,
      userId: id,
      tokenHash: sha256(id),
      expiresAt: Date.now() + 600000,
    })
  }
  const spies = [
    spyOn(wake, "wakeDesktop").mockRejectedValue(Error("unexpected wake")),
    spyOn(docker, "startDesktop").mockRejectedValue(
      Error("unexpected desktop"),
    ),
    spyOn(docker, "opencodeExec").mockRejectedValue(Error("unexpected exec")),
    spyOn(pages, "ensurePluginPageServer").mockRejectedValue(
      Error("unexpected page"),
    ),
    spyOn(pages, "wakeDesktopForPage").mockRejectedValue(
      Error("unexpected page wake"),
    ),
    spyOn(pages, "launchPluginPageServer").mockRejectedValue(
      Error("unexpected page"),
    ),
    ...(pilotDb
      ? []
      : [
          spyOn(runner, "launch").mockImplementation(() => {
            throw Error("unexpected runner")
          }),
        ]),
    spyOn(db, "touchDesktop"),
    spyOn(hooks, "dispatchPluginLifecycle").mockResolvedValue(undefined),
    spyOn(db, "ensureDesktop"),
  ]
  const config = {
    port: 0,
    domain,
    dashboard,
    certificate: readFileSync(cert, "utf8"),
    ...options,
  }
  const sites = startSites(db, config)
  const hub = new Proxy({}, { get: () => () => {} })
  const control = createServer(db, {} as never, "127.0.0.1", hub as never, {
    port: 0,
    sites,
  })
  let stopped = false
  function stop() {
    if (stopped) return
    stopped = true
    control.stop(true)
    sites.close()
    for (const spy of spies) spy.mockRestore()
    db.close()
  }
  cleanups.push(() => {
    try {
      if (!stopped) for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })
  const checkout = join(dir, "checkout")
  function build(content = "first", spaFallback = true) {
    mkdirSync(join(checkout, "public/about"), { recursive: true })
    writeFileSync(
      join(checkout, "open-bot.app.json"),
      JSON.stringify({
        version: 1,
        name: "notes",
        assets: "./public",
        spaFallback,
      }),
    )
    writeFileSync(join(checkout, "public/index.html"), content)
    writeFileSync(join(checkout, "public/about/index.html"), "about")
    writeFileSync(join(checkout, "public/bundle.js"), "void 0")
    const tar = Bun.spawnSync(
      ["tar", "--format=ustar", "-cf", "-", "open-bot.app.json", "public"],
      { cwd: checkout },
    )
    expect(tar.exitCode).toBe(0)
    return new Uint8Array(tar.stdout)
  }
  const proxy = (host: string, route: string) => ({
    host,
    "x-original-uri": route,
    "x-forwarded-proto": "https",
    "x-site-sni": host,
  })
  const api = (route = sitesPath, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${control.port}${route}`, {
      ...init,
      redirect: "manual",
      headers: { ...proxy("control.example.test", route), ...init.headers },
    })
  const post = (body: unknown, extra: Record<string, string> = {}) =>
    api(sitesPath, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { ...owner, "content-type": "application/json", ...extra },
    })
  const run = async (body: unknown) => {
    const res = await post(body)
    const data = await res.json()
    expect(data).toMatchObject({ ok: true })
    return data
  }
  const upload = (
    id: string,
    body: BodyInit,
    auth: Record<string, string> = owner,
  ) =>
    api(`${sitesPath}/${id}/upload`, {
      method: "POST",
      body,
      headers: { ...tar, ...auth },
    })
  const view = async (): Promise<Site> =>
    (await (await api(sitesPath, { headers: owner })).json()).sites[0]
  const visit = (host: string, route = "/", init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${sites.server.port}${route}`, {
      ...init,
      redirect: "manual",
      headers: { ...proxy(host, route), ...init.headers },
    })
  const exchange = (host: string, code: string) =>
    visit(host, "/_ob/open", {
      method: "POST",
      body: `code=${code}`,
      headers: {
        origin: dashboard,
        "content-type": "application/x-www-form-urlencoded",
      },
    })
  const create = async () =>
    String((await run({ op: "create", name: "Field notes" })).id)
  const activate = (
    id: string,
    build: string,
    generation = 1,
    visible = true,
  ) =>
    run({
      op: "activate",
      id,
      build,
      public: visible,
      generation,
      confirmed: true,
    })
  return {
    controlPort: Number(control.port),
    api,
    post,
    run,
    create,
    upload,
    view,
    visit,
    exchange,
    activate,
    build,
    proxy,
    db,
    sites,
    config,
    key,
    cert,
    checkout,
    path,
    stop,
    spies,
  }
}

test("the site pilot refuses approvals when runner protections are unavailable", async () => {
  const db = openDatabase(":memory:")
  const reap = spyOn(runner, "reapOrphans").mockResolvedValue(undefined)
  const check = spyOn(runner, "checkWorkerImage").mockRejectedValue(
    Error("unsupported"),
  )
  const launch = spyOn(runner, "launch")
  try {
    const image = `sha256:${"1".repeat(64)}`
    await expect(sitePilot(db, "test", image)).rejects.toThrow("unsupported")
    expect(reap).toHaveBeenCalledWith("test")
    expect(check).toHaveBeenCalledWith(image)
    expect(launch).not.toHaveBeenCalled()
  } finally {
    launch.mockRestore()
    check.mockRestore()
    reap.mockRestore()
    db.close()
  }
})

test("a normal control listener has no site management surface", async () => {
  const h = harness()
  const control = createServer(h.db, {} as never, "127.0.0.1", {} as never, {
    port: 0,
  })
  cleanups.push(() => control.stop(true))
  const res = await fetch(`http://127.0.0.1:${control.port}${sitesPath}`, {
    headers: { ...h.proxy("control.example.test", sitesPath), ...owner },
    redirect: "manual",
  })
  expect(res.status).toBe(404)
  expect(res.headers.get("location")).toBeNull()
})

test("only the owner opens a preview, with a one-use code bound to a host, session and revision", async () => {
  const h = harness()
  const id = await h.create()
  const bob = { ...owner, cookie: "ob_session=bob" }
  expect(
    (
      await h.post(
        { op: "create", name: "test" },
        { origin: "https://other.test" },
      )
    ).status,
  ).toBe(403)
  expect((await h.upload(id, h.build(), bob)).status).toBe(404)
  expect(await (await h.api(sitesPath, { headers: bob })).json()).toEqual({
    sites: [],
    shared: [],
  })
  const { build } = await (await h.upload(id, h.build())).json()
  const site = await h.view()
  expect(site.certificate).toBe("ready")
  expect(site.active).toBeNull()
  expect(site.builds[0].files.map((f) => f.path)).toEqual([
    "about/index.html",
    "bundle.js",
    "index.html",
  ])
  const host = new URL(site.builds[0].preview).host
  expect((await h.visit(host, "/", { headers: owner })).status).toBe(404)
  expect((await h.visit(site.domain)).status).toBe(404)
  const open = { op: "open", id, build, preview: true }
  expect((await h.post(open, bob)).status).toBe(404)
  const { code, url } = await h.run(open)
  expect(url).toBe(`https://${host}/_ob/open`)
  const res = await h.exchange(host, code)
  expect(res.status).toBe(303)
  expect(res.headers.get("location")).toBe("/")
  expect(res.headers.get("set-cookie")).toContain(
    "Secure; HttpOnly; SameSite=Lax",
  )
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? ""
  expect((await h.exchange(host, code)).status).toBe(404)
  const preview = await h.visit(host, "/", { headers: { cookie } })
  expect(await preview.text()).toBe("first")
  expect(preview.headers.get("cache-control")).toContain("no-store")
  await h.activate(id, build, 1, false)
  expect((await h.visit(host, "/", { headers: { cookie } })).status).toBe(404)
  expect(
    (await h.visit(site.domain, "/", { headers: { cookie } })).status,
  ).toBe(404)
  const live = await h.run({ ...open, preview: false })
  const privateCookie =
    (await h.exchange(site.domain, live.code)).headers
      .get("set-cookie")
      ?.split(";")[0] ?? ""
  const get = () =>
    h.visit(site.domain, "/bundle.js", {
      headers: { cookie: privateCookie, "if-none-match": "*" },
    })
  expect((await get()).status).toBe(304)
  h.db.deleteSession("alice")
  expect((await get()).status).toBe(404)
})

test("public files, conditional requests, navigation, failure isolation and rollback", async () => {
  const h = harness()
  const id = await h.create()
  const { build } = await (await h.upload(id, h.build())).json()
  await h.activate(id, build)
  const { domain } = await h.view()
  const page = (route = "/", init: RequestInit = {}) =>
    h.visit(domain, route, init)
  const res = await page()
  expect(await res.text()).toBe("first")
  const etag = res.headers.get("etag") ?? ""
  expect(res.headers.get("cache-control")).toContain("must-revalidate")
  expect(res.headers.get("content-type")).toContain("text/html")
  expect(
    (await page("/", { headers: { "if-none-match": `W/${etag}` } })).status,
  ).toBe(304)
  const head = await page("/bundle.js", { method: "HEAD" })
  expect(head.headers.get("content-type")).toContain("javascript")
  expect(head.headers.get("content-length")).toBe("6")
  expect(await head.text()).toBe("")
  expect((await page("/about?hello")).headers.get("location")).toBe(
    "/about/?hello",
  )
  expect(await (await page("/about/")).text()).toBe("about")
  const nav = {
    accept: "text/html",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  }
  expect(await (await page("/articles/one", { headers: nav })).text()).toBe(
    "first",
  )
  for (const route of [
    "/missing.js",
    "/no.jpg",
    "/api/me",
    "/ws",
    "/worker-hooks/x",
    "/desktop",
    "/_ob/open",
    "/open-bot.app.json",
    "/%2eenv",
  ])
    expect((await page(route, { headers: nav })).status).toBe(404)
  for (const headers of [
    { "sec-fetch-dest": "image" },
    { "sec-fetch-mode": "cors" },
    { accept: "text/html;q=0" },
  ])
    expect(
      (await page("/missing", { headers: { ...nav, ...headers } })).status,
    ).toBe(404)
  for (const [name, value] of Object.entries({
    "service-worker": "script",
    "x-site-sni": "other.test",
    "x-forwarded-proto": "http",
    "x-original-uri": "/../",
    authorization: "Bearer test",
    upgrade: "websocket",
  }))
    expect((await page("/", { headers: { [name]: value } })).status).toBe(404)
  expect(
    (await h.api("/api/session", { headers: { host: domain } })).status,
  ).toBe(404)
  expect((await h.upload(id, "broken")).status).toBe(400)
  expect((await h.view()).failures).toHaveLength(1)
  const newer = await (await h.upload(id, h.build("second", false))).json()
  expect(
    (
      await h.post({
        op: "activate",
        id,
        build: newer.build,
        public: true,
        generation: 1,
        confirmed: true,
      })
    ).status,
  ).toBe(409)
  expect(await (await page()).text()).toBe("first")
  await h.activate(id, newer.build, 2)
  expect(
    await (await page("/", { headers: { "if-none-match": etag } })).text(),
  ).toBe("second")
  expect((await page("/articles/one", { headers: nav })).status).toBe(404)
  await h.activate(id, build, 3)
  expect(await (await page()).text()).toBe("first")
  await h.run({ op: "remove", id, generation: 4, confirmed: true })
  expect((await page()).status).toBe(404)
})

test("deploy tokens can only upload to their site, and revocation wins during a streamed upload", async () => {
  const h = harness()
  const id = await h.create()
  const { token } = await h.run({ op: "rotate", id, confirmed: true })
  const auth = { authorization: `Bearer ${token}` }
  const bytes = h.build()
  expect((await h.upload(await h.create(), bytes, auth)).status).toBe(404)
  expect((await h.api(sitesPath, { headers: auth })).status).toBe(404)
  expect((await h.upload(id, bytes, { ...auth, ...owner })).status).toBe(404)
  expect((await h.upload(id, bytes, auth)).status).toBe(200)
  const path = `${sitesPath}/${id}/upload`
  let finish = () => {}
  const body = new ReadableStream({
    start(c) {
      finish = () => {
        c.enqueue(h.build("new"))
        c.close()
      }
    },
  })
  const result = h.sites.manage(
    new Request(dashboard + path, {
      method: "POST",
      headers: { ...h.proxy("control.example.test", path), ...tar, ...auth },
      body,
    }),
    "127.0.0.1",
  )
  expect((await h.upload(id, bytes, auth)).status).toBe(429)
  await h.run({ op: "revoke", id, confirmed: true })
  finish()
  expect((await result).status).toBe(404)
  expect((await h.upload(id, bytes, auth)).status).toBe(404)
  expect(h.db.sites.get(id)?.builds).toHaveLength(1)
})

test("origins must be separate and an incorrect wildcard certificate blocks activation", async () => {
  const h = harness("other.test")
  for (const options of [
    { domain: "sites.example.test" },
    { pages: "https://pages.other.test" },
  ])
    expect(() => startSites(h.db, { ...h.config, ...options })).toThrow(
      "dedicated",
    )
  const id = await h.create()
  const { build } = await (await h.upload(id, h.build())).json()
  expect((await h.view()).certificate).toBe("unavailable")
  expect(
    (
      await h.post({
        op: "activate",
        id,
        build,
        public: true,
        generation: 1,
        confirmed: true,
      })
    ).status,
  ).toBe(409)
  expect((await h.view()).active).toBeNull()
})

test("CLI upload and HTTPS after cold restart without checkout, desktop or runner", async () => {
  const h = harness()
  const id = await h.create()
  const { token } = await h.run({ op: "rotate", id, confirmed: true })
  const archive = join(h.checkout, "build.tar")
  writeFileSync(archive, h.build("cold", false))
  const tls = { cert: Bun.file(h.cert), key: Bun.file(h.key) }
  const ingress = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    async fetch(req) {
      const path = new URL(req.url).pathname
      return h.sites.manage(
        new Request(dashboard + path, {
          method: "POST",
          body: await req.arrayBuffer(),
          headers: {
            ...h.proxy("control.example.test", path),
            ...tar,
            authorization: req.headers.get("authorization") ?? "",
          },
        }),
        "127.0.0.1",
      )
    },
  })
  cleanups.push(() => ingress.stop(true))
  const cli = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      resolve(import.meta.dir, "../../../../scripts/ob-site.ts"),
      "upload",
      `https://localhost:${ingress.port}`,
      id,
      archive,
    ],
    {
      env: { NODE_EXTRA_CA_CERTS: h.cert },
      stdin: new Blob([token]),
      stderr: "pipe",
      stdout: "pipe",
    },
  )
  const output = await new Response(cli.stdout).text()
  expect(await new Response(cli.stderr).text()).toBe("")
  expect(await cli.exited).toBe(0)
  expect(output).not.toContain(token)
  const site = await h.view()
  expect(output).toContain(site.builds[0].id)
  await h.activate(id, site.builds[0].id)
  async function publish(name: string, visible: boolean) {
    const id = await h.create()
    const { build } = await (await h.upload(id, h.build(name, true))).json()
    await h.activate(id, build, 1, visible)
    return { id, build, host: `s-${id}.hosted.test` }
  }
  const spa = await publish("spa", true)
  const privateSite = await publish("private", false)
  const cookie = await memberSession(
    h,
    privateSite.id,
    privateSite.build,
    privateSite.host,
  )
  rmSync(h.checkout, { recursive: true })
  const visited = await h.visit(privateSite.host, "/", { headers: { cookie } })
  expect(await visited.text()).toBe("private")
  for (const spy of h.spies) expect(spy).not.toHaveBeenCalled()
  const restartPort = h.sites.server.port
  if (!restartPort) throw Error("Expected a TCP listener")
  h.stop()
  const { promise, resolve: ready, reject } = Promise.withResolvers<number>()
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "restart.test-support.ts"),
      h.path,
    ],
    {
      env: {
        PATH: "",
        COOKIE_SECURE: "1",
        OPEN_BOT_PUBLIC_URL: dashboard,
        OPEN_BOT_HOSTING: "1",
        OPEN_BOT_HOSTING_DOMAIN: "hosted.test",
        OPEN_BOT_HOSTING_PORT: String(restartPort),
        OPEN_BOT_HOSTING_CERT_FILE: h.cert,
      },
      ipc(port) {
        ready(Number(port))
      },
      onExit() {
        reject(Error("Site listener closed"))
      },
      stderr: "inherit",
    },
  )
  cleanups.push(() => {
    if (child.exitCode === null) child.kill()
  })
  const port = await promise
  expect(port).toBe(restartPort)
  const read = (
    host: string,
    path: string,
    method = "GET",
    headers: Record<string, string> = {},
  ) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...h.proxy(host, path), accept: "text/html", ...headers },
    })
  const deep = await read(spa.host, "/notes/42")
  expect(await deep.text()).toBe("spa")
  const head = await read(spa.host, "/", "HEAD")
  expect(head.status).toBe(200)
  expect(await head.text()).toBe("")
  expect(
    (
      await read(spa.host, "/", "GET", {
        "if-none-match": String(deep.headers.get("etag")),
      })
    ).status,
  ).toBe(304)
  expect((await read(spa.host, "/missing.css")).status).toBe(404)
  expect((await read(site.domain, "/notes/42")).status).toBe(404)
  expect(
    (
      await read(privateSite.host, "/", "GET", {
        cookie,
        "if-none-match": String(visited.headers.get("etag")),
      })
    ).status,
  ).toBe(404)
  const edge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    fetch(req) {
      const { hostname, pathname } = new URL(req.url)
      return fetch(`http://127.0.0.1:${port}${pathname}`, {
        headers: h.proxy(hostname, pathname),
      })
    },
  })
  cleanups.push(() => edge.stop(true))
  const host = `${site.domain}:${edge.port}`
  const curl = Bun.spawn(
    [
      "curl",
      "--disable",
      "--silent",
      "--show-error",
      "--fail",
      "--max-time",
      "5",
      "--noproxy",
      "*",
      "--resolve",
      `${host}:127.0.0.1`,
      "--cacert",
      h.cert,
      `https://${host}/`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  expect(await new Response(curl.stderr).text()).toBe("")
  expect(await new Response(curl.stdout).text()).toBe("cold")
  expect(await curl.exited).toBe(0)
  child.send("close")
  expect(await child.exited).toBe(0)
}, 15000)

test("domain ownership, TLS renewal, suspension, reattachment and private viewer access", async () => {
  const dir = mkdtempSync(join(tmpdir(), "leaves-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  let txt = "",
    cname = ""
  const h = harness("hosted.test", {
    certDir: dir,
    verify: (input, certs) =>
      verifyDomain(input, certs, {
        resolveTxt: async () => [[txt]],
        resolveCname: async () => [cname],
      }),
  })
  const id = await h.create()
  const { build } = await (await h.upload(id, h.build())).json()
  await h.activate(id, build, 1, false)
  const host = "notes.custom.test"
  const bob = { cookie: "ob_session=bob" }
  const edit = async (op: string, fields: object = { host }) =>
    h.run({
      op,
      id,
      confirmed: true,
      generation: (await h.view()).generation,
      ...fields,
    })
  const open = { op: "open", id, build, preview: false, host }
  expect((await h.post({ ...open, host: "control.example.test" })).status).toBe(
    404,
  )
  expect(
    (
      await h.post({
        op: "claim",
        id,
        generation: 2,
        host: "admin.example.test",
        confirmed: true,
      })
    ).status,
  ).toBe(400)
  await edit("claim", { host: "Notes.Custom.Test." })
  expect((await h.api("/api/health", { headers: { host } })).status).toBe(404)
  expect((await h.visit(host)).status).toBe(404)
  const d = (await h.view()).domains?.[0]
  if (!d) throw Error("missing DNS instructions")
  expect(d).toMatchObject({
    host,
    status: "pending",
    target: (await h.view()).domain,
  })
  txt = d.proof
  cname = d.target
  await edit("verify")
  expect((await h.view()).domains?.[0].status).toBe("renewal-failed")
  const leaf = join(dir, `${host}.pem`)
  writeFileSync(leaf, h.config.certificate)
  await h.sites.refresh()
  expect((await h.view()).domains?.[0].status).toBe("active")
  expect((await h.post(open, bob)).status).toBe(404)
  await edit("invite", { email: "bob@invalid" })
  const shared = await (await h.api(sitesPath, { headers: bob })).json()
  expect(shared.sites).toEqual([])
  expect(shared.shared.map((site: Site) => site.url)).toEqual([
    `https://${cname}`,
    `https://${host}`,
  ])
  expect(JSON.stringify(shared)).not.toContain(txt)
  expect(
    (await h.post({ op: "open", id, build, preview: true }, bob)).status,
  ).toBe(404)
  const { code } = await (await h.post(open, bob)).json()
  expect((await h.exchange(cname, code)).status).toBe(404)
  const grant = await h.exchange(host, code)
  const cookie = grant.headers.get("set-cookie")?.split(";")[0] ?? ""
  const get = () => h.visit(host, "/", { headers: { cookie } })
  expect(await (await get()).text()).toBe("first")
  expect((await h.visit(cname, "/", { headers: { cookie } })).status).toBe(404)
  expect(
    (await h.visit(host, "/", { headers: { cookie, "x-site-sni": cname } }))
      .status,
  ).toBe(404)
  txt = "incorrect"
  await h.sites.refresh()
  expect((await h.view()).domains?.[0].status).toBe("suspended")
  expect((await get()).status).toBe(404)
  txt = d.proof
  await h.sites.refresh()
  expect((await get()).status).toBe(404)
  const pending = await (await h.post(open, bob)).json()
  await edit("uninvite", { userId: "bob" })
  expect((await h.exchange(host, pending.code)).status).toBe(404)
  await h.activate(id, build, (await h.view()).generation)
  expect(await (await h.visit(host)).text()).toBe("first")
  rmSync(leaf)
  await h.sites.refresh()
  expect((await h.visit(host)).status).toBe(404)
  expect((await h.visit(cname)).status).toBe(200)
  await edit("detach")
  await edit("claim")
  await h.sites.refresh()
  const site = await h.view()
  expect(site.domains?.[0].proof).not.toBe(txt)
  expect((await h.visit(host)).status).toBe(404)
  expect(site.audit?.map((e) => e.event)).toContain("domain-suspended")
  expect(JSON.stringify(site.audit)).not.toContain(txt)
})

test("visitor login enforces second factor and site logout without dashboard sessions or desktop hooks", async () => {
  const h = harness()
  const id = await h.create()
  const { build } = await (await h.upload(id, h.build())).json()
  await h.activate(id, build, 1, false)
  const host = (await h.view()).domain
  const email = "bob@invalid.test",
    password = "test-password"
  h.db.setCredentials("bob", email, hashPassword(password))
  await h.run({ op: "invite", email, id, generation: 2, confirmed: true })
  h.db.setTotpPending("bob", "TEST")
  h.db.confirmTotp("bob", 1)
  const [recovery] = generateRecoveryCodes()
  h.db.replaceRecoveryCodes("bob", [sha256(normalizeRecoveryCode(recovery))])
  const path = "/api/hosting/visit"
  const sign = (code: string, origin = dashboard) =>
    h.api(path, {
      method: "POST",
      body: new URLSearchParams({ email, password, host, code }),
      headers: { origin },
    })
  const create = spyOn(h.db, "createSession")
  cleanups.push(() => create.mockRestore())
  expect(await (await h.api(path)).text()).toContain("Open a private site")
  expect((await sign(recovery, `https://${host}`)).status).toBe(403)
  expect((await sign("")).status).toBe(401)
  const login = await sign(recovery)
  expect(login.headers.get("set-cookie")).toBeNull()
  expect(login.headers.get("content-security-policy")).toContain(
    `form-action https://${host}`,
  )
  const html = await login.text()
  expect(html).not.toContain(password)
  expect(html).not.toContain(recovery)
  const code = html.match(/name="code" value="([a-f0-9]{64})"/)?.[1] ?? ""
  expect(code).toHaveLength(64)
  expect((await sign(recovery)).status).toBe(401)
  expect(create).not.toHaveBeenCalled()
  const cookie =
    (await h.exchange(host, code)).headers.get("set-cookie")?.split(";")[0] ??
    ""
  const get = () =>
    h.visit(host, "/", { headers: { cookie, "if-none-match": "*" } })
  expect((await get()).status).toBe(304)
  const logout = (origin: string) =>
    h.visit(host, "/_ob/logout", {
      method: "POST",
      headers: { cookie, origin },
    })
  expect((await logout(dashboard)).status).toBe(404)
  expect((await get()).status).toBe(304)
  expect((await logout(`https://${host}`)).status).toBe(200)
  expect((await get()).status).toBe(404)
})

test("the Compose proxy sockets keep control separate and reject an unsafe directory", async () => {
  const h = harness()
  const dir = mkdtempSync(join(tmpdir(), "edge-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const socketDir = join(dir, "sockets")
  mkdirSync(socketDir, { mode: 0o700 })
  // A restrictive operator umask must not turn this refusal case into 0700.
  chmodSync(socketDir, 0o755)
  expect(() => startSites(h.db, { ...h.config, socketDir })).toThrow(
    "socket directory",
  )
  const v = startSites(h.db, { ...h.config, socketDir: dir })
  cleanups.push(() => v.close())
  const id = await h.create()
  const { build } = await (await h.upload(id, h.build())).json()
  await h.activate(id, build)
  const host = (await h.view()).domain
  const read = (socket: string, name: string, path: string) =>
    fetch(`http://${name}${path}`, {
      unix: join(dir, `${socket}.sock`),
      headers: { ...h.proxy(name, path), ...owner },
    })
  expect(
    (await read("management", "control.example.test", sitesPath)).status,
  ).toBe(200)
  expect((await read("sites", "control.example.test", sitesPath)).status).toBe(
    404,
  )
  expect((await read("management", host, "/")).status).toBe(404)
  expect(await (await read("sites", host, "/")).text()).toBe("first")
})

test("request and body budgets are independent across sites", () => {
  const spend = siteBudget(2, 10)
  expect(spend("a")).toBeTrue()
  expect(spend("a", 10)).toBeTrue()
  expect(spend("a", 1)).toBeFalse()
  expect(spend("a")).toBeTrue()
  expect(spend("a")).toBeFalse()
  expect(spend("b")).toBeTrue()
  expect(spend("b", 10)).toBeTrue()
})

function mixedSite() {
  const archive = Bun.spawnSync(
    ["tar", "--format=ustar", "-cf", "-", "open-bot.app.json", "public", "src"],
    {
      cwd: resolve(
        import.meta.dir,
        "../../../../examples/sites/field-notes-live",
      ),
    },
  )
  expect(archive.exitCode).toBe(0)
  return new Uint8Array(archive.stdout)
}

type Harness = ReturnType<typeof harness>
async function memberSession(
  h: Harness,
  id: string,
  build: string,
  host: string,
) {
  const { code } = await h.run({ op: "open", id, build, preview: false })
  const response = await h.exchange(host, code)
  expect(response.status).toBe(303)
  return String(response.headers.get("set-cookie")).split(";")[0]
}
function roomClient(h: Harness, host: string, cookie: string) {
  return connect({ port: Number(h.sites.server.port) }, cookie, "/live", {
    ...h.proxy(host, "/live"),
    origin: `https://${host}`,
  })
}

test("normal hosting refuses a Worker archive and keeps existing /live SPA navigation", async () => {
  const h = harness()
  const id = await h.create()
  expect((await h.upload(id, mixedSite())).status).toBe(409)
  const { build } = await (await h.upload(id, h.build())).json()
  await h.activate(id, build)
  expect(
    await (
      await h.visit((await h.view()).domain, "/live", {
        headers: { accept: "text/html" },
      })
    ).text(),
  ).toBe("first")
})

const siteImage = process.env.TEST_WORKER_IMAGE
async function assignedNotes(image: string) {
  const db = openDatabase(":memory:")
  const pilot = assignedSitePilot(db, image)
  const h = harness(undefined, { runtime: pilot.runtime }, db)
  const site = await h.create()
  const path = resolve(
    import.meta.dir,
    "../../../../examples/sites/field-notes-live",
  )
  cpSync(path, h.checkout, { recursive: true })
  const manifest = join(h.checkout, "open-bot.app.json")
  const app = JSON.parse(readFileSync(manifest, "utf8"))
  delete app.bindings.ROOMS
  delete app.sockets
  writeFileSync(manifest, JSON.stringify(app))
  const archive = Bun.spawnSync(
    ["tar", "--format=ustar", "-cf", "-", "open-bot.app.json", "public", "src"],
    { cwd: h.checkout },
  )
  expect(archive.exitCode).toBe(0)
  const { build } = await (
    await h.upload(site, new Uint8Array(archive.stdout))
  ).json()
  const { domain, builds } = await h.view()
  const review = {
    owner: "alice",
    site,
    build,
    digest: builds[0].digest,
    public: true,
  }
  db.placement.register({
    id: "node",
    region: "east",
    kinds: ["worker"],
    cpuMillis: 4000,
    memoryMiB: 1024,
    diskMiB: 2048,
    volumeSlots: 1,
  })
  db.placement.quota("worker", 4, 2)
  db.sites.seed("alice", site, ["Juniper", "Wren"])
  const input = {
    handler: "search",
    body: '{"query":"W"}',
    data: db.sites.data(site),
  }
  const search = (cookie: string, body = input.body) =>
    h.visit(domain, "/api/search", {
      method: "POST",
      headers: {
        origin: `https://${domain}`,
        cookie,
        "content-type": "application/json",
      },
      body,
    })
  return { db, pilot, h, site, build, domain, review, input, search }
}

test("assigned sites require HTTP-only review, an exact audience, input and current notes", async () => {
  const { db, pilot, h, site, build, domain, review, input, search } =
    await assignedNotes(`sha256:${"a".repeat(64)}`)
  const live = await (await h.upload(site, mixedSite())).json()
  const digest = (await h.view()).builds.find(
    (b) => b.id === live.build,
  )?.digest
  expect(digest).toBeString()
  expect(() =>
    pilot.approve({ ...review, build: live.build, digest: String(digest) }),
  ).toThrow()
  expect(() => pilot.approve({ ...review, digest: "b".repeat(64) })).toThrow()
  pilot.approve(review)
  expect(pilot.runtime.approved({ ...review, public: false })).toBeFalse()
  await h.activate(site, build)
  const target = {
    peer: {
      address: "127.0.0.1",
      port: 2222,
      user: "test",
      identity: "/keys/test",
      knownHosts: "/keys/hosts",
    },
    node: "node",
    region: "east",
    diskMiB: 128,
    expiresAt: Date.now() + 90000,
  }
  for (const change of [
    { handler: "increment" },
    { data: "[]" },
    { body: "null" },
    { handler: "listNotes" },
    { body: JSON.stringify({ q: "x".repeat(8150) }) },
  ])
    expect(() => pilot.reserve({ ...input, ...change }, target)).toThrow()
  const cookie = await memberSession(h, site, build, domain)
  const { grant, arm } = pilot.reserve(input, target)
  expect(grant.audience).toBe("member")
  expect(JSON.stringify(grant)).not.toContain("Juniper")
  const hash = workerDigest(grant)
  expect(() => arm("wrong", () => true)).toThrow()
  let checks = 0
  arm(hash, () => {
    checks++
    return false
  })
  expect(() => arm(hash, () => true)).toThrow()
  expect((await search("")).status).toBe(404)
  expect((await search(cookie, "{}")).status).toBe(503)
  db.sites.seed("alice", site, ["New"])
  expect((await search(cookie)).status).toBe(503)
  expect(checks).toBe(0)
  db.sites.seed("alice", site, ["Juniper", "Wren"])
  expect((await search(cookie)).status).toBe(503)
  expect(checks).toBe(1)
  expect(
    db.placement.activeByGeneration(grant.assignment.generation)?.observed,
  ).toBe("pending")
  expect((await h.visit(domain)).status).toBe(200)
  await pilot.runtime.shutdown()
  expect(pilot.runtime.approved(review)).toBeFalse()
  expect(() => pilot.approve(review)).toThrow()
}, 30000)

// The release verifier runs the local site matrix without SSH prerequisites.
if (
  process.env.TEST_NODE_DOCKER === "1" &&
  process.env.TEST_WORKER_DOCKER === "1"
)
  test("assigned Field Notes dispatches one approved search over SSH and rejects a stale result", async () => {
    const { db, pilot, h, site, build, domain, review, input, search } =
      await assignedNotes(String(siteImage))
    pilot.approve(review)
    await h.activate(site, build)
    const cookie = await memberSession(h, site, build, domain)
    for (const scenario of ["ok", "expired", "changed"]) {
      const node = await workerNode()
      try {
        const { grant, arm } = pilot.reserve(input, {
          peer: node.peer,
          node: "node",
          region: "east",
          diskMiB: 128,
          expiresAt: Date.now() + 90000,
        })
        const { generation } = grant.assignment
        let submitted = false
        let changed = false
        let expired = false
        const clock = spyOn(Date, "now")
        try {
          arm(node.provision(grant), () => {
            if (
              scenario === "expired" &&
              db.placement.activeByGeneration(generation)?.observed ===
                "stopped"
            ) {
              expired = true
              clock.mockReturnValue(grant.expiresAt)
            }
            if (
              db.placement.activeByGeneration(generation)?.observed ===
              "running"
            ) {
              if (submitted && scenario === "changed" && !changed) {
                db.sites.seed("alice", site, ["Changed"])
                changed = true
              }
              submitted = true
            }
            return true
          })
          const responses = await Promise.all([search(cookie), search(cookie)])
          expect(responses.map((r) => r.status).sort()).toEqual(
            scenario === "ok" ? [200, 503] : [503, 503],
          )
          expect(submitted).toBeTrue()
          expect(changed).toBe(scenario === "changed")
          expect(expired).toBe(scenario === "expired")
          if (scenario === "ok")
            expect(await responses.find((r) => r.ok)?.json()).toEqual({
              notes: ["Wren"],
            })
        } finally {
          clock.mockRestore()
        }
        expect((await search(cookie)).status).toBe(503)
        expect(db.placement.activeByGeneration(generation)?.observed).toBe(
          "stopped",
        )
        expect(
          dockerNode(
            "ps",
            "-aq",
            "--filter",
            `label=open-bot.worker=node-${generation}`,
          ),
        ).toBe("")
        db.placement.removed("node", generation)
      } finally {
        await node.close()
      }
    }
    await pilot.runtime.shutdown()
    expect((await h.view()).operations?.worker).toMatchObject({
      workerCalls: 3,
      coldStarts: 3,
    })
    expect((await h.visit(domain)).status).toBe(200)
    expect(db.desktop("alice")).toBeFalsy()
  }, 60000)

test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")(
  "the archived field notes example runs HTTP and live commands on Supabase with no desktop",
  async () => {
    const db = openDatabase(":memory:")
    const instance = `sites-${crypto.randomUUID()}`
    const pilot = await sitePilot(db, instance, String(siteImage), 500)
    const running = () => {
      const ps = Bun.spawnSync([
        "docker",
        "ps",
        "-aq",
        "--filter",
        `label=open-bot.worker=${instance}`,
      ])
      expect(ps.exitCode).toBe(0)
      return ps.stdout.toString().trim()
    }
    const h = harness(undefined, { runtime: pilot.runtime }, db)
    try {
      const id = await h.create()
      const { build } = await (await h.upload(id, mixedSite())).json()
      const { domain, builds } = await h.view()
      const review = {
        site: id,
        build,
        owner: "alice",
        public: true,
        digest: builds[0].digest,
      }
      expect(() =>
        pilot.approve([{ ...review, digest: "a".repeat(64) }]),
      ).toThrow()
      pilot.approve([review])
      db.sites.seed("alice", id, ["Juniper", "Wren"])
      await h.activate(id, build)
      expect(await (await h.visit(domain, "/api/notes")).json()).toEqual({
        notes: ["Juniper", "Wren"],
      })
      const cookie = await memberSession(h, id, build, domain)
      const search = await h.visit(domain, "/api/search", {
        method: "POST",
        headers: {
          origin: `https://${domain}`,
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: "W" }),
      })
      expect(await search.json()).toEqual({ notes: ["Wren"] })
      const httpBytes = (await h.view()).traffic.bytes
      const room = roomClient(h, domain, cookie)
      expect((await room.join()).initial.count).toBe(0)
      const joined = await h.view()
      expect(joined.operations?.activeSockets).toBe(1)
      expect(joined.traffic.bytes).toBeGreaterThan(httpBytes)
      const deadline = performance.now() + 10000
      while (running() && performance.now() < deadline) await Bun.sleep(100)
      expect(running()).toBe("")
      room.send({ type: "ping" })
      await room.next("pong")
      expect(running()).toBe("")
      room.send({ type: "increment", eventId: "flight", amount: 1 })
      expect((await room.next("batch")).events).toEqual([
        { type: "count", value: 1 },
      ])
      expect((await room.next("receipt")).sequence).toBe(1)
      expect(running()).not.toBe("")
      const active = await h.view()
      expect(active.operations?.worker?.workerCalls).toBeGreaterThanOrEqual(3)
      expect(active.operations?.worker?.coldStarts).toBeGreaterThanOrEqual(2)
      await pilot.runtime.shutdown()
      expect(await room.closed).toBe(1008)
      const retired = await h.view()
      expect(retired.operations?.activeSockets).toBe(0)
      expect(retired.operations?.worker).toEqual(active.operations?.worker)
      expect((await h.visit(domain, "/api/notes")).status).toBe(503)
      expect((await h.visit(domain)).status).toBe(200)
    } finally {
      await pilot.runtime.shutdown()
    }
  },
  60000,
)

test("exact approved routes isolate credentials, require current membership and fail closed across revocation", async () => {
  let approved = false,
    available = true
  const inputs: unknown[] = []
  const pending = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const runtime: SiteRuntime = {
    approved: (ref) => approved && ref.public,
    async invoke(_ref, input, _signal, check) {
      inputs.push(input)
      if (!available) throw Error("private diagnostic")
      if (input.handler === "search") {
        pending.resolve()
        await release.promise
      }
      check()
      return { notes: JSON.parse(input.data) }
    },
    async shutdown() {
      approved = false
    },
  }
  const h = harness(undefined, { runtime })
  const id = await h.create()
  const { build } = await (await h.upload(id, mixedSite())).json()
  const site = await h.view()
  const host = site.domain
  expect(JSON.stringify(site)).not.toContain("export default")
  expect(site.builds[0].worker).toMatchObject({ database: true, live: true })
  const activate = {
    op: "activate",
    confirmed: true,
    id,
    build,
    generation: 1,
    public: true,
  }
  expect((await h.post(activate)).status).toBe(409)
  approved = true
  expect((await h.post({ ...activate, public: false })).status).toBe(409)
  expect((await h.view()).builds[0].approvedAudience).toBe("public")
  const preview = new URL(site.builds[0].preview).host
  const { code } = await h.run({ op: "open", id, build, preview: true })
  const previewCookie = String(
    (await h.exchange(preview, code)).headers.get("set-cookie"),
  ).split(";")[0]
  expect(
    (await h.visit(preview, "/", { headers: { cookie: previewCookie } }))
      .status,
  ).toBe(200)
  expect(
    (
      await h.visit(preview, "/api/notes", {
        headers: { cookie: previewCookie },
      })
    ).status,
  ).toBe(404)
  await h.activate(id, build)
  h.db.sites.seed("alice", id, ["Crow"])
  for (const path of [
    "/api",
    "/api/notes/",
    "/api/notes?q=foo",
    "/api/missing",
    "/live",
    "/live/child",
    "/src/worker.ts",
  ]) {
    expect(
      (await h.visit(host, path, { headers: { accept: "text/html" } })).status,
    ).toBe(404)
  }
  const headers = {
    origin: `https://${host}`,
    "content-type": "application/json",
  }
  const search = (cookie: string, origin = headers.origin, body = "{}") =>
    h.visit(host, "/api/search", {
      method: "POST",
      body,
      headers: { ...headers, origin, cookie },
    })
  expect((await search("")).status).toBe(404)
  expect((await h.visit(host, "/api/notes", { method: "HEAD" })).status).toBe(
    404,
  )
  const cookie = await memberSession(h, id, build, host)
  expect((await search(cookie, dashboard)).status).toBe(404)
  expect((await search(cookie, headers.origin, "[]")).status).toBe(400)
  expect(inputs).toHaveLength(0)
  const result = await h.visit(host, "/api/notes", {
    headers: { cookie, "x-custom": "private" },
  })
  expect(result.headers.get("cache-control")).toContain("no-store")
  expect(await result.json()).toEqual({ notes: ["Crow"] })
  expect(inputs).toEqual([
    { handler: "listNotes", body: "{}", data: '["Crow"]' },
  ])
  const room = roomClient(h, host, cookie)
  await room.join()
  const response = search(cookie)
  await pending.promise
  expect(
    (
      await h.visit(host, "/_ob/logout", {
        method: "POST",
        headers: { cookie, origin: headers.origin },
      })
    ).ok,
  ).toBe(true)
  release.resolve()
  expect((await response).status).toBe(503)
  expect(await room.closed).toBe(1008)
  expect((await search(cookie)).status).toBe(404)
  await h.run({
    op: "invite",
    id,
    generation: 2,
    email: "bob@invalid",
    confirmed: true,
  })
  const bob = await h.post(
    { op: "open", id, build, preview: false },
    { cookie: "ob_session=bob" },
  )
  const grant = await h.exchange(host, (await bob.json()).code)
  const viewer = String(grant.headers.get("set-cookie")).split(";")[0]
  const shared = roomClient(h, host, viewer)
  const prior = await shared.join()
  await h.run({
    op: "uninvite",
    id,
    generation: 3,
    userId: "bob",
    confirmed: true,
  })
  expect(await shared.closed).toBe(1008)
  expect((await search(viewer)).status).toBe(404)
  await h.run({
    op: "invite",
    id,
    generation: 4,
    email: "bob@invalid",
    confirmed: true,
  })
  // Regranting the same member does not reactivate a cookie or replay cursor.
  const expired = roomClient(h, host, viewer)
  expect(await expired.closed).toBe(1006)
  const fresh = await h.post(
    { op: "open", id, build, preview: false },
    { cookie: "ob_session=bob" },
  )
  const renewed = await h.exchange(host, (await fresh.json()).code)
  const rejoined = roomClient(
    h,
    host,
    String(renewed.headers.get("set-cookie")).split(";")[0],
  )
  await rejoined.next("hello")
  rejoined.send({ type: "resume", cursor: prior.initial.cursor })
  const projection = await rejoined.next("projection")
  expect(projection.cursor).not.toBe(prior.initial.cursor)
  await rejoined.next("ready")
  rejoined.ws.close()
  available = false
  expect(await (await h.visit(host, "/api/notes")).text()).toBe("")
  expect((await h.visit(host, "/api/notes")).status).toBe(503)
  expect(
    (await h.visit(host, "/about", { headers: { accept: "text/html" } }))
      .status,
  ).toBe(200)
}, 30000)

test("API-only public declarations stay private on a private site and release no unbound data", async () => {
  let calls = 0
  const runtime: SiteRuntime = {
    approved: (ref) => !ref.public,
    async invoke(_ref, input) {
      expect(input).toEqual({ handler: "status", body: "{}", data: "" })
      calls++
      return { ok: true }
    },
    async shutdown() {},
  }
  const h = harness(undefined, { runtime })
  const id = await h.create()
  mkdirSync(h.checkout)
  writeFileSync(
    join(h.checkout, "open-bot.app.json"),
    JSON.stringify({
      name: "api",
      version: 1,
      worker: {
        entry: "./worker.ts",
        routes: [
          {
            method: "GET",
            handler: "status",
            path: "/api/status",
            access: "public",
          },
        ],
      },
    }),
  )
  const upload = (source: string) => {
    writeFileSync(join(h.checkout, "worker.ts"), source)
    return h.upload(
      id,
      new Uint8Array(
        Bun.spawnSync(
          [
            "tar",
            "--format=ustar",
            "-cf",
            "-",
            "open-bot.app.json",
            "worker.ts",
          ],
          { cwd: h.checkout },
        ).stdout,
      ),
    )
  }
  const refused = await upload(
    'import "unknown"; export default () => ({ok:true})',
  )
  expect(refused.status).toBe(400)
  expect(await refused.text()).not.toContain("unknown")
  const { build } = await (
    await upload("export default () => ({ok:true})")
  ).json()
  const { domain, builds } = await h.view()
  expect(builds[0].files).toEqual([])
  await h.activate(id, build, 1, false)
  expect((await h.visit(domain, "/api/status")).status).toBe(404)
  const { code } = await h.run({ op: "open", id, build, preview: false })
  const login = await h.exchange(domain, code)
  expect(login.status).toBe(200)
  const cookie = String(login.headers.get("set-cookie")).split(";")[0]
  expect((await h.visit(domain, "/", { headers: { cookie } })).status).toBe(404)
  expect(calls).toBe(0)
  expect(
    await (
      await h.visit(domain, "/api/status", { headers: { cookie } })
    ).json(),
  ).toEqual({ ok: true })
  expect(calls).toBe(1)
}, 30000)

test("two owners cannot reuse preview credentials, ETags or a detached hostname", async () => {
  const host = "notes.custom.test"
  const certDir = mkdtempSync(join(tmpdir(), "domain-transfer-"))
  cleanups.push(() => rmSync(certDir, { recursive: true, force: true }))
  let proof = "",
    target = ""
  const h = harness("hosted.test", {
    certDir,
    verify: (input, certs) =>
      verifyDomain(input, certs, {
        resolveTxt: async () => [[proof]],
        resolveCname: async () => [target],
      }),
  })
  writeFileSync(join(certDir, `${host}.pem`), h.config.certificate)
  async function publish(name: string) {
    const auth = { ...owner, cookie: `ob_session=${name}` }
    const { id } = await (await h.post({ op: "create", name }, auth)).json()
    const { build } = await (
      await h.upload(id, h.build(name, false), auth)
    ).json()
    const view = async (): Promise<Site> =>
      (await (await h.api(sitesPath, { headers: auth })).json()).sites[0]
    const edit = async (op: string) =>
      h.post(
        {
          op,
          id,
          generation: (await view()).generation,
          confirmed: true,
          ...(op === "activate" ? { build, public: false } : { host }),
        },
        auth,
      )
    expect((await edit("activate")).ok).toBeTrue()
    const site = await view()
    const preview = new URL(site.builds[0].preview).host
    const open = (alias?: string) =>
      h.post(
        {
          op: "open",
          id,
          build,
          preview: !alias,
          ...(alias ? { host: alias } : {}),
        },
        auth,
      )
    async function enter(alias?: string) {
      const { code } = await (await open(alias)).json()
      const grant = await h.exchange(alias ?? preview, code)
      expect(grant.status).toBe(303)
      return String(grant.headers.get("set-cookie")).split(";")[0]
    }
    return { id, build, auth, preview, view, edit, open, enter }
  }
  const alice = await publish("alice")
  const bob = await publish("bob")
  for (const [self, other] of [
    [alice, bob],
    [bob, alice],
  ]) {
    const cookie = await self.enter()
    const res = await h.visit(self.preview, "/", { headers: { cookie } })
    expect(await res.text()).toBe(self === alice ? "alice" : "bob")
    expect(res.headers.get("cache-control")).toContain("no-store")
    const headers = { cookie, "if-none-match": String(res.headers.get("etag")) }
    expect((await h.visit(self.preview, "/", { headers })).status).toBe(304)
    expect((await h.visit(other.preview, "/", { headers })).status).toBe(404)
    expect(
      (
        await h.visit(self.preview, "/", {
          headers: { ...headers, "x-site-sni": other.preview },
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await h.post(
          { op: "open", id: self.id, build: self.build, preview: true },
          other.auth,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await h.visit(self.preview, "/_ob/logout", {
          method: "POST",
          headers: { cookie, origin: `https://${self.preview}` },
        })
      ).status,
    ).toBe(200)
    const cached = await h.visit(self.preview, "/", { headers })
    expect(cached.status).toBe(404)
    expect(cached.headers.has("etag")).toBeFalse()
  }
  expect((await alice.edit("claim")).status).toBe(200)
  expect((await bob.edit("claim")).status).toBe(409)
  const first = (await alice.view()).domains?.[0]
  if (!first) throw Error("Expected reservation")
  proof = first.proof
  target = first.target
  await h.sites.refresh()
  const cookie = await alice.enter(host)
  const { code } = await (await alice.open(host)).json()
  const active = await h.visit(host, "/", { headers: { cookie } })
  expect(await active.text()).toBe("alice")
  expect((await alice.edit("detach")).ok).toBeTrue()
  expect((await h.visit(host, "/", { headers: { cookie } })).status).toBe(404)
  expect((await bob.edit("claim")).ok).toBeTrue()
  const second = (await bob.view()).domains?.[0]
  if (!second) throw Error("Expected new reservation")
  expect(second.proof).not.toBe(proof)
  target = second.target
  await h.sites.refresh()
  expect((await bob.open(host)).status).toBe(404)
  proof = second.proof
  await h.sites.refresh()
  expect((await h.exchange(host, code)).status).toBe(404)
  const headers = {
    cookie,
    "if-none-match": String(active.headers.get("etag")),
  }
  expect((await h.visit(host, "/", { headers })).status).toBe(404)
  expect(
    await (
      await h.visit(host, "/", {
        headers: { ...headers, cookie: await bob.enter(host) },
      })
    ).text(),
  ).toBe("bob")
  expect(
    (await h.api("/api/session", { headers: { host, ...owner } })).status,
  ).toBe(404)
})

test("concurrent promotions choose one revision and retired previews stay closed", async () => {
  const h = harness()
  const id = await h.create()
  const publish = async (content: string) =>
    (await (await h.upload(id, h.build(content))).json()).build as string
  const drafts = [await publish("first"), await publish("second")]
  const activate = (build: string, generation: number) =>
    h.post({
      op: "activate",
      id,
      build,
      public: true,
      confirmed: true,
      generation,
    })
  const outcomes = await Promise.all(drafts.map((build) => activate(build, 1)))
  expect(outcomes.map((r) => r.status).sort()).toEqual([200, 409])
  const winner = outcomes.findIndex((r) => r.ok)
  const site = await h.view()
  expect(site.active).toBe(drafts[winner])
  const retired = drafts[1 - winner]
  const preview = site.builds.find((b) => b.id === retired)
  if (!preview) throw Error("Missing preview")
  const host = new URL(preview.preview).host
  const open = { op: "open", id, build: retired, preview: true }
  const { code } = await h.run(open)
  const cookie = String(
    (await h.exchange(host, code)).headers.get("set-cookie"),
  ).split(";")[0]
  expect((await h.visit(host, "/", { headers: { cookie } })).status).toBe(200)
  for (let i = 0; i < 4; i++) await publish(`draft-${i}`)
  const after = await h.view()
  expect(after.generation).toBe(2)
  expect(after.builds.some((b) => b.id === retired)).toBeFalse()
  expect((await h.visit(host, "/", { headers: { cookie } })).status).toBe(404)
  expect((await h.post(open)).status).toBe(404)
  expect((await activate(retired, after.generation)).status).toBe(409)
  expect(await (await h.visit(site.domain)).text()).toBe(
    winner === 0 ? "first" : "second",
  )
})

test("an interrupted HTTP upload releases its reservation without publishing", async () => {
  const h = harness()
  const id = await h.create()
  const { build } = await (await h.upload(id, h.build())).json()
  await h.activate(id, build)
  const { token } = await h.run({ op: "rotate", id, confirmed: true })
  const path = `${sitesPath}/${id}/upload`
  const body = h.build("incomplete")
  const admitted = Promise.withResolvers<void>()
  const lookup = h.db.sites.deployOwner
  const check = spyOn(h.db.sites, "deployOwner").mockImplementation(
    (site, digest) => {
      const user = lookup(site, digest)
      if (user) admitted.resolve()
      return user
    },
  )
  cleanups.push(() => check.mockRestore())
  const socket = createConnection(h.controlPort, "127.0.0.1")
  cleanups.push(() => socket.destroy())
  socket.once("error", admitted.reject)
  const fields = {
    ...h.proxy("control.example.test", path),
    ...tar,
    authorization: `Bearer ${token}`,
    "content-length": String(body.length),
  }
  socket.write(
    [
      `POST ${path} HTTP/1.1`,
      ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`),
      "",
      "",
    ].join("\r\n"),
  )
  socket.write(body.slice(0, 512))
  await admitted.promise
  expect((await h.upload(id, body)).status).toBe(429)
  socket.destroy()
  const deadline = performance.now() + 3000
  const retry = h.build("retry")
  let res: Response
  do {
    await Bun.sleep(20)
    res = await h.upload(id, retry)
  } while (res.status === 429 && performance.now() < deadline)
  expect(res.status).toBe(200)
  const after = await h.view()
  expect(after.builds).toHaveLength(2)
  expect(after.active).toBe(build)
  expect(await (await h.visit(after.domain)).text()).toBe("first")
}, 10000)

test("owner metrics separate sites and match a loopback first-byte probe without visitor data", async () => {
  const h = harness()
  const id = await h.create()
  const html = "<main>Static release check</main>"
  const { build } = await (await h.upload(id, h.build(html))).json()
  await h.activate(id, build)
  const { domain } = await h.view()
  const path = "/notes/visitor-canary"
  // curl times the first response byte independently of the Bun listener.
  // One invocation reuses the connection after the first request.
  const count = 31
  const curl = Bun.spawn(
    [
      "curl",
      "--disable",
      "--silent",
      "--show-error",
      "--fail",
      "--noproxy",
      "*",
      "--max-time",
      "5",
      ...Object.entries({
        ...h.proxy(domain, path),
        accept: "text/html",
      }).flatMap(([name, value]) => ["--header", `${name}: ${value}`]),
      "--write-out",
      "%{http_code} %{size_download} %{time_starttransfer}\\n",
      ...Array.from({ length: count }, () => [
        "--output",
        "/dev/null",
        `http://127.0.0.1:${h.sites.server.port}${path}`,
      ]).flat(),
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 15000 },
  )
  const output = await new Response(curl.stdout).text()
  expect(await new Response(curl.stderr).text()).toBe("")
  expect(await curl.exited).toBe(0)
  const samples = output
    .trim()
    .split("\n")
    .map((line) => {
      const [status, size, time] = line.split(" ").map(Number)
      expect(status).toBe(200)
      expect(size).toBe(Buffer.byteLength(html))
      expect(Number.isFinite(time) && time >= 0).toBe(true)
      return time * 1000
    })
  expect(samples).toHaveLength(count)
  const head = await h.visit(domain, "/", { method: "HEAD" })
  expect(head.status).toBe(200)
  const tag = head.headers.get("etag")
  expect(tag).toBeTruthy()
  expect(
    (await h.visit(domain, "/", { headers: { "if-none-match": String(tag) } }))
      .status,
  ).toBe(304)
  expect(
    (
      await h.visit(domain, "/missing.js", {
        headers: { cookie: "visitor-canary=private", accept: "text/html" },
      })
    ).status,
  ).toBe(404)
  const other = await h.create()
  const { sites }: { sites: Site[] } = await (
    await h.api(sitesPath, { headers: owner })
  ).json()
  const site = sites.find((s) => s.id === id)
  expect(JSON.stringify(sites)).not.toContain("visitor-canary")
  expect(sites.find((s) => s.id === other)).toMatchObject({
    traffic: { requests: 0, bytes: 0, denied: 0 },
    operations: {
      storageBytes: 0,
      staticResponses: 0,
      staticMeanMs: 0,
      revalidated: 0,
      activeSockets: 0,
    },
  })
  expect(site?.traffic).toEqual({
    requests: count + 3,
    bytes: count * Buffer.byteLength(html),
    denied: 1,
  })
  expect(site?.operations).toEqual({
    storageBytes: Buffer.byteLength(`${html}aboutvoid 0`),
    staticResponses: count + 2,
    staticMeanMs: expect.any(Number),
    revalidated: 1,
    activeSockets: 0,
  })
  expect(site?.operations?.staticMeanMs).toBeGreaterThan(0)
  if (process.env.REPORT_SITE_TIMING === "1") {
    const [firstMs, ...warm] = samples
    warm.sort((a, b) => a - b)
    const percentile = (p: number) => warm[Math.ceil(warm.length * p) - 1]
    console.log(
      JSON.stringify({
        loopback: {
          firstMs,
          warmSamples: warm.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
        },
        traffic: site?.traffic,
        operations: site?.operations,
      }),
    )
  }
}, 30000)
