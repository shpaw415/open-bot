import { afterEach, beforeEach, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pluginFrameBridge } from "../apps/control/src/plugin-frame-bridge"

const cli = join(import.meta.dir, "plugin-dev.ts")
let cwd: string, dir: string, app: string
const children: Bun.Subprocess[] = []

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "plugin-dev-test-"))
  dir = join(cwd, "test plugin")
  cpSync(join(import.meta.dir, "../examples/stock-dashboard"), dir, { recursive: true })
  app = join(dir, "server/app.ts")
  writeFileSync(app, 'console.log("original-source")')
  writeFileSync(join(dir, "server/server.ts"), `await Bun.write(${JSON.stringify(join(cwd, "ran"))}, "ran")`)
})

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill()
    await child.exited
  }
  const ran = existsSync(join(cwd, "ran"))
  rmSync(cwd, { recursive: true, force: true })
  expect(ran).toBe(false)
})

async function serve(script = cli, ...args: string[]) {
  const child = Bun.spawn([process.execPath, script, "dev", dir, ...args], { cwd, stdout: "pipe" })
  children.push(child)
  const line = await child.stdout.getReader().read()
  const report = JSON.parse(new TextDecoder().decode(line.value))
  expect(report.ok).toBe(true)
  const url = new URL(report.url)
  expect(url.hostname).toBe("127.0.0.1")
  expect(url.pathname).toMatch(/^\/[a-f0-9]{32,}\/$/)
  const get = (path: string) => fetch(new URL(path, url))
  const post = (body: unknown, origin = url.origin, type = "application/json") => fetch(new URL("db", url), {
    method: "POST", headers: { origin, "content-type": type }, body: JSON.stringify(body),
  })
  return { url, get, post, revision: report.revision }
}

test("test reports static build and schema failures as JSON without launching pages", () => {
  function check(ok: boolean) {
    const run = Bun.spawnSync([process.execPath, cli, "test", dir], { cwd })
    expect(run.exitCode).toBe(ok ? 0 : 1)
    const report = JSON.parse(run.stdout.toString())
    expect(report.ok).toBe(ok)
    return report
  }
  expect(check(true)).toMatchObject({ pluginId: "stock-dashboard", hasDatabase: true })
  writeFileSync(app, "const bad = ;")
  expect(check(false).error).toContain("build")
  const path = join(dir, "open-bot.plugin.json")
  const manifest = JSON.parse(readFileSync(path, "utf8"))
  manifest.dashboard.database.tables = []
  writeFileSync(path, JSON.stringify(manifest))
  expect(check(false).error).toContain("database")
})

test("secret routes, opaque frame and parent-only disposable SQL across UI reloads", async () => {
  const { get, post, url, revision } = await serve()
  expect((await get("/")).status).toBe(404)
  expect((await get("server/server.ts")).status).toBe(404)
  expect((await fetch(url, { headers: { host: "example.org" } })).status).toBe(403)
  expect(await (await get("")).text()).toContain('sandbox="allow-scripts"')
  const frame = await get("frame?obthread=test")
  expect(frame.headers.get("content-security-policy")).toContain("sandbox allow-scripts;")
  const html = await frame.text()
  expect(html).toContain("original-source")
  expect(html.indexOf(pluginFrameBridge({ db: true }))).toBe(html.indexOf("<script"))
  const status = { type: "db-status" }
  const storage = async (type: string, thread: string) => (await fetch(new URL("storage", url), {
    method: "POST", headers: { origin: url.origin, "content-type": "application/json" },
    body: JSON.stringify({thread, message: {type, thread: "a", scope: "thread", key: "draft", value: false}}),
  })).json()
  expect(await storage("storage-set", "a")).toMatchObject({ok:true})
  expect(await storage("storage-get", "b")).toMatchObject({ok:false,error:{code:"storage_thread"}})
  expect(await storage("storage-get", "a")).toEqual({ok:true,value:false})
  for (const origin of ["null", "", "https://example.org"]) expect((await post(status, origin)).status).toBe(403)
  expect((await post(status, url.origin, "text/plain")).status).toBe(403)
  expect(await (await post(status)).json()).toEqual({ ok: true, value: { status: "ready" } })
  const insert = { sql: "INSERT INTO notes (id, thread_id) VALUES (?, ?)", params: ["abc", "test"] }
  expect(await (await post({ type: "db-write", stmts: [insert] })).json()).toMatchObject({ ok: true, value: { seq: 1, results: [{changes: 1}] } })
  expect(await (await post({ type: "db-sync" })).json()).toEqual({ ok: true, value: 1 })
  expect(await (await post({ type: "db-query", sql: "DROP TABLE notes" })).json()).toMatchObject({ ok: false, error: { code: "plugin_db_sql" } })
  writeFileSync(app, 'console.log("modified-source")')
  expect(await (await get("revision")).json()).not.toEqual({ revision })
  expect(await (await get("frame")).text()).toContain("modified-source")
  expect(await (await post({ type: "db-query", sql: "SELECT id FROM notes" })).json()).toEqual({ ok: true, value: [{ id: "abc" }] })
})

test("single-file Docker bundle serves frozen bytes even after checkout removal", async () => {
  const bundle = join(cwd, "plugin-dev.js")
  expect(Bun.spawnSync([process.execPath, "build", cli, "--target=bun", "--outfile", bundle]).success).toBe(true)
  const { get, revision } = await serve(bundle, "--frozen", "--port", "0")
  rmSync(dir, { recursive: true })
  expect(await (await get("revision")).json()).toEqual({ revision })
  expect(await (await get("frame")).text()).toContain("original-source")
  expect((await get("")).status).toBe(200)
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
        mentions: [{ section: "docs", label: "Docs", path: "/mentions" }],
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
      `  hostname: "127.0.0.1",`,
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
  // Static `test` succeeds and MUST NOT execute server.ts.
  const testRun = Bun.spawnSync([process.execPath, cli, "test", apiDir])
  expect(testRun.exitCode, testRun.stdout.toString()).toBe(0)
  const testReport = JSON.parse(testRun.stdout.toString()) as {
    ok: boolean
    mode: string
    entry: string
    mentions: { section: string; path: string }[]
  }
  expect(testReport).toMatchObject({
    ok: true,
    mode: "api",
    entry: "server.ts",
    mentions: [{ section: "docs", path: "/mentions" }],
  })
  expect(await Bun.file(ranApi).exists()).toBe(false)

  // `dev --frozen` spawns the bundled server on loopback with injected tokens and proxies /mentions.
  const devProc = Bun.spawn(
    [process.execPath, cli, "dev", apiDir, "--frozen", "--port", "0"],
    { stdout: "pipe", stderr: "pipe" },
  )
  try {
    const reader = devProc.stdout.getReader()
    const { value } = await reader.read()
    reader.releaseLock()
    const line = new TextDecoder().decode(value).trim().split("\n")[0] ?? ""
    const info = JSON.parse(line) as { url: string; mode: string; ok: boolean }
    expect(info.ok).toBe(true)
    expect(info.mode).toBe("api")
    const base = new URL(info.url)
    const idx = await (await fetch(base)).json()
    expect(idx).toMatchObject({ ok: true, mode: "api", pluginId: "mentions-only" })
    const health = await (await fetch(new URL("healthz", base))).json()
    expect(health).toEqual({ ok: true })
    const mentions = await (await fetch(new URL("mentions", base))).json()
    expect(mentions).toEqual({
      items: [{ name: "alpha", description: "First item" }],
      plugin: "mentions-only",
    })
  } finally {
    devProc.kill()
    await devProc.exited
  }
})
