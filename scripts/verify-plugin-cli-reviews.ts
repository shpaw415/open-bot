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
      "240000",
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
  // #625: about 470k declared UTF-16 units plus tests and docs. Each read
  // fits OpenCode's per-result limit, but the complete transcript exceeds 1 MiB.
  const declared = Array.from({ length: 10 }, (_, i) => `src${i}.ts`)
  const sources = [
    ...declared,
    ...Array.from({ length: 12 }, (_, i) => `src${i}.test.ts`),
    "README.md",
    "CONFIG.md",
  ]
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
      compatibility: { minApiVersion: "1.13.0" },
      configuration: {
        workflows: [{ id: "preview", settings: [], vault: [], checks: ["visible"] }],
        optionalSettings: [],
        optionalVault: [],
        cases: [{ id: "visible", kind: "owner", outcome: "The sample site is visible in the Test tab." }],
      },
      files: declared.map((name) => ({ name, source: name, exec: false })),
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
  writeFileSync(
    `${path}/DIRECTIVE.md`,
    "directive-marker\nWorkflow preview Open the Test tab and confirm the sample site is visible.\n",
  )
  writeFileSync(`${path}/extra.ts`, "// last-read-marker")
  // #659: exceed the 12 KiB inline inventory cap so control paginates the
  // complete file inventory under the read-only review view (INDEX.txt +
  // inventory/page-1..N.txt) and OpenCode reads INDEX.txt on Step 1.
  mkdirSync(`${path}/assets`, { recursive: true })
  for (let i = 0; i < 420; i++) {
    writeFileSync(
      `${path}/assets/inventory-item-${String(i).padStart(3, "0")}.txt`,
      `item-${i}\n`,
    )
  }
  const padding = `// ${"0123456789".repeat(9)}\n`.repeat(500)
  for (const [i, file] of sources.entries()) {
    const content = file === "CONFIG.md"
      ? "workflows=preview settings=- vault=- inputs=- checks=visible\nob-plugin configure example --plan\nob-plugin verify example\n"
      : padding
    writeFileSync(`${path}/${file}`, `// section-${i}-marker\n${content}`)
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
  let invalidCheckpoint = true
  let retryUiPage = true
  const blocker =
    "[label] src0.ts, missing label, inaccessible, add a label | why: missed: previous pass skipped the label"
  const pageBlocker = "[keys] src0.ts, missing keyboard handler, add one | why: missed: checked pointer only"
  const laterBlocker = "[focus] extra.ts, focus lost, restore focus | why: missed: checked only initial focus"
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
        claude &&
        retryDirective &&
        body.includes("directive-marker") &&
        body.includes("last-read-marker")
      ) {
        retryDirective = false
        return fixtureResponse(claude, "invalid report")
      }
      const ui = body.includes("Independent read-only UI/UX source review")
      const security = body.includes(
        "Independent read-only Security source review",
      )
      if (body.includes("This is an intermediate page")) {
        if (invalidCheckpoint && security)
          return fixtureResponse(claude, '{"verdict":"approve"}')
        // #643: after a confirmed blocker, the reviewer follows the pinned
        // final-report format on an intermediate page. Repair just that page.
        if (requestChanges && ui && retryUiPage && body.includes(blocker)) {
          retryUiPage = false
          return fixtureResponse(
            claude,
            `Score: 6/10\nRequired: ${pageBlocker}\nChecked: navigation`,
          )
        }
        const checked = sources.flatMap((_, i) =>
          body.includes(`section-${i}-marker`)
            ? [`checked-section-${i}-ok`]
            : [],
        )
        return fixtureResponse(
          claude,
          JSON.stringify({
            checked,
            blockers:
              requestChanges && ui && body.includes("section-0-marker")
                ? [blocker]
                : [],
            recommendations: [],
            unverified: ["verify the last read"],
          }),
        )
      }
      for (let i = 0; i < sources.length; i += 6) {
        if (
          body.includes(`section-${i}-marker`) ||
          body.includes(`checked-section-${i}-ok`)
        )
          continue
        const reads = sources.slice(i, i + 6).map((file) => ({
          filePath: `${path}/${file}`,
        }))
        return fixtureResponse(claude, JSON.stringify({ reads }))
      }
      if (!body.includes("last-read-marker"))
        return fixtureResponse(
          claude,
          JSON.stringify({ reads: [{ filePath: `${path}/extra.ts` }] }),
        )
      const reject = requestChanges && ui && body.includes(blocker)
      // The reviewer explicitly requires a fix but only reports the new defect.
      const reply = [
        reject ? "Score: 6/10" : "Score: 10/10",
        ...(reject ? [`Required: ${laterBlocker}`] : []),
        ...[...sources, "extra.ts"].map((file) => `Checked: ${file}`),
      ]
      return fixtureResponse(claude, reply.join("\n"))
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
sandbox_mode = "danger-full-access"
default_permissions = "full"
[permissions.full.network]
enabled = true
[permissions.full.filesystem]
"/" = "write"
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
    async (_: string, args: string[]) => {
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
      assert.ok(start.viewDir, "large inventory must materialize a review view")
      async function waitForMembers(members: { sessionId: string }[]) {
        for (let i = 0; i < 450; i++) {
          const status = await call("/session/status")
          if (members.every((m) => !status[m.sessionId]) && i > 3) return
          await Bun.sleep(200)
        }
        throw new Error("Review did not finish")
      }
      async function verifyStops(
        members: { sessionId: string; role: string }[],
        reports: { messageId?: string; role: string }[],
        viewDir?: string,
      ) {
        for (const { sessionId, role } of members) {
          const rows = await call(`/session/${sessionId}/message`)
          const final = rows.at(-1).info
          assert.equal(rows.filter((r) => r.info.role === "user").length, 1)
          const briefText = rows[0].parts.find((p) => p.type === "text")?.text ?? ""
          const invMatch = /Inventory \(\d+ of \d+; full list in [^)]+\): (\[[^\n]+\])\./.exec(
            briefText,
          )
          assert.ok(invMatch, "brief must carry valid whole-path inline inventory")
          assert.ok(Array.isArray(JSON.parse(invMatch[1])))
          assert.ok(!rows.some((r) => r.info.summary === true))
          const lastRead = rows.at(-2)
          assert.equal(lastRead.info.finish, "tool-calls")
          const read = lastRead.parts.find((p) => p.type === "tool")
          assert.equal(read.tool, "read")
          assert.equal(read.state.status, "completed")
          assert.equal(read.state.input.filePath, `${path}/extra.ts`)
          assert.match(read.state.output, /last-read-marker/)
          const parts = rows.flatMap((r) => r.parts)
          const reads = parts.filter((p) => p.type === "tool")
          assert.ok(Buffer.byteLength(JSON.stringify(reads)) > 1024 * 1024)
          if (viewDir) {
            const indexRead = reads.find(
              (r) => r.state.input.filePath === `${viewDir}/INDEX.txt`,
            )
            assert.ok(indexRead, "Step 1 must read paginated INDEX.txt")
            assert.match(indexRead.state.output, /inventory\/page-1\.txt/)
          }
          assert.ok(
            parts.some(
              (p) => p.type === "text" && p.text.includes("reviewCheckpoints"),
            ),
          )
          for (const [i, file] of sources.entries()) {
            const matches = reads.filter(
              (r) => r.state.input.filePath === `${path}/${file}`,
            )
            assert.equal(matches.length, 1)
            assert.ok(matches[0].state.output.includes(`section-${i}-marker`))
          }
          const last = calls.find(
            (c) =>
              c.body.includes(`Independent read-only ${role} source review`) &&
              c.body.includes("last-read-marker"),
          )
          assert.ok(last)
          assert.doesNotMatch(last.body, /section-0-marker/)
          assert.match(last.body, /verify the last read/)
          for (const i of sources.keys())
            assert.ok(
              last.body.includes(`checked-section-${i}-ok`) ||
                last.body.includes(`section-${i}-marker`),
            )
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
        const security = start.members.find((m) => m.role === "Security")
        const failure = (
          await call(`/session/${security.sessionId}/message`)
        ).at(-1).info
        assert.equal(failure.error?.name, "UnknownError")
        assert.match(
          failure.error.data.message,
          /could not verify a page checkpoint/,
        )
        await assert.rejects(
          pluginCouncil(db, user, { action: "finish", path }),
          /review_checkpoint_failed/,
        )
        invalidCheckpoint = false
      }
      const resumed = await pluginCouncil(db, user, {
        action: "resume",
        path,
        from,
      })
      assert.deepEqual(resumed.resumedRoles, [
        providerId === "codex" ? "Security" : "Directive",
      ])
      await waitForMembers(resumed.members)
      if (providerId === "codex")
        assert.ok(
          calls.some(
            (c) =>
              c.body.includes("review_checkpoint_failed") &&
              c.body.includes("offset and limit"),
          ),
        )
      const finished = await pluginCouncil(db, user, { action: "finish", path })
      assert.ok(finished.approvedAt)
      assert.equal(finished.diagnostics.length, 4)
      assert.ok(
        finished.diagnostics.every((d: { score: number }) => d.score === 10),
      )
      await verifyStops(finished.members, finished.diagnostics, start.viewDir)
      assert.ok(calls.every((c) => c.claude === (providerId === "claude-code")))
      for (const c of calls) {
        assert.deepEqual(c.tools, [])
        assert.match(c.body, /manifest-marker/)
        assert.match(c.body, /Review council: security/)
        assert.doesNotMatch(c.body, /outside-scope-marker/)
        assert.ok(Buffer.byteLength(c.body) < 512 * 1024)
        if (c.body.includes("Independent read-only Directive source review"))
          assert.match(c.body, /directive-marker/)
        else assert.doesNotMatch(c.body, /directive-marker/)
      }
      calls.length = 0
      db.deleteCouncil(start.councilId, user.id)
      assert.ok(
        (await pluginCouncil(db, user, { action: "check", path })).approved,
      )
      if (providerId === "codex") {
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
        await verifyStops(mixed.members, shown.reports, mixed.viewDir)
        const ui = shown.reports.find((r) => r.role === "UI/UX")
        assert.equal(ui.status, "changes_requested")
        assert.equal(retryUiPage, false)
        assert.deepEqual(ui.blockers, [laterBlocker, blocker, pageBlocker])
        db.deleteCouncil(mixed.councilId, user.id)
        const history = await pluginCouncil(db, user, {
          action: "history",
          path,
        })
        assert.deepEqual(
          history.rounds
            .at(-1)
            .reports.find((r) => r.messageId === ui.messageId).blockers,
          [laterBlocker, blocker, pageBlocker],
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
