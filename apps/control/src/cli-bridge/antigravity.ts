// Antigravity specifics shared by the desktop image (the bridge and the
// boot-time apply-config.ts) and the control plane: where the CLI keeps
// its sign-in, how its model catalog is discovered, how the desktop's
// MCP servers reach it, and the live Agent Client Protocol session the
// bridge talks to.
//
// The desktop launcher (images/opencode/agy.sh) runs every `agy` with
// file token storage: the desktop has no D-Bus secret service, so the OS
// keyring the CLI would otherwise use is never available and the sign-in
// is a file under the home volume.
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
  ACP_METHOD_NOT_FOUND,
  type AcpAgentInfo,
  type AcpAgentRequestHandler,
  AcpClient,
  AcpError,
  acpInitialize,
  isAcpAuthError,
} from "./acp"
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
  let models: CliModel[] = []
  // Asked twice: right after a sign-in the CLI can list nothing yet
  // (seen on a first sign-in, which left no catalog behind).
  for (let attempt = 0; attempt < 2 && models.length === 0; attempt++) {
    if (attempt > 0) {
      const asked = opts.env.OPEN_BOT_AGY_DISCOVERY_RETRY_MS
      const pause = Number(asked)
      Bun.sleepSync(
        asked !== undefined && Number.isFinite(pause) && pause >= 0
          ? pause
          : 3_000,
      )
    }
    let stdout: Uint8Array
    try {
      const proc = Bun.spawnSync(
        [opts.env.OPEN_BOT_AGY_BIN || "agy", "models"],
        {
          cwd:
            opts.cwd ?? opts.env.OPEN_BOT_WORKSPACE ?? "/home/agent/workspace",
          env: opts.env as Record<string, string>,
          stdout: "pipe",
          stderr: "pipe",
          timeout: opts.timeoutMs ?? 20_000,
        },
      )
      if (proc.exitCode !== 0) continue
      stdout = proc.stdout
    } catch {
      continue
    }
    models = parseAntigravityModels(new TextDecoder().decode(stdout))
  }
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

// ---- The live session -----------------------------------------------------
//
// `agy acp` speaks the Agent Client Protocol over stdio (the same
// interface T3 Code drives it with): one process holds a session, the
// session keeps the agent's own context, and a turn is one
// session/prompt. Nothing here sees credentials: `authenticate` and the
// sign-in file are the agent's own.

// The agent asks a permission question through this method; a tool call
// whose id starts so is a question to the user, not an approval.
const INTERACTION_PREFIX = "interaction_"

export type AntigravitySession = {
  client: AcpClient
  sessionId: string
  capabilities: Record<string, unknown>
  model: string | null
  // False once the agent process is gone.
  live: boolean
  setModel(model: string): Promise<void>
  close(): Promise<void>
}

export class AntigravityAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AntigravityAuthError"
  }
}

// What every Antigravity process gets in the desktop. `SSH_CONNECTION`
// tells the CLI it is serving a remote machine: nobody can open a browser
// here, so it never starts a loopback sign-in and `agy acp --login`
// prints its link for the code flow instead.
export function antigravityEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key !== "DISPLAY" && key !== "WAYLAND_DISPLAY")
      out[key] = value
  }
  return {
    ...out,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    SSH_CONNECTION: out.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
  }
}

export function antigravityAcpArgv(
  env: Record<string, string | undefined>,
  ...flags: string[]
) {
  return [env.OPEN_BOT_AGY_BIN || "agy", "acp", ...flags]
}

// Opening a session is bounded: an agent that cannot get one going in
// time gives the turn to the headless run instead of holding it.
const ACP_SETUP_TIMEOUT_MS = 30_000

const BRIDGE_CLIENT: AcpAgentInfo & { version: string } = {
  name: "open-bot-cli-bridge",
  title: "Open-bot",
  version: "1",
}

// The desktop's MCP servers in the shapes `session/new` takes: stdio is
// the transport every agent accepts, http the one this agent advertises.
export function acpMcpServers(
  config: unknown,
  env: Record<string, string | undefined>,
  // The servers a persona's scope lets the thread talk to; undefined or
  // null for all of them.
  allowed?: string[] | null,
) {
  const out: Record<string, unknown>[] = []
  for (const [name, server] of Object.entries(
    bridgeMcpServers(config, env, allowed),
  )) {
    out.push(
      server.kind === "stdio"
        ? {
            name,
            command: server.command,
            args: server.args,
            env: server.env,
          }
        : {
            name,
            type: "http",
            url: server.url,
            headers: Object.entries(server.headers).map(([header, value]) => ({
              name: header,
              value,
            })),
          },
    )
  }
  return out
}

