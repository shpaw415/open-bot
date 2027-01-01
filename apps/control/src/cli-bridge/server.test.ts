import { expect, test } from "bun:test"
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
import { cliProviders, CRON_FINAL_REPLY, threadUsage } from "./providers"
import { createBridgeFetch, syncCliSkills } from "./server"

const dir = mkdtempSync(join(tmpdir(), "ob-cli-bridge-"))
const home = join(dir, "home")
mkdirSync(home, { recursive: true })

// Stub claude: drains stdin, emits two text deltas + a result line.
const claudeStub = join(dir, "claude-stub")
writeFileSync(
  claudeStub,
  `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"type":"system","subtype":"init"}'
printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}'
printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Hello","usage":{"input_tokens":7,"output_tokens":2}}'
`,
)
chmodSync(claudeStub, 0o755)

// Stub muse: banner noise + one run.output.delta.
const museStub = join(dir, "muse-stub")
writeFileSync(
  museStub,
  `#!/bin/sh
echo "muse: workspace root: stub" >&2
printf '%s\\n' 'not json banner'
printf '%s\\n' '{"payload_type":"run.output.delta","payload":{"kind":"run_output_delta","text":"muse says hi"}}'
`,
)
chmodSync(museStub, 0o755)

// Stub claude that is not logged in.
const loggedOutStub = join(dir, "claude-out")
writeFileSync(
  loggedOutStub,
  `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"Not logged in · Please run /login"}]}}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Not logged in","usage":{"input_tokens":0,"output_tokens":0}}'
`,
)
chmodSync(loggedOutStub, 0o755)

// Stub agy (agy-stub.ts): the headless stream-json run, or the Agent
// Client Protocol when started with `acp`. In headless mode it records
// argv + the stdin prompt to agyCapture.
const agyCapture = join(dir, "agy-argv.txt")
const agyStub = captureStub(
  "agy-stub-bin",
  `#!/bin/sh
exec bun '${join(import.meta.dir, "agy-stub.ts")}' "$@"
`,
)
chmodSync(agyStub, 0o755)

const baseEnv = {
  ...process.env,
  HOME: home,
  OPEN_BOT_CLAUDE_BIN: claudeStub,
  OPEN_BOT_MUSE_BIN: museStub,
  OPEN_BOT_AGY_BIN: agyStub,
  STUB_CAPTURE: agyCapture,
  // The headless tests below pin the headless run of every CLI; the
  // session ones opt back in.
  OPEN_BOT_CLI_TRANSPORT: "headless",
  OPEN_BOT_AGY_TRANSPORT: "headless",
  OPEN_BOT_OPENCODE_CONFIG: join(dir, "missing-opencode.json"),
}

const bridge = createBridgeFetch({
  workspace: dir,
  env: baseEnv,
  logPath: null,
})

