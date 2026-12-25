import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pluginFrameBridge } from "../apps/control/src/plugin-frame-bridge"
import { FRAME_STORAGE_SHIM } from "../apps/control/src/plugin-frame-proxy"

const cli = join(import.meta.dir, "plugin-dev.ts")
let cwd: string
const children: Bun.Subprocess[] = []

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "plugin-dev-test-"))
})

afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      child.kill()
    } catch {}
    await child.exited.catch(() => {})
  }
  rmSync(cwd, { recursive: true, force: true })
})

async function spawnDev(
  script: string,
  dir: string,
  ...args: string[]
): Promise<{ report: Record<string, any>; child: Bun.Subprocess }> {
  return spawnDevWithEnv(script, dir, {}, ...args)
}

async function spawnDevWithEnv(
  script: string,
  dir: string,
  extraEnv: Record<string, string>,
  ...args: string[]
): Promise<{ report: Record<string, any>; child: Bun.Subprocess }> {
  const child = Bun.spawn([process.execPath, script, "dev", dir, ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  })
  children.push(child)
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(500).then(() => null),
    ])
    if (chunk === null) {
      if (child.exitCode !== null) break
      continue
    }
    if (chunk.done) break
    buf += decoder.decode(chunk.value, { stream: true })
    if (buf.includes("\n")) break
  }
  reader.releaseLock()
  const line = buf.trim().split("\n")[0] ?? ""
  const report = JSON.parse(line)
  return { report, child }
}

function makeStockCopy(poisonServer = false) {
  const dir = join(cwd, "test plugin")
  cpSync(join(import.meta.dir, "../examples/stock-dashboard"), dir, {
    recursive: true,
  })
  const app = join(dir, "server/app.ts")
  const ranFile = join(cwd, "ran")
  if (poisonServer) {
    writeFileSync(app, 'console.log("original-source")')
    writeFileSync(
      join(dir, "server/server.ts"),
      `await Bun.write(${JSON.stringify(ranFile)}, "ran")`,
    )
  }
  return { dir, app, ranFile }
}

test("service tests return reproducible source pins without executing worker code", () => {
  const dir = join(cwd, "accounting")
  cpSync(join(import.meta.dir, "../examples/plugin-services/accounting"), dir, {
    recursive: true,
  })
  const file = join(dir, "v1.ts")
  const code =
    'throw Error("must not execute"); export default { quote: () => ({total: 1}) }'
  writeFileSync(file, code)
  const run = () => Bun.spawnSync([process.execPath, cli, "test", dir], { cwd })
  const output = run()
  expect(output.exitCode).toBe(0)
  const report = JSON.parse(output.stdout.toString())
  expect(report.mode).toBe("service")
  expect(report.workers[0].pin).toBe(
    "accounting@3.0.0/v1.ts=" +
      new Bun.CryptoHasher("sha256").update(code).digest("hex"),
  )
  for (const bad of [
    'import "./other.ts"; export default {}',
    "export const x = 1",
    "export default {",
  ]) {
    writeFileSync(file, bad)
    expect(run().exitCode).toBe(1)
  }
})

