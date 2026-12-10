import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AntigravityAuthError,
  acpMcpServers,
  antigravityEnv,
  antigravityLoggedIn,
  antigravityLogout,
  appendsSystemPrompt,
  discoverAntigravityModels,
  discoverCliModels,
  openAntigravitySession,
  parseAntigravityModels,
  readAntigravityModelsCache,
  syncAntigravityMcp,
} from "./antigravity"

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ob-antigravity-"))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const tokenDir = () => join(home, ".gemini", "antigravity-cli")

function signIn(content = "token") {
  mkdirSync(tokenDir(), { recursive: true })
  writeFileSync(join(tokenDir(), "antigravity-oauth-token"), content)
}

function stub(name: string, script: string) {
  const path = join(home, name)
  writeFileSync(path, script)
  chmodSync(path, 0o755)
  return path
}

const cachePath = () =>
  join(home, ".open-bot", "cli-bridge", "antigravity-models.json")

// The `agy models` sample from the CLI's headless-mode documentation.
const CATALOG = `gemini-4-neon-xhigh           Gemini 4 Neon (XHigh)
gemini-4-neon-high            Gemini 4 Neon (High)
gemini-4-hydrogen-xhigh       Gemini 4 Hydrogen (XHigh)
gemini-pro-orchestrator-neon  Orchestrator (Neon)
gemini-3.1-pro-high           Gemini 3.1 Pro (High)
`

test("antigravityLoggedIn reads the token file and nothing else", () => {
  expect(antigravityLoggedIn(home)).toBe(false)
  signIn("")
  expect(antigravityLoggedIn(home)).toBe(false)
  signIn("token")
  expect(antigravityLoggedIn(home)).toBe(true)
  rmSync(join(tokenDir(), "antigravity-oauth-token"))
  // The CLI may slot the file; any non-empty variant is a sign-in.
  writeFileSync(join(tokenDir(), "antigravity-oauth-token.slot-b"), "t")
  expect(antigravityLoggedIn(home)).toBe(true)
})

test("parseAntigravityModels reads slugs and labels, skips banner text", () => {
  const models = parseAntigravityModels(CATALOG)
  expect(models.map((model) => [model.id, model.name])).toEqual([
    ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"],
    ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
    ["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"],
    ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
    ["gemini-3.1-pro-high", "Gemini 3.1 Pro (High)"],
  ])
  // Each slug is its own model: the thinking level is in the name.
  expect(models.every((model) => model.cliModel === model.id)).toBe(true)
  expect(models.every((model) => model.variants.length === 0)).toBe(true)

  expect(
    parseAntigravityModels(
      [
        "Fetching available models...",
        "no models available",
        "gemini-4-carbon-medium",
        "gemini-4-carbon-medium   Gemini 4 Carbon (Medium)",
        "claude-sonnet-5-5-high   Claude Sonnet 5.5 (High)",
        "see docs",
        "",
      ].join("\r\n"),
    ).map((model) => [model.id, model.name]),
  ).toEqual([
    ["gemini-4-carbon-medium", "gemini-4-carbon-medium"],
    ["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"],
  ])
})