function req(path: string, body?: Record<string, unknown>) {
  return new Request(`http://bridge.local${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
}

async function chat(body: Record<string, unknown>) {
  return bridge(req("/v1/chat/completions", body))
}

test("healthz and models list", async () => {
  expect(await bridge(req("/healthz")).then((r) => r.json())).toEqual({
    ok: true,
  })
  const models = (await bridge(req("/v1/models")).then((r) => r.json())) as {
    data: { id: string; owned_by: string }[]
  }
  expect(models.data.map((item) => item.id)).toEqual(
    cliProviders.flatMap((provider) =>
      provider.models.map((model) => model.id),
    ),
  )
  expect(models.data.at(-1)?.owned_by).toBe("codex")
})

test("non-stream claude completion joins deltas and maps usage", async () => {
  const res = await chat({
    model: "haiku",
    messages: [{ role: "user", content: "hi" }],
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    choices: { message: { content: string } }[]
    usage: { prompt_tokens: number; completion_tokens: number }
  }
  expect(body.choices[0]?.message.content).toBe("Hello")
  // opencode is charged its thread's size, never the CLI's own count.
  expect(body.usage).toMatchObject(
    namedUsage(threadUsage([{ role: "user", content: "hi" }], "Hello")),
  )
})

test("streaming claude completion emits SSE chunks, usage, [DONE]", async () => {
  const res = await chat({
    model: "opus",
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: "hi" }],
  })
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(text).toContain('"content":"Hel"')
  expect(text).toContain('"content":"lo"')
  expect(text).toContain('"finish_reason":"stop"')
  expect(text).toContain(
    `"prompt_tokens":${threadUsage([{ role: "user", content: "hi" }], "Hello").promptTokens}`,
  )
  expect(text).toContain("data: [DONE]")
})

test("muse completion uses run.output.delta text", async () => {
  const res = await chat({
    model: "default",
    messages: [{ role: "user", content: "hi" }],
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    choices: { message: { content: string } }[]
  }
  expect(body.choices[0]?.message.content).toBe("muse says hi")
})

test("unknown model 404s with an OpenAI-shaped error", async () => {
  const res = await chat({ model: "nope", messages: [] })
  expect(res.status).toBe(404)
  const body = (await res.json()) as { error: { message: string } }
  expect(body.error.message).toContain("unknown CLI bridge model")
})

test("logged-out CLI surfaces 401 with a login hint", async () => {
  const out = createBridgeFetch({
    workspace: dir,
    env: { ...baseEnv, OPEN_BOT_CLAUDE_BIN: loggedOutStub },
    logPath: null,
  })
  const res = await out(
    req("/v1/chat/completions", {
      model: "haiku",
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  expect(res.status).toBe(401)
  const body = (await res.json()) as { error: { message: string } }
  expect(body.error.message).toContain("not logged in")
})

test("syncCliSkills mirrors opencode skills into both CLI roots", () => {
  const skillHome = join(dir, "skill-home")
  const source = join(skillHome, ".config", "opencode", "skills", "demo")
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, "SKILL.md"), "---\nname: demo\n---\nbody")
  // A CLI-native skill must survive every sync untouched.
  const native = join(skillHome, ".claude", "skills", "native")
  mkdirSync(native, { recursive: true })
  writeFileSync(join(native, "SKILL.md"), "native")

  const synced = syncCliSkills({ home: skillHome, config: {} })
  expect(synced["claude-code"]).toEqual(["demo"])
  expect(synced["muse-code"]).toEqual(["demo"])
  expect(synced.antigravity).toEqual(["demo"])
  expect(
    readFileSync(
      join(
        skillHome,
        ".gemini",
        "antigravity-cli",
        "skills",
        "demo",
        "SKILL.md",
      ),
      "utf8",
    ),
  ).toContain("body")
  expect(
    readFileSync(
      join(skillHome, ".agents", "skills", "demo", "SKILL.md"),
      "utf8",
    ),
  ).toContain("body")

  rmSync(source, { recursive: true, force: true })
  syncCliSkills({ home: skillHome, config: {} })
  expect(existsSync(join(skillHome, ".claude", "skills", "demo"))).toBe(false)
  expect(existsSync(join(skillHome, ".claude", "skills", "native"))).toBe(true)
})

function captureStub(name: string, script: string) {
  const path = join(dir, name)
  writeFileSync(path, script)
  chmodSync(path, 0o755)
  return path
}

test("claude runs receive OpenViking + user MCP via --mcp-config", async () => {
  const capture = join(dir, "claude-argv.txt")
  const stub = captureStub(
    "claude-capture",
    `#!/bin/sh
printf '%s' "$*" > "${capture}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --mcp-config ]; then cat "$2" > "${capture}.json"; break; fi
  shift
done
cat >/dev/null
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}'
`,
  )
  const configPath = join(dir, "opencode-mcp.json")
  writeFileSync(
    configPath,
    JSON.stringify({
      mcp: { files: { type: "local", command: ["npx", "srv"] } },
    }),
  )
  const bridgeMcp = createBridgeFetch({
    workspace: dir,
    env: {
      ...baseEnv,
      OPEN_BOT_CLAUDE_BIN: stub,
      OPEN_BOT_OPENCODE_CONFIG: configPath,
      OPENVIKING_URL: "http://viking:1933",
      OPENVIKING_API_KEY: "ukey",
    },
    logPath: null,
  })
  const res = await bridgeMcp(
    req("/v1/chat/completions", {
      model: "haiku",
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  expect(res.status).toBe(200)
  const argv = readFileSync(capture, "utf8")
  expect(argv).toContain("--mcp-config")
  expect(argv).not.toContain("Bearer ukey")
  const payload = readFileSync(`${capture}.json`, "utf8")
  expect(payload).toContain("http://viking:1933/mcp")
  expect(payload).toContain("Bearer ukey")
  expect(payload).toContain("files")
})

test("muse runs receive MCP as -c pairs and drop dead servers", async () => {
  const capture = join(dir, "muse-argv.txt")
  const stub = captureStub(
    "muse-capture",
    `#!/bin/sh
printf '%s\\n---ENV---\\n%s' "$*" "$OPEN_BOT_MCP_S0" > "${capture}"
case "$*" in
  *mcpServers.dead*)
    echo "agent loop failed: Required MCP server \\\`dead\\\` failed during startup: unreachable"
    exit 1
    ;;