describe("static test & UI-only (--no-server) mode", () => {
  test("test reports static build and schema failures as JSON without executing server.ts", () => {
    const { dir, app, ranFile } = makeStockCopy(true)
    function check(ok: boolean) {
      const run = Bun.spawnSync([process.execPath, cli, "test", dir], { cwd })
      expect(run.exitCode, run.stdout.toString()).toBe(ok ? 0 : 1)
      const report = JSON.parse(run.stdout.toString())
      expect(report.ok).toBe(ok)
      return report
    }
    expect(check(true)).toMatchObject({
      pluginId: "stock-dashboard",
      mode: "fullstack",
      hasDatabase: true,
    })
    writeFileSync(app, "const bad = ;")
    expect(check(false).error).toContain("build")
    const path = join(dir, "open-bot.plugin.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.dashboard.database.tables = []
    writeFileSync(path, JSON.stringify(manifest))
    expect(check(false).error).toContain("database")
    expect(existsSync(ranFile)).toBe(false)
  })

  test("UI-only (--no-server) keeps secret routes, opaque frame and parent-only disposable SQL across reloads without executing server.ts", async () => {
    const { dir, app, ranFile } = makeStockCopy(true)
    const { report } = await spawnDev(cli, dir, "--no-server")
    expect(report.ok, JSON.stringify(report)).toBe(true)
    expect(report.mode).toBe("ui")
    const url = new URL(report.url)
    const get = (p: string) => fetch(new URL(p, url))
    const post = (
      body: unknown,
      origin = url.origin,
      type = "application/json",
    ) =>
      fetch(new URL("db", url), {
        method: "POST",
        headers: { origin, "content-type": type },
        body: JSON.stringify(body),
      })

    expect((await get("/")).status).toBe(404)
    expect((await get("server/server.ts")).status).toBe(404)
    expect((await fetch(url, { headers: { host: "example.org" } })).status).toBe(
      403,
    )
    const shellHtml = await (await get("")).text()
    expect(shellHtml).toContain('sandbox="allow-scripts allow-forms allow-popups"')
    const frame = await get("frame?obthread=test")
    expect(frame.headers.get("content-security-policy")).toContain(
      "sandbox allow-scripts;",
    )
    const html = await frame.text()
    expect(html).toContain("original-source")
    expect(html.indexOf(pluginFrameBridge({ db: true }))).toBe(
      html.indexOf("<script"),
    )

    const status = { type: "db-status" }
    for (const origin of ["null", "", "https://example.org"])
      expect((await post(status, origin)).status).toBe(403)
    expect((await post(status, url.origin, "text/plain")).status).toBe(403)
    expect(await (await post(status)).json()).toEqual({
      ok: true,
      value: { status: "ready" },
    })
    const insert = {
      sql: "INSERT INTO notes (id, thread_id) VALUES (?, ?)",
      params: ["abc", "test"],
    }
    expect(
      await (await post({ type: "db-write", stmts: [insert] })).json(),
    ).toMatchObject({ ok: true, value: { seq: 1, results: [{ changes: 1 }] } })
    writeFileSync(app, 'console.log("modified-source")')
    expect(await (await get("revision")).json()).not.toEqual({
      revision: report.revision,
    })
    expect(await (await get("frame")).text()).toContain("modified-source")
    expect(
      await (await post({ type: "db-query", sql: "SELECT id FROM notes" })).json(),
    ).toEqual({ ok: true, value: [{ id: "abc" }] })
    expect(existsSync(ranFile)).toBe(false)
  })
})

describe("fullstack framed simulator (examples/stock-dashboard)", () => {
  test("proxies frame HTTP + CORS preflight + WS + shared killable DB + probe + diagnostics + security boundaries", async () => {
    const { dir } = makeStockCopy(false)
    const { report } = await spawnDev(cli, dir, "--frozen", "--port", "0")
    expect(report.ok, JSON.stringify(report)).toBe(true)
    expect(report.mode).toBe("fullstack")
    expect(report.framePrefix).toMatch(/^\/api\/pages\/_frame\/[A-Za-z0-9_-]{43,}\/$/)
    // Never leaks page/owner credentials on stdout.
    expect(JSON.stringify(report)).not.toContain("pageToken")
    expect(JSON.stringify(report)).not.toContain("ownerToken")

    const shellUrl = new URL(report.url)
    const origin = shellUrl.origin
    const frameBase = new URL(report.framePrefix, origin)

    // Shell sets Referrer-Policy: no-referrer and ?stage=1 does not mutate server state.
    const stageRes = await fetch(report.stageUrl)
    expect(stageRes.status).toBe(200)
    expect(stageRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(await stageRes.text()).toContain('<body data-stage="1">')

    const normalRes = await fetch(shellUrl)
    expect(await normalRes.text()).not.toContain('<body data-stage="1">')

    // Frame root injects FRAME_STORAGE_SHIM, window.openbot bridge, <base>, and CORS headers.
    const docRes = await fetch(frameBase, { headers: { origin: "null" } })
    expect(docRes.status).toBe(200)
    expect(docRes.headers.get("access-control-allow-origin")).toBe("null")
    expect(docRes.headers.get("access-control-allow-credentials")).toBe("true")
    expect(docRes.headers.get("cache-control")).toBe("no-store")
    const docHtml = await docRes.text()
    expect(docHtml).toContain(FRAME_STORAGE_SHIM)
    expect(docHtml).toContain("window.__openBotBoot")
    expect(docHtml).toContain(`<base href="${report.framePrefix}">`)

    // HEAD keep-alive translated to GET, headers-only.
    const headRes = await fetch(frameBase, {
      method: "HEAD",
      headers: { origin: "null" },
    })
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe("")

    // OPTIONS CORS preflight + POST /api/items with Origin: null.
    const preflight = await fetch(new URL("api/items", frameBase), {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("null")
    expect(preflight.headers.get("access-control-allow-headers")).toBe(
      "content-type",
    )

    const added = await fetch(new URL("api/items", frameBase), {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json" },
      body: JSON.stringify({ name: "Sprocket", qty: 5 }),
    })
    expect(added.status).toBe(201)
    expect(await added.json()).toMatchObject({
      item: { name: "Sprocket", qty: 5 },
    })

    // Synced DB convergence: write via window.openbot.db (/db), read via page server (/api/notes).
    const writeRes = await fetch(new URL("db", shellUrl), {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        type: "db-write",
        stmts: [
          {
            sql: "INSERT INTO notes (id, thread_id, body, updated_at) VALUES (?, ?, ?, ?)",
            params: ["n1", "dev-a", "hello from bridge", 1000],
          },
        ],
      }),
    })
    expect(await writeRes.json()).toMatchObject({ ok: true, value: { seq: 1 } })

    const notesRes = await fetch(new URL("api/notes", frameBase), {
      headers: { origin: "null", "x-open-bot-thread": "dev-a" },
    })
    expect(notesRes.status).toBe(200)
    expect(await notesRes.json()).toEqual({
      notes: [{ id: "n1", body: "hello from bridge" }],
    })

    // Probe validates kind: "page" dataUrl, action-badge, and mentions.
    const probeRes = await fetch(report.probeUrl)
    expect(probeRes.status).toBe(200)
    expect(await probeRes.json()).toMatchObject({
      ok: true,
      pages: [{ id: "summary", ok: true, status: 200 }],
      badges: [{ action: "open-notes", ok: true, status: 200, count: 1 }],
      mentions: [{ section: "stock", ok: true, status: 200 }],
    })

    // WebSocket /api/live connects in owner mode, receives initial snapshot, and revokes on expired.
    const wsUrl = new URL("api/live", frameBase)
    wsUrl.protocol = "ws:"
    const ws = new WebSocket(wsUrl.toString())
    const firstMsg = await new Promise<string>((resolve, reject) => {
      ws.onmessage = (e) => resolve(String(e.data))
      ws.onerror = () => reject(new Error("ws error"))
      setTimeout(() => reject(new Error("ws timeout")), 5000)
    })
    expect(JSON.parse(firstMsg).items.some((i: any) => i.name === "Sprocket")).toBe(
      true,
    )

    for (const [palette, expected] of [["forest", "forest"], ["missing", "forest"], ["", ""]]) {
      const change = await fetch(report.controlUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ palette }),
      })
      expect(await change.json()).toMatchObject({ state: { palette: expected }, reloaded: false })
    }

    const closedPromise = new Promise<number>((resolve) => {
      ws.onclose = (e) => resolve(e.code)
    })
    const expireRes = await fetch(report.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authMode: "expired" }),
    })
    expect(expireRes.status).toBe(200)
    expect(await closedPromise).toBe(1008)
    expect((await fetch(new URL("api/items", frameBase))).status).toBe(401)

    // Public authMode omits owner token -> /api/live answers 403.
    await fetch(report.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authMode: "public" }),
    })
    const livePub = await fetch(new URL("api/live", frameBase), {
      headers: { origin: "null" },
    })
    expect(livePub.status).toBe(403)

    // Escaped root fetch returns 401 with NO CORS headers and is recorded in diagnostics.
    const escaped = await fetch(new URL("/api/items", origin), {
      headers: { origin: "null" },
    })
    expect(escaped.status).toBe(401)
    expect(escaped.headers.get("access-control-allow-origin")).toBeNull()

    // Security checks: opaque origin rejected on shell routes; any origin rejected on /api/plugins/db/*.
    expect(
      (await fetch(report.diagnosticsUrl, { headers: { origin: "null" } }))
        .status,
    ).toBe(403)
    expect(
      (
        await fetch(report.controlUrl, {
          method: "POST",
          headers: {
            origin: "null",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(report.controlUrl, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "{}",
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(new URL("/api/plugins/db/query", origin), {
          method: "POST",
          headers: { origin: "null", "content-type": "application/json" },
          body: JSON.stringify({ sql: "SELECT 1" }),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(new URL("/api/plugins/db/query", origin), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sql: "SELECT 1" }),
        })
      ).status,
    ).toBe(401)

    // Bridge-event sets bridgeReady=true, and diagnostics/clear preserves bridgeReady.
    await fetch(new URL("bridge-event", shellUrl), {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ dir: "in", type: "ob-ready", ok: true }),
    })
    const diagBefore = await (await fetch(report.diagnosticsUrl)).json()
    expect(diagBefore.summary.escapedCount).toBe(1)
    expect(diagBefore.summary.bridgeReady).toBe(true)

    const cleared = await fetch(new URL("diagnostics/clear", shellUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(await cleared.json()).toEqual({ ok: true, bridgeReady: true })
    const diagAfter = await (await fetch(report.diagnosticsUrl)).json()
    expect(diagAfter.summary.escapedCount).toBe(0)
    expect(diagAfter.summary.bridgeReady).toBe(true)
    expect(diagAfter.summary.ok).toBe(true)
  })

  test("stages lazy vendor files[] with frozen flat names and enforces publicRoutes in public mode", async () => {
    const dir = join(cwd, "vendor-public")
    mkdirSync(join(dir, "server"), { recursive: true })
    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "vendor-public",
        name: "Vendor Public",
        author: "test",
        description: "Tests frozen vendor staging and publicRoutes",
        repo: "example/vendor-public",
        category: "utilities",
        version: "1.0.0",
        tags: [],
        files: [
          { name: "server.ts", source: "server/server.ts", exec: true },
          { name: "index.html", source: "server/index.html", exec: false },
          { name: "vendor.js", source: "server/vendor.js", exec: false },
        ],
        dashboard: {
          pages: {
            entry: "server.ts",
            ui: "server/index.html",
            public: true,
            publicRoutes: ["/api/public/*"],
          },
          tabs: [{ id: "main", title: "Main", kind: "app" }],
        },
      }),
    )
    writeFileSync(join(dir, "server/index.html"), "<!doctype html><h1>Vendor</h1>")
    writeFileSync(join(dir, "server/vendor.js"), "export const V = 42;\n")
    writeFileSync(
      join(dir, "server/server.ts"),
      `
import { existsSync } from "node:fs"
const port = Number(process.env.OPEN_BOT_PAGE_PORT)
const tok = process.env.OPEN_BOT_PAGE_TOKEN || ""
const vendorUrl = new URL("./ob-plugin-vendor-public-vendor.js", import.meta.url)
Bun.serve({
  port,
  development: false,
  fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/healthz") {
      if (req.headers.has("x-open-bot-page-token") || req.headers.has("x-open-bot-owner-token")) process.exit(2)
      return new Response("ok")
    }
    if (req.headers.get("x-open-bot-page-token") !== tok) return new Response("unauth", { status: 401 })
    if (url.pathname === "/") return new Response(Bun.file(process.env.OPEN_BOT_PAGE_UI), { headers: { "content-type": "text/html" } })
    if (url.pathname === "/vendor.js") return existsSync(vendorUrl) ? new Response(Bun.file(vendorUrl)) : new Response("missing", { status: 404 })
    if (url.pathname === "/api/public/ping") return Response.json({ ok: true, owner: req.headers.get("x-open-bot-owner-token"), lang: req.headers.get("x-open-bot-language") })
    if (url.pathname === "/api/private") return Response.json({ secret: true })
    return new Response("not found", { status: 404 })
  },
})
`,
    )

    const { report } = await spawnDev(cli, dir, "--frozen", "--port", "0")
    expect(report.ok, JSON.stringify(report)).toBe(true)
    const origin = new URL(report.url).origin
    const frameBase = new URL(report.framePrefix, origin)

    // Lazy vendor asset staged at frozen flat name ob-plugin-vendor-public-vendor.js.
    const vendorRes = await fetch(new URL("vendor.js", frameBase))
    expect(vendorRes.status).toBe(200)
    expect(await vendorRes.text()).toContain("V = 42")

    // Switch to public mode -> publicRoutes allows /api/public/ping (stripped headers) and 404s /api/private.
    await fetch(report.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authMode: "public" }),
    })
    const pubPing = await fetch(new URL("api/public/ping", frameBase), {
      headers: { "x-open-bot-language": "smuggled" },
    })
    expect(pubPing.status).toBe(200)
    expect(await pubPing.json()).toEqual({ ok: true, owner: null, lang: null })

    const privRes = await fetch(new URL("api/private", frameBase))
    expect(privRes.status).toBe(404)
  })

  test("single-file Docker bundle runs fullstack --frozen + --db-worker after checkout removal", async () => {
    const { dir } = makeStockCopy(false)
    const bundle = join(cwd, "plugin-dev.js")
    const build = Bun.spawnSync([
      process.execPath,
      "build",
      cli,
      "--target=bun",
      "--outfile",
      bundle,
    ])
    expect(build.success, build.stderr.toString()).toBe(true)

    // In Docker the image sets ENV NODE_PATH=/opt/open-bot/node_modules so
    // the bundled /opt/open-bot/plugin-dev.js resolves @open-bot/plugin-server.
    const { report } = await spawnDevWithEnv(
      bundle,
      dir,
      { NODE_PATH: join(import.meta.dir, "../node_modules") },
      "--frozen",
      "--port",
      "0",
    )
    expect(report.ok, JSON.stringify(report)).toBe(true)
    rmSync(dir, { recursive: true, force: true })

    const shellUrl = new URL(report.url)
    const origin = shellUrl.origin
    const frameBase = new URL(report.framePrefix, origin)
    expect((await fetch(shellUrl)).status).toBe(200)
    expect((await fetch(frameBase)).status).toBe(200)
    const dbRes = await fetch(new URL("db", shellUrl), {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ type: "db-status" }),
    })
    expect(await dbRes.json()).toEqual({ ok: true, value: { status: "ready" } })
  })

  test("DevDbWorker recovers cleanly after timeout (503) without poisoning next query + handles BigInt + detects all 4 loop types + scrubs secrets + seeds configs", async () => {
    const dir = join(cwd, "edge-cases")
    mkdirSync(join(dir, "server"), { recursive: true })
    writeFileSync(
      join(dir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "edge-cases",
        name: "Edge Cases",
        author: "test",
        description: "Tests DB timeout recovery, BigInt, loops, config seeding, secret scrubbing",
        repo: "example/edge-cases",
        category: "utilities",
        version: "1.0.0",
        tags: [],
        permissions: { vaultCreate: ["demo-vault"] },
        configs: [
          { key: "region", label: "Region", def: "ca-east" },
          { key: "api-key", label: "Secret", def: "placeholder", type: "secret" },
        ],
        files: [
          { name: "server.ts", source: "server/server.ts", exec: true },
          { name: "index.html", source: "server/index.html", exec: false },
          { name: "extra.txt", source: "server/extra.txt", exec: false },
        ],
        dashboard: {
          pages: { entry: "server.ts", ui: "server/index.html" },
          tabs: [{ id: "main", title: "Main", kind: "app" }],
          database: {
            tables: [
              {
                name: "nums",
                columns: [
                  { name: "id", type: "text", primaryKey: true },
                  { name: "big", type: "integer" },
                ],
              },
            ],
          },
        },
      }),
    )
    writeFileSync(join(dir, "server/index.html"), "<!doctype html><h1>Edge</h1>")
    writeFileSync(join(dir, "server/extra.txt"), "v1")
    writeFileSync(
      join(dir, "server/server.ts"),
      `
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
const port = Number(process.env.OPEN_BOT_PAGE_PORT)
const tok = process.env.OPEN_BOT_PAGE_TOKEN || ""
const ctrl = process.env.OPEN_BOT_CONTROL_URL || ""
const extraUrl = new URL("./ob-plugin-edge-cases-extra.txt", import.meta.url)

// Write token split across two chunks to test line-buffered scrubbing.
process.stdout.write("leak=" + tok.slice(0, 12))
await Bun.sleep(10)
process.stdout.write(tok.slice(12) + "\\n")

const server = Bun.serve({
  port,
  development: false,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/healthz") return new Response("ok")
    if (req.headers.get("x-open-bot-page-token") !== tok) return new Response("unauth", { status: 401 })
    if (url.pathname === "/") return new Response(Bun.file(process.env.OPEN_BOT_PAGE_UI), { headers: { "content-type": "text/html" } })
    if (url.pathname === "/api/cfg") {
      const raw = readFileSync(join(process.env.HOME || "", ".config/open-bot/plugin-edge-cases.json"), "utf8")
      return new Response(raw, { headers: { "content-type": "application/json" } })
    }
    if (url.pathname === "/api/has-extra") return Response.json({ exists: existsSync(extraUrl) })
    if (url.pathname === "/api/ok") return Response.json({ ok: true })
    if (url.pathname === "/api/fail") return new Response("boom", { status: 500 })
    if (url.pathname === "/api/redir") return new Response(null, { status: 302, headers: { location: "/api/redir" } })
    if (url.pathname === "/api/ws") {
      if (server.upgrade(req)) return undefined
      return new Response("bad ws", { status: 400 })
    }
    if (url.pathname === "/api/db-slow") {
      const r = await fetch(ctrl + "/api/plugins/db/query", {
        method: "POST",
        headers: { "content-type": "application/json", "x-open-bot-page-token": tok },
        body: JSON.stringify({
          sql: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 50000000) SELECT COUNT(*) FROM c",
        }),
      })
      return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } })
    }
    if (url.pathname === "/api/db-bigint") {
      await fetch(ctrl + "/api/plugins/db/exec", {
        method: "POST",
        headers: { "content-type": "application/json", "x-open-bot-page-token": tok },
        body: JSON.stringify({ sql: "INSERT OR REPLACE INTO nums (id, big) VALUES (?, ?)", params: ["b1", { $int: "9007199254740993" }] }),
      })
      const r = await fetch(ctrl + "/api/plugins/db/query", {
        method: "POST",
        headers: { "content-type": "application/json", "x-open-bot-page-token": tok },
        body: JSON.stringify({ sql: "SELECT id, big FROM nums WHERE id = ?", params: ["b1"] }),
      })
      return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } })
    }
    return new Response("not found", { status: 404 })
  },
  websocket: {
    open(ws) { ws.close(1000, "done") },
    message() {},
  },
})
`,
    )

    // Non-frozen with short DB timeout (250ms) so we test timeout+recovery AND hot-reload.
    const { report } = await spawnDevWithEnv(
      cli,
      dir,
      { OPEN_BOT_PLUGIN_DB_TIMEOUT_MS: "250" },
      "--port",
      "0",
    )
    expect(report.ok, JSON.stringify(report)).toBe(true)
    const shellUrl = new URL(report.url)
    const origin = shellUrl.origin
    const frameBase = new URL(report.framePrefix, origin)

    // 1. plugin-<id>.json uses production { settings, language, vault } shape from manifest.configs.
    const cfg = await (await fetch(new URL("api/cfg", frameBase))).json()
    expect(cfg).toEqual({ settings: { region: "ca-east" }, language: "en", vault: {} })

    // 2. POST /control sanitizes path (rejects .. and //, accepts ?query#hash).
    expect(
      (
        await fetch(report.controlUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "/../etc/passwd" }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(report.controlUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "//evil.example/x" }),
        })
      ).status,
    ).toBe(400)
    const goodPath = await fetch(report.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/items?filter=open#top", language: "fr" }),
    })
    expect(await goodPath.json()).toMatchObject({
      ok: true,
      state: { path: "/items?filter=open#top", language: "fr" },
    })
    const cfgFr = await (await fetch(new URL("api/cfg", frameBase))).json()
    expect(cfgFr.language).toBe("fr")

    // 3. DB timeout returns 503 plugin_db_timeout AND immediately subsequent query recovers cleanly with BigInt {$int}!
    const [slowRes, bigRes] = await Promise.all([
      fetch(new URL("api/db-slow", frameBase)),
      Bun.sleep(50).then(() => fetch(new URL("api/db-bigint", frameBase))),
    ])
    expect(slowRes.status).toBe(503)
    expect(await slowRes.json()).toMatchObject({ code: "plugin_db_timeout" })
    expect(bigRes.status).toBe(200)
    expect(await bigRes.json()).toMatchObject({
      rows: [["b1", { $int: "9007199254740993" }]],
    })

    // 4. Loop detector catches all 4 loop kinds (http_repeat, error_retry, redirect_loop, ws_storm).
    for (let i = 0; i < 6; i++) await fetch(new URL("api/ok", frameBase))
    for (let i = 0; i < 3; i++) await fetch(new URL("api/fail", frameBase))
    for (let i = 0; i < 3; i++) await fetch(new URL("api/redir", frameBase), { redirect: "manual" })
    for (let i = 0; i < 3; i++) {
      const wsU = new URL("api/ws", frameBase)
      wsU.protocol = "ws:"
      const sock = new WebSocket(wsU.toString())
      await new Promise<void>((res) => {
        sock.onclose = () => res()
        sock.onerror = () => res()
        setTimeout(res, 1000)
      })
    }

    // Escaped request with shellSecret in Referer must be scrubbed.
    await fetch(new URL("/api/escaped", origin), {
      headers: { referer: report.url },
    })

    const diag = await (await fetch(report.diagnosticsUrl)).json()
    const kinds = new Set(diag.loopWarnings.map((w: { kind: string }) => w.kind))
    expect(kinds.has("http_repeat")).toBe(true)
    expect(kinds.has("error_retry")).toBe(true)
    expect(kinds.has("redirect_loop")).toBe(true)
    expect(kinds.has("ws_storm")).toBe(true)
    // Chunk-split page token scrubbed from serverLogs.
    expect(diag.serverLogs.some((l: string) => l.includes("leak=[REDACTED]"))).toBe(true)
    // shellSecret scrubbed from escapedRequests.referer.
    expect(diag.escapedRequests[0].referer).toContain("[REDACTED]")
    expect(diag.escapedRequests[0].referer).not.toContain(shellUrl.pathname.slice(1, -1))
    expect(diag.summary.failedDbCount).toBeGreaterThanOrEqual(1)
    expect(diag.summary.backendRunning).toBe(true)

    // 5. Non-frozen hot-reload removes deleted files[] from the fresh staging dir.
    expect(await (await fetch(new URL("api/has-extra", frameBase))).json()).toEqual({ exists: true })
    const manifestPath = join(dir, "open-bot.plugin.json")
    const mf = JSON.parse(readFileSync(manifestPath, "utf8"))
    mf.files = mf.files.filter((f: { name: string }) => f.name !== "extra.txt")
    writeFileSync(manifestPath, JSON.stringify(mf))
    const revRes = await fetch(new URL("revision", shellUrl))
    expect((await revRes.json()).revision).not.toBe(report.revision)
    expect(await (await fetch(new URL("api/has-extra", frameBase))).json()).toEqual({ exists: false })
  })
})