// Whether the agent takes extra system instructions with the session
// (`_meta.antigravity.systemPrompt.append`), which spares every prompt
// the system text in front of it.
export function appendsSystemPrompt(capabilities: Record<string, unknown>) {
  const extension = capabilities._meta as
    | { antigravity?: { systemPrompt?: { append?: unknown } } }
    | undefined
  return extension?.antigravity?.systemPrompt?.append === true
}

// Permission requests under an allow-all desktop: approve, and never
// answer a question meant for the user on their behalf.
export const allowAllPermissionHandler: AcpAgentRequestHandler = (
  request,
  respond,
  reject,
) => {
  if (request.method !== "session/request_permission") {
    reject(ACP_METHOD_NOT_FOUND, "method not found")
    return
  }
  const toolCall = request.params.toolCall as { toolCallId?: unknown } | null
  const question =
    typeof toolCall?.toolCallId === "string" &&
    toolCall.toolCallId.startsWith(INTERACTION_PREFIX)
  if (question) {
    respond({ outcome: { outcome: "cancelled" } })
    return
  }
  const options = (request.params.options ?? []) as {
    optionId?: unknown
    kind?: unknown
  }[]
  const pick = (kinds: string[]) => {
    const option = options.find((item) => kinds.includes(String(item.kind)))
    return typeof option?.optionId === "string" && option.optionId
      ? option.optionId
      : null
  }
  const optionId = pick(["allow_once", "allow_always"]) ?? pick(["reject_once"])
  respond(
    optionId
      ? { outcome: { outcome: "selected", optionId } }
      : { outcome: { outcome: "cancelled" } },
  )
}

// The refusal the agent is shown when a call is turned down: the
// option that refuses it once, when the agent offers one.
const rejectOnce = (params: Record<string, unknown>) =>
  ((params.options ?? []) as { optionId?: unknown; kind?: unknown }[]).find(
    (item) => item.kind === "reject_once",
  )?.optionId as string | undefined

// Every call is allowed on this desktop, except the ones a persona's
// scope refuses.
const scopedPermissionHandler = (
  refuseToolCall?: (toolCall: Record<string, unknown>) => string | null,
): AcpAgentRequestHandler =>
  refuseToolCall
    ? (request, respond, reject) => {
        if (request.method !== "session/request_permission") {
          reject(ACP_METHOD_NOT_FOUND, "method not found")
          return
        }
        const toolCall = (request.params.toolCall ?? {}) as Record<
          string,
          unknown
        >
        if (refuseToolCall(toolCall)) {
          const optionId = rejectOnce(request.params)
          respond(
            optionId
              ? { outcome: { outcome: "selected", optionId } }
              : { outcome: { outcome: "cancelled" } },
          )
          return
        }
        allowAllPermissionHandler(request, respond, reject)
      }
    : allowAllPermissionHandler

// What the session's owner wants to hear about while it runs. The
// session outlives a turn, so the turn plugs its own listener in.
export type AcpHooks = {
  onNotification?: (method: string, params: unknown) => void
}

export type AntigravitySessionOptions = {
  env: Record<string, string | undefined>
  cwd: string
  config: unknown
  // The desktop's system instructions, appended to the session when the
  // agent can take them.
  systemPrompt: string
  hooks: AcpHooks
  onAgentRequest?: AcpAgentRequestHandler
  timeoutMs?: number
  // False for a scoped thread: the agent asks before each tool call and
  // `refuseToolCall` decides. The default lets it run without asking.
  skipPermissions?: boolean
  // The MCP servers the thread may talk to (names); absent for all.
  mcp?: string[] | null
  skills?: string[] | null
  // Why a tool call is refused, or null to let it run.
  refuseToolCall?: (toolCall: Record<string, unknown>) => string | null
}

