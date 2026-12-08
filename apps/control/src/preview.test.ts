import { afterAll, afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"

// ./docker is mocked with delegating fakes: each override is consulted
// first and an unarmed one falls through to the real function, so the
// process-wide mock other test files see after this one changes nothing.
const dockerModule = await import("./docker")
type FakeName =
  | "desktopDeathInfo"
  | "desktopPhase"
  | "endpoint"
  | "opencodeExec"
  | "startDesktop"
const fakes: { [K in FakeName]?: (...args: any[]) => unknown } = {}
const delegate = (name: FakeName) =>
  (async (...args: unknown[]) =>
    (fakes[name] ?? dockerModule[name])(...args)) as never
mock.module("./docker", () => ({
  ...dockerModule,
  desktopDeathInfo: delegate("desktopDeathInfo"),
  desktopPhase: delegate("desktopPhase"),
  endpoint: delegate("endpoint"),
  opencodeExec: delegate("opencodeExec"),
  startDesktop: delegate("startDesktop"),
}))

const {
  PREVIEW_UPSTREAM_TIMEOUT_MS,
  agentPreviewDaemon,
  clearPreviewTokens,
  mintPreviewFrame,
  mintPreviewToken,
  parsePreviewFramePath,
  parsePreviewRegistry,
  parsePreviewRegistryFull,
  previewFrameCors,
  previewPortAllowed,
  previewRootAllowed,
  proxyPreview,
  rewritePreviewCss,
  rewritePreviewHtml,
  touchPreviewToken,
} = await import("./preview")
const { createServer } = await import("./server")
const { hashPassword } = await import("./passwords")

afterEach(() => {
  clearPreviewTokens()
  for (const key of Object.keys(fakes) as FakeName[]) delete fakes[key]
})

const FRAME_TOKEN = "t".repeat(43)
const REGISTRY_ENTRY = [
  "4703",
  "/home/agent/workspace/app",
  "4242",
  "entry",
  "/home/agent/workspace/app/server.ts",
].join("\n")

type FakeServer = {
  upgrade: (req: Request, options: unknown) => boolean
  timeout: (req: Request, seconds: number) => void
}
const timeouts: number[] = []
function fakeServer(upgrade = () => false): FakeServer {
  return {
    upgrade,
    timeout: (_req, seconds) => {
      timeouts.push(seconds)
    },
  }
}

function frameRequest(path = `/api/preview/frame/${FRAME_TOKEN}/`) {
  return new Request(`https://open-bot.test${path}`, {
    headers: { origin: "null" },
  })
}

// A live grant and a frame request for its token.
function mintedRequest(user = "user", session = "ses_1") {
  const minted = mintPreviewToken(user, session)
  const req = frameRequest(`/api/preview/frame/${minted.token}/`)
  return { req, url: new URL(req.url) }
}

const servers: ReturnType<typeof Bun.serve>[] = []
afterAll(() => {
  for (const server of servers) void server.stop(true)
})

// A local stand-in for the preview server on the desktop: answers HTML on
// `/`, 404 elsewhere, or never answers at all.
function previewUpstream(options: { hang?: boolean } = {}) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (options.hang) return new Promise(() => {})
      if (new URL(req.url).pathname !== "/")
        return new Response("missing", { status: 404 })
      return new Response(
        '<head><link href="/app.css"></link></head><h1>preview</h1>',
        { headers: { "content-type": "text/html" } },
      )
    },
  })
  servers.push(server)
  return { port: server.port ?? 0, base: `http://127.0.0.1:${server.port}` }
}

// A port nothing listens on: bound a moment ago, closed again.
async function closedPort() {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("x"),
  })
  const port = probe.port ?? 0
  await probe.stop(true)
  return port
}

async function bodyJson(response: Response | undefined) {
  if (!response) throw new Error("no response")
  return (await response.json()) as Record<string, unknown>
}

