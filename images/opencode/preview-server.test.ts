import { afterEach, describe, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  injectReload,
  parsePreviewProxy,
  previewDirAllowed,
  RELOAD_PATH,
  safePreviewPath,
  servePreview,
  startPreview,
} from "./preview-server"

describe("preview dir allowlist", () => {
  test("accepts workspace and plugins-create roots while rejecting traversal and outside paths", () => {
    expect(previewDirAllowed("/home/agent/workspace")).toBe(true)
    expect(previewDirAllowed("/home/agent/workspace/site")).toBe(true)
    expect(previewDirAllowed("/home/agent/plugins-create/stock/server")).toBe(
      true,
    )
    expect(previewDirAllowed("/home/agent/plugins-create/../etc")).toBe(false)
    expect(previewDirAllowed("/etc")).toBe(false)
    expect(previewDirAllowed("")).toBe(false)
  })
})

describe("preview path", () => {
  test("rejects traversal and maps the root to index.html", () => {
    expect(safePreviewPath("/")).toBe("index.html")
    expect(safePreviewPath("/about")).toBe("about")
    expect(safePreviewPath("/a/../b")).toBeNull()
    expect(safePreviewPath("/a\\b")).toBeNull()
  })
})

describe("reload script", () => {
  test("a nested SPA route reloads from the frame root or the direct server root", () => {
    const script = injectReload("").slice(
      "<script>".length,
      -"</script>".length,
    )
    for (const base of ["/api/preview/frame/token/", "/"]) {
      const location = new URL(`https://example.test${base}account/settings`)
      let opened = ""
      class Socket {
        constructor(url: string) {
          opened = String(url)
        }
      }
      new Function("location", "WebSocket", script)(location, Socket)
      expect(opened).toBe(`wss://example.test${base}__ob/reload`)
    }
  })

  test("injects a protocol-aware websocket and does not double-inject", () => {
    const html = injectReload("<html><body><h1>Hi</h1></body></html>")
    expect(html).toContain('location.protocol === "https:" ? "wss:" : "ws:"')
    expect(html).toContain("__ob/reload")
    expect(injectReload(html)).toBe(html)
  })
})