esac
printf '%s\\n' '{"payload_type":"run.output.delta","payload":{"kind":"run_output_delta","text":"recovered"}}'
`,
  )
  const configPath = join(dir, "opencode-dead.json")
  writeFileSync(
    configPath,
    JSON.stringify({
      mcp: { dead: { type: "remote", url: "http://127.0.0.1:1/mcp" } },
    }),
  )
  const bridgeMcp = createBridgeFetch({
    workspace: dir,
    env: {
      ...baseEnv,
      OPEN_BOT_MUSE_BIN: stub,
      OPEN_BOT_OPENCODE_CONFIG: configPath,
      OPENVIKING_URL: "http://viking:1933",
      OPENVIKING_API_KEY: "ukey",
    },
    logPath: null,
  })
  const res = await bridgeMcp(
    req("/v1/chat/completions", {
      model: "default",
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    choices: { message: { content: string } }[]
  }
  expect(body.choices[0]?.message.content).toBe("recovered")
  const captured = readFileSync(capture, "utf8")
  // The surviving (second) attempt kept OpenViking, dropped `dead`, and
  // the secret traveled by env, never as a literal in argv.
  expect(captured).toContain("mcpServers.openviking=")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal muse ${VAR} secret reference
  expect(captured).toContain("${OPEN_BOT_MCP_S0}")
  expect(captured).not.toContain("mcpServers.dead")
  expect(captured).toContain("---ENV---\nBearer ukey")
})

test("#673 headless Muse retries a dead server only before any automation progress", async () => {
  const launches = join(dir, "muse-cron-launches")
  const stub = captureStub(
    "muse-cron",
    `#!/bin/sh
echo attempt >> "${launches}"
case "$*" in
  *mcpServers.openviking*)
    if [ "$STUB_PROGRESS" = 1 ]; then
      echo '{"payload_type":"run.output.delta","payload":{"text":"Working"}}'
    fi
    echo 'Required MCP server \`openviking\` failed during startup' >&2
    exit 1
    ;;
