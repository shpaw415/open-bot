#!/usr/bin/env bun
// ob-pages-logs — read-only Cloudflare Pages diagnostics (#177).
//
// Three verbs, all GET-only against documented Cloudflare surfaces:
//   deployments  list a project's deployments, newest first
//   build        one deployment's build metadata + its BUILD LOG
//   functions    print the documented one-liner for LIVE Functions logs
//
// Why it exists: `wrangler pages deployment list` only reports a status, the
// dashboard path needs the user's 2FA, and `wrangler pages deployment tail`
// streams Function invocation logs — not the build log. The build log has a
// documented REST endpoint ("Get Pages deployment logs") that no Wrangler
// command exposes, so this CLI calls it with the credential Wrangler already
// holds. The credential stays inside this process: it is read from
// CLOUDFLARE_API_TOKEN or from Wrangler's own OAuth config file, placed in the
// Authorization header of GET requests, and never echoed, logged, or handed to
// a child process. There is no code path that sends anything but GET.
//
// Documented sources (checked 2026-12-08):
//   https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/list/
//   https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/get/
//   https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/subresources/history/subresources/logs/methods/get/
//   https://developers.cloudflare.com/api/resources/accounts/methods/list/
//   https://developers.cloudflare.com/workers/wrangler/commands/pages/
//   https://developers.cloudflare.com/workers/wrangler/commands/general/
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"

const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4"
// Test hook only: a loopback override lets the test suite stand in for the
// API. A non-loopback value is refused, so the Authorization header can never
// be pointed at another host through the environment.
const API_BASE_ENV = "OB_PAGES_LOGS_API_BASE"
const EXIT_OK = 0
const EXIT_ERROR = 1
const EXIT_USAGE = 2
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100
const DEFAULT_LINES = 200
const MAX_LINES = 2000
const MAX_LINE_CHARS = 2000
const MAX_FIELD_CHARS = 300
const MAX_BODY_CHARS = 8 * 1024 * 1024
const WRANGLER_TIMEOUT_MS = 45_000
const REQUEST_TIMEOUT_MS = 20_000

export const DOCS = {
  deploymentsList:
    "https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/list/",
  deploymentGet:
    "https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/methods/get/",
  deploymentLogs:
    "https://developers.cloudflare.com/api/resources/pages/subresources/projects/subresources/deployments/subresources/history/subresources/logs/methods/get/",
  accountsList:
    "https://developers.cloudflare.com/api/resources/accounts/methods/list/",
  wranglerPages:
    "https://developers.cloudflare.com/workers/wrangler/commands/pages/",
} as const

export const FUNCTIONS_LOG_LABEL = "live Functions logs (not a build log)"
export const BUILD_LOG_LABEL = "build log"
export const OAUTH_NOTE =
  "A 2FA wall in the Cloudflare dashboard or in the browser login flow does not prove the OAuth session expired. `wrangler whoami` is the check; when Wrangler is installed, ob-pages-logs also asks Wrangler itself (non-interactively — wranglerChecked in this answer) before answering token_expired."

const PROJECT_RE = /^[a-z0-9][a-z0-9-]*$/
const DEPLOYMENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ACCOUNT_RE = /^[0-9a-f]{32}$/

export const USAGE = `ob-pages-logs — read-only Cloudflare Pages diagnostics (GET only; never deploys, never prints a token)

Usage:
  ob-pages-logs deployments PROJECT [--env production|preview] [--limit N] [--account ID] [--json]
  ob-pages-logs build PROJECT DEPLOYMENT_ID [--lines N] [--account ID] [--json]
  ob-pages-logs functions PROJECT [--json]
  ob-pages-logs help

deployments  lists a project's deployments newest first (--limit 1-100, default 10)
build        build metadata (command, source, stages with timings) + the BUILD LOG (--lines 1-2000, default 200, last lines)
functions    prints the documented one-liner for LIVE Functions logs; runs nothing

Credential (never printed): CLOUDFLARE_API_TOKEN, else the Wrangler OAuth session.
Account: --account ID, else CLOUDFLARE_ACCOUNT_ID, else the account list.
Exit codes: 0 ok / 1 error / 2 usage. Errors are typed JSON on stderr.`

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type RunResult = {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

type FileSystem = {
  stat: (path: string) => Promise<"file" | "dir" | null>
  readText: (path: string) => Promise<string>
  list: (path: string) => Promise<string[]>
}

export type Deps = {
  fetch?: FetchLike
  env?: Record<string, string | undefined>
  now?: () => Date
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  fs?: FileSystem
  which?: (name: string) => string | null
  run?: (
    argv: string[],
    timeoutMs: number,
    env: Record<string, string>,
  ) => Promise<Omit<RunResult, "timedOut"> & { timedOut?: boolean }>
  requestTimeoutMs?: number
  wranglerTimeoutMs?: number
}

export type Parsed =
  | { verb: "help" }
  | {
      verb: "deployments"
      project: string
      env: string | null
      limit: number
      account: string | null
      json: boolean
    }
  | {
      verb: "build"
      project: string
      deploymentId: string
      lines: number
      account: string | null
      json: boolean
    }
  | { verb: "functions"; project: string; json: boolean }

const SPECS: Record<string, { positional: number; flags: string[] }> = {
  deployments: { positional: 1, flags: ["--env", "--limit", "--account"] },
  build: { positional: 2, flags: ["--lines", "--account"] },
  functions: { positional: 1, flags: [] },
}

class CliError extends Error {
  exit: number
  details: Record<string, unknown>
  constructor(
    public code: string,
    message: string,
    details: Record<string, unknown> = {},
    exit = EXIT_ERROR,
  ) {
    super(message)
    this.name = "CliError"
    this.exit = exit
    this.details = details
  }
}

const usageError = (message: string) =>
  new CliError("usage", message, {}, EXIT_USAGE)

function positiveInt(value: string, flag: string, max: number): number {
  if (!/^[1-9][0-9]{0,3}$/.test(value) || Number(value) > max)
    throw usageError(`${flag} expects a whole number from 1 to ${max}`)
  return Number(value)
}

// A mistyped verb or option is echoed back to the caller: bound it, argv is
// the caller's and can be anything.
const shown = (value: string) =>
  JSON.stringify(value.length > 48 ? `${value.slice(0, 48)}…` : value)

export function parseArgs(argv: string[]): Parsed {
  if (argv.length === 0) throw usageError("missing verb")
  const [verb, ...rest] = argv
  if (verb === "help" || verb === "--help" || verb === "-h")
    return { verb: "help" }
  const spec = SPECS[verb]
  if (!spec) throw usageError(`unknown verb ${shown(verb)}`)

  const positional: string[] = []
  const flags: Record<string, string> = {}
  let json = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--help" || arg === "-h") return { verb: "help" }
    if (!arg.startsWith("--")) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf("=")
    const name = eq === -1 ? arg : arg.slice(0, eq)
    if (!spec.flags.includes(name))
      throw usageError(`unknown option ${shown(name)} for ${shown(verb)}`)
    const value = eq === -1 ? rest[++i] : arg.slice(eq + 1)
    if (value === undefined || value === "")
      throw usageError(`option ${shown(name)} needs a value`)
    if (name in flags) throw usageError(`option ${shown(name)} was given twice`)
    flags[name] = value
  }
  if (positional.length !== spec.positional)
    throw usageError(
      spec.positional === 1
        ? `"${verb}" takes exactly one PROJECT name`
        : `"${verb}" takes PROJECT and DEPLOYMENT_ID`,
    )
  const project = positional[0]
  if (!project || !PROJECT_RE.test(project) || project.length > 100)
    throw usageError(
      "PROJECT must begin with a lowercase letter or digit and contain only lowercase letters, digits, and hyphens",
    )
  const account = flags["--account"] ?? null
  if (account !== null && !ACCOUNT_RE.test(account))
    throw usageError("--account expects a 32-hex account id")

  // SPECS validated the verb, so it is one of the three literal names.
  const name = verb as "deployments" | "build" | "functions"
  if (name === "functions") return { verb: name, project, json }
  if (name === "deployments") {
    const env = flags["--env"] ?? null
    if (env !== null && env !== "production" && env !== "preview")
      throw usageError("--env expects production or preview")
    return {
      verb: name,
      project,
      env,
      limit:
        flags["--limit"] === undefined
          ? DEFAULT_LIMIT
          : positiveInt(flags["--limit"], "--limit", MAX_LIMIT),
      account,
      json,
    }
  }
  const deploymentId = positional[1]
  if (!deploymentId || !DEPLOYMENT_RE.test(deploymentId))
    throw usageError(
      'DEPLOYMENT_ID must be the deployment UUID shown by "deployments"',
    )
  return {
    verb: name,
    project,
    deploymentId,
    lines:
      flags["--lines"] === undefined
        ? DEFAULT_LINES
        : positiveInt(flags["--lines"], "--lines", MAX_LINES),
    account,
    json,
  }
}

