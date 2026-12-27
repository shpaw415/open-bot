import { describe, expect, mock, setSystemTime, test } from "bun:test"
import vm from "node:vm"
import type { InstalledPlugin, User } from "@open-bot/db"
import { DesktopLease } from "./desktop-lease"
import * as dockerModule from "./docker"
import { HttpError, httpErrorResponse } from "./http-error"
import {
  basePluginPagePort,
  clearPluginPageState,
  ensurePluginPageServer,
  isPageCheckoutPath,
  mintPageEmbedTicket,
  mintPageFrameToken,
  PAGE_PORT_MAX,
  PAGE_PORT_MIN,
  pageCheckoutEntry,
  pageServerCommand,
  pageStateFor,
  pageUiEnv,
  parsePluginPagePath,
  pendingPluginPageRestartsCount,
  pluginPageBin,
  pluginPageJson,
  pluginPagePath,
  pluginPageRuntime,
  proxyPluginPage,
  proxyPluginPageFrame,
  redeemPluginPageEmbed,
  removePluginPageLog,
  resetPageEmbedStateForTest,
  schedulePluginPageRestart,
  stopPluginPageServer,
  strippedHeaders,
  sweepIdlePluginPageServers,
  touchPageFrameToken,
  touchPluginPageActivity,
  uiBuildId,
} from "./plugin-pages"
import {
  FRAME_STORAGE_SHIM,
  rewritePreviewCss,
  rewritePreviewHtml,
} from "./preview"
import * as shellModule from "./shell"

const shCalls: string[][] = []
type ShResult = { code: number; stdout: string; stderr: string }
// A real desktop answers the liveness script (pagePidScript) with a word of
// its own; every other exec answers nothing unless a test says otherwise.
const quietResponder: (args: string[]) => ShResult = (args) =>
  String(args.at(-1)).startsWith("pid=$(cat ")
    ? { code: 0, stdout: "alive\n", stderr: "" }
    : { code: 0, stdout: "", stderr: "" }
let shResponder: (args: string[]) => ShResult = quietResponder
let phase = "running"
let wakeDesktopCalls = 0
mock.module("./shell", () => ({
  ...shellModule,
  sh: async (args: string[]) => {
    shCalls.push(args)
    return shResponder(args)
  },
}))
mock.module("./docker", () => ({
  ...dockerModule,
  desktopPhase: async () => phase,
  endpoint: async () => "http://opencode:4096",
}))
mock.module("./desktop-wake", () => ({
  wakeDesktop: async () => {
    wakeDesktopCalls += 1
    phase = "running"
    return true
  },
}))

