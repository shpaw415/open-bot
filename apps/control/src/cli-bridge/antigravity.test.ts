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
  antigravityLoggedIn,
  discoverAntigravityModels,
  discoverCliModels,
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
    env: { HOME: home, OPEN_BOT_AGY_BIN: bin },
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