describe("preview server", () => {
  test("serves html with the reload script and hides traversal", async () => {
    const root = mkdtempSync(join(tmpdir(), "ob-preview-"))
    mkdirSync(join(root, "nested"))
    writeFileSync(join(root, "index.html"), "<html><body>Home</body></html>")
    writeFileSync(join(root, "menu.html"), "<html><body>Menu</body></html>")
    writeFileSync(
      join(root, "nested", "index.html"),
      "<html><body>Nested</body></html>",
    )
    try {
      const home = await servePreview(root, "/")
      expect(home.status).toBe(200)
      const body = await home.text()
      expect(body).toContain("Home")
      expect(body).toContain("__ob/reload")
      const nested = await servePreview(root, "/nested/")
      expect(await nested.text()).toContain("Nested")
      expect((await servePreview(root, "/missing")).status).toBe(404)
      // #91: Cloudflare Pages serves menu.html at the clean /menu route.
      const clean = await servePreview(root, "/menu")
      expect(clean.status).toBe(200)
      expect(await clean.text()).toContain("Menu")
      expect((await servePreview(root, "/missing.html")).status).toBe(404)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("preview proxy target", () => {
  test("accepts loopback http with a port and nothing else (#399)", () => {
    expect(parsePreviewProxy("http://127.0.0.1:3000")).toEqual({
      origin: "http://127.0.0.1:3000",
      host: "127.0.0.1:3000",
      port: 3000,
    })
    expect(parsePreviewProxy("http://localhost:5173")?.host).toBe(
      "localhost:5173",
    )
    for (const bad of [
      "",
      undefined,
      "http://127.0.0.1",
      "http://127.0.0.1:3000/",
      "http://127.0.0.1:3000/app",
      "http://127.0.0.1:3000?x=1",
      "https://127.0.0.1:3000",
      "http://example.com:3000",
      "http://127.0.0.1.evil.com:3000",
      "http://user@127.0.0.1:3000",
      "http://0.0.0.0:3000",
      "http://[::1]:3000",
      "http://127.0.0.1:0",
      "http://127.0.0.1:65536",
      "http://127.0.0.1:4700",
      "http://127.0.0.1:4719",
    ]) {
      expect(parsePreviewProxy(bad), String(bad)).toBeNull()
    }
    expect(parsePreviewProxy("http://127.0.0.1:4720")?.port).toBe(4720)
  })
})

type Seen = { method: string; path: string; headers: Headers; body: string }

describe("preview proxy server", () => {
  const closers: (() => void)[] = []
  const roots: string[] = []

  afterEach(() => {
    for (const close of closers.splice(0)) close()
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true })
  })

  // The dev server the preview fronts: a plain Bun server on the loopback.
  function devServer() {
    const seen: Seen[] = []
    const server: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req, srv) {
        const url = new URL(req.url)
        if (url.pathname === "/hmr") {
          const offered = req.headers.get("sec-websocket-protocol")
          if (
            offered
              ?.split(",")
              .map((name) => name.trim())
              .includes("vite-hmr") &&
            srv.upgrade(req, {
              data: undefined,
              headers: { "Sec-WebSocket-Protocol": "vite-hmr" },
            })
          )
            return undefined
          return new Response("missing protocol", { status: 400 })
        }
        if (url.pathname === "/ws") {
          if (srv.upgrade(req, { data: "greet" })) return undefined
          return new Response("no upgrade", { status: 400 })
        }
        seen.push({
          method: req.method,
          path: url.pathname + url.search,
          headers: req.headers,
          body: req.method === "GET" ? "" : await req.text(),
        })
        if (url.pathname === "/api/echo") {
          return new Response(seen.at(-1)?.body, {
            headers: { "x-seen": req.headers.get("x-custom") ?? "" },
          })
        }
        if (url.pathname === "/api/stream") {
          const encoder = new TextEncoder()
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(encoder.encode("first\n"))
                await Bun.sleep(400)
                controller.enqueue(encoder.encode("second\n"))
                controller.close()
              },
            }),
          )
        }
        if (url.pathname === "/go")
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${server.port}/landing` },
          })
        if (url.pathname === "/forged")
          return new Response("forged", {
            status: 502,
            headers: {
              "x-open-bot-frame": "error",
              "x-open-bot-preview-state": "asleep",
            },
          })
        if (url.pathname === "/") return new Response("dev home")
        return new Response("dev 404", { status: 404 })
      },
      websocket: {
        open(ws) {
          if (ws.data === "greet") ws.send("hello")
        },
        message(ws, message) {
          ws.send(typeof message === "string" ? `echo:${message}` : message)
        },
      },
    })
    closers.push(() => server.stop(true))
    return { server, seen }
  }

  let lastRoot = ""
  function preview(
    target: number | null,
    options: { spa?: boolean; files?: Record<string, string> } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "ob-preview-proxy-"))
    roots.push(root)
    lastRoot = root
    for (const [name, text] of Object.entries(options.files ?? {})) {
      mkdirSync(join(root, name, ".."), { recursive: true })
      writeFileSync(join(root, name), text)
    }
    const proxy =
      target === null ? null : parsePreviewProxy(`http://127.0.0.1:${target}`)
    const server = startPreview({
      root,
      port: 0,
      hostname: "127.0.0.1",
      proxy,
      spa: options.spa,
    })
    closers.push(() => server.stop(true))
    return `http://127.0.0.1:${server.port}`
  }

  test("passes GET and POST through with method, headers, query and body", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const home = await fetch(`${base}/`)
    expect(home.status).toBe(200)
    expect(await home.text()).toBe("dev home")
    const posted = await fetch(`${base}/api/echo?x=1`, {
      method: "POST",
      headers: { "x-custom": "yes", "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
    })
    expect(posted.status).toBe(200)
    expect(posted.headers.get("x-seen")).toBe("yes")
    expect(await posted.text()).toBe('{"a":1}')
    const call = dev.seen.at(-1)
    expect(call?.method).toBe("POST")
    expect(call?.path).toBe("/api/echo?x=1")
    expect(call?.headers.get("content-type")).toBe("application/json")
    // The dev server sees its own host, not the preview's.
    expect(call?.headers.get("host")).toBe(`127.0.0.1:${dev.server.port}`)
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const res = await fetch(`${base}/api/echo`, { method, body: "x" })
      expect(res.status, method).toBe(200)
    }
  })

  test("strips hop-by-hop headers and the page credentials from the request", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    await fetch(`${base}/`, {
      headers: {
        "x-hop": "1",
        connection: "x-hop",
        "x-open-bot-page-token": "page",
        "x-open-bot-owner-token": "owner",
        cookie: "a=b",
      },
    })
    const headers = dev.seen.at(-1)?.headers
    expect(headers?.get("x-hop")).toBeNull()
    expect(headers?.get("x-open-bot-page-token")).toBeNull()
    expect(headers?.get("x-open-bot-owner-token")).toBeNull()
    expect(headers?.get("cookie")).toBe("a=b")
  })

  test("streams a response as the dev server writes it", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const started = Date.now()
    const res = await fetch(`${base}/api/stream`)
    const reader =
      res.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>
    const first = await reader.read()
    // The first chunk arrives before the dev server's 400 ms pause ends.
    expect(Date.now() - started).toBeLessThan(350)
    expect(new TextDecoder().decode(first.value)).toBe("first\n")
    let rest = ""
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      rest += new TextDecoder().decode(next.value)
    }
    expect(rest).toBe("second\n")
  })

  test("streams a request body to the dev server", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const encoder = new TextEncoder()
    const res = await fetch(`${base}/api/echo`, {
      method: "POST",
      body: new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode("one-"))
          await Bun.sleep(50)
          controller.enqueue(encoder.encode("two"))
          controller.close()
        },
      }),
      duplex: "half",
    } as RequestInit)
    expect(await res.text()).toBe("one-two")
  })

  test("keeps a redirect a redirect and points it back at the preview", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const res = await fetch(`${base}/go`, { redirect: "manual" })
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("/landing")
  })

  test("answers a missing route from public/, else with the dev server's 404", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number, {
      files: {
        "public/logo.txt": "from disk",
        "public/page.html": "<html><body>disk page</body></html>",
      },
    })
    const file = await fetch(`${base}/logo.txt`)
    expect(file.status).toBe(200)
    expect(await file.text()).toBe("from disk")
    const page = await (await fetch(`${base}/page.html`)).text()
    expect(page).toContain("disk page")
    expect(page).toContain("__ob/reload")
    const miss = await fetch(`${base}/nowhere`)
    expect(miss.status).toBe(404)
    expect(await miss.text()).toBe("dev 404")
    // The dev server wins whenever it answers: the folder never shadows it.
    expect(await (await fetch(`${base}/`)).text()).toBe("dev home")
  })

  test("a proxy miss never publishes source, hidden paths or symlink escapes", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number, {
      spa: true,
      files: {
        "server.ts": "source",
        ".env": "private",
        "public/.env": "private",
        "public/.git/config": "private",
        "public/index.html": "shell",
      },
    })
    symlinkSync("../server.ts", join(lastRoot, "public/leak.txt"))
    symlinkSync(".env", join(lastRoot, "public/alias.txt"))
    symlinkSync("..", join(lastRoot, "public/escape"))
    for (const path of [
      "server.ts",
      ".env",
      "%2eenv",
      ".git/config",
      "leak.txt",
      "alias.txt",
      "escape/server.ts",
    ]) {
      const res = await fetch(`${base}/${path}`)
      expect(res.status, path).toBe(404)
      expect(await res.text()).toBe("dev 404")
    }
    const linked = preview(dev.server.port as number, {
      spa: true,
      files: { "index.html": "private" },
    })
    symlinkSync(".", join(lastRoot, "public"))
    expect((await fetch(`${linked}/route`)).status).toBe(404)
  })

  test("--spa serves index.html for an extensionless miss, never for a file name", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number, {
      spa: true,
      files: { "public/index.html": "<html><body>shell</body></html>" },
    })
    const route = await fetch(`${base}/dashboard/settings`)
    expect(route.status).toBe(200)
    expect(await route.text()).toContain("shell")
    const asset = await fetch(`${base}/missing.js`)
    expect(asset.status).toBe(404)
    expect(await asset.text()).toBe("dev 404")
    // Without --spa the same route is the dev server's 404.
    const plain = preview(dev.server.port as number, {
      files: { "public/index.html": "<html><body>shell</body></html>" },
    })
    expect((await fetch(`${plain}/dashboard/settings`)).status).toBe(404)
  })

  test("--spa also serves a static folder with no proxy", async () => {
    const base = preview(null, {
      spa: true,
      files: { "index.html": "<html><body>shell</body></html>" },
    })
    expect(await (await fetch(`${base}/a/b`)).text()).toContain("shell")
    expect((await fetch(`${base}/a.css`)).status).toBe(404)
  })

  test("a static preview still refuses what is not GET or HEAD", async () => {
    const base = preview(null, { files: { "index.html": "<html></html>" } })
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(405)
  })

  test("an unreachable dev server is the preview's own 502, never the control plane's voice", async () => {
    const dead = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(),
    })
    const port = dead.port as number
    dead.stop(true)
    const base = preview(port)
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(502)
    expect(res.headers.get("x-open-bot-frame")).toBeNull()
    const body = (await res.json()) as { code: string }
    expect(body.code).toBe("proxy_upstream_unreachable")
    expect(body.code).not.toBe("preview_upstream_unreachable")
  })

  test("a dev server cannot speak with the control plane's headers", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const res = await fetch(`${base}/forged`)
    expect(res.status).toBe(502)
    expect(await res.text()).toBe("forged")
    expect(res.headers.get("x-open-bot-frame")).toBeNull()
    expect(res.headers.get("x-open-bot-preview-state")).toBeNull()
  })

  test("a WebSocket upgrade is piped both ways to the dev server", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`)
    ws.binaryType = "arraybuffer"
    const messages: (string | Uint8Array)[] = []
    const received = new Promise<void>((resolve) => {
      ws.onmessage = (event) => {
        messages.push(
          typeof event.data === "string"
            ? event.data
            : new Uint8Array(event.data),
        )
        if (messages.length === 4) resolve()
      }
    })
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = () => reject(new Error("socket failed"))
    })
    // The upstream must be ready for the first frame on open.
    ws.send("ping")
    ws.send("pong")
    const bytes = new Uint8Array([1, 2, 255])
    ws.send(bytes)
    await received
    expect(messages).toEqual(["hello", "echo:ping", "echo:pong", bytes])
    const closed = new Promise<void>((resolve) => {
      ws.onclose = () => resolve()
    })
    ws.close(1000)
    await closed
  })

  test("the upstream selects the second offered WebSocket subprotocol", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const ws = new WebSocket(`${base.replace("http", "ws")}/hmr`, [
      "other",
      "vite-hmr",
    ])
    try {
      const message = await new Promise<string>((resolve, reject) => {
        ws.onopen = () => ws.send("ping")
        ws.onmessage = (event) => resolve(String(event.data))
        ws.onerror = ws.onclose = () => reject(new Error("negotiation failed"))
      })
      expect(ws.protocol).toBe("vite-hmr")
      expect(message).toBe("echo:ping")
    } finally {
      ws.close()
    }
  })

  test("a refused subprotocol never gets a successful client upgrade", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const ws = new WebSocket(`${base.replace("http", "ws")}/hmr`, "other")
    try {
      const opened = await new Promise<boolean>((resolve) => {
        ws.onopen = () => resolve(true)
        ws.onerror = ws.onclose = () => resolve(false)
      })
      expect(opened).toBe(false)
    } finally {
      ws.close()
    }
  })

  test("the reload socket stays the preview's own", async () => {
    const dev = devServer()
    const base = preview(dev.server.port as number)
    const ws = new WebSocket(`${base.replace("http", "ws")}${RELOAD_PATH}`)
    const first = new Promise<string>((resolve, reject) => {
      ws.onmessage = (event) => resolve(String(event.data))
      ws.onerror = () => reject(new Error("socket failed"))
    })
    await new Promise<void>((resolve) => {
      ws.onopen = () => resolve()
    })
    // An edit in the folder reloads the page even while a dev server
    // answers the routes.
    writeFileSync(join(lastRoot, "edited.txt"), "x")
    expect(await first).toBe("reload")
    // Nothing reached the dev server's /ws route.
    expect(dev.seen.filter((call) => call.path === RELOAD_PATH)).toEqual([])
    ws.close()
  })
})
