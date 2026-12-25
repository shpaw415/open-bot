import { buildReact } from "../packages/plugin-build/src"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  fixUiScriptOrder,
  forbiddenPageBuildSource,
} from "../apps/control/src/plugin-artifact"
import {
  DbEngineError,
  PluginDbEngine,
} from "../apps/control/src/plugin-db-engine"
import { runPluginDbWorker } from "../apps/control/src/plugin-db-process"
import {
  applyResolvedThreadProjectHeaders,
  applyThreadContext,
  pluginFrameBridge,
  threadContextOf,
  validThreadIdHeader,
} from "../apps/control/src/plugin-frame-bridge"
import {
  forwardableCloseCode,
  pageFrameCors,
  parsePageFramePath,
  REDIRECT_STATUSES,
  rewritePageBody,
  rewritePageRedirectLocation,
  sanitizePluginRest,
  stripFrameRequestHeaders,
} from "../apps/control/src/plugin-frame-proxy"
import {
  PluginStorageError,
  pluginStorage,
  type StorageMessage,
} from "../apps/web/src/plugin-storage"
import {
  PLUGIN_DB_STMTS_MAX,
  PLUGIN_DB_TIMEOUT_MS,
  type PluginDatabase,
  type PluginFile,
  type PluginManifest,
  parseDbStatement,
  parsePluginManifest,
  SERVICE_SOURCE_MAX,
  workerDescriptor,
  publicRouteAllowed,
} from "../packages/plugin-kit/src/index"
import { checkWorkerModule } from "../packages/plugin-kit/src/worker-module"
import { parseTour } from "../packages/plugin-kit/src/tours"
import {
  type AuthMode,
  type DevPermissions,
  type DevRouteOption,
  type DevSimState,
  defaultSimState,
  devShell,
} from "./plugin-dev-shell"
import { runThemeStudio } from "./plugin-theme-studio"

const BUILD_TIMEOUT_MS = 120_000
const LISTENER_BODY_MAX = 32 * 1024 * 1024
const SHELL_BODY_MAX = 2 * 1024 * 1024
const PLUGIN_DB_BODY_MAX = 4_000_000
const WS_CONNECT_TIMEOUT_MS = 10_000
const WS_QUEUE_MAX_FRAMES = 128
const WS_QUEUE_MAX_BYTES = 256 * 1024
const WS_CAP_OWNER = 32
const WS_CAP_PUBLIC = 16
const DEV_SSE_HEARTBEAT_MS = 15_000
const MAX_DIAG_ENTRIES = 500
const MAX_SERVER_LOG_LINES = 80
const MAX_SERVER_LOG_BYTES = 16 * 1024

const MOCK_THREADS: Record<
  string,
  {
    folder: { id: string; name: string }
    project: { slug: string; id: string; name: string; inherited: boolean }
  }
> = {
  "dev-a": {
    folder: { id: "fld-launch", name: "Launch" },
    project: {
      slug: "launch-app",
      id: "prj-launch",
      name: "Launch App",
      inherited: false,
    },
  },
  "dev-b": {
    folder: { id: "fld-design", name: "Design" },
    project: {
      slug: "design-kit",
      id: "prj-design",
      name: "Design Kit",
      inherited: true,
    },
  },
}

function memoryStore() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem(key: string, value: string) {
      items.set(key, value)
    },
    removeItem(key: string) {
      items.delete(key)
    },
  }
}

const sha = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex")

function safeTokenEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b))
  } catch {
    return false
  }
}

function scrubSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.replaceAll(s, "[REDACTED]")
  }
  return out
}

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
        if (
          files.size >= 4096 ||
          total > 1024 * 1024 * 1024 ||
          path.length > 512
        )
          throw new Error(
            "Plugin exceeds review limits (4096 files, 1 GiB, 512-character paths)",
          )
        files.set(path, readFileSync(full))
      }
    }
  }
  visit("")
  const rows = [...files.keys()]
    .sort()
    .map((path) => [path, sha(files.get(path)!)])
  return { files, revision: sha(JSON.stringify(rows)) }
}