test("the catalog cache survives a round trip and drops junk rows", () => {
  expect(readAntigravityModelsCache(home)).toBeNull()
  mkdirSync(join(home, ".open-bot", "cli-bridge"), { recursive: true })
  writeFileSync(cachePath(), "{nope")
  expect(readAntigravityModelsCache(home)).toBeNull()
  writeFileSync(cachePath(), JSON.stringify({ models: [] }))
  expect(readAntigravityModelsCache(home)).toBeNull()
  writeFileSync(
    cachePath(),
    JSON.stringify({
      at: 1,
      models: [
        { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", extra: 1 },
        { id: "gemini-4-x", name: "" },
        { name: "no id" },
        "junk",
      ],
    }),
  )
  expect(readAntigravityModelsCache(home)).toEqual([
    {
      id: "gemini-4-neon-high",
      name: "Gemini 4 Neon (High)",
      cliModel: "gemini-4-neon-high",
      context: 200_000,
      output: 32_000,
      variants: [],
    },
    {
      id: "gemini-4-x",
      name: "gemini-4-x",
      cliModel: "gemini-4-x",
      context: 200_000,
      output: 32_000,
      variants: [],
    },
  ])
})

test("discovery asks the CLI only while signed in, and remembers the answer", () => {
  const marker = join(home, "ran")
  const catalog = join(home, "catalog.txt")
  writeFileSync(catalog, CATALOG)
  const bin = stub(
    "agy-models",
    `#!/bin/sh
touch "${marker}"
cat "${catalog}"
`,
  )
  const opts = { home, cwd: home, env: { HOME: home, OPEN_BOT_AGY_BIN: bin } }

  // Signed out: the CLI is not even started.
  expect(discoverAntigravityModels(opts)).toBeNull()
  expect(discoverCliModels(opts)).toEqual({})
  expect(existsSync(marker)).toBe(false)

  signIn()
  const models = discoverAntigravityModels(opts)
  expect(models?.map((model) => model.id)).toEqual([
    "gemini-4-neon-xhigh",
    "gemini-4-neon-high",
    "gemini-4-hydrogen-xhigh",
    "gemini-pro-orchestrator-neon",
    "gemini-3.1-pro-high",
  ])
  expect(readAntigravityModelsCache(home)).toEqual(models)
  expect(statSync(cachePath()).mode & 0o777).toBe(0o600)
})

test("a discovery that fails keeps the remembered catalog", () => {
  signIn()
  const withBin = (bin: string) => ({
    home,
    cwd: home,
    env: {
      HOME: home,
      OPEN_BOT_AGY_BIN: bin,
      // No pause between the discovery's two attempts.
      OPEN_BOT_AGY_DISCOVERY_RETRY_MS: "0",
    },
  })
  const good = stub(
    "agy-good",
    "#!/bin/sh\nprintf '%s\\n' 'gemini-4-neon-high  Gemini 4 Neon (High)'\n",
  )
  expect(
    discoverCliModels(withBin(good)).antigravity?.map((model) => model.id),
  ).toEqual(["gemini-4-neon-high"])
  // The CLI fails, prints nothing usable, or is missing: no new catalog…
  const failing = stub(
    "agy-failing",
    "#!/bin/sh\necho 'Error: Please sign in' >&2\nexit 1\n",
  )
  expect(discoverAntigravityModels(withBin(failing))).toBeNull()
  const empty = stub("agy-empty", "#!/bin/sh\necho 'no models available'\n")
  expect(discoverAntigravityModels(withBin(empty))).toBeNull()
  expect(
    discoverAntigravityModels(withBin(join(home, "no-such-agy"))),
  ).toBeNull()
  // …and what opencode is offered stays the last good one.
  expect(
    discoverCliModels(withBin(failing)).antigravity?.map((model) => model.id),
  ).toEqual(["gemini-4-neon-high"])
})

const mcpPath = () => join(home, ".gemini", "config", "mcp_config.json")
const statePath = () =>
  join(home, ".open-bot", "cli-bridge", "antigravity-mcp.json")

function opencodeConfig(servers: Record<string, unknown>) {
  return { mcp: servers }
}

const OPENVIKING_ENV = {
  OPENVIKING_URL: "http://viking:1933",
  OPENVIKING_API_KEY: "ukey",
}

test("syncAntigravityMcp writes the desktop's servers, owner-only", () => {
  const changed = syncAntigravityMcp({
    home,
    config: opencodeConfig({
      files: {
        type: "local",
        command: ["npx", "-y", "srv"],
        environment: { A: "1" },
      },
    }),
    env: OPENVIKING_ENV,
  })
  expect(changed).toBe(true)
  expect(JSON.parse(readFileSync(mcpPath(), "utf8"))).toEqual({
    mcpServers: {
      files: { command: "npx", args: ["-y", "srv"], env: { A: "1" } },
      openviking: {
        serverUrl: "http://viking:1933/mcp",
        headers: { Authorization: "Bearer ukey" },
      },
    },
  })
  expect(statSync(mcpPath()).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(statePath(), "utf8"))).toEqual({
    managed: ["files", "openviking"],
  })
  // Again with the same servers: nothing to write.
  expect(
    syncAntigravityMcp({
      home,
      config: opencodeConfig({
        files: {
          type: "local",
          command: ["npx", "-y", "srv"],
          environment: { A: "1" },
        },
      }),
      env: OPENVIKING_ENV,
    }),
  ).toBe(false)
})