describe("preview registry", () => {
  test("accepts an allowlisted port under the workspace", () => {
    expect(
      parsePreviewRegistry("4703\n/home/agent/workspace/site\n99\ndir\n"),
    ).toEqual({ port: 4703, root: "/home/agent/workspace/site" })
    expect(
      parsePreviewRegistry("4096\n/home/agent/workspace/site\n"),
    ).toBeNull()
    expect(parsePreviewRegistry("4700\n/etc\n")).toBeNull()
    expect(
      parsePreviewRegistry("4700\n/home/agent/workspace/../etc\n"),
    ).toBeNull()
    expect(previewPortAllowed(4719)).toBe(true)
    expect(previewPortAllowed(4720)).toBe(false)
  })

  test("accepts plugin dev checkouts as roots", () => {
    expect(
      parsePreviewRegistry(
        "4705\n/home/agent/plugins-create/stock-pro/server\n",
      ),
    ).toEqual({
      port: 4705,
      root: "/home/agent/plugins-create/stock-pro/server",
    })
    expect(previewRootAllowed("/home/agent/plugins-create")).toBe(true)
    expect(previewRootAllowed("/home/agent/plugins-create/a/b")).toBe(true)
    expect(previewRootAllowed("/home/agent/plugins-create/../etc")).toBe(false)
    expect(previewRootAllowed("/home/agent/plugins")).toBe(false)
    expect(previewRootAllowed("/etc")).toBe(false)
    expect(
      parsePreviewRegistry("4700\n/home/agent/plugins-create/../secrets\n"),
    ).toBeNull()
  })
})

describe("preview frame path", () => {
  test("keeps the token and the rest of the path", () => {
    const token = "a".repeat(43)
    expect(parsePreviewFramePath(`/api/preview/frame/${token}/`)).toEqual({
      token,
      rest: "/",
    })
    expect(parsePreviewFramePath(`/api/preview/frame/${token}/about`)).toEqual({
      token,
      rest: "/about",
    })
    expect(
      parsePreviewFramePath(`/api/preview/frame/${token}/../etc`),
    ).toBeNull()
    expect(parsePreviewFramePath("/api/preview/frame/short/")).toBeNull()
  })
})

describe("preview rewrite", () => {
  test("adds a base tag and rewrites root-absolute urls", () => {
    const html = rewritePreviewHtml(
      '<head><link href="/app.css"></head><a href="style.css">x</a><img src="//cdn.example/a.png">',
      "/api/preview/frame/tok/",
    )
    expect(html).toContain('<base href="/api/preview/frame/tok/">')
    expect(html).toContain('href="/api/preview/frame/tok/app.css"')
    expect(html).toContain('href="style.css"')
    expect(html).toContain('src="//cdn.example/a.png"')
  })

  test("rewrites css urls but not protocol-relative ones", () => {
    expect(
      rewritePreviewCss(
        "a{background:url(/img.png)}b{background:url(//cdn/x.png)}",
        "/api/preview/frame/tok/",
      ),
    ).toBe(
      "a{background:url(/api/preview/frame/tok/img.png)}b{background:url(//cdn/x.png)}",
    )
  })

  test("opts every script out of Rocket Loader", () => {
    const html = rewritePreviewHtml(
      '<head></head><script type="module" src="/app.js"></script>' +
        "<script>inline()</script>" +
        '<script data-cfasync="false">already()</script>',
      "/api/preview/frame/tok/",
    )
    expect(html).toContain('<script data-cfasync="false" type="module"')
    expect(html).toContain('<script data-cfasync="false">inline()</script>')
    // Existing opt-outs are left untouched (no double attribute).
    expect(html.match(/data-cfasync/g)?.length).toBe(3)
  })
})

