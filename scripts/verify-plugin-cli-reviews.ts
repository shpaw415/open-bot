// Offline end-to-end check. Only model endpoints and desktop discovery are
// fixtures. Exercise both installed CLIs, OpenCode, the bridge and receipts.
import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"

if (import.meta.path !== "/repo/verify.test.ts") {
  const root = resolve(import.meta.dir, "..")
  const mounts = [
    "apps/control/src",
    "apps/control/node_modules",
    "node_modules",
    "packages",
  ]
  const run = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "--network=none",
      "--user=agent",
      ...mounts.flatMap((path) => ["-v", `${root}/${path}:/repo/${path}:ro`]),
      "-v",
      `${root}/images/opencode/seed/plugins/tool-guards.ts:/tmp/tool-guards.ts:ro`,
      "-v",
      `${root}/images/opencode/seed/skills/plugin-creator:/tmp/plugin-creator:ro`,
      "-v",
      `${import.meta.path}:/repo/verify.test.ts:ro`,
      "--entrypoint",
      "bun",
      process.env.TEST_DESKTOP_IMAGE || "open-bot-opencode:local",
      "test",
      "--timeout",
      "100000",
      "/repo/verify.test.ts",
    ],
    { stdout: "inherit", stderr: "inherit" },
  )
  process.exit(await run.exited)
}

const { test, spyOn } = await import("bun:test")
const src = "/repo/apps/control/src"
const { openDatabase } = await import("/repo/packages/db/src/index.ts")
const { pluginCouncil } = await import(`${src}/plugin-council.ts`)
const docker = await import(`${src}/docker.ts`)
const daemon = await import(`${src}/desktop-daemon.ts`)
const { mergeCliProviderConfig } = await import(
  `${src}/cli-bridge/providers.ts`
)
const { createBridge } = await import(`${src}/cli-bridge/server.ts`)
const home = homedir()
const workspace = `${home}/workspace`
const path = `${home}/plugins-create/example`
const configDir = `${home}/.config/opencode`
const base = "http://127.0.0.1:4931"
const headers = { "content-type": "application/json" }

async function call(endpoint: string, data?: unknown) {
  const res = await fetch(base + endpoint, {
    method: data ? "POST" : "GET",
    body: JSON.stringify(data),
    headers,
    signal: AbortSignal.timeout(30000),
  })
  assert.ok(res.ok, `OpenCode ${endpoint} ${res.status}`)
  return res.json()
}

function fixtureResponse(claude: boolean, text: string) {
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [],
    model: "claude-sonnet-5-5",
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 0 },
  }
  const item = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
    status: "completed",
  }
  const events = claude
    ? [
        { type: "message_start", message },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 20 },
        },
        { type: "message_stop" },
      ]
    : [
        { type: "response.created", response: { id: "r1" } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, content: [] },
        },
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: text,
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: { id: "r1", status: "completed", output: [item] },
        },
      ]
  return new Response(
    events
      .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  )
}