test("syncAntigravityMcp keeps the user's own servers and drops stale ones", () => {
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })
  // A server the user added with `agy mcp add`, in the CLI's own layout.
  writeFileSync(
    mcpPath(),
    `${JSON.stringify(
      {
        mcpServers: {
          mine: { command: "npx", args: ["mine"], disabled: false },
        },
      },
      null,
      2,
    )}\n`,
  )
  syncAntigravityMcp({
    home,
    config: opencodeConfig({ old: { type: "remote", url: "http://x/mcp" } }),
    env: {},
  })
  expect(
    Object.keys(JSON.parse(readFileSync(mcpPath(), "utf8")).mcpServers),
  ).toEqual(["mine", "old"])
  // `old` left opencode's map, `new` joined it.
  syncAntigravityMcp({
    home,
    config: opencodeConfig({ new: { type: "local", command: ["npx", "new"] } }),
    env: {},
  })
  expect(JSON.parse(readFileSync(mcpPath(), "utf8"))).toEqual({
    mcpServers: {
      mine: { command: "npx", args: ["mine"], disabled: false },
      new: { command: "npx", args: ["new"] },
    },
  })
})

test("syncAntigravityMcp leaves a CLI file alone when there is nothing to sync", () => {
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })
  // The CLI creates an empty file on first run.
  writeFileSync(mcpPath(), "")
  expect(syncAntigravityMcp({ home, config: { mcp: {} }, env: {} })).toBe(false)
  expect(readFileSync(mcpPath(), "utf8")).toBe("")
  // No file at all: none is created either.
  rmSync(mcpPath())
  expect(syncAntigravityMcp({ home, config: null, env: {} })).toBe(false)
  expect(existsSync(mcpPath())).toBe(false)
})

test("syncAntigravityMcp replaces an unreadable document", () => {
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })
  writeFileSync(mcpPath(), "{not json")
  expect(
    syncAntigravityMcp({ home, config: { mcp: {} }, env: OPENVIKING_ENV }),
  ).toBe(true)
  expect(JSON.parse(readFileSync(mcpPath(), "utf8"))).toEqual({
    mcpServers: {
      openviking: {
        serverUrl: "http://viking:1933/mcp",
        headers: { Authorization: "Bearer ukey" },
      },
    },
  })
})

// ---- The live session -----------------------------------------------------

const agentStub = join(import.meta.dir, "agy-stub.ts")

// An executable standing in for `agy`: the protocol stub behind a shell
// wrapper, as the desktop launcher fronts the real binary.
let agents = 0
function agy(extraEnv: Record<string, string> = {}) {
  agents += 1
  const log = join(home, `protocol-${agents}.jsonl`)
  const bin = stub(`agy-${agents}`, `#!/bin/sh\nexec bun '${agentStub}' "$@"\n`)
  return {
    bin,
    log,
    env: {
      HOME: home,
      PATH: process.env.PATH ?? "",
      OPEN_BOT_AGY_BIN: bin,
      STUB_LOG: log,
      OPEN_BOT_ACP_TIMEOUT_MS: "4000",
      ...extraEnv,
    },
  }
}

type Row = { method?: string; params?: Record<string, unknown> }
const protocol = (path: string) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row)

test("every Antigravity process runs remote, with file token storage", () => {
  expect(
    antigravityEnv({
      PATH: "/bin",
      HOME: "/home/agent",
      DISPLAY: ":7",
      WAYLAND_DISPLAY: "wayland-0",
      UNDEFINED: undefined,
    }),
  ).toEqual({
    PATH: "/bin",
    HOME: "/home/agent",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
  })
  // A real remote session is left as it is.
  expect(
    antigravityEnv({ SSH_CONNECTION: "10.0.0.2 5 10.0.0.1 22" }).SSH_CONNECTION,
  ).toBe("10.0.0.2 5 10.0.0.1 22")
})

test("the desktop's MCP servers take the session/new shapes", () => {
  expect(
    acpMcpServers(
      {
        mcp: {
          files: {
            type: "local",
            command: ["npx", "-y", "srv"],
            environment: { A: "1" },
          },
          web: {
            type: "remote",
            url: "https://x.test/mcp",
            headers: { H: "v" },
          },
        },
      },
      { OPENVIKING_URL: "http://viking:1933", OPENVIKING_API_KEY: "ukey" },
    ),
  ).toEqual([
    {
      name: "files",
      command: "npx",
      args: ["-y", "srv"],
      env: { A: "1" },
    },
    {
      name: "web",
      type: "http",
      url: "https://x.test/mcp",
      headers: [{ name: "H", value: "v" }],
    },
    {
      name: "openviking",
      type: "http",
      url: "http://viking:1933/mcp",
      headers: [{ name: "Authorization", value: "Bearer ukey" }],
    },
  ])
})

test("system instructions ride with the session only where the agent takes them", () => {
  const append = {
    _meta: { antigravity: { systemPrompt: { append: true } } },
  }
  expect(appendsSystemPrompt(append)).toBe(true)
  expect(appendsSystemPrompt({})).toBe(false)
  expect(
    appendsSystemPrompt({ _meta: { antigravity: { systemPrompt: {} } } }),
  ).toBe(false)
  expect(appendsSystemPrompt({ _meta: null })).toBe(false)
})

