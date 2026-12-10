// Antigravity specifics shared by the desktop image (the bridge and the
// boot-time apply-config.ts) and the control plane: where the CLI keeps
// its sign-in, how its model catalog is discovered, and how the desktop's
// MCP servers reach it.
//
// The desktop launcher (images/opencode/agy.sh) runs every `agy` with
// AGY_CLI_FORCE_FILE_TOKEN_STORAGE: the desktop has no D-Bus secret
// service, so the OS keyring the CLI would otherwise use is never
// available and the sign-in is a file under the home volume.
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import {
  antigravityMcpDocument,
  bridgeMcpServers,
  CLI_MODEL_LIMIT,
  type CliModel,
  type DiscoveredModels,
  type McpServerShape,
} from "./providers"

export const ANTIGRAVITY_STATE_DIR = ".gemini/antigravity-cli"
export const ANTIGRAVITY_TOKEN = "antigravity-oauth-token"
// ~/.gemini/config/mcp_config.json: the CLI's global MCP document.
export const ANTIGRAVITY_MCP_CONFIG = ".gemini/config/mcp_config.json"
// Bridge-owned state under ~/.open-bot/cli-bridge/: the catalog the CLI
// last published for this account, and the MCP entries the bridge wrote.
export const ANTIGRAVITY_MODELS_CACHE = "cli-bridge/antigravity-models.json"
export const ANTIGRAVITY_MCP_STATE = "cli-bridge/antigravity-mcp.json"

const MAX_MODELS = 200
// Every `agy models` slug is hyphenated (gemini-4-hydrogen-high), which
// is what keeps banner text on stdout from reading as a model.
const ESC = String.fromCharCode(27)
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g")
const SLUG = "([a-z0-9][a-z0-9._-]*-[a-z0-9][a-z0-9._-]*)"
// `agy models` prints "slug<spaces>Label"; a slug alone is accepted too.
const MODEL_LINE_RE = new RegExp(`^\\s*${SLUG}\\s+(.+?)\\s*$`)
const BARE_SLUG_RE = new RegExp(`^\\s*${SLUG}\\s*$`)

function asCliModel(id: string, name: string): CliModel {
  return { id, name, cliModel: id, ...CLI_MODEL_LIMIT, variants: [] }
}

function isNonEmptyFile(path: string): boolean {
  try {
    const stats = statSync(path)
    return stats.isFile() && stats.size > 0
  } catch {
    return false
  }
}

// True while the CLI holds a sign-in token. With file token storage
// forced (the launcher does it) this file is the whole credential store,
// so the control plane's probe and the CLI read the same fact offline.
export function antigravityLoggedIn(home: string): boolean {
  const dir = join(home, ANTIGRAVITY_STATE_DIR)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return false
  }
  return names.some(
    (name) =>
      name.startsWith(ANTIGRAVITY_TOKEN) && isNonEmptyFile(join(dir, name)),
  )
}

// Lines of `agy models` → models. Every slug is already effort-specific
// (gemini-4-hydrogen-high), so each is its own model with no variants.
export function parseAntigravityModels(text: string): CliModel[] {
  const out: CliModel[] = []
  const seen = new Set<string>()
  for (const raw of text.replace(ANSI_RE, "").split(/\r?\n/)) {
    const labeled = MODEL_LINE_RE.exec(raw)
    const slug = labeled?.[1] ?? BARE_SLUG_RE.exec(raw)?.[1]
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    out.push(asCliModel(slug, labeled?.[2] ?? slug))
    if (out.length >= MAX_MODELS) break
  }
  return out
}

export function antigravityModelsCachePath(home: string) {
  return join(home, ".open-bot", ANTIGRAVITY_MODELS_CACHE)
}

// The catalog the CLI last published for this account, or null when
// nobody has discovered one yet.
export function readAntigravityModelsCache(home: string): CliModel[] | null {
  let models: unknown
  try {
    models = (
      JSON.parse(readFileSync(antigravityModelsCachePath(home), "utf8")) as {
        models?: unknown
      }
    ).models
  } catch {
    return null
  }
  if (!Array.isArray(models)) return null
  const out: CliModel[] = []
  for (const item of models) {
    const row = item as { id?: unknown; name?: unknown } | null
    if (typeof row?.id !== "string" || !row.id) continue
    out.push(
      asCliModel(
        row.id,
        typeof row.name === "string" && row.name ? row.name : row.id,
      ),
    )
    if (out.length >= MAX_MODELS) break
  }
  return out.length ? out : null
}