esac
echo '{"payload_type":"run.output.delta","payload":{"text":"recovered"}}'
`,
  )
  for (const progress of ["0", "1"]) {
    rmSync(launches, { force: true })
    const run = createBridgeFetch({
      workspace: dir, logPath: null,
      env: {
        ...baseEnv, OPEN_BOT_MUSE_BIN: stub, STUB_PROGRESS: progress,
        OPENVIKING_URL: "http://viking:1933", OPENVIKING_API_KEY: "ukey",
      },
    })
    const res = await run(req("/v1/chat/completions", {
      model: "default",
      messages: [{ role: "system", content: CRON_FINAL_REPLY }, { role: "user", content: "run" }],
    }))
    expect(readFileSync(launches, "utf8").trim().split("\n")).toHaveLength(progress === "1" ? 1 : 2)
    expect(res.status).toBe(progress === "1" ? 502 : 200)
    expect(await res.text()).not.toContain("Working")
  }
})

test("missing CLI binary 502s naming the binary", async () => {
  const out = createBridgeFetch({
    workspace: dir,
    env: { ...baseEnv, OPEN_BOT_MUSE_BIN: join(dir, "no-such-muse") },
    logPath: null,
  })
  const res = await out(
    req("/v1/chat/completions", {
      model: "default",
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  // Bun.spawn of a missing binary reports via a non-zero exit instead of
  // throwing on some platforms; either way the bridge must not 200.
  expect(res.status).toBeGreaterThanOrEqual(500)
})

const AGY_MODEL = "gemini-4-hydrogen-high"

// The agy stub writes its argv, one per line, then the stdin prompt.
function agyRun() {
  const text = readFileSync(agyCapture, "utf8")
  const at = text.indexOf("System instructions:")
  const cut = at < 0 ? text.length : at
  return {
    argv: text.slice(0, cut).split("\n").filter(Boolean),
    stdin: text.slice(cut),
  }
}

test("antigravity completion joins stream-json deltas and maps usage", async () => {
  const res = await chat({
    model: AGY_MODEL,
    messages: [{ role: "user", content: "hi" }],
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    model: string
    choices: { message: { content: string } }[]
    usage: { prompt_tokens: number; completion_tokens: number }
  }
  expect(body.model).toBe(AGY_MODEL)
  expect(body.choices[0]?.message.content).toBe("Gemini says hi")
  expect(body.usage).toMatchObject(
    namedUsage(
      threadUsage([{ role: "user", content: "hi" }], "Gemini says hi"),
    ),
  )
})

test("antigravity runs headless on stdin: flags on argv, system-led prompt", async () => {
  await chat({
    model: AGY_MODEL,
    messages: [
      { role: "system", content: "be terse" },
      { role: "user", content: "hi" },
    ],
  })
  const { argv, stdin } = agyRun()
  expect(argv.slice(0, 6)).toEqual([
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--model",
    AGY_MODEL,
  ])
  expect(argv[6]).toBe("--settings")
  expect(JSON.parse(argv[7] ?? "")).toEqual({
    allowNonWorkspaceAccess: true,
    artifactReviewPolicy: "always-proceed",
    trustedWorkspaces: [dir],
  })
  expect(argv).toHaveLength(8)
  // No -p: a long transcript never meets the size cap of one argv entry.
  expect(argv).not.toContain("-p")
  expect(stdin.startsWith("System instructions:\nbe terse\n\n")).toBe(true)
  expect(stdin).toContain("CLI bridge")
  expect(stdin.endsWith("\n\n---\n\nhi\n")).toBe(true)
})

test("streaming antigravity completion emits SSE chunks, usage, [DONE]", async () => {
  const res = await chat({
    model: AGY_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: "hi" }],
  })
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(text).toContain('"content":"Gem"')
  expect(text).toContain('"content":"ini says hi"')
  expect(text).not.toContain("Gemini says hi")
  expect(text).toContain('"finish_reason":"stop"')
  expect(text).toContain(
    `"prompt_tokens":${threadUsage([{ role: "user", content: "hi" }], "Gemini says hi").promptTokens}`,
  )
  expect(text).toContain("data: [DONE]")
})

test("antigravity images travel as files the prompt names", async () => {
  await chat({
    model: AGY_MODEL,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAA=" },
          },
        ],
      },
    ],
  })
  const { stdin } = agyRun()
  const match =
    /\[attached image 1: (\/tmp\/ob-cli-bridge-image-0-[^\s]+\.png)/.exec(stdin)
  expect(match).not.toBeNull()
  // The file lived for the run and is gone afterwards.
  expect(existsSync(match?.[1] ?? "/nonexistent")).toBe(false)
})

test("logged-out antigravity surfaces 401 with a login hint", async () => {
  const out = createBridgeFetch({
    workspace: dir,
    env: {
      ...baseEnv,
      OPEN_BOT_AGY_BIN: captureStub(
        "agy-out",
        `#!/bin/sh
cat >/dev/null
echo "Error: authentication required. Run 'agy' to log in, then retry." >&2
printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","usage":{"input_tokens":0,"output_tokens":0}}}'
exit 1
`,
      ),
    },
    logPath: null,
  })
  const res = await out(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  expect(res.status).toBe(401)
  const body = (await res.json()) as { error: { message: string } }
  expect(body.error.message).toContain("Antigravity is not logged in")
})

test("a failed antigravity run surfaces the CLI's own error", async () => {
  const out = createBridgeFetch({
    workspace: dir,
    env: {
      ...baseEnv,
      OPEN_BOT_AGY_BIN: captureStub(
        "agy-bad-model",
        `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"invalid model selection: nope is not a known model","usage":{"input_tokens":0,"output_tokens":0}}}'
