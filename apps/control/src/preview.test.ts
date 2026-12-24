import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test"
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
  PREVIEW_TTL_MS,
  PREVIEW_REVIVE_REGAP_MS,
  PREVIEW_UPSTREAM_TIMEOUT_MS,
  PREVIEW_WAKE_COOLDOWN_MS,
  agentPreviewDaemon,
  clearPreviewTokens,
  FRAME_ANSWER_HEADER,
  framePathLeavesOrigin,
  mintPreviewFrame,
  mintPreviewToken,
  parsePreviewFramePath,
  parsePreviewRegistry,
  parsePreviewRegistryFull,
  previewFrameCors,
  previewGrantCount,
  proxyPreviewFrame,
  previewPortAllowed,
  previewRootAllowed,
  proxyPreview,
  rewritePreviewCss,
  rewritePreviewHtml,
  isEmbedNavigation,
  touchPreviewToken,
  userActivated,
} = await import("./preview")
const { createServer } = await import("./server")
const { HttpError } = await import("./http-error")
const { hashPassword } = await import("./passwords")

afterEach(() => {
  setSystemTime()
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
function fakeServer(
  upgrade: (req: Request, options: unknown) => boolean = () => false,
): FakeServer {
  return {
    upgrade,
    timeout: (_req, seconds) => {
      timeouts.push(seconds)
    },
  }
}

// The embed's own document navigation. Recorded from Chrome 154 against a
// sandboxed iframe like the dashboard's, over the DevTools protocol with a
// trusted click: every navigation of the frame carries navigate/iframe,
// and only a click inside it also carries sec-fetch-user.
const EMBED_NAVIGATION = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "iframe",
}
const EMBED_CLICK = { ...EMBED_NAVIGATION, "sec-fetch-user": "?1" }
const BROWSER_ACCEPT = {
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
}

function frameRequest(
  path = `/api/preview/frame/${FRAME_TOKEN}/`,
  headers: Record<string, string> = {},
  init: RequestInit = {},
) {
  return new Request(`https://open-bot.test${path}`, {
    ...init,
    headers: { origin: "null", ...headers, ...(init.headers as object) },
  })
}

// A live grant and a frame request for its token. Plain by default — no
// Fetch Metadata, like curl or the page's own requests; `headers` makes it
// whatever the caller records (the embed's navigation, a click in it).
function mintedRequest(
  user = "user",
  session = "ses_1",
  headers: Record<string, string> | null = null,
) {
  const minted = mintPreviewToken(user, session, () => true)
  const req = frameRequest(`/api/preview/frame/${minted.token}/`, headers ?? {})
  return { req, url: new URL(req.url), token: minted.token }
}

const servers: ReturnType<typeof Bun.serve>[] = []
afterAll(() => {
  for (const server of servers) void server.stop(true)
})

// A local stand-in for the preview server on the desktop: answers HTML on
// `/`, 404 elsewhere, or never answers at all.
function previewUpstream(
  options: { hang?: boolean; headers?: Record<string, string> } = {},
) {
  const seen: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      seen.push(`${url.pathname}${url.search}`)
      if (options.hang) return new Promise(() => {})
      if (url.pathname !== "/")
        return new Response("missing", {
          status: 404,
          headers: options.headers,
        })
      return new Response(
        '<head><link href="/app.css"></link></head><h1>preview</h1>',
        { headers: { "content-type": "text/html", ...options.headers } },
      )
    },
  })
  servers.push(server)
  return {
    port: server.port ?? 0,
    base: `http://127.0.0.1:${server.port}`,
    seen,
  }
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
      raw: "/",
    })
    expect(parsePreviewFramePath(`/api/preview/frame/${token}/about`)).toEqual({
      token,
      rest: "/about",
      raw: "/about",
    })
    // Decoded once for the walls, spelled as it came for the preview.
    expect(
      parsePreviewFramePath(`/api/preview/frame/${token}/app/a%2Fb`),
    ).toEqual({ token, rest: "/app/a/b", raw: "/app/a%2Fb" })
    expect(
      parsePreviewFramePath(`/api/preview/frame/${token}/../etc`),
    ).toBeNull()
    expect(parsePreviewFramePath("/api/preview/frame/short/")).toBeNull()
  })

  test("a frame path that would leave the preview origin is no path", async () => {
    const token = "a".repeat(43)
    // A protocol-relative URL, spelled or encoded, and an encoded backslash.
    for (const rest of [
      "//127.0.0.1:9/admin/secret",
      "/%2F%2F127.0.0.1:9/admin/secret",
      "/%2f%2f127.0.0.1:9/admin/secret",
      "/%5C%5C127.0.0.1:9/admin/secret",
      "/a/..%5Cb",
      // A URL parser drops TAB, CR and LF before it resolves: each of
      // these would resolve exactly like `//127.0.0.1:9/admin/secret`.
      "/%09/127.0.0.1:9/admin/secret",
      "/%0d/127.0.0.1:9/admin/secret",
      "/%0a/127.0.0.1:9/admin/secret",
      "/%00x",
    ])
      expect(
        parsePreviewFramePath(`/api/preview/frame/${token}${rest}`),
        rest,
      ).toBeNull()
    // And where the path is used: no address is ever resolved for it, so
    // no request leaves the registered desktop.
    const upstream = previewUpstream()
    const asked: number[] = []
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = (_userId: string, _role: string, port: number) => {
      asked.push(port)
      return upstream.base
    }
    const { token: live } = mintedRequest()
    for (const rest of [
      "//127.0.0.1:9/admin/secret",
      "/%2F%2F127.0.0.1:9/admin/secret",
      "/%5C%5C127.0.0.1:9/admin/secret",
      "/%09/127.0.0.1:9/admin/secret",
    ]) {
      for (const headers of [{}, { upgrade: "websocket" }] as Record<
        string,
        string
      >[]) {
        const req = frameRequest(`/api/preview/frame/${live}${rest}`, headers)
        const res = await proxyPreview(req, new URL(req.url), fakeServer())
        expect(res?.status, rest).toBe(404)
        expect(res?.headers.get(FRAME_ANSWER_HEADER), rest).toBe("error")
      }
    }
    expect(asked).toEqual([])
    // An encoded path that stays on the frame's own origin is a page of
    // the preview, as before.
    const ok = frameRequest(`/api/preview/frame/${live}/app/a%2Fb`)
    expect(
      (await proxyPreview(ok, new URL(ok.url), fakeServer()))?.status,
    ).toBe(404)
    expect(asked).toEqual([4703])
  })
})