// ---------------------------------------------------------------------------
// Secret hygiene
// ---------------------------------------------------------------------------

const REDACTED = "[redacted]"

type SecretShape = {
  pattern: RegExp
  replacement: string
  /** Keeps capture group 1 (the scheme) in front of the marker. */
  keepPrefix?: boolean
  /** A 40-hex run is a git commit hash, not a credential: leave it alone. */
  keepHex40?: boolean
}

// The desktop watchdog's secret shapes plus the Cloudflare-specific ones, so
// a build log that echoes a credential never reaches the model exchange in
// the clear.
const SECRET_SHAPES: SecretShape[] = [
  {
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replacement: `${REDACTED}:private_key`,
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: `${REDACTED}:bearer`,
    keepPrefix: true,
  },
  {
    pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/g,
    replacement: `${REDACTED}:key`,
  },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: `${REDACTED}:key` },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
    replacement: `${REDACTED}:token`,
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: `${REDACTED}:token`,
  },
  { pattern: /\bcfoat_[A-Za-z0-9_-]{8,}\b/g, replacement: `${REDACTED}:token` },
  {
    pattern: /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,}\b/g,
    replacement: `${REDACTED}:jwt`,
  },
  {
    // Cloudflare API tokens are exactly 40 base62 characters.
    pattern: /\b[A-Za-z0-9_-]{40}\b/g,
    replacement: `${REDACTED}:token`,
    keepHex40: true,
  },
]