test("a session is opened over the protocol: authenticate, then session/new", async () => {
  const { env, log } = agy()
  const hooks = { count: 0 } as unknown as Parameters<
    typeof openAntigravitySession
  >[0]["hooks"]
  const { session, systemPromptAppended } = await openAntigravitySession({
    env,
    cwd: home,
    config: { mcp: {} },
    systemPrompt: "be terse",
    hooks,
  })
  try {
    expect(session.sessionId).toBe("s1")
    expect(session.live).toBe(true)
    expect(systemPromptAppended).toBe(true)
    expect(protocol(log).map((row) => row.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
    ])
    expect(protocol(log)[1]?.params).toEqual({ methodId: "oauth-personal" })
    expect(protocol(log)[2]?.params).toEqual({
      cwd: home,
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: "be terse" } } },
    })
    // The agent's notifications reach the session's owner.
    let seen = 0
    hooks.onNotification = () => {
      seen++
    }
    await session.client.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "go" }],
    })
    expect(seen).toBe(2)
  } finally {
    await session.close()
  }
  expect(session.live).toBe(false)
  // Released politely: the session is closed before the process goes.
  expect(protocol(log).at(-1)?.method).toBe("session/close")
})

test("a model is set with session/set_model, or the config option on an older agent", async () => {
  const modern = agy()
  const first = await openAntigravitySession({
    env: modern.env,
    cwd: home,
    config: null,
    systemPrompt: "",
    hooks: {},
  })
  await first.session.setModel("gemini-4-hydrogen-high")
  // The same model is not set twice.
  await first.session.setModel("gemini-4-hydrogen-high")
  expect(
    protocol(modern.log)
      .filter((row) => row.method === "session/set_model")
      .map((row) => row.params?.modelId),
  ).toEqual(["gemini-4-hydrogen-high"])
  // No system text: nothing is appended.
  expect(first.systemPromptAppended).toBe(false)
  expect(
    "mcpServers" in (protocol(modern.log)[2]?.params ?? {}) &&
      protocol(modern.log)[2]?.params?._meta === undefined,
  ).toBe(true)
  await first.session.close()

  const older = agy({ STUB_FAIL: "session/set_model" })
  const second = await openAntigravitySession({
    env: older.env,
    cwd: home,
    config: null,
    systemPrompt: "",
    hooks: {},
  })
  await second.session.setModel("gemini-4-carbon-high")
  expect(
    protocol(older.log)
      .filter((row) => row.method === "session/set_config_option")
      .map((row) => row.params),
  ).toEqual([
    { sessionId: "s1", optionId: "model", value: "gemini-4-carbon-high" },
  ])
  await second.session.close()
})

test("a signed-out agent fails the session as a sign-in error, not a protocol one", async () => {
  const { env, log } = agy({ STUB_FAIL: "authenticate" })
  const error = (await openAntigravitySession({
    env,
    cwd: home,
    config: null,
    systemPrompt: "",
    hooks: {},
  }).catch((e: unknown) => e)) as Error
  expect(error).toBeInstanceOf(AntigravityAuthError)
  expect(error.message).toBe("Authentication required")
  expect(protocol(log).map((row) => row.method)).toEqual([
    "initialize",
    "authenticate",
  ])
})

test("an agent that dies on its own takes its session with it", async () => {
  const { env } = agy({ STUB_DIE_ON_NEW: "1" })
  const { session } = await openAntigravitySession({
    env,
    cwd: home,
    config: null,
    systemPrompt: "",
    hooks: {},
  })
  await Bun.sleep(300)
  expect(session.live).toBe(false)
  // A turn on the dead session fails as closed, not as an empty reply.
  await expect(
    session.client.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [],
    }),
  ).rejects.toThrow()
  await session.close()
})

test("sign-out goes through the agent when it can, and says so when it cannot", async () => {
  const capable = agy()
  expect(await antigravityLogout({ env: capable.env, cwd: home })).toBe(true)
  expect(protocol(capable.log).map((row) => row.method)).toEqual([
    "initialize",
    "logout",
  ])
  const older = agy({ STUB_NO_LOGOUT: "1" })
  expect(await antigravityLogout({ env: older.env, cwd: home })).toBe(false)
  expect(protocol(older.log).map((row) => row.method)).toEqual(["initialize"])
})