describe("plugin pages", () => {
  test("parses proxy paths", () => {
    expect(parsePluginPagePath("/api/pages/stock-pro/")).toEqual({
      pluginId: "stock-pro",
      rest: "/",
    })
    expect(parsePluginPagePath("/api/pages/stock-pro/api/items?x=1")).toEqual({
      pluginId: "stock-pro",
      rest: "/api/items?x=1",
    })
    expect(parsePluginPagePath("/api/pages/stock-pro")).toEqual({
      pluginId: "stock-pro",
      rest: "/",
    })
    expect(parsePluginPagePath("/api/pages/")).toBeNull()
    expect(parsePluginPagePath("/api/pages/Stock-Pro/")).toBeNull()
    expect(parsePluginPagePath("/api/pages/a/../etc")).toBeNull()
    expect(parsePluginPagePath("/api/pages/a/\\etc")).toBeNull()
    expect(parsePluginPagePath("/api/pages/%2e%2e/x")).toBeNull()
    expect(
      parsePluginPagePath("/api/pages/stock-pro//evil.example/x"),
    ).toBeNull()
    expect(parsePluginPagePath("/api/pages/stock-pro/%252e%252e/x")).toBeNull()
    expect(
      parsePluginPagePath("/api/pages/stock-pro/%2f%2fevil.example"),
    ).toBeNull()
  })

  test("ports stay inside the page range and are deterministic", () => {
    for (const id of ["stock-pro", "a", "zzzzzz-plugin-name-long"]) {
      const port = basePluginPagePort(id)
      expect(port).toBeGreaterThanOrEqual(PAGE_PORT_MIN)
      expect(port).toBeLessThanOrEqual(PAGE_PORT_MAX)
      expect(basePluginPagePort(id)).toBe(port)
    }
  })

  test("paths follow the desktop tool conventions", () => {
    expect(pluginPageBin("stock-pro", "server.js")).toBe(
      "/usr/local/bin/ob-plugin-stock-pro-server.js",
    )
    expect(pluginPagePath("stock-pro")).toBe(
      "/home/agent/.open-bot/pages/stock-pro",
    )
  })

  test("checkout entry resolves only for safe local installs", () => {
    const manifest = {
      files: [{ name: "server.ts", source: "server/server.ts" }],
      dashboard: { pages: { entry: "server.ts" } },
    } as never
    expect(
      pageCheckoutEntry(
        { source: "local", localPath: "/home/agent/plugins-create/stock-pro" },
        manifest,
        "server.ts",
      ),
    ).toBe("/home/agent/plugins-create/stock-pro/server/server.ts")
    expect(
      pageCheckoutEntry(
        { source: "marketplace", localPath: null },
        manifest,
        "server.ts",
      ),
    ).toBeNull()
    expect(
      pageCheckoutEntry(
        { source: "local", localPath: "/tmp/it's" },
        manifest,
        "server.ts",
      ),
    ).toBeNull()
    expect(
      pageCheckoutEntry({ source: "local", localPath: null }, manifest, "x"),
    ).toBeNull()
  })

  test("checkout entry falls back to <localPath>/<entry> outside files[]", () => {
    const manifest = {
      dashboard: { pages: { entry: "server.ts" } },
    } as never
    expect(
      pageCheckoutEntry(
        { source: "local", localPath: "/home/agent/plugins-create/stock-pro" },
        manifest,
        "server.ts",
      ),
    ).toBe("/home/agent/plugins-create/stock-pro/server.ts")
    // A relative localPath would make `test -f <path>` parse the operand as
    // an operator (dash builtin has no `--`); the caller drops those.
    expect(
      isPageCheckoutPath(
        pageCheckoutEntry(
          { source: "local", localPath: "relative/checkout" },
          manifest,
          "server.ts",
        ),
      ),
    ).toBe(false)
    expect(isPageCheckoutPath(null)).toBe(false)
    expect(
      isPageCheckoutPath("/home/agent/plugins-create/stock-pro/server.ts"),
    ).toBe(true)
  })

  test("spawn command records pid, token, port, and the exact command line", () => {
    const base = {
      pidFile: "/home/agent/.open-bot/pages/stock-pro",
      token: "t0k3n",
      ownerToken: "0wn3r",
      port: 4742,
      bin: "/usr/local/bin/ob-plugin-stock-pro-server.ts",
    }
    const frozen = pageServerCommand(base)
    expect(frozen).toContain(
      "echo $$ > '/home/agent/.open-bot/pages/stock-pro.pid'",
    )
    expect(frozen).toContain(".token'")
    expect(frozen).toContain(
      "printf '%s' '0wn3r' > '/home/agent/.open-bot/pages/stock-pro.owner-token'",
    )
    expect(frozen).toContain(".port'")
    // The stop path pkills this exact argv, so a spawn whose successor died
    // on EADDRINUSE can still be found and killed.
    expect(frozen).toContain(
      "printf '%s' 'bun --install=disable run /usr/local/bin/ob-plugin-stock-pro-server.ts' > '/home/agent/.open-bot/pages/stock-pro.cmd'",
    )
    expect(frozen).toContain(
      "exec bun --install=disable run '/usr/local/bin/ob-plugin-stock-pro-server.ts' >> '/home/agent/.open-bot/pages/stock-pro.log' 2>&1",
    )
    expect(frozen).toContain("umask 077")
    // exec replaces the shell, so anything chained after && never runs —
    // the log redirect must ride the exec'd command or boot errors vanish.
    expect(frozen).not.toMatch(/exec bun .*run '[^']*' && >/)
    const hot = pageServerCommand({
      ...base,
      checkoutEntry: "/checkout/server.ts",
    })
    expect(hot).toContain(
      "exec bun --install=disable --hot run '/checkout/server.ts' >> '/home/agent/.open-bot/pages/stock-pro.log' 2>&1",
    )
    expect(hot).toContain("'bun --install=disable --hot run /checkout/server.ts'")
    expect(hot).not.toContain("ob-plugin-stock-pro-server.ts'")
    const hardened = pageServerCommand({ ...base, hardened: true })
    expect(hardened).toContain("--config=/opt/open-bot/empty-bunfig.toml")
    expect(hardened).toContain(
      "--tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json",
    )
  })

  test("bundled UI env only rides frozen installs that declare a ui entry", () => {
    const withUi = {
      dashboard: { pages: { entry: "server.ts", ui: "server/index.html" } },
    } as never
    const withoutUi = {
      dashboard: { pages: { entry: "server.ts" } },
    } as never
    expect(pageUiEnv("stock-pro", withUi, null)).toEqual([
      "-e",
      "OPEN_BOT_PAGE_UI=/usr/local/bin/ob-plugin-stock-pro-ui.html",
    ])
    // Local checkouts import the HTML live — no built copy, no env.
    expect(
      pageUiEnv("stock-pro", withUi, "/checkout/server/server.ts"),
    ).toEqual([])
    expect(pageUiEnv("stock-pro", withoutUi, null)).toEqual([])
  })

  test("frozen starts pass the bundled UI path through the environment", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: {
          dashboard: {
            pages: { entry: "server.ts", ui: "server/index.html" },
          },
        },
      } as unknown as InstalledPlugin
      await ensurePluginPageServer("u1", row)
      const spawn = shCalls.find((args) => args.includes("-d"))
      expect(spawn).toContain(
        "OPEN_BOT_PAGE_UI=/usr/local/bin/ob-plugin-stock-pro-ui.html",
      )
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("scheduled restarts coalesce per user+plugin and are clearable", () => {
    clearPluginPageState()
    const row = (id: string) =>
      ({ pluginId: id, enabled: true }) as unknown as InstalledPlugin
    // Same user+plugin twice collapses into one pending restart.
    schedulePluginPageRestart({} as never, "u1", row("stock-pro"))
    schedulePluginPageRestart({} as never, "u1", row("stock-pro"))
    schedulePluginPageRestart({} as never, "u1", row("weather-pro"))
    schedulePluginPageRestart({} as never, "u2", row("stock-pro"))
    expect(pendingPluginPageRestartsCount()).toBe(3)
    clearPluginPageState()
    expect(pendingPluginPageRestartsCount()).toBe(0)
  })

  test("start redirects server output into the page log file", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const port = await ensurePluginPageServer("u1", row)
      expect(port).toBeGreaterThanOrEqual(PAGE_PORT_MIN)
      const spawn = shCalls.find((args) => args.includes("-d"))
      expect(spawn).toBeDefined()
      expect(spawn).toContain("NODE_ENV=production")
      const script = spawn?.at(-1) ?? ""
      expect(script).toContain(".log' 2>&1")
      expect(script).toContain("echo $$ >")
      // The resolved port lands in a file so the agent can find it later.
      expect(script).toContain(".port'")
      expect(script).toContain(`printf '%s' '${port}'`)
      // Marketplace installs (no source/localPath) run the frozen bin.
      expect(script).toContain(
        "exec bun --install=disable run '/usr/local/bin/ob-plugin-stock-pro-server.ts'",
      )
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("local installs hot-run the checkout entry", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        source: "local",
        localPath: "/home/agent/plugins-create/stock-pro",
        manifest: {
          files: [{ name: "server.ts", source: "server/server.ts" }],
          dashboard: { pages: { entry: "server.ts" } },
        },
      } as unknown as InstalledPlugin
      await ensurePluginPageServer("u1", row)
      const script = shCalls.find((args) => args.includes("-d"))?.at(-1) ?? ""
      expect(script).toContain(
        "exec bun --install=disable --hot run '/home/agent/plugins-create/stock-pro/server/server.ts'",
      )
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("concurrent starts share one spawn instead of racing EADDRINUSE", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const [a, b] = await Promise.all([
        ensurePluginPageServer("u1", row),
        ensurePluginPageServer("u1", row),
      ])
      expect(a).toBe(b)
      expect(shCalls.filter((args) => args.includes("-d")).length).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("stop kills the pid, pkills the recorded command line, and cleans up", async () => {
    shCalls.length = 0
    await stopPluginPageServer("u1", "stock-pro")
    const script = shCalls.at(-1)?.at(-1) ?? ""
    expect(script).toContain("kill -9")
    expect(script).toContain("kill -0")
    expect(script).toContain("pkill -TERM -x -f")
    expect(script).toContain("pkill -KILL -x -f")
    expect(script).toContain(".cmd'")
    expect(script).toContain("rm -f")
    expect(script).toContain(".pid'")
    expect(script).toContain(".token'")
    expect(script).toContain(".port'")
  })

  test("runtime names the loopback bind when only the desktop can reach the server", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    // Network probe (control container → container IP) fails…
    globalThis.fetch = (async () => {
      throw new Error("connection refused")
    }) as unknown as typeof fetch
    // …while the in-container probe answers.
    shResponder = (args) => {
      const cmd = String(args.at(-1))
      if (cmd.includes(".port'"))
        return { code: 0, stdout: "4740\n", stderr: "" }
      if (cmd.includes(".pid'")) return { code: 0, stdout: "123\n", stderr: "" }
      if (cmd.includes("curl")) return { code: 0, stdout: "", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }
    try {
      const runtime = await pluginPageRuntime("u1", "loop-pro")
      expect(runtime.running).toBe(false)
      expect(runtime.port).toBe(4740)
      expect(runtime.pid).toBe(123)
      expect(runtime.note).toContain("loopback")
      expect(runtime.note).toContain("hostname")
      const probe = shCalls.find((args) => String(args.at(-1)).includes("curl"))
      expect(probe?.at(-1)).toContain("127.0.0.1:4740/healthz")
    } finally {
      globalThis.fetch = originalFetch
      shResponder = quietResponder
      clearPluginPageState()
    }
  })

  test("runtime stays quiet when the server is dead everywhere", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      throw new Error("connection refused")
    }) as unknown as typeof fetch
    shResponder = (args) => {
      const cmd = String(args.at(-1))
      if (cmd.includes(".port'"))
        return { code: 0, stdout: "4740\n", stderr: "" }
      if (cmd.includes(".pid'")) return { code: 0, stdout: "123\n", stderr: "" }
      if (cmd.includes("curl")) return { code: 7, stdout: "", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }
    try {
      const runtime = await pluginPageRuntime("u1", "dead-pro")
      expect(runtime.running).toBe(false)
      expect(runtime.port).toBe(4740)
      expect(runtime.note).toBeUndefined()
    } finally {
      globalThis.fetch = originalFetch
      shResponder = quietResponder
      clearPluginPageState()
    }
  })

  test("frame html carries the storage shim ahead of page scripts", () => {
    const page =
      `<!doctype html><html><head><title>T</title></head>` +
      `<body><script>const v = localStorage.getItem("k")</script></body></html>`
    const framed = rewritePreviewHtml(page, "/api/pages/_frame/tok", true)
    expect(framed).toContain(FRAME_STORAGE_SHIM)
    expect(framed.indexOf("Object.defineProperty")).toBeLessThan(
      framed.indexOf("localStorage.getItem"),
    )
    expect(framed).toContain(`<base href="/api/pages/_frame/tok/">`)
    // Direct proxy responses stay byte-faithful (session-credentialed origin).
    expect(rewritePreviewHtml(page, "/api/pages/stock-pro")).not.toContain(
      "Object.defineProperty",
    )
    // Headless documents still get the shim first.
    const bare = rewritePreviewHtml("<p>hi</p>", "/api/pages/_frame/tok", true)
    expect(bare.startsWith(`<script data-cfasync="false">`)).toBe(true)
    expect(bare).toContain("<base")
    // A page with its own <base> keeps it (root-relative href rewritten to the
    // frame prefix) and still gets the shim on top.
    const owned = rewritePreviewHtml(
      `<html><head><base href="/x/"></head></html>`,
      "/api/pages/_frame/tok",
      true,
    )
    expect(owned.startsWith(`<script data-cfasync="false">`)).toBe(true)
    expect(owned).toContain(`<base href="/api/pages/_frame/tok/x/">`)
  })

  test("rewrite covers the sub-resource forms that <base> cannot fix", () => {
    const prefix = "/api/pages/stock-pro"
    // Media attributes beyond href/src.
    const media = rewritePreviewHtml(
      `<html><head></head><body>` +
        `<img srcset="/hero.png 1x, hero@2x.png 2x" poster="/cover.jpg">` +
        `</body></html>`,
      prefix,
    )
    expect(media).toContain(`srcset="${prefix}/hero.png 1x, hero@2x.png 2x"`)
    expect(media).toContain(`poster="${prefix}/cover.jpg"`)
    // Inline <style> blocks are HTML content — the CSS rewrite must reach
    // into them or every url(/…) 404s silently behind the proxy.
    const styled = rewritePreviewHtml(
      `<html><head><style>body{background:url(/bg.png)} a{color:red}</style></head></html>`,
      prefix,
    )
    expect(styled).toContain(`url(${prefix}/bg.png)`)
    expect(styled).toContain("a{color:red}")
    // @import in served CSS resolves against the stylesheet's own URL, so
    // the document <base> never applies.
    const css = rewritePreviewCss(
      `@import "/theme.css";\np{color:blue}`,
      prefix,
    )
    expect(css).toContain(`@import "${prefix}/theme.css"`)
    // Protocol-relative and external references stay untouched.
    const external = rewritePreviewHtml(
      `<img src="//cdn.example/x.png" srcset="https://cdn.example/y.png 2x">`,
      prefix,
    )
    expect(external).toContain(`src="//cdn.example/x.png"`)
    expect(external).toContain(`srcset="https://cdn.example/y.png 2x"`)
  })

  test("frame proxy injects the shim, direct proxy does not", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    const html = async () =>
      new Response(
        `<!doctype html><html><head><title>S</title></head>` +
          `<body><h1>S</h1></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith("/healthz")
        ? new Response("ok")
        : await html()) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const db = {
        installedPlugin: (_userId: string, pluginId: string) =>
          pluginId === "stock-pro" ? row : null,
        getSetting: () => null,
      } as never
      const hub = { emit() {} } as never
      const server = { upgrade: () => false } as never
      const token = mintPageFrameToken("u1", "stock-pro").token

      const framed = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/`, {
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/`),
        db,
        hub,
        server,
      )
      expect(framed?.status).toBe(200)
      // Credentialed CORS: echo the opaque origin, never "*", so edge SSO
      // cookies ride the frame page's fetches.
      expect(framed?.headers.get("access-control-allow-origin")).toBe("null")
      expect(framed?.headers.get("access-control-allow-credentials")).toBe(
        "true",
      )
      // The shell-build stamp: an open app tab compares it on its keep-alive
      // HEAD and reloads itself once when a newer web deploy landed.
      expect(framed?.headers.get("x-open-bot-build")).toBeTruthy()
      expect(framed?.headers.get("x-open-bot-build")).toBe(uiBuildId())
      const framedBody = await framed?.text()
      expect(framedBody).toContain(FRAME_STORAGE_SHIM)
      expect(framedBody).toContain('credentials="include"')
      expect(framedBody).toContain("withCredentials=true")
      expect(framedBody).toContain(`<base href="/api/pages/_frame/${token}/">`)

      // Even auth failures carry CORS so a dead frame token shows up as a
      // 401 in the page instead of an opaque CORS error.
      const dead = "A".repeat(43)
      const denied = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${dead}/api/items`, {
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${dead}/api/items`),
        db,
        hub,
        server,
      )
      expect(denied?.status).toBe(401)
      expect(denied?.headers.get("access-control-allow-origin")).toBe("null")
      expect(denied?.headers.get("access-control-allow-credentials")).toBe(
        "true",
      )

      const direct = await proxyPluginPage(
        new Request("http://x/api/pages/stock-pro/"),
        new URL("http://x/api/pages/stock-pro/"),
        db,
        { id: "u1" } as unknown as User,
        hub,
        server,
      )
      expect(direct?.status).toBe(200)
      expect(await direct?.text()).not.toContain("Object.defineProperty")

      // Direct session-cookie /api/pages/<id>/* strips upstream wildcard CORS
      // and Set-Cookie so it never leaks CORS headers onto cookie-auth routes.
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/healthz")) return new Response("ok")
        return Response.json(
          { pong: 1 },
          {
            headers: {
              "access-control-allow-origin": "*",
              "access-control-allow-methods": "GET, OPTIONS",
              "set-cookie": "evil=1; Path=/",
            },
          },
        )
      }) as unknown as typeof fetch
      const directApi = await proxyPluginPage(
        new Request("http://x/api/pages/stock-pro/api/ping"),
        new URL("http://x/api/pages/stock-pro/api/ping"),
        db,
        { id: "u1" } as unknown as User,
        hub,
        server,
      )
      expect(directApi?.status).toBe(200)
      expect(directApi?.headers.get("access-control-allow-origin")).toBeNull()
      expect(directApi?.headers.get("access-control-allow-methods")).toBeNull()
      expect(directApi?.headers.get("set-cookie")).toBeNull()

      // OPTIONS preflight answers 204 with frame CORS and sanitized headers.
      const preflight = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/api/ping`, {
          method: "OPTIONS",
          headers: {
            origin: "null",
            "access-control-request-headers":
              "content-type, x-open-bot-page-token, x-open-bot-thread",
          },
        }),
        new URL(`http://x/api/pages/_frame/${token}/api/ping`),
        db,
        hub,
        server,
      )
      expect(preflight?.status).toBe(204)
      expect(preflight?.headers.get("access-control-allow-origin")).toBe("null")
      expect(preflight?.headers.get("access-control-allow-headers")).toBe(
        "content-type, x-open-bot-thread",
      )

      // HEAD redirect rewrites Location into the frame prefix and cancels body.
      let headCanceled = false
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/healthz")) return new Response("ok")
        const body = new ReadableStream({
          cancel() {
            headCanceled = true
          },
        })
        return new Response(body, {
          status: 302,
          headers: { location: "/login" },
        })
      }) as unknown as typeof fetch
      const headRedirect = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/`, {
          method: "HEAD",
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/`),
        db,
        hub,
        server,
      )
      expect(headRedirect?.status).toBe(302)
      expect(headRedirect?.headers.get("location")).toBe(
        `/api/pages/_frame/${token}/login`,
      )
      expect(headRedirect?.headers.get("access-control-allow-origin")).toBe(
        "null",
      )
      expect(headCanceled).toBe(true)

      // Upstream connection failure still answers with frame CORS headers so
      // the opaque iframe receives a readable 502 instead of a CORS failure.
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/healthz")) return new Response("ok")
        throw new Error("ECONNRESET")
      }) as unknown as typeof fetch
      const dropped = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/api/ping`, {
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/api/ping`),
        db,
        hub,
        server,
      )
      expect(dropped?.status).toBe(502)
      expect(dropped?.headers.get("access-control-allow-origin")).toBe("null")
      expect(dropped?.headers.get("access-control-allow-credentials")).toBe(
        "true",
      )

      // Upstream header timeout aborts cleanly and returns a CORS-wrapped 504.
      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        if (String(input).endsWith("/healthz")) return new Response("ok")
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          )
        })
      }) as unknown as typeof fetch
      const timedOut = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/api/ping`, {
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/api/ping`),
        db,
        hub,
        server,
        { upstreamHeaderTimeoutMs: 25 },
      )
      expect(timedOut?.status).toBe(504)
      expect(timedOut?.headers.get("access-control-allow-origin")).toBe("null")

      // Mid-body HTML stream failure returns CORS 502 instead of throwing.
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/healthz")) return new Response("ok")
        const broken = new ReadableStream({
          pull(controller) {
            controller.error(new Error("stream reset"))
          },
        })
        return new Response(broken, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      }) as unknown as typeof fetch
      const midStreamFail = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/`, {
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/`),
        db,
        hub,
        server,
      )
      expect(midStreamFail?.status).toBe(502)
      expect(midStreamFail?.headers.get("access-control-allow-origin")).toBe(
        "null",
      )

      // Pre-fetch throws (e.g. DB / endpoint failure) still return frame CORS.
      const throwingDb = {
        installedPlugin: () => {
          throw new HttpError(502, "page port exhausted", "plugin_page_port")
        },
        getSetting: () => null,
      } as never
      const preFetchFail = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/api/ping`, {
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/api/ping`),
        throwingDb,
        hub,
        server,
      )
      expect(preFetchFail?.status).toBe(502)
      expect(preFetchFail?.headers.get("access-control-allow-origin")).toBe(
        "null",
      )
      expect(await preFetchFail?.json()).toEqual({
        error: "page port exhausted",
        code: "plugin_page_port",
      })
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("frame keep-alive HEAD is answered from the GET route, not the plugin's HEAD", async () => {
    clearPluginPageState()
    const upstreamMethods: string[] = []
    const originalFetch = globalThis.fetch
    // Mirrors Web Blueprint's router: GET / serves the UI, any other method
    // falls through to its 404 "Endpoint not found" fallback — the shape that
    // used to reload the running app every keep-alive.
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input)
      if (url.endsWith("/healthz")) return new Response("ok")
      const method = String(init?.method ?? "GET")
      upstreamMethods.push(method)
      if (method !== "GET")
        return new Response("Endpoint not found", { status: 404 })
      return new Response(
        `<!doctype html><html><head><title>S</title></head>` +
          `<body><h1>S</h1></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const db = {
        installedPlugin: (_userId: string, pluginId: string) =>
          pluginId === "stock-pro" ? row : null,
        getSetting: () => null,
      } as never
      const hub = { emit() {} } as never
      const server = { upgrade: () => false } as never
      const token = mintPageFrameToken("u1", "stock-pro").token

      const probed = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/`, {
          method: "HEAD",
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/`),
        db,
        hub,
        server,
      )
      // The upstream saw GET — a HEAD would have 404'd — and the probe still
      // slides the token and stamps the build id for the shell.
      expect(upstreamMethods).toEqual(["GET"])
      expect(probed?.status).toBe(200)
      expect(probed?.headers.get("x-open-bot-build")).toBe(uiBuildId())
      expect(probed?.headers.get("access-control-allow-origin")).toBe("null")
      // HEAD answers carry no body.
      expect(await probed?.text()).toBe("")
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("start stops a stale server before spawning so the pidfile stays truthful", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      await ensurePluginPageServer("u1", row)
      const spawnIndex = shCalls.findIndex((args) => args.includes("-d"))
      expect(spawnIndex).toBeGreaterThan(-1)
      const killIndex = shCalls.findIndex((args) =>
        (args.at(-1) ?? "").includes("pkill -TERM -x -f"),
      )
      expect(killIndex).toBeGreaterThan(-1)
      expect(killIndex).toBeLessThan(spawnIndex)
      // The pre-spawn kill keeps the token file so direct clients survive.
      const killScript = shCalls[killIndex].at(-1) ?? ""
      expect(killScript).not.toContain(
        "rm -f '/home/agent/.open-bot/pages/stock-pro.token'",
      )
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("uninstall log cleanup targets the page log file", async () => {
    shCalls.length = 0
    await removePluginPageLog("u1", "stock-pro")
    const args = shCalls.at(-1) ?? []
    expect(args).toContain("/home/agent/.open-bot/pages/stock-pro.log")
  })

  test("idle sweep stops stale servers; activity extends the window", async () => {
    clearPluginPageState()
    shCalls.length = 0
    const originalFetch = globalThis.fetch
    const realNow = Date.now()
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      await ensurePluginPageServer("u1", row)
      expect(pageStateFor("u1", "stock-pro")).not.toBeNull()

      // Four quiet minutes: still inside the window.
      setSystemTime(realNow + 4 * 60 * 1000)
      await sweepIdlePluginPageServers()
      expect(pageStateFor("u1", "stock-pro")).not.toBeNull()

      // A request resets the window: eight minutes after the start but four
      // after the touch, the server stays up.
      touchPluginPageActivity("u1", "stock-pro")
      setSystemTime(realNow + 8 * 60 * 1000)
      await sweepIdlePluginPageServers()
      expect(pageStateFor("u1", "stock-pro")).not.toBeNull()

      // Past the window the sweeper stops the server and keeps the page
      // token, so the next visit restarts transparently.
      setSystemTime(realNow + 14 * 60 * 1000)
      await sweepIdlePluginPageServers()
      expect(pageStateFor("u1", "stock-pro")).toBeNull()
      const stop = shCalls.find((args) =>
        (args.at(-1) ?? "").includes("pkill -KILL -x -f"),
      )
      expect(stop).toBeDefined()
      expect(stop?.at(-1)).not.toContain(".token'")
    } finally {
      setSystemTime()
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("a settings save never boots a stopped page server", async () => {
    clearPluginPageState()
    shCalls.length = 0
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const db = { installedPlugin: () => null } as never
      schedulePluginPageRestart(db, "u1", row)
      await new Promise((resolve) => setTimeout(resolve, 2_300))
      // No state entry → the deferred restart is a no-op, no docker exec.
      expect(shCalls).toHaveLength(0)
    } finally {
      clearPluginPageState()
    }
  })

  // Accessing an app on the dashboard wakes a sleeping desktop, like a
  // webhook hit does — the proxies wake before ensure so the app appears
  // instead of a "desktop is asleep" error body.
  test("a sleeping desktop wakes before the page proxy serves", async () => {
    clearPluginPageState()
    shCalls.length = 0
    wakeDesktopCalls = 0
    phase = "sleeping"
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const db = {
        installedPlugin: (_userId: string, pluginId: string) =>
          pluginId === "stock-pro" ? row : null,
        getSetting: () => null,
        desktop: () => ({}),
        touchDesktop: () => {},
      } as never
      const res = await proxyPluginPage(
        new Request("http://x/api/pages/stock-pro/"),
        new URL("http://x/api/pages/stock-pro/"),
        db,
        { id: "u1" } as unknown as User,
        { emit() {} } as never,
        { upgrade: () => false } as never,
      )
      expect(res?.status).toBe(200)
      expect(wakeDesktopCalls).toBe(1)
      expect(pageStateFor("u1", "stock-pro")).not.toBeNull()
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
      phase = "running"
    }
  })

  test("a sleeping desktop wakes before the frame proxy serves", async () => {
    clearPluginPageState()
    shCalls.length = 0
    wakeDesktopCalls = 0
    phase = "sleeping"
    const originalFetch = globalThis.fetch
    const html = async () =>
      new Response("<!doctype html><html><body>S</body></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith("/healthz")
        ? new Response("ok")
        : await html()) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const db = {
        installedPlugin: (_userId: string, pluginId: string) =>
          pluginId === "stock-pro" ? row : null,
        getSetting: () => null,
        desktop: () => ({}),
        touchDesktop: () => {},
      } as never
      const token = mintPageFrameToken("u1", "stock-pro").token
      const framed = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/`, {
          headers: { origin: "null" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/`),
        db,
        { emit() {} } as never,
        { upgrade: () => false } as never,
      )
      expect(framed?.status).toBe(200)
      expect(wakeDesktopCalls).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
      phase = "running"
    }
  })

  test("a running desktop is never woken by the page proxies", async () => {
    clearPluginPageState()
    shCalls.length = 0
    wakeDesktopCalls = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      const db = {
        installedPlugin: (_userId: string, pluginId: string) =>
          pluginId === "stock-pro" ? row : null,
        getSetting: () => null,
        desktop: () => ({}),
        touchDesktop: () => {},
      } as never
      const res = await proxyPluginPage(
        new Request("http://x/api/pages/stock-pro/"),
        new URL("http://x/api/pages/stock-pro/"),
        db,
        { id: "u1" } as unknown as User,
        { emit() {} } as never,
        { upgrade: () => false } as never,
      )
      expect(res?.status).toBe(200)
      expect(wakeDesktopCalls).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("@mention lookups never wake a sleeping desktop", async () => {
    clearPluginPageState()
    shCalls.length = 0
    wakeDesktopCalls = 0
    phase = "sleeping"
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    try {
      const row = {
        pluginId: "stock-pro",
        enabled: true,
        manifest: { dashboard: { pages: { entry: "server.ts" } } },
      } as unknown as InstalledPlugin
      await expect(pluginPageJson("u1", row, "/mentions")).rejects.toThrow()
      expect(wakeDesktopCalls).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
      phase = "running"
    }
  })
})

describe("strippedHeaders", () => {
  test("injects the page token and, when given, the dashboard language", () => {
    const headers = strippedHeaders(
      new Headers({ cookie: "session=x", host: "dashboard" }),
      "tok",
      "fr",
    )
    expect(headers.get("x-open-bot-page-token")).toBe("tok")
    expect(headers.get("x-open-bot-language")).toBe("fr")
    expect(headers.get("cookie")).toBeNull()
    expect(headers.get("host")).toBeNull()
  })

  test("language is optional and client identity headers always go", () => {
    const headers = strippedHeaders(
      new Headers({ authorization: "Bearer x" }),
      "tok",
    )
    expect(headers.get("x-open-bot-language")).toBeNull()
    expect(headers.get("authorization")).toBeNull()
    expect(headers.get("x-open-bot-page-token")).toBe("tok")
  })
})

describe("frame context id (#27)", () => {
  test("mint keeps a valid client context id and generates one otherwise", () => {
    const kept = mintPageFrameToken(
      "u1",
      "stock-pro",
      "/",
      Date.now(),
      "ctx-tab-1234",
    )
    expect(kept.contextId).toBe("ctx-tab-1234")
    expect(touchPageFrameToken(kept.token)?.contextId).toBe("ctx-tab-1234")
    const forged = mintPageFrameToken(
      "u1",
      "stock-pro",
      "/",
      Date.now(),
      "bad id with spaces!!",
    )
    expect(forged.contextId).toMatch(/^ctx-[A-Za-z0-9_-]+$/)
    const generated = mintPageFrameToken("u1", "stock-pro")
    expect(generated.contextId).toMatch(/^ctx-[A-Za-z0-9_-]+$/)
  })

  test("context header rides only when passed; a client copy never survives", () => {
    const withCtx = strippedHeaders(
      new Headers({ "x-open-bot-context": "forged" }),
      "tok",
      "en",
      "owner-tok",
      "ctx-tab-1234",
    )
    expect(withCtx.get("x-open-bot-context")).toBe("ctx-tab-1234")
    const bare = strippedHeaders(
      new Headers({ "x-open-bot-context": "forged" }),
      "tok",
    )
    expect(bare.get("x-open-bot-context")).toBeNull()
  })
})

describe("strippedHeaders owner token", () => {
  test("owner token rides only when passed; a client copy never survives", () => {
    const dash = strippedHeaders(
      new Headers({ "x-open-bot-owner-token": "forged" }),
      "tok",
      "en",
      "owner-tok",
    )
    expect(dash.get("x-open-bot-owner-token")).toBe("owner-tok")
    const bare = strippedHeaders(
      new Headers({ "x-open-bot-owner-token": "forged" }),
      "tok",
    )
    expect(bare.get("x-open-bot-owner-token")).toBeNull()
    expect(bare.get("x-open-bot-page-token")).toBe("tok")
  })
})

describe("FRAME_STORAGE_SHIM — media bridge", () => {
  test("insecure frames bridge devices, location and clipboard through the shell", () => {
    expect(FRAME_STORAGE_SHIM).toContain("isSecureContext")
    // Rocket Loader opt-out (first attribute, per Cloudflare's contract) —
    // the zone rewriter once deferred the shim past the page's own scripts.
    expect(FRAME_STORAGE_SHIM).toStartWith(`<script data-cfasync="false">`)
    expect(FRAME_STORAGE_SHIM).toContain('type:"media-request"')
    expect(FRAME_STORAGE_SHIM).toContain('type:"media-answer"')
    expect(FRAME_STORAGE_SHIM).toContain('type:"media-release"')
    expect(FRAME_STORAGE_SHIM).toContain("RTCPeerConnection")
    expect(FRAME_STORAGE_SHIM).toContain('type:"media-blocked"')
    // The 12 s bridge timeouts surface too — a stale dashboard shell (no
    // message listener) must show the shell banner, never fall back to the
    // frame's generic permission-denied error alone.
    expect(FRAME_STORAGE_SHIM).toContain('type:"media-blocked",error')
    expect(FRAME_STORAGE_SHIM).toContain("getDisplayMedia")
    expect(FRAME_STORAGE_SHIM).toContain('type:"geo-request"')
    expect(FRAME_STORAGE_SHIM).toContain('type:"geo-clear"')
    expect(FRAME_STORAGE_SHIM).toContain('type:"clip-write"')
    expect(FRAME_STORAGE_SHIM).toContain("watchPosition")
    expect(FRAME_STORAGE_SHIM).toContain("clearWatch")
    expect(FRAME_STORAGE_SHIM).toContain("requestMIDIAccess")
    expect(FRAME_STORAGE_SHIM).toContain('"midi-access"')
    expect(FRAME_STORAGE_SHIM).toContain('"midi-listen"')
    expect(FRAME_STORAGE_SHIM).toContain('type:"midi-send"')
  })
})

describe("FRAME_STORAGE_SHIM — executable script", () => {
  test("the shim parses as JavaScript — a broken shim dies silently per frame load", () => {
    // Regression: the media-bridge message listener once ended with `)` before
    // the handler's own closing `}`, so the whole <script> failed to parse and
    // never ran — opaque-origin frames crashed on their first storage read
    // (Bun's HMR client included) while the containment tests stayed green.
    const inner = FRAME_STORAGE_SHIM.slice(
      FRAME_STORAGE_SHIM.indexOf(">") + 1,
      -"</script>".length,
    )
    expect(inner.startsWith("(function(){")).toBe(true)
    expect(() => new Function(inner)).not.toThrow()
  })

  test("device-permission queries answer prompt; unknown names pass through; getUserMedia bridges", async () => {
    // Chrome reports microphone/camera "denied" on an opaque origin without
    // ever prompting, so pages that pre-check permissions never call
    // getUserMedia and the consent bar never appears. The shim must answer
    // "prompt" for device names and keep the native path for everything else.
    const inner = FRAME_STORAGE_SHIM.slice(
      FRAME_STORAGE_SHIM.indexOf(">") + 1,
      -"</script>".length,
    )
    const posted: unknown[] = []
    class FakePC {}
    class FakeStream {}
    class FakeES {}
    class FakeXHR {
      withCredentials = false
      send() {}
    }
    const sandbox: Record<string, unknown> = {
      Promise,
      console,
      setTimeout,
      clearTimeout,
      DOMException,
      RTCPeerConnection: FakePC,
      MediaStream: FakeStream,
      EventSource: FakeES,
      XMLHttpRequest: FakeXHR,
    }
    sandbox.window = sandbox
    sandbox.parent = { postMessage: (msg: unknown) => posted.push(msg) }
    sandbox.navigator = {
      permissions: { query: () => Promise.resolve({ state: "denied" }) },
    }
    sandbox.isSecureContext = false
    sandbox.origin = "null"
    sandbox.location = { origin: "null" }
    vm.createContext(sandbox)
    vm.runInContext(inner, sandbox)
    const nav = sandbox.navigator as {
      permissions: {
        query: (d: { name: string }) => Promise<{ state?: string }>
      }
      mediaDevices: { getUserMedia: (c: unknown) => Promise<unknown> }
    }
    expect(await nav.permissions.query({ name: "microphone" })).toMatchObject({
      state: "prompt",
    })
    expect(await nav.permissions.query({ name: "camera" })).toMatchObject({
      state: "prompt",
    })
    expect(await nav.permissions.query({ name: "push" })).toMatchObject({
      state: "denied",
    })
    // Fire-and-forget, but handled: the bridge's 12 s timeout rejects later
    // and an unhandled rejection would error the run between tests.
    nav.mediaDevices.getUserMedia({ audio: true }).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(posted).toEqual([
      {
        type: "media-request",
        id: expect.stringMatching(/^m.+-1$/),
        relay: 2,
        display: false,
        audio: true,
        video: false,
        source: "open-bot-frame",
      },
    ])
  })

  test("a secure-context opaque frame still bridges — https dashboards are the common case", async () => {
    // Regression: a sandboxed frame on an https page inherits isSecureContext
    // = true, so the old `!isSecureContext` guard skipped the bridge and the
    // page called Chrome's native getUserMedia, which always rejects on an
    // opaque origin with SecurityError "Invalid security origin" — the
    // plugin's generic mic-denied banner with no consent bar. The guard must
    // key on the opaque origin (location.origin === "null").
    const inner = FRAME_STORAGE_SHIM.slice(
      FRAME_STORAGE_SHIM.indexOf(">") + 1,
      -"</script>".length,
    )
    const posted: unknown[] = []
    const sandbox: Record<string, unknown> = {
      Promise,
      console,
      setTimeout,
      clearTimeout,
      DOMException,
      RTCPeerConnection: class {},
      MediaStream: class {},
      EventSource: class {},
      XMLHttpRequest: class {
        withCredentials = false
        send() {}
      },
    }
    sandbox.window = sandbox
    sandbox.parent = { postMessage: (msg: unknown) => posted.push(msg) }
    sandbox.navigator = {
      permissions: { query: () => Promise.resolve({ state: "denied" }) },
    }
    sandbox.isSecureContext = true
    sandbox.origin = "null"
    sandbox.location = { origin: "null" }
    vm.createContext(sandbox)
    vm.runInContext(inner, sandbox)
    const nav = sandbox.navigator as {
      mediaDevices: { getUserMedia: (c: unknown) => Promise<unknown> }
    }
    nav.mediaDevices.getUserMedia({ audio: true }).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(posted).toEqual([
      {
        type: "media-request",
        id: expect.stringMatching(/^m.+-1$/),
        relay: 2,
        display: false,
        audio: true,
        video: false,
        source: "open-bot-frame",
      },
    ])
  })

  test("a real-origin secure frame keeps the native media flow", () => {
    const inner = FRAME_STORAGE_SHIM.slice(
      FRAME_STORAGE_SHIM.indexOf(">") + 1,
      -"</script>".length,
    )
    const sandbox: Record<string, unknown> = {
      Promise,
      console,
      setTimeout,
      clearTimeout,
      DOMException,
      EventSource: class {},
      XMLHttpRequest: class {
        withCredentials = false
        send() {}
      },
    }
    const nativeGum = () => Promise.reject(new Error("native"))
    sandbox.window = sandbox
    sandbox.navigator = {
      mediaDevices: { getUserMedia: nativeGum },
    }
    sandbox.isSecureContext = true
    sandbox.origin = "https://pages.example"
    sandbox.location = { origin: "https://pages.example" }
    vm.createContext(sandbox)
    vm.runInContext(inner, sandbox)
    const nav = sandbox.navigator as {
      mediaDevices: { getUserMedia: (c: unknown) => Promise<unknown> }
    }
    expect(nav.mediaDevices.getUserMedia).toBe(nativeGum)
  })

  test("the ui build id is stable per boot and content-derived", () => {
    const first = uiBuildId()
    expect(first).toBeTruthy()
    expect(uiBuildId()).toBe(first)
  })

  test("the shim precedes Bun dev-server injected scripts in framed HTML", () => {
    // Bun --hot rewrites the served head: a classic visibility beacon plus the
    // deferred module chunk that reads sessionStorage at top level. The shim
    // is a classic head script, so document order alone must guard the module.
    const page =
      `<!doctype html><html><head><title>T</title>` +
      `<script>((a)=>{document.addEventListener('visibilitychange',a)})(1)</script>` +
      `<script type="module" crossorigin src="/_bun/client/index-00000000197a601f.js" data-bun-dev-server-script></script>` +
      `</head><body><p>x</p></body></html>`
    const framed = rewritePreviewHtml(page, "/api/pages/_frame/tok", true)
    const shimAt = framed.indexOf(FRAME_STORAGE_SHIM)
    expect(shimAt).toBeGreaterThanOrEqual(0)
    expect(shimAt).toBeLessThan(framed.indexOf("visibilitychange"))
    expect(shimAt).toBeLessThan(framed.indexOf("data-bun-dev-server-script"))
  })
})

import {
  activePluginPageSocketCount,
  canAcceptPluginPageSocket,
  closePluginPageSockets,
  MAX_PLUGIN_PAGE_SOCKETS,
  MAX_PUBLIC_PLUGIN_PAGE_SOCKETS,
  registerPageTokenForTests,
  registerPluginPageSocket,
  revokeUserPluginPageAccess,
  rewritePageRedirectLocation,
  sameOriginWebSocketAllowed,
  sanitizeTabContextId,
  withFrameQuery,
} from "./plugin-pages"
import { clearWebhookState, handlePluginWebhook } from "./plugin-webhooks"

describe("plugin page WebSocket security and lifecycle", () => {
  test("sameOriginWebSocketAllowed blocks cross-origin, scheme-downgrade, and opaque CSWSH attempts", () => {
    const url = new URL("https://app.example/api/pages/stock/api/ws")
    const req = (
      origin?: string,
      host = "app.example",
      extra: Record<string, string> = {},
    ) =>
      new Request(url, {
        headers: {
          host,
          ...(origin !== undefined ? { origin } : {}),
          ...extra,
        },
      })
    expect(sameOriginWebSocketAllowed(req(undefined), url)).toBe(true)
    expect(sameOriginWebSocketAllowed(req("https://app.example"), url)).toBe(
      true,
    )
    // Normalizes uppercase host and default port.
    expect(
      sameOriginWebSocketAllowed(
        req("https://app.example", "App.Example:443"),
        url,
      ),
    ).toBe(true)
    expect(sameOriginWebSocketAllowed(req("null"), url)).toBe(false)
    expect(sameOriginWebSocketAllowed(req("https://evil.example"), url)).toBe(
      false,
    )
    // Scheme downgrade behind TLS-terminating proxy is rejected even though
    // Bun's internal listener URL is http:.
    expect(
      sameOriginWebSocketAllowed(
        new Request("http://app.example/api/pages/stock/api/ws", {
          headers: {
            host: "app.example",
            origin: "http://app.example",
            "x-forwarded-proto": "https",
          },
        }),
        new URL("http://app.example/api/pages/stock/api/ws"),
        "https://app.example",
      ),
    ).toBe(false)
    // Canonical https origin rejects http downgrade even without x-forwarded-proto.
    expect(
      sameOriginWebSocketAllowed(
        new Request("http://app.example/api/pages/stock/api/ws", {
          headers: {
            host: "app.example",
            origin: "http://app.example",
          },
        }),
        new URL("http://app.example/api/pages/stock/api/ws"),
        "https://app.example",
      ),
    ).toBe(false)
    expect(
      sameOriginWebSocketAllowed(
        req("https://canonical.example", "internal:8787"),
        new URL("http://internal:8787/api/pages/stock/api/ws"),
        "https://canonical.example",
      ),
    ).toBe(true)
  })

  test("proxyPluginPage rejects cross-origin WS upgrades with 403 and injects page+owner tokens on same-origin upgrades", async () => {
    clearPluginPageState()
    const originalFetch = globalThis.fetch
    registerPageTokenForTests("u1", "stock-pro", "tok-page-1")
    const state = pageStateFor("u1", "stock-pro")!
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    const row = {
      pluginId: "stock-pro",
      enabled: true,
      manifest: { dashboard: { pages: { entry: "server.ts" } } },
    } as unknown as InstalledPlugin
    const db = {
      installedPlugin: (_userId: string, pluginId: string) =>
        pluginId === "stock-pro" ? row : null,
      getSetting: () => null,
    } as never
    const hub = { emit() {} } as never
    let captured: Record<string, unknown> | undefined
    const server = {
      upgrade: (_req: Request, opts: { data: Record<string, unknown> }) => {
        captured = opts.data
        return true
      },
    } as never
    try {
      // CSWSH from another origin or opaque origin is rejected before upgrade.
      const evil = await proxyPluginPage(
        new Request("https://app.example/api/pages/stock-pro/api/ws", {
          headers: {
            host: "app.example",
            origin: "https://evil.example",
            upgrade: "websocket",
          },
        }),
        new URL("https://app.example/api/pages/stock-pro/api/ws"),
        db,
        { id: "u1" } as unknown as User,
        hub,
        server,
      )
      expect(evil?.status).toBe(403)
      expect(captured).toBeUndefined()

      const opaque = await proxyPluginPage(
        new Request("https://app.example/api/pages/stock-pro/api/ws", {
          headers: {
            host: "app.example",
            origin: "null",
            upgrade: "websocket",
          },
        }),
        new URL("https://app.example/api/pages/stock-pro/api/ws"),
        db,
        { id: "u1" } as unknown as User,
        hub,
        server,
      )
      expect(opaque?.status).toBe(403)
      expect(captured).toBeUndefined()

      // Same-origin WS upgrade injects page + owner + language headers only,
      // never copying cookie/authorization or forged x-open-bot-* headers.
      const ok = await proxyPluginPage(
        new Request("https://app.example/api/pages/stock-pro/api/ws", {
          headers: {
            host: "app.example",
            origin: "https://app.example",
            upgrade: "websocket",
            cookie: "session=secret",
            authorization: "Bearer secret",
            "x-open-bot-middleware": "1",
            "x-open-bot-owner-token": "forged",
          },
        }),
        new URL("https://app.example/api/pages/stock-pro/api/ws"),
        db,
        { id: "u1" } as unknown as User,
        hub,
        server,
      )
      expect(ok).toBeUndefined()
      expect(captured).toBeDefined()
      const wsData = captured as unknown as {
        upstreamHeaders?: Record<string, string>
        onOpen: (close: (code?: number, reason?: string) => void) => boolean
        onActivity: () => boolean
        onClose: () => void
      }
      expect(wsData.upstreamHeaders).toEqual({
        "x-open-bot-page-token": "tok-page-1",
        "x-open-bot-owner-token": state.ownerToken,
        "x-open-bot-language": "fr",
      })

      // Lifecycle hooks register, keep active, reject after rotation, and close.
      const closed: number[] = []
      expect(wsData.onOpen((code) => closed.push(code ?? 0))).toBe(true)
      expect(activePluginPageSocketCount("u1", "stock-pro")).toBe(1)
      expect(wsData.onActivity()).toBe(true)
      closePluginPageSockets("u1", "stock-pro")
      expect(closed).toEqual([1001])
      expect(activePluginPageSocketCount("u1", "stock-pro")).toBe(0)
      wsData.onClose()
      // Token rotation invalidates onActivity for an older socket.
      registerPageTokenForTests("u1", "stock-pro", "tok-page-2")
      expect(wsData.onActivity()).toBe(false)
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("proxyPluginPageFrame WS upgrade injects tokens, context, validated obthread, and enforces cap", async () => {
    clearPluginPageState()
    const originalFetch = globalThis.fetch
    registerPageTokenForTests("u1", "stock-pro", "tok-frame-1")
    const state = pageStateFor("u1", "stock-pro")!
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    const row = {
      pluginId: "stock-pro",
      enabled: true,
      manifest: { dashboard: { pages: { entry: "server.ts" } } },
    } as unknown as InstalledPlugin
    const db = {
      installedPlugin: (_userId: string, pluginId: string) =>
        pluginId === "stock-pro" ? row : null,
      getSetting: () => null,
    } as never
    const hub = { emit() {} } as never
    let captured: Record<string, unknown> | null = null
    const server = {
      upgrade: (_req: Request, opts: { data: Record<string, unknown> }) => {
        captured = opts.data
        return true
      },
    } as never
    try {
      const minted = mintPageFrameToken(
        "u1",
        "stock-pro",
        "/",
        Date.now(),
        "ctx-tab-1234",
      )
      const res = await proxyPluginPageFrame(
        new Request(
          `http://x/api/pages/_frame/${minted.token}/api/ws?obthread=ses_abc123`,
          { headers: { origin: "null", upgrade: "websocket" } },
        ),
        new URL(
          `http://x/api/pages/_frame/${minted.token}/api/ws?obthread=ses_abc123`,
        ),
        db,
        hub,
        server,
      )
      expect(res).toBeUndefined()
      const frameData = captured as unknown as {
        upstreamHeaders?: Record<string, string>
        onActivity: () => boolean
      }
      expect(frameData.upstreamHeaders).toEqual({
        "x-open-bot-page-token": "tok-frame-1",
        "x-open-bot-owner-token": state.ownerToken,
        "x-open-bot-language": "fr",
        "x-open-bot-context": "ctx-tab-1234",
        "x-open-bot-thread": "ses_abc123",
      })
      expect(frameData.onActivity()).toBe(true)

      // Fill up to MAX_PLUGIN_PAGE_SOCKETS and verify the next WS gets 429.
      const unregisters: (() => void)[] = []
      for (let i = 0; i < MAX_PLUGIN_PAGE_SOCKETS; i++) {
        const reg = registerPluginPageSocket("u1", "stock-pro", () => {})
        expect(reg).not.toBeNull()
        unregisters.push(reg!.unregister)
      }
      const capped = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${minted.token}/api/ws`, {
          headers: { origin: "null", upgrade: "websocket" },
        }),
        new URL(`http://x/api/pages/_frame/${minted.token}/api/ws`),
        db,
        hub,
        server,
      )
      expect(capped?.status).toBe(429)
      expect(capped?.headers.get("access-control-allow-origin")).toBe("null")

      // Active sockets prevent idle sweeper from stopping the page server.
      await sweepIdlePluginPageServers()
      expect(pageStateFor("u1", "stock-pro")).not.toBeNull()

      for (const unreg of unregisters) unreg()
      expect(activePluginPageSocketCount("u1", "stock-pro")).toBe(0)

      // Disabled user is rejected with 403 on frame requests, and revoking user
      // access closes open sockets (1008) and invalidates frame grants.
      const disabledDb = {
        installedPlugin: (_userId: string, pluginId: string) =>
          pluginId === "stock-pro" ? row : null,
        getSetting: () => null,
        userById: () => ({
          id: "u1",
          disabled: true,
          mustChangePassword: false,
        }),
      } as never
      const deniedDisabled = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${minted.token}/api/ws`, {
          headers: { origin: "null", upgrade: "websocket" },
        }),
        new URL(`http://x/api/pages/_frame/${minted.token}/api/ws`),
        disabledDb,
        hub,
        server,
      )
      expect(deniedDisabled?.status).toBe(403)

      const revokedCodes: number[] = []
      registerPluginPageSocket("u1", "stock-pro", (code) =>
        revokedCodes.push(code ?? 0),
      )
      revokeUserPluginPageAccess("u1")
      expect(revokedCodes).toEqual([1008])
      expect(activePluginPageSocketCount("u1", "stock-pro")).toBe(0)
      expect(touchPageFrameToken(minted.token)).toBeNull()
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
    }
  })

  test("public /hooks WS uses isolated cap, evicts silent sockets on idle sweep, and strips secret", async () => {
    clearPluginPageState()
    clearWebhookState()
    const userId = "1f0e3dad-9931-4d9a-b1a0-1a2b3c4d5e6f"
    registerPageTokenForTests(userId, "stock-pro", "tok-hook-page")
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response("ok")) as unknown as typeof fetch
    const row = {
      id: `${userId}-stock-pro`,
      userId,
      pluginId: "stock-pro",
      version: "1.0.0",
      enabled: true,
      webhookToken: "top-secret-hook",
      manifest: {
        dashboard: {
          pages: {
            entry: "server.ts",
            public: true,
            publicRoutes: ["/share/*"],
          },
        },
      },
    } as unknown as InstalledPlugin
    const db = {
      installedPlugin: (uid: string, pluginId: string) =>
        uid === userId && pluginId === "stock-pro" ? row : null,
      userById: (id: string) =>
        id === userId ? { id, disabled: false } : null,
      desktop: () => ({ userId, status: "running" }),
    } as never
    let captured: Record<string, unknown> | null = null
    const server = {
      upgrade: (_req: Request, opts: { data: Record<string, unknown> }) => {
        captured = opts.data
        return true
      },
    } as never
    try {
      const blocked = await handlePluginWebhook(
        new Request(
          `http://control.test/hooks/${userId}/stock-pro/api/private-ws?secret=top-secret-hook`,
          { headers: { upgrade: "websocket" } },
        ),
        new URL(
          `http://control.test/hooks/${userId}/stock-pro/api/private-ws?secret=top-secret-hook`,
        ),
        db,
        server,
      )
      expect(blocked?.status).toBe(404)
      expect(blocked?.headers.get("cache-control")).toBe("no-store")
      expect(captured).toBeNull()

      const res = await handlePluginWebhook(
        new Request(
          `http://control.test/hooks/${userId}/stock-pro/share/live?secret=top-secret-hook&room=1`,
          {
            headers: {
              upgrade: "websocket",
              "x-open-bot-owner-token": "forged-owner",
              "x-open-bot-thread": "ses_forged",
            },
          },
        ),
        new URL(
          `http://control.test/hooks/${userId}/stock-pro/share/live?secret=top-secret-hook&room=1`,
        ),
        db,
        server,
      )
      expect(res).toBeUndefined()
      expect(captured).not.toBeNull()
      const hookData = captured as unknown as {
        upstreamHeaders?: Record<string, string>
        target: string
      }
      expect(hookData.upstreamHeaders).toEqual({
        "x-open-bot-page-token": "tok-hook-page",
      })
      expect(hookData.target).toContain("/share/live?room=1")
      expect(hookData.target).not.toContain("top-secret-hook")

      // Public /hooks has its own 16-socket cap that does NOT starve owner
      // dashboard sockets.
      const closedPublic: number[] = []
      for (let i = 0; i < MAX_PUBLIC_PLUGIN_PAGE_SOCKETS; i++) {
        const reg = registerPluginPageSocket(
          userId,
          "stock-pro",
          (code) => closedPublic.push(code ?? 0),
          { surface: "public" },
        )
        expect(reg).not.toBeNull()
      }
      expect(canAcceptPluginPageSocket(userId, "stock-pro", "public")).toBe(
        false,
      )
      expect(canAcceptPluginPageSocket(userId, "stock-pro", "dashboard")).toBe(
        true,
      )
      const capped = await handlePluginWebhook(
        new Request(
          `http://control.test/hooks/${userId}/stock-pro/share/live?secret=top-secret-hook`,
          { headers: { upgrade: "websocket" } },
        ),
        new URL(
          `http://control.test/hooks/${userId}/stock-pro/share/live?secret=top-secret-hook`,
        ),
        db,
        server,
      )
      expect(capped?.status).toBe(429)
      expect(capped?.headers.get("cache-control")).toBe("no-store")

      // Silent public /hooks sockets are evicted after the 5-min idle window
      // and do not pin a lazy server alive forever.
      const now = Date.now()
      setSystemTime(new Date(now + 6 * 60 * 1000))
      try {
        await sweepIdlePluginPageServers()
      } finally {
        setSystemTime()
      }
      expect(closedPublic.length).toBe(MAX_PUBLIC_PLUGIN_PAGE_SOCKETS)
      expect(closedPublic.every((code) => code === 1001)).toBe(true)
      expect(activePluginPageSocketCount(userId, "stock-pro")).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
      clearWebhookState()
    }
  })

  // A cold start on the public surface answers through httpErrorResponse,
  // like every other error raised under /hooks: the answer describes this
  // request against the instance as it is now, and a proxy in front of the
  // instance must neither store it nor replay it (#403) — a retryable one
  // keeps its hint.
  test("a public /hooks hit during a cold start answers no-store and keeps retry-after", async () => {
    clearPluginPageState()
    clearWebhookState()
    const userId = "1f0e3dad-9931-4d9a-b1a0-1a2b3c4d5e6f"
    const row = {
      id: `${userId}-cold-pro`,
      userId,
      pluginId: "cold-pro",
      version: "1.0.0",
      enabled: true,
      manifest: {
        dashboard: {
          pages: { entry: "server.ts", public: true, startTimeoutSeconds: 1 },
        },
      },
    } as unknown as InstalledPlugin
    const db = {
      installedPlugin: (uid: string, pluginId: string) =>
        uid === userId && pluginId === "cold-pro" ? row : null,
      userById: (id: string) =>
        id === userId ? { id, disabled: false } : null,
      desktop: () => ({ userId, status: "running" }),
    } as never
    const originalFetch = globalThis.fetch
    const originalResponder = shResponder
    // The server never answers /healthz, on the container network or on the
    // desktop's loopback: the start spends its 1 s budget.
    shResponder = (args) => {
      const command = String(args.at(-1))
      if (command.includes("curl ")) return { code: 7, stdout: "", stderr: "" }
      return quietResponder(args)
    }
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/healthz"))
        throw new Error("connection refused")
      return new Response("ok")
    }) as unknown as typeof fetch
    const hit = async () => {
      const path = `/hooks/${userId}/cold-pro/api/ping`
      try {
        return await handlePluginWebhook(
          new Request(`http://control.test${path}`),
          new URL(`http://control.test${path}`),
          db,
          { upgrade: () => false } as never,
        )
      } catch (error) {
        return httpErrorResponse(error)
      }
    }
    try {
      const failed = await hit()
      expect(failed?.status).toBe(502)
      expect(failed?.headers.get("cache-control")).toBe("no-store")
      expect(await failed?.json()).toMatchObject({ code: "plugin_page" })
      expect(failed?.headers.get("retry-after")).toBeNull()
      // Right after, inside the backoff: the next hit is told to come back.
      const backing = await hit()
      expect(backing?.status).toBe(503)
      expect(backing?.headers.get("cache-control")).toBe("no-store")
      expect(Number(backing?.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
      expect(await backing?.json()).toMatchObject({
        code: "plugin_page_backoff",
        retryable: true,
      })
    } finally {
      globalThis.fetch = originalFetch
      shResponder = originalResponder
      clearPluginPageState()
      clearWebhookState()
    }
  })

  test("the 202 of an async public hit is no-store, and the POST still reaches the plugin", async () => {
    clearPluginPageState()
    clearWebhookState()
    const userId = "1f0e3dad-9931-4d9a-b1a0-1a2b3c4d5e6f"
    registerPageTokenForTests(userId, "async-pro", "tok-hook-async")
    const originalFetch = globalThis.fetch
    const asked: { url: string; method: string }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push({ url: String(input), method: init?.method ?? "GET" })
      return new Response("ok")
    }) as unknown as typeof fetch
    const row = {
      id: `${userId}-async-pro`,
      userId,
      pluginId: "async-pro",
      version: "1.0.0",
      enabled: true,
      manifest: {
        dashboard: {
          pages: { entry: "server.ts", public: true, publicRoutes: ["/ingest"] },
        },
      },
    } as unknown as InstalledPlugin
    const db = {
      installedPlugin: (uid: string, pluginId: string) =>
        uid === userId && pluginId === "async-pro" ? row : null,
      userById: (id: string) =>
        id === userId ? { id, disabled: false } : null,
      desktop: () => ({ userId, status: "running" }),
    } as never
    const target = `http://control.test/hooks/${userId}/async-pro/ingest?ob_async=1`
    try {
      const res = await handlePluginWebhook(
        new Request(target, {
          method: "POST",
          body: '{"event":"ping"}',
          headers: { "content-type": "application/json" },
        }),
        new URL(target),
        db,
        { upgrade: () => false } as never,
      )
      expect(res?.status).toBe(202)
      expect(res?.headers.get("cache-control")).toBe("no-store")
      expect(await res?.json()).toEqual({ ok: true, accepted: true })
      // Delivery goes on in the background; the POST reaches the plugin
      // with the caller's method and without the async flag.
      await new Promise((resolve) => setTimeout(resolve, 100))
      const delivered = asked.find((call) => call.url.includes("/ingest"))
      expect(delivered).toMatchObject({ method: "POST" })
      expect(delivered?.url).not.toContain("ob_async")
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
      clearWebhookState()
    }
  })
})