exit 1
`,
      ),
    },
    logPath: null,
  })
  const res = await out(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  expect(res.status).toBe(502)
  const body = (await res.json()) as { error: { message: string } }
  expect(body.error.message).toBe(
    "invalid model selection: nope is not a known model",
  )
})

test("a model of the discovered catalog routes to antigravity", async () => {
  // (the account's catalog replaces the fallback; Codex comes after it)
  const cacheHome = mkdtempSync(join(dir, "agy-catalog-"))
  mkdirSync(join(cacheHome, ".open-bot", "cli-bridge"), { recursive: true })
  writeFileSync(
    join(cacheHome, ".open-bot", "cli-bridge", "antigravity-models.json"),
    JSON.stringify({
      at: 1,
      models: [
        { id: "gemini-9-titan-medium", name: "Gemini 9 Titan (Medium)" },
      ],
    }),
  )
  const dynamic = createBridgeFetch({
    workspace: dir,
    env: { ...baseEnv, HOME: cacheHome },
    logPath: null,
  })
  const models = (await (await dynamic(req("/v1/models"))).json()) as {
    data: { id: string; owned_by: string }[]
  }
  // The account's catalog replaces the fallback, provider order kept.
  const ids = (items: typeof cliProviders) =>
    items.flatMap((item) => item.models.map((model) => model.id))
  expect(models.data.map((item) => item.id)).toEqual([
    ...ids(cliProviders.slice(0, 2)),
    "gemini-9-titan-medium",
    ...ids(cliProviders.slice(3)),
  ])
  expect(
    models.data.find((item) => item.id === "gemini-9-titan-medium")?.owned_by,
  ).toBe("antigravity")
  const res = await dynamic(
    req("/v1/chat/completions", {
      model: "gemini-9-titan-medium",
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  expect(res.status).toBe(200)
  expect(agyRun().argv).toContain("gemini-9-titan-medium")
})

test("antigravity runs sync the desktop's MCP servers into the CLI config", async () => {
  const mcpHome = mkdtempSync(join(dir, "agy-mcp-"))
  const configPath = join(dir, "opencode-agy-mcp.json")
  writeFileSync(
    configPath,
    JSON.stringify({
      mcp: { files: { type: "local", command: ["npx", "srv"] } },
    }),
  )
  const env = {
    ...baseEnv,
    HOME: mcpHome,
    OPEN_BOT_OPENCODE_CONFIG: configPath,
    OPENVIKING_URL: "http://viking:1933",
    OPENVIKING_API_KEY: "ukey",
  }
  const res = await createBridgeFetch({ workspace: dir, env, logPath: null })(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [{ role: "user", content: "hi" }],
    }),
  )
  expect(res.status).toBe(200)
  const path = join(mcpHome, ".gemini", "config", "mcp_config.json")
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    mcpServers: {
      files: { command: "npx", args: ["srv"] },
      openviking: {
        serverUrl: "http://viking:1933/mcp",
        headers: { Authorization: "Bearer ukey" },
      },
    },
  })
  // It carries the desktop's OpenViking key.
  expect(statSync(path).mode & 0o777).toBe(0o600)
})

// ---- Antigravity over the Agent Client Protocol ----------------------------

function acpBridge(name: string, extraEnv: Record<string, string> = {}) {
  const log = join(dir, `${name}.jsonl`)
  const capture = join(dir, `${name}-headless.txt`)
  const {
    OPEN_BOT_AGY_TRANSPORT: _forced,
    OPEN_BOT_CLI_TRANSPORT: _forcedAll,
    ...headlessless
  } = baseEnv
  void _forced
  const env: Record<string, string | undefined> = {
    ...headlessless,
    STUB_LOG: log,
    STUB_CAPTURE: capture,
    OPEN_BOT_ACP_TIMEOUT_MS: "3000",
    OPEN_BOT_ACP_IDLE_MS: "60000",
    ...extraEnv,
  }
  return {
    log,
    capture,
    env,
    fetch: createBridgeFetch({ workspace: dir, env, logPath: null }),
  }
}

type StubRow = {
  method?: string
  params?: Record<string, unknown>
  [k: string]: unknown
}

function rows(path: string): StubRow[] {
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StubRow)
}
const methods = (path: string) => rows(path).map((row) => row.method)
const of = (path: string, method: string) =>
  rows(path).filter((row) => row.method === method)

// The estimate in the wire's naming.
const namedUsage = (usage: {
  promptTokens: number
  completionTokens: number
}) => ({
  prompt_tokens: usage.promptTokens,
  completion_tokens: usage.completionTokens,
})
const SYSTEM = { role: "system", content: "be terse" }
const user = (content: unknown) => ({ role: "user", content })

test("a first turn opens a session, holds the thread, and is told the system prompt once", async () => {
  const { log, fetch } = acpBridge("acp-first")
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    choices: { message: { content: string } }[]
    usage: { prompt_tokens: number; completion_tokens: number }
  }
  // The agent's answer, from its session, not the headless run.
  expect(body.choices[0]?.message.content).toBe("[s1] hello")
  // opencode is charged its thread's size; the agent's own counters
  // (inputTokens leaving the cached read out) are the log line's.
  expect(body.usage).toMatchObject(
    namedUsage(threadUsage([SYSTEM, user("hello")], "[s1] hello")),
  )

  expect(methods(log)).toEqual([
    "initialize",
    "authenticate",
    "session/new",
    "session/set_model",
    "session/prompt",
  ])
  expect(of(log, "authenticate")[0]?.params).toEqual({
    methodId: "oauth-personal",
  })
  const created = of(log, "session/new")[0]?.params as Record<string, unknown>
  expect(created.cwd).toBe(dir)
  expect(created.mcpServers).toEqual([])
  // The agent takes the system instructions with the session, so the
  // prompt carries none.
  expect(created._meta).toEqual({
    antigravity: {
      systemPrompt: { append: expect.stringContaining("be terse") },
    },
  })
  expect(of(log, "session/set_model")[0]?.params).toEqual({
    sessionId: "s1",
    modelId: AGY_MODEL,
  })
  expect(rows(log).find((row) => row.prompt)?.prompt).toBe("hello")
})

test("a follow-up on the same thread is one small prompt on the same session", async () => {
  const { log, fetch } = acpBridge("acp-follow")
  const first = [SYSTEM, user("hello")]
  await fetch(
    req("/v1/chat/completions", { model: AGY_MODEL, messages: first }),
  )
  const reply = "[s1] hello"
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [
        ...first,
        { role: "assistant", content: reply },
        user("and now?"),
      ],
    }),
  )
  const body = (await res.json()) as {
    choices: { message: { content: string } }[]
  }
  expect(body.choices[0]?.message.content).toBe("[s1] and now?")
  // One session for the whole thread, and the model set once.
  expect(of(log, "session/new")).toHaveLength(1)
  expect(of(log, "session/set_model")).toHaveLength(1)
  expect(
    rows(log)
      .filter((row) => row.prompt)
      .map((row) => row.prompt),
  ).toEqual(["hello", "and now?"])
  // The reply is what the thread shows next, so a third turn continues too.
  const third = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [
        ...first,
        { role: "assistant", content: reply },
        user("and now?"),
        { role: "assistant", content: "[s1] and now?" },
        user("third"),
      ],
    }),
  )
  expect(
    ((await third.json()) as { choices: { message: { content: string } }[] })
      .choices[0]?.message.content,
  ).toBe("[s1] third")
  expect(of(log, "session/new")).toHaveLength(1)
})

test("a thread that is not a known one's continuation starts another session", async () => {
  const { log, fetch } = acpBridge("acp-fork")
  await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  // A fork of the first turn: the same beginning, then another reply.
  const forked = [
    SYSTEM,
    user("hello"),
    { role: "assistant", content: "a different reply" },
    user("fork"),
  ]
  const res = await fetch(
    req("/v1/chat/completions", { model: AGY_MODEL, messages: forked }),
  )
  const body = (await res.json()) as {
    choices: { message: { content: string } }[]
  }
  // A new session (its process counts from one), told the thread so far
  // before the new turn.
  expect(body.choices[0]?.message.content).toMatch(
    /^\[s1\] Conversation so far:/,
  )
  expect(of(log, "session/new")).toHaveLength(2)
  expect(
    rows(log)
      .filter((row) => row.prompt)
      .at(-1)?.prompt,
  ).toContain("a different reply")
})

test("a tail-forked thread with a new session id in system starts a fresh ACP session", async () => {
  const { log, fetch } = acpBridge("acp-tail-fork")
  const sysFor = (id: string) => ({
    role: "system",
    content: `This thread's screen id (also your session id, for ob-thread --from) is ${id}.`,
  })
  const first = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [sysFor("ses_orig"), user("hello")],
    }),
  )
  const firstReply = (
    (await first.json()) as { choices: { message: { content: string } }[] }
  ).choices[0]?.message.content
  const forked = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [
        sysFor("ses_fork"),
        user("hello"),
        { role: "assistant", content: firstReply ?? "" },
        user("follow up in fork"),
      ],
    }),
  )
  expect(forked.status).toBe(200)
  const created = of(log, "session/new")
  expect(created).toHaveLength(2)
  expect(
    (
      created[1]?.params as {
        _meta?: { antigravity?: { systemPrompt?: { append?: string } } }
      }
    )?._meta?.antigravity?.systemPrompt?.append,
  ).toContain("ses_fork")
})