describe("the frame path where it is used", () => {
  test("whatever the parse let through, the resolved path stays on the frame's origin", () => {
    // What a URL parser makes of the spellings the parse refuses — the
    // wall behind it, for a path that ever reached it.
    expect(framePathLeavesOrigin("/\t/127.0.0.1:9/admin/secret", "")).toBe(true)
    expect(framePathLeavesOrigin("/\r/127.0.0.1:9/x", "")).toBe(true)
    expect(framePathLeavesOrigin("/\n/127.0.0.1:9/x", "")).toBe(true)
    expect(framePathLeavesOrigin("//127.0.0.1:9/x", "")).toBe(true)
    expect(framePathLeavesOrigin("/\\127.0.0.1:9/x", "")).toBe(true)
    // A page of the preview, with whatever it asked for.
    expect(framePathLeavesOrigin("/", "")).toBe(false)
    expect(framePathLeavesOrigin("/app/a%2Fb", "")).toBe(false)
    expect(framePathLeavesOrigin("/app/x", "?next=//127.0.0.1:9")).toBe(false)
    expect(framePathLeavesOrigin("/app/x", "#/\t/x")).toBe(false)
    expect(framePathLeavesOrigin("/a b", "")).toBe(false)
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

  test("echoes sanitized preflight headers on OPTIONS only, rejects Origin: *, and strips Set-Cookie", () => {
    const req = new Request("https://open-bot.test/api/preview/frame/tok/", {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-headers": "content-type, authorization",
      },
    })
    const res = previewFrameCors(
      req,
      new Response(null, {
        status: 204,
        headers: { "set-cookie": "evil=1; Path=/" },
      }),
    )
    expect(res.headers.get("access-control-allow-headers")).toBe("content-type")
    expect(res.headers.get("set-cookie")).toBeNull()

    const starGet = previewFrameCors(
      new Request("https://open-bot.test/api/preview/frame/tok/", {
        headers: {
          origin: " * ",
          "access-control-request-headers": "content-type",
        },
      }),
      new Response("ok", { status: 200 }),
    )
    expect(starGet.headers.get("access-control-allow-origin")).toBe("null")
    expect(starGet.headers.get("access-control-allow-headers")).toBeNull()
  })
})

describe("preview tokens", () => {
  test("slides the expiry and rejects an expired token", () => {
    const minted = mintPreviewToken("user", "ses_1", () => true, 1_000)
    expect(minted.token.length).toBeGreaterThanOrEqual(43)
    expect(parsePreviewFramePath(minted.frameUrl)?.token).toBe(minted.token)
    expect(minted.frameUrl).toBe(`/api/preview/frame/${minted.token}/`)
    expect(touchPreviewToken(minted.token, 1_000)?.sessionId).toBe("ses_1")
    expect(touchPreviewToken(minted.token, minted.expiresAt + 1)).toBeNull()
  })

  test("sliding one token leaves older expiries at the front of the sweep", () => {
    const active = () => true
    const first = mintPreviewToken("user", "ses_1", active, 1)
    const second = mintPreviewToken("user", "ses_2", active, 2)
    touchPreviewToken(first.token, 100)
    mintPreviewToken("user", "ses_3", active, second.expiresAt)
    expect(previewGrantCount()).toBe(2)
    expect(touchPreviewToken(first.token, second.expiresAt)).toBeTruthy()
    expect(touchPreviewToken(second.token, second.expiresAt)).toBeNull()
  })

  test("an expired grant is dropped on the next mint", () => {
    const now = Date.now()
    mintPreviewToken("user", "ses_1", () => true, now)
    mintPreviewToken("user", "ses_2", () => true, now)
    expect(previewGrantCount()).toBe(2)
    // A mint after both expired keeps the new grant only.
    const fresh = mintPreviewToken("user", "ses_3", () => true, now + PREVIEW_TTL_MS + 1)
    expect(previewGrantCount()).toBe(1)
    expect(
      touchPreviewToken(fresh.token, now + PREVIEW_TTL_MS + 2)?.sessionId,
    ).toBe("ses_3")
  })
})

describe("preview proxy hops", () => {
  test("preview upgrades carry only launch credentials", async () => {
    const page = crypto.randomUUID(),
      owner = crypto.randomUUID()
    const upstream = previewUpstream()
    fakes.endpoint = () => upstream.base
    fakes.opencodeExec = () => ({
      code: 0,
      stdout: `${REGISTRY_ENTRY.replaceAll("workspace", "plugins-create")}\n${page}\n${owner}\n`,
      stderr: "",
    })
    const { req, url } = mintedRequest("user", "ses_ws", {
      upgrade: "websocket",
      "x-open-bot-page-token": "forged",
    })
    let captured: unknown
    await proxyPreview(
      req,
      url,
      fakeServer((_req, options) => {
        captured = options
        return true
      }),
    )
    expect(captured).toMatchObject({
      data: {
        previewHeaders: {
          "x-open-bot-page-token": page,
          "x-open-bot-owner-token": owner,
        },
      },
    })
  })
  test("only plugin entries receive launch credentials; forged copies are stripped", async () => {
    const page = crypto.randomUUID(),
      owner = crypto.randomUUID()
    const seen: unknown[] = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seen.push([
          req.headers.get("x-open-bot-page-token"),
          req.headers.get("x-open-bot-owner-token"),
        ])
        return new Response("ok")
      },
    })
    servers.push(server)
    fakes.endpoint = () => `http://127.0.0.1:${server.port}`
    for (const root of ["plugins-create", "workspace"]) {
      fakes.opencodeExec = () => ({
        code: 0,
        stdout: `${REGISTRY_ENTRY.replaceAll("workspace", root)}\n${page}\n${owner}\n`,
        stderr: "",
      })
      const { req, url } = mintedRequest("user", `ses_${seen.length}`, {
        "x-open-bot-page-token": "forged",
        "x-open-bot-owner-token": "forged",
      })
      expect(await (await proxyPreview(req, url, fakeServer()))?.text()).toBe(
        "ok",
      )
    }
    expect(seen).toEqual([
      [page, owner],
      [null, null],
    ])
  })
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
  test("a redirect from the preview server passes through without being followed and keeps root-absolute locations inside the frame", async () => {
    const redirecting = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/moved")
          return new Response(null, {
            status: 302,
            headers: { location: "/landing" },
          })
        return new Response("landed")
      },
    })
    servers.push(redirecting)
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => `http://127.0.0.1:${redirecting.port}`
    const { token } = mintedRequest()
    const req = frameRequest(`/api/preview/frame/${token}/moved`)
    const res = await proxyPreview(req, new URL(req.url), fakeServer())
    expect(res?.status).toBe(302)
    expect(res?.headers.get("location")).toBe(
      `/api/preview/frame/${token}/landing`,
    )
  })

  test("translates HEAD keep-alive probes to GET upstream and strips body", async () => {
    const methods: string[] = []
    const getOnly = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        methods.push(req.method)
        if (req.method !== "GET") return new Response("unauthorized", { status: 401 })
        return new Response("<h1>alive</h1>", {
          headers: { "content-type": "text/html" },
        })
      },
    })
    servers.push(getOnly)
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => `http://127.0.0.1:${getOnly.port}`
    const { token } = mintedRequest("user", "ses_head")
    const req = frameRequest(`/api/preview/frame/${token}/`, {}, { method: "HEAD" })
    const res = await proxyPreview(req, new URL(req.url), fakeServer())
    expect(res?.status).toBe(200)
    expect(await res?.text()).toBe("")
    expect(methods).toEqual(["GET"])
  })

  test("refreshes rotated plugin tokens on same-port restart for both HTTP GET and WebSocket upgrade", async () => {
    let activePage = crypto.randomUUID()
    let activeOwner = crypto.randomUUID()
    const seenLanguages: Array<string | null> = []
    const pluginServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seenLanguages.push(req.headers.get("x-open-bot-language"))
        if (req.headers.get("x-open-bot-page-token") !== activePage)
          return new Response("unauthorized", { status: 401 })
        return Response.json({ ok: true })
      },
    })
    servers.push(pluginServer)
    fakes.endpoint = () => `http://127.0.0.1:${pluginServer.port}`
    fakes.opencodeExec = () => ({
      code: 0,
      stdout: `${REGISTRY_ENTRY.replaceAll("workspace", "plugins-create")}\n${activePage}\n${activeOwner}\n`,
      stderr: "",
    })

    const { token } = mintedRequest("user", "ses_rotate")
    const firstReq = frameRequest(`/api/preview/frame/${token}/api/items`, {
      "x-open-bot-language": "forged",
    })
    const firstRes = await proxyPreview(
      firstReq,
      new URL(firstReq.url),
      fakeServer(),
      { language: "fr" },
    )
    expect(firstRes?.status).toBe(200)
    expect(seenLanguages).toEqual(["fr"])

    // Simulate `ob-preview restart` on the SAME port with freshly rotated UUID tokens
    // while the 5s portCache is still warm.
    activePage = crypto.randomUUID()
    activeOwner = crypto.randomUUID()
    const secondReq = frameRequest(`/api/preview/frame/${token}/api/items`)
    const secondRes = await proxyPreview(
      secondReq,
      new URL(secondReq.url),
      fakeServer(),
      { language: "fr" },
    )
    expect(secondRes?.status).toBe(200)

    // Rotate again while cache is warm and verify WebSocket upgrade refreshes tokens too.
    activePage = crypto.randomUUID()
    activeOwner = crypto.randomUUID()
    let wsOptions: unknown
    const wsReq = frameRequest(`/api/preview/frame/${token}/api/live`, {
      upgrade: "websocket",
    })
    await proxyPreview(
      wsReq,
      new URL(wsReq.url),
      fakeServer((_req, opts) => {
        wsOptions = opts
        return true
      }),
      { language: "fr" },
    )
    expect(wsOptions).toMatchObject({
      data: {
        previewHeaders: {
          "x-open-bot-page-token": activePage,
          "x-open-bot-owner-token": activeOwner,
          "x-open-bot-language": "fr",
        },
      },
    })
  })
})