function compileUi(files: Map<string, Buffer>, ui: string) {
  if (!files.has(ui)) throw new Error(`Missing dashboard.pages.ui: ${ui}`)
  const cwd = mkdtempSync(join(tmpdir(), "ob-plugin-dev-"))
  try {
    for (const [path, bytes] of files) {
      const dest = join(cwd, "src", path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, bytes)
    }
    const emptyTsconfig = join(cwd, "empty-tsconfig.json")
    const emptyBunfig = join(cwd, "empty-bunfig.toml")
    writeFileSync(emptyTsconfig, "{}\n")
    writeFileSync(emptyBunfig, "\n")
    // Keep bunfig, preloads and credentials out of the compiler's environment.
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--target=browser",
        "--no-macros",
        "--no-env-file",
        "--no-install",
        `--config=${emptyBunfig}`,
        `--tsconfig-override=${emptyTsconfig}`,
        `./src/${ui}`,
        "--outdir=out",
        "--metafile=meta.json",
      ],
      { cwd, env: { HOME: cwd }, timeout: BUILD_TIMEOUT_MS },
    )
    if (!result.success)
      throw new Error(
        `UI build failed: ${result.stderr.toString().slice(0, 800)}`,
      )
    const { inputs } = JSON.parse(readFileSync(join(cwd, "meta.json"), "utf8"))
    for (const path of Object.keys(inputs)) {
      if (!path.startsWith("src/") || !files.has(path.slice(4)))
        throw new Error("UI imports must stay inside the plugin source")
    }
    const out = join(cwd, "out")
    const [html, ...extra] = readdirSync(out)
    if (!html?.endsWith(".html") || extra.length)
      throw new Error("Expected a single HTML bundle")
    const bytes = readFileSync(join(out, html))
    if (!bytes.length || bytes.length > 32 * 1024 * 1024)
      throw new Error("Empty or oversized UI bundle")
    return fixUiScriptOrder(bytes.toString())
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function compileServer(
  files: Map<string, Buffer>,
  declared: PluginFile[],
  entryName: string,
) {
  const entry = declared.find((f) => f.name === entryName)
  if (!entry)
    throw new Error(
      `dashboard.pages.entry "${entryName}" is not declared in files[]`,
    )
  if (!files.has(entry.source))
    throw new Error(`Missing dashboard.pages.entry source: ${entry.source}`)
  for (const item of declared) {
    const issue = forbiddenPageBuildSource(item.source)
    if (issue) throw new Error(issue)
  }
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
    const emptyTsconfig = join(cwd, "empty-tsconfig.json")
    const emptyBunfig = join(cwd, "empty-bunfig.toml")
    writeFileSync(emptyTsconfig, "{}\n")
    writeFileSync(emptyBunfig, "\n")
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--target=bun",
        "--packages=external",
        "--external=@open-bot/plugin-server",
        "--external=*.html",
        "--no-macros",
        "--no-env-file",
        "--no-install",
        `--config=${emptyBunfig}`,
        `--tsconfig-override=${emptyTsconfig}`,
        `./src/${entry.source}`,
        "--outfile=out/server.js",
        "--metafile=meta.json",
      ],
      { cwd, env: { HOME: cwd }, timeout: BUILD_TIMEOUT_MS },
    )
    if (!result.success)
      throw new Error(
        `Page server build failed: ${result.stderr.toString().slice(0, 800)}`,
      )
    const { inputs } = JSON.parse(
      readFileSync(join(cwd, "meta.json"), "utf8"),
    ) as {
      inputs: Record<
        string,
        { imports?: { path?: string; external?: boolean }[] }
      >
    }
    for (const [path, info] of Object.entries(inputs)) {
      if (!path.startsWith("src/") || !declaredSources.has(path.slice(4)))
        throw new Error(
          `Page server imports must stay inside declared files[]: ${path}`,
        )
      for (const imp of info?.imports ?? []) {
        if ((imp.path ?? "").startsWith("@open-bot/plugin-server/")) {
          throw new Error(
            `Subpath import "${imp.path}" from @open-bot/plugin-server is forbidden`,
          )
        }
      }
    }
    const bytes = readFileSync(join(cwd, "out", "server.js"))
    if (!bytes.length || bytes.length > 32 * 1024 * 1024)
      throw new Error("Empty or oversized page server bundle")
    const code = bytes.toString()
    const warnings: string[] = []
    if (/hostname\s*:\s*["'](127\.0\.0\.1|localhost|::1)["']/.test(code)) {
      warnings.push(
        "Server source binds a loopback hostname (127.0.0.1/localhost). Remove hostname in Bun.serve or production container health probes will fail with plugin_page_loopback.",
      )
    }
    return { code, source: entry.source, bytes: bytes.length, warnings }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

type FullstackBuild = {
  kind: "fullstack"
  manifest: PluginManifest
  files: Map<string, Buffer>
  uiHtml: string
  serverCode: string
  dbSpec: PluginDatabase | undefined
  warnings: string[]
  report: {
    ok: true
    mode: "fullstack"
    pluginId: string
    actionId: string
    ui: string
    entry: string
    entrySource: string
    bundleBytes: number
    tabs: { id: string; kind: string; path?: string; dataUrl?: string }[]
    actions: {
      id: string
      tab: string
      path: string
      context?: string[]
      badge?: boolean
    }[]
    mentions: { section: string; path: string }[]
    hasDatabase: boolean
    warnings: string[]
    revision: string
  }
}

type UiBuild = {
  kind: "ui"
  manifest: PluginManifest
  frame: string
  dbSpec: PluginDatabase | undefined
  db: PluginDbEngine | undefined
  report: {
    ok: true
    mode: "ui"
    pluginId: string
    actionId: string
    hasDatabase: boolean
    ui: string
    revision: string
  }
}

type ApiBuild = {
  kind: "api"
  manifest: PluginManifest
  files: Map<string, Buffer>
  serverCode: string
  dbSpec: PluginDatabase | undefined
  warnings: string[]
  report: {
    ok: true
    mode: "api"
    pluginId: string
    entry: string
    entrySource: string
    bundleBytes: number
    mentions: { section: string; path: string }[]
    hasDatabase: boolean
    warnings: string[]
    revision: string
  }
}

type NoneBuild = {
  kind: "none"
  manifest: PluginManifest
  report: {
    ok: true
    mode: "none"
    pluginId: string
    skipped: string
    revision: string
  }
}

type WorkerBuild = {
  kind: "worker"
  manifest: PluginManifest
  report: {
    ok: true
    mode: "worker"
    pluginId: string
    revision: string
    descriptor: ReturnType<typeof workerDescriptor>
    deployment: "disabled"
    execution: "static"
    requiresOwnerGrant: string[]
  }
}

type AnyBuild = FullstackBuild | UiBuild | ApiBuild | NoneBuild | WorkerBuild

function readManifest(files: Map<string, Buffer>) {
  const raw = files.get("open-bot.plugin.json")
  if (!raw || raw.length > 1048576)
    throw new Error("Missing or oversized open-bot.plugin.json")
  const parsed = parsePluginManifest(raw.toString(), "author")
  if (!parsed.ok)
    throw new Error(
      parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
    )
  return parsed.manifest
}

function buildPlugin(
  { files, revision }: ReturnType<typeof snapshot>,
  opts: { noServer?: boolean; previousUiDb?: PluginDbEngine } = {},
): AnyBuild {
  const manifest = readManifest(files)
  const { id: pluginId, dashboard } = manifest
  if (manifest.worker) {
    const file = manifest.files?.find(f => f.name === manifest.worker?.entry)
    const bytes = file && files.get(file.source)
    if (!file || !bytes) throw new Error("Missing worker.entry source")
    checkWorkerModule(file.source, bytes)
    if (dashboard?.database)
      PluginDbEngine.open(":memory:", dashboard.database).close()
    const descriptor = workerDescriptor(manifest.worker)
    return {
      kind: "worker",
      manifest,
      report: {
        ok: true, mode: "worker", pluginId, revision,
        descriptor,
        deployment: "disabled",
        execution: "static",
        requiresOwnerGrant: [
          ...descriptor.routes.flatMap((r) => r.secret ? [`${r.secret}.verify`] : []),
          ...descriptor.services.map(
            (m) => `${m.interface}.${m.name} → ${m.effect} (${m.table})`,
          ),
          ...descriptor.imports.map((m) => `${m.binding}.${m.name}`),
          ...descriptor.objects.flatMap(({ binding, methods }) => [
            `${binding}.membership`,
            ...methods.map((name) => `${binding}.${name}`),
            `${binding}.alarm`,
          ]),
        ],
      },
    }
  }
  const ui = dashboard?.pages?.ui
  const compile = (path: string) =>
    dashboard?.pages?.uiRuntime === "react-v1"
      ? buildReact(
          (manifest.files ?? []).map((f) => {
            const content = files.get(f.source)
            if (!content) throw Error("Missing React input: " + f.source)
            return { ...f, content: content.toString() }
          }),
          path,
          dashboard.database,
        )
      : compileUi(files, path)
  const entry = dashboard?.pages?.entry
  if (!ui && !entry)
    return {
      kind: "none",
      manifest,
      report: {
        ok: true,
        mode: "none",
        pluginId,
        skipped: "no dashboard.pages.ui or dashboard.pages.entry",
        revision,
      },
    }
  const dbSpec = dashboard?.database

  // Validate DB schema eagerly (always safe in-memory, never executes plugin code).
  let validatedDb: PluginDbEngine | undefined
  if (dbSpec) {
    if (
      opts.previousUiDb &&
      JSON.stringify(opts.previousUiDb.spec) === JSON.stringify(dbSpec)
    ) {
      validatedDb = opts.previousUiDb
    } else {
      validatedDb = PluginDbEngine.open(":memory:", dbSpec)
    }
  }
  if (opts.previousUiDb && opts.previousUiDb !== validatedDb) {
    opts.previousUiDb.close()
  }

  const mentions = (dashboard?.mentions ?? []).map((m) => ({
    section: m.section,
    path: m.path ?? "/mentions",
  }))

  if (ui && entry && !opts.noServer) {
    validatedDb?.close()
    const uiHtml = compile(ui)
    const bundled = compileServer(files, manifest.files ?? [], entry)
    const actionId = dashboard?.actions?.[0]?.id ?? ""
    const tabs = (dashboard?.tabs ?? []).map((t) => ({
      id: t.id,
      kind: t.kind,
      ...(t.kind === "app" ? { path: t.path ?? "/" } : {}),
      ...(t.kind === "page" && t.dataUrl ? { dataUrl: t.dataUrl } : {}),
    }))
    const actions = (dashboard?.actions ?? []).map((a) => ({
      id: a.id,
      tab: a.tab,
      path: a.path ?? "/",
      ...(a.context ? { context: a.context } : {}),
      ...(a.badge ? { badge: true } : {}),
    }))
    return {
      kind: "fullstack",
      manifest,
      files,
      uiHtml,
      serverCode: bundled.code,
      dbSpec,
      warnings: bundled.warnings,
      report: {
        ok: true,
        mode: "fullstack",
        pluginId,
        actionId,
        ui,
        entry,
        entrySource: bundled.source,
        bundleBytes: bundled.bytes,
        tabs,
        actions,
        mentions,
        hasDatabase: Boolean(dbSpec),
        warnings: bundled.warnings,
        revision,
      },
    }
  }

  if (ui) {
    const html = compile(ui)
    const bridge = pluginFrameBridge({ db: Boolean(dbSpec) })
    const frame = html.replace(
      /^(\s*<!doctype[^>]*>)?/i,
      (start) => start + bridge,
    )
    const actionId = dashboard?.actions?.[0]?.id ?? ""
    return {
      kind: "ui",
      manifest,
      frame,
      dbSpec,
      db: validatedDb,
      report: {
        ok: true,
        mode: "ui",
        pluginId,
        actionId,
        hasDatabase: Boolean(dbSpec),
        ui,
        revision,
      },
    }
  }

  validatedDb?.close()
  const bundled = compileServer(files, manifest.files ?? [], entry!)
  return {
    kind: "api",
    manifest,
    files,
    serverCode: bundled.code,
    dbSpec,
    warnings: bundled.warnings,
    report: {
      ok: true,
      mode: "api",
      pluginId,
      entry: entry!,
      entrySource: bundled.source,
      bundleBytes: bundled.bytes,
      mentions,
      hasDatabase: Boolean(dbSpec),
      warnings: bundled.warnings,
      revision,
    },
  }
}

// Match installation against the frozen sources, including the manifest's
// reference id. A plugin can declare several tours, so name the file on error.
function checkTours(manifest: PluginManifest, files: Map<string, Buffer>) {
  const tabs = (manifest.dashboard?.tabs ?? [])
    .filter((tab) => tab.kind === "app")
    .map((tab) => tab.id)
  return (manifest.dashboard?.tours ?? []).map((ref) => {
    try {
      const source = files.get(ref.source)
      if (!source) throw new Error("file not found")
      const tour = parseTour(
        JSON.parse(source.toString()),
        "plugins",
        manifest.id,
        tabs,
      )
      if (tour.id !== `plugin.${manifest.id}.${ref.id}`)
        throw new Error(`expected tour id "${ref.id}"`)
      return { id: ref.id, steps: tour.steps.length }
    } catch (err) {
      throw new Error(
        `Tour ${ref.source}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  })
}

const SELF_SCRIPT = resolve(process.argv[1] ?? import.meta.filename)

class DevDbError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type DbWorkerChild = {
  proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">>
  pending: Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (err: DevDbError) => void
      timer: ReturnType<typeof setTimeout>
    }
  >
  opened: boolean
}

// Killable child-process wrapper around runPluginDbWorker() using this exact
// executable/bundle (`bun <self> --db-worker`) so timeout parity works inside
// the single-file Docker bundle without freezing /diagnostics or /control.
// Pending maps are scoped per spawned child process so a killed worker's late
// EOF/exit callback can never reject a freshly spawned replacement's queries.
function devDbTimeoutMs(): number {
  const raw = Number(process.env.OPEN_BOT_PLUGIN_DB_TIMEOUT_MS)
  if (!Number.isFinite(raw) || raw <= 0) return PLUGIN_DB_TIMEOUT_MS
  return Math.min(30_000, Math.max(100, Math.round(raw)))
}

function devIdleTimeoutSeconds(): number | undefined {
  const raw = Number(process.env.OPEN_BOT_PLUGIN_DEV_IDLE_TIMEOUT_S)
  if (!Number.isFinite(raw) || raw < 1) return undefined
  return Math.min(255, Math.round(raw))
}

function devSseHeartbeatMs(): number {
  const raw = process.env.OPEN_BOT_PLUGIN_DEV_SSE_HEARTBEAT_MS
  if (raw === undefined || raw.trim() === "") return DEV_SSE_HEARTBEAT_MS
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEV_SSE_HEARTBEAT_MS
  if (n <= 0) return 0
  return Math.min(60_000, Math.max(50, Math.round(n)))
}

function devProxyHeaderTimeoutMs(fallbackMs: number): number {
  const raw = Number(process.env.OPEN_BOT_PLUGIN_DEV_PROXY_HEADER_TIMEOUT_MS)
  if (!Number.isFinite(raw) || raw <= 0) return fallbackMs
  return Math.min(60_000, Math.max(100, Math.round(raw)))
}

class DevDbWorker {
  private child: DbWorkerChild | null = null
  private nextId = 1
  private queue: Promise<unknown> = Promise.resolve()
  private closed = false

  constructor(
    private readonly sqlitePath: string,
    private spec: PluginDatabase,
    private readonly timeoutMs = devDbTimeoutMs(),
  ) {}

  updateSpec(spec: PluginDatabase) {
    if (JSON.stringify(this.spec) === JSON.stringify(spec)) return
    this.spec = spec
    this.kill()
  }

  private settleChild(target: DbWorkerChild, message: string) {
    for (const item of target.pending.values()) {
      clearTimeout(item.timer)
      item.reject(new DevDbError("plugin_db_unavailable", message))
    }
    target.pending.clear()
  }

  kill() {
    const old = this.child
    this.child = null
    if (old) {
      try {
        old.proc.kill("SIGKILL")
      } catch {}
      this.settleChild(old, "the plugin's database worker was stopped")
    }
  }

  close() {
    this.closed = true
    this.kill()
  }

  private ensureSpawn(): DbWorkerChild {
    if (this.child) return this.child
    const proc = Bun.spawn([process.execPath, SELF_SCRIPT, "--db-worker"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    })
    const entry: DbWorkerChild = {
      proc,
      pending: new Map(),
      opened: false,
    }
    this.child = entry
    const decoder = new TextDecoder()
    void (async () => {
      let buf = ""
      try {
        const reader = proc.stdout.getReader()
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let nl = buf.indexOf("\n")
          while (nl !== -1) {
            const line = buf.slice(0, nl)
            buf = buf.slice(nl + 1)
            nl = buf.indexOf("\n")
            if (!line.trim()) continue
            try {
              const msg = JSON.parse(line) as {
                id: number
                ok: boolean
                value?: unknown
                error?: { code: string; message: string }
              }
              const waiter = entry.pending.get(msg.id)
              if (!waiter) continue
              entry.pending.delete(msg.id)
              clearTimeout(waiter.timer)
              if (msg.ok) waiter.resolve(msg.value)
              else
                waiter.reject(
                  new DevDbError(
                    msg.error?.code ?? "plugin_db_request",
                    msg.error?.message ?? "database error",
                  ),
                )
            } catch {}
          }
        }
      } catch {}
      if (this.child === entry) this.child = null
      this.settleChild(entry, "the plugin's database worker ended")
    })()
    void proc.exited.then(() => {
      if (this.child === entry) this.child = null
      this.settleChild(entry, "the plugin's database worker ended")
    })
    return entry
  }

  private sendRaw(
    entry: DbWorkerChild,
    method: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.closed)
      return Promise.reject(
        new DevDbError("plugin_db_unavailable", "database worker closed"),
      )
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pending.delete(id)
        if (this.child === entry) this.kill()
        else {
          try {
            entry.proc.kill("SIGKILL")
          } catch {}
          this.settleChild(entry, "the plugin's database worker timed out")
        }
        reject(
          new DevDbError(
            "plugin_db_timeout",
            `the plugin's database did not answer within ${this.timeoutMs} ms — the statement was stopped`,
          ),
        )
      }, this.timeoutMs)
      entry.pending.set(id, { resolve, reject, timer })
      try {
        entry.proc.stdin.write(`${JSON.stringify({ id, method, args })}\n`)
        void Promise.resolve(entry.proc.stdin.flush()).catch(() => {})
      } catch {
        clearTimeout(timer)
        entry.pending.delete(id)
        if (this.child === entry) this.kill()
        reject(
          new DevDbError(
            "plugin_db_unavailable",
            "failed to write to database worker",
          ),
        )
      }
    })
  }

  call<T = unknown>(method: string, args: Record<string, unknown>): Promise<T> {
    const run = async (): Promise<T> => {
      const entry = this.ensureSpawn()
      if (!entry.opened) {
        await this.sendRaw(entry, "open", {
          path: this.sqlitePath,
          spec: this.spec,
        })
        entry.opened = true
      }
      return (await this.sendRaw(entry, method, args)) as T
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }
}

function statement(raw: unknown) {
  const value = parseDbStatement(raw)
  if (typeof value === "string")
    throw new DevDbError("plugin_db_request", value)
  return value
}

function rpcInMemory(
  db: PluginDbEngine | undefined,
  data: Record<string, unknown>,
) {
  if (!db)
    throw new DevDbError(
      "plugin_db_unavailable",
      "This plugin declares no database",
    )
  switch (data.type) {
    case "db-status":
      return { status: "ready" }
    case "db-sync":
      return db.cursor()
    case "db-query": {
      const { sql, params } = statement(data)
      const { rows, columns } = db.read(sql, params ?? [], Number(data.limit))
      return rows.map((row) =>
        Object.fromEntries(columns.map((key, i) => [key, row[i]])),
      )
    }
    case "db-write": {
      if (!Array.isArray(data.stmts))
        throw new DevDbError("plugin_db_request", "Expected statements")
      const { seq, results } = db.write(
        "dev",
        crypto.randomUUID(),
        data.stmts.map(statement),
      )
      return { seq, results }
    }
    default:
      throw new DevDbError("plugin_db_request", "Unknown database request")
  }
}

async function rpcWorker(
  worker: DevDbWorker | undefined,
  data: Record<string, unknown>,
) {
  if (!worker)
    throw new DevDbError(
      "plugin_db_unavailable",
      "This plugin declares no database",
    )
  switch (data.type) {
    case "db-status":
      return { status: "ready" }
    case "db-sync": {
      const st = await worker.call<{ cursor: number }>("state", {})
      return st.cursor
    }
    case "db-query": {
      const { sql, params } = statement(data)
      const res = await worker.call<{ columns: string[]; rows: unknown[][] }>(
        "query",
        { sql, params: params ?? [], limit: data.limit },
      )
      return res.rows.map((row) =>
        Object.fromEntries(res.columns.map((key, i) => [key, row[i]])),
      )
    }
    case "db-write": {
      if (!Array.isArray(data.stmts))
        throw new DevDbError("plugin_db_request", "Expected statements")
      const res = await worker.call<{ seq: number; results: unknown[] }>(
        "write",
        { stmts: data.stmts.map(statement) },
      )
      return { seq: res.seq, results: res.results }
    }
    default:
      throw new DevDbError("plugin_db_request", "Unknown database request")
  }
}

const baseHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
}