test("a follow-up's images ride as content blocks", async () => {
  const { log, fetch } = acpBridge("acp-image")
  await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [
        SYSTEM,
        user("hello"),
        { role: "assistant", content: "[s1] hello" },
        user([
          { type: "text", text: "look" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAA=" },
          },
        ]),
      ],
    }),
  )
  expect(
    rows(log)
      .filter((row) => row.prompt)
      .at(-1),
  ).toMatchObject({
    prompt: "look",
    images: 1,
  })
})

test("a permission request is answered with allow", async () => {
  const { log, fetch } = acpBridge("acp-ask")
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("ASK then go on")],
    }),
  )
  expect(res.status).toBe(200)
  expect(rows(log).find((row) => row.permission)?.permission).toEqual({
    outcome: { outcome: "selected", optionId: "allow" },
  })
})

test("a model switch is applied on the live session", async () => {
  const { log, fetch } = acpBridge("acp-model")
  await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  await fetch(
    req("/v1/chat/completions", {
      model: "gemini-4-carbon-high",
      messages: [
        SYSTEM,
        user("hello"),
        { role: "assistant", content: "[s1] hello" },
        user("again"),
      ],
    }),
  )
  expect(
    of(log, "session/set_model").map((row) => row.params?.modelId),
  ).toEqual([AGY_MODEL, "gemini-4-carbon-high"])
})