test("#389 API-only page server (dashboard.mentions without ui) works in test and dev", async () => {
  const apiDir = join(cwd, "mentions-only")
  mkdirSync(join(apiDir, "server"), { recursive: true })
  writeFileSync(
    join(apiDir, "open-bot.plugin.json"),
    JSON.stringify({
      id: "mentions-only",
      name: "Mentions Only",
      author: "test",
      description: "API-only mentions plugin",
      repo: "example/mentions-only",
      category: "utilities",
      version: "1.0.0",
      tags: [],
      files: [
        { name: "server.ts", source: "server/server.ts", exec: true },
        { name: "items.ts", source: "server/items.ts", exec: false },
      ],
      dashboard: {
        pages: { entry: "server.ts" },
        mentions: [{ section: "item-docs", label: "Docs", path: "/mentions" }],
      },
    }),
  )
  writeFileSync(
    join(apiDir, "server", "items.ts"),
    `export const items = [{ name: "alpha", description: "First item" }]\n`,
  )
  const ranApi = join(cwd, "api-ran")
  writeFileSync(
    join(apiDir, "server", "server.ts"),
    [
      `import { writeFileSync } from "node:fs"`,
      `import { items } from "./items"`,
      `writeFileSync(${JSON.stringify(ranApi)}, "ran")`,
      `const port = Number(process.env.OPEN_BOT_PAGE_PORT || 0)`,
      `const pageToken = process.env.OPEN_BOT_PAGE_TOKEN || ""`,
      `const ownerToken = process.env.OPEN_BOT_PAGE_OWNER_TOKEN || ""`,
      `Bun.serve({`,
      `  port,`,
      `  fetch(req) {`,
      `    const url = new URL(req.url)`,
      `    if (url.pathname === "/healthz") return Response.json({ ok: true })`,
      `    if (req.headers.get("x-open-bot-page-token") !== pageToken || req.headers.get("x-open-bot-owner-token") !== ownerToken) return new Response("forbidden", { status: 403 })`,
      `    if (url.pathname === "/mentions") return Response.json({ items, plugin: process.env.OPEN_BOT_PLUGIN_ID })`,
      `    return new Response("not found", { status: 404 })`,
      `  },`,
      `})`,
    ].join("\n"),
  )
  const testRun = Bun.spawnSync([process.execPath, cli, "test", apiDir])
  expect(testRun.exitCode, testRun.stdout.toString()).toBe(0)
  expect(JSON.parse(testRun.stdout.toString())).toMatchObject({
    ok: true,
    mode: "api",
    entry: "server.ts",
    mentions: [{ section: "item-docs", path: "/mentions" }],
  })
  expect(await Bun.file(ranApi).exists()).toBe(false)

  const { report } = await spawnDev(cli, apiDir, "--frozen", "--port", "0")
  expect(report.ok).toBe(true)
  expect(report.mode).toBe("api")
  expect(typeof report.probeUrl).toBe("string")
  const base = new URL(report.url)
  expect(await (await fetch(new URL("healthz", base))).json()).toEqual({ ok: true })
  expect(await (await fetch(new URL("mentions", base))).json()).toEqual({
    items: [{ name: "alpha", description: "First item" }],
    plugin: "mentions-only",
  })
  expect(await (await fetch(report.probeUrl)).json()).toMatchObject({
    ok: true,
    mentions: [{ section: "item-docs", ok: true, count: 1 }],
  })
  expect((await fetch(new URL("mentions", base), { headers: { origin: "null" } })).status).toBe(403)
})