function htmlResponse(body: string, frame: boolean) {
  const policy = frame
    ? "sandbox allow-scripts; frame-ancestors 'self'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'"
    : "frame-ancestors 'none'; default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'"
  return new Response(body, {
    headers: {
      ...baseHeaders,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": policy,
    },
  })
}

function selectPagePort(): number {
  // Page servers bind all IPv4 interfaces. A loopback-only probe can choose
  // a port already in use on another address. Close the socket in this turn
  // without serving anything, just before starting the child.
  const probe = Bun.listen({
    hostname: "0.0.0.0",
    port: 0,
    socket: { data() {} },
  })
  const port = probe.port
  probe.stop(true)
  if (typeof port !== "number" || port <= 0)
    throw new Error("Failed to select ephemeral page port")
  return port
}

function seedPluginConfig(
  runDir: string,
  manifest: PluginManifest,
  language: "en" | "fr",
) {
  const configDir = join(runDir, ".config", "open-bot")
  mkdirSync(configDir, { recursive: true })
  const settings: Record<string, string> = {}
  for (const field of manifest.configs ?? []) {
    if (field.secret || field.type === "secret") continue
    if (field.def !== undefined) settings[field.key] = field.def
  }
  const hasVault =
    (manifest.permissions?.vaultCreate?.length ?? 0) > 0 ||
    (manifest.permissions?.vaultRead?.length ?? 0) > 0
  const payload: Record<string, unknown> = {
    settings,
    language,
    ...(hasVault ? { vault: {} } : {}),
  }
  writeFileSync(
    join(configDir, `plugin-${manifest.id}.json`),
    JSON.stringify(payload, null, 2),
    "utf8",
  )
}

function stageFrozenFiles(
  stageDir: string,
  manifest: PluginManifest,
  files: Map<string, Buffer>,
  serverCode: string,
  uiHtml?: string,
) {
  mkdirSync(stageDir, { recursive: true })
  const pluginId = manifest.id
  const declared = manifest.files ?? []
  const entryName = manifest.dashboard?.pages?.entry ?? "server.ts"
  const hasUiNamedFile = declared.some((f) => f.name === "ui.html")

  // 1. Stage all non-entry declared files[] with frozen flat names.
  for (const item of declared) {
    if (item.name === entryName) continue
    const bytes = files.get(item.source)
    if (!bytes) continue
    const dest = join(stageDir, `ob-plugin-${pluginId}-${item.name}`)
    writeFileSync(dest, bytes)
    if (item.exec) {
      try {
        chmodSync(dest, 0o755)
      } catch {}
    }
  }

  // 2. Write compiled server bundle at its frozen entry name.
  const entryPath = join(stageDir, `ob-plugin-${pluginId}-${entryName}`)
  writeFileSync(entryPath, serverCode, "utf8")
  try {
    chmodSync(entryPath, 0o755)
  } catch {}

  // 3. Write compiled UI bundle without clobbering any declared file named ui.html.
  let uiPath: string | undefined
  if (uiHtml !== undefined) {
    uiPath = join(
      stageDir,
      hasUiNamedFile
        ? `.ob-plugin-${pluginId}-ui.html`
        : `ob-plugin-${pluginId}-ui.html`,
    )
    writeFileSync(uiPath, uiHtml, "utf8")
  }
  return { entryPath, uiPath }
}

type BackendHandle = {
  backendPort: number
  pageToken: string
  ownerToken: string
  stageDir: string
  child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>
  logs: string[]
  stop: () => Promise<void>
}

async function startPageBackend(opts: {
  runDir: string
  stageDir: string
  manifest: PluginManifest
  files: Map<string, Buffer>
  serverCode: string
  uiHtml?: string
  controlPort?: number
  language: "en" | "fr"
  secretsToScrub: string[]
  onLog: (line: string) => void
}): Promise<BackendHandle> {
  const { entryPath, uiPath } = stageFrozenFiles(
    opts.stageDir,
    opts.manifest,
    opts.files,
    opts.serverCode,
    opts.uiHtml,
  )
  mkdirSync(join(opts.runDir, "data"), { recursive: true })
  seedPluginConfig(opts.runDir, opts.manifest, opts.language)

  const pageToken = randomBytes(32).toString("hex")
  const ownerToken = randomBytes(32).toString("hex")
  const secrets = [...opts.secretsToScrub, pageToken, ownerToken]

  const dockerRuntimeDir = "/opt/open-bot/node_modules/@open-bot/plugin-server"
  const monorepoRuntimeDir = resolve(import.meta.dir, "../packages/plugin-server")
  const cwdRuntimeDir = resolve(process.cwd(), "packages/plugin-server")
  const envNodePathMatch = (process.env.NODE_PATH ?? "")
    .split(":")
    .filter(Boolean)
    .map((dir) => resolve(dir, "@open-bot/plugin-server"))
    .find((dir) => existsSync(dir))
  const pluginServerDir = existsSync(dockerRuntimeDir)
    ? dockerRuntimeDir
    : existsSync(monorepoRuntimeDir)
      ? monorepoRuntimeDir
      : existsSync(cwdRuntimeDir)
        ? cwdRuntimeDir
        : (envNodePathMatch ?? null)
  const devNodePath = existsSync("/opt/open-bot/node_modules")
    ? "/opt/open-bot/node_modules"
    : existsSync(resolve(import.meta.dir, "../node_modules/@open-bot/plugin-server"))
      ? resolve(import.meta.dir, "../node_modules")
      : existsSync(resolve(process.cwd(), "node_modules/@open-bot/plugin-server"))
        ? resolve(process.cwd(), "node_modules")
        : process.env.NODE_PATH

  const emptyBunfig = join(opts.runDir, "empty-bunfig.toml")
  const forbiddenStub = join(opts.runDir, "plugin-server-forbidden.ts")
  const serverTsconfig = join(opts.runDir, "plugin-server-tsconfig.json")
  writeFileSync(emptyBunfig, "\n")
  writeFileSync(
    forbiddenStub,
    'throw new Error("Subpath imports from @open-bot/plugin-server/* are forbidden");\n',
  )
  writeFileSync(
    serverTsconfig,
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        paths: {
          ...(pluginServerDir
            ? { "@open-bot/plugin-server": [pluginServerDir] }
            : {}),
          "@open-bot/plugin-server/*": [forbiddenStub],
        },
      },
    }),
  )

  const env: Record<string, string> = {
    HOME: opts.runDir,
    DATA_DIR: join(opts.runDir, "data"),
    NODE_ENV: "production",
    PATH: process.env.PATH ?? "",
    ...(devNodePath ? { NODE_PATH: devNodePath } : {}),
    OPEN_BOT_PAGE_TOKEN: pageToken,
    OPEN_BOT_PAGE_OWNER_TOKEN: ownerToken,
    OPEN_BOT_PLUGIN_ID: opts.manifest.id,
  }
  if (uiPath) env.OPEN_BOT_PAGE_UI = uiPath
  if (opts.controlPort)
    env.OPEN_BOT_CONTROL_URL = `http://127.0.0.1:${opts.controlPort}`

  const backendPort = selectPagePort()
  env.OPEN_BOT_PAGE_PORT = String(backendPort)
  const child = Bun.spawn(
    [
      process.execPath,
      "--install=disable",
      `--config=${emptyBunfig}`,
      `--tsconfig-override=${serverTsconfig}`,
      "run",
      entryPath,
    ],
    {
      cwd: opts.stageDir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )

  const logs: string[] = []
  let logBytes = 0
  const pushLine = (stream: "stdout" | "stderr", rawLine: string) => {
    if (!rawLine) return
    const line = `[${stream}] ${scrubSecrets(rawLine, secrets)}`
    logs.push(line)
    logBytes += line.length
    opts.onLog(line)
    while (
      logs.length > MAX_SERVER_LOG_LINES ||
      logBytes > MAX_SERVER_LOG_BYTES
    ) {
      const dropped = logs.shift()
      if (dropped) logBytes -= dropped.length
    }
  }

  // Line-buffer chunks before scrubbing so secrets split across chunk
  // boundaries can never evade scrubSecrets().
  const pump = async (
    stream: ReadableStream<Uint8Array> | null,
    tag: "stdout" | "stderr",
  ) => {
    if (!stream) return
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let pending = ""
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        const parts = pending.split(/\r?\n/)
        pending = parts.pop() ?? ""
        for (const part of parts) pushLine(tag, part)
        // Bound newline-less output floods while retaining a 128-byte tail
        // so secrets split across chunk boundaries are still scrubbed.
        while (pending.length > 16384) {
          pushLine(tag, pending.slice(0, pending.length - 128))
          pending = pending.slice(pending.length - 128)
        }
      }
      pending += decoder.decode()
      if (pending) pushLine(tag, pending)
    } catch {}
  }
  void pump(child.stdout, "stdout")
  void pump(child.stderr, "stderr")

  const stop = async () => {
    if (child.exitCode !== null) return
    try {
      child.kill("SIGTERM")
    } catch {}
    await Promise.race([
      child.exited,
      Bun.sleep(1000).then(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL")
          } catch {}
        }
      }),
    ])
    await child.exited.catch(() => {})
  }

  const startTimeoutSec = Math.min(
    Math.max(1, opts.manifest.dashboard?.pages?.startTimeoutSeconds ?? 30),
    120,
  )
  const deadline = Date.now() + startTimeoutSec * 1000
  let ready = false
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await Bun.sleep(50)
      const tail = logs.slice(-20).join("\n")
      const htmlHint = /Cannot find module.*\.html/i.test(tail)
        ? " Hint: branch on process.env.OPEN_BOT_PAGE_UI before Bun.serve instead of a top-level static HTML import."
        : ""
      throw Object.assign(
        new Error(`Page server exited with code ${child.exitCode}.${htmlHint}`),
        { stderrTail: tail },
      )
    }
    try {
      const res = await fetch(`http://127.0.0.1:${backendPort}/healthz`, {
        // A port selection is not a lease. Readiness is public and must
        // never send credentials or follow a redirect during handoff.
        redirect: "error",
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
    await stop()
    throw Object.assign(
      new Error(
        `Page server did not become healthy on loopback port ${backendPort} within ${startTimeoutSec}s`,
      ),
      { stderrTail: logs.slice(-20).join("\n") },
    )
  }

  return {
    backendPort,
    pageToken,
    ownerToken,
    stageDir: opts.stageDir,
    child,
    logs,
    stop,
  }
}

type DiagRequest = {
  id: number
  method: string
  path: string
  status: number
  ms: number
  preflight: boolean
  authMode: AuthMode
  thread: string
  sse: boolean
  at: number
}

type DiagEscaped = {
  method: string
  path: string
  origin: string
  referer: string
  at: number
}

type DiagLoopWarning = {
  kind: "http_repeat" | "error_retry" | "ws_storm" | "redirect_loop"
  method: string
  path: string
  count: number
  windowMs: number
  lastStatus?: number
}

type DiagDbCall = {
  route: string
  ok: boolean
  code?: string
  ms: number
  at: number
}

type DiagBridgeEvent = {
  dir: "in" | "out"
  type: string
  ok?: boolean
  code?: string
  at: number
}

class DiagnosticsTracker {
  requests: DiagRequest[] = []
  escapedRequests: DiagEscaped[] = []
  wsHistory: { path: string; status: number; at: number }[] = []
  wsCloseCodes: number[] = []
  wsOpenCount = 0
  wsTotalUpgrades = 0
  wsCapRejected = 0
  dbCalls: DiagDbCall[] = []
  bridgeEvents: DiagBridgeEvent[] = []
  warnings: string[] = []
  bridgeReady = false
  private reqSeq = 0

  pushBounded<T>(arr: T[], item: T) {
    arr.push(item)
    if (arr.length > MAX_DIAG_ENTRIES) arr.shift()
  }

  recordRequest(entry: Omit<DiagRequest, "id">) {
    this.pushBounded(this.requests, { id: ++this.reqSeq, ...entry })
  }

  recordEscaped(entry: DiagEscaped) {
    this.pushBounded(this.escapedRequests, entry)
  }

  recordDbCall(entry: DiagDbCall) {
    this.pushBounded(this.dbCalls, entry)
  }

  recordBridgeEvent(entry: DiagBridgeEvent) {
    if (entry.type === "ob-ready" && entry.dir === "in") {
      this.bridgeReady = true
    }
    this.pushBounded(this.bridgeEvents, entry)
  }

  addWarning(msg: string) {
    if (!this.warnings.includes(msg)) this.warnings.push(msg)
  }

  // Preserves live bridgeReady for an already-connected iframe across clear().
  clear() {
    this.requests = []
    this.escapedRequests = []
    this.wsHistory = []
    this.wsCloseCodes = []
    this.wsTotalUpgrades = 0
    this.wsCapRejected = 0
    this.dbCalls = []
    this.bridgeEvents = []
  }

  computeLoopWarnings(): DiagLoopWarning[] {
    const warnings: DiagLoopWarning[] = []
    const seen = new Set<string>()
    const add = (w: DiagLoopWarning) => {
      const key = `${w.kind}:${w.method}:${w.path}`
      if (!seen.has(key)) {
        seen.add(key)
        warnings.push(w)
      }
    }

    // 1. http_repeat: >=6 non-SSE, non-preflight requests to same METHOD+path in 3000 ms
    const byKey = new Map<string, DiagRequest[]>()
    for (const r of this.requests) {
      if (r.sse || r.preflight) continue
      const k = `${r.method} ${r.path}`
      let list = byKey.get(k)
      if (!list) {
        list = []
        byKey.set(k, list)
      }
      list.push(r)
    }
    for (const list of byKey.values()) {
      for (let i = 0; i < list.length; i++) {
        const start = list[i]!.at
        let count = 1
        let last = list[i]!
        for (
          let j = i + 1;
          j < list.length && list[j]!.at - start <= 3000;
          j++
        ) {
          count++
          last = list[j]!
        }
        if (count >= 6) {
          add({
            kind: "http_repeat",
            method: last.method,
            path: last.path,
            count,
            windowMs: 3000,
            lastStatus: last.status,
          })
          break
        }
      }

      // 2. error_retry: >=3 consecutive 401/403/5xx to same METHOD+path within 5000 ms
      let streak: DiagRequest[] = []
      for (const r of list) {
        const err = r.status === 401 || r.status === 403 || r.status >= 500
        if (err) {
          if (streak.length > 0 && r.at - streak[0]!.at > 5000) {
            streak = streak.filter((x) => r.at - x.at <= 5000)
          }
          streak.push(r)
          if (streak.length >= 3) {
            add({
              kind: "error_retry",
              method: r.method,
              path: r.path,
              count: streak.length,
              windowMs: 5000,
              lastStatus: r.status,
            })
            break
          }
        } else {
          streak = []
        }
      }
    }

    // 3. ws_storm: >=3 WS upgrades to same path within 5000 ms
    const wsByPath = new Map<string, number[]>()
    for (const w of this.wsHistory) {
      let times = wsByPath.get(w.path)
      if (!times) {
        times = []
        wsByPath.set(w.path, times)
      }
      times.push(w.at)
    }
    for (const [path, times] of wsByPath) {
      for (let i = 0; i < times.length; i++) {
        let count = 1
        for (
          let j = i + 1;
          j < times.length && times[j]! - times[i]! <= 5000;
          j++
        ) {
          count++
        }
        if (count >= 3) {
          add({ kind: "ws_storm", method: "WS", path, count, windowMs: 5000 })
          break
        }
      }
    }

    // 4. redirect_loop: >=3 consecutive 3xx responses within 3000 ms
    let redir: DiagRequest[] = []
    for (const r of this.requests) {
      if (REDIRECT_STATUSES.has(r.status)) {
        if (redir.length > 0 && r.at - redir[0]!.at > 3000) {
          redir = redir.filter((x) => r.at - x.at <= 3000)
        }
        redir.push(r)
        if (redir.length >= 3) {
          add({
            kind: "redirect_loop",
            method: r.method,
            path: r.path,
            count: redir.length,
            windowMs: 3000,
            lastStatus: r.status,
          })
          break
        }
      } else if (!r.preflight) {
        redir = []
      }
    }

    return warnings
  }

  snapshot(serverLogs: string[], backendRunning: boolean) {
    const loopWarnings = this.computeLoopWarnings()
    const failedStatusCount = this.requests.filter(
      (r) => !r.preflight && r.status >= 400,
    ).length
    const failedDbCount = this.dbCalls.filter((c) => !c.ok).length
    return {
      requests: this.requests,
      escapedRequests: this.escapedRequests,
      websockets: {
        openCount: this.wsOpenCount,
        totalUpgrades: this.wsTotalUpgrades,
        capRejected: this.wsCapRejected,
        closeCodes: this.wsCloseCodes,
      },
      dbCalls: this.dbCalls,
      bridgeEvents: this.bridgeEvents,
      serverLogs,
      warnings: this.warnings,
      loopWarnings,
      summary: {
        ok:
          backendRunning &&
          this.escapedRequests.length === 0 &&
          failedStatusCount === 0 &&
          failedDbCount === 0 &&
          loopWarnings.length === 0 &&
          this.bridgeReady,
        backendRunning,
        escapedCount: this.escapedRequests.length,
        failedStatusCount,
        failedDbCount,
        loopWarningCount: loopWarnings.length,
        bridgeReady: this.bridgeReady,
      },
    }
  }
}

function resolveJsonPath(
  data: unknown,
  pathExpr: string,
): { found: boolean; value: unknown } {
  if (!pathExpr.startsWith("$.")) return { found: true, value: pathExpr }
  const parts = pathExpr.slice(2).split(".")
  let cur: unknown = data
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return { found: false, value: undefined }
    }
    if (!(part in (cur as Record<string, unknown>))) {
      return { found: false, value: undefined }
    }
    cur = (cur as Record<string, unknown>)[part]
  }
  return { found: cur !== undefined, value: cur }
}