describe("preview frame cors", () => {
  test("echoes the opaque origin with allow-credentials", () => {
    const req = new Request("https://open-bot.test/api/preview/frame/tok/", {
      headers: { origin: "null" },
    })
    const res = previewFrameCors(
      req,
      new Response("ok", { status: 200, headers: { "x-keep": "1" } }),
    )
    expect(res.headers.get("access-control-allow-origin")).toBe("null")
    expect(res.headers.get("access-control-allow-credentials")).toBe("true")
    expect(res.headers.get("access-control-allow-methods")).toContain("GET")
    expect(res.headers.get("vary")).toContain("Origin")
    expect(res.headers.get("x-keep")).toBe("1")
  })

  test("falls back to the literal null origin without an Origin header", () => {
    const res = previewFrameCors(
      new Request("https://open-bot.test/api/preview/frame/tok/"),
      new Response("expired", { status: 401 }),
    )
    expect(res.status).toBe(401)
    expect(res.headers.get("access-control-allow-origin")).toBe("null")
    expect(res.headers.get("access-control-allow-credentials")).toBe("true")
  })

  test("echoes requested preflight headers", () => {
    const req = new Request("https://open-bot.test/api/preview/frame/tok/", {
      headers: {
        origin: "null",
        "access-control-request-headers": "content-type",
      },
    })
    const res = previewFrameCors(req, new Response(null, { status: 204 }))
    expect(res.headers.get("access-control-allow-headers")).toBe("content-type")
  })
})

describe("preview tokens", () => {
  test("slides the expiry and rejects an expired token", () => {
    const minted = mintPreviewToken("user", "ses_1", 1_000)
    expect(minted.token.length).toBeGreaterThanOrEqual(43)
    expect(parsePreviewFramePath(minted.frameUrl)?.token).toBe(minted.token)
    expect(minted.frameUrl).toBe(`/api/preview/frame/${minted.token}/`)
    expect(touchPreviewToken(minted.token, 1_000)?.sessionId).toBe("ses_1")
    expect(touchPreviewToken(minted.token, minted.expiresAt + 1)).toBeNull()
  })
})

describe("preview proxy hops", () => {
  test("proxies a live upstream and keeps 401/404 as they were", async () => {
    const upstream = previewUpstream()
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => upstream.base
    const { req, url } = mintedRequest("user", "ses_1")
    const ok = await proxyPreview(req, url, fakeServer())
    expect(ok?.status).toBe(200)
    expect(await ok?.text()).toContain('<base href="/api/preview/frame/')
    expect(ok?.headers.get("access-control-allow-origin")).toBe("null")

    const unknown = await proxyPreview(
      frameRequest(`/api/preview/frame/${"x".repeat(43)}/`),
      new URL(frameRequest().url),
      fakeServer(),
    )
    expect(unknown?.status).toBe(401)
    expect(await unknown?.text()).toBe("preview expired")

    // A session with no registration (a fresh cache entry) answers 404.
    fakes.opencodeExec = () => ({ code: 1, stdout: "", stderr: "no file" })
    const none = mintedRequest("user", "ses_none")
    const missing = await proxyPreview(none.req, none.url, fakeServer())
    expect(missing?.status).toBe(404)
    expect(await missing?.text()).toBe("preview is not running")

    const badPath = await proxyPreview(
      frameRequest("/api/preview/frame/nope/"),
      new URL("https://open-bot.test/api/preview/frame/nope/"),
      fakeServer(),
    )
    expect(badPath?.status).toBe(404)
    expect(await badPath?.text()).toBe("not found")
  })

  test("maps a refused upstream connection to a structured 502 naming the port and hop", async () => {
    const port = await closedPort()
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => `http://127.0.0.1:${port}`
    const { req, url } = mintedRequest("user", "ses_1")
    const res = await proxyPreview(req, url, fakeServer())
    expect(res?.status).toBe(502)
    expect(res?.headers.get("access-control-allow-origin")).toBe("null")
    const body = await bodyJson(res)
    expect(body.error).toBe("preview upstream unreachable")
    expect(body.code).toBe("preview_upstream_unreachable")
    expect(body.port).toBe(4703)
    expect(body.hop).toBe("upstream_connect")
    expect(String(body.reason).length).toBeGreaterThan(0)
    expect(PREVIEW_UPSTREAM_TIMEOUT_MS).toBe(30_000)
  })

  test("maps an upstream that never answers to a timeout hop, headers only", async () => {
    const hanging = previewUpstream({ hang: true })
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => hanging.base
    const { req, url } = mintedRequest("user", "ses_1")
    const res = await proxyPreview(req, url, fakeServer(), {
      upstreamTimeoutMs: 50,
    })
    expect(res?.status).toBe(502)
    expect(await bodyJson(res)).toMatchObject({
      code: "preview_upstream_unreachable",
      port: 4703,
      hop: "upstream_timeout",
    })
  })

  test("maps an unreadable endpoint to the endpoint hop instead of a 500", async () => {
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => {
      throw new Error("no container ip")
    }
    const { req, url } = mintedRequest("user", "ses_1")
    const res = await proxyPreview(req, url, fakeServer())
    expect(res?.status).toBe(502)
    expect(await bodyJson(res)).toMatchObject({
      code: "preview_upstream_unreachable",
      hop: "endpoint",
      port: 4703,
    })
  })
})