describe("the preview's own answers", () => {
  test("the preview is asked for the path exactly as it was spelled", async () => {
    const upstream = previewUpstream()
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => upstream.base
    const { token } = mintedRequest("rawpath")
    // The decoded path used to be rebuilt into a URL: `%3F` and `%23`
    // inside a segment became a query and a fragment, `%2F` a separator,
    // and the preview served another resource.
    for (const [asked, served] of [
      ["/x%3Fy=1", "/x%3Fy=1"],
      ["/x%23/x", "/x%23/x"],
      ["/files/a%2Fb", "/files/a%2Fb"],
      ["/a%252Fb", "/a%252Fb"],
      ["/app/a%2Fb?q=a%20b", "/app/a%2Fb?q=a%20b"],
    ]) {
      const req = frameRequest(`/api/preview/frame/${token}${asked}`)
      await proxyPreview(req, new URL(req.url), fakeServer())
      expect(upstream.seen.at(-1), asked).toBe(served)
    }
    // The socket's target is spelled the same way.
    let target = ""
    const socket = frameRequest(`/api/preview/frame/${token}/socket%3Fx`, {
      upgrade: "websocket",
    })
    await proxyPreview(
      socket,
      new URL(socket.url),
      fakeServer((_req, options) => {
        target = (options as { data: { target: string } }).data.target
        return true
      }),
    )
    expect(target.endsWith("/socket%3Fx")).toBe(true)
  })

  test("never carry the two headers that speak for the control plane", async () => {
    // By these the dashboard and `ob-preview relay` tell the control
    // plane's answer from the preview's: an app answering them would speak
    // for it — "Desktop asleep" in the pane, a relay failing a working
    // preview.
    const forged = {
      "x-open-bot-frame": "error",
      "x-open-bot-preview-state": "asleep",
    }
    const upstream = previewUpstream({ headers: forged })
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => upstream.base
    const { token } = mintedRequest("forged")
    for (const [rest, status] of [
      ["/", 200],
      ["/missing", 404],
    ] as const) {
      const req = frameRequest(`/api/preview/frame/${token}${rest}`)
      const res = await proxyPreview(req, new URL(req.url), fakeServer())
      expect(res?.status, rest).toBe(status)
      expect(res?.headers.get("x-open-bot-frame"), rest).toBeNull()
      expect(res?.headers.get("x-open-bot-preview-state"), rest).toBeNull()
    }
    // Its own headers otherwise still come through, and it really answered
    // with the two.
    const direct = await fetch(`${upstream.base}/missing`)
    expect(direct.headers.get("x-open-bot-frame")).toBe("error")
    const page = frameRequest(`/api/preview/frame/${token}/`)
    const res = await proxyPreview(page, new URL(page.url), fakeServer())
    expect(res?.headers.get("content-type")).toContain("text/html")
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
    const phase = async () =>
      state.asleep ? ("sleeping" as const) : ("running" as const)
    const ups = () =>
      execCalls.filter((args) => args[0] === "/usr/local/bin/ob-preview")
    return { execCalls, state, wake, phase, ups }
  }

  // The endpoint fake: the port the preview re-registers on is the live
  // fixture; the registered one answers nothing.
  async function endpoints(upstream: { base: string }) {
    const closed = `http://127.0.0.1:${await closedPort()}`
    fakes.endpoint = (_userId: string, _role: string, port: number) =>
      port === LIVE ? upstream.base : closed
  }

  // The embed's own navigation. A click in the preview is the one that
  // may wake; the frame's first load and its script reloads may not.
  const embed = () => mintedRequest("user", "ses_1", EMBED_CLICK)
  const scriptLoad = (user = "user") =>
    mintedRequest(user, "ses_1", EMBED_NAVIGATION)

  test("the embed's navigation is one thing, the person behind it another", () => {
    // Chrome 154, recorded against a sandboxed iframe like the dashboard's.
    const send = (headers: Record<string, string>, method = "GET") => [
      isEmbedNavigation(
        new Request("https://open-bot.test/", { headers, method }),
      ),
      userActivated(new Request("https://open-bot.test/", { headers, method })),
    ]
    // The frame's first load, a parent-driven reload, a script navigation
    // and a meta refresh: navigations, with nobody behind them.
    expect(send(EMBED_NAVIGATION)).toEqual([true, false])
    // A click inside the preview.
    expect(send(EMBED_CLICK)).toEqual([true, true])
    // The page's own script and fetch: cross-site, another mode.
    expect(
      send({ "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" }),
    ).toEqual([false, false])
    expect(
      send({ "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" }),
    ).toEqual([false, false])
    // A websocket upgrade carries no Fetch Metadata at all; nor does curl.
    expect(send({ upgrade: "websocket" })).toEqual([false, false])
    expect(send({})).toEqual([false, false])
    // A top-level navigation is not a load of the frame.
    expect(
      send({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }),
    ).toEqual([false, false])
    // A form the person submits is a load with them behind it; the proxy
    // still starts a desktop on a GET only.
    expect(send(EMBED_CLICK, "POST")).toEqual([true, true])
  })

  test("a frame navigation wakes a sleeping desktop, restarts its preview, and proxies", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, wake, phase, ups } = sleepingDesktop({})
    const { req, url } = embed()
    timeouts.length = 0
    const res = await proxyPreview(req, url, fakeServer(), { wake, phase })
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

  test("only the embed's navigation wakes; the rest answers asleep", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { execCalls, state, wake, phase, ups } = sleepingDesktop({})
    const cases: [string, RequestInit][] = [
      ["keep-alive HEAD", { method: "HEAD" }],
      [
        "script",
        {
          headers: {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "no-cors",
            "sec-fetch-dest": "script",
          },
        },
      ],
      [
        "fetch",
        {
          headers: {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "cors",
            "sec-fetch-dest": "empty",
          },
        },
      ],
      ["socket upgrade", { headers: { upgrade: "websocket" } }],
      ["no Fetch Metadata", {}],
      ["script or meta-refresh navigation", { headers: EMBED_NAVIGATION }],
      [
        "form POST navigation",
        { method: "POST", body: "a=b", headers: EMBED_NAVIGATION },
      ],
    ]
    timeouts.length = 0
    for (const [label, init] of cases) {
      const minted = mintPreviewToken("user", "ses_1", () => true)
      const req = frameRequest(`/api/preview/frame/${minted.token}/`, {}, init)
      const res = await proxyPreview(req, new URL(req.url), fakeServer(), {
        wake,
        phase,
      })
      expect(res?.status, label).toBe(503)
      expect(res?.headers.get("x-open-bot-preview-state"), label).toBe("asleep")
      expect(await bodyJson(res), label).toEqual({
        error:
          "the desktop is asleep; loading the preview in the dashboard wakes it",
        code: "preview_desktop_asleep",
        retryable: false,
      })
    }
    // No start, no listener-timeout lift, no relaunch: nothing moved.
    expect(state.wakes).toBe(0)
    expect(ups()).toEqual([])
    expect(timeouts).toEqual([])
    // And one registry read for the six of them: an open page asking a
    // sleeping desktop costs neither an exec nor a docker call a request.
    expect(execCalls.filter((args) => args[0] === "cat")).toHaveLength(1)
    // A click in the preview is the one that boots it.
    const { req, url } = embed()
    const res = await proxyPreview(req, url, fakeServer(), { wake, phase })
    expect(res?.status).toBe(200)
    expect(state.wakes).toBe(1)
  })

  test("a script navigation waits on a start in flight, never starts one", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    // A desktop nobody is starting: the script navigation is answered.
    const idle = sleepingDesktop({})
    const plain = scriptLoad()
    const answered = await proxyPreview(plain.req, plain.url, fakeServer(), {
      wake: idle.wake,
      phase: idle.phase,
    })
    expect(answered?.status).toBe(503)
    expect(await bodyJson(answered)).toMatchObject({
      code: "preview_desktop_asleep",
    })
    expect(idle.state.wakes).toBe(0)
    // A desktop that is booting: the same navigation waits on that boot
    // and never calls the wake — it joins the start already in flight.
    // (Another user: the "sleeping" seen above is remembered a moment.)
    const booting = sleepingDesktop({})
    const boot = (async () => {
      await Bun.sleep(30)
      booting.state.asleep = false
    })()
    const load = scriptLoad("booting")
    const res = await proxyPreview(load.req, load.url, fakeServer(), {
      wake: booting.wake,
      inflight: () => boot,
      phase: async () => "starting",
    })
    expect(res?.status).toBe(200)
    expect(booting.state.wakes).toBe(0)

    // A boot that is already over (nothing to join): told to come back,
    // never "asleep" and never a wake of its own.
    booting.state.asleep = true
    const ended = scriptLoad("joiner")
    const stale = await proxyPreview(ended.req, ended.url, fakeServer(), {
      wake: booting.wake,
      inflight: () => null,
      phase: async () => "starting",
    })
    expect(stale?.status).toBe(503)
    expect(await bodyJson(stale)).toMatchObject({ code: "preview_waking" })
    expect(stale?.headers.get("x-open-bot-preview-state")).toBe("starting")
    expect(booting.state.wakes).toBe(0)
  })

  test("a starting desktop is reported as starting, asleep never", async () => {
    const { state, wake } = sleepingDesktop({})
    // Asked twice: the second answer is remembered, and still "starting".
    const ask = () => {
      const load = scriptLoad("starter")
      return proxyPreview(load.req, load.url, fakeServer(), {
        wake,
        inflight: () => null,
        phase: async () => "starting",
      })
    }
    const first = await ask()
    expect(await bodyJson(first)).toMatchObject({ code: "preview_waking" })
    const second = await ask()
    expect(await bodyJson(second)).toMatchObject({ code: "preview_waking" })
    expect(state.wakes).toBe(0)
  })

  test("a navigation gets a page a person can read; scripts and curl get JSON", async () => {
    const { state, wake, phase } = sleepingDesktop({})
    // One user per case: a "sleeping" seen and a wake that did not finish
    // are each remembered a moment for the same user.
    const page = (user: string, headers: Record<string, string>) =>
      mintedRequest(user, "ses_1", { ...headers, ...BROWSER_ACCEPT })
    const asleep = page("user", EMBED_NAVIGATION)
    const res = await proxyPreview(asleep.req, asleep.url, fakeServer(), {
      wake,
      phase,
    })
    expect(res?.status).toBe(503)
    expect(res?.headers.get("x-open-bot-preview-state")).toBe("asleep")
    expect(res?.headers.get("content-type")).toContain("text/html")
    const html = await res?.text()
    expect(html).toContain("Desktop asleep")
    // The page offers the wake itself: a link to the frame's own address,
    // which a click loads with the person behind it.
    expect(html).toContain('href="/api/preview/frame/')
    expect(html).toContain(">Wake the desktop</a>")
    // No loop on a sleeping desktop: nothing tells the page to reload.
    expect(html).not.toContain("http-equiv")
    expect(state.wakes).toBe(0)

    // "Waking" reloads the frame by itself.
    const waitingFor = page("waiter", EMBED_CLICK)
    let finish: () => void = () => undefined
    const booting = new Promise<void>((resolve) => {
      finish = resolve
    })
    const waiting = await proxyPreview(
      waitingFor.req,
      waitingFor.url,
      fakeServer(),
      {
        wake: () => booting,
        phase: async () => "sleeping",
        wakeWaitMs: 20,
      },
    )
    expect(waiting?.headers.get("content-type")).toContain("text/html")
    expect(await waiting?.text()).toContain(
      '<meta http-equiv="refresh" content="10">',
    )
    finish()

    // A definite refusal is shown once, escaped, and never looped.
    const refusedFor = page("refused", EMBED_CLICK)
    const failed = await proxyPreview(
      refusedFor.req,
      refusedFor.url,
      fakeServer(),
      {
        wake: async () => {
          throw new HttpError(429, "<no screen capacity>", "capacity")
        },
        phase: async () => "sleeping",
      },
    )
    expect(failed?.status).toBe(503)
    const failedHtml = await failed?.text()
    expect(failedHtml).toContain("The desktop could not be started")
    expect(failedHtml).toContain("&lt;no screen capacity&gt;")
    expect(failedHtml).not.toContain("<no screen")
    expect(failedHtml).not.toContain("http-equiv")

    // Anything else that stops a start is the control plane's own text —
    // docker's names the user's container — and is not quoted.
    const crashedFor = page("crashed", EMBED_CLICK)
    const crashed = await proxyPreview(
      crashedFor.req,
      crashedFor.url,
      fakeServer(),
      {
        wake: async () => {
          throw new Error(
            "No such container: ob-oc-7f3a-user-key: startup failed",
          )
        },
        phase: async () => "sleeping",
      },
    )
    const crashedHtml = await crashed?.text()
    expect(crashedHtml).toContain("The desktop could not be started")
    expect(crashedHtml).toContain("The desktop did not come up")
    expect(crashedHtml).not.toContain("ob-oc-")

    // The unreachable-preview answer is a page too, and still names no
    // container.
    const deadFor = page("dead", EMBED_CLICK)
    fakes.endpoint = () => {
      throw new Error("No such container: ob-oc-7f3a-user-key")
    }
    const dead = await proxyPreview(deadFor.req, deadFor.url, fakeServer(), {
      wake,
      phase,
    })
    expect(dead?.status).toBe(502)
    expect(dead?.headers.get("content-type")).toContain("text/html")
    const deadHtml = await dead?.text()
    expect(deadHtml).toContain("The preview could not be reached")
    expect(deadHtml).toContain("endpoint")
    expect(deadHtml).not.toContain("ob-oc-")
  })

  test("a directory preview restarts as its root", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { wake, phase, ups } = sleepingDesktop({ registration: "dir" })
    const { req, url } = embed()
    const res = await proxyPreview(req, url, fakeServer(), { wake, phase })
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

  test("concurrent frame navigations share one wake and one restart", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, wake, phase, ups } = sleepingDesktop({})
    const server = fakeServer()
    const run = () => {
      const { req, url } = embed()
      return proxyPreview(req, url, server, { wake, phase })
    }
    const results = await Promise.all([run(), run(), run()])
    for (const res of results) expect(res?.status).toBe(200)
    expect(state.wakes).toBe(1)
    expect(state.restarts).toBe(1)
    expect(ups().length).toBe(1)
  })

  test("a running desktop is not woken again: no registration is a 404", async () => {
    const { state, wake, phase, ups } = sleepingDesktop({ registered: false })
    state.asleep = false
    const { req, url } = embed()
    const res = await proxyPreview(req, url, fakeServer(), { wake, phase })
    expect(res?.status).toBe(404)
    expect(await res?.text()).toBe("preview is not running")
    expect(state.wakes).toBe(0)
    expect(ups()).toEqual([])
  })

  test("a running desktop whose registry cannot be read answers 404, never 'asleep'", async () => {
    const { state, wake, phase } = sleepingDesktop({ registered: false })
    state.asleep = false
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer(), { wake, phase })
    expect(res?.status).toBe(404)
    expect(await res?.text()).toBe("preview is not running")
    expect(state.wakes).toBe(0)
  })

  test("a desktop that cannot be woken is a structured 503", async () => {
    const { state } = sleepingDesktop({})
    const { req, url } = embed()
    const res = await proxyPreview(req, url, fakeServer(), {
      wake: async () => {
        throw new HttpError(429, "no screen capacity", "capacity")
      },
      phase: async () => "sleeping",
    })
    expect(res?.status).toBe(503)
    expect(await bodyJson(res)).toEqual({
      error: "the desktop could not be woken for this preview",
      code: "preview_wake_failed",
      reason: "no screen capacity",
      retryable: false,
    })
    expect(state.restarts).toBe(0)

    // Only the control plane's structured refusals are quoted: any other
    // error — docker's text names the user's container — is a fixed sentence.
    const { req: other, url: otherUrl } = mintedRequest("other", "ses_1", {
      ...EMBED_CLICK,
      ...BROWSER_ACCEPT,
    })
    const raw = await proxyPreview(other, otherUrl, fakeServer(), {
      wake: async () => {
        throw new Error("No such container: ob-oc-7f3a-user-key")
      },
      phase: async () => "sleeping",
    })
    expect(raw?.headers.get("content-type")).toContain("text/html")
    const rawHtml = await raw?.text()
    expect(rawHtml).toContain("The desktop did not come up")
    expect(rawHtml).not.toContain("ob-oc-")
    const plain = mintedRequest("plain", "ses_1", EMBED_CLICK)
    const json = await proxyPreview(plain.req, plain.url, fakeServer(), {
      wake: async () => {
        throw new Error("No such container: ob-oc-7f3a-user-key")
      },
      phase: async () => "sleeping",
    })
    expect(await bodyJson(json)).toEqual({
      error: "the desktop could not be woken for this preview",
      code: "preview_wake_failed",
      reason: "The desktop did not come up",
      retryable: false,
    })
  })

  test("a failed wake is not retried inside the cooldown", async () => {
    const { state } = sleepingDesktop({})
    let wakes = 0
    const refuse = async () => {
      wakes += 1
      throw new HttpError(429, "no screen capacity", "capacity")
    }
    const load = () =>
      proxyPreview(embed().req, embed().url, fakeServer(), {
        wake: refuse,
        phase: async () => "sleeping",
      })
    for (let i = 0; i < 2; i += 1) {
      const res = await load()
      expect(res?.status).toBe(503)
      expect(await bodyJson(res)).toMatchObject({
        code: "preview_wake_failed",
        reason: "no screen capacity",
      })
    }
    expect(wakes).toBe(1)
    expect(state.restarts).toBe(0)
    // Past the window the next load tries again.
    setSystemTime(Date.now() + PREVIEW_WAKE_COOLDOWN_MS + 1)
    expect((await load())?.status).toBe(503)
    expect(wakes).toBe(2)
  })

  test("a wake that outlives its bound answers a retryable 'waking'", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, phase } = sleepingDesktop({})
    let wakes = 0
    let finish: () => void = () => undefined
    const booting = new Promise<void>((resolve) => {
      finish = resolve
    })
    const load = () =>
      proxyPreview(embed().req, embed().url, fakeServer(), {
        wake: () => {
          wakes += 1
          return booting
        },
        phase,
        wakeWaitMs: 20,
      })
    const first = await load()
    expect(first?.status).toBe(503)
    expect(first?.headers.get("retry-after")).toBe("10")
    expect(await bodyJson(first)).toEqual({
      error: "the desktop is still starting",
      code: "preview_waking",
      retryable: true,
      retryAfterSeconds: 10,
    })
    // The boot is still going: the next load neither restarts it nor
    // relaunches anything on a desktop that is not back.
    const second = await load()
    expect(await bodyJson(second)).toMatchObject({ code: "preview_waking" })
    expect(wakes).toBe(1)
    expect(state.restarts).toBe(0)
    // It finishes on its own: the next load finds the desktop up.
    state.asleep = false
    finish()
    const third = await load()
    expect(third?.status).toBe(200)
    expect(wakes).toBe(1)
  })

  test("without a wake the sleeping desktop still answers 404", async () => {
    sleepingDesktop({})
    const { req, url } = embed()
    const res = await proxyPreview(req, url, fakeServer())
    expect(res?.status).toBe(404)
    expect(await res?.text()).toBe("preview is not running")
  })

  test("a woken desktop whose registration is gone stays 404", async () => {
    const { state, wake, phase, ups } = sleepingDesktop({ registered: false })
    const { req, url } = embed()
    const res = await proxyPreview(req, url, fakeServer(), { wake, phase })
    expect(res?.status).toBe(404)
    expect(await res?.text()).toBe("preview is not running")
    expect(state.wakes).toBe(1)
    expect(ups()).toEqual([])
  })

  test("a restart that fails answers the structured 502 once, never a loop", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, wake, phase, ups } = sleepingDesktop({ restartFails: true })
    const load = () =>
      proxyPreview(embed().req, embed().url, fakeServer(), { wake, phase })
    const res = await load()
    expect(res?.status).toBe(502)
    expect(await bodyJson(res)).toMatchObject({
      code: "preview_upstream_unreachable",
      hop: "upstream_connect",
      port: DEAD,
    })
    expect(ups().length).toBe(1)
    // A preview that stays down under a desktop that is up is not
    // relaunched on every request either: once per window.
    state.asleep = false
    for (let i = 0; i < 2; i += 1) expect((await load())?.status).toBe(502)
    expect(ups().length).toBe(1)
  })

  test("a refused port while the desktop still sleeps spends no relaunch", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, ups } = sleepingDesktop({})
    // The proxy still remembers the registered port for five seconds
    // after the desktop slept: the page's first requests then reach a
    // dead port with nothing to rerun, since the registry cannot be read.
    state.asleep = false
    const exec = fakes.opencodeExec as (...args: unknown[]) => unknown
    let awakeReads = 1
    fakes.opencodeExec = (userId: string, args: string[]) => {
      if (args[0] === "cat" && awakeReads > 0) {
        awakeReads -= 1
        return exec(userId, args)
      }
      return { code: 1, stdout: "", stderr: "is not running" }
    }
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer())
    expect(res?.status).toBe(502)
    expect(await bodyJson(res)).toMatchObject({ hop: "upstream_connect" })
    expect(ups()).toEqual([])
    // The desktop is back: the first load's relaunch is still its own.
    fakes.opencodeExec = exec
    const next = mintedRequest()
    const reloaded = await proxyPreview(next.req, next.url, fakeServer())
    expect(reloaded?.status).toBe(200)
    expect(ups()).toHaveLength(1)
    expect(state.wakes).toBe(0)
  })

  test("a relaunch that served clears the window: the next sleep gets its own", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, ups } = sleepingDesktop({})
    state.asleep = false
    const first = mintedRequest()
    expect(
      (await proxyPreview(first.req, first.url, fakeServer()))?.status,
    ).toBe(200)
    expect(ups()).toHaveLength(1)
    // The port dies again at once — a server that answers one request and
    // dies is not relaunched per request.
    state.port = DEAD
    const again = () => {
      const next = mintedRequest()
      return proxyPreview(next.req, next.url, fakeServer())
    }
    expect((await again())?.status).toBe(502)
    expect(ups()).toHaveLength(1)
    // A desktop that sleeps once more with the registry left behind, a
    // moment later: that sleep gets its own relaunch.
    setSystemTime(Date.now() + PREVIEW_REVIVE_REGAP_MS + 1)
    expect((await again())?.status).toBe(200)
    expect(ups()).toHaveLength(2)
  })

  test("a preview lost with the desktop's sleep is relaunched without any wake", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    // The desktop is up (its exec answers) and the registry survived; only
    // the preview server is gone. No `wake` at all: no request woke it.
    const { state, ups } = sleepingDesktop({})
    state.asleep = false
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer())
    expect(res?.status).toBe(200)
    expect(await res?.text()).toContain("<h1>preview</h1>")
    expect(state.wakes).toBe(0)
    expect(ups()).toHaveLength(1)
  })

  test("a page's socket reconnecting after the sleep relaunches the preview first", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, ups } = sleepingDesktop({})
    state.asleep = false
    const { token } = mintedRequest()
    const upgrade = () =>
      frameRequest(
        `/api/preview/frame/${token}/`,
        {},
        {
          headers: { upgrade: "websocket" },
        },
      )
    const targets: string[] = []
    const server = fakeServer((_req, options) => {
      targets.push((options as { data: { target: string } }).data.target)
      return true
    })
    // Nothing answers on the registered port: the registration is rerun
    // once, then the upgrade goes to the port it took.
    expect(
      await proxyPreview(upgrade(), new URL(upgrade().url), server),
    ).toBeUndefined()
    expect(ups()).toHaveLength(1)
    expect(targets[0]).toContain(upstream.base.replace("http://", "ws://"))
    // A preview that answers gets no relaunch.
    const again = upgrade()
    expect(
      await proxyPreview(again, new URL(again.url), server),
    ).toBeUndefined()
    expect(ups()).toHaveLength(1)
  })

  test("only a GET may start a desktop: a POST from the same click never does", async () => {
    const { state, wake, phase } = sleepingDesktop({})
    const { token } = mintedRequest("postclick", "ses_1")
    const posted = frameRequest(`/api/preview/frame/${token}/`, EMBED_CLICK, {
      method: "POST",
    })
    const res = await proxyPreview(posted, new URL(posted.url), fakeServer(), {
      wake,
      phase,
    })
    expect(res?.status).toBe(503)
    expect(await bodyJson(res)).toMatchObject({
      code: "preview_desktop_asleep",
    })
    expect(res?.headers.get("x-open-bot-preview-state")).toBe("asleep")
    expect(state.wakes).toBe(0)
    expect(state.restarts).toBe(0)
  })

  test("a starting desktop is joined by the click itself, never woken a second time", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const booting = sleepingDesktop({})
    const boot = (async () => {
      await Bun.sleep(30)
      booting.state.asleep = false
    })()
    const click = mintedRequest("joinclick", "ses_1", EMBED_CLICK)
    timeouts.length = 0
    const res = await proxyPreview(click.req, click.url, fakeServer(), {
      wake: booting.wake,
      inflight: () => boot,
      phase: async () => "starting",
    })
    expect(res?.status).toBe(200)
    expect(await res?.text()).toContain("<h1>preview</h1>")
    expect(booting.state.wakes).toBe(0)
    // It waited: the request was allowed to outlive the listener's idle
    // timeout while somebody else's start finished.
    expect(timeouts).toContain(0)
  })

  test("a POST on a starting desktop waits on nothing", async () => {
    const booting = sleepingDesktop({})
    let asked = 0
    const { token } = mintedRequest("postboot", "ses_1")
    const posted = frameRequest(`/api/preview/frame/${token}/`, EMBED_CLICK, {
      method: "POST",
    })
    timeouts.length = 0
    const res = await proxyPreview(posted, new URL(posted.url), fakeServer(), {
      wake: booting.wake,
      inflight: () => {
        asked += 1
        return new Promise<void>(() => {})
      },
      phase: async () => "starting",
    })
    expect(asked).toBe(0)
    expect(res?.status).toBe(503)
    expect(await bodyJson(res)).toMatchObject({ code: "preview_waking" })
    expect(res?.headers.get("x-open-bot-preview-state")).toBe("starting")
    expect(timeouts).toEqual([])
    expect(booting.state.wakes).toBe(0)
  })

  test("what the waited-on start did is the answer: a failed start is named, never 'not running'", async () => {
    const booting = sleepingDesktop({})
    const join = (
      user: string,
      inflight: () => Promise<unknown>,
      headers: Record<string, string> = {},
    ) => {
      const load = mintedRequest(user, "ses_1", {
        ...EMBED_NAVIGATION,
        ...headers,
      })
      return proxyPreview(load.req, load.url, fakeServer(), {
        wake: booting.wake,
        inflight,
        phase: async () => "starting",
      })
    }
    // The start was refused: the control plane's own structured refusal
    // is quoted, as for a start this request would have made itself.
    const refused = await join("joinrefused", () =>
      Promise.reject(new HttpError(429, "no screen capacity", "capacity")),
    )
    expect(refused?.status).toBe(503)
    expect(await bodyJson(refused)).toEqual({
      error: "the desktop could not be woken for this preview",
      code: "preview_wake_failed",
      reason: "no screen capacity",
      retryable: false,
    })
    // Any other failure: a fixed sentence — docker's text names the
    // user's container.
    const raw = await join("joinraw", () =>
      Promise.reject(new Error("No such container: ob-oc-7f3a-user-key")),
    )
    const rawJson = await bodyJson(raw)
    expect(rawJson).toMatchObject({ code: "preview_wake_failed" })
    expect(rawJson.reason).toBe("The desktop did not come up")
    expect(JSON.stringify(rawJson)).not.toContain("ob-oc-")
    // A person gets the page, not the JSON.
    const page = await join(
      "joinpage",
      () =>
        Promise.reject(new HttpError(429, "no screen capacity", "capacity")),
      BROWSER_ACCEPT,
    )
    expect(page?.headers.get("content-type")).toContain("text/html")
    expect(await page?.text()).toContain("The desktop could not be started")
    expect(booting.state.wakes).toBe(0)
  })

  test("a start still going past the wait answers 'waking', retryable", async () => {
    const booting = sleepingDesktop({})
    const load = scriptLoad("joinslow")
    timeouts.length = 0
    const res = await proxyPreview(load.req, load.url, fakeServer(), {
      wake: booting.wake,
      inflight: () => new Promise<void>(() => {}),
      phase: async () => "starting",
      wakeWaitMs: 20,
    })
    expect(res?.status).toBe(503)
    expect(res?.headers.get("retry-after")).toBe("10")
    expect(res?.headers.get("x-open-bot-preview-state")).toBe("starting")
    expect(await bodyJson(res)).toEqual({
      error: "the desktop is still starting",
      code: "preview_waking",
      retryable: true,
      retryAfterSeconds: 10,
    })
    expect(timeouts).toContain(0)
    expect(booting.state.wakes).toBe(0)
  })

  test("a start that ended without this preview is 'not running' — once it is over", async () => {
    // The desktop came back, but the session's registration did not.
    const ended = sleepingDesktop({ registered: false })
    const boot = (async () => {
      ended.state.asleep = false
    })()
    const load = scriptLoad("joinended")
    const res = await proxyPreview(load.req, load.url, fakeServer(), {
      wake: ended.wake,
      inflight: () => boot,
      phase: async () => "starting",
    })
    expect(res?.status).toBe(404)
    expect(res?.headers.get(FRAME_ANSWER_HEADER)).toBe("error")
    expect(ended.state.wakes).toBe(0)
  })

  test("an exception inside the proxy is the control plane's own 500, stamped like the rest", async () => {
    const booting = sleepingDesktop({})
    const load = scriptLoad("throws")
    const quiet = console.error
    console.error = () => {}
    let res: Response | undefined
    try {
      res = await proxyPreviewFrame(load.req, load.url, fakeServer(), {
        wake: booting.wake,
        inflight: () => {
          throw new Error("boom: ob-oc-7f3a-user-key")
        },
        phase: async () => "starting",
      })
    } finally {
      console.error = quiet
    }
    expect(res?.status).toBe(500)
    expect(await bodyJson(res)).toEqual({
      error: "request failed",
      code: "internal",
    })
    expect(res?.headers.get(FRAME_ANSWER_HEADER)).toBe("error")
    expect(res?.headers.get("access-control-allow-origin")).toBe("null")
  })

  test("every answer the control plane makes itself is stamped; the preview's own never is", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    // Nothing registered, the desktop asleep, unless a case says otherwise:
    // every docker call below stays a fake.
    fakes.desktopPhase = () => "sleeping"
    fakes.desktopDeathInfo = () => ({
      running: false,
      oomKilled: false,
      exitCode: 0,
    })
    fakes.opencodeExec = () => ({
      code: 1,
      stdout: "",
      stderr: "is not running",
    })
    const run = (
      req: Request,
      options: Parameters<typeof proxyPreview>[3] = {},
      upgrade: (req: Request, options: unknown) => boolean = () => false,
    ) => proxyPreview(req, new URL(req.url), fakeServer(upgrade), options)
    const stamp = async (
      req: Request,
      options?: Parameters<typeof proxyPreview>[3],
    ) => (await run(req, options))?.headers.get(FRAME_ANSWER_HEADER) ?? null

    // Not a frame path, and a token the control plane never minted.
    expect(await stamp(frameRequest("/api/preview/frame/short/"))).toBe("error")
    expect(
      await stamp(frameRequest(`/api/preview/frame/${"u".repeat(43)}/`)),
    ).toBe("error")
    // A minted token, expired.
    const { req: stale, url: staleUrl } = mintedRequest("stampstale")
    touchPreviewToken(staleUrl.pathname.split("/")[4])
    setSystemTime(Date.now() + PREVIEW_TTL_MS + 1)
    expect((await run(stale))?.status).toBe(401)
    expect((await run(stale))?.headers.get(FRAME_ANSWER_HEADER)).toBe("error")
    setSystemTime()

    // A path that leaves the frame's origin.
    const { token: live } = mintedRequest("stamporigin")
    expect(
      await stamp(frameRequest(`/api/preview/frame/${live}//127.0.0.1:9/x`)),
    ).toBe("error")
    // A running desktop without this preview.
    const gone = sleepingDesktop({ registered: false })
    gone.state.asleep = false
    const none = mintedRequest("stampnone")
    expect((await run(none.req))?.status).toBe(404)
    expect(await stamp(none.req)).toBe("error")
    // Asleep, starting, a start that failed, a preview that cannot be
    // reached, an upgrade the server refused.
    const asleep = sleepingDesktop({})
    // The frame's own first load: it may not wake anything.
    const sleeping = mintedRequest("stampasleep", "ses_1", EMBED_NAVIGATION)
    expect(
      (
        await run(sleeping.req, {
          wake: asleep.wake,
          phase: async () => "sleeping",
        })
      )?.status,
    ).toBe(503)
    expect(
      await stamp(sleeping.req, {
        wake: asleep.wake,
        phase: async () => "sleeping",
      }),
    ).toBe("error")
    // The same answer to a person is a page — stamped alike.
    const person = mintedRequest("stampasleep", "ses_1", {
      ...EMBED_NAVIGATION,
      ...BROWSER_ACCEPT,
    })
    const paged = await run(person.req, {
      wake: asleep.wake,
      phase: async () => "sleeping",
    })
    expect(paged?.headers.get("content-type")).toContain("text/html")
    expect(paged?.headers.get(FRAME_ANSWER_HEADER)).toBe("error")
    const starting = mintedRequest("stampstarting", "ses_1", EMBED_NAVIGATION)
    expect(
      await stamp(starting.req, {
        inflight: () => null,
        phase: async () => "starting",
      }),
    ).toBe("error")
    const failed = mintedRequest("stampfailed", "ses_1", EMBED_CLICK)
    const refuse = {
      wake: async () => {
        throw new HttpError(429, "no screen capacity", "capacity")
      },
      phase: async () => "sleeping" as const,
    }
    expect(await stamp(failed.req, refuse)).toBe("error")
    const down = sleepingDesktop({ restartFails: true })
    const broken = mintedRequest("stampbroken", "ses_1", EMBED_CLICK)
    expect(
      (await run(broken.req, { wake: down.wake, phase: down.phase }))?.status,
    ).toBe(502)
    expect(
      await stamp(broken.req, { wake: down.wake, phase: down.phase }),
    ).toBe("error")
    const up = sleepingDesktop({})
    up.state.asleep = false
    up.state.port = LIVE
    const socket = frameRequest(
      `/api/preview/frame/${mintedRequest("stampsocket").token}/ws`,
      { upgrade: "websocket" },
    )
    expect((await run(socket))?.status).toBe(400)
    expect(await stamp(socket)).toBe("error")

    // The preview's own answers carry nothing: a page, its own 404, and
    // the preflight the proxy answers for it.
    const served = mintedRequest("stampserved")
    const page = await run(served.req)
    expect(page?.status).toBe(200)
    expect(page?.headers.get(FRAME_ANSWER_HEADER)).toBeNull()
    const missing = frameRequest(`/api/preview/frame/${served.token}/missing`)
    expect((await run(missing))?.status).toBe(404)
    expect((await run(missing))?.headers.get(FRAME_ANSWER_HEADER)).toBeNull()
    const preflight = frameRequest(
      `/api/preview/frame/${served.token}/`,
      {},
      { method: "OPTIONS" },
    )
    expect((await run(preflight))?.status).toBe(204)
    expect((await run(preflight))?.headers.get(FRAME_ANSWER_HEADER)).toBeNull()
  })

  test("a relaunch's window is counted from the moment it served, not from its launch", async () => {
    const upstream = previewUpstream()
    await endpoints(upstream)
    const { state, ups } = sleepingDesktop({})
    state.asleep = false
    // The relaunched server is slow to answer its first request: it
    // serves six seconds after it was launched.
    const endpoint = fakes.endpoint as (...args: unknown[]) => unknown
    let slow = true
    fakes.endpoint = (userId: string, role: string, port: number) => {
      if (slow && port === LIVE) {
        slow = false
        setSystemTime(Date.now() + 6_000)
      }
      return endpoint(userId, role, port)
    }
    const again = () => {
      const next = mintedRequest("lateserve")
      return proxyPreview(next.req, next.url, fakeServer())
    }
    const launchedAt = Date.now()
    expect((await again())?.status).toBe(200)
    expect(ups()).toHaveLength(1)
    state.port = DEAD
    // Fourteen seconds after the launch — eight after it served, two
    // before its window is back: a server that answered one request and
    // died is not relaunched for it.
    setSystemTime(launchedAt + 6_000 + PREVIEW_REVIVE_REGAP_MS - 2_000)
    expect((await again())?.status).toBe(502)
    expect(ups()).toHaveLength(1)
    // Past ten seconds after it served: the next sleep gets its own
    // relaunch. (Counted on a serving time that is a few milliseconds
    // late, with room for a slow host.)
    setSystemTime(launchedAt + 6_000 + PREVIEW_REVIVE_REGAP_MS + 2_000)
    expect((await again())?.status).toBe(200)
    expect(ups()).toHaveLength(2)
  })

  test("the endpoint hop never names the container", async () => {
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    fakes.endpoint = () => {
      throw new Error("No such container: ob-oc-7f3a-user-key")
    }
    const { req, url } = mintedRequest()
    const res = await proxyPreview(req, url, fakeServer())
    expect(res?.status).toBe(502)
    const body = await bodyJson(res)
    expect(body).toMatchObject({
      code: "preview_upstream_unreachable",
      hop: "endpoint",
      port: 4703,
    })
    expect(body.reason).toBe(
      "the desktop container address could not be resolved",
    )
    expect(JSON.stringify(body)).not.toContain("ob-oc-")
    // Any other hop keeps its own text.
    const closed = `http://127.0.0.1:${await closedPort()}`
    fakes.endpoint = () => closed
    const other = mintedRequest()
    const res2 = await proxyPreview(other.req, other.url, fakeServer())
    expect(res2?.status).toBe(502)
    const body2 = await bodyJson(res2)
    expect(body2).toMatchObject({ hop: "upstream_connect" })
    expect(String(body2.reason).length).toBeGreaterThan(0)
    expect(body2.reason).not.toBe(
      "the desktop container address could not be resolved",
    )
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
      () => true,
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
      () => true,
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
      () => true,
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
      () => true,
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

  test("a sleeping desktop answers the frame HEAD 'asleep'; only a click in the preview wakes", async () => {
    armHttpFakes()
    const minted = await mint("token-alice@example.com", "ses_a")
    const { frameUrl } = (await minted.json()) as { frameUrl: string }
    // A wake always ends on the desktop's idle clock, so "nothing moved"
    // is read here, on the database — the one seam this file owns end to
    // end, whatever module binding the docker functions hold when the
    // whole suite runs.
    const touched: string[] = []
    const touch = httpDb.touchDesktop.bind(httpDb)
    httpDb.touchDesktop = (id: string) => {
      touched.push(id)
      return touch(id)
    }
    try {
      fakes.desktopPhase = () => "sleeping"
      fakes.startDesktop = () => {}
      fakes.opencodeExec = () => ({
        code: 1,
        stdout: "",
        stderr: "is not running",
      })
      // The dashboard's keep-alive and the page's own requests: typed
      // "asleep", and no wake behind them.
      const head = await fetch(`${httpBase}${frameUrl}`, { method: "HEAD" })
      expect(head.status).toBe(503)
      expect(head.headers.get("x-open-bot-preview-state")).toBe("asleep")
      const page = await fetch(`${httpBase}${frameUrl}`, {
        headers: { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" },
      })
      expect(await bodyJson(page)).toMatchObject({
        code: "preview_desktop_asleep",
      })
      // The frame's own reload (a script, a meta refresh) is one more
      // request with nobody behind it.
      const reload = await fetch(`${httpBase}${frameUrl}`, {
        headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
      })
      expect(await bodyJson(reload)).toMatchObject({
        code: "preview_desktop_asleep",
      })
      expect(touched).toEqual([])
      // A click in the preview is let through to the wake: it is the one
      // request not answered "asleep". (What the wake then does is the
      // unit tests' injected `wake`; the docker bindings behind the real
      // one belong to whichever test file loaded first.)
      const click = await fetch(`${httpBase}${frameUrl}`, {
        headers: {
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "iframe",
          "sec-fetch-user": "?1",
        },
      })
      expect(click.status).toBe(404)
      expect(await click.text()).toBe("preview is not running")
      expect(touched.length).toBeLessThanOrEqual(1)
    } finally {
      httpDb.touchDesktop = touch
    }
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
test("nested plugin frames keep sibling API and asset URLs under the tool", () => {
  const prefix = "/api/pages/_frame/fixture"
  const url = `https://example.org${prefix}/tools/demo/ui`
  const html = rewritePreviewHtml(
    '<head></head><img src="/logo">',
    prefix,
    true,
    "",
    true,
  )
  const base = new URL(html.match(/<base href="([^"]+)"/)?.[1] ?? url, url)
  expect(new URL("api", base).pathname).toBe(`${prefix}/tools/demo/api`)
  expect(html).toContain(`src="${prefix}/logo"`)
})

describe("preview grant and request lifetime", () => {
  async function dashboardFrame() {
    armHttpFakes()
    const login = await fetch(`${httpBase}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: alice.email,
        password: "correct horse battery",
      }),
    })
    const cookie = login.headers.get("set-cookie")?.split(";")[0]
    expect(cookie).toBeTruthy()
    const response = await mint(null, "ses_a", cookie)
    const { frameUrl } = (await response.json()) as { frameUrl: string }
    return { cookie, frameUrl }
  }

  test("dashboard logout retires its frame without retiring another login or the desktop relay", async () => {
    const first = await dashboardFrame()
    const second = await dashboardFrame()
    const relay = (await (
      await mint("token-alice@example.com", "ses_a")
    ).json()) as { frameUrl: string }
    const read = (frame: { frameUrl: string }) =>
      fetch(httpBase + frame.frameUrl)
    expect((await read(first)).status).toBe(200)
    const logout = await fetch(`${httpBase}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: first.cookie ?? "" },
    })
    expect(logout.status).toBe(200)
    const expired = await read(first)
    expect(expired.status).toBe(401)
    expect(expired.headers.get(FRAME_ANSWER_HEADER)).toBe("error")
    expect((await read(second)).status).toBe(200)
    expect((await read(relay)).status).toBe(200)
  })

  test("a desktop change while minting cannot hand out a live frame", async () => {
    armHttpFakes()
    const tokens = httpDb.desktop(alice.id)
    if (!tokens) throw Error("desktop missing")
    fakes.opencodeExec = () => {
      httpDb.rotateDesktopTokens(alice.id, {
        llmToken: "replacement",
        opencodePassword: tokens.opencodePassword,
        vikingKey: tokens.vikingKey,
      })
      return { code: 0, stdout: REGISTRY_ENTRY, stderr: "" }
    }
    try {
      expect((await mint("token-alice@example.com", "ses_a")).status).toBe(401)
      expect(previewGrantCount()).toBe(0)
    } finally {
      httpDb.rotateDesktopTokens(alice.id, {
        llmToken: tokens.llmToken,
        opencodePassword: tokens.opencodePassword,
        vikingKey: tokens.vikingKey,
      })
    }
  })

  test("a delayed response cannot deliver after account disablement, or revive its frame later", async () => {
    armHttpFakes()
    const { frameUrl } = (await (
      await mint("token-alice@example.com", "ses_a")
    ).json()) as { frameUrl: string }
    const remote = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        httpDb.setDisabled(alice.id, true)
        return new Response("stale")
      },
    })
    servers.push(remote)
    fakes.endpoint = () => remote.url.origin
    try {
      const response = await fetch(httpBase + frameUrl)
      expect(response.status).toBe(401)
      expect(await response.text()).toBe("preview expired")
    } finally {
      httpDb.setDisabled(alice.id, false)
    }
    expect((await fetch(httpBase + frameUrl)).status).toBe(401)
  })

  test("a stream drops data after revocation and releases its upstream", async () => {
    armHttpFakes()
    const { frameUrl } = (await (
      await mint("token-alice@example.com", "ses_a")
    ).json()) as { frameUrl: string }
    let send = (_value: string) => {}
    const remote = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            start(controller) {
              send = (value) =>
                controller.enqueue(new TextEncoder().encode(value))
              send("first")
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    servers.push(remote)
    fakes.endpoint = () => remote.url.origin
    const req = frameRequest(frameUrl)
    const response = await proxyPreview(req, new URL(req.url), fakeServer())
    const reader = response?.body?.getReader()
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe(
      "first",
    )
    httpDb.setDisabled(alice.id, true)
    try {
      send("after")
      expect((await reader?.read())?.done).toBe(true)
    } finally {
      httpDb.setDisabled(alice.id, false)
      await reader?.cancel()
    }
  })

  test("revocation releases idle HTML and CSS rewrites before delivery", async () => {
    let active = true
    const ready = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const types = ["text/html", "text/css"]
    let started = 0
    let aborted = 0
    const remote = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        req.signal.addEventListener("abort", () => {
          if (++aborted === types.length) stopped.resolve()
        })
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("first bytes"))
            if (++started === types.length) ready.resolve()
          },
        }), { headers: { "content-type": new URL(req.url).pathname.slice(1) } })
      },
    })
    servers.push(remote)
    fakes.endpoint = () => remote.url.origin
    fakes.opencodeExec = () => ({ code: 0, stdout: REGISTRY_ENTRY, stderr: "" })
    const { frameUrl } = mintPreviewToken("user", "ses_1", () => active)
    const loading = types.map((type) => {
      const req = frameRequest(frameUrl + type)
      return proxyPreview(req, new URL(req.url), fakeServer())
    })
    await ready.promise
    await Bun.sleep(50)
    active = false
    await stopped.promise
    const results = await Promise.all(loading)
    expect(results.map((res) => res?.status)).toEqual([401, 401])
    expect(previewGrantCount()).toBe(0)
  })

  test("WebSocket activity cannot extend a disabled account's frame", async () => {
    armHttpFakes()
    const { frameUrl } = (await (
      await mint("token-alice@example.com", "ses_a")
    ).json()) as { frameUrl: string }
    const req = frameRequest(frameUrl, { upgrade: "websocket" })
    let activity: (() => unknown) | undefined
    await proxyPreview(req, new URL(req.url), {
      upgrade(_req, options) {
        activity = options.data.onActivity
        return true
      },
    })
    expect(activity?.()).toBe(true)
    httpDb.setDisabled(alice.id, true)
    try {
      expect(activity?.()).toBe(false)
    } finally {
      httpDb.setDisabled(alice.id, false)
    }
  })

  test("an interrupted POST never launches a restart or submits again", async () => {
    const port = await closedPort()
    const methods: string[] = []
    fakes.endpoint = () => `http://127.0.0.1:${port}`
    fakes.opencodeExec = (_id, args) => {
      methods.push(args[0])
      return { code: 0, stdout: REGISTRY_ENTRY, stderr: "" }
    }
    const { url } = mintedRequest()
    const response = await proxyPreview(
      new Request(url, { method: "POST" }),
      url,
      fakeServer(),
    )
    expect(response?.status).toBe(502)
    expect(methods).toEqual(["cat"])
  })

  test("aborting a caller cancels a pending fetch without reviving its upstream", async () => {
    const stop = new AbortController()
    let restarts = 0
    let abandoned = false
    const remote = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        stop.abort()
        await Promise.race([
          Bun.sleep(250),
          new Promise<void>((done) =>
            req.signal.addEventListener("abort", () => {
              abandoned = true
              done()
            }),
          ),
        ])
        return new Response("late")
      },
    })
    servers.push(remote)
    fakes.endpoint = () => remote.url.origin
    fakes.opencodeExec = (_id, args) => {
      if (args[0] !== "cat") restarts++
      return { code: 0, stdout: REGISTRY_ENTRY, stderr: "" }
    }
    const { url } = mintedRequest()
    const response = await proxyPreview(
      new Request(url, { signal: stop.signal }),
      url,
      fakeServer(),
    )
    expect(response?.status).toBe(499)
    await Bun.sleep(30)
    expect(abandoned).toBe(true)
    expect(restarts).toBe(0)
  })

  test("one concurrent page load shares a cold registry read", async () => {
    const { url } = mintedRequest()
    let reads = 0
    fakes.opencodeExec = async () => {
      reads++
      await Bun.sleep(10)
      return { code: 0, stdout: REGISTRY_ENTRY, stderr: "" }
    }
    fakes.endpoint = () => upstream.base
    const responses = await Promise.all(
      Array.from({ length: 24 }, () =>
        proxyPreview(new Request(url), url, fakeServer()),
      ),
    )
    expect(responses.every((res) => res?.ok)).toBe(true)
    expect(reads).toBe(1)
  })
})