async function probeNonIframeSurfaces(
  manifest: PluginManifest,
  backend: BackendHandle,
  state: DevSimState,
) {
  const base = `http://127.0.0.1:${backend.backendPort}`
  const pages: {
    id: string
    dataUrl: string
    ok: boolean
    status: number
    issues: string[]
  }[] = []
  const badges: {
    action: string
    ok: boolean
    status: number
    count?: number
    error?: string
  }[] = []
  const mentions: {
    section: string
    path: string
    ok: boolean
    status: number
    count?: number
    issues: string[]
  }[] = []

  const ownerHeaders = (opts?: { language?: string; thread?: string }) => {
    const h = stripFrameRequestHeaders(
      new Headers(),
      backend.pageToken,
      opts?.language,
      backend.ownerToken,
    )
    if (opts?.thread) {
      h.set("x-open-bot-thread", opts.thread)
      const meta = MOCK_THREADS[opts.thread]
      if (meta) applyResolvedThreadProjectHeaders(h, meta)
    }
    return h
  }

  for (const tab of manifest.dashboard?.tabs ?? []) {
    if (tab.kind !== "page" || !tab.dataUrl) continue
    const issues: string[] = []
    let status = 0
    try {
      const res = await fetch(new URL(tab.dataUrl, base), {
        headers: ownerHeaders({ language: state.language }),
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      })
      status = res.status
      if (!res.ok) {
        issues.push(`HTTP ${res.status}`)
      } else {
        const data = await res.json()
        for (const [idx, card] of (tab.cards ?? []).entries()) {
          const rec = card as Record<string, unknown>
          for (const field of [
            "label",
            "text",
            "value",
            "hint",
            "url",
            "emptyText",
            "rows",
            "items",
          ]) {
            const raw = rec[field]
            if (typeof raw !== "string" || !raw.startsWith("$.")) continue
            const resolved = resolveJsonPath(data, raw)
            if (!resolved.found) {
              issues.push(`cards[${idx}].${field} (${raw}) resolved undefined`)
            } else if (
              (field === "rows" || field === "items") &&
              !Array.isArray(resolved.value)
            ) {
              issues.push(
                `cards[${idx}].${field} (${raw}) expected array, got ${typeof resolved.value}`,
              )
            }
          }
        }
      }
    } catch (err) {
      issues.push(String(err))
    }
    pages.push({
      id: tab.id,
      dataUrl: tab.dataUrl,
      ok: issues.length === 0,
      status,
      issues,
    })
  }

  for (const action of manifest.dashboard?.actions ?? []) {
    if (action.badge !== true) continue
    const scoped = action.context?.includes("thread")
    const thread = scoped ? state.thread || "dev-a" : undefined
    let status = 0
    try {
      const target = new URL("/api/action-badge", base)
      target.searchParams.set("action", action.id)
      const res = await fetch(target, {
        // Production handlePluginActionBadge passes language=undefined.
        headers: ownerHeaders({ thread }),
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      })
      status = res.status
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        badges.push({
          action: action.id,
          ok: false,
          status,
          error: `HTTP ${res.status}`,
        })
        continue
      }
      const bytes = new Uint8Array(1024)
      let size = 0
      let overflow = false
      if (res.body) {
        for await (const chunk of res.body) {
          if (size + chunk.length > 1024) {
            overflow = true
            await res.body.cancel().catch(() => {})
            break
          }
          bytes.set(chunk, size)
          size += chunk.length
        }
      }
      if (overflow) {
        badges.push({
          action: action.id,
          ok: false,
          status,
          error: "response exceeds 1024 bytes",
        })
        continue
      }
      const body = JSON.parse(
        new TextDecoder().decode(bytes.subarray(0, size)),
      ) as { count?: unknown }
      if (!Number.isSafeInteger(body?.count) || (body.count as number) < 0) {
        badges.push({
          action: action.id,
          ok: false,
          status,
          error: "expected non-negative safe integer count",
        })
      } else {
        badges.push({
          action: action.id,
          ok: true,
          status,
          count: body.count as number,
        })
      }
    } catch (err) {
      badges.push({
        action: action.id,
        ok: false,
        status,
        error: String(err),
      })
    }
  }

  for (const mention of manifest.dashboard?.mentions ?? []) {
    const path = mention.path ?? "/mentions"
    const issues: string[] = []
    let status = 0
    let count: number | undefined
    try {
      const res = await fetch(new URL(path, base), {
        // Production pluginPageJson passes language=undefined.
        headers: ownerHeaders(),
        redirect: "manual",
        signal: AbortSignal.timeout(3000),
      })
      status = res.status
      if (!res.ok) {
        issues.push(`HTTP ${res.status}`)
      } else {
        const body = (await res.json()) as { items?: unknown }
        if (!Array.isArray(body?.items)) {
          issues.push("expected { items: [] }")
        } else {
          count = body.items.length
          if (body.items.length > 100)
            issues.push(`items length ${body.items.length} exceeds 100`)
          for (const [i, item] of body.items.entries()) {
            const rec = item as Record<string, unknown> | null
            if (!rec || typeof rec.name !== "string" || rec.name.length > 80)
              issues.push(`items[${i}].name invalid or >80 chars`)
            if (
              rec?.description !== undefined &&
              (typeof rec.description !== "string" ||
                rec.description.length > 200)
            )
              issues.push(`items[${i}].description invalid or >200 chars`)
            if (
              rec?.hint !== undefined &&
              (typeof rec.hint !== "string" || rec.hint.length > 200)
            )
              issues.push(`items[${i}].hint invalid or >200 chars`)
          }
        }
      }
    } catch (err) {
      issues.push(String(err))
    }
    mentions.push({
      section: mention.section,
      path,
      ok: issues.length === 0,
      status,
      count,
      issues,
    })
  }

  return {
    ok:
      pages.every((p) => p.ok) &&
      badges.every((b) => b.ok) &&
      mentions.every((m) => m.ok),
    pages,
    badges,
    mentions,
  }
}

function buildRouteOptions(manifest: PluginManifest): DevRouteOption[] {
  const routes: DevRouteOption[] = []
  const seen = new Set<string>()
  const push = (label: string, path: string, actionId: string) => {
    const norm = path.startsWith("/") ? path : `/${path}`
    const key = `${norm}|${actionId}`
    if (seen.has(key)) return
    seen.add(key)
    routes.push({ label, path: norm, actionId })
  }
  for (const tab of manifest.dashboard?.tabs ?? []) {
    if (tab.kind === "app") {
      push(`Tab: ${tab.title} (${tab.path ?? "/"})`, tab.path ?? "/", "")
    }
  }
  for (const action of manifest.dashboard?.actions ?? []) {
    push(
      `Action: ${action.label} (${action.path ?? "/"})`,
      action.path ?? "/",
      action.id,
    )
  }
  if (routes.length === 0) push("/", "/", "")
  return routes
}

function shellOriginAllowed(
  req: Request,
  host: string,
  requireOrigin: boolean,
): boolean {
  const origin = req.headers.get("origin")
  const expected = `http://${host}`
  if (requireOrigin) return origin === expected
  if (origin !== null && origin !== expected) return false
  return true
}

function csrfCheckOk(req: Request, host: string): boolean {
  if (!shellOriginAllowed(req, host, false)) return false
  const ct = req.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase()
  if (ct !== "application/json") return false
  const site = req.headers.get("sec-fetch-site")?.toLowerCase()
  if (site === "cross-site") return false
  const mode = req.headers.get("sec-fetch-mode")?.toLowerCase()
  if (mode === "no-cors") return false
  return true
}