test("#402 a plugin with no dashboard is reported by test and refused by dev", () => {
  const dir = join(cwd, "no-dashboard")
  mkdirSync(join(dir, "bin"), { recursive: true })
  writeFileSync(
    join(dir, "open-bot.plugin.json"),
    JSON.stringify({
      id: "no-dashboard",
      name: "No Dashboard",
      author: "test",
      description: "A plugin that only ships a command",
      repo: "example/no-dashboard",
      category: "utilities",
      version: "1.0.0",
      tags: [],
      files: [{ name: "hello", source: "bin/hello", exec: true }],
    }),
  )
  writeFileSync(join(dir, "bin", "hello"), "#!/bin/sh\necho hello\n")
  const run = Bun.spawnSync([process.execPath, cli, "test", dir])
  expect(run.exitCode, run.stdout.toString()).toBe(0)
  expect(JSON.parse(run.stdout.toString())).toEqual({
    ok: true,
    mode: "none",
    revision: expect.any(String),
    pluginId: "no-dashboard",
    skipped: "no dashboard.pages.ui or dashboard.pages.entry",
  })
  const dev = Bun.spawnSync([process.execPath, cli, "dev", dir, "--frozen"])
  expect(dev.exitCode).toBe(1)
  expect(dev.stdout.toString() + dev.stderr.toString()).toContain(
    "Nothing to preview: no-dashboard",
  )
})