test("a signed-out agent answers 401 and is not retried the headless way", async () => {
  const { log, capture, fetch } = acpBridge("acp-out", {
    STUB_FAIL: "authenticate",
  })
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  expect(res.status).toBe(401)
  const body = (await res.json()) as { error: { message: string } }
  expect(body.error.message).toContain("Antigravity is not logged in")
  expect(methods(log)).toEqual(["initialize", "authenticate"])
  expect(existsSync(capture)).toBe(false)
})

test("a session that cannot open gives the turn to the headless run", async () => {
  const { log, capture, fetch } = acpBridge("acp-nonew", {
    STUB_FAIL: "session/new",
  })
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    choices: { message: { content: string } }[]
  }
  expect(body.choices[0]?.message.content).toBe("Gemini says hi")
  expect(of(log, "session/new")).toHaveLength(1)
  expect(readFileSync(capture, "utf8")).toContain("hello")
})

test("a turn that fails before its first token gives the headless run a chance", async () => {
  const { capture, fetch } = acpBridge("acp-promptfail", {
    STUB_FAIL: "session/prompt",
  })
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  expect(res.status).toBe(200)
  expect(readFileSync(capture, "utf8")).toContain("hello")
})

test("aborting the request cancels the agent's turn", async () => {
  const { log, fetch } = acpBridge("acp-cancel")
  const controller = new AbortController()
  const pending = fetch(
    new Request("http://bridge.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: AGY_MODEL,
        messages: [SYSTEM, user("HANG")],
      }),
      signal: controller.signal,
    }),
  )
  await Bun.sleep(700)
  controller.abort()
  const res = await pending
  expect(res.status).toBe(499)
  expect(methods(log)).toContain("session/cancel")
})