async function readBoundedText(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: number }> {
  const lenHeader = Number(req.headers.get("content-length") ?? "0")
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    return { ok: false, status: 413 }
  }
  const buf = new Uint8Array(await req.arrayBuffer())
  if (buf.byteLength > maxBytes) return { ok: false, status: 413 }
  return { ok: true, text: new TextDecoder().decode(buf) }
}

function jsonWithBigInt(
  value: unknown,
  status = 200,
  extraHeaders = baseHeaders,
) {
  const body = JSON.stringify(value, (_k, item) =>
    typeof item === "bigint" ? { $int: item.toString() } : item,
  )
  return new Response(body, {
    status,
    headers: { ...extraHeaders, "content-type": "application/json" },
  })
}

async function handleDevInteractions(
  req: Request,
  backend: BackendHandle | null,
): Promise<Response> {
  if (req.headers.get("origin") !== null) {
    return new Response(null, { status: 403 })
  }
  if (req.method !== "POST") {
    return jsonWithBigInt({ error: "method not allowed" }, 405)
  }
  const token = req.headers.get("x-open-bot-page-token") ?? ""
  if (!backend || !safeTokenEqual(token, backend.pageToken)) {
    return jsonWithBigInt({ error: "unauthorized" }, 401)
  }
  const read = await readBoundedText(req, 16 * 1024)
  if (!read.ok) {
    return jsonWithBigInt({ error: "payload too large" }, 413)
  }
  let body: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(read.text || "{}")
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonWithBigInt({ error: "invalid json object" }, 400)
    }
    body = parsed as Record<string, unknown>
  } catch {
    return jsonWithBigInt({ error: "invalid json" }, 400)
  }
  if (body.op === "presence") {
    return jsonWithBigInt(
      { online: true, connections: 1, graceMs: 60_000 },
      200,
    )
  }
  if (body.op === "open") {
    return jsonWithBigInt({ requestId: `dev-req-${Date.now()}` }, 200)
  }
  if (body.op === "result") {
    return jsonWithBigInt({ status: "submitted", data: {} }, 200)
  }
  if (body.op === "update") {
    return jsonWithBigInt({ ok: true }, 200)
  }
  return jsonWithBigInt({ error: "unsupported interaction op" }, 400)
}

type WsProxyData = {
  target: string
  headers: Record<string, string>
  protocols?: string[]
  path: string
  surface: "owner" | "public"
  upstream: WebSocket | null
  queue: (string | Uint8Array | ArrayBuffer)[]
  queueBytes: number
  connectTimer: ReturnType<typeof setTimeout> | null
  closed: boolean
}

function safeCloseWs(
  ws: { close: (code?: number, reason?: string) => void },
  code?: number,
  reason?: string,
) {
  try {
    if (code !== undefined) ws.close(code, reason)
    else ws.close()
  } catch {}
}