describe("page redirect rewriting", () => {
  test("keeps root-absolute redirects inside the proxy prefix without touching external or already-prefixed targets", () => {
    const prefix = "/api/pages/_frame/tok123"
    expect(rewritePageRedirectLocation("/app", prefix)).toBe(
      "/api/pages/_frame/tok123/app",
    )
    expect(rewritePageRedirectLocation("/app?tab=1#top", prefix)).toBe(
      "/api/pages/_frame/tok123/app?tab=1#top",
    )
    expect(rewritePageRedirectLocation("/", prefix)).toBe(
      "/api/pages/_frame/tok123/",
    )
    expect(
      rewritePageRedirectLocation("/api/pages/_frame/tok123/app", prefix),
    ).toBeNull()
    expect(
      rewritePageRedirectLocation("https://example.com/x", prefix),
    ).toBeNull()
    expect(rewritePageRedirectLocation("//evil.example/x", prefix)).toBeNull()
    expect(rewritePageRedirectLocation("relative/path", prefix)).toBeNull()
    expect(rewritePageRedirectLocation(null, prefix)).toBeNull()
  })
})

describe("tab context id (#27)", () => {
  test("accepts uuid-shaped ids, rejects junk", () => {
    expect(sanitizeTabContextId("9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d")).toBe(
      "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    )
    expect(sanitizeTabContextId("")).toBeNull()
    expect(sanitizeTabContextId("has space")).toBeNull()
    expect(sanitizeTabContextId("../escape")).toBeNull()
    expect(sanitizeTabContextId("x".repeat(80))).toBeNull()
    expect(sanitizeTabContextId(undefined)).toBeNull()
  })

  test("frame url carries lang and obtab, relative stays relative", () => {
    const url = withFrameQuery(
      "/pages/p1/_frame/tok/index.html",
      "fr",
      "tab-1234-abcd",
    )
    expect(url).toContain("lang=fr")
    expect(url).toContain("obtab=tab-1234-abcd")
    expect(url.startsWith("/pages/p1/")).toBe(true)
  })

  test("invalid tab id is omitted, never throws, and strips smuggled obtab", () => {
    const url = withFrameQuery("/pages/p1/x?keep=1&obtab=evil&OBTAB=evil2", "en", "bad id!")
    expect(url).toContain("keep=1")
    expect(url).toContain("lang=en")
    expect(url.toLowerCase()).not.toContain("obtab")
    expect(typeof withFrameQuery("ht tp://bad url", "en", null)).toBe("string")
  })
})

describe("embedded plugin frame security and quotas", () => {
  test("appends independent CSP sandbox on HTML, JSON, SVG, and error responses and strips db/nav-dom", async () => {
    resetPageEmbedStateForTest()
    const realFetch = globalThis.fetch
    const capturedHeaders: Headers[] = []
    let mode: "html" | "json" | "svg" | "fail" = "html"
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/healthz")) return new Response("ok")
      capturedHeaders.push(new Headers(init?.headers))
      if (mode === "fail") throw new Error("upstream dead")
      if (mode === "json") {
        return new Response('{"secret":1}', {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (mode === "svg") {
        return new Response("<svg xmlns='http://www.w3.org/2000/svg'></svg>", {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        })
      }
      return new Response("<!doctype html><html><body>hi</body></html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          // Hostile upstream CSP attempting to re-grant allow-same-origin
          "content-security-policy": "sandbox allow-same-origin allow-scripts",
        },
      })
    }) as unknown as typeof fetch

    let pluginEnabled = true
    const row = () => ({
      pluginId: "embed-target",
      enabled: pluginEnabled,
      manifest: {
        dashboard: {
          pages: { entry: "server.ts" },
          database: { tables: [{ name: "items", columns: [{ name: "id", type: "text" }], primaryKey: ["id"] }] },
        },
      },
    })
    const db = {
      installedPlugin: (_userId: string, pluginId: string) =>
        pluginId === "embed-target" ? row() : null,
      userById: (id: string) => ({ id, disabled: false, mustChangePassword: false }),
      getSetting: () => null,
    } as never
    const hub = { emit() {} } as never
    const server = { upgrade: () => false } as never

    try {
      await ensurePluginPageServer("u-embed", row() as unknown as InstalledPlugin, hub)
      const token = mintPageFrameToken(
        "u-embed",
        "embed-target",
        "/viewer",
        Date.now(),
        undefined,
        false,
        true,
        { embedFrom: "caller-app", embedTab: "view", embedPath: "/viewer" },
      ).token

      // 1. HTML response gets independent CSP sandbox header, no openbot.db, no nav-dom,
      //    no clipboard/media/geo/MIDI parent bridge, no thread header injection, and stamped embed identity
      mode = "html"
      const htmlRes = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/viewer?obthread=ses_victim`, {
          headers: { origin: "null", "x-open-bot-thread": "ses_victim" },
        }),
        new URL(`http://x/api/pages/_frame/${token}/viewer?obthread=ses_victim`),
        db,
        hub,
        server,
      )
      expect(htmlRes?.status).toBe(200)
      const csp = htmlRes?.headers.get("content-security-policy") ?? ""
      expect(csp).toContain("sandbox allow-scripts allow-forms allow-popups")
      // Embedded frames must never forward thread headers upstream
      expect(capturedHeaders.at(-1)?.get("x-open-bot-thread")).toBeNull()
      const body = await htmlRes!.text()
      expect(body).toContain('"embedded":true')
      expect(body).toContain('"db":false')
      expect(body).toContain('"embedFrom":"caller-app"')
      expect(body).toContain('"embedTab":"view"')
      expect(body).toContain('"embedPath":"/viewer"')
      expect(body).not.toContain("ob-ui-frame-ready")
      // Embedded frames get storage fallback + credentials shim, NEVER clipboard/media/geo/MIDI parent shims
      expect(body).toContain('fix("localStorage")')
      expect(body).not.toContain("clip-write")
      expect(body).not.toContain("media-request")
      expect(body).not.toContain("geo-request")
      expect(body).not.toContain("midi-request")

      // 2. Non-HTML responses (JSON and SVG) also enforce CSP sandbox
      mode = "json"
      const jsonRes = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/data.json`, { headers: { origin: "null" } }),
        new URL(`http://x/api/pages/_frame/${token}/data.json`),
        db,
        hub,
        server,
      )
      expect(jsonRes?.status).toBe(200)
      expect(jsonRes?.headers.get("content-security-policy")).toContain(
        "sandbox allow-scripts allow-forms allow-popups",
      )

      mode = "svg"
      const svgRes = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/icon.svg`, { headers: { origin: "null" } }),
        new URL(`http://x/api/pages/_frame/${token}/icon.svg`),
        db,
        hub,
        server,
      )
      expect(svgRes?.status).toBe(200)
      expect(svgRes?.headers.get("content-security-policy")).toContain(
        "sandbox allow-scripts allow-forms allow-popups",
      )

      // 3. Error responses (502 upstream failure, 404 disabled plugin) also enforce CSP sandbox
      mode = "fail"
      const err502 = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/`, { headers: { origin: "null" } }),
        new URL(`http://x/api/pages/_frame/${token}/`),
        db,
        hub,
        server,
      )
      expect(err502?.status).toBe(502)
      expect(err502?.headers.get("content-security-policy")).toContain(
        "sandbox allow-scripts allow-forms allow-popups",
      )

      pluginEnabled = false
      const err404 = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${token}/`, { headers: { origin: "null" } }),
        new URL(`http://x/api/pages/_frame/${token}/`),
        db,
        hub,
        server,
      )
      expect(err404?.status).toBe(404)
      expect(err404?.headers.get("content-security-policy")).toContain(
        "sandbox allow-scripts allow-forms allow-popups",
      )
    } finally {
      globalThis.fetch = realFetch
      revokeUserPluginPageAccess("u-embed")
      clearPluginPageState()
    }
  })

  test("enforces embed ticket expiry, disabled user/plugin, per-user cap isolation, and rate limiting", () => {
    resetPageEmbedStateForTest()
    let userDisabled = false
    let pluginEnabled = true
    const db = {
      userById: (id: string) => ({
        id,
        disabled: id === "u-target" ? userDisabled : false,
        mustChangePassword: false,
      }),
      installedPlugin: (_userId: string, pluginId: string) =>
        pluginId === "p1"
          ? { pluginId: "p1", enabled: pluginEnabled, manifest: { dashboard: { pages: {} } } }
          : null,
      getSetting: () => null,
    } as never

    const now = 1_700_000_000_000
    const redeem = (embedUrl: string, at: number) =>
      redeemPluginPageEmbed(
        new Request(`http://x${embedUrl}`, {
          headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
        }),
        new URL(`http://x${embedUrl}`),
        db,
        at,
      )

    // 1. Expired ticket returns 401 with CSP sandbox
    const tExp = mintPageEmbedTicket("u-target", "p1", "/", { now })
    const expiredRes = redeem(tExp.embedUrl, now + 61_000)
    expect(expiredRes.status).toBe(401)
    expect(expiredRes.headers.get("content-security-policy")).toContain(
      "sandbox allow-scripts allow-forms allow-popups",
    )

    // 2. Disabled user at redemption returns 403
    const tUser = mintPageEmbedTicket("u-target", "p1", "/", { now })
    userDisabled = true
    expect(redeem(tUser.embedUrl, now + 1000).status).toBe(403)
    userDisabled = false

    // 3. Disabled plugin at redemption returns 404
    const tPlug = mintPageEmbedTicket("u-target", "p1", "/", { now })
    pluginEnabled = false
    expect(redeem(tPlug.embedUrl, now + 1000).status).toBe(404)
    pluginEnabled = true

    // 3b. Reserved ob* parameters smuggled via rest path are stripped on redemption
    const tSmuggle = mintPageEmbedTicket(
      "u-target",
      "p1",
      "/view?keep=1&obthread=ses_victim&obaction=evil&obtitle=Spoof&obparams=%7B%22a%22%3A1%7D&OBTHEME=light",
      { now, fromPluginId: "caller-p", tabId: "main" },
    )
    const smuggleRes = redeem(tSmuggle.embedUrl, now + 1000)
    expect(smuggleRes.status).toBe(302)
    const smuggleLoc = new URL(smuggleRes.headers.get("location")!, "http://x")
    expect(smuggleLoc.searchParams.get("keep")).toBe("1")
    expect(smuggleLoc.searchParams.get("obthread")).toBeNull()
    expect(smuggleLoc.searchParams.get("obaction")).toBeNull()
    expect(smuggleLoc.searchParams.get("obtitle")).toBeNull()
    expect(smuggleLoc.searchParams.get("obparams")).toBeNull()
    expect(smuggleLoc.searchParams.get("obtheme")).toBeNull()
    expect(smuggleLoc.searchParams.get("OBTHEME")).toBeNull()
    expect(smuggleLoc.searchParams.get("obplugin")).toBe("p1")
    expect(smuggleLoc.searchParams.get("obembed")).toBe("1")

    // 3c. Fragment smuggling (#</script>...) is stripped from embedPath on redemption
    const tFrag = mintPageEmbedTicket(
      "u-target",
      "p1",
      "/view#</script><script>alert(1)</script>",
      { now, fromPluginId: "caller-p", tabId: "main" },
    )
    const fragRes = redeem(tFrag.embedUrl, now + 1000)
    expect(fragRes.status).toBe(302)
    const fragToken = new URL(fragRes.headers.get("location")!, "http://x").pathname.split("/")[4]!
    expect(touchPageFrameToken(fragToken, now + 1000)?.embedPath).toBe("/view")

    // 4. Per-user ticket isolation: User A flooding 50 embeds cannot evict User B's ticket
    const victimTicket = mintPageEmbedTicket("u-victim", "p1", "/doc", { now })
    for (let i = 0; i < 50; i++) {
      mintPageEmbedTicket("u-flood", "p1", `/${i}`, { now: now + i })
    }
    const victimRes = redeem(victimTicket.embedUrl, now + 100)
    expect(victimRes.status).toBe(302)

    // 5. Rate limit: 60 mints/minute allowed, 61st throws 429 rate_limited
    resetPageEmbedStateForTest()
    for (let i = 0; i < 60; i++) {
      mintPageEmbedTicket("u-rate", "p1", "/", { now: now + i })
    }
    try {
      mintPageEmbedTicket("u-rate", "p1", "/", { now: now + 60 })
      throw new Error("expected rate limit")
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError)
      expect((err as HttpError).status).toBe(429)
      expect((err as HttpError).code).toBe("rate_limited")
    }
    // Another user is unaffected by u-rate's rate limit
    expect(mintPageEmbedTicket("u-other", "p1", "/", { now: now + 60 }).embedUrl).toBeTruthy()
    resetPageEmbedStateForTest()
    revokeUserPluginPageAccess("u-victim")
    revokeUserPluginPageAccess("u-flood")
    revokeUserPluginPageAccess("u-rate")
    revokeUserPluginPageAccess("u-other")
  })
})

