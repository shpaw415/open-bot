import { createHash, randomBytes } from "node:crypto"
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { type PluginFile, parseDbStatement, parsePluginManifest } from "../packages/plugin-kit/src/index"
import { fixUiScriptOrder } from "../apps/control/src/plugin-artifact"
import { DbEngineError, PluginDbEngine } from "../apps/control/src/plugin-db-engine"
import { pluginFrameBridge } from "../apps/control/src/plugin-frame-bridge"
import { devShell } from "./plugin-dev-shell"
import { pluginStorage, PluginStorageError, type StorageMessage } from "../apps/web/src/plugin-storage"

function memoryStore() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem(key: string, value: string) { items.set(key, value) },
    removeItem(key: string) { items.delete(key) },
  }
}

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")

// Hash the same regular files as plugin-revision. Build from exactly those
// bytes, never a second read of a checkout that may already have changed.
function snapshot(root: string) {
  const files = new Map<string, Buffer>()
  let total = 0
  function visit(dir: string) {
    for (const name of readdirSync(join(root, dir))) {
      if (name === ".git" || name === "node_modules") continue
      const path = join(dir, name)
      const full = join(root, path)
      const stat = lstatSync(full)
      if (stat.isDirectory()) visit(path)
      else {
        if (!stat.isFile()) throw new Error(`Expected a regular file: ${path}`)
        total += stat.size
        if (files.size >= 2048 || total > 32 * 1024 * 1024 || path.length > 512)
          throw new Error("Plugin exceeds review limits (2048 files, 32 MiB, 512-character paths)")
        files.set(path, readFileSync(full))
      }
    }
  }
  visit("")
  const rows = [...files.keys()].sort().map(path => [path, sha(files.get(path)!)])
  return { files, revision: sha(JSON.stringify(rows)) }
}