test("#406 test parses a declared plugin tour as the installer does", () => {
  const dir = join(cwd, "stock-dashboard")
  cpSync(join(import.meta.dir, "..", "examples", "stock-dashboard"), dir, {
    recursive: true,
  })
  const check = () =>
    Bun.spawnSync([process.execPath, cli, "test", dir, "--no-server"])
  const run = check()
  expect(run.exitCode, run.stdout.toString()).toBe(0)
  expect(JSON.parse(run.stdout.toString()).tours).toMatchObject([
    { id: "inventory" },
  ])
  const file = join(dir, "tour.json")
  const tour = JSON.parse(readFileSync(file, "utf8"))
  writeFileSync(file, JSON.stringify({ ...tour, id: "other" }))
  const mismatch = check()
  expect(mismatch.exitCode).toBe(1)
  expect(JSON.parse(mismatch.stdout.toString()).error).toContain(
    'expected tour id "inventory"',
  )
  tour.steps[0] = { ...tour.steps[0], page: "app:missing" }
  writeFileSync(file, JSON.stringify(tour))
  const broken = check()
  expect(broken.exitCode).toBe(1)
  expect(broken.stdout.toString()).toContain(
    "Tour tour.json: Invalid tour step 1",
  )
  expect(broken.stdout.toString()).toContain("app:missing")
})