describe("preview wake", () => {
  // Registry ports stay inside the proxy's 4700-4719 range (it validates
  // them); the endpoint fake maps them onto the fixtures' real ports.
  const DEAD = 4703
  const LIVE = 4704
  type Registration = "entry" | "dir"
  // A desktop that sleeps: its exec fails until the wake, and the preview
  // server it ran is gone with the container. `registered` says whether
  // the registry file survives the wake; `restartFails` makes the rerun
  // of `ob-preview up` fail.
  function sleepingDesktop(options: {
    registered?: boolean
    restartFails?: boolean
    registration?: Registration
  }) {
    const execCalls: string[][] = []
    const state = { asleep: true, wakes: 0, restarts: 0, port: DEAD }
    const registered = options.registered ?? true
    fakes.desktopPhase = () => (state.asleep ? "sleeping" : "running")
    fakes.desktopDeathInfo = () => ({
      running: false,
      oomKilled: false,
      exitCode: 0,
    })
    fakes.opencodeExec = (_userId: string, args: string[]) => {
      execCalls.push(args)
      if (state.asleep) return { code: 1, stdout: "", stderr: "is not running" }
      if (args[0] === "/usr/local/bin/ob-preview") {
        state.restarts += 1
        if (options.restartFails)
          return { code: 1, stdout: "", stderr: "entry not found" }
        state.port = LIVE
        return { code: 0, stdout: "![preview](open-bot://preview)", stderr: "" }
      }
      if (!registered) return { code: 1, stdout: "", stderr: "" }
      const lines =
        options.registration === "dir"
          ? ["4700", "/home/agent/workspace/site", "7", "dir", ""]
          : [
              "4703",
              "/home/agent/workspace/app",
              "4242",
              "entry",
              "/home/agent/workspace/app/server.ts",
            ]
      return {
        code: 0,
        stdout: lines.join("\n").replace(lines[0], String(state.port)),
        stderr: "",
      }
    }
    const wake = async () => {
      state.wakes += 1
      state.asleep = false
    }
    const ups = () =>
      execCalls.filter((args) => args[0] === "/usr/local/bin/ob-preview")
    return { execCalls, state, wake, ups }
  }

  // The endpoint fake: the port the preview re-registers on is the live
  // fixture; the registered one answers nothing.
  async function endpoints(upstream: { base: string }) {
    const closed = `http://127.0.0.1:${await closedPort()}`
    fakes.endpoint = (_userId: string, _role: string, port: number) =>
      port === LIVE ? upstream.base : closed
  }

  test("a frame request wakes a sleeping desktop, restarts its preview, and proxies", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, wake, ups } = sleepingDesktop({})
    const { req, url } = mintedRequest()
    timeouts.length = 0
    const res = await proxyPreview(req, url, fakeServer(), { wake })
    expect(res?.status).toBe(200)
    expect(await res?.text()).toContain("<h1>preview</h1>")
    expect(state.wakes).toBe(1)
    // The request outlives the listener idle timeout through the boot.
    expect(timeouts).toContain(0)
    expect(ups()).toEqual([
      [
        "/usr/local/bin/ob-preview",
        "up",
        "--session",
        "ses_1",
        "--entry",
        "/home/agent/workspace/app/server.ts",
      ],
    ])
  })

  test("a directory preview restarts as its root", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { wake, ups } = sleepingDesktop({ registration: "dir" })
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer(), { wake })
    expect(res?.status).toBe(200)
    expect(ups()).toEqual([
      [
        "/usr/local/bin/ob-preview",
        "up",
        "--session",
        "ses_1",
        "/home/agent/workspace/site",
      ],
    ])
  })

  test("concurrent frame requests share one restart", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, wake, ups } = sleepingDesktop({})
    const server = fakeServer()
    const run = () => {
      const { req, url } = mintedRequest()
      return proxyPreview(req, url, server, { wake })
    }
    const results = await Promise.all([run(), run(), run()])
    for (const res of results) expect(res?.status).toBe(200)
    expect(state.restarts).toBe(1)
    expect(ups().length).toBe(1)
  })

  test("a desktop that cannot be woken is a structured 503", async () => {
    const { state } = sleepingDesktop({})
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer(), {
      wake: async () => {
        throw new Error("no screen capacity")
      },
    })
    expect(res?.status).toBe(503)
    expect(await bodyJson(res)).toEqual({
      error: "the desktop could not be woken for this preview",
      code: "preview_wake_failed",
      reason: "no screen capacity",
    })
    expect(state.restarts).toBe(0)
  })

  test("without a wake the sleeping desktop still answers 404", async () => {
    sleepingDesktop({})
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer())
    expect(res?.status).toBe(404)
    expect(await res?.text()).toBe("preview is not running")
  })

  test("a woken desktop whose registration is gone stays 404", async () => {
    const { state, wake, ups } = sleepingDesktop({ registered: false })
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer(), { wake })
    expect(res?.status).toBe(404)
    expect(await res?.text()).toBe("preview is not running")
    expect(state.wakes).toBe(1)
    expect(ups()).toEqual([])
  })

  test("a restart that fails answers the structured 502 once, never a loop", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { wake, ups } = sleepingDesktop({ restartFails: true })
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer(), { wake })
    expect(res?.status).toBe(502)
    expect(await bodyJson(res)).toMatchObject({
      code: "preview_upstream_unreachable",
      hop: "upstream_connect",
      port: DEAD,
    })
    expect(ups().length).toBe(1)
  })
})