async function runFullstackServer(
  root: string,
  initial: FullstackBuild,
  opts: { port: number; frozen: boolean },
) {
  let current: FullstackBuild = initial
  const runDir = mkdtempSync(join(tmpdir(), "ob-plugin-dev-run-"))
  const shellSecret = randomBytes(24).toString("hex")
  const shellPrefix = `/${shellSecret}/`
  const frameToken = randomBytes(32).toString("base64url")
  const framePrefix = `/api/pages/_frame/${frameToken}/`
  const tabContextId = crypto.randomUUID()
  const stores = { localStorage: memoryStore(), sessionStorage: memoryStore() }
  const diag = new DiagnosticsTracker()
  for (const w of current.warnings) diag.addWarning(w)

  let routes = buildRouteOptions(current.manifest)
  const firstRoute = routes[0] ?? { label: "/", path: "/", actionId: "" }
  const state: DevSimState = defaultSimState({
    path: firstRoute.path,
    actionId: firstRoute.actionId,
  })

  let dbWorker: DevDbWorker | undefined = current.dbSpec
    ? new DevDbWorker(join(runDir, "plugin.sqlite"), current.dbSpec)
    : undefined

  const sseClients = new Set<{
    send: (payload: string) => void
    close: () => void
  }>()
  const broadcastSse = (msg: object) => {
    const line = `data: ${JSON.stringify(msg)}\n\n`
    for (const c of [...sseClients]) {
      try {
        c.send(line)
      } catch {
        sseClients.delete(c)
      }
    }
  }

  const activeSockets = new Set<{
    ws: Bun.ServerWebSocket<WsProxyData>
    surface: "owner" | "public"
  }>()
  const revokeActiveSockets = () => {
    for (const entry of [...activeSockets]) {
      activeSockets.delete(entry)
      entry.ws.data.closed = true
      if (entry.ws.data.connectTimer) {
        clearTimeout(entry.ws.data.connectTimer)
        entry.ws.data.connectTimer = null
      }
      safeCloseWs(entry.ws, 1008, "revoked")
      try {
        entry.ws.data.upstream?.close()
      } catch {}
    }
    diag.wsOpenCount = 0
  }

  let backend: BackendHandle | null = null
  let rebuilding: Promise<void> | null = null
  let buildSeq = 0
  const nextStageDir = (rev: string) =>
    join(runDir, "builds", `${rev.slice(0, 12)}-${++buildSeq}`)

  const idleTimeout = devIdleTimeoutSeconds()
  const sseHeartbeatMs = devSseHeartbeatMs()
  const server = Bun.serve<WsProxyData>({
    hostname: "127.0.0.1",
    port: opts.port,
    development: false,
    ...(idleTimeout !== undefined ? { idleTimeout } : {}),
    maxRequestBodySize: LISTENER_BODY_MAX,
    async fetch(req, listener) {
      const host = `127.0.0.1:${listener.port}`
      if (req.headers.get("host") !== host) {
        return new Response(null, { status: 403 })
      }
      const url = new URL(req.url)
      const pathname = url.pathname

      // 1b. Backend-to-control interactions stub (/api/plugins/interactions)
      if (pathname === "/api/plugins/interactions") {
        return handleDevInteractions(req, backend)
      }

      // 1. Backend-to-control synced DB routes (/api/plugins/db/query|exec)
      if (
        pathname === "/api/plugins/db/query" ||
        pathname === "/api/plugins/db/exec"
      ) {
        if (req.headers.get("origin") !== null) {
          return new Response(null, { status: 403 })
        }
        if (req.method !== "POST") {
          return jsonWithBigInt(
            { error: "method not allowed", code: "method_not_allowed" },
            405,
          )
        }
        const token = req.headers.get("x-open-bot-page-token") ?? ""
        if (!backend || !safeTokenEqual(token, backend.pageToken)) {
          return jsonWithBigInt(
            { error: "unauthorized", code: "unauthorized" },
            401,
          )
        }
        if (!dbWorker) {
          return jsonWithBigInt(
            { error: "plugin has no database", code: "plugin_db_not_found" },
            404,
          )
        }
        const read = await readBoundedText(req, PLUGIN_DB_BODY_MAX)
        if (!read.ok) {
          return jsonWithBigInt(
            {
              error: "request body too large",
              code: "plugin_db_body_too_large",
            },
            413,
          )
        }
        listener.timeout(req, 0)
        const started = Date.now()
        const route = pathname.endsWith("/query") ? "query" : "exec"
        try {
          const body = JSON.parse(read.text || "{}") as Record<string, unknown>
          if (route === "query") {
            if (typeof body.sql !== "string") {
              throw new DevDbError(
                "plugin_db_request",
                "a read needs an sql text",
              )
            }
            const res = await dbWorker.call("query", {
              sql: body.sql,
              params: body.params,
              limit: body.limit,
            })
            diag.recordDbCall({
              route,
              ok: true,
              ms: Date.now() - started,
              at: Date.now(),
            })
            return jsonWithBigInt(res, 200)
          }
          const stmts = Array.isArray(body.stmts)
            ? body.stmts
            : body.sql !== undefined
              ? [{ sql: body.sql, params: body.params }]
              : []
          if (stmts.length === 0 || stmts.length > PLUGIN_DB_STMTS_MAX) {
            throw new DevDbError(
              "plugin_db_request",
              `a write takes 1-${PLUGIN_DB_STMTS_MAX} statements`,
            )
          }
          const outcome = await dbWorker.call<{
            seq: number
            results: unknown[]
            changes: number
          }>("write", { stmts })
          diag.recordDbCall({
            route,
            ok: true,
            ms: Date.now() - started,
            at: Date.now(),
          })
          broadcastSse({ type: "db-changed", seq: outcome.seq })
          return jsonWithBigInt(outcome, 200)
        } catch (err) {
          const code =
            err instanceof DevDbError || err instanceof DbEngineError
              ? err.code
              : "plugin_db_request"
          const status =
            code === "plugin_db_timeout" || code === "plugin_db_unavailable"
              ? 503
              : 400
          diag.recordDbCall({
            route,
            ok: false,
            code,
            ms: Date.now() - started,
            at: Date.now(),
          })
          return jsonWithBigInt(
            {
              error: err instanceof Error ? err.message : String(err),
              code,
            },
            status,
          )
        }
      }

      // 2. Host shell & control/diagnostics/probe namespace (/<shellSecret>/*)
      if (pathname.startsWith(shellPrefix)) {
        const rel = pathname.slice(shellPrefix.length)

        if (rel === "" && req.method === "GET") {
          if (!shellOriginAllowed(req, host, false))
            return new Response(null, { status: 403 })
          const stageOverride = url.searchParams.has("stage")
            ? url.searchParams.get("stage") === "1"
            : state.stageOnly
          const renderState: DevSimState = {
            ...state,
            stageOnly: stageOverride,
          }
          return htmlResponse(
            devShell({
              dashboardActions: current.manifest.permissions?.dashboardActions,
              providerAccounts: current.manifest.permissions?.providerAccounts,
              pluginId: current.report.pluginId,
              actionId: renderState.actionId,
              hasDatabase: current.report.hasDatabase,
              frozen: opts.frozen,
              framePrefix,
              routes,
              initialState: renderState,
              themes: current.manifest.dashboard?.themes,
              eventsUrl: "./events",
              bridgeEventUrl: "./bridge-event",
              controlUrl: "./control",
              tabContextId,
            }),
            false,
          )
        }

        if (rel === "revision" && req.method === "GET") {
          if (!shellOriginAllowed(req, host, false))
            return new Response(null, { status: 403 })
          listener.timeout(req, 0)
          if (!opts.frozen) {
            try {
              const src = snapshot(root)
              if (src.revision !== current.report.revision) {
                if (!rebuilding) {
                  rebuilding = (async () => {
                    const next = buildPlugin(src)
                    if (next.kind !== "fullstack") {
                      throw new Error(
                        "Switched plugin mode; restart ob-plugin dev",
                      )
                    }
                    const oldBackend = backend
                    const stageDir = nextStageDir(next.report.revision)
                    let fresh: BackendHandle
                    try {
                      fresh = await startPageBackend({
                        runDir,
                        stageDir,
                        manifest: next.manifest,
                        files: next.files,
                        serverCode: next.serverCode,
                        uiHtml: next.uiHtml,
                        controlPort: listener.port,
                        language: state.language,
                        secretsToScrub: [shellSecret, frameToken],
                        onLog: () => {},
                      })
                    } catch (err) {
                      rmSync(stageDir, { recursive: true, force: true })
                      throw err
                    }
                    revokeActiveSockets()
                    current = next
                    routes = buildRouteOptions(current.manifest)
                    diag.warnings = [...current.warnings]
                    if (current.dbSpec) {
                      if (dbWorker) dbWorker.updateSpec(current.dbSpec)
                      else
                        dbWorker = new DevDbWorker(
                          join(runDir, "plugin.sqlite"),
                          current.dbSpec,
                        )
                    } else {
                      dbWorker?.close()
                      dbWorker = undefined
                    }
                    backend = fresh
                    if (oldBackend) {
                      await oldBackend.stop()
                      rmSync(oldBackend.stageDir, {
                        recursive: true,
                        force: true,
                      })
                    }
                  })().finally(() => {
                    rebuilding = null
                  })
                }
                await rebuilding
              }
            } catch (err) {
              return new Response(String(err), {
                status: 400,
                headers: { ...baseHeaders, "content-type": "text/plain" },
              })
            }
          }
          return Response.json(
            { revision: current.report.revision },
            { headers: baseHeaders },
          )
        }

        if (rel === "events" && req.method === "GET") {
          if (!shellOriginAllowed(req, host, false))
            return new Response(null, { status: 403 })
          listener.timeout(req, 0)
          const encoder = new TextEncoder()
          let closed = false
          let heartbeat: ReturnType<typeof setInterval> | null = null
          let client:
            | { send: (line: string) => void; close: () => void }
            | undefined
          const onAbort = () => client?.close()
          const dispose = () => {
            if (closed) return
            closed = true
            if (heartbeat !== null) {
              clearInterval(heartbeat)
              heartbeat = null
            }
            req.signal?.removeEventListener("abort", onAbort)
            if (client) sseClients.delete(client)
          }
          const stream = new ReadableStream({
            start(controller) {
              client = {
                send: (line) => {
                  if (closed) return
                  try {
                    controller.enqueue(encoder.encode(line))
                  } catch {
                    dispose()
                    throw new Error("sse closed")
                  }
                },
                close: () => {
                  dispose()
                  try {
                    controller.close()
                  } catch {}
                },
              }
              if (req.signal?.aborted) {
                client.close()
                return
              }
              req.signal?.addEventListener("abort", onAbort, { once: true })
              sseClients.add(client)
              try {
                client.send(`: connected\n\n`)
              } catch {
                return
              }
              if (!closed && sseHeartbeatMs > 0) {
                heartbeat = setInterval(() => {
                  try {
                    client?.send(`: ping\n\n`)
                  } catch {
                    // dispose() already cleared the timer and removed the client
                  }
                }, sseHeartbeatMs)
                heartbeat.unref?.()
              }
            },
            cancel() {
              dispose()
            },
          })
          return new Response(stream, {
            headers: {
              ...baseHeaders,
              "content-type": "text/event-stream; charset=utf-8",
              "x-accel-buffering": "no",
            },
          })
        }

        if (rel === "state" && req.method === "GET") {
          if (!shellOriginAllowed(req, host, false))
            return new Response(null, { status: 403 })
          return Response.json({ state, routes }, { headers: baseHeaders })
        }

        if (rel === "diagnostics" && req.method === "GET") {
          if (!shellOriginAllowed(req, host, false))
            return new Response(null, { status: 403 })
          const running = Boolean(backend && backend.child.exitCode === null)
          return Response.json(diag.snapshot(backend?.logs ?? [], running), {
            headers: baseHeaders,
          })
        }

        if (rel === "probe" && req.method === "GET") {
          if (!shellOriginAllowed(req, host, false))
            return new Response(null, { status: 403 })
          listener.timeout(req, 0)
          if (!backend) {
            return Response.json(
              { ok: false, error: "backend not running" },
              { status: 503, headers: baseHeaders },
            )
          }
          const result = await probeNonIframeSurfaces(
            current.manifest,
            backend,
            state,
          )
          return Response.json(result, { headers: baseHeaders })
        }

        if (rel === "diagnostics/clear" && req.method === "POST") {
          if (!csrfCheckOk(req, host))
            return new Response(null, { status: 403 })
          const read = await readBoundedText(req, SHELL_BODY_MAX)
          if (!read.ok) return new Response(null, { status: 413 })
          diag.clear()
          return Response.json(
            { ok: true, bridgeReady: diag.bridgeReady },
            { headers: baseHeaders },
          )
        }

        if (rel === "control" && req.method === "POST") {
          if (!csrfCheckOk(req, host))
            return new Response(null, { status: 403 })
          const read = await readBoundedText(req, SHELL_BODY_MAX)
          if (!read.ok) return new Response(null, { status: 413 })
          let patch: Record<string, unknown>
          try {
            patch = JSON.parse(read.text || "{}") as Record<string, unknown>
          } catch {
            return Response.json(
              { ok: false, error: "invalid JSON" },
              { status: 400, headers: baseHeaders },
            )
          }
          let shouldReload = patch.reload === true
          if (typeof patch.path === "string") {
            let cleanPath: string | null = null
            try {
              const rawPathOnly = patch.path.split(/[?#]/, 1)[0] ?? ""
              const safeRaw = sanitizePluginRest(rawPathOnly)
              if (
                safeRaw &&
                patch.path.startsWith("/") &&
                !patch.path.startsWith("//")
              ) {
                const parsedPath = new URL(patch.path, "http://frame.local")
                const safePathname = sanitizePluginRest(parsedPath.pathname)
                if (
                  parsedPath.origin === "http://frame.local" &&
                  safePathname
                ) {
                  cleanPath = `${safePathname}${parsedPath.search}${parsedPath.hash}`
                }
              }
            } catch {}
            if (!cleanPath) {
              return Response.json(
                { ok: false, error: "invalid path" },
                { status: 400, headers: baseHeaders },
              )
            }
            if (cleanPath !== state.path) shouldReload = true
            state.path = cleanPath
          }
          if (typeof patch.actionId === "string") {
            if (patch.actionId !== state.actionId) shouldReload = true
            state.actionId = patch.actionId
          }
          if (typeof patch.tab === "string") {
            const tab = (current.manifest.dashboard?.tabs ?? []).find(
              (t) => t.id === patch.tab && t.kind === "app",
            )
            if (tab) {
              const p = tab.path ?? "/"
              if (p !== state.path || state.actionId !== "") shouldReload = true
              state.path = p
              state.actionId = ""
            }
          }
          if (
            patch.authMode === "owner" ||
            patch.authMode === "public" ||
            patch.authMode === "expired"
          ) {
            state.authMode = patch.authMode
            if (patch.authMode === "expired") revokeActiveSockets()
          }
          if (patch.language === "en" || patch.language === "fr") {
            if (patch.language !== state.language) {
              state.language = patch.language
              seedPluginConfig(runDir, current.manifest, state.language)
            }
          }
          if (typeof patch.thread === "string") state.thread = patch.thread
          if (patch.theme === "light" || patch.theme === "dark")
            state.theme = patch.theme
          if (typeof patch.palette === "string" && (
            patch.palette === "" ||
            current.manifest.dashboard?.themes?.some(theme => theme.id === patch.palette)
          )) state.palette = patch.palette
          if (typeof patch.viewport === "string")
            state.viewport = patch.viewport
          if (typeof patch.stageOnly === "boolean")
            state.stageOnly = patch.stageOnly
          if (patch.permissions && typeof patch.permissions === "object") {
            const p = patch.permissions as Partial<DevPermissions>
            if (p.storage === "allow" || p.storage === "deny")
              state.permissions.storage = p.storage
            if (p.database === "allow" || p.database === "deny")
              state.permissions.database = p.database
            if (
              p.agent === "deny" ||
              p.agent === "sent" ||
              p.agent === "queued"
            )
              state.permissions.agent = p.agent
            if (p.modal === "allow" || p.modal === "deny")
              state.permissions.modal = p.modal
            if (p.floating === "allow" || p.floating === "deny")
              state.permissions.floating = p.floating
            if (p.vault === "allow" || p.vault === "deny")
              state.permissions.vault = p.vault
            if (
              p.resources === "allow" ||
              p.resources === "cancel" ||
              p.resources === "deny"
            )
              state.permissions.resources = p.resources
            if (p.media === "allow" || p.media === "deny")
              state.permissions.media = p.media
            if (p.presence === "allow" || p.presence === "deny")
              state.permissions.presence = p.presence
          }
          if (shouldReload) diag.bridgeReady = false
          const clientEventId =
            typeof patch.clientEventId === "string" &&
            patch.clientEventId.length > 0 &&
            patch.clientEventId.length <= 64
              ? patch.clientEventId
              : undefined
          broadcastSse({
            type: "control-update",
            state,
            reload: shouldReload,
            ...(clientEventId ? { clientEventId } : {}),
          })
          return Response.json(
            { ok: true, state, reloaded: shouldReload },
            { headers: baseHeaders },
          )
        }

        if (
          (rel === "db" || rel === "storage" || rel === "bridge-event") &&
          req.method === "POST"
        ) {
          if (
            !shellOriginAllowed(req, host, true) ||
            req.headers
              .get("content-type")
              ?.split(";")[0]
              ?.trim()
              .toLowerCase() !== "application/json"
          ) {
            return new Response(null, { status: 403 })
          }
          const read = await readBoundedText(req, SHELL_BODY_MAX)
          if (!read.ok) return new Response(null, { status: 413 })
          try {
            const data = JSON.parse(read.text || "{}") as Record<
              string,
              unknown
            >
            if (rel === "bridge-event") {
              const dir = data.dir === "out" ? "out" : "in"
              const type = String(data.type ?? "").slice(0, 80)
              if (type) {
                diag.recordBridgeEvent({
                  dir,
                  type,
                  ok: typeof data.ok === "boolean" ? data.ok : undefined,
                  code:
                    typeof data.code === "string"
                      ? data.code.slice(0, 80)
                      : undefined,
                  at: Date.now(),
                })
              }
              return Response.json({ ok: true }, { headers: baseHeaders })
            }
            if (rel === "storage") {
              const thread =
                typeof data.thread === "string" ? data.thread : null
              const value = pluginStorage(
                {
                  identity: "preview",
                  pluginId: current.report.pluginId,
                  installId: shellPrefix,
                  thread,
                  windowId: 1,
                },
                data.message as StorageMessage,
                stores,
              )
              return Response.json(
                { ok: true, value },
                { headers: baseHeaders },
              )
            }
            const value = await rpcWorker(dbWorker, data)
            return jsonWithBigInt({ ok: true, value }, 200)
          } catch (err) {
            const code =
              err instanceof DevDbError ||
              err instanceof DbEngineError ||
              err instanceof PluginStorageError
                ? err.code
                : rel === "storage"
                  ? "storage_invalid"
                  : dbWorker
                    ? "plugin_db_request"
                    : "plugin_db_unavailable"
            return Response.json(
              { ok: false, error: { code, message: String(err) } },
              { headers: baseHeaders },
            )
          }
        }

        return new Response(null, { status: 404, headers: baseHeaders })
      }

      // 3. Framed plugin proxy (/api/pages/_frame/<frameToken>/*)
      if (pathname.startsWith("/api/pages/_frame/")) {
        const parsed = parsePageFramePath(pathname)
        if (!parsed || !safeTokenEqual(parsed.token, frameToken)) {
          return pageFrameCors(
            req,
            new Response("unauthorized", { status: 401 }),
            "dev",
          )
        }
        const started = Date.now()
        if (req.method === "OPTIONS") {
          diag.recordRequest({
            method: "OPTIONS",
            path: parsed.rest,
            status: 204,
            ms: 0,
            preflight: true,
            authMode: state.authMode,
            thread: state.thread,
            sse: false,
            at: started,
          })
          return pageFrameCors(req, new Response(null, { status: 204 }), "dev")
        }
        if (state.authMode === "expired") {
          diag.recordRequest({
            method: req.method,
            path: parsed.rest,
            status: 401,
            ms: Date.now() - started,
            preflight: false,
            authMode: state.authMode,
            thread: state.thread,
            sse: false,
            at: started,
          })
          return pageFrameCors(
            req,
            new Response("unauthorized", { status: 401 }),
            "dev",
          )
        }
        if (!backend) {
          return pageFrameCors(
            req,
            new Response("page server not running", { status: 502 }),
            "dev",
          )
        }

        const isPublic = state.authMode === "public"
        if (isPublic) {
          if (current.manifest.dashboard?.pages?.public !== true) {
            diag.addWarning(
              'authMode "public" used while manifest.dashboard.pages.public is not true; forwarding page-token-only to exercise ownerAuthorized() checks.',
            )
          }
          const publicRoutes = current.manifest.dashboard?.pages?.publicRoutes
          if (!publicRouteAllowed(publicRoutes, parsed.rest)) {
            diag.recordRequest({
              method: req.method,
              path: parsed.rest,
              status: 404,
              ms: Date.now() - started,
              preflight: false,
              authMode: state.authMode,
              thread: "",
              sse: false,
              at: started,
            })
            return pageFrameCors(
              req,
              new Response("not found", { status: 404 }),
              "dev",
            )
          }
        }

        // WebSocket upgrade path
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const surface = isPublic ? "public" : "owner"
          const cap = isPublic ? WS_CAP_PUBLIC : WS_CAP_OWNER
          const openForSurface = [...activeSockets].filter(
            (s) => s.surface === surface,
          ).length
          if (openForSurface >= cap) {
            diag.wsCapRejected++
            return pageFrameCors(
              req,
              new Response("too many websockets", { status: 429 }),
              "dev",
            )
          }
          const wsHeaders = new Headers()
          wsHeaders.set("x-open-bot-page-token", backend.pageToken)
          if (!isPublic) {
            wsHeaders.set("x-open-bot-owner-token", backend.ownerToken)
            wsHeaders.set("x-open-bot-language", state.language)
            wsHeaders.set("x-open-bot-context", tabContextId)
            const wsThread = validThreadIdHeader(
              url.searchParams.get("obthread"),
            )
            if (wsThread) {
              wsHeaders.set("x-open-bot-thread", wsThread)
              const meta = MOCK_THREADS[wsThread]
              if (meta) applyResolvedThreadProjectHeaders(wsHeaders, meta)
            }
          }
          const protoHeader = req.headers.get("sec-websocket-protocol")
          const protocols = protoHeader
            ? protoHeader
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean)
            : undefined
          const target = `ws://127.0.0.1:${backend.backendPort}${parsed.rest}${url.search}`
          const ok = listener.upgrade(req, {
            data: {
              target,
              headers: Object.fromEntries(wsHeaders.entries()),
              protocols,
              path: parsed.rest,
              surface,
              upstream: null,
              queue: [],
              queueBytes: 0,
              connectTimer: null,
              closed: false,
            },
          })
          diag.wsTotalUpgrades++
          diag.pushBounded(diag.wsHistory, {
            path: parsed.rest,
            status: ok ? 101 : 400,
            at: started,
          })
          return ok
            ? undefined
            : pageFrameCors(
                req,
                new Response("upgrade failed", { status: 400 }),
                "dev",
              )
        }

        // HTTP proxy path — disable Bun's 10s default idleTimeout so slow
        // upstreams (up to the 30s header timeout) and long-lived SSE streams
        // are never cut short.
        listener.timeout(req, 0)
        const frameThread = isPublic ? null : threadContextOf(req.headers)
        const upstreamHeaders = isPublic
          ? stripFrameRequestHeaders(
              req.headers,
              backend.pageToken,
              undefined,
              undefined,
              undefined,
            )
          : stripFrameRequestHeaders(
              req.headers,
              backend.pageToken,
              state.language,
              backend.ownerToken,
              tabContextId,
            )
        let effectiveThread = ""
        if (!isPublic) {
          applyThreadContext(upstreamHeaders, frameThread)
          effectiveThread =
            frameThread?.thread ||
            validThreadIdHeader(url.searchParams.get("obthread"))
          if (effectiveThread) {
            const meta = MOCK_THREADS[effectiveThread]
            if (meta) applyResolvedThreadProjectHeaders(upstreamHeaders, meta)
          }
        }

        const head = req.method === "HEAD"
        const dest = `http://127.0.0.1:${backend.backendPort}${parsed.rest}${url.search}`
        // Connect + response-headers timeout only; clear once headers arrive so
        // SSE/streaming responses stay open past 30 s.
        const headerTimeout = new AbortController()
        let timedOut = false
        const headerTimer = setTimeout(() => {
          timedOut = true
          headerTimeout.abort()
        }, devProxyHeaderTimeoutMs(30_000))
        headerTimer.unref?.()
        const signal = req.signal
          ? AbortSignal.any([headerTimeout.signal, req.signal])
          : headerTimeout.signal
        let upstream: Response
        try {
          upstream = await fetch(dest, {
            method: head ? "GET" : req.method,
            headers: upstreamHeaders,
            body: head || req.method === "GET" ? undefined : req.body,
            redirect: "manual",
            signal,
          })
          clearTimeout(headerTimer)
        } catch (err) {
          clearTimeout(headerTimer)
          const status = timedOut ? 504 : 502
          diag.recordRequest({
            method: req.method,
            path: parsed.rest,
            status,
            ms: Date.now() - started,
            preflight: false,
            authMode: state.authMode,
            thread: effectiveThread,
            sse: false,
            at: started,
          })
          return pageFrameCors(
            req,
            new Response(
              timedOut
                ? "upstream timed out"
                : `upstream error: ${String(err)}`,
              { status },
            ),
            "dev",
          )
        }

        const ct = upstream.headers.get("content-type") ?? ""
        const isSse = ct.includes("text/event-stream")
        diag.recordRequest({
          method: req.method,
          path: parsed.rest,
          status: upstream.status,
          ms: Date.now() - started,
          preflight: false,
          authMode: state.authMode,
          thread: effectiveThread,
          sse: isSse,
          at: started,
        })

        const prefixNoSlash = `/api/pages/_frame/${parsed.token}`
        if (head) {
          void upstream.body?.cancel().catch(() => {})
          const outHeaders = new Headers(upstream.headers)
          if (REDIRECT_STATUSES.has(upstream.status)) {
            const loc = rewritePageRedirectLocation(
              outHeaders.get("location"),
              prefixNoSlash,
            )
            if (loc) outHeaders.set("location", loc)
          }
          outHeaders.set("cache-control", "no-store")
          outHeaders.delete("x-frame-options")
          return pageFrameCors(
            req,
            new Response(null, {
              status: upstream.status,
              statusText: upstream.statusText,
              headers: outHeaders,
            }),
            "dev",
          )
        }

        const documentRelative = pathname
          .slice(`/api/pages/_frame/${parsed.token}/`.length)
          .includes("/")
        let rewritten: Response
        try {
          rewritten = await rewritePageBody(
            upstream,
            prefixNoSlash,
            true,
            pluginFrameBridge({ db: Boolean(current.dbSpec) }),
            documentRelative,
          )
        } catch {
          void upstream.body?.cancel().catch(() => {})
          return pageFrameCors(
            req,
            new Response("page server error", { status: 502 }),
            "dev",
          )
        }
        const outHeaders = new Headers(rewritten.headers)
        outHeaders.set("cache-control", "no-store")
        return pageFrameCors(
          req,
          new Response(rewritten.body, {
            status: rewritten.status,
            statusText: rewritten.statusText,
            headers: outHeaders,
          }),
          "dev",
        )
      }

      // 4. Escaped root request (outside framePrefix, shellPrefix, and /api/plugins/db/*)
      // Recorded as violation (secrets scrubbed) and answered WITHOUT CORS headers.
      const scrubList = [
        shellSecret,
        frameToken,
        ...(backend ? [backend.pageToken, backend.ownerToken] : []),
      ]
      diag.recordEscaped({
        method: req.method,
        path: scrubSecrets(pathname + url.search, scrubList),
        origin: req.headers.get("origin") ?? "",
        referer: scrubSecrets(req.headers.get("referer") ?? "", scrubList),
        at: Date.now(),
      })
      const status = pathname.startsWith("/api/") ? 401 : 404
      return new Response(status === 401 ? "unauthorized" : "not found", {
        status,
        headers: baseHeaders,
      })
    },
    websocket: {
      open(ws) {
        const data = ws.data
        const reg = { ws, surface: data.surface }
        activeSockets.add(reg)
        diag.wsOpenCount = activeSockets.size
        const Socket = WebSocket as typeof WebSocket & {
          new (
            url: string,
            options: { headers: Record<string, string>; protocols?: string[] },
          ): WebSocket
        }
        let upstream: WebSocket
        try {
          upstream = new Socket(data.target, {
            headers: data.headers,
            ...(data.protocols?.length ? { protocols: data.protocols } : {}),
          })
        } catch {
          activeSockets.delete(reg)
          diag.wsOpenCount = activeSockets.size
          safeCloseWs(ws, 1011)
          return
        }
        upstream.binaryType = "arraybuffer"
        data.upstream = upstream
        const clearTimer = () => {
          if (data.connectTimer) {
            clearTimeout(data.connectTimer)
            data.connectTimer = null
          }
        }
        data.connectTimer = setTimeout(() => {
          clearTimer()
          data.queue = []
          data.queueBytes = 0
          safeCloseWs(ws, 1011, "upstream timeout")
          try {
            upstream.close()
          } catch {}
        }, WS_CONNECT_TIMEOUT_MS)

        upstream.addEventListener("open", () => {
          clearTimer()
          if (data.closed || state.authMode === "expired") {
            data.queue = []
            data.queueBytes = 0
            try {
              upstream.close()
            } catch {}
            return
          }
          const pending = data.queue
          data.queue = []
          data.queueBytes = 0
          for (const item of pending) {
            try {
              upstream.send(item)
            } catch {
              safeCloseWs(ws, 1011)
              try {
                upstream.close()
              } catch {}
              return
            }
          }
        })
        upstream.addEventListener("message", (event) => {
          if (data.closed || state.authMode === "expired") {
            safeCloseWs(ws, 1008, "revoked")
            try {
              upstream.close()
            } catch {}
            return
          }
          try {
            ws.send(event.data)
          } catch {
            safeCloseWs(ws, 1011)
            try {
              upstream.close()
            } catch {}
          }
        })
        upstream.addEventListener("error", () => {
          clearTimer()
          data.queue = []
          data.queueBytes = 0
          safeCloseWs(ws, 1011)
        })
        upstream.addEventListener("close", (event) => {
          clearTimer()
          data.queue = []
          data.queueBytes = 0
          diag.pushBounded(diag.wsCloseCodes, event.code)
          const code = forwardableCloseCode(event.code)
          safeCloseWs(ws, code, code !== undefined ? event.reason : undefined)
        })
      },
      message(ws, message) {
        const data = ws.data
        if (data.closed || state.authMode === "expired") {
          safeCloseWs(ws, 1008, "revoked")
          return
        }
        const upstream = data.upstream
        if (!upstream) return
        if (upstream.readyState === WebSocket.OPEN) {
          try {
            upstream.send(message)
          } catch {
            safeCloseWs(ws, 1011)
          }
          return
        }
        if (upstream.readyState === WebSocket.CONNECTING) {
          const bytes =
            typeof message === "string"
              ? Buffer.byteLength(message)
              : message.byteLength
          if (
            data.queue.length >= WS_QUEUE_MAX_FRAMES ||
            data.queueBytes + bytes > WS_QUEUE_MAX_BYTES
          ) {
            data.queue = []
            data.queueBytes = 0
            safeCloseWs(ws, 1008, "queue overflow")
            try {
              upstream.close()
            } catch {}
            return
          }
          data.queue.push(message)
          data.queueBytes += bytes
        }
      },
      close(ws, code, reason) {
        const data = ws.data
        data.closed = true
        data.queue = []
        data.queueBytes = 0
        if (data.connectTimer) {
          clearTimeout(data.connectTimer)
          data.connectTimer = null
        }
        for (const entry of [...activeSockets]) {
          if (entry.ws === ws) activeSockets.delete(entry)
        }
        diag.wsOpenCount = activeSockets.size
        const fwd = forwardableCloseCode(code)
        try {
          if (fwd !== undefined) data.upstream?.close(fwd, reason)
          else data.upstream?.close()
        } catch {}
      },
    },
  })

  const cleanup = () => {
    revokeActiveSockets()
    for (const c of [...sseClients]) c.close()
    sseClients.clear()
    dbWorker?.close()
    if (backend && backend.child.exitCode === null) {
      try {
        backend.child.kill("SIGKILL")
      } catch {}
    }
    try {
      server.stop(true)
    } catch {}
    rmSync(runDir, { recursive: true, force: true })
  }

  const gracefulExit = () => {
    void (async () => {
      revokeActiveSockets()
      for (const c of [...sseClients]) c.close()
      sseClients.clear()
      dbWorker?.close()
      if (backend) await backend.stop()
      try {
        server.stop(true)
      } catch {}
      rmSync(runDir, { recursive: true, force: true })
      process.exit(0)
    })()
  }

  process.once("exit", cleanup)
  process.once("SIGINT", gracefulExit)
  process.once("SIGTERM", gracefulExit)
  process.once("SIGHUP", gracefulExit)

  try {
    backend = await startPageBackend({
      runDir,
      stageDir: nextStageDir(current.report.revision),
      manifest: current.manifest,
      files: current.files,
      serverCode: current.serverCode,
      uiHtml: current.uiHtml,
      controlPort: server.port,
      language: state.language,
      secretsToScrub: [shellSecret, frameToken],
      onLog: () => {},
    })
  } catch (err) {
    cleanup()
    throw err
  }

  const base = `http://127.0.0.1:${server.port}${shellPrefix}`
  return {
    url: base,
    stageUrl: `${base}?stage=1`,
    framePrefix,
    diagnosticsUrl: `${base}diagnostics`,
    controlUrl: `${base}control`,
    probeUrl: `${base}probe`,
    ...current.report,
    frozen: opts.frozen,
  }
}

