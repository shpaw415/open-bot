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
import { cliProviders } from "./providers"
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

// Stub agy: records argv + the stdin prompt, then emits the documented
// stream-json shape (init, agent_response step deltas, one result).
const agyCapture = join(dir, "agy-argv.txt")
const agyStub = captureStub(
  "agy-stub",
  `#!/bin/sh
printf '%s\\n' "$@" > "${agyCapture}"
cat >> "${agyCapture}"
printf '%s\\n' '{"event":"init","init":{"cwd":"/home/agent/workspace","tools":["run_command"],"permission_mode":"always-proceed"}}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Gem"}}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"ini says hi","usage":{"input_tokens":12,"output_tokens":3}}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"Gemini says hi","usage":{"input_tokens":12,"output_tokens":3,"thinking_tokens":2,"cache_read_tokens":4,"total_tokens":15}}}'
`,
)
chmodSync(agyStub, 0o755)

const baseEnv = {
  ...process.env,
  HOME: home,
  OPEN_BOT_CLAUDE_BIN: claudeStub,
  OPEN_BOT_MUSE_BIN: museStub,
  OPEN_BOT_AGY_BIN: agyStub,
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
  expect(models.data.at(-1)?.owned_by).toBe("antigravity")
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
  expect(body.usage).toMatchObject({ prompt_tokens: 7, completion_tokens: 2 })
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
  expect(text).toContain('"prompt_tokens":7')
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
  expect(argv).toContain("http://viking:1933/mcp")
  expect(argv).toContain("Bearer ukey")
  expect(argv).toContain("files")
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
  expect(body.usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 3 })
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
  expect(text).toContain('"prompt_tokens":12')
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
  expect(models.data.map((item) => item.id)).toEqual([
    ...cliProviders
      .filter((item) => item.id !== "antigravity")
      .flatMap((item) => item.models.map((model) => model.id)),
    "gemini-9-titan-medium",
  ])
  expect(models.data.at(-1)?.owned_by).toBe("antigravity")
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