test("Desktop grants bootstrap one document, retire live streams and close only their own socket", async () => {
  const previous = process.env.OPEN_BOT_DESKTOP_MODE
  process.env.OPEN_BOT_DESKTOP_MODE = "1"
  const original = globalThis.fetch
  const binding = {
    userId: "desk-user",
    pluginId: "stock-pro",
    revision: "r",
    sessionHash: "h",
  }
  const db = {
    desktopFrameAuthorized: () => true,
    installedPlugin: () => ({
      pluginId: "stock-pro",
      enabled: true,
      manifest: { dashboard: { pages: { entry: "server.ts" } } },
    }),
    getSetting: () => null,
  } as never
  const lease = new DesktopLease(db, binding)
  const other = new DesktopLease(db, binding)
  const mint = (grant: DesktopLease) =>
    mintPageFrameToken(
      binding.userId,
      binding.pluginId,
      "/",
      Date.now(),
      undefined,
      false,
      false,
      undefined,
      grant,
    )
  const a = mint(lease)
  const b = mint(other)
  registerPageTokenForTests(binding.userId, binding.pluginId, "page-token")
  const closed: string[] = []
  const unsubscribes: Array<() => void> = []
  const server = {
    upgrade: (
      req: Request,
      {
        data,
      }: {
        data: { onOpen: (close: () => void) => boolean; onClose: () => void }
      },
    ) => {
      unsubscribes.push(data.onClose)
      return data.onOpen(() => closed.push(req.url))
    },
  } as never
  let streamSignal: AbortSignal | null = null
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    options?: RequestInit,
  ) => {
    if (String(input).endsWith("/healthz")) return new Response("ok")
    if (String(input).endsWith("/events")) {
      streamSignal = options?.signal ?? null
      return new Response("sample", {
        headers: { "content-type": "text/event-stream" },
      })
    }
    return new Response("<html><head></head></html>", {
      headers: { "content-type": "text/html" },
    })
  }) as unknown as typeof fetch
  function proxy(url: string, headers: Record<string, string>) {
    const target = new URL(url, "https://host")
    return proxyPluginPageFrame(
      new Request(target, { headers }),
      target,
      db,
      {} as never,
      server,
    )
  }
  try {
    const proof = lease.proof!
    expect(await (await proxy(a.frameUrl, {}))?.text()).not.toContain(proof)
    const nav = { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }
    const response = await proxy(a.frameUrl, nav)
    expect(response?.status).toBe(200)
    expect(response?.headers.get("content-security-policy")).toContain(
      "sandbox",
    )
    expect(response?.headers.get("cache-control")).toBe("no-store")
    const page = await response?.text()
    expect(page).toContain(proof)
    expect(page).not.toContain(lease.handle)
    expect((await proxy(a.frameUrl, nav))?.status).toBe(401)
    for (const grant of [a, b]) {
      expect(
        await proxy(grant.frameUrl, { upgrade: "websocket" }),
      ).toBeUndefined()
    }
    expect((await proxy(a.frameUrl + "events", {}))?.status).toBe(200)
    expect(streamSignal).toHaveProperty("aborted", false)
    lease.retire()
    expect(streamSignal).toHaveProperty("aborted", true)
    expect(closed).toEqual([new URL(a.frameUrl, "https://host").href])
    expect((await proxy(a.frameUrl, {}))?.status).toBe(401)
    expect((await proxy(b.frameUrl, nav))?.status).toBe(200)
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe()
    lease.retire()
    other.retire()
    globalThis.fetch = original
    if (previous === undefined) delete process.env.OPEN_BOT_DESKTOP_MODE
    else process.env.OPEN_BOT_DESKTOP_MODE = previous
  }
})