describe("preview registry", () => {
  test("reads the kind and entry, falling back to the root directory", () => {
    expect(parsePreviewRegistryFull(REGISTRY_ENTRY)).toEqual({
      port: 4703,
      root: "/home/agent/workspace/app",
      kind: "entry",
      entry: "/home/agent/workspace/app/server.ts",
    })
    expect(
      parsePreviewRegistryFull("4700\n/home/agent/workspace/site\n99\ndir\n\n"),
    ).toEqual({
      port: 4700,
      root: "/home/agent/workspace/site",
      kind: "dir",
      entry: null,
    })
    // An entry outside its root, or a foreign root, is never run: the
    // registration degrades to a directory preview of the root.
    for (const entry of [
      "/etc/passwd",
      "/home/agent/workspace/other/server.ts",
      "/home/agent/workspace/../secrets/server.ts",
    ]) {
      expect(
        parsePreviewRegistryFull(
          ["4700", "/home/agent/workspace/site", "1", "entry", entry].join(
            "\n",
          ),
        ),
      ).toMatchObject({ kind: "dir", entry: null })
    }
    expect(parsePreviewRegistryFull("4096\n/home/agent/workspace\n")).toBeNull()
  })
})

describe("mintPreviewFrame", () => {
  const user = { id: "user-a" } as Pick<User, "id">
  const daemon = { base: "http://opencode:4096", headers: {} }
  const noSandbox = { sandboxBySession: () => null }

  test("refuses a sandbox thread before touching the daemon", async () => {
    let asked = 0
    const res = await mintPreviewFrame(
      {
        sandboxBySession: (id: string) =>
          id === "ses_sbx" ? { id: "sbx", userId: "user-a" } : null,
      } as unknown as Pick<Db, "sandboxBySession">,
      user,
      "ses_sbx",
      async () => {
        asked += 1
        return daemon
      },
    )
    expect(asked).toBe(0)
    expect(res.status).toBe(400)
    expect(await bodyJson(res)).toEqual({
      error: "sandbox threads have no preview",
      code: "preview_unavailable",
    })
  })

  test("rejects a malformed session id without a daemon round trip", async () => {
    const res = await mintPreviewFrame(
      noSandbox as unknown as Pick<Db, "sandboxBySession">,
      user,
      "../x",
      async () => daemon,
    )
    expect(res.status).toBe(400)
    expect(await bodyJson(res)).toEqual({
      error: "invalid thread id",
      code: "bad_session",
    })
  })

  test("passes a daemon refusal through and maps a missing thread", async () => {
    const refused = await mintPreviewFrame(
      noSandbox as unknown as Pick<Db, "sandboxBySession">,
      user,
      "ses_1",
      async () =>
        Response.json({ error: "desktop is not running" }, { status: 409 }),
    )
    expect(refused.status).toBe(409)
    expect(await bodyJson(refused)).toEqual({ error: "desktop is not running" })

    const missing = await mintPreviewFrame(
      noSandbox as unknown as Pick<Db, "sandboxBySession">,
      user,
      "ses_1",
      async () => ({
        base: (await startDaemon({})).base,
        headers: {},
      }),
    )
    expect(missing.status).toBe(404)
    expect(await bodyJson(missing)).toEqual({
      error: "thread not found",
      code: "thread_missing",
    })
  })
})