test("an idle conversation is closed and its process released", async () => {
  const { log, fetch } = acpBridge("acp-idle", { OPEN_BOT_ACP_IDLE_MS: "40" })
  await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  await Bun.sleep(120)
  fetch.sweep?.()
  await Bun.sleep(400)
  const second = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [
        SYSTEM,
        user("hello"),
        { role: "assistant", content: "[s1] hello" },
        user("again"),
      ],
    }),
  )
  const body = (await second.json()) as {
    choices: { message: { content: string } }[]
  }
  // Nothing remembered it: a new session, told the thread so far.
  expect(body.choices[0]?.message.content).toMatch(
    /^\[s1\] Conversation so far:/,
  )
  expect(of(log, "session/close")).toHaveLength(1)
  expect(of(log, "session/new")).toHaveLength(2)
})

test("beyond the conversation cap the headless run serves the turn", async () => {
  const { fetch } = acpBridge("acp-cap")
  const controllers = [1, 2, 3].map(() => new AbortController())
  const hanging = controllers.map((controller, index) =>
    fetch(
      new Request("http://bridge.local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: AGY_MODEL,
          messages: [SYSTEM, user(`HANG ${index}`)],
        }),
        signal: controller.signal,
      }),
    ),
  )
  await Bun.sleep(900)
  const fourth = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("me too")],
    }),
  )
  const body = (await fourth.json()) as {
    choices: { message: { content: string } }[]
  }
  expect(body.choices[0]?.message.content).toBe("Gemini says hi")
  for (const controller of controllers) controller.abort()
  for (const pending of hanging) expect((await pending).status).toBe(499)
})

test("a streaming turn is served from the session as SSE chunks", async () => {
  const { fetch } = acpBridge("acp-stream")
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      stream: true,
      stream_options: { include_usage: true },
      messages: [SYSTEM, user("hello")],
    }),
  )
  const text = await res.text()
  expect(text).toContain('"content":"[s1] "')
  expect(text).toContain('"content":"hello"')
  expect(text).toContain(
    `"prompt_tokens":${threadUsage([SYSTEM, user("hello")], "[s1] hello").promptTokens}`,
  )
  expect(text).toContain("data: [DONE]")
})

test("the headless transport can be forced", async () => {
  const { log, capture, fetch } = acpBridge("acp-forced", {
    OPEN_BOT_AGY_TRANSPORT: "headless",
  })
  const res = await fetch(
    req("/v1/chat/completions", {
      model: AGY_MODEL,
      messages: [SYSTEM, user("hello")],
    }),
  )
  expect(res.status).toBe(200)
  expect(rows(log)).toEqual([])
  expect(readFileSync(capture, "utf8")).toContain("hello")
})

test("inFlightByProvider returns 409 busy during an active headless runOnce turn and releases after completion", async () => {
  const slowClaude = captureStub(
    "claude-slow-fence",
    `#!/bin/sh
cat >/dev/null
sleep 0.25
printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done","usage":{"input_tokens":1,"output_tokens":1}}'
`,
  )
  chmodSync(slowClaude, 0o755)
  const slowBridge = createBridgeFetch({
    workspace: dir,
    env: { ...baseEnv, OPEN_BOT_CLAUDE_BIN: slowClaude },
    logPath: null,
  })
  const inflight = slowBridge(
    req("/v1/chat/completions", {
      model: "haiku",
      messages: [user("slow-turn")],
    }),
  )
  await Bun.sleep(40)
  const fenceBusy = await slowBridge(
    new Request(
      "http://bridge.local/v1/sessions/fence?provider=claude-code&op=begin",
      { method: "POST" },
    ),
  )
  expect(fenceBusy.status).toBe(409)
  const busyBody = (await fenceBusy.json()) as {
    busy: boolean
    activeCount: number
  }
  expect(busyBody.busy).toBe(true)
  expect(busyBody.activeCount).toBeGreaterThanOrEqual(1)

  const doneRes = await inflight
  expect(doneRes.status).toBe(200)

  // Once the headless turn completes, fence succeeds and releases cleanly
  const fenceOk = await slowBridge(
    new Request(
      "http://bridge.local/v1/sessions/fence?provider=claude-code&op=begin",
      { method: "POST" },
    ),
  )
  expect(fenceOk.status).toBe(200)
  const fenceEnd = await slowBridge(
    new Request(
      "http://bridge.local/v1/sessions/fence?provider=claude-code&op=end",
      { method: "POST" },
    ),
  )
  expect(fenceEnd.status).toBe(200)
})