describe("embedded dashboard surface isolation and passive mode", () => {
  test("proxyPluginPage with x-open-bot-passive: 1 returns 503 desktop_asleep without waking sleeping desktop", async () => {
    clearPluginPageState()
    shCalls.length = 0
    wakeDesktopCalls = 0
    phase = "sleeping"
    const row = {
      pluginId: "stock-pro",
      enabled: true,
      manifest: { dashboard: { pages: { entry: "server.ts" } } },
    } as unknown as InstalledPlugin
    const db = {
      installedPlugin: (_userId: string, pluginId: string) =>
        pluginId === "stock-pro" ? row : null,
      getSetting: () => null,
      desktop: () => ({}),
      touchDesktop: () => {},
    } as never
    try {
      const res = await proxyPluginPage(
        new Request("http://x/api/pages/stock-pro/data", {
          headers: { "x-open-bot-passive": "1" },
        }),
        new URL("http://x/api/pages/stock-pro/data"),
        db,
        { id: "u1" } as unknown as User,
        { emit() {} } as never,
        { upgrade: () => false } as never,
      )
      expect(res?.status).toBe(503)
      expect(await res?.json()).toEqual({
        error: "desktop_asleep",
        code: "plugin_page_desktop",
        phase: "sleeping",
      })
      expect(wakeDesktopCalls).toBe(0)
    } finally {
      clearPluginPageState()
      phase = "running"
    }
  })

  test("hostSurface grants enforce opaque CSP sandbox, no-store, no-referrer, Sec-Fetch-Dest document rejection, and strip thread headers even when OPEN_BOT_PAGES_ORIGIN is set", async () => {
    clearPluginPageState()
    const prevPagesOrigin = process.env.OPEN_BOT_PAGES_ORIGIN
    process.env.OPEN_BOT_PAGES_ORIGIN = "https://pages.open-bot.test"
    const originalFetch = globalThis.fetch
    const seenHeaders: Headers[] = []
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input).endsWith("/healthz")) return new Response("ok")
      seenHeaders.push(new Headers(init?.headers))
      return new Response("<!doctype html><html><body>ok</body></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    }) as unknown as typeof fetch

    const row = {
      pluginId: "stock-pro",
      enabled: true,
      manifest: { dashboard: { pages: { entry: "server.ts" } } },
    } as unknown as InstalledPlugin
    const db = {
      installedPlugin: (_userId: string, pluginId: string) =>
        pluginId === "stock-pro" ? row : null,
      getSetting: () => null,
      desktop: () => ({}),
      touchDesktop: () => {},
    } as never
    const hub = { emit() {} } as never
    const upgradedHeaders: Record<string, string>[] = []
    const server = {
      upgrade: (_req: Request, opts?: { data?: { headers?: Record<string, string> } }) => {
        if (opts?.data?.headers) upgradedHeaders.push(opts.data.headers)
        return true
      },
    } as never

    try {
      const minted = mintPageFrameToken(
        "u1",
        "stock-pro",
        "/",
        Date.now(),
        undefined,
        false,
        false,
        undefined,
        undefined,
        { hostSurface: "embed", embedSlot: "home" },
      )
      expect(minted.isolated).toBe(false)

      // Top-level document navigation is rejected with 403 on hostSurface
      const topLevel = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${minted.token}/`, {
          headers: { "Sec-Fetch-Dest": "Document" },
        }),
        new URL(`http://x/api/pages/_frame/${minted.token}/`),
        db,
        hub,
        server,
      )
      expect(topLevel?.status).toBe(403)

      // Iframe request succeeds with unconditional opaque sandbox + no-store + no-referrer, and drops x-open-bot-thread
      const framed = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${minted.token}/`, {
          headers: {
            origin: "null",
            "sec-fetch-dest": "iframe",
            "x-open-bot-thread": "ses_forged",
          },
        }),
        new URL(`http://x/api/pages/_frame/${minted.token}/`),
        db,
        hub,
        server,
      )
      expect(framed?.status).toBe(200)
      expect(framed?.headers.get("content-security-policy")).toContain(
        "sandbox allow-scripts allow-forms allow-popups",
      )
      expect(framed?.headers.get("content-security-policy")).not.toContain(
        "allow-same-origin",
      )
      expect(framed?.headers.get("cache-control")).toBe("no-store")
      expect(framed?.headers.get("referrer-policy")).toBe("no-referrer")
      expect(seenHeaders.at(-1)?.get("x-open-bot-thread")).toBeNull()

      // WebSocket upgrade also strips x-open-bot-thread on hostSurface
      const wsRes = await proxyPluginPageFrame(
        new Request(`http://x/api/pages/_frame/${minted.token}/ws`, {
          headers: {
            upgrade: "websocket",
            "x-open-bot-thread": "ses_forged_ws",
          },
        }),
        new URL(`http://x/api/pages/_frame/${minted.token}/ws`),
        db,
        hub,
        server,
      )
      expect(wsRes).toBeUndefined()
      expect(upgradedHeaders.at(-1)?.["x-open-bot-thread"]).toBeUndefined()
    } finally {
      globalThis.fetch = originalFetch
      clearPluginPageState()
      if (prevPagesOrigin === undefined) delete process.env.OPEN_BOT_PAGES_ORIGIN
      else process.env.OPEN_BOT_PAGES_ORIGIN = prevPagesOrigin
    }
  })
})