describe("#398 SSE idleTimeout and heartbeats", () => {
  test("shell /events, fullstack proxy SSE, and API-mode proxy SSE survive Bun idleTimeout, emit heartbeats, and clean up on disconnect/SIGTERM", async () => {
    const sseServerCode = [
      `import { definePluginServer, servePlugin } from "@open-bot/plugin-server"`,
      `const writers = new Set<{ send: (data: unknown) => void }>()` ,
      `const app = definePluginServer({`,
      `  mentions: {`,
      `    "/mentions": () => [{ name: "alpha", description: "First" }],`,
      `  },`,
      `  routes: {`,
      `    "GET /api/sse": (ctx) =>`,
      `      ctx.sse((w) => {`,
      `        writers.add(w)`,
      `        w.send({ ok: true, seq: 1 })`,
      `        return () => { writers.delete(w) }`,
      `      }, { heartbeatMs: 0 }),`,
      `    "POST /api/push": async (ctx) => {`,
      `      const body = await ctx.json<{ seq?: number }>()`,
      `      for (const w of writers) w.send({ ok: true, seq: body.seq ?? 2 })`,
      `      return Response.json({ sent: writers.size })`,
      `    },`,
      `    "GET /api/slow-headers": (ctx) =>`,
      `      new Promise<Response>((resolve) => {`,
      `        const t = setTimeout(() => resolve(Response.json({ slow: true })), 5_000)`,
      `        ctx.signal.addEventListener(`,
      `          "abort",`,
      `          () => {`,
      `            clearTimeout(t)`,
      `            resolve(new Response(null, { status: 499 }))`,
      `          },`,
      `          { once: true },`,
      `        )`,
      `      }),`,
      `  },`,
      `})`,
      `await servePlugin(app)`,
    ].join("\n")

    const fullDir = join(cwd, "sse-plugin")
    mkdirSync(join(fullDir, "server"), { recursive: true })
    mkdirSync(join(fullDir, "ui"), { recursive: true })
    writeFileSync(
      join(fullDir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "sse-plugin",
        name: "SSE Plugin",
        author: "test",
        description: "Tests SSE idleTimeout and heartbeat",
        repo: "example/sse-plugin",
        category: "utilities",
        version: "1.0.0",
        tags: [],
        compatibility: { minApiVersion: "1.1.0" },
        files: [
          { name: "server.ts", source: "server/server.ts", exec: true },
          { name: "index.html", source: "ui/index.html", exec: false },
        ],
        dashboard: {
          pages: { entry: "server.ts", ui: "ui/index.html" },
          tabs: [{ id: "main", title: "Main", icon: "store", kind: "app" }],
        },
      }),
    )
    writeFileSync(
      join(fullDir, "ui", "index.html"),
      "<!doctype html><html><body><h1>SSE</h1></body></html>",
    )
    writeFileSync(join(fullDir, "server", "server.ts"), sseServerCode)

    const apiDir = join(cwd, "sse-api-plugin")
    mkdirSync(join(apiDir, "server"), { recursive: true })
    writeFileSync(
      join(apiDir, "open-bot.plugin.json"),
      JSON.stringify({
        id: "sse-api-plugin",
        name: "SSE API Plugin",
        author: "test",
        description: "Tests API-mode SSE idleTimeout",
        repo: "example/sse-api-plugin",
        category: "utilities",
        version: "1.0.0",
        tags: [],
        compatibility: { minApiVersion: "1.1.0" },
        files: [{ name: "server.ts", source: "server/server.ts", exec: true }],
        dashboard: {
          pages: { entry: "server.ts" },
          mentions: [{ section: "custom", label: "Custom", path: "/mentions" }],
        },
      }),
    )
    writeFileSync(join(apiDir, "server", "server.ts"), sseServerCode)

    // Spawn all 3 servers in parallel so the single 5s idleTimeout wait verifies:
    // 1. fullstack silent /events + proxied /api/sse (listener.timeout(req, 0) alone)
    // 2. fullstack /events periodic `: ping` heartbeats
    // 3. API-mode proxied /api/sse (listener.timeout(req, 0) + headers-only timeout)
    const [silentRun, hbRun, apiRun] = await Promise.all([
      spawnDevWithEnv(
        cli,
        fullDir,
        {
          OPEN_BOT_PLUGIN_DEV_IDLE_TIMEOUT_S: "1",
          OPEN_BOT_PLUGIN_DEV_SSE_HEARTBEAT_MS: "0",
          OPEN_BOT_PLUGIN_DEV_PROXY_HEADER_TIMEOUT_MS: "1000",
        },
        "--frozen",
        "--port",
        "0",
      ),
      spawnDevWithEnv(
        cli,
        fullDir,
        {
          OPEN_BOT_PLUGIN_DEV_IDLE_TIMEOUT_S: "1",
          OPEN_BOT_PLUGIN_DEV_SSE_HEARTBEAT_MS: "120",
        },
        "--frozen",
        "--port",
        "0",
      ),
      spawnDevWithEnv(
        cli,
        apiDir,
        {
          OPEN_BOT_PLUGIN_DEV_IDLE_TIMEOUT_S: "1",
          OPEN_BOT_PLUGIN_DEV_PROXY_HEADER_TIMEOUT_MS: "1000",
        },
        "--frozen",
        "--port",
        "0",
      ),
    ])

    expect(silentRun.report.ok, JSON.stringify(silentRun.report)).toBe(true)
    expect(hbRun.report.ok, JSON.stringify(hbRun.report)).toBe(true)
    expect(apiRun.report.ok, JSON.stringify(apiRun.report)).toBe(true)
    expect(apiRun.report.mode).toBe("api")

    const shellUrl = new URL(silentRun.report.url)
    const frameBase = new URL(silentRun.report.framePrefix, shellUrl.origin)
    const apiBase = new URL(apiRun.report.url)
    const decoder = new TextDecoder()
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = []

    try {
      const [eventsRes, eventsRes2, proxySseRes, hbEventsRes, apiSseRes] =
        await Promise.all([
          fetch(new URL("events", shellUrl)),
          fetch(new URL("events", shellUrl)),
          fetch(new URL("api/sse", frameBase), { headers: { origin: "null" } }),
          fetch(new URL("events", new URL(hbRun.report.url))),
          fetch(new URL("api/sse", apiBase)),
        ])

      const eventsReader = eventsRes.body!.getReader()
      const eventsReader2 = eventsRes2.body!.getReader()
      const proxyReader = proxySseRes.body!.getReader()
      const hbReader = hbEventsRes.body!.getReader()
      const apiReader = apiSseRes.body!.getReader()
      readers.push(eventsReader, eventsReader2, proxyReader, hbReader, apiReader)

      expect(eventsRes.status).toBe(200)
      expect(eventsRes.headers.get("content-type")).toContain("text/event-stream")
      expect(eventsRes.headers.get("x-accel-buffering")).toBe("no")
      expect(eventsRes2.status).toBe(200)
      expect(proxySseRes.status).toBe(200)
      expect(proxySseRes.headers.get("content-type")).toContain("text/event-stream")
      expect(hbEventsRes.status).toBe(200)
      expect(apiSseRes.status).toBe(200)
      expect(apiSseRes.headers.get("content-type")).toContain("text/event-stream")

      const [firstEvents, firstEvents2, firstProxy, firstApi] = await Promise.all([
        eventsReader.read(),
        eventsReader2.read(),
        proxyReader.read(),
        apiReader.read(),
      ])
      expect(firstEvents.done).toBe(false)
      expect(decoder.decode(firstEvents.value)).toContain(": connected")
      expect(firstEvents2.done).toBe(false)
      expect(decoder.decode(firstEvents2.value)).toContain(": connected")
      expect(firstProxy.done).toBe(false)
      expect(decoder.decode(firstProxy.value)).toContain('"seq":1')
      expect(firstApi.done).toBe(false)
      expect(decoder.decode(firstApi.value)).toContain('"seq":1')

      // Disconnect the second /events client early; confirm broadcastSse stays healthy.
      await eventsReader2.cancel()

      // Verify periodic `: ping` heartbeat frames arrive on /events using remaining deadline.
      const hbDeadline = Date.now() + 2_000
      let hbText = ""
      while (!hbText.includes(": ping")) {
        const remaining = hbDeadline - Date.now()
        if (remaining <= 0) break
        const next = await Promise.race([
          hbReader.read(),
          Bun.sleep(remaining).then(() => null),
        ])
        if (!next || next.done) break
        hbText += decoder.decode(next.value, { stream: true })
      }
      expect(hbText).toContain(": connected")
      expect(hbText).toContain(": ping")

      // Wait 5s (past both the 1s proxy header timeout and Bun's 4s idleTimeout=1 sweep) —
      // none of the 3 silent streams should reset, while slow-headers requests time out with 504.
      const eventsNext = eventsReader.read()
      const proxyNext = proxyReader.read()
      const apiNext = apiReader.read()
      const slowHeadersPromise = Promise.all([
        fetch(new URL("api/slow-headers", frameBase), {
          headers: { origin: "null" },
        }),
        fetch(new URL("api/slow-headers", apiBase)),
      ])
      const settled = await Promise.race([
        eventsNext.then((r) => ({ which: "events", r })),
        proxyNext.then((r) => ({ which: "proxy", r })),
        apiNext.then((r) => ({ which: "api", r })),
        Bun.sleep(5_000).then(() => null),
      ])
      expect(settled).toBeNull()

      const [slowFullRes, slowApiRes] = await slowHeadersPromise
      expect(slowFullRes.status).toBe(504)
      expect(await slowFullRes.text()).toContain("upstream timed out")
      expect(slowApiRes.status).toBe(504)
      expect(await slowApiRes.json()).toEqual({ error: "upstream timed out" })

      // Confirm all 3 still-open streams deliver live post-sweep events.
      const [ctrlRes, pushFullRes, pushApiRes] = await Promise.all([
        fetch(silentRun.report.controlUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ theme: "light", clientEventId: "ev-398" }),
        }),
        fetch(new URL("api/push", frameBase), {
          method: "POST",
          headers: { origin: "null", "content-type": "application/json" },
          body: JSON.stringify({ seq: 2 }),
        }),
        fetch(new URL("api/push", apiBase), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seq: 3 }),
        }),
      ])
      expect(ctrlRes.status).toBe(200)
      expect(pushFullRes.status).toBe(200)
      expect(pushApiRes.status).toBe(200)

      const [afterCtrl, afterProxy, afterApi] = await Promise.race([
        Promise.all([eventsNext, proxyNext, apiNext]),
        Bun.sleep(2_000).then(() => {
          throw new Error("timed out waiting for post-sweep SSE events")
        }),
      ])
      expect(afterCtrl.done).toBe(false)
      expect(decoder.decode(afterCtrl.value)).toContain('"clientEventId":"ev-398"')
      expect(afterProxy.done).toBe(false)
      expect(decoder.decode(afterProxy.value)).toContain('"seq":2')
      expect(afterApi.done).toBe(false)
      expect(decoder.decode(afterApi.value)).toContain('"seq":3')

      // Confirm SIGTERM gracefulExit cleanly terminates the open /events stream.
      const closeRead = eventsReader.read()
      silentRun.child.kill("SIGTERM")
      const closed = await Promise.race([
        closeRead,
        Bun.sleep(3_000).then(() => null),
      ])
      expect(closed).not.toBeNull()
      expect(closed!.done).toBe(true)
      expect(await silentRun.child.exited).toBe(0)
    } finally {
      await Promise.allSettled(readers.map((r) => r.cancel()))
    }
  }, { timeout: 25_000 })
})