async function main() {
  if (process.argv[2] === "--db-worker") {
    await runPluginDbWorker()
    process.exit(0)
  }

  const {
    positionals: [command, dir, ...extra],
    values,
  } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      port: { type: "string" },
      revision: { type: "string" },
      frozen: { type: "boolean", default: false },
      theme: { type: "boolean" },
      "no-server": { type: "boolean", default: false },
    },
  })
  if (!dir || extra.length || !["dev", "test"].includes(command))
    throw new Error(
      "Usage: plugin-dev dev DIR [--theme] [--port N] [--frozen] | test DIR",
    )
  const port = Number(values.port ?? 0)
  if (!/^\d+$/.test(values.port ?? "0") || port > 65535)
    throw new Error("Invalid port")
  const root = resolve(dir)
  const frozen = values.frozen
  const noServer = values["no-server"]
  const initial = snapshot(root)
  if (
    values.revision !== undefined &&
    (!frozen || values.revision !== initial.revision)
  )
    throw new Error(
      "Plugin source changed after council approval; review the new revision",
    )

  if (values.theme) {
    if (command !== "dev" || noServer) throw Error("Use dev DIR --theme")
    return runThemeStudio(
      readManifest(initial.files),
      initial.revision,
      port,
      csrfCheckOk,
    )
  }
  const current = buildPlugin(initial, { noServer })
  if (command === "test") {
    if (current.kind === "ui") current.db?.close()
    const manifest = current.manifest
    if (manifest.services?.exports) {
      const workers = manifest.services.exports.map((service) => {
        const file = manifest.files?.find((f) => f.name === service.entry)
        const source = file && initial.files.get(file.source)
        if (
          !source?.length ||
          !source.toString().trim() ||
          source.length > SERVICE_SOURCE_MAX
        )
          throw new Error(`Missing or oversized service source: ${service.entry}`)
        const transpiler = new Bun.Transpiler({ loader: "ts" })
        const scan = transpiler.scan(source.toString())
        if (scan.imports.length || !scan.exports.includes("default"))
          throw new Error(
            `Expected one standalone module with a default export: ${service.entry}`,
          )
        transpiler.transformSync(source.toString())
        const digest = createHash("sha256").update(source).digest("hex")
        return {
          interface: service.interface,
          methods: service.methods.map((m) => m.name),
          pin: `${manifest.id}@${manifest.version}/${service.entry}=${digest}`,
        }
      })
      return {
        ok: true,
        mode: "service",
        pluginId: manifest.id,
        revision: initial.revision,
        workers,
      }
    }
    const tours = checkTours(current.manifest, initial.files)
    return tours.length ? { ...current.report, tours } : current.report
  }
  if (current.kind === "worker")
    throw new Error("Worker preview is disabled. Use ob-plugin test for static validation.")
  if (
    current.kind === "none" &&
    (current.manifest.dashboard?.themes?.length || current.manifest.dashboard?.appearance)
  )
    return runThemeStudio(current.manifest, initial.revision, port, csrfCheckOk)
  if (current.kind === "none")
    throw new Error(
      `Nothing to preview: ${current.report.pluginId} declares neither dashboard.pages.ui nor dashboard.pages.entry`,
    )

  if (current.kind === "fullstack") {
    return await runFullstackServer(root, current, { port, frozen })
  }

  const prefix = `/${randomBytes(24).toString("hex")}/`

  if (current.kind === "api") {
    const api = current
    const runDir = mkdtempSync(join(tmpdir(), "ob-plugin-dev-api-"))
    const apiState = defaultSimState({})
    const dbWorker = api.dbSpec
      ? new DevDbWorker(join(runDir, "plugin.sqlite"), api.dbSpec)
      : null
    let backend: BackendHandle | null = null
    const apiIdleTimeout = devIdleTimeoutSeconds()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      development: false,
      ...(apiIdleTimeout !== undefined ? { idleTimeout: apiIdleTimeout } : {}),
      maxRequestBodySize: SHELL_BODY_MAX,
      async fetch(req, listener) {
        const host = `127.0.0.1:${listener.port}`
        if (req.headers.get("host") !== host)
          return new Response(null, { status: 403 })
        const url = new URL(req.url)
        const path = url.pathname
        if (path === "/api/plugins/interactions") {
          return handleDevInteractions(req, backend)
        }
        if (
          path === "/api/plugins/db/query" ||
          path === "/api/plugins/db/exec"
        ) {
          if (req.headers.get("origin") !== null)
            return new Response(null, { status: 403 })
          if (req.method !== "POST")
            return jsonWithBigInt(
              { error: "method not allowed", code: "method_not_allowed" },
              405,
            )
          const token = req.headers.get("x-open-bot-page-token") ?? ""
          if (!backend || !safeTokenEqual(token, backend.pageToken))
            return jsonWithBigInt(
              { error: "unauthorized", code: "unauthorized" },
              401,
            )
          if (!dbWorker)
            return jsonWithBigInt(
              { error: "plugin has no database", code: "plugin_db_not_found" },
              404,
            )
          const read = await readBoundedText(req, PLUGIN_DB_BODY_MAX)
          if (!read.ok)
            return jsonWithBigInt(
              {
                error: "request body too large",
                code: "plugin_db_body_too_large",
              },
              413,
            )
          listener.timeout(req, 0)
          const route = path.endsWith("/query") ? "query" : "exec"
          try {
            const body = JSON.parse(read.text || "{}") as Record<
              string,
              unknown
            >
            if (route === "query") {
              if (typeof body.sql !== "string")
                throw new DevDbError(
                  "plugin_db_request",
                  "a read needs an sql text",
                )
              const res = await dbWorker.call("query", {
                sql: body.sql,
                params: body.params,
                limit: body.limit,
              })
              return jsonWithBigInt(res, 200)
            }
            const stmts = Array.isArray(body.stmts)
              ? body.stmts
              : typeof body.sql === "string"
                ? [{ sql: body.sql, params: body.params }]
                : null
            if (!stmts)
              throw new DevDbError(
                "plugin_db_request",
                "a write needs stmts or sql",
              )
            const res = await dbWorker.call("write", { stmts })
            return jsonWithBigInt(res, 200)
          } catch (err) {
            const code =
              err instanceof DevDbError ? err.code : "plugin_db_request"
            const status =
              code === "plugin_db_timeout"
                ? 503
                : code === "plugin_db_full"
                  ? 507
                  : code === "plugin_db_unavailable"
                    ? 503
                    : 400
            return jsonWithBigInt(
              {
                error: err instanceof Error ? err.message : String(err),
                code,
              },
              status,
            )
          }
        }
        if (!shellOriginAllowed(req, host, false))
          return new Response(null, { status: 403 })
        if (!path.startsWith(prefix)) return new Response(null, { status: 404 })
        if (!backend)
          return Response.json(
            { error: "plugin backend starting" },
            { status: 503, headers: baseHeaders },
          )
        const rel = path.slice(prefix.length)
        if (rel === "revision" && req.method === "GET")
          return Response.json(
            { revision: api.report.revision },
            { headers: baseHeaders },
          )
        if (rel === "probe" && req.method === "GET") {
          listener.timeout(req, 0)
          const result = await probeNonIframeSurfaces(
            api.manifest,
            backend,
            apiState,
          )
          return Response.json(result, { headers: baseHeaders })
        }
        if (rel === "" && req.method === "GET") {
          return Response.json(
            {
              ...api.report,
              frozen,
              backendPort: backend.backendPort,
              endpoints: {
                healthz: `${prefix}healthz`,
                probe: `${prefix}probe`,
                mentions: api.report.mentions.map((m) => ({
                  section: m.section,
                  url: `${prefix}${m.path.replace(/^\/+/, "")}`,
                })),
              },
            },
            { headers: baseHeaders },
          )
        }
        const safeRest = sanitizePluginRest(`/${rel}`)
        if (!safeRest) return new Response("bad path", { status: 400 })
        listener.timeout(req, 0)
        const fwdHeaders = stripFrameRequestHeaders(
          req.headers,
          backend.pageToken,
          "en",
          backend.ownerToken,
        )
        const target = `http://127.0.0.1:${backend.backendPort}${safeRest}${url.search}`
        // Headers-only timeout so proxied SSE/streaming responses stay open past 15s.
        const headerTimeout = new AbortController()
        let timedOut = false
        const headerTimer = setTimeout(() => {
          timedOut = true
          headerTimeout.abort()
        }, devProxyHeaderTimeoutMs(15_000))
        headerTimer.unref?.()
        const signal = req.signal
          ? AbortSignal.any([headerTimeout.signal, req.signal])
          : headerTimeout.signal
        try {
          const res = await fetch(target, {
            method: req.method,
            headers: fwdHeaders,
            body:
              req.method === "GET" || req.method === "HEAD"
                ? undefined
                : req.body,
            signal,
          })
          clearTimeout(headerTimer)
          const outHeaders = new Headers(res.headers)
          for (const [k, v] of Object.entries(baseHeaders)) outHeaders.set(k, v)
          if (req.method === "HEAD") {
            try {
              await res.body?.cancel()
            } catch {}
            return new Response(null, {
              status: res.status,
              headers: outHeaders,
            })
          }
          return new Response(res.body, {
            status: res.status,
            headers: outHeaders,
          })
        } catch {
          clearTimeout(headerTimer)
          return Response.json(
            { error: timedOut ? "upstream timed out" : "plugin backend unavailable" },
            { status: timedOut ? 504 : 502, headers: baseHeaders },
          )
        }
      },
    })
    try {
      backend = await startPageBackend({
        runDir,
        stageDir: join(runDir, "build"),
        manifest: api.manifest,
        files: api.files,
        serverCode: api.serverCode,
        controlPort: server.port,
        language: "en",
        secretsToScrub: [prefix],
        onLog: () => {},
      })
    } catch (err) {
      server.stop(true)
      dbWorker?.close()
      rmSync(runDir, { recursive: true, force: true })
      throw err
    }
    const cleanup = () => {
      if (backend && backend.child.exitCode === null) {
        try {
          backend.child.kill("SIGKILL")
        } catch {}
      }
      dbWorker?.close()
      rmSync(runDir, { recursive: true, force: true })
    }
    process.once("exit", cleanup)
    process.once("SIGINT", () => {
      cleanup()
      process.exit(0)
    })
    process.once("SIGTERM", () => {
      cleanup()
      process.exit(0)
    })
    const base = `http://127.0.0.1:${server.port}${prefix}`
    return {
      url: base,
      probeUrl: `${base}probe`,
      backendPort: backend.backendPort,
      ...api.report,
      frozen,
    }
  }

  // UI-only mode (or --no-server)
  let uiCurrent: UiBuild = current
  const stores = { localStorage: memoryStore(), sessionStorage: memoryStore() }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    maxRequestBodySize: SHELL_BODY_MAX,
    async fetch(req, listener) {
      const host = `127.0.0.1:${listener.port}`
      if (req.headers.get("host") !== host)
        return new Response(null, { status: 403 })
      const path = new URL(req.url).pathname
      const storage = path === prefix + "storage"
      if ((storage || path === prefix + "db") && req.method === "POST") {
        if (
          req.headers.get("origin") !== `http://${host}` ||
          req.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() !== "application/json"
        )
          return new Response(null, { status: 403 })
        try {
          const data = (await req.json()) as Record<string, unknown>
          if (storage) {
            const thread = typeof data.thread === "string" ? data.thread : null
            const value = pluginStorage(
              {
                identity: "preview",
                pluginId: uiCurrent.report.pluginId,
                installId: prefix,
                thread,
                windowId: 1,
              },
              data.message as StorageMessage,
              stores,
            )
            return Response.json({ ok: true, value }, { headers: baseHeaders })
          }
          return jsonWithBigInt(
            { ok: true, value: rpcInMemory(uiCurrent.db, data) },
            200,
          )
        } catch (err) {
          const code =
            err instanceof DevDbError ||
            err instanceof DbEngineError ||
            err instanceof PluginStorageError
              ? err.code
              : storage
                ? "storage_invalid"
                : uiCurrent.db
                  ? "plugin_db_request"
                  : "plugin_db_unavailable"
          return Response.json(
            { ok: false, error: { code, message: String(err) } },
            { headers: baseHeaders },
          )
        }
      }
      if (
        req.method !== "GET" ||
        ![prefix, prefix + "frame", prefix + "revision"].includes(path)
      )
        return new Response(null, { status: 404 })
      try {
        // Frozen previews never touch the checkout again, even on the first GET.
        const source = frozen ? undefined : snapshot(root)
        if (path === prefix + "revision")
          return Response.json(
            { revision: source?.revision ?? uiCurrent.report.revision },
            { headers: baseHeaders },
          )
        if (source && source.revision !== uiCurrent.report.revision) {
          const rebuilt = buildPlugin(source, {
            noServer,
            previousUiDb: uiCurrent.db,
          })
          if (rebuilt.kind !== "ui")
            throw new Error(
              "Switched from UI to another mode; restart ob-plugin dev",
            )
          uiCurrent = rebuilt
        }
        if (path === prefix + "frame")
          return htmlResponse(uiCurrent.frame, true)
        return htmlResponse(devShell({ ...uiCurrent.report, themes: uiCurrent.manifest.dashboard?.themes, dashboardActions: uiCurrent.manifest.permissions?.dashboardActions, providerAccounts: uiCurrent.manifest.permissions?.providerAccounts, frozen }), false)
      } catch (err) {
        return new Response(String(err), {
          status: 400,
          headers: { ...baseHeaders, "content-type": "text/plain" },
        })
      }
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}${prefix}`,
    ...uiCurrent.report,
    frozen,
  }
}

if (import.meta.main) {
  main()
    .then((out) => console.log(JSON.stringify(out)))
    .catch((err) => {
      const stderrTail =
        err && typeof err === "object" && "stderrTail" in err
          ? String((err as { stderrTail?: unknown }).stderrTail ?? "")
          : undefined
      console.log(
        JSON.stringify({
          ok: false,
          error: String(err),
          ...(stderrTail ? { stderrTail } : {}),
        }),
      )
      process.exitCode = 1
    })
}