const SECRET_ASSIGNMENT =
  /\b((?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|apikey|secret|token|password|passwd|pwd))((?:["'`]\s*)?\s*[:=]\s*["'`]?)([^\s"'`,;)&|]{8,})/gi

const HEX_40 = /^(?:[0-9a-f]{40}|[0-9A-F]{40}|\d{40})$/

/** Mask credential-shaped spans in remote text (build log lines, API and
 * Wrangler messages). Deliberately a superset of the watchdog's secret rules:
 * whatever passes through here never trips them. */
export function maskSecrets(text: string): string {
  let out = text.replace(
    SECRET_ASSIGNMENT,
    (_match, name: string, separator: string) =>
      `${name}${separator}${REDACTED}`,
  )
  for (const { pattern, replacement, keepPrefix, keepHex40 } of SECRET_SHAPES)
    out = out.replace(pattern, (match, prefix?: string) => {
      if (keepHex40 && HEX_40.test(match)) return match
      return keepPrefix ? `${prefix ?? ""}${replacement}` : replacement
    })
  return out
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text
}

const clean = (value: unknown, max = MAX_FIELD_CHARS) =>
  typeof value === "string" ? clip(maskSecrets(value), max) : null

// ---------------------------------------------------------------------------
// Wrangler credential file (read only; never printed)
// ---------------------------------------------------------------------------

export type AuthFile = {
  oauthToken: string | null
  refreshToken: string | null
  expirationTime: string | null
  scopes: string[] | null
  apiToken: string | null
}

function unquote(raw: string): string {
  const body = raw.trim()
  if (body.length >= 2 && body.startsWith('"') && body.endsWith('"'))
    return body.slice(1, -1).replace(/\\(["\\])/g, "$1")
  if (body.length >= 2 && body.startsWith("'") && body.endsWith("'"))
    return body.slice(1, -1)
  return body
}

/** Minimal reader for the keys Wrangler writes to its OAuth TOML
 * (`oauth_token`, `refresh_token`, `expiration_time`, `scopes`, and the
 * deprecated v1 `api_token`); everything else in the file is ignored. */
export function parseWranglerAuthToml(text: string): AuthFile {
  const out: AuthFile = {
    oauthToken: null,
    refreshToken: null,
    expirationTime: null,
    scopes: null,
    apiToken: null,
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#") || line.startsWith("[")) continue
    const kv = /^([\w-]+)\s*=\s*(.+)$/.exec(line)
    if (!kv) continue
    const [, key, raw] = kv
    if (key === "scopes") {
      if (raw.trim().startsWith("[")) {
        out.scopes = [...raw.matchAll(/"([^"]*)"/g)].map(
          (match) => match[1] ?? "",
        )
        if (out.scopes.length === 0) out.scopes = null
      }
      continue
    }
    const value = unquote(raw)
    if (key === "oauth_token") out.oauthToken = value || null
    else if (key === "refresh_token") out.refreshToken = value || null
    else if (key === "expiration_time") out.expirationTime = value || null
    else if (key === "api_token") out.apiToken = value || null
  }
  return out
}

/** Wrangler's global config directory: the legacy `$HOME/.wrangler` when that
 * directory exists, else the XDG one (`$XDG_CONFIG_HOME/.wrangler`). */
export async function wranglerConfigDir(
  env: Record<string, string | undefined>,
  fs: FileSystem,
): Promise<string | null> {
  const home = env.HOME
  if (!home) return null
  const legacy = join(home, ".wrangler")
  if ((await fs.stat(legacy)) === "dir") return legacy
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), ".wrangler")
}

export type StoreState =
  | {
      status: "ok"
      token: string
      expiresAt: string
      scopes: string[] | null
      refreshToken: string | null
      file: string
    }
  | { status: "expired"; expiresAt: string; file: string }
  | { status: "encrypted"; file: string }
  | { status: "unreadable"; file: string }
  | { status: "named_profile"; files: string[] }
  | { status: "missing" }

const nowMs = (deps: Deps) => (deps.now ?? (() => new Date()))().getTime()

function storedAuthState(
  auth: AuthFile,
  file: string,
  deps: Deps,
): StoreState | null {
  const token = auth.oauthToken ?? auth.apiToken
  if (!token) return null
  const expiresAt = auth.expirationTime
  // Like Wrangler: no expiration time means expired.
  if (expiresAt && Date.parse(expiresAt) > nowMs(deps))
    return {
      status: "ok",
      token,
      expiresAt,
      scopes: auth.scopes,
      refreshToken: auth.refreshToken,
      file,
    }
  return { status: "expired", expiresAt: expiresAt ?? "", file }
}

export async function readWranglerStore(deps: Deps): Promise<StoreState> {
  const fs = deps.fs ?? nodeFs
  const dir = await wranglerConfigDir(deps.env ?? process.env, fs)
  if (!dir) return { status: "missing" }
  const configDir = join(dir, "config")
  const plain = join(configDir, "default.toml")
  if ((await fs.stat(plain)) === "file") {
    let text: string
    try {
      text = await fs.readText(plain)
    } catch {
      return { status: "unreadable", file: plain }
    }
    const state = storedAuthState(parseWranglerAuthToml(text), plain, deps)
    if (state) return state
  }
  const encrypted = join(configDir, "default.enc")
  if ((await fs.stat(encrypted)) === "file")
    return { status: "encrypted", file: encrypted }
  const profiles = (await fs.list(configDir))
    .filter((name) => name.endsWith(".toml") && name !== "default.toml")
    .sort()
    .map((name) => join(configDir, name))
  if (profiles.length > 0) return { status: "named_profile", files: profiles }
  return { status: "missing" }
}

// ---------------------------------------------------------------------------
// Runtime context
// ---------------------------------------------------------------------------

type TokenAuth = {
  kind: "token"
  token: string
  source: "env_token" | "wrangler_oauth"
  renewed: boolean
  expiresAt: string | null
}

type Auth = TokenAuth | { kind: "wrangler_only"; store: StoreState["status"] }

type Ctx = {
  deps: Deps
  env: Record<string, string | undefined>
  apiBase: string
  fetch: FetchLike
  secrets: Set<string>
  auth: Auth
  account: string | null
  accountHint: string | null
  canRenew: boolean
  wrangler: string | null
}

const nodeFs: FileSystem = {
  stat: (path) => {
    try {
      return Promise.resolve(statSync(path).isDirectory() ? "dir" : "file")
    } catch {
      return Promise.resolve(null)
    }
  },
  readText: (path) => Bun.file(path).text(),
  list: (path) => {
    try {
      return Promise.resolve(readdirSync(path))
    } catch {
      return Promise.resolve([])
    }
  },
}

async function spawnCaptured(
  argv: string[],
  timeoutMs: number,
  overrides: Record<string, string>,
): Promise<RunResult> {
  const proc = Bun.spawn(argv, {
    env: { ...process.env, ...overrides },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill()
  }, timeoutMs)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return { ok: code === 0 && !timedOut, code, stdout, stderr, timedOut }
}

function findWrangler(ctx: Ctx): string | null {
  const override = ctx.env.WRANGLER_BIN
  if (override) return override
  const which = ctx.deps.which ?? ((name: string) => Bun.which(name))
  return which("wrangler")
}

// No `--json`: older Wranglers (4.59 answers "Unknown argument: json") would
// fail before renewing anything, and only the exit code and stderr are read.
const WRANGLER_PROBE = ["pages", "project", "list"] as const

/** Run a read-only Wrangler command. `CI=true` keeps Wrangler non-interactive:
 * it renews an expired session itself when the refresh token is still valid,
 * and it fails instead of opening a browser login. */
async function runWrangler(ctx: Ctx, args: string[]): Promise<RunResult> {
  if (!ctx.wrangler) throw new Error("internal: wrangler missing")
  const timeoutMs = ctx.deps.wranglerTimeoutMs ?? WRANGLER_TIMEOUT_MS
  // A multi-account credential cannot pick its account non-interactively.
  const account = ctx.account ?? ctx.accountHint
  const overrides = {
    CI: "true",
    WRANGLER_SEND_METRICS: "false",
    NO_COLOR: "1",
    ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}),
  }
  if (ctx.deps.run) {
    const result = await ctx.deps.run(
      [ctx.wrangler, ...args],
      timeoutMs,
      overrides,
    )
    return { ...result, timedOut: result.timedOut ?? false }
  }
  try {
    return await spawnCaptured([ctx.wrangler, ...args], timeoutMs, overrides)
  } catch {
    return { ok: false, code: null, stdout: "", stderr: "", timedOut: false }
  }
}

/** True when Wrangler itself ran and gave a verdict (it exited on its own). */
const wranglerAnswered = (result: RunResult | null): result is RunResult =>
  result !== null && result.code !== null && !result.timedOut

function wranglerFailure(result: RunResult | null): string | null {
  if (!result) return null
  if (result.timedOut) return "wrangler did not answer in time"
  if (result.code === null) return "wrangler could not be started"
  const said = maskSecrets((result.stderr || result.stdout).trim())
  return said
    ? clip(said, MAX_FIELD_CHARS)
    : `wrangler exited with code ${result.code} without a message`
}

/** After Wrangler renewed or confirmed its session, read it again: a renewed
 * session lands in the plain config file this process can hold. */
async function tokenAfterWrangler(
  ctx: Ctx,
  store: StoreState,
): Promise<TokenAuth | null> {
  if (store.status === "ok")
    return {
      kind: "token",
      token: store.token,
      source: "wrangler_oauth",
      renewed: true,
      expiresAt: store.expiresAt,
    }
  // With no default profile, Wrangler authenticated through the only named
  // profile it could have used for this directory.
  if (store.status === "named_profile" && store.files.length === 1) {
    const file = store.files[0]
    try {
      const state = storedAuthState(
        parseWranglerAuthToml(await (ctx.deps.fs ?? nodeFs).readText(file)),
        file,
        ctx.deps,
      )
      if (state?.status === "ok")
        return {
          kind: "token",
          token: state.token,
          source: "wrangler_oauth",
          renewed: true,
          expiresAt: state.expiresAt,
        }
    } catch {
      return null
    }
  }
  return null
}

const LOGIN_FIX =
  "Run `wrangler login` (add `--browser=false` to print the link and open it in the thread browser, or `--device --browser=false` when the callback port is unreachable), or set CLOUDFLARE_API_TOKEN to a token with Pages: Read."

// Used when Wrangler could not be asked: its read commands go through the
// login-or-refresh path, so one of them renews a session whose refresh token
// is still valid.
const RENEW_FIX =
  "Run a Wrangler read command once — `wrangler whoami` or `wrangler pages project list`: Wrangler renews an expired session itself while the refresh token is valid — then retry. If it reports not authenticated, run `wrangler login`."

// Used after Wrangler itself was asked and could not renew.
const LOGIN_AGAIN_FIX =
  "Wrangler itself could not renew the session. Run `wrangler login` to sign in again (`--browser=false` prints the link; `--device --browser=false` needs no callback port), or set CLOUDFLARE_API_TOKEN to a token with Pages: Read."

const ENV_TOKEN_FIX =
  "The API token was rejected: it is invalid, expired, or revoked. Create a token with Pages: Read and set CLOUDFLARE_API_TOKEN again."

function expiredError(details: Record<string, unknown>): CliError {
  return new CliError(
    "token_expired",
    "the Cloudflare credential is expired or was rejected",
    {
      fix: RENEW_FIX,
      note: OAUTH_NOTE,
      ...details,
    },
  )
}

/** Resolve the credential without ever surfacing it. Order: CLOUDFLARE_API_TOKEN,
 * then the Wrangler OAuth session file. Without a usable session file,
 * Wrangler itself is asked (non-interactively) to renew or confirm before any
 * verdict, so an expired session is never diagnosed from the file alone. */
async function resolveAuth(ctx: Ctx): Promise<Auth> {
  const envToken = ctx.env.CLOUDFLARE_API_TOKEN?.trim()
  if (envToken) {
    ctx.secrets.add(envToken)
    return {
      kind: "token",
      token: envToken,
      source: "env_token",
      renewed: false,
      expiresAt: null,
    }
  }
  if (ctx.env.CLOUDFLARE_API_KEY || ctx.env.CLOUDFLARE_EMAIL)
    throw new CliError(
      "unsupported",
      "CLOUDFLARE_API_KEY/CLOUDFLARE_EMAIL (a Global API key) is deliberately not handled",
      {
        reason: "global_api_key",
        fix: "Set CLOUDFLARE_API_TOKEN to an account-scoped token with Pages: Read, or unset both variables to use the Wrangler OAuth session.",
        note: "Wrangler gives that pair priority over its OAuth session, so silently falling back to another credential could read another account.",
      },
    )

  const store = await readWranglerStore(ctx.deps)
  if (store.status === "ok") {
    ctx.secrets.add(store.token)
    if (store.refreshToken) ctx.secrets.add(store.refreshToken)
    return {
      kind: "token",
      token: store.token,
      source: "wrangler_oauth",
      renewed: false,
      expiresAt: store.expiresAt,
    }
  }

  // No usable file credential: let Wrangler renew (it refreshes an expired
  // session on its own requireAuth path) or confirm the state, without prompting.
  const probe = ctx.wrangler
    ? await runWrangler(ctx, [...WRANGLER_PROBE])
    : null
  // Wrangler renews the session on disk before it answers, and can still
  // fail afterwards (a multi-account credential cannot pick an account
  // non-interactively): the store decides, not the exit code.
  const renewed = await tokenAfterWrangler(
    ctx,
    await readWranglerStore(ctx.deps),
  )
  if (renewed) {
    ctx.secrets.add(renewed.token)
    return renewed
  }
  if (probe?.ok) {
    // Wrangler is authenticated but stores the session where this process
    // cannot read it (keyring-encrypted store, or several named profiles).
    return { kind: "wrangler_only", store: store.status }
  }

  const answered = wranglerAnswered(probe)
  const base = {
    authFile:
      store.status === "expired" ||
      store.status === "encrypted" ||
      store.status === "unreadable"
        ? store.file
        : null,
    wranglerChecked: answered,
    wranglerError: wranglerFailure(probe),
  }
  if (store.status === "expired")
    throw expiredError({
      ...base,
      expiresAt: store.expiresAt || null,
      reason: answered
        ? "the stored OAuth session expired and Wrangler could not renew it"
        : probe
          ? "the stored OAuth session expired and Wrangler did not answer"
          : "the stored OAuth session expired and Wrangler is not installed to renew it",
      fix: answered ? LOGIN_AGAIN_FIX : RENEW_FIX,
    })
  if (store.status === "encrypted" || store.status === "unreadable")
    throw new CliError(
      "unsupported",
      store.status === "encrypted"
        ? "Wrangler stores its session in a keyring-encrypted file that ob-pages-logs cannot read"
        : "Wrangler's session file exists but could not be read",
      {
        ...base,
        reason:
          store.status === "encrypted"
            ? "credentials_encrypted"
            : "credentials_unreadable",
        fix: "Set CLOUDFLARE_API_TOKEN to a token with Pages: Read, or run `wrangler login --no-use-keyring` once to store the session in the plain config file.",
      },
    )
  if (store.status === "named_profile")
    throw new CliError(
      "unsupported",
      "Wrangler holds several named auth profiles here; ob-pages-logs reads the default profile only",
      {
        ...base,
        reason: "named_profile",
        fix: "Set CLOUDFLARE_API_TOKEN to a token with Pages: Read, or log in without a profile name so the default session file exists.",
      },
    )
  throw new CliError(
    "auth_missing",
    "no Cloudflare credential is available to ob-pages-logs",
    {
      ...base,
      reason: answered
        ? "CLOUDFLARE_API_TOKEN is not set and Wrangler confirms it is not logged in"
        : probe
          ? "CLOUDFLARE_API_TOKEN is not set, there is no Wrangler session file, and Wrangler did not answer"
          : "CLOUDFLARE_API_TOKEN is not set, Wrangler has no OAuth session file, and Wrangler is not installed",
      fix: ctx.wrangler
        ? LOGIN_FIX
        : "Install Wrangler and run `wrangler login`, or set CLOUDFLARE_API_TOKEN to a token with Pages: Read.",
      note: OAUTH_NOTE,
    },
  )
}

/** One renewal attempt through Wrangler (non-interactive), used after the API
 * rejects the session. */
async function renew(
  ctx: Ctx,
): Promise<
  { ok: true } | { ok: false; checked: boolean; error: string | null }
> {
  if (!ctx.canRenew || !ctx.wrangler)
    return { ok: false, checked: false, error: null }
  ctx.canRenew = false
  const rejected = ctx.auth.kind === "token" ? ctx.auth.token : null
  const probe = await runWrangler(ctx, [...WRANGLER_PROBE])
  const renewed = await tokenAfterWrangler(
    ctx,
    await readWranglerStore(ctx.deps),
  )
  // The session the API just rejected is not a renewal: only a token
  // Wrangler actually changed counts here.
  if (renewed && renewed.token !== rejected) {
    ctx.secrets.add(renewed.token)
    ctx.auth = renewed
    return { ok: true }
  }
  if (!probe.ok)
    return {
      ok: false,
      checked: wranglerAnswered(probe),
      error: wranglerFailure(probe),
    }
  return { ok: false, checked: true, error: null }
}

// ---------------------------------------------------------------------------
// Cloudflare API (GET only)
// ---------------------------------------------------------------------------

type ApiEnvelope = { result?: unknown; success?: boolean; errors?: unknown }

function apiErrors(
  body: unknown,
): { code: number | null; message: string | null }[] {
  const list = (body as { errors?: unknown } | null)?.errors
  if (!Array.isArray(list)) return []
  return list.slice(0, 5).map((entry) => {
    const value = entry as { code?: unknown; message?: unknown } | null
    return {
      code: typeof value?.code === "number" ? value.code : null,
      message: typeof value?.message === "string" ? clean(value.message) : null,
    }
  })
}

function httpError(status: number, body: unknown, endpoint: string): CliError {
  const errors = apiErrors(body)
  const codes = errors.map((entry) => entry.code)
  const base = { httpStatus: status, apiErrors: errors, endpoint }
  if (status === 401 || codes.includes(10000))
    return expiredError({
      ...base,
      reason: `the Cloudflare API rejected the credential (HTTP ${status})`,
    })
  if (status === 404)
    return new CliError(
      "not_found",
      "the Cloudflare API found no such project or deployment",
      {
        ...base,
        fix: 'Check the project name and the deployment id (list them with "deployments"), and that --account / CLOUDFLARE_ACCOUNT_ID names the account that owns the project.',
      },
    )
  if (status === 403 || codes.includes(9109))
    return new CliError(
      `http_${status}`,
      `the credential is not allowed to read this (HTTP ${status})`,
      {
        ...base,
        fix: "The credential needs Pages: Read (or Pages: Metadata Read). A `wrangler login` session has it by default; an API token must be created with that permission.",
      },
    )
  if (status === 429)
    return new CliError(
      "http_429",
      "the Cloudflare API rate-limited the request",
      {
        ...base,
        retryable: true,
      },
    )
  return new CliError(
    `http_${status}`,
    `the Cloudflare API answered HTTP ${status}`,
    {
      ...base,
      retryable: status >= 500,
      ...(status >= 300 && status < 400
        ? {
            note: "Unexpected redirect; it was not followed, so the credential stayed on the API host.",
          }
        : {}),
    },
  )
}

async function requestJson(
  ctx: Ctx,
  path: string,
  params: Record<string, string>,
): Promise<unknown> {
  if (ctx.auth.kind !== "token")
    throw new Error("internal: request without a token")
  const url = new URL(`${ctx.apiBase}${path}`)
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value)
  const timeoutMs = ctx.deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  let response: Response
  try {
    response = await ctx.fetch(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${ctx.auth.token}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const name = err instanceof Error ? err.name : "Error"
    throw new CliError(
      "network_error",
      name === "TimeoutError" || name === "AbortError"
        ? `the Cloudflare API did not answer within ${timeoutMs} ms`
        : "the Cloudflare API could not be reached (network failure)",
      {
        endpoint: path.replace(/^\/accounts\/[0-9a-f]{32}/, ""),
        cause: name,
        retryable: true,
      },
    )
  }
  const status = response.status
  const raw = await response.text().catch(() => "")
  let body: unknown = null
  if (raw && raw.length <= MAX_BODY_CHARS) {
    try {
      body = JSON.parse(raw)
    } catch {
      body = null
    }
  }
  const endpoint = path.replace(/^\/accounts\/[0-9a-f]{32}/, "")
  if (typeof body !== "object" || body === null)
    throw new CliError(
      `http_${status}`,
      `the Cloudflare API answered HTTP ${status} with a non-JSON body`,
      { httpStatus: status, endpoint },
    )
  const envelope = body as ApiEnvelope
  if (status < 200 || status >= 300 || envelope.success === false)
    throw httpError(status, envelope, endpoint)
  return envelope.result
}

/** GET with one Wrangler-backed renewal when the API rejects the session. */
async function apiGet(
  ctx: Ctx,
  path: string,
  params: Record<string, string> = {},
): Promise<unknown> {
  try {
    return await requestJson(ctx, path, params)
  } catch (err) {
    if (!(err instanceof CliError) || err.code !== "token_expired") throw err
    const renewal = await renew(ctx)
    if (renewal.ok) return requestJson(ctx, path, params)
    const fromOAuth =
      ctx.auth.kind === "token" && ctx.auth.source === "wrangler_oauth"
    throw expiredError({
      ...err.details,
      wranglerChecked: renewal.checked,
      wranglerError: renewal.error,
      reason: renewal.checked
        ? "the Cloudflare API rejected the session and Wrangler could not renew it"
        : err.details.reason,
      fix: fromOAuth
        ? renewal.checked
          ? LOGIN_AGAIN_FIX
          : RENEW_FIX
        : ENV_TOKEN_FIX,
    })
  }
}

async function resolveAccount(
  ctx: Ctx,
  explicit: string | null,
): Promise<string> {
  if (explicit) return explicit
  const fromEnv = ctx.env.CLOUDFLARE_ACCOUNT_ID?.trim()
  if (fromEnv) {
    if (!ACCOUNT_RE.test(fromEnv))
      throw usageError("CLOUDFLARE_ACCOUNT_ID is not a 32-hex account id")
    return fromEnv
  }
  let result: unknown
  try {
    result = await apiGet(ctx, "/accounts", { per_page: "50" })
  } catch (err) {
    if (!(err instanceof CliError) || err.code === "token_expired") throw err
    throw new CliError(
      "account_unresolved",
      "no account was given and the account list could not be read",
      {
        cause: { code: err.code, message: err.message },
        fix: "Pass --account ID or set CLOUDFLARE_ACCOUNT_ID (`wrangler whoami` lists them).",
      },
    )
  }
  const accounts = (Array.isArray(result) ? result : [])
    .map((entry) => ({
      id: typeof entry?.id === "string" ? entry.id : null,
      name: typeof entry?.name === "string" ? entry.name : null,
    }))
    .filter((entry) => entry.id !== null)
  if (accounts.length === 1) return accounts[0]?.id ?? ""
  throw new CliError(
    "account_unresolved",
    accounts.length === 0
      ? "the credential has no account"
      : "the credential has several accounts; ob-pages-logs will not guess one",
    {
      reason: accounts.length === 0 ? "none" : "ambiguous",
      accounts,
      fix: "Pass --account ID or set CLOUDFLARE_ACCOUNT_ID (`wrangler whoami` lists them).",
    },
  )
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

function durationMs(
  started: string | null,
  ended: string | null,
): number | null {
  if (!started || !ended) return null
  const ms = Date.parse(ended) - Date.parse(started)
  return Number.isFinite(ms) ? Math.max(0, ms) : null
}

function triggerRow(deployment: Record<string, unknown>) {
  const trigger = (deployment.deployment_trigger ?? {}) as Record<
    string,
    unknown
  >
  const meta = (trigger.metadata ?? {}) as Record<string, unknown>
  const hash = text(meta.commit_hash)
  return {
    type: text(trigger.type),
    branch: clean(text(meta.branch)),
    commit: hash ? hash.slice(0, 7) : null,
    commitHash: hash,
    commitMessage: clean(text(meta.commit_message)),
    commitDirty:
      typeof meta.commit_dirty === "boolean" ? meta.commit_dirty : null,
  }
}

type DeploymentRow = ReturnType<typeof deploymentRow>

export function deploymentRow(input: unknown, dashboard: string | null = null) {
  const d = (input ?? {}) as Record<string, unknown>
  const stage = (d.latest_stage ?? {}) as Record<string, unknown>
  const build = (d.build_config ?? {}) as Record<string, unknown>
  return {
    id: text(d.id),
    shortId: text(d.short_id),
    created: text(d.created_on),
    environment: text(d.environment),
    url: text(d.url),
    status: text(stage.status),
    stage: text(stage.name),
    trigger: triggerRow(d),
    isSkipped: typeof d.is_skipped === "boolean" ? d.is_skipped : null,
    skipReason: text(d.skip_reason),
    buildCommand: clean(text(build.build_command)),
    dashboard,
  }
}

/** `wrangler pages deployment list --json` prints rows of
 * {Id, Environment, Branch, Source, Deployment, Status, Build}: no created
 * time, trigger type, stage name, or build command. */
export function normalizeWranglerDeployments(
  stdout: string,
): Record<string, unknown>[] {
  const start = stdout.search(/^(?=\[)/m)
  const end = stdout.lastIndexOf("]")
  if (start === -1 || end <= start) return []
  try {
    const parsed: unknown = JSON.parse(stdout.slice(start, end + 1))
    return Array.isArray(parsed)
      ? parsed.map((entry) => (entry ?? {}) as Record<string, unknown>)
      : []
  } catch {
    return []
  }
}

function wranglerRow(input: Record<string, unknown>): DeploymentRow {
  const source = text(input.Source)
  const id = text(input.Id)
  return {
    id,
    shortId: id ? id.slice(0, 8) : null,
    created: null,
    environment: text(input.Environment)?.toLowerCase() ?? null,
    url: text(input.Deployment),
    status: clean(text(input.Status), 60),
    stage: null,
    trigger: {
      type: null,
      branch: clean(text(input.Branch)),
      commit: source,
      commitHash: null,
      commitMessage: null,
      commitDirty: null,
    },
    isSkipped: null,
    skipReason: null,
    buildCommand: null,
    dashboard: text(input.Build),
  }
}

function authSummary(ctx: Ctx) {
  if (ctx.auth.kind === "wrangler_only")
    return { source: "wrangler", store: ctx.auth.store, renewed: false }
  return {
    source: ctx.auth.source,
    renewed: ctx.auth.renewed,
    expiresAt: ctx.auth.expiresAt,
  }
}

async function listDeployments(
  ctx: Ctx,
  args: Extract<Parsed, { verb: "deployments" }>,
) {
  let via: "rest" | "wrangler"
  let rows: DeploymentRow[]
  let note: string | null = null
  let documentation: string
  if (ctx.auth.kind === "wrangler_only") {
    via = "wrangler"
    documentation = DOCS.wranglerPages
    const wranglerArgs = [
      "pages",
      "deployment",
      "list",
      "--project-name",
      args.project,
      ...(args.env ? ["--environment", args.env] : []),
      "--json",
    ]
    const run = await runWrangler(ctx, wranglerArgs)
    if (!run.ok)
      throw new CliError(
        "unsupported",
        "Wrangler could not list the deployments",
        {
          reason: "wrangler_failed",
          wranglerError: wranglerFailure(run),
        },
      )
    // An empty project prints `[]`; anything else that yields no rows is not
    // a deployment list.
    const printed = normalizeWranglerDeployments(run.stdout)
    if (printed.length === 0 && !emptyList(run.stdout))
      throw new CliError(
        "unsupported",
        "Wrangler printed no deployment list to parse",
        {
          reason: "wrangler_output_unparsed",
        },
      )
    rows = printed.map(wranglerRow)
    note =
      "Listed through Wrangler, which reports no created time, trigger type, stage name, or build command (null here). The build log needs a credential this process can hold: set CLOUDFLARE_API_TOKEN (Pages: Read)."
  } else {
    via = "rest"
    documentation = DOCS.deploymentsList
    ctx.account = await resolveAccount(ctx, args.account)
    const path = `/accounts/${ctx.account}/pages/projects/${args.project}/deployments`
    const params = { page: "1", ...(args.env ? { env: args.env } : {}) }
    let result: unknown
    try {
      result = await apiGet(ctx, path, {
        ...params,
        per_page: String(args.limit),
      })
    } catch (err) {
      // The deployments endpoint documents no per_page ceiling; retry once
      // with the server default when it refuses ours.
      if (!(err instanceof CliError) || err.code !== "http_400") throw err
      result = await apiGet(ctx, path, params)
      note =
        "The API rejected per_page; the server default page size was used instead."
    }
    rows = (Array.isArray(result) ? result : [])
      .slice(0, args.limit)
      .map((entry) =>
        deploymentRow(
          entry,
          `https://dash.cloudflare.com/${ctx.account}/pages/view/${args.project}/${text((entry as Record<string, unknown> | null)?.id) ?? ""}`,
        ),
      )
  }
  return {
    ok: true as const,
    verb: "deployments" as const,
    project: args.project,
    env: args.env,
    readOnly: true as const,
    via,
    auth: authSummary(ctx),
    account: ctx.account,
    count: rows.length,
    deployments: rows,
    documentation,
    ...(note ? { note } : {}),
    next: `ob-pages-logs build ${args.project} DEPLOYMENT_ID`,
  }
}

