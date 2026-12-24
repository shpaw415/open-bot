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
      "160000",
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
      dashboard: {
        tabs: [
          {
            id: "site",
            title: "Test",
            kind: "iframe",
            url: "https://example.com/",
          },
        ],
      },
    }),
  )
  writeFileSync(`${path}/DIRECTIVE.md`, "directive-marker")
  writeFileSync(`${path}/example.ts`, "// source-marker")
  // Cross OpenCode's former compaction threshold, then request one
  // more read before the verdict. A separate role hits the replay ceiling.
  const allSources = Array.from({ length: 24 }, (_, i) => `src${i}.ts`)
  const sources = allSources.slice(0, 18)
  writeFileSync(`${path}/extra.ts`, "// last-read-marker")
  for (const [i, file] of allSources.entries()) {
    writeFileSync(
      `${path}/${file}`,
      `// section-${i}-marker\n` +
        `// ${"0123456789".repeat(9)}\n`.repeat(485) +
        (i === sources.length - 1 ? "// source-marker" : ""),
    )
  }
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
  let requestChanges = false
  let overflow = false
  const blocker =
    "high: layout: example.ts, missing label, inaccessible, add a label"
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
      const large =
        !claude && body.includes("Independent read-only UI/UX source review")
      const exceed =
        overflow &&
        body.includes("Independent read-only Security source review")
      if (large || exceed) {
        const files = exceed ? allSources : sources
        for (let i = 0; i < files.length; i += 6) {
          if (body.includes(`section-${i}-marker`)) continue
          const reads = files.slice(i, i + 6).map((file) => ({
            filePath: `${path}/${file}`,
          }))
          return fixtureResponse(false, JSON.stringify({ reads }))
        }
        if (!body.includes("last-read-marker"))
          return fixtureResponse(
            false,
            JSON.stringify({ reads: [{ filePath: `${path}/extra.ts` }] }),
          )
      }
      const reject = requestChanges && large
      const reply = body.includes("source-marker")
        ? {
            verdict: reject ? "changes-requested" : "approve",
            checked: large ? [...sources, "extra.ts"] : ["example.ts"],
            recommendations: [],
            blockers: reject ? [blocker] : [],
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
      assert.deepEqual(
        start.members.map((m) => m.role),
        ["Security", "Good practices", "UI/UX", "Directive"],
      )
      async function waitForMembers(members: { sessionId: string }[]) {
        for (let i = 0; i < 200; i++) {
          const status = await call("/session/status")
          if (members.every((m) => !status[m.sessionId]) && i > 3) return
          await Bun.sleep(200)
        }
        throw new Error("Review did not finish")
      }
      async function verifyStops(
        members: { sessionId: string; role: string }[],
        reports: { messageId?: string; role: string }[],
      ) {
        for (const { sessionId, role } of members) {
          const rows = await call(`/session/${sessionId}/message`)
          const final = rows.at(-1).info
          assert.equal(rows.filter((r) => r.info.role === "user").length, 1)
          assert.ok(!rows.some((r) => r.info.summary === true))
          if (providerId === "codex" && role === "UI/UX") {
            const lastRead = rows.at(-2)
            assert.equal(lastRead.info.finish, "tool-calls")
            const read = lastRead.parts.find((p) => p.type === "tool")
            assert.equal(read.tool, "read")
            assert.equal(read.state.status, "completed")
            assert.equal(read.state.input.filePath, `${path}/extra.ts`)
            assert.match(read.state.output, /last-read-marker/)
            assert.ok(
              calls.some(
                (c) =>
                  c.body.includes("last-read-marker") &&
                  c.body.includes("section-0-marker") &&
                  c.body.length > 800_000,
              ),
            )
          }
          assert.equal(final.role, "assistant")
          assert.equal(final.finish, "stop")
          assert.equal(typeof final.time.completed, "number")
          assert.ok(final.id)
          assert.equal(
            reports.find((r) => r.role === role)?.messageId,
            final.id,
          )
        }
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
      assert.equal(finished.diagnostics.length, 4)
      await verifyStops(finished.members, finished.diagnostics)
      const retries = providerId === "codex" ? 1 : 0
      assert.equal(calls.length, 8 + 5 * retries)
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
        4 + 2 * retries,
      )
      calls.length = 0
      db.deleteCouncil(start.councilId, user.id)
      assert.ok(
        (await pluginCouncil(db, user, { action: "check", path })).approved,
      )
      if (providerId === "codex") {
        overflow = true
        const oversized = await pluginCouncil(db, user, {
          action: "start",
          path,
          from,
        })
        await waitForMembers(oversized.members)
        const security = oversized.members.find((m) => m.role === "Security")
        const failure = (
          await call(`/session/${security.sessionId}/message`)
        ).at(-1).info
        assert.equal(failure.error?.name, "UnknownError")
        assert.match(failure.error.data.message, /history exceeded 1 MiB/)
        await assert.rejects(
          pluginCouncil(db, user, { action: "finish", path }),
          /review_history_limit/,
        )
        overflow = false
        const retry = await pluginCouncil(db, user, {
          action: "resume",
          path,
          from,
        })
        assert.deepEqual(retry.resumedRoles, ["Security"])
        await waitForMembers(retry.members)
        assert.ok(
          calls.some(
            (c) =>
              c.body.includes("review_history_limit") &&
              c.body.includes("offset and limit"),
          ),
        )
        const recovered = await pluginCouncil(db, user, {
          action: "finish",
          path,
        })
        assert.ok(recovered.approvedAt)
        await verifyStops(recovered.members, recovered.diagnostics)
        db.deleteCouncil(oversized.councilId, user.id)
        calls.length = 0
        requestChanges = true
        const mixed = await pluginCouncil(db, user, {
          action: "start",
          path,
          from,
        })
        await waitForMembers(mixed.members)
        await assert.rejects(
          pluginCouncil(db, user, { action: "finish", path }),
          {
            status: 409,
            code: "review_incomplete",
          },
        )
        const shown = await pluginCouncil(db, user, { action: "show", path })
        assert.equal(shown.approvedAt, null)
        await verifyStops(mixed.members, shown.reports)
        const ui = shown.reports.find((r) => r.role === "UI/UX")
        assert.equal(ui.status, "changes_requested")
        assert.deepEqual(ui.blockers, [blocker])
        db.deleteCouncil(mixed.councilId, user.id)
        const history = await pluginCouncil(db, user, {
          action: "history",
          path,
        })
        assert.deepEqual(
          history.rounds
            .at(-1)
            .reports.find((r) => r.messageId === ui.messageId).blockers,
          [blocker],
        )
        await assert.rejects(
          pluginCouncil(db, user, { action: "check", path }),
          {
            code: "plugin_review_required",
          },
        )
        requestChanges = false
        calls.length = 0
      }
      console.log(providerId, "verified")
    }
  } finally {
    oc.kill()
    await server.stop(true)
    models.stop(true)
  }
})