test("Worker test validates frozen source and service bindings without executing the module", () => {
  const dir = join(cwd, "worker")
  cpSync(join(import.meta.dir, "../examples/workers/intake"), dir, {
    recursive: true,
  })
  const entry = join(dir, "worker.ts")
  const ran = join(cwd, "worker-ran")
  function check(ok: boolean, cmd = "test") {
    const result = Bun.spawnSync([process.execPath, cli, cmd, dir], { cwd })
    expect(result.exitCode, result.stdout.toString()).toBe(ok ? 0 : 1)
    expect(existsSync(ran)).toBe(false)
    return JSON.parse(result.stdout.toString())
  }
  const marker = `await Bun.write(${JSON.stringify(ran)},"ran");`
  writeFileSync(entry, marker + "export default function handler(){}")
  expect(check(true)).toMatchObject({
    mode: "worker",
    deployment: "disabled",
    descriptor: { routes: [{ path: "/orders", target: { name: "record" } }] },
  })
  expect(check(false, "dev").error).toContain("disabled")
  for (const code of [
    "export default ;",
    "export default 1",
    "export default class {}",
    "export const a = 1",
    'import "./other.ts"; export default function run(){}',
    "export default ()=>import(path)",
    'export default ()=>require("x")',
  ]) {
    writeFileSync(entry, marker + code)
    check(false)
  }
  rmSync(entry)
  expect(check(false).error).toContain("worker.entry")
  cpSync(join(import.meta.dir, "../examples/workers/ledger"), dir, {
    recursive: true,
  })
  expect(check(true).descriptor.services[0].effect).toBe("database.receipt")
  for (const [kind, grants] of [
    ["sensor-hook", ["SENSOR_TOKEN.verify", "LOG.observe"]],
    ["occupancy", ["ROOMS.membership", "ROOMS.increment", "ROOMS.decrement", "ROOMS.alarm"]],
    ["station-log", ["telemetry.v1.observe → database.receipt (observations)"]],
  ] as const) {
    cpSync(join(import.meta.dir, "../examples/workers", kind), dir, {
      recursive: true,
    })
    expect(check(true).requiresOwnerGrant).toEqual(grants)
  }
  cpSync(join(import.meta.dir, "../examples/workers/room-counter"), dir, {
    recursive: true,
  })
  expect(check(true)).toMatchObject({
    execution: "static",
    deployment: "disabled",
    descriptor: { objects: [{ namespace: "rooms", version: 1 }] },
    requiresOwnerGrant: ["ROOMS.membership", "ROOMS.increment", "ROOMS.alarm"],
  })
  expect(check(false, "dev").error).toContain("disabled")
  cpSync(join(import.meta.dir, "../examples/workers/live-room"), dir, {
    recursive: true,
  })
  expect(check(true)).toMatchObject({
    execution: "static",
    deployment: "disabled",
    descriptor: {
      socket: {
        path: "/rooms",
        protocol: "openbot.rooms.v1",
        binding: "ROOMS",
        commands: { increment: { amount: "integer" } },
        events: { count: { value: "integer" } },
      },
    },
    requiresOwnerGrant: ["ROOMS.membership", "ROOMS.increment", "ROOMS.alarm"],
  })
  expect(check(false, "dev").error).toContain("disabled")
}, 20000)