function emptyList(stdout: string): boolean {
  return /^\s*\[\s*\]\s*$/m.test(stdout)
}

function buildMetadata(d: Record<string, unknown>, id: string) {
  const build = (d.build_config ?? {}) as Record<string, unknown>
  const source = (d.source ?? {}) as Record<string, unknown>
  const config = (source.config ?? {}) as Record<string, unknown>
  const stage = (d.latest_stage ?? {}) as Record<string, unknown>
  const envVars = Object.entries(
    (d.env_vars ?? {}) as Record<string, { type?: unknown } | null>,
  )
    .map(([name, value]) => ({ name, type: text(value?.type) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const repo =
    typeof config.owner === "string" && typeof config.repo_name === "string"
      ? `${config.owner}/${config.repo_name}`
      : null
  return {
    id,
    project: text(d.project_name),
    shortId: text(d.short_id),
    environment: text(d.environment),
    url: text(d.url),
    aliases: Array.isArray(d.aliases)
      ? d.aliases.filter((value): value is string => typeof value === "string")
      : [],
    created: text(d.created_on),
    modified: text(d.modified_on),
    status: text(stage.status),
    stage: text(stage.name),
    isSkipped: typeof d.is_skipped === "boolean" ? d.is_skipped : null,
    skipReason: text(d.skip_reason),
    trigger: triggerRow(d),
    source: {
      type: text(source.type),
      repo,
      productionBranch: text(config.production_branch),
    },
    buildConfig: {
      buildCommand: clean(text(build.build_command)),
      rootDir: text(build.root_dir),
      outputDir: text(build.destination_dir),
      buildCaching:
        typeof build.build_caching === "boolean" ? build.build_caching : null,
    },
    // Names and types only: the API returns the values of plain-text variables.
    envVars,
    usesFunctions:
      typeof d.uses_functions === "boolean" ? d.uses_functions : null,
    stages: Array.isArray(d.stages)
      ? d.stages.map((entry) => {
          const value = (entry ?? {}) as Record<string, unknown>
          const started = text(value.started_on)
          const ended = text(value.ended_on)
          return {
            name: text(value.name),
            status: text(value.status),
            started,
            ended,
            durationMs: durationMs(started, ended),
          }
        })
      : [],
  }
}

async function showBuild(ctx: Ctx, args: Extract<Parsed, { verb: "build" }>) {
  if (ctx.auth.kind === "wrangler_only")
    throw new CliError(
      "unsupported",
      "the build log is read through the Cloudflare API, which needs a credential this process can hold",
      {
        reason: `credentials_${ctx.auth.store}`,
        fix: "Set CLOUDFLARE_API_TOKEN to a token with Pages: Read; a Wrangler-only session cannot read build logs.",
        documentation: DOCS.deploymentLogs,
      },
    )
  ctx.account = await resolveAccount(ctx, args.account)
  const path = `/accounts/${ctx.account}/pages/projects/${args.project}/deployments/${args.deploymentId}`
  const detail = await apiGet(ctx, path)
  if (typeof detail !== "object" || detail === null || Array.isArray(detail))
    throw new CliError(
      "unsupported",
      "the deployment detail answer was not an object",
    )
  const metadata = buildMetadata(
    detail as Record<string, unknown>,
    args.deploymentId,
  )
  let logs: unknown
  try {
    logs = await apiGet(ctx, `${path}/history/logs`)
  } catch (err) {
    if (!(err instanceof CliError)) throw err
    throw new CliError(
      err.code,
      `the build metadata was read but the build log was not: ${err.message}`,
      {
        ...err.details,
        partial: {
          status: metadata.status,
          stage: metadata.stage,
          buildCommand: metadata.buildConfig.buildCommand,
          trigger: metadata.trigger,
        },
      },
    )
  }
  const logResult = (logs ?? {}) as Record<string, unknown>
  const data = Array.isArray(logResult.data) ? logResult.data : []
  const allLines = data.map((entry) => {
    const value = (entry ?? {}) as Record<string, unknown>
    return {
      ts: text(value.ts),
      line: clip(maskSecrets(text(value.line) ?? ""), MAX_LINE_CHARS),
    }
  })
  const lines = allLines.slice(-args.lines)
  const total =
    typeof logResult.total === "number" ? logResult.total : data.length
  return {
    ok: true as const,
    verb: "build" as const,
    project: args.project,
    readOnly: true as const,
    via: "rest" as const,
    auth: authSummary(ctx),
    account: ctx.account,
    build: {
      ...metadata,
      kind: "build_log",
      log: {
        label: BUILD_LOG_LABEL,
        source:
          "Cloudflare Pages REST API — Get Pages deployment logs (documented endpoint)",
        documentation: DOCS.deploymentLogs,
        undocumentedEndpoint: false,
        includesContainerLogs:
          typeof logResult.includes_container_logs === "boolean"
            ? logResult.includes_container_logs
            : null,
        totalLines: total,
        returnedLines: data.length,
        shownLines: lines.length,
        truncated: data.length > lines.length,
        lines,
      },
    },
  }
}

function showFunctions(args: Extract<Parsed, { verb: "functions" }>) {
  const command = `wrangler pages deployment tail --project-name ${args.project}`
  return {
    ok: true as const,
    verb: "functions" as const,
    project: args.project,
    readOnly: true as const,
    ran: false,
    label: FUNCTIONS_LOG_LABEL,
    command,
    documentation: DOCS.wranglerPages,
    note: `It streams the live deployment's Function invocation logs until stopped — start it with \`ob-process start -- ${command}\` and read it with \`ob-process log\`. It is not a build log; for a past build use \`ob-pages-logs build\`.`,
  }
}

type Payload =
  | Awaited<ReturnType<typeof listDeployments>>
  | Awaited<ReturnType<typeof showBuild>>
  | ReturnType<typeof showFunctions>

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function fmtDuration(ms: number | null): string {
  if (ms === null) return "—"
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.round(ms / 1000)
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

const dash = (value: string | null | undefined) => value || "-"

function renderDeployments(
  result: Extract<Payload, { verb: "deployments" }>,
): string {
  const out: string[] = [
    `deployments for ${result.project} (${result.env ? `env: ${result.env}` : "all environments"}) — ${result.count} shown, newest first, via ${result.via === "rest" ? "Cloudflare API" : "Wrangler"}`,
  ]
  for (const row of result.deployments) {
    const trigger = row.trigger
    out.push(
      `${dash(row.created)}  ${dash(row.status)}${row.stage ? `/${row.stage}` : ""}  ${dash(row.environment)}  ${dash(trigger.type)}  ${dash(trigger.branch)}${trigger.commit ? `@${trigger.commit}` : ""}  ${dash(row.url)}`,
    )
    out.push(
      `  id ${dash(row.id)}${row.buildCommand ? `  build: ${row.buildCommand}` : ""}`,
    )
  }
  if (result.note) out.push(`note: ${result.note}`)
  out.push(`next: ${result.next}`)
  return `${out.join("\n")}\n`
}

function renderBuild(result: Extract<Payload, { verb: "build" }>): string {
  const build = result.build
  const log = build.log
  const out: string[] = [
    `${BUILD_LOG_LABEL} — ${result.project} / ${build.id} (via Cloudflare API)`,
    `status: ${dash(build.status)}${build.isSkipped ? ` (skipped: ${dash(build.skipReason)})` : ""}`,
    `trigger: ${dash(build.trigger.type)} ${dash(build.trigger.branch)}${build.trigger.commit ? `@${build.trigger.commit}` : ""}${build.trigger.commitMessage ? ` — ${build.trigger.commitMessage}` : ""}`,
    `build command: ${dash(build.buildConfig.buildCommand)} (root: ${dash(build.buildConfig.rootDir)}, output: ${dash(build.buildConfig.outputDir)}, caching: ${build.buildConfig.buildCaching === null ? "-" : build.buildConfig.buildCaching ? "on" : "off"})`,
    `url: ${dash(build.url)}  env: ${dash(build.environment)}  created: ${dash(build.created)}`,
    `stages: ${build.stages.map((stage) => `${dash(stage.name)} ${fmtDuration(stage.durationMs)} (${dash(stage.status)})`).join(" · ") || "-"}`,
    `env vars (names only, values never shown): ${build.envVars.map((entry) => `${entry.name} (${dash(entry.type)})`).join(", ") || "-"}`,
    `${BUILD_LOG_LABEL} — last ${log.shownLines} of ${log.totalLines} line${log.totalLines === 1 ? "" : "s"}${log.truncated ? " (truncated; raise --lines up to 2000)" : ""}:`,
  ]
  for (const entry of log.lines)
    out.push(entry.ts ? `${entry.ts.slice(11, 19)} ${entry.line}` : entry.line)
  return `${out.join("\n")}\n`
}

function renderFunctions(
  result: Extract<Payload, { verb: "functions" }>,
): string {
  return `${result.label}: ${result.command}\nnote: ${result.note}\n`
}

function renderText(payload: Payload): string {
  if (payload.verb === "deployments") return renderDeployments(payload)
  if (payload.verb === "build") return renderBuild(payload)
  return renderFunctions(payload)
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function apiBase(env: Record<string, string | undefined>): string {
  const override = env[API_BASE_ENV]
  if (!override) return DEFAULT_API_BASE
  let url: URL
  try {
    url = new URL(override)
  } catch {
    throw usageError(`${API_BASE_ENV} is not a URL`)
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(
    url.hostname,
  )
  if (!loopback || (url.protocol !== "http:" && url.protocol !== "https:"))
    throw usageError(`${API_BASE_ENV} only accepts a loopback http(s) URL`)
  return override.replace(/\/+$/, "")
}

export async function main(argv: string[], deps: Deps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const secrets = new Set<string>()
  const scrub = (value: string) => {
    let out = value
    for (const secret of secrets)
      if (secret.length >= 8) out = out.split(secret).join(REDACTED)
    return out
  }
  const write = (target: "stdout" | "stderr", value: string) => {
    const safe = scrub(value)
    if (target === "stdout")
      (deps.stdout ?? ((t: string) => process.stdout.write(t)))(safe)
    else (deps.stderr ?? ((t: string) => process.stderr.write(t)))(safe)
  }
  const emit = (payload: Payload, json: boolean) =>
    write(
      "stdout",
      json ? `${JSON.stringify(payload, null, 2)}\n` : renderText(payload),
    )

  let verb: string | null = null
  try {
    const parsed = parseArgs(argv)
    if (parsed.verb === "help") {
      write("stdout", `${USAGE}\n`)
      return EXIT_OK
    }
    verb = parsed.verb
    if (parsed.verb === "functions") {
      emit(showFunctions(parsed), parsed.json)
      return EXIT_OK
    }
    const ctx: Ctx = {
      deps,
      env,
      apiBase: apiBase(env),
      fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
      secrets,
      auth: { kind: "wrangler_only", store: "missing" },
      account: null,
      accountHint: "account" in parsed ? parsed.account : null,
      canRenew: false,
      wrangler: null,
    }
    ctx.wrangler = findWrangler(ctx)
    ctx.auth = await resolveAuth(ctx)
    ctx.canRenew =
      ctx.auth.kind === "token" &&
      ctx.auth.source === "wrangler_oauth" &&
      !ctx.auth.renewed
    emit(
      parsed.verb === "deployments"
        ? await listDeployments(ctx, parsed)
        : await showBuild(ctx, parsed),
      parsed.json,
    )
    return EXIT_OK
  } catch (err) {
    const error =
      err instanceof CliError
        ? err
        : new CliError(
            "internal",
            maskSecrets(err instanceof Error ? err.message : String(err)),
          )
    if (error.code === "usage") write("stderr", `${USAGE}\n\n`)
    write(
      "stderr",
      `${JSON.stringify({
        ok: false,
        ...(verb ? { verb } : {}),
        readOnly: true,
        error: { code: error.code, message: error.message, ...error.details },
      })}\n`,
    )
    return error.exit
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