export async function openAntigravitySession(
  opts: AntigravitySessionOptions,
): Promise<{ session: AntigravitySession; systemPromptAppended: boolean }> {
  const timeoutMs =
    opts.timeoutMs ??
    (Number(opts.env.OPEN_BOT_ACP_TIMEOUT_MS) || ACP_SETUP_TIMEOUT_MS)
  // The session's life is the process's: an agent that dies on its own
  // takes its conversation with it, and the next turn starts a new one,
  // told the thread so far.
  const state = { live: true }
  const client = await AcpClient.spawn({
    // The desktop is allow-all, like the headless run: the agent does
    // not ask before a tool call.
    argv: antigravityAcpArgv(
      opts.env,
      // session/new supplies the desktop registry. Do not also import
      // the CLI's default customizations on a scoped conversation.
      ...(opts.skills != null || opts.mcp != null
        ? ["--include-default-customizations=false"]
        : []),
      ...(opts.skipPermissions === false
        ? []
        : ["--dangerously-skip-permissions"]),
    ),
    cwd: opts.cwd,
    env: antigravityEnv(opts.env),
    onNotification: (method, params) =>
      opts.hooks.onNotification?.(method, params),
    onAgentRequest:
      opts.onAgentRequest ?? scopedPermissionHandler(opts.refuseToolCall),
    onExit: () => {
      state.live = false
    },
  })
  const fail = (error: unknown) => {
    void client.close()
    return error
  }
  try {
    const initialized = await acpInitialize(client, BRIDGE_CLIENT, timeoutMs)
    // The method names the credential store: authenticating first makes
    // the agent read the sign-in `agy login` wrote, and a missing one
    // fails here instead of at the first turn.
    try {
      await client.request(
        "authenticate",
        { methodId: "oauth-personal" },
        { timeoutMs },
      )
    } catch (error) {
      if (isAcpAuthError(error) || client.isClosed())
        throw new AntigravityAuthError(
          error instanceof Error ? error.message : "authentication required",
        )
      throw error
    }
    const capabilities = initialized.agentCapabilities ?? {}
    const systemPromptAppended =
      opts.systemPrompt.length > 0 && appendsSystemPrompt(capabilities)
    const created = await client.request<{ sessionId?: unknown }>(
      "session/new",
      {
        cwd: opts.cwd,
        mcpServers: acpMcpServers(opts.config, opts.env, opts.mcp),
        ...(systemPromptAppended
          ? {
              _meta: {
                antigravity: { systemPrompt: { append: opts.systemPrompt } },
              },
            }
          : {}),
      },
      { timeoutMs },
    )
    const sessionId = created?.sessionId
    if (typeof sessionId !== "string" || !sessionId)
      throw new AcpError(-1, "the agent opened no session")
    const session: AntigravitySession = {
      client,
      sessionId,
      capabilities,
      model: null,
      get live() {
        return state.live
      },
      set live(value: boolean) {
        state.live = value
      },
      async setModel(model) {
        if (session.model === model) return
        try {
          await client.request(
            "session/set_model",
            { sessionId, modelId: model },
            { timeoutMs },
          )
        } catch (error) {
          // An agent without session/set_model still takes the model as
          // a config option.
          if (
            !(error instanceof AcpError && error.code === ACP_METHOD_NOT_FOUND)
          )
            throw error
          await client.request(
            "session/set_config_option",
            { sessionId, optionId: "model", value: model },
            { timeoutMs },
          )
        }
        session.model = model
      },
      async close() {
        session.live = false
        if (!client.isClosed()) {
          // Let the agent release the session before its process goes.
          await client
            .request("session/close", { sessionId }, { timeoutMs: 5000 })
            .catch(() => null)
        }
        await client.close()
      },
    }
    return { session, systemPromptAppended }
  } catch (error) {
    throw fail(error)
  }
}

// Sign out through the agent itself, so it clears what it stored for this
// method. False when this agent version has no `logout` and the caller
// has to remove the sign-in file.
export async function antigravityLogout(opts: {
  env: Record<string, string | undefined>
  cwd: string
}): Promise<boolean> {
  const client = await AcpClient.spawn({
    argv: antigravityAcpArgv(opts.env),
    cwd: opts.cwd,
    env: antigravityEnv(opts.env),
  })
  try {
    const initialized = await acpInitialize(client, BRIDGE_CLIENT, 30_000)
    if (initialized.agentCapabilities?.auth == null) return false
    await client.request("logout", {}, { timeoutMs: 30_000 })
    return true
  } finally {
    await client.close()
  }
}

if (import.meta.main) {
  // `agy logout` in the desktop launcher: the native sign-out, or exit 3
  // when this agent cannot, so the launcher removes the sign-in file.
  const env = process.env as Record<string, string | undefined>
  const cwd = env.OPEN_BOT_WORKSPACE || "/home/agent/workspace"
  const done = await antigravityLogout({ env, cwd }).catch(() => false)
  if (!done) process.exit(3)
}