test("theme-only dev previews the frozen catalog and rejects invalid or cross-origin changes atomically", async () => {
  const dir = join(cwd, "theme")
  cpSync(join(import.meta.dir, "../examples/appearance"), dir, {
    recursive: true,
  })
  const manifestPath = join(dir, "open-bot.plugin.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  manifest.dashboard.appearance.tokens[0].colors.light.nav = "#000000"
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const { report } = await spawnDev(cli, dir, "--frozen")
  expect(report).toMatchObject({
    ok: true,
    mode: "theme",
    frozen: true,
    pluginId: manifest.id,
  })
  const url = new URL(report.url)
  expect(url.hostname).toBe("127.0.0.1")
  expect((await fetch(new URL("/", url))).status).toBe(404)
  expect((await fetch(url, { headers: { host: "example.org" } })).status).toBe(
    403,
  )
  expect((await fetch(new URL("open-bot.plugin.json", url))).status).toBe(404)
  const events = new URL("events", url)
  expect((await fetch(events)).status).toBe(403)
  expect(
    (await fetch(events, { headers: { origin: "https://other.test" } })).status,
  ).toBe(403)
  const stage = await fetch(report.stageUrl)
  expect(stage.headers.get("content-security-policy")).toContain(
    "script-src 'self'",
  )
  const state = async () => (await fetch(report.stateUrl)).json()
  const before = await state()
  expect(before).toMatchObject({
    theme: "light",
    view: "chat",
    pack: "garden",
    selection: { chat: "cat" },
  })
  const post = (body: object, origin = url.origin, type = "application/json") =>
    fetch(report.controlUrl, {
      method: "POST",
      headers: { "content-type": type, origin },
      body: JSON.stringify(body),
    })
  expect((await post({ theme: "dark" }, "https://other.test")).status).toBe(403)
  expect((await post({ theme: "dark" }, url.origin, "text/plain")).status).toBe(
    403,
  )
  for (const body of [
    { theme: "dark", view: "bad" },
    { viewport: "-1" },
    { selection: { brand: "missing" } },
    { pack: "other" },
    { audioEnabled: true },
    { selection: { custom: "url()" } },
  ])
    expect((await post(body)).status).toBe(400)
  expect(await state()).toEqual(before)
  const diag = await (await fetch(report.diagnosticsUrl)).json()
  expect(diag.ok).toBe(false)
  expect(diag.light.rejected).toEqual(["nav"])
  expect(diag.dark.ok).toBe(true)
  writeFileSync(manifestPath, "{}")
  const stale = Bun.spawnSync(
    [
      process.execPath,
      cli,
      "dev",
      dir,
      "--theme",
      "--frozen",
      "--revision",
      report.revision,
    ],
    { cwd },
  )
  expect(stale.exitCode).toBe(1)
  expect(stale.stdout.toString()).toContain("changed after council approval")
  expect(
    (await post({ theme: "dark", selection: { tools: "forest" } })).status,
  ).toBe(200)
  expect((await post({ pack: "garden" })).status).toBe(200)
  expect(await state()).toMatchObject({
    theme: "dark",
    selection: { tools: "forest", chat: "cat" },
  })
  expect((await post({ reset: true })).status).toBe(200)
  expect((await state()).selection).toEqual({})
})

test("explicit theme studio never builds or runs a mixed plugin's pages", async () => {
  const { dir, app, ranFile } = makeStockCopy(true)
  writeFileSync(app, "const invalid = ;")
  const { report } = await spawnDev(cli, dir, "--theme", "--frozen")
  expect(report).toMatchObject({
    ok: true,
    mode: "theme",
    pluginId: "stock-dashboard",
  })
  const catalog = await (await fetch(new URL("catalog", report.url))).json()
  expect(Object.keys(catalog).sort()).toEqual([
    "appearance",
    "name",
    "pluginId",
    "revision",
    "themes",
  ])
  expect((await (await fetch(report.stateUrl)).json()).selection.theme).toBe(
    catalog.themes[0].id,
  )
  expect(existsSync(ranFile)).toBe(false)
})