// A stand-in for one desktop's opencode daemon: it knows its own
// sessions and their parents, and nothing else (another user's session
// id is simply not found on it).
function startDaemon(sessions: Record<string, string | null>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const id = decodeURIComponent(
        new URL(req.url).pathname.slice("/session/".length),
      )
      if (!(id in sessions)) return new Response("not found", { status: 404 })
      return Response.json({ id, parentID: sessions[id], title: "" })
    },
  })
  servers.push(server)
  return { base: `http://127.0.0.1:${server.port}` }
}

const httpDir = mkdtempSync(join(tmpdir(), "ob-preview-server-"))
const httpDb = openDatabase(join(httpDir, "test.sqlite"))
function httpUser(email: string) {
  const row: User = {
    id: crypto.randomUUID(),
    email,
    passwordHash: hashPassword("correct horse battery"),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  httpDb.createUser(row)
  httpDb.ensureDesktop({
    userId: row.id,
    llmToken: `token-${email}`,
    opencodePassword: "pw",
    vikingKey: "vk",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  } as never)
  return row
}
const alice = httpUser("alice@example.com")
const bob = httpUser("bob@example.com")
const upstream = previewUpstream()
const daemonA = startDaemon({ ses_a: null, sub_a: "ses_a", bare: null })
const daemonB = startDaemon({ ses_b: null })
armHttpFakes()
const httpServer = createServer(
  httpDb,
  {} as never,
  "127.0.0.1",
  { emit() {} } as never,
  { port: 0 },
)
const httpBase = `http://127.0.0.1:${httpServer.port}`
afterAll(() => {
  httpServer.stop(true)
  rmSync(httpDir, { recursive: true, force: true })
})

function armHttpFakes() {
  fakes.desktopPhase = () => "running"
  fakes.desktopDeathInfo = () => ({
    running: false,
    oomKilled: false,
    exitCode: 0,
  })
  fakes.endpoint = (userId: string, _role: string, port: number) =>
    port === 4096
      ? userId === bob.id
        ? daemonB.base
        : daemonA.base
      : upstream.base
  // Alice's desktop holds the registry of her root session; Bob's holds
  // none (the proxy cats /home/agent/.open-bot/preview/<session>).
  fakes.opencodeExec = (userId: string, args: string[]) => ({
    code:
      userId === alice.id && args.some((arg) => arg.endsWith("/ses_a")) ? 0 : 1,
    stdout: userId === alice.id ? REGISTRY_ENTRY : "",
    stderr: "",
  })
  fakes.startDesktop = () => {}
}

function mint(token: string | null, sessionId: string, cookie?: string) {
  return fetch(`${httpBase}/api/preview/frame`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ sessionId }),
  })
}

