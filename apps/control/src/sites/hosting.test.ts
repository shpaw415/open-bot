import { afterEach, expect, spyOn, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { openDatabase } from "@open-bot/db"
import { type Site, sitesPath } from "../../../../packages/hosting"
import * as wake from "../desktop-wake"
import * as docker from "../docker"
import { hashPassword, sha256 } from "../passwords"
import * as hooks from "../plugin-hooks"
import * as pages from "../plugin-pages"
import { createServer } from "../server"
import { generateRecoveryCodes, normalizeRecoveryCode } from "../totp"
import * as runner from "../workers/runner"
import { siteBudget } from "./access"
import { verifyDomain } from "./domains"
import { type SiteConfig, startSites } from "./index"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})
const dashboard = "https://control.example.test"
const owner = { cookie: "ob_session=alice", origin: dashboard }
const tar = { "content-type": "application/x-tar" }

function harness(domain = "hosted.test", options: Partial<SiteConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hosting-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "control.sqlite")
  const db = openDatabase(path)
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
    spyOn(pages, "launchPluginPageServer").mockRejectedValue(
      Error("unexpected page"),
    ),
    spyOn(runner, "launch").mockImplementation(() => {
      throw Error("unexpected runner")
    }),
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
  rmSync(h.checkout, { recursive: true })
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
  mkdirSync(socketDir, { mode: 0o755 })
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