// Owner-only file, replaced atomically: the MCP document carries the
// desktop's OpenViking key and a half-written file would drop servers.
function writePrivate(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameSync(temp, path)
}

// Ask the CLI which models the signed-in account can use, and remember
// the answer: the boot-time merge and the bridge read the cache back, so
// a catalog only ever costs one `agy models` run. Null when nobody is
// signed in or the CLI gave no catalog.
export function discoverAntigravityModels(opts: {
  home: string
  env: Record<string, string | undefined>
  cwd?: string
  timeoutMs?: number
}): CliModel[] | null {
  if (!antigravityLoggedIn(opts.home)) return null
  let stdout: Uint8Array
  try {
    const proc = Bun.spawnSync([opts.env.OPEN_BOT_AGY_BIN || "agy", "models"], {
      cwd: opts.cwd ?? opts.env.OPEN_BOT_WORKSPACE ?? "/home/agent/workspace",
      env: opts.env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
      timeout: opts.timeoutMs ?? 20_000,
    })
    if (proc.exitCode !== 0) return null
    stdout = proc.stdout
  } catch {
    return null
  }
  const models = parseAntigravityModels(new TextDecoder().decode(stdout))
  if (models.length === 0) return null
  try {
    writePrivate(
      antigravityModelsCachePath(opts.home),
      `${JSON.stringify({ at: Date.now(), models })}\n`,
    )
  } catch {
    // the cache only saves a later run; the caller still has the models
  }
  return models
}

// The catalogs to offer opencode: what each discovering CLI publishes for
// this account now, else what it last published (a discovery that fails
// on a boot — signed out, no network — must not shrink the picker to the
// registry fallback).
export function discoverCliModels(opts: {
  home: string
  env: Record<string, string | undefined>
  cwd?: string
  timeoutMs?: number
}): DiscoveredModels {
  const models =
    discoverAntigravityModels(opts) ?? readAntigravityModelsCache(opts.home)
  return models ? { antigravity: models } : {}
}

// The remembered catalogs, as the bridge needs them on a request path.
export function rememberedCliModels(home: string): DiscoveredModels {
  const models = readAntigravityModelsCache(home)
  return models ? { antigravity: models } : {}
}

function mcpConfigPath(home: string) {
  return join(home, ANTIGRAVITY_MCP_CONFIG)
}

function mcpStatePath(home: string) {
  return join(home, ".open-bot", ANTIGRAVITY_MCP_STATE)
}

// The MCP entry names the bridge wrote last time.
function readManagedNames(home: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(mcpStatePath(home), "utf8")) as {
      managed?: unknown
    }
    return Array.isArray(parsed.managed)
      ? parsed.managed.filter(
          (item): item is string => typeof item === "string",
        )
      : []
  } catch {
    return []
  }
}

// Bring the CLI's global MCP document in line with the desktop's servers
// (opencode's mcp map plus OpenViking). Only entries the bridge owns are
// touched: a name in the map is written here, a name that left it is
// removed, and anything added with `agy mcp add` is left alone. Returns
// true when a file changed.
export function syncAntigravityMcp(opts: {
  home: string
  config: unknown
  env: Record<string, string | undefined>
}): boolean {
  const servers: Record<string, McpServerShape> = bridgeMcpServers(
    opts.config,
    opts.env,
  )
  const names = Object.keys(servers)
  const managed = readManagedNames(opts.home)
  // Nothing of ours to add or remove: leave the CLI's own file alone.
  if (names.length === 0 && managed.length === 0) return false
  const ours = new Set([...names, ...managed])
  let current = ""
  const kept: Record<string, unknown> = {}
  try {
    current = readFileSync(mcpConfigPath(opts.home), "utf8")
    const existing = (JSON.parse(current) as { mcpServers?: unknown })
      .mcpServers
    for (const [name, entry] of Object.entries(
      existing && typeof existing === "object" ? existing : {},
    )) {
      if (!ours.has(name)) kept[name] = entry
    }
  } catch {
    // unreadable document: rewritten from scratch
  }
  const next = `${JSON.stringify(
    {
      mcpServers: {
        ...kept,
        ...antigravityMcpDocument(servers).mcpServers,
      },
    },
    null,
    2,
  )}\n`
  if (next === current && managed.join("\n") === names.join("\n")) return false
  writePrivate(mcpConfigPath(opts.home), next)
  writePrivate(
    mcpStatePath(opts.home),
    `${JSON.stringify({ managed: names })}\n`,
  )
  return true
}