describe("POST /api/preview/frame over HTTP", () => {
  test("the desktop token mints a frame for a session on its own desktop", async () => {
    armHttpFakes()
    const res = await mint("token-alice@example.com", "ses_a")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { frameUrl: string; expiresAt: number }
    expect(body.frameUrl).toMatch(
      /^\/api\/preview\/frame\/[A-Za-z0-9_-]{43,}\/$/,
    )
    expect(body.expiresAt).toBeGreaterThan(Date.now())
    // The minted frame is the user-facing relay: it proxies to the
    // registered preview through the real server.
    const frame = await fetch(`${httpBase}${body.frameUrl}`)
    expect(frame.status).toBe(200)
    expect(await frame.text()).toContain("<h1>preview</h1>")
  })

  test("a subagent resolves to the root session that registered the preview", async () => {
    armHttpFakes()
    const res = await mint("token-alice@example.com", "sub_a")
    expect(res.status).toBe(200)
    const { frameUrl } = (await res.json()) as { frameUrl: string }
    expect((await fetch(`${httpBase}${frameUrl}`)).status).toBe(200)
  })

  test("another user's session id, a bare session, or a bad id is refused", async () => {
    armHttpFakes()
    // Bob's token naming Alice's session: not found on Bob's desktop.
    const foreign = await mint("token-bob@example.com", "ses_a")
    expect(foreign.status).toBe(404)
    expect(await bodyJson(foreign)).toEqual({
      error: "thread not found",
      code: "thread_missing",
    })
    // Bob's own session, which registered no preview.
    const bare = await mint("token-bob@example.com", "ses_b")
    expect(bare.status).toBe(404)
    expect(await bodyJson(bare)).toEqual({ error: "preview is not running" })
    const bad = await mint("token-alice@example.com", "../etc")
    expect(bad.status).toBe(400)
    expect(await bodyJson(bad)).toMatchObject({ code: "bad_session" })
  })

  test("no credential, a bad token, or another verb never mints", async () => {
    armHttpFakes()
    expect((await mint(null, "ses_a")).status).toBe(401)
    expect((await mint("token-nobody", "ses_a")).status).toBe(401)
    const get = await fetch(`${httpBase}/api/preview/frame`, {
      headers: { authorization: "Bearer token-alice@example.com" },
    })
    expect(get.status).toBe(401)
  })

  test("the session cookie keeps the dashboard's mint", async () => {
    armHttpFakes()
    const login = await fetch(`${httpBase}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "alice@example.com",
        password: "correct horse battery",
      }),
    })
    expect(login.status).toBe(200)
    const cookie = (login.headers.get("set-cookie") ?? "").match(
      /ob_session=[^;]+/,
    )?.[0]
    expect(cookie).toBeTruthy()
    const res = await mint(null, "ses_a", cookie)
    expect(res.status).toBe(200)
    expect(await bodyJson(res)).toMatchObject({ frameUrl: expect.any(String) })
  })

  test("the agent's daemon is its own desktop, reported not started when down", async () => {
    fakes.desktopPhase = () => "sleeping"
    fakes.desktopDeathInfo = () => ({
      running: false,
      oomKilled: false,
      exitCode: 0,
    })
    const res = await agentPreviewDaemon(httpDb, alice)
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(409)
    expect(await bodyJson(res as Response)).toMatchObject({
      error: "desktop is not running",
      state: "desktop_down",
    })
    armHttpFakes()
    const ready = (await agentPreviewDaemon(httpDb, alice)) as { base: string }
    expect(ready.base).toBe(daemonA.base)
  })
})