test("real CLI plugin councils use only OpenCode reads", async () => {
  mkdirSync(workspace, { recursive: true })
  process.chdir(workspace)
  mkdirSync(path, { recursive: true })
  writeFileSync(
    `${path}/open-bot.plugin.json`,
    JSON.stringify({
      id: "example",
      name: "Example",
      author: "Example",
      description: "manifest-marker",
      repo: "example/example",
      category: "utilities",
      version: "beta-1",
      tags: [],
    }),
  )
  writeFileSync(`${path}/DIRECTIVE.md`, "directive-marker")
  writeFileSync(`${path}/example.ts`, "// source-marker")
  cpSync("/opt/open-bot/plugin-deps", configDir, { recursive: true })
  cpSync("/tmp/plugin-creator", `${configDir}/skills/plugin-creator`, {
    recursive: true,
  })
  const config = mergeCliProviderConfig({
    enabled_providers: ["codex", "claude-code"],
    plugin: ["/tmp/tool-guards.ts"],
  })
  for (const id in config.provider)
    config.provider[id].options.apiKey = "fixture"
  writeFileSync(`${configDir}/opencode.json`, JSON.stringify(config))
  let retryDirective = true
  const calls: { claude: boolean; body: string; tools: unknown }[] = []
  const models = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const claude = url.pathname === "/v1/messages"
      if (!claude && url.pathname !== "/responses") return Response.json({})
      const data = await req.json()
      const body = JSON.stringify(data)
      calls.push({ claude, body, tools: data.tools })
      if (
        retryDirective &&
        body.includes("directive-marker") &&
        body.includes("source-marker")
      ) {
        retryDirective = false
        return fixtureResponse(claude, "invalid report")
      }
      const reply = body.includes("source-marker")
        ? {
            verdict: "approve",
            checked: ["example.ts"],
            recommendations: [],
            blockers: [],
            unverified: [],
          }
        : { reads: [{ filePath: `${path}/example.ts` }] }
      return fixtureResponse(claude, JSON.stringify(reply))
    },
  })
  const codexHome = `${home}/.codex`
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(`${codexHome}/AGENTS.md`, "outside-scope-marker")
  mkdirSync(`${home}/.claude`, { recursive: true })
  writeFileSync(`${home}/.claude/CLAUDE.md`, "outside-scope-marker")
  writeFileSync(
    `${codexHome}/auth.json`,
    JSON.stringify({ OPENAI_API_KEY: "sk-test" }),
  )
  writeFileSync(
    `${codexHome}/config.toml`,
    `model_provider = "offline"
[model_providers.offline]
name = "Offline"
base_url = "${models.url.origin}"
wire_api = "responses"
requires_openai_auth = true
`,
  )
  const server = createBridge({
    workspace,
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      ANTHROPIC_API_KEY: "sk-test",
      ANTHROPIC_BASE_URL: models.url.origin,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    logPath: "/tmp/review.log",
  })
  const oc = Bun.spawn(["opencode", "serve", "--port", "4931"], {
    env: {
      ...process.env,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
      BUN_CONFIG_REGISTRY: "http://127.0.0.1:1",
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
    },
    stderr: "inherit",
  })
  const db = openDatabase("/tmp/control.sqlite")
  const user = {
    id: "u",
    email: "test@example.com",
    role: "user",
    disabled: false,
    passwordHash: "test",
    createdAt: 1,
    mustChangePassword: false,
  }
  db.createUser(user)
  spyOn(daemon, "resolveDesktopDaemon").mockResolvedValue({
    ready: true,
    phase: "running",
    base,
    headers,
  })
  spyOn(docker, "isRunning").mockResolvedValue(true)
  spyOn(docker, "opencodeExec").mockImplementation(
    (_: string, args: string[]) => {
      const run = Bun.spawnSync(args)
      return {
        code: run.exitCode,
        stdout: run.stdout.toString(),
        stderr: run.stderr.toString(),
      }
    },
  )
  try {
    for (let i = 0; i < 100; i++) {
      if (await call("/global/health").catch(() => null)) break
      await Bun.sleep(100)
    }
    // Wait for cold provider discovery before timing council dispatch.
    await call("/provider")
    for (const [providerId, modelId] of [
      ["codex", "gpt-6.2"],
      ["claude-code", "sonnet"],
    ]) {
      const { id: from } = await call("/session", { title: "Creator" })
      db.setThreadModel({
        userId: user.id,
        sessionId: from,
        providerId,
        modelId,
        effort: null,
      })
      const start = await pluginCouncil(db, user, {
        action: "start",
        path,
        from,
      })
      async function waitForMembers(members: { sessionId: string }[]) {
        for (let i = 0; i < 200; i++) {
          const status = await call("/session/status")
          if (members.every((m) => !status[m.sessionId]) && i > 3) return
          await Bun.sleep(200)
        }
        throw new Error("Review did not finish")
      }
      await waitForMembers(start.members)
      if (providerId === "codex") {
        const resumed = await pluginCouncil(db, user, {
          action: "resume",
          path,
          from,
        })
        assert.deepEqual(resumed.resumedRoles, ["Directive"])
        await waitForMembers(resumed.members)
      }
      const finished = await pluginCouncil(db, user, { action: "finish", path })
      assert.ok(finished.approvedAt)
      assert.equal(finished.diagnostics.length, 3)
      const retries = providerId === "codex" ? 1 : 0
      assert.equal(calls.length, 6 + 2 * retries)
      assert.ok(calls.every((c) => c.claude === (providerId === "claude-code")))
      for (const c of calls) {
        assert.deepEqual(c.tools, [])
        assert.match(c.body, /manifest-marker/)
        assert.match(c.body, /Review council: security/)
        assert.doesNotMatch(c.body, /outside-scope-marker/)
      }
      assert.equal(
        calls.filter((c) => c.body.includes("directive-marker")).length,
        2 + 2 * retries,
      )
      assert.equal(
        calls.filter((c) => c.body.includes("source-marker")).length,
        3 + retries,
      )
      calls.length = 0
      db.deleteCouncil(start.councilId, user.id)
      assert.ok(
        (await pluginCouncil(db, user, { action: "check", path })).approved,
      )
      console.log(providerId, "verified")
    }
  } finally {
    oc.kill()
    await server.stop(true)
    models.stop(true)
  }
})
