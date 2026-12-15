import { createHash, randomBytes } from "node:crypto"
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { parseDbStatement, parsePluginManifest } from "../packages/plugin-kit/src/index"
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

function build({ files, revision }: ReturnType<typeof snapshot>, previous?: PluginDbEngine) {
  const raw = files.get("open-bot.plugin.json")
  if (!raw || raw.length > 524288) throw new Error("Missing or oversized open-bot.plugin.json")
  const parsed = parsePluginManifest(raw.toString())
  if (!parsed.ok) throw new Error(parsed.issues.map(i => `${i.path}: ${i.message}`).join("; "))
  const { id: pluginId, dashboard } = parsed.manifest
  const ui = dashboard?.pages?.ui
  if (!ui) throw new Error("Expected dashboard.pages.ui")
  const spec = dashboard.database
  const html = compile(files, ui)
  const bridge = pluginFrameBridge({ db: !!spec })
  const frame = html.replace(/^(\s*<!doctype[^>]*>)?/i, start => start + bridge)
  const db = JSON.stringify(previous?.spec) === JSON.stringify(spec) ? previous
    : spec ? PluginDbEngine.open(":memory:", spec) : undefined
  if (previous && previous !== db) previous.close()
  const actionId = dashboard.actions?.[0]?.id ?? ""
  return { frame, db, report: { ok: true, pluginId, actionId, hasDatabase: !!db, ui, revision } }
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

function main() {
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
        if (source && source.revision !== current.report.revision) current = build(source, current.db)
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
  try {
    console.log(JSON.stringify(main()))
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: String(err) }))
    process.exitCode = 1
  }
}