function compile(files: Map<string, Buffer>, ui: string) {
  if (!files.has(ui)) throw new Error(`Missing dashboard.pages.ui: ${ui}`)
  const cwd = mkdtempSync(join(tmpdir(), "ob-plugin-dev-"))
  try {
    for (const [path, bytes] of files) {
      const dest = join(cwd, "src", path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, bytes)
    }
    // Keep bunfig, preloads and credentials out of the compiler's environment.
    const result = Bun.spawnSync([
      process.execPath, "build", "--compile", "--target=browser", "--no-macros",
      "--no-env-file", "--no-install", `./src/${ui}`, "--outdir=out", "--metafile=meta.json",
    ], { cwd, env: { HOME: cwd }, timeout: 15000 })
    if (!result.success) throw new Error(`UI build failed: ${result.stderr.toString().slice(0, 800)}`)
    const { inputs } = JSON.parse(readFileSync(join(cwd, "meta.json"), "utf8"))
    for (const path of Object.keys(inputs)) {
      if (!path.startsWith("src/") || !files.has(path.slice(4)))
        throw new Error("UI imports must stay inside the plugin source")
    }
    const out = join(cwd, "out")
    const [html, ...extra] = readdirSync(out)
    if (!html?.endsWith(".html") || extra.length) throw new Error("Expected a single HTML bundle")
    const bytes = readFileSync(join(out, html))
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("Empty or oversized UI bundle")
    return fixUiScriptOrder(bytes.toString())
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

// Statically bundle an API-only page server from declared manifest files[]
// (never executes plugin code during `test`). Mirrors the frozen install
// bundler (#384/#389).
function compileServer(files: Map<string, Buffer>, declared: PluginFile[], entryName: string) {
  const entry = declared.find(f => f.name === entryName)
  if (!entry) throw new Error(`dashboard.pages.entry "${entryName}" is not declared in files[]`)
  if (!files.has(entry.source)) throw new Error(`Missing dashboard.pages.entry source: ${entry.source}`)
  const cwd = mkdtempSync(join(tmpdir(), "ob-plugin-dev-srv-"))
  try {
    const declaredSources = new Set<string>()
    for (const item of declared) {
      const bytes = files.get(item.source)
      if (!bytes) throw new Error(`Missing declared file: ${item.source}`)
      declaredSources.add(item.source)
      const dest = join(cwd, "src", item.source)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, bytes)
    }
    const result = Bun.spawnSync([
      process.execPath, "build", "--target=bun", "--packages=external", "--external=*.html",
      "--no-macros", "--no-env-file", "--no-install", `./src/${entry.source}`,
      "--outfile=out/server.js", "--metafile=meta.json",
    ], { cwd, env: { HOME: cwd }, timeout: 15000 })
    if (!result.success) throw new Error(`Page server build failed: ${result.stderr.toString().slice(0, 800)}`)
    const { inputs } = JSON.parse(readFileSync(join(cwd, "meta.json"), "utf8"))
    for (const path of Object.keys(inputs)) {
      if (!path.startsWith("src/") || !declaredSources.has(path.slice(4)))
        throw new Error(`Page server imports must stay inside declared files[]: ${path}`)
    }
    const bytes = readFileSync(join(cwd, "out", "server.js"))
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("Empty or oversized page server bundle")
    return { code: bytes.toString(), source: entry.source, bytes: bytes.length }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

type UiBuild = {
  kind: "ui"
  frame: string
  db: PluginDbEngine | undefined
  report: {
    ok: true
    pluginId: string
    actionId: string
    hasDatabase: boolean
    ui: string
    revision: string
  }
}

type ApiBuild = {
  kind: "api"
  serverCode: string
  db: PluginDbEngine | undefined
  report: {
    ok: true
    mode: "api"
    pluginId: string
    entry: string
    entrySource: string
    bundleBytes: number
    mentions: { section: string; path: string }[]
    hasDatabase: boolean
    revision: string
  }
}

function build({ files, revision }: ReturnType<typeof snapshot>, previous?: PluginDbEngine): UiBuild | ApiBuild {
  const raw = files.get("open-bot.plugin.json")
  if (!raw || raw.length > 524288) throw new Error("Missing or oversized open-bot.plugin.json")
  const parsed = parsePluginManifest(raw.toString())
  if (!parsed.ok) throw new Error(parsed.issues.map(i => `${i.path}: ${i.message}`).join("; "))
  const { id: pluginId, dashboard } = parsed.manifest
  const ui = dashboard?.pages?.ui
  const entry = dashboard?.pages?.entry
  if (!ui && !entry) throw new Error("Expected dashboard.pages.ui or dashboard.pages.entry")
  const spec = dashboard?.database
  const db = JSON.stringify(previous?.spec) === JSON.stringify(spec) ? previous
    : spec ? PluginDbEngine.open(":memory:", spec) : undefined
  if (previous && previous !== db) previous.close()
  if (ui) {
    const html = compile(files, ui)
    const bridge = pluginFrameBridge({ db: !!spec })
    const frame = html.replace(/^(\s*<!doctype[^>]*>)?/i, start => start + bridge)
    const actionId = dashboard.actions?.[0]?.id ?? ""
    return { kind: "ui", frame, db, report: { ok: true, pluginId, actionId, hasDatabase: !!db, ui, revision } }
  }
  const bundled = compileServer(files, parsed.manifest.files ?? [], entry!)
  const mentions = (dashboard?.mentions ?? []).map(m => ({ section: m.section, path: m.path ?? "/mentions" }))
  return {
    kind: "api",
    serverCode: bundled.code,
    db,
    report: {
      ok: true,
      mode: "api",
      pluginId,
      entry: entry!,
      entrySource: bundled.source,
      bundleBytes: bundled.bytes,
      mentions,
      hasDatabase: !!db,
      revision,
    },
  }
}

function statement(raw: unknown) {
  const value = parseDbStatement(raw)
  if (typeof value === "string") throw new Error(value)
  return value
}

function rpc(db: PluginDbEngine | undefined, data: Record<string, unknown>) {
  if (!db) throw new Error("This plugin declares no database")
  switch (data.type) {
    case "db-status": return { status: "ready" }
    case "db-sync": return db.cursor()
    case "db-query": {
      const { sql, params } = statement(data)
      const { rows, columns } = db.read(sql, params ?? [], Number(data.limit))
      return rows.map(row => Object.fromEntries(columns.map((key, i) => [key, row[i]])))
    }
    case "db-write": {
      if (!Array.isArray(data.stmts)) throw new Error("Expected statements")
      const { seq, results } = db.write("dev", crypto.randomUUID(), data.stmts.map(statement))
      return { seq, results }
    }
    default: throw new Error("Unknown database request")
  }
}

const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" }
function htmlResponse(body: string, frame: boolean) {
  const policy = frame
    ? "sandbox allow-scripts; frame-ancestors 'self'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'"
    : "frame-ancestors 'none'; default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'"
  return new Response(body, { headers: { ...headers, "referrer-policy": frame ? "no-referrer" : "same-origin", "content-type": "text/html; charset=utf-8", "content-security-policy": policy } })
}

function reserveLoopbackPort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port
  probe.stop(true)
  return port
}

async function startApiBackend(api: ApiBuild) {
  const runDir = mkdtempSync(join(tmpdir(), "ob-plugin-dev-api-"))
  const entryFile = join(runDir, "server.js")
  writeFileSync(entryFile, api.serverCode, "utf8")
  const backendPort = reserveLoopbackPort()
  const pageToken = randomBytes(32).toString("hex")
  const ownerToken = randomBytes(32).toString("hex")
  const child = Bun.spawn([process.execPath, "run", entryFile], {
    cwd: runDir,
    env: {
      HOME: runDir,
      PATH: process.env.PATH ?? "",
      OPEN_BOT_PAGE_PORT: String(backendPort),
      OPEN_BOT_PAGE_TOKEN: pageToken,
      OPEN_BOT_PAGE_OWNER_TOKEN: ownerToken,
      OPEN_BOT_PLUGIN_ID: api.report.pluginId,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const cleanup = () => {
    try { child.kill() } catch {}
    rmSync(runDir, { recursive: true, force: true })
  }
  const deadline = Date.now() + 8000
  let ready = false
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const errText = await new Response(child.stderr).text().catch(() => "")
      cleanup()
      throw new Error(`API page server exited with code ${child.exitCode}: ${errText.slice(0, 600)}`)
    }
    try {
      const res = await fetch(`http://127.0.0.1:${backendPort}/healthz`, {
        headers: {
          "x-open-bot-page-token": pageToken,
          "x-open-bot-owner-token": ownerToken,
        },
        signal: AbortSignal.timeout(500),
      })
      if (res.status !== 503) {
        ready = true
        break
      }
    } catch {}
    await Bun.sleep(100)
  }
  if (!ready) {
    const errText = await new Response(child.stderr).text().catch(() => "")
    cleanup()
    throw new Error(`API page server did not respond on loopback port ${backendPort}${errText ? `: ${errText.slice(0, 400)}` : ""}`)
  }
  process.once("exit", cleanup)
  process.once("SIGINT", () => { cleanup(); process.exit(0) })
  process.once("SIGTERM", () => { cleanup(); process.exit(0) })
  return { backendPort, pageToken, ownerToken, cleanup }
}

async function main() {
  const { positionals: [command, dir, ...extra], values } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: { port: { type: "string" }, revision: { type: "string" }, frozen: { type: "boolean", default: false } },
  })
  if (!dir || extra.length || !["dev", "test"].includes(command))
    throw new Error("Usage: plugin-dev dev DIR [--port N] [--frozen] | test DIR")
  const port = Number(values.port ?? 0)
  if (!/^\d+$/.test(values.port ?? "0") || port > 65535) throw new Error("Invalid port")
  const root = resolve(dir)
  const frozen = values.frozen
  const initial = snapshot(root)
  if (values.revision !== undefined && (!frozen || values.revision !== initial.revision))
    throw new Error("Plugin source changed after council approval; review the new revision")
  let current = build(initial)
  if (command === "test") {
    current.db?.close()
    return current.report
  }
  const prefix = `/${randomBytes(24).toString("hex")}/`
  if (current.kind === "api") {
    const api = current
    const backend = await startApiBackend(api)
    const server = Bun.serve({
      hostname: "127.0.0.1", port, development: false, maxRequestBodySize: 2 * 1024 * 1024,
      async fetch(req, listener) {
        const host = `127.0.0.1:${listener.port}`
        if (req.headers.get("host") !== host) return new Response(null, { status: 403 })
        const url = new URL(req.url)
        const path = url.pathname
        if (!path.startsWith(prefix)) return new Response(null, { status: 404 })
        const rel = path.slice(prefix.length)
        if (rel === "revision" && req.method === "GET")
          return Response.json({ revision: api.report.revision }, { headers })
        if (rel === "" && req.method === "GET") {
          return Response.json({
            ...api.report,
            frozen,
            backendPort: backend.backendPort,
            endpoints: {
              healthz: `${prefix}healthz`,
              mentions: api.report.mentions.map(m => ({
                section: m.section,
                url: `${prefix}${m.path.replace(/^\/+/, "")}`,
              })),
            },
          }, { headers })
        }
        const fwdHeaders = new Headers(req.headers)
        for (const h of ["host", "cookie", "authorization", "x-open-bot-page-token", "x-open-bot-owner-token"])
          fwdHeaders.delete(h)
        fwdHeaders.set("x-open-bot-page-token", backend.pageToken)
        fwdHeaders.set("x-open-bot-owner-token", backend.ownerToken)
        const target = `http://127.0.0.1:${backend.backendPort}/${rel}${url.search}`
        const res = await fetch(target, {
          method: req.method,
          headers: fwdHeaders,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
          signal: AbortSignal.timeout(15000),
        })
        const outHeaders = new Headers(res.headers)
        for (const [k, v] of Object.entries(headers)) outHeaders.set(k, v)
        return new Response(res.body, { status: res.status, headers: outHeaders })
      },
    })
    return {
      url: `http://127.0.0.1:${server.port}${prefix}`,
      backendPort: backend.backendPort,
      ...api.report,
      frozen,
    }
  }
  const stores = { localStorage: memoryStore(), sessionStorage: memoryStore() }
  const server = Bun.serve({
    hostname: "127.0.0.1", port, development: false, maxRequestBodySize: 2 * 1024 * 1024,
    async fetch(req, listener) {
      const host = `127.0.0.1:${listener.port}`
      if (req.headers.get("host") !== host) return new Response(null, { status: 403 })
      const path = new URL(req.url).pathname
      const storage = path === prefix + "storage"
      if ((storage || path === prefix + "db") && req.method === "POST") {
        if (req.headers.get("origin") !== `http://${host}` ||
            req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
          return new Response(null, { status: 403 })
        try {
          const data = await req.json() as Record<string, unknown>
          if (storage) {
            const thread = typeof data.thread === "string" ? data.thread : null
            const value = pluginStorage({ identity: "preview", pluginId: current.report.pluginId,
              installId: prefix, thread, windowId: 1 }, data.message as StorageMessage, stores)
            return Response.json({ ok: true, value }, { headers })
          }
          return Response.json({ ok: true, value: rpc(current.db, data) }, { headers })
        } catch (err) {
          const code = err instanceof DbEngineError || err instanceof PluginStorageError ? err.code : storage ? "storage_invalid" : current.db ? "plugin_db_request" : "plugin_db_unavailable"
          return Response.json({ ok: false, error: { code, message: String(err) } }, { headers })
        }
      }
      if (req.method !== "GET" || ![prefix, prefix + "frame", prefix + "revision"].includes(path))
        return new Response(null, { status: 404 })
      try {
        // Frozen previews never touch the checkout again, even on the first GET.
        const source = frozen ? undefined : snapshot(root)
        if (path === prefix + "revision")
          return Response.json({ revision: source?.revision ?? current.report.revision }, { headers })
        if (source && source.revision !== current.report.revision) {
          const rebuilt = build(source, current.db)
          if (rebuilt.kind !== "ui") throw new Error("Switched from UI to API-only mode; restart ob-plugin dev")
          current = rebuilt
        }
        if (current.kind !== "ui") throw new Error("Unexpected non-UI build")
        if (path === prefix + "frame") return htmlResponse(current.frame, true)
        return htmlResponse(devShell({ ...current.report, frozen }), false)
      } catch (err) {
        return new Response(String(err), { status: 400, headers: { ...headers, "content-type": "text/plain" } })
      }
    },
  })
  return { url: `http://127.0.0.1:${server.port}${prefix}`, ...current.report, frozen }
}

if (import.meta.main) {
  main()
    .then(out => console.log(JSON.stringify(out)))
    .catch(err => {
      console.log(JSON.stringify({ ok: false, error: String(err) }))
      process.exitCode = 1
    })
}
