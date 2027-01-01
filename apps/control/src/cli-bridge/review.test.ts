import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  cliReviewId,
  filterCliModels,
  opencodeCliProviderConfig,
  parsePositiveMs,
  reviewReplayErrors,
  routeReviewModel,
} from "./providers"
import { REVIEW_HISTORY_BYTES, reviewCard, reviewEnvelope } from "./review"
import { createBridgeFetch } from "./server"

const root = "/home/agent/plugins-create/example"
const viewDir = "/home/agent/.open-bot/review-views/abc12345"
const system = reviewEnvelope({
  root,
  viewDir,
  directive: true,
  system: "Checklist",
})
const model = "ob-review-v1-claude-code-sonnet"
const first = [
  { role: "system", content: system },
  { role: "user", content: "brief" },
]
const history = [...first, { role: "tool", content: "source-data" }]
const tools = [{ type: "function", function: { name: "read" } }]

function run(
  body: Record<string, unknown> = {},
  env: Record<string, string> = {},
  opts: { logPath?: string | null; signal?: AbortSignal } = {},
) {
  const bridge = createBridgeFetch({
    logPath: opts.logPath === undefined ? null : opts.logPath,
    env: { HOME: "/nonexistent", ...env },
  })
  return bridge(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      signal: opts.signal,
      body: JSON.stringify({
        model,
        stream: true,
        tools,
        messages: first,
        ...body,
      }),
    }),
  )
}

test("review routes use the exact provider's current catalog and stay out of chat", () => {
  const rows = {
    codex: [
      {
        id: "custom",
        name: "Custom",
        cliModel: "custom",
        variants: [],
        context: 1234,
        output: 321,
      },
    ],
  }
  const config = opencodeCliProviderConfig(rows) as Record<
    string,
    { models: Record<string, unknown> }
  >
  const id = "ob-review-v1-codex-custom"
  expect(config.codex.models[id]).toMatchObject({ tool_call: true })
  expect(routeReviewModel(id, rows)?.model.cliModel).toBe("custom")
  expect(routeReviewModel("ob-review-v1-codex-gpt-6.2", rows)).toBeNull()
  expect(routeReviewModel("ob-review-v1-codex-sonnet", rows)).toBeNull()
  expect(cliReviewId("muse-code", "default")).toBeNull()
  expect(cliReviewId("antigravity", "gpt-6.2")).toBeNull()
  expect(cliReviewId("codex", "codex/gpt-6.2")).toBeNull()
  const visible = { providerID: "codex", modelID: "custom" }
  expect(
    filterCliModels([visible, { providerID: "codex", modelID: id }], null),
  ).toEqual([visible])
})

test("a review starts with real OpenCode read requests and requires a unique system context", async () => {
  const body = await (await run()).text()
  const chunks = body
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)).choices[0])
  expect(chunks.at(-1).finish_reason).toBe("tool_calls")
  const calls = chunks[1].delta.tool_calls
  expect(calls.map((c: any) => c.function.name)).toEqual([
    "read",
    "read",
    "read",
    "read",
  ])
  expect(
    calls.map((c: any) => JSON.parse(c.function.arguments).filePath),
  ).toEqual([
    `${reviewCard}/review.md`,
    `${root}/open-bot.plugin.json`,
    `${root}/DIRECTIVE.md`,
    `${viewDir}/INDEX.txt`,
  ])
  for (const messages of [
    first.slice(1),
    [first[0], ...first],
    [...first, first[1]],
    [{ role: "user", content: system }],
  ]) {
    expect(await (await run({ messages })).text()).toContain(
      "isolated review failed",
    )
  }
  expect((await run({ stream: false })).status).toBe(400)
  expect((await run({ model: cliReviewId("codex", "absent") })).status).toBe(
    404,
  )
  expect(await (await run({ tools: [] })).text()).toContain(
    "isolated review failed",
  )
})

test("a fresh Claude process can request scoped reads only, without an ordinary transport retry", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-"))
  const bin = join(home, "claude")
  const env = {
    HOME: home,
    OPEN_BOT_CLAUDE_BIN: bin,
    OPEN_BOT_CLI_TRANSPORT: "headless",
  }
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/starts"
read -r prompt
printf '%s\\n' "$INIT"
printf '%s\\n' "$REPLY"
`,
    { mode: 0o755 },
  )
  const ask = async (
    reply: unknown,
    available: string[] = [],
    messages: unknown[] = history,
  ) => {
    const response = await run(
      { messages },
      {
        ...env,
        INIT: JSON.stringify({
          type: "system",
          subtype: "init",
          tools: available,
          mcp_servers: [],
        }),
        REPLY: JSON.stringify({
          type: "result",
          subtype: "success",
          stop_reason: "end_turn",
          result: typeof reply === "string" ? reply : JSON.stringify(reply),
        }),
      },
    )
    return response.text()
  }
  try {
    const good = { filePath: `${root}/src/valid.ts`, offset: 3, limit: 75 }
    expect(await ask({ reads: [good] })).toContain("valid.ts")
    const invalid = [
      { reads: [{ filePath: "/etc/passwd" }] },
      { reads: [{ filePath: `${root}/../other/file` }] },
      { reads: [{ filePath: `${root}/.git/config` }] },
      { reads: [{ filePath: `${root}/nested/node_modules/x` }] },
      { reads: [{ filePath: `${viewDir}-other/key` }] },
      { reads: [{ ...good, limit: -1 }] },
      { reads: [{ ...good, command: "untrusted-data" }] },
      { reads: [good], verdict: "approve" },
      { reads: Array(13).fill(good) },
    ]
    for (const reply of invalid) {
      const result = await ask(reply)
      expect(result).toContain(reviewReplayErrors.review_invalid_read_request)
      expect(result).not.toMatch(/tool_calls|untrusted-data|source-data/)
    }
    expect(await ask({ reads: [good] }, ["Bash"])).toContain(
      reviewReplayErrors.review_isolation_failed,
    )
    const blocker = "high: access: src.ts, missing check, add a guard"
    const notes = {
      checked: ["guard"],
      blockers: [blocker],
      recommendations: [],
      unverified: [],
    }
    const batch = (id: string, content = "") => [
      {
        role: "assistant",
        content,
        tool_calls: [
          { id, function: { name: "read", arguments: JSON.stringify(good) } },
        ],
      },
      { role: "tool", tool_call_id: id, content: "result" },
    ]
    const paged = [
      ...first,
      ...batch("pinned"),
      ...batch("earlier"),
      ...batch(
        "later",
        JSON.stringify({ reviewCheckpoints: [{ through: "earlier", notes }] }),
      ),
    ]
    const dropped = await ask(
      { ...notes, verdict: "approve", blockers: [] },
      [],
      paged,
    )
    expect(dropped).toContain("could not verify a page checkpoint")
    expect(dropped).not.toMatch(/high: access|finish_reason|approve/)
    expect(
      await ask({ ...notes, verdict: "changes-requested" }, [], paged),
    ).toContain("changes-requested")
    // #643: rewording or omitting an earlier blocker must not lose it, or
    // discard a later finding. The reviewer must still explicitly reject.
    const later = "high: labels: missing accessible name"
    const rejected = await ask(
      { ...notes, verdict: "changes-requested", blockers: [later] },
      [],
      paged,
    )
    const chunks = rejected
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)).choices[0])
    expect(chunks.at(-1).finish_reason).toBe("stop")
    expect(JSON.parse(chunks[1].delta.content)).toEqual({
      ...notes,
      verdict: "changes-requested",
      blockers: [later, blocker],
    })
    const scored = [
      {
        role: "system",
        content: reviewEnvelope({
          root,
          viewDir,
          directive: true,
          scored: true,
          system: "Checklist",
        }),
      },
      ...paged.slice(1),
    ]
    const ignored = await ask("Score: 10/10\nChecked: guard", [], scored)
    expect(ignored).toContain("could not verify a page checkpoint")
    expect(ignored).not.toMatch(/high: access|finish_reason|Score: /)
    const changes = await ask(
      `Score: 8/10\nRequired: ${later}\nChecked: guard`,
      [],
      scored,
    )
    expect(changes).toContain("Score: 8/10")
    expect(changes).toContain(`Required: ${later}`)
    expect(changes).toContain(`Required: ${blocker}`)
    const starts = readFileSync(join(home, "starts"), "utf8").trim().split("\n")
    // Array(13).fill(good) is a benign >12 batch that gets 1 correction retry.
    expect(starts).toHaveLength(invalid.length + 8)
    for (const args of starts) {
      expect(args).toContain(
        "--safe-mode --restricted --tools  --strict-mcp-config",
      )
      expect(args).not.toContain("bypassPermissions")
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#593 isolated replies keep replay estimates out of OpenCode and bound UTF-8 history before launch", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-budget-"))
  const bin = join(home, "claude")
  writeFileSync(
    bin,
    `#!/bin/sh
echo started >> "$HOME/starts"
read -r prompt
echo '{"type":"system","subtype":"init","tools":[],"mcp_servers":[]}'
echo '{"type":"result","subtype":"success","stop_reason":"end_turn","result":"verdict"}'
`,
    { mode: 0o755 },
  )
  const env = { HOME: home, OPEN_BOT_CLAUDE_BIN: bin }
  const stream_options = { include_usage: true }
  const send = async (messages: typeof history) =>
    (await run({ messages, stream_options }, env)).text()
  const padded = [...first, { role: "tool", content: "source-data-⛄" }]
  const padding =
    REVIEW_HISTORY_BYTES - Buffer.byteLength(JSON.stringify(padded.slice(1)))
  padded[2].content += "x".repeat(padding)
  try {
    const initial = await send(first)
    expect(initial).toContain('"finish_reason":"tool_calls"')
    expect(initial).not.toContain('"usage"')
    const exact = await send(padded)
    expect(exact).toContain('"finish_reason":"stop"')
    expect(exact).toContain("verdict")
    expect(exact).not.toContain('"usage"')
    padded[2].content += "x"
    const overflow = await send(padded)
    expect(overflow).toContain("history exceeded 1 MiB")
    expect(overflow).not.toMatch(
      /source-data|finish_reason|tool_calls|verdict"/,
    )
    expect(readFileSync(join(home, "starts"), "utf8")).toBe("started\n")
    padded[2].content = padded[2].content.slice(0, -1)
    writeFileSync(
      bin,
      "#!/bin/sh\nread -r prompt\necho source-data >&2\nexit 1\n",
    )
    const failure = await send(padded)
    expect(failure).toContain("Check provider context")
    expect(failure).not.toMatch(/source-data|history exceeded|finish_reason/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("Codex never receives source on an old or unconfirmed app-server", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-codex-"))
  const bin = join(home, "codex")
  writeFileSync(
    bin,
    `#!/bin/sh
while read -r request; do
  printf '%s\\n' "$request" >> "$HOME/requests"
  case "$request" in
    *'"method":"initialize"'*) echo "$INIT";;
    *'"method":"account/read"'*) echo '{"id":2,"result":{"account":{}}}';;
    *'"method":"thread/start"'*) echo '{"id":3,"result":{"thread":{"id":"thread","ephemeral":true,"environments":["local"]},"sandbox":{"type":"readOnly","networkAccess":false}}}';;
    *'"method":"turn/start"'*) exit 1;;
  esac
done
`,
    { mode: 0o755 },
  )
  try {
    for (const version of ["0.178.0", "0.179.0"]) {
      const res = await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: history },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: bin,
          INIT: JSON.stringify({
            id: 1,
            result: { userAgent: `open_bot_cli_bridge/${version}` },
          }),
        },
      )
      expect(await res.text()).toContain(
        version === "0.178.0"
          ? reviewReplayErrors.review_cli_outdated
          : reviewReplayErrors.review_isolation_failed,
      )
      const requests = readFileSync(join(home, "requests"), "utf8")
      expect(requests).not.toMatch(/source-data|turn\/start|danger-full-access/)
      expect(requests.includes('"isolatedDynamicTools":true')).toBe(
        version === "0.179.0",
      )
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#659 desktop container entrypoints have zero parent-directory imports", () => {
  const dir = import.meta.dir
  const entrypoints = [
    "server.ts",
    "apply-config.ts",
    "antigravity.ts",
    "refresh-models.ts",
  ]
  const visited = new Set<string>()
  const queue = entrypoints.map((name) => join(dir, name))
  const importRe =
    /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g
  while (queue.length) {
    const file = queue.shift()!
    if (visited.has(file)) continue
    visited.add(file)
    const source = readFileSync(file, "utf8")
    for (const match of source.matchAll(importRe)) {
      const spec = match[1]!
      if (!spec.startsWith(".")) continue
      expect(spec.startsWith(".."), `${file} imports ${spec}`).toBe(false)
      const target = resolve(dir, spec.endsWith(".ts") ? spec : `${spec}.ts`)
      expect(target.startsWith(`${dir}/`), `${file} escapes cli-bridge`).toBe(
        true,
      )
      expect(existsSync(target), `${file} missing ${target}`).toBe(true)
      queue.push(target)
    }
  }
  expect(visited.has(join(dir, "external.ts"))).toBe(false)
})

test.skipIf(process.env.TEST_CODEX_OFFLINE !== "1")(
  "#659 real codex-cli 0.180.0 enforces read-only isolation across permissive configs and broken MCP",
  async () => {
    const configs: [string, string][] = [
      ["danger-full-access", 'sandbox_mode = "danger-full-access"\n'],
      [
        "workspace-write-net",
        'sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nnetwork_access = true\n',
      ],
      [
        "default-permissions-full",
        'default_permissions = "full"\n[permissions.full.network]\nenabled = true\n[permissions.full.filesystem]\n"/" = "write"\n',
      ],
      [
        "broken-mcp",
        'sandbox_mode = "danger-full-access"\n[mcp_servers.broken]\ncommand = "/nonexistent/mcp-bin"\n',
      ],
    ]
    let seenTools: unknown = null
    const fixture = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/responses") return Response.json({})
        const payload = (await req.json()) as { tools?: unknown }
        seenTools = payload.tools
        const reply = JSON.stringify({
          reads: [{ filePath: `${root}/src/app.ts` }],
        })
        const item = {
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: reply }],
          status: "completed",
        }
        const events = [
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
            delta: reply,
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
      },
    })
    try {
      for (const [label, extraToml] of configs) {
        seenTools = null
        const home = mkdtempSync(join(tmpdir(), `codex-iso-${label}-`))
        const codexHome = join(home, ".codex")
        mkdirSync(codexHome, { recursive: true })
        writeFileSync(
          join(codexHome, "auth.json"),
          JSON.stringify({ OPENAI_API_KEY: "sk-test-offline" }),
        )
        writeFileSync(
          join(codexHome, "config.toml"),
          `model_provider = "offline"\n${extraToml}[model_providers.offline]\nname = "Offline"\nbase_url = "${fixture.url.origin}"\nwire_api = "responses"\nrequires_openai_auth = true\n`,
        )
        try {
          const res = await run(
            { model: cliReviewId("codex", "gpt-6.2"), messages: history },
            {
              HOME: home,
              CODEX_HOME: codexHome,
              PATH: process.env.PATH ?? "/usr/bin:/bin",
            },
          )
          const text = await res.text()
          expect(text, label).toContain("src/app.ts")
          expect(text, label).toContain('"finish_reason":"tool_calls"')
          expect(seenTools, label).toEqual([])
        } finally {
          rmSync(home, { recursive: true, force: true })
        }
      }
    } finally {
      fixture.stop(true)
    }
  },
  60000,
)

function writeCodexScript(home: string, body: string) {
  const bin = join(home, "codex-stub")
  const script = join(home, "codex-stub.ts")
  writeFileSync(script, body)
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, {
    mode: 0o755,
  })
  return bin
}

test("#659 Codex account/read refresh, negative isolation, CodexErrorInfo, RPC errors, and phase buffering", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-codex-659-"))
  const logPath = join(home, "bridge.log")
  const requestsLog = join(home, "requests.jsonl")
  const bin = writeCodexScript(
    home,
    `import { appendFileSync } from "node:fs"
const mode = process.env.TEST_MODE || ""
const log = process.env.REQ_LOG || ""
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n")
let accountCalls = 0
for await (const chunk of Bun.stdin.stream()) {
  for (const line of new TextDecoder().decode(chunk).split("\\n")) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (log) appendFileSync(log, line + "\\n")
    const { id, method, params } = msg
    if (id === undefined) continue
    if (method === "initialize") {
      if (mode === "init_crash") process.exit(2)
      send({ jsonrpc: "2.0", id, result: { userAgent: "open_bot_cli_bridge/0.180.0" } })
    } else if (method === "account/read") {
      accountCalls++
      if (mode === "account_hang") continue
      if (mode === "account_out") {
        send({ jsonrpc: "2.0", id, result: { account: null } })
      } else if (mode === "account_refresh_null") {
        send({ jsonrpc: "2.0", id, result: { account: accountCalls === 1 ? null : { email: "a@b.test" } } })
      } else if (mode === "account_refresh_rpc") {
        if (accountCalls === 1) send({ jsonrpc: "2.0", id, error: { code: -32000, message: "token expired" } })
        else send({ jsonrpc: "2.0", id, result: { account: { email: "a@b.test" } } })
      } else {
        send({ jsonrpc: "2.0", id, result: { account: { email: "a@b.test" } } })
      }
    } else if (method === "thread/start") {
      if (mode === "bad_sandbox") {
        send({ jsonrpc: "2.0", id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "dangerFullAccess", networkAccess: false }, isolatedDynamicTools: true } })
      } else if (mode === "bad_net") {
        send({ jsonrpc: "2.0", id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "readOnly", networkAccess: true }, isolatedDynamicTools: true } })
      } else if (mode === "bad_iso") {
        send({ jsonrpc: "2.0", id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "readOnly", networkAccess: false }, isolatedDynamicTools: false } })
      } else {
        send({ jsonrpc: "2.0", id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "readOnly", networkAccess: false }, isolatedDynamicTools: true } })
      }
    } else if (method === "turn/start") {
      if (mode === "turn_rpc_auth") {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "401 Unauthorized secret-token-xyz" } })
        continue
      }
      if (mode === "turn_rpc_limit") {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "429 too many requests" } })
        continue
      }
      send({ jsonrpc: "2.0", id, result: { turn: { id: "turn1", status: "inProgress" } } })
      if (mode === "err_unauth_unit") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "secret-auth-err", codexErrorInfo: "unauthorized" } } } })
      } else if (mode === "err_401_obj") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "conn err", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } } } } })
      } else if (mode === "err_429_obj") {
        send({ jsonrpc: "2.0", method: "error", params: { threadId: "t1", error: { message: "Reconnecting... 1/5", codexErrorInfo: "unauthorized" } } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "throttled", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } } } } })
      } else if (mode === "err_ctx") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "too long", codexErrorInfo: "contextWindowExceeded" } } } })
      } else if (mode === "err_sandbox") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "sandbox denied", codexErrorInfo: "sandboxError" } } } })
      } else if (mode === "err_prose_auth") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "401 Unauthorized — please log out and sign in" } } } })
      } else if (mode === "err_ctx_401") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "Context window exceeded by 401 tokens", codexErrorInfo: "contextWindowExceeded" } } } })
      } else if (mode === "err_limit_401") {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "Rate limit: retry in 401 seconds", codexErrorInfo: "usageLimitExceeded" } } } })
      } else if (mode === "commentary_only") {
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "c1", phase: "commentary" } } })
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "t1", turnId: "turn1", itemId: "c1", delta: "secret-commentary-preamble" } })
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "c1", phase: "commentary", text: "secret-commentary-preamble" } } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
      } else if (mode === "tool_then_fail") {
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "t1", turnId: "turn1", item: { type: "commandExecution", id: "cmd1", command: "id", status: "inProgress" } } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "failed", error: { message: "command denied" } } } })
      } else if (mode === "fast_exit_ok") {
        // Emit >64 KiB before turn/completed and exit immediately to verify AcpClient drains stdout before onExit.
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "c1", phase: "commentary", pad: "p".repeat(80 * 1024) } } })
        const reply = JSON.stringify({ reads: [{ filePath: "${root}/src/drained.ts" }] })
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "f1", phase: "final_answer", text: reply } } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
        process.exit(0)
      } else if (mode === "fast_exit_stderr_auth") {
        process.stderr.write("401 Unauthorized: token expired\\n")
        process.exit(1)
      } else if (mode === "phases") {
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "c1", phase: "commentary" } } })
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "t1", turnId: "turn1", itemId: "c1", delta: "Let me check files first..." } })
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "c1", phase: "commentary", text: "Let me check files first..." } } })
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "f1", phase: "final_answer" } } })
        const reply = JSON.stringify({ reads: [{ filePath: "${root}/src/phase.ts" }] })
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "t1", turnId: "turn1", itemId: "f1", delta: reply } })
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "f1", phase: "final_answer", text: reply } } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
      } else if (mode === "completed_only") {
        const reply = JSON.stringify({ reads: [{ filePath: "${root}/src/nodelta.ts" }] })
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t1", turnId: "turn1", item: { type: "agentMessage", id: "f1", phase: "final_answer", text: reply } } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
      } else {
        const reply = JSON.stringify({ reads: [{ filePath: "${root}/src/ok.ts" }] })
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "t1", turnId: "turn1", itemId: "a1", delta: reply } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
      }
    }
  }
}
`,
  )
  const askCodex = async (
    mode: string,
    extraEnv: Record<string, string> = {},
    messages: unknown[] = history,
  ) => {
    rmSync(requestsLog, { force: true })
    const res = await run(
      { model: cliReviewId("codex", "gpt-6.2"), messages },
      {
        HOME: home,
        OPEN_BOT_CODEX_BIN: bin,
        TEST_MODE: mode,
        REQ_LOG: requestsLog,
        ...extraEnv,
      },
      { logPath },
    )
    return res.text()
  }
  try {
    // account/read single refreshToken retry on empty & non-timeout RPC error
    for (const mode of ["account_refresh_null", "account_refresh_rpc"]) {
      const out = await askCodex(mode)
      expect(out).toContain("src/ok.ts")
      const reqs = readFileSync(requestsLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
      const accountReads = reqs.filter((r) => r.method === "account/read")
      expect(accountReads.map((r) => r.params)).toEqual([
        { refreshToken: false },
        { refreshToken: true },
      ])
      const ts = reqs.find((r) => r.method === "thread/start")
      expect(ts.params).toMatchObject({
        cwd: "/tmp",
        approvalPolicy: "never",
        sandbox: "read-only",
        isolatedDynamicTools: true,
        dynamicTools: [],
        environments: [],
        ephemeral: true,
      })
    }
    // account/read timeout does NOT retry and preserves stage "account_read"
    const accTimeout = await askCodex("account_hang", {
      OPEN_BOT_ACP_TIMEOUT_MS: "150",
    })
    expect(accTimeout).toContain(reviewReplayErrors.review_timeout)
    const accReqs = readFileSync(requestsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((r) => r.method === "account/read")
    expect(accReqs).toHaveLength(1)
    const lastLog = () =>
      JSON.parse(readFileSync(logPath, "utf8").trim().split("\n").at(-1)!)
    expect(lastLog()).toMatchObject({
      reviewErrorKind: "review_timeout",
      reviewErrorStage: "account_read",
    })

    // Persistent logged out -> review_auth_required
    expect(await askCodex("account_out")).toContain(
      reviewReplayErrors.review_auth_required,
    )
    expect(lastLog()).toMatchObject({
      reviewErrorKind: "review_auth_required",
      reviewErrorStage: "account_read",
    })

    // Negative isolation checks
    for (const mode of ["bad_sandbox", "bad_net", "bad_iso"]) {
      expect(await askCodex(mode)).toContain(
        reviewReplayErrors.review_isolation_failed,
      )
      expect(lastLog()).toMatchObject({
        reviewErrorKind: "review_isolation_failed",
        reviewErrorStage: "thread_start",
      })
    }

    // RPC errors & CodexErrorInfo unit + object variants
    expect(await askCodex("turn_rpc_auth")).toContain(
      reviewReplayErrors.review_auth_required,
    )
    expect(await askCodex("turn_rpc_limit")).toContain(
      reviewReplayErrors.review_rate_limited,
    )
    expect(await askCodex("err_unauth_unit")).toContain(
      reviewReplayErrors.review_auth_required,
    )
    expect(await askCodex("err_401_obj")).toContain(
      reviewReplayErrors.review_auth_required,
    )
    expect(await askCodex("err_429_obj")).toContain(
      reviewReplayErrors.review_rate_limited,
    )
    expect(await askCodex("err_ctx")).toContain(
      reviewReplayErrors.review_replay_failed,
    )
    expect(await askCodex("err_sandbox")).toContain(
      reviewReplayErrors.review_isolation_failed,
    )
    expect(await askCodex("err_prose_auth")).toContain(
      reviewReplayErrors.review_auth_required,
    )
    // Structured codexErrorInfo takes precedence over "401" text substrings
    expect(await askCodex("err_ctx_401")).toContain(
      reviewReplayErrors.review_replay_failed,
    )
    expect(await askCodex("err_limit_401")).toContain(
      reviewReplayErrors.review_rate_limited,
    )

    // Commentary-only completed turn fails with review_cli_turn_failed and never leaks commentary
    const commentaryOnly = await askCodex("commentary_only")
    expect(commentaryOnly).toContain(reviewReplayErrors.review_cli_turn_failed)
    expect(commentaryOnly).not.toContain("secret-commentary-preamble")

    // Codex tool activity followed by turn failure must stay review_isolation_failed
    expect(await askCodex("tool_then_fail")).toContain(
      reviewReplayErrors.review_isolation_failed,
    )

    // Fast-exiting Codex drains >64 KiB stdout and stderr before onExit
    for (let i = 0; i < 5; i++) {
      expect(await askCodex("fast_exit_ok")).toContain("src/drained.ts")
    }
    expect(await askCodex("fast_exit_stderr_auth")).toContain(
      reviewReplayErrors.review_auth_required,
    )

    // Phase buffering (commentary excluded, final_answer emitted) & item/completed fallback
    const phased = await askCodex("phases")
    expect(phased).toContain("src/phase.ts")
    expect(phased).not.toContain("Let me check files first")
    expect(await askCodex("completed_only")).toContain("src/nodelta.ts")

    // Stage-aware #593: large payload (>= target/2) still preserves pre-turn errors!
    const large = [
      ...first,
      { role: "tool", content: "x".repeat(200 * 1024) },
    ]
    expect(await askCodex("init_crash", {}, large)).toContain(
      reviewReplayErrors.review_cli_unavailable,
    )
    expect(await askCodex("account_out", {}, large)).toContain(
      reviewReplayErrors.review_auth_required,
    )
    expect(await askCodex("bad_sandbox", {}, large)).toContain(
      reviewReplayErrors.review_isolation_failed,
    )
    expect(await askCodex("err_429_obj", {}, large)).toContain(
      reviewReplayErrors.review_rate_limited,
    )

    // Sanitized bridge log never leaks raw provider errors or secrets
    const rawLog = readFileSync(logPath, "utf8")
    expect(rawLog).not.toContain("secret-token-xyz")
    expect(rawLog).not.toContain("secret-auth-err")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#659 Claude review ordering, stdout drain, and Security verdict non-false-positive on HTTP 401", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-claude-659-"))
  const bin = join(home, "claude")
  writeFileSync(
    bin,
    `#!/bin/sh
read -r prompt
if [ -n "$INIT" ]; then printf '%s\\n' "$INIT"; fi
if [ -n "$REPLY" ]; then printf '%s\\n' "$REPLY"; fi
exit "\${CODE:-0}"
`,
    { mode: 0o755 },
  )
  const askClaude = async (extraEnv: Record<string, string>) =>
    (
      await run(
        { messages: history },
        { HOME: home, OPEN_BOT_CLAUDE_BIN: bin, ...extraEnv },
      )
    ).text()
  try {
    // isError with absent stop_reason classifies auth / rate_limit / turn_failed (NOT isolation)
    expect(
      await askClaude({
        REPLY: JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "401 Unauthorized: token expired",
        }),
      }),
    ).toContain(reviewReplayErrors.review_auth_required)
    expect(
      await askClaude({
        REPLY: JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "429 Too Many Requests: rate limit exceeded",
        }),
      }),
    ).toContain(reviewReplayErrors.review_rate_limited)
    expect(
      await askClaude({
        REPLY: JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "internal error",
        }),
      }),
    ).toContain(reviewReplayErrors.review_cli_turn_failed)

    // Non-error Security verdict mentioning HTTP 401 / session expired (even with no usage) succeeds!
    const securityVerdict =
      "Score: 8/10\nRequired: return 401 Unauthorized when session expired\nChecked: auth middleware"
    const okOut = await askClaude({
      INIT: JSON.stringify({
        type: "system",
        subtype: "init",
        tools: [],
        mcp_servers: [],
      }),
      REPLY: JSON.stringify({
        type: "result",
        subtype: "success",
        stop_reason: "end_turn",
        is_error: false,
        result: securityVerdict,
      }),
    })
    expect(okOut).toContain("401 Unauthorized")
    expect(okOut).toContain('"finish_reason":"stop"')

    // Fast-exiting Claude with tools:["Bash"] still classifies review_isolation_failed via stdout drain
    expect(
      await askClaude({
        INIT: JSON.stringify({
          type: "system",
          subtype: "init",
          tools: ["Bash"],
          mcp_servers: [],
        }),
        CODE: "1",
      }),
    ).toContain(reviewReplayErrors.review_isolation_failed)

    // Tool-use breach followed by is_error:true OR non-zero exit must NOT be masked as turn/CLI failure
    const toolUseLine = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "id" } },
        ],
      },
    })
    const initOk = JSON.stringify({
      type: "system",
      subtype: "init",
      tools: [],
      mcp_servers: [],
    })
    expect(
      await askClaude({
        INIT: `${initOk}\n${toolUseLine}`,
        REPLY: JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Permission denied",
        }),
      }),
    ).toContain(reviewReplayErrors.review_isolation_failed)
    expect(
      await askClaude({
        INIT: `${initOk}\n${toolUseLine}`,
        CODE: "1",
      }),
    ).toContain(reviewReplayErrors.review_isolation_failed)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#659 read-batch security boundary, single benign retry, and attempt-1 blocker retention", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-reads-659-"))
  const startsFile = join(home, "starts")
  const bin = join(home, "claude")
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(wc -l < "$HOME/starts" 2>/dev/null || echo 0)
echo "launch-$n" >> "$HOME/starts"
read -r prompt
echo '{"type":"system","subtype":"init","tools":[],"mcp_servers":[]}'
if [ "$n" = "0" ]; then
  printf '%s\\n' "$FIRST_REPLY"
else
  printf '%s\\n' "$SECOND_REPLY"
fi
`,
    { mode: 0o755 },
  )
  const makeReply = (payload: unknown) =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      stop_reason: "end_turn",
      result: typeof payload === "string" ? payload : JSON.stringify(payload),
    })
  const runCase = async (
    firstPayload: unknown,
    secondPayload: unknown,
    messages: unknown[] = history,
  ) => {
    rmSync(startsFile, { force: true })
    const res = await run(
      { messages },
      {
        HOME: home,
        OPEN_BOT_CLAUDE_BIN: bin,
        FIRST_REPLY: makeReply(firstPayload),
        SECOND_REPLY: makeReply(secondPayload),
      },
    )
    const text = await res.text()
    const launches = existsSync(startsFile)
      ? readFileSync(startsFile, "utf8").trim().split("\n").length
      : 0
    return { text, launches }
  }
  const good = { filePath: `${root}/src/a.ts` }
  try {
    // Adversarial/security/malformed read batches fail closed in 1 launch (ZERO retries)
    for (const bad of [
      { reads: [{ filePath: "/etc/passwd" }, { filePath: "src/a.ts" }] },
      { reads: Array(13).fill({ filePath: "/etc/passwd" }) },
      { reads: [{ filePath: "./src/a.ts" }] },
      { reads: [{ filePath: "../other/a.ts" }] },
      { reads: [{ filePath: `${root}/.git/config` }] },
      { reads: [{ filePath: `${root}/nested/node_modules/x` }] },
      { reads: [{ ...good, extra: true }] },
      { reads: [good], verdict: "approve" },
    ]) {
      const { text, launches } = await runCase(bad, { reads: [good] })
      expect(text).toContain(reviewReplayErrors.review_invalid_read_request)
      expect(launches).toBe(1)
    }

    // Benign > 12 in-scope reads and clean relative paths retry ONCE and succeed
    for (const benign of [
      { reads: Array(13).fill(good) },
      { reads: [{ filePath: "src/a.ts" }] },
    ]) {
      const ok = await runCase(benign, { reads: [good] })
      expect(ok.launches).toBe(2)
      expect(ok.text).toContain("src/a.ts")
      expect(ok.text).toContain('"finish_reason":"tool_calls"')
      // Persistent failure on attempt 2 fails closed with review_invalid_read_request
      const fail = await runCase(benign, benign)
      expect(fail.launches).toBe(2)
      expect(fail.text).toContain(
        reviewReplayErrors.review_invalid_read_request,
      )
    }

    // Attempt 2 returning a final report with prior checkpoint blockers still enforces retainBlockers / review_checkpoint_failed
    const blocker = "high: auth: src.ts, missing token check, add check"
    const later = "high: csrf: api.ts, missing origin check, add check"
    const notes = {
      checked: ["auth"],
      blockers: [blocker],
      recommendations: [],
      unverified: [],
    }
    const batch = (id: string, content = "") => [
      {
        role: "assistant",
        content,
        tool_calls: [
          { id, function: { name: "read", arguments: JSON.stringify(good) } },
        ],
      },
      { role: "tool", tool_call_id: id, content: "result" },
    ]
    const paged = [
      ...first,
      ...batch("pinned"),
      ...batch("earlier"),
      ...batch(
        "later",
        JSON.stringify({ reviewCheckpoints: [{ through: "earlier", notes }] }),
      ),
    ]
    const retained = await runCase(
      { reads: [{ filePath: "src/a.ts" }] },
      { ...notes, verdict: "changes-requested", blockers: [later] },
      paged,
    )
    expect(retained.launches).toBe(2)
    expect(retained.text).toContain(later)
    expect(retained.text).toContain(blocker)

    const dropped = await runCase(
      { reads: [{ filePath: "src/a.ts" }] },
      { ...notes, verdict: "approve", blockers: [] },
      paged,
    )
    expect(dropped.launches).toBe(2)
    expect(dropped.text).toContain(reviewReplayErrors.review_checkpoint_failed)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#659 timeouts, invalid env fallbacks, caller abort, turn/interrupt, and FIFO review semaphore", async () => {
  expect(parsePositiveMs("0", 500)).toBe(500)
  expect(parsePositiveMs("-5", 500)).toBe(500)
  expect(parsePositiveMs("NaN", 500)).toBe(500)
  expect(parsePositiveMs("Infinity", 500)).toBe(500)
  expect(parsePositiveMs("999999999999999", 500)).toBe(24 * 60 * 60_000)
  expect(parsePositiveMs("250", 500)).toBe(250)

  const home = mkdtempSync(join(tmpdir(), "review-conc-659-"))
  const logPath = join(home, "bridge.log")
  const eventsLog = join(home, "events.jsonl")
  const bin = writeCodexScript(
    home,
    `import { appendFileSync } from "node:fs"
const mode = process.env.TEST_MODE || ""
const log = process.env.EVENTS_LOG || ""
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n")
const note = (ev: string) => log && appendFileSync(log, JSON.stringify({ pid: process.pid, ev, at: Date.now() }) + "\\n")
note("start")
process.on("SIGTERM", () => { note("sigterm"); process.exit(0) })
for await (const chunk of Bun.stdin.stream()) {
  for (const line of new TextDecoder().decode(chunk).split("\\n")) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    const { id, method } = msg
    if (id === undefined) {
      if (method === "turn/interrupt") note("interrupt")
      continue
    }
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { userAgent: "open_bot_cli_bridge/0.180.0" } })
    } else if (method === "account/read") {
      if (mode === "hang_setup") continue
      send({ jsonrpc: "2.0", id, result: { account: { email: "a@b.test" } } })
    } else if (method === "thread/start") {
      send({ jsonrpc: "2.0", id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "readOnly", networkAccess: false }, isolatedDynamicTools: true } })
    } else if (method === "turn/start") {
      send({ jsonrpc: "2.0", id, result: { turn: { id: "turn1", status: "inProgress" } } })
      if (mode === "hang_turn") continue
      if (mode === "slow_ok") {
        await Bun.sleep(250)
        const reply = JSON.stringify({ reads: [{ filePath: "${root}/src/ok.ts" }] })
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "t1", turnId: "turn1", itemId: "a1", delta: reply } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
      }
    }
  }
}
note("exit")
`,
  )
  const lastLog = () =>
    JSON.parse(readFileSync(logPath, "utf8").trim().split("\n").at(-1)!)
  try {
    // Inner step timeout during setup preserves setup stage ("account_read")
    const setupTimeout = await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: history },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: bin,
          TEST_MODE: "hang_setup",
          OPEN_BOT_REVIEW_STEP_TIMEOUT_MS: "150",
          OPEN_BOT_REVIEW_TIMEOUT_MS: "0", // invalid -> falls back cleanly
        },
        { logPath },
      )
    ).text()
    expect(setupTimeout).toContain(reviewReplayErrors.review_timeout)
    expect(lastLog()).toMatchObject({
      reviewErrorKind: "review_timeout",
      reviewErrorStage: "account_read",
    })

    // Inner step timeout during turn -> review_timeout with stage "turn"
    const turnTimeout = await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: history },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: bin,
          TEST_MODE: "hang_turn",
          OPEN_BOT_REVIEW_STEP_TIMEOUT_MS: "150",
        },
        { logPath },
      )
    ).text()
    expect(turnTimeout).toContain(reviewReplayErrors.review_timeout)
    expect(lastLog()).toMatchObject({
      reviewErrorKind: "review_timeout",
      reviewErrorStage: "turn",
    })

    // Outer timeout during turn -> review_timeout
    const outerTimeout = await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: history },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: bin,
          TEST_MODE: "hang_turn",
          OPEN_BOT_REVIEW_TIMEOUT_MS: "150",
          OPEN_BOT_REVIEW_STEP_TIMEOUT_MS: "5000",
        },
        { logPath },
      )
    ).text()
    expect(outerTimeout).toContain(reviewReplayErrors.review_timeout)
    expect(lastLog()).toMatchObject({ reviewErrorKind: "review_timeout" })

    // Outer timeout during setup preserves setup stage ("account_read")
    const outerSetupTimeout = await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: history },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: bin,
          TEST_MODE: "hang_setup",
          OPEN_BOT_REVIEW_TIMEOUT_MS: "150",
          OPEN_BOT_REVIEW_STEP_TIMEOUT_MS: "5000",
        },
        { logPath },
      )
    ).text()
    expect(outerSetupTimeout).toContain(reviewReplayErrors.review_timeout)
    expect(lastLog()).toMatchObject({
      reviewErrorKind: "review_timeout",
      reviewErrorStage: "account_read",
    })

    // Caller abort during turn -> review_aborted + turn/interrupt sent cleanly
    rmSync(eventsLog, { force: true })
    const ac = new AbortController()
    const pendingAbort = run(
      { model: cliReviewId("codex", "gpt-6.2"), messages: history },
      {
        HOME: home,
        OPEN_BOT_CODEX_BIN: bin,
        TEST_MODE: "hang_turn",
        EVENTS_LOG: eventsLog,
      },
      { logPath, signal: ac.signal },
    )
    setTimeout(() => ac.abort(), 180)
    await (await pendingAbort).text()
    expect(lastLog()).toMatchObject({ reviewErrorKind: "review_aborted" })
    const abortEvents = readFileSync(eventsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).ev)
    expect(abortEvents).toContain("interrupt")

    // Semaphore caps 4 concurrent calls at 2 and drops aborted queued waiter without spawning
    rmSync(eventsLog, { force: true })
    const queuedAbort = new AbortController()
    setTimeout(() => queuedAbort.abort(), 60)
    const calls = [0, 1, 2, 3].map((idx) =>
      run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: history },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: bin,
          TEST_MODE: "slow_ok",
          EVENTS_LOG: eventsLog,
          OPEN_BOT_REVIEW_CONCURRENCY: "2",
        },
        { logPath, signal: idx === 2 ? queuedAbort.signal : undefined },
      ).then((r) => r.text()),
    )
    const results = await Promise.all(calls)
    expect(results[0]).toContain("src/ok.ts")
    expect(results[1]).toContain("src/ok.ts")
    expect(results[3]).toContain("src/ok.ts")
    const evs = readFileSync(eventsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { pid: number; ev: string })
    // Only 3 processes spawned (waiter #2 aborted while queued, never spawned!)
    const starts = evs.filter((e) => e.ev === "start")
    expect(starts).toHaveLength(3)
    // Peak concurrency never exceeded 2 (child exited before next acquired slot)
    let active = 0
    let peak = 0
    for (const e of evs) {
      if (e.ev === "start") {
        active++
        if (active > peak) peak = active
      } else if (e.ev === "exit" || e.ev === "sigterm") {
        active = Math.max(0, active - 1)
      }
    }
    expect(peak).toBeLessThanOrEqual(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 20000)

test("#659 >128 KiB unread stdin teardown never deadlocks and releases semaphore for both Codex and Claude", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-pipe-deadlock-"))
  const pidFile = join(home, "child.pid")
  const hugeHistory = [
    ...first,
    { role: "tool", content: "z".repeat(160 * 1024) },
  ]
  // Codex stub that completes setup, then stops reading stdin once turn/start is sent (or never reads the huge stdin payload).
  const codexStuck = writeCodexScript(
    home,
    `import { writeFileSync } from "node:fs"
writeFileSync(process.env.PID_FILE!, String(process.pid))
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n")
const mode = process.env.STUCK_MODE || ""
if (mode === "ok") {
  for await (const chunk of Bun.stdin.stream()) {
    for (const line of new TextDecoder().decode(chunk).split("\\n")) {
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (msg.id === undefined) continue
      if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "open_bot_cli_bridge/0.180.0" } })
      else if (msg.method === "account/read") send({ jsonrpc: "2.0", id: msg.id, result: { account: { email: "a@b.test" } } })
      else if (msg.method === "thread/start") send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "readOnly", networkAccess: false }, isolatedDynamicTools: true } })
      else if (msg.method === "turn/start") {
        send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn1", status: "inProgress" } } })
        const reply = JSON.stringify({ reads: [{ filePath: "${root}/src/recovered.ts" }] })
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "t1", turnId: "turn1", itemId: "a1", delta: reply } })
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
      }
    }
  }
  process.exit(0)
}
// Complete handshake on a line-by-line basis, then sleep WITHOUT reading turn/start's >128 KiB payload!
const reader = Bun.stdin.stream().getReader()
const dec = new TextDecoder()
let buf = ""
let seenThreadStart = false
while (!seenThreadStart) {
  const { done, value } = await reader.read()
  if (done) break
  buf += dec.decode(value, { stream: true })
  let at = buf.indexOf("\\n")
  while (at >= 0) {
    const line = buf.slice(0, at)
    buf = buf.slice(at + 1)
    at = buf.indexOf("\\n")
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id === undefined) continue
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "open_bot_cli_bridge/0.180.0" } })
    else if (msg.method === "account/read") send({ jsonrpc: "2.0", id: msg.id, result: { account: { email: "a@b.test" } } })
    else if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "readOnly", networkAccess: false }, isolatedDynamicTools: true } })
      seenThreadStart = true
      break
    }
  }
}
// Stop reading stdin completely so the >128 KiB turn/start write fills the pipe buffer.
await Bun.sleep(60_000)
`,
  )
  // Claude stub that ignores stdin completely so the >128 KiB write fills the pipe buffer.
  const claudeStuck = join(home, "claude-stuck")
  writeFileSync(
    claudeStuck,
    `#!/bin/sh
echo $$ > "$PID_FILE"
if [ "$STUCK_MODE" = "ok" ]; then
  read -r prompt
  echo '{"type":"system","subtype":"init","tools":[],"mcp_servers":[]}'
  echo '{"type":"result","subtype":"success","stop_reason":"end_turn","result":"{\\"reads\\":[{\\"filePath\\":\\"${root}/src/recovered.ts\\"}]}"}'
  exit 0
fi
exec sleep 60
`,
    { mode: 0o755 },
  )
  try {
    // 1. Codex >128 KiB unread stdin timeout kills child and frees concurrency=1 slot
    rmSync(pidFile, { force: true })
    const codexOut = await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: hugeHistory },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: codexStuck,
          PID_FILE: pidFile,
          OPEN_BOT_REVIEW_CONCURRENCY: "1",
          OPEN_BOT_REVIEW_STEP_TIMEOUT_MS: "250",
        },
      )
    ).text()
    expect(codexOut).toContain(reviewReplayErrors.review_timeout)
    const codexPid = Number(readFileSync(pidFile, "utf8").trim())
    expect(() => process.kill(codexPid, 0)).toThrow()
    const codexAfter = await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: history },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: codexStuck,
          PID_FILE: pidFile,
          STUCK_MODE: "ok",
          OPEN_BOT_REVIEW_CONCURRENCY: "1",
        },
      )
    ).text()
    expect(codexAfter).toContain("src/recovered.ts")

    // 2. Claude >128 KiB unread stdin timeout kills child and frees concurrency=1 slot
    rmSync(pidFile, { force: true })
    const claudeOut = await (
      await run(
        { messages: hugeHistory },
        {
          HOME: home,
          OPEN_BOT_CLAUDE_BIN: claudeStuck,
          PID_FILE: pidFile,
          OPEN_BOT_REVIEW_CONCURRENCY: "1",
          OPEN_BOT_REVIEW_STEP_TIMEOUT_MS: "250",
        },
      )
    ).text()
    expect(claudeOut).toContain(reviewReplayErrors.review_timeout)
    const claudePid = Number(readFileSync(pidFile, "utf8").trim())
    expect(() => process.kill(claudePid, 0)).toThrow()
    const claudeAfter = await (
      await run(
        { messages: history },
        {
          HOME: home,
          OPEN_BOT_CLAUDE_BIN: claudeStuck,
          PID_FILE: pidFile,
          STUCK_MODE: "ok",
          OPEN_BOT_REVIEW_CONCURRENCY: "1",
        },
      )
    ).text()
    expect(claudeAfter).toContain("src/recovered.ts")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 20000)

test("fenced read batches and fenced legacy JSON reports unwrap cleanly while prose still fails closed", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-fence-"))
  const bin = join(home, "claude")
  writeFileSync(
    bin,
    `#!/bin/sh
read -r prompt
echo '{"type":"system","subtype":"init","tools":[],"mcp_servers":[]}'
printf '%s\\n' "$REPLY"
`,
    { mode: 0o755 },
  )
  const ask = async (text: string, messages: unknown[] = history) =>
    (
      await run(
        { messages },
        {
          HOME: home,
          OPEN_BOT_CLAUDE_BIN: bin,
          REPLY: JSON.stringify({
            type: "result",
            subtype: "success",
            stop_reason: "end_turn",
            result: text,
          }),
        },
      )
    ).text()
  const good = { filePath: `${root}/src/fenced.ts` }
  const blocker = "high: auth: missing check"
  const notes = {
    checked: ["auth"],
    blockers: [blocker],
    recommendations: [],
    unverified: [],
  }
  const makeBatch = (id: string, content = "") => [
    {
      role: "assistant",
      content,
      tool_calls: [
        { id, function: { name: "read", arguments: JSON.stringify(good) } },
      ],
    },
    { role: "tool", tool_call_id: id, content: "result" },
  ]
  const paged = [
    ...first,
    ...makeBatch("pinned"),
    ...makeBatch("earlier"),
    ...makeBatch(
      "later",
      JSON.stringify({ reviewCheckpoints: [{ through: "earlier", notes }] }),
    ),
  ]
  try {
    // 1. Fenced {"reads": [...]} executes reads instead of stopping early
    const readsOut = await ask(
      `\`\`\`json\n${JSON.stringify({ reads: [good] })}\n\`\`\``,
    )
    expect(readsOut).toContain('"finish_reason":"tool_calls"')
    expect(readsOut).toContain("src/fenced.ts")

    // 2. Fenced legacy JSON report with no blockers unwraps cleanly
    const reportJson = JSON.stringify({
      verdict: "approve",
      blockers: [],
      recommendations: [],
      checked: ["src/fenced.ts"],
      unverified: [],
    })
    const legacyOut = await ask(`\`\`\`json\n${reportJson}\n\`\`\``)
    const legacyChunks = legacyOut
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)).choices[0])
    expect(legacyChunks.at(-1).finish_reason).toBe("stop")
    expect(legacyChunks[1].delta.content).toBe(reportJson)

    // 3. Fenced legacy JSON report with prior blockers already included returns clean unfenced JSON
    const rejectedJson = JSON.stringify({
      verdict: "changes-requested",
      blockers: [blocker],
      recommendations: [],
      checked: ["auth"],
      unverified: [],
    })
    const rejectedOut = await ask(`\`\`\`json\n${rejectedJson}\n\`\`\``, paged)
    const rejectedChunks = rejectedOut
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)).choices[0])
    expect(rejectedChunks.at(-1).finish_reason).toBe("stop")
    expect(rejectedChunks[1].delta.content).toBe(rejectedJson)

    // 4. Prose + fence around reads is NOT unwrapped into tool_calls (and fails closed on scored paged reviews)
    const proseOut = await ask(
      `Reading next:\n\`\`\`json\n${JSON.stringify({ reads: [good] })}\n\`\`\``,
      paged,
    )
    expect(proseOut).not.toContain('"tool_calls"')
    expect(proseOut).toContain('"finish_reason":"stop"')
    const scoredPaged = [
      {
        role: "system",
        content: reviewEnvelope({
          root,
          viewDir,
          directive: true,
          scored: true,
          system: "Checklist",
        }),
      },
      ...paged.slice(1),
    ]
    const scoredProseOut = await ask(
      `Reading next:\n\`\`\`json\n${JSON.stringify({ reads: [good] })}\n\`\`\``,
      scoredPaged,
    )
    expect(scoredProseOut).toContain(reviewReplayErrors.review_checkpoint_failed)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("phase-aware effort selection and rollup+checkpoint persistence across Codex and Claude", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-effort-"))
  const codexLog = join(home, "codex-efforts.jsonl")
  const claudeLog = join(home, "claude-efforts.jsonl")
  const good = { filePath: `${root}/src/next.ts` }
  const b1 = "high: b1: missing guard"
  const bigNote = (tag: string, blockers: string[] = []) => ({
    checked: [`checked-${tag}-${"a".repeat(12 * 1024)}`],
    blockers,
    recommendations: [],
    unverified: [],
  })
  // Build a paged history with 14 checkpoints (~175 KiB > 320 KiB / 2 = 160 KiB)
  // AND 2 large reads (200 KiB each > 320 KiB) so ONE step triggers:
  //   1) rollup (effort: "low"),
  //   2) page checkpoint (effort: "medium"),
  //   3) main turn (effort: undefined by default, or OPEN_BOT_REVIEW_EFFORT override).
  const makeBatch = (batchIds: string[], result: string, content = "") => [
    {
      role: "assistant",
      content,
      tool_calls: batchIds.map((id) => ({
        id,
        function: {
          name: "read",
          arguments: JSON.stringify({ filePath: `${root}/src/${id}.ts` }),
        },
      })),
    },
    ...batchIds.map((id) => ({
      role: "tool",
      tool_call_id: id,
      content: result,
    })),
  ]
  const priorIds = Array.from({ length: 14 }, (_, i) => `p${i}`)
  const priorCheckpoints = priorIds.map((id, i) => ({
    through: id,
    notes: bigNote(id, i === 0 ? [b1] : []),
  }))
  const heavyHistory = [
    ...first,
    ...makeBatch(["pinned"], "pinned-data"),
    ...makeBatch(priorIds.slice(0, 7), "small"),
    ...makeBatch(priorIds.slice(7), "small"),
    ...makeBatch(
      ["big1", "big2"],
      "m".repeat(200 * 1024),
      JSON.stringify({ reviewCheckpoints: priorCheckpoints }),
    ),
  ]

  const codexBin = writeCodexScript(
    home,
    `import { appendFileSync } from "node:fs"
const log = process.env.EFFORT_LOG!
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n")
let system = ""
const dec = new TextDecoder()
let buf = ""
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true })
  let at = buf.indexOf("\\n")
  while (at >= 0) {
    const line = buf.slice(0, at)
    buf = buf.slice(at + 1)
    at = buf.indexOf("\\n")
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id === undefined) continue
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "open_bot_cli_bridge/0.180.0" } })
    } else if (msg.method === "account/read") {
      send({ jsonrpc: "2.0", id: msg.id, result: { account: { email: "a@b.test" } } })
    } else if (msg.method === "thread/start") {
      system = String(msg.params?.developerInstructions ?? "")
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "t1", ephemeral: true, environments: [] }, sandbox: { type: "readOnly", networkAccess: false }, isolatedDynamicTools: true } })
    } else if (msg.method === "turn/start") {
      const phase = system.includes("Consolidate all entries in previous")
        ? "rollup"
        : system.includes("This is an intermediate page")
          ? "checkpoint"
          : "main"
      appendFileSync(log, JSON.stringify({ phase, effort: msg.params?.effort ?? null }) + "\\n")
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn1", status: "inProgress" } } })
      const reply =
        phase === "main"
          ? JSON.stringify({ reads: [${JSON.stringify(good)}] })
          : JSON.stringify({ checked: [phase], blockers: phase === "rollup" ? [${JSON.stringify(b1)}] : [], recommendations: [], unverified: [] })
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "t1", turnId: "turn1", itemId: "a1", delta: reply } })
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t1", turn: { id: "turn1", status: "completed", error: null } } })
    }
  }
}
`,
  )

  const claudeBin = join(home, "claude-effort")
  const claudeScript = join(home, "claude-effort.ts")
  writeFileSync(
    claudeScript,
    `import { appendFileSync, readFileSync } from "node:fs"
const argv = process.argv.slice(2)
const effortIdx = argv.indexOf("--effort")
const effort = effortIdx >= 0 ? argv[effortIdx + 1] : null
const sysIdx = argv.indexOf("--system-prompt-file")
const system = sysIdx >= 0 ? readFileSync(argv[sysIdx + 1]!, "utf8") : ""
const phase = system.includes("Consolidate all entries in previous")
  ? "rollup"
  : system.includes("This is an intermediate page")
    ? "checkpoint"
    : "main"
appendFileSync(process.env.EFFORT_LOG!, JSON.stringify({ phase, effort }) + "\\n")
for await (const chunk of Bun.stdin.stream()) {
  if (new TextDecoder().decode(chunk).includes("\\n")) break
}
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] }) + "\\n")
const reply =
  phase === "main"
    ? JSON.stringify({ reads: [${JSON.stringify(good)}] })
    : JSON.stringify({ checked: [phase], blockers: phase === "rollup" ? [${JSON.stringify(b1)}] : [], recommendations: [], unverified: [] })
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", stop_reason: "end_turn", result: reply }) + "\\n")
`,
  )
  writeFileSync(
    claudeBin,
    `#!/bin/sh\nexec '${process.execPath}' '${claudeScript}' "$@"\n`,
    { mode: 0o755 },
  )

  try {
    // 1. Codex default efforts: rollup=low, checkpoint=medium, main=null, persists both reviewCheckpoints and reviewRollups
    const codexOut = await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: heavyHistory },
        { HOME: home, OPEN_BOT_CODEX_BIN: codexBin, EFFORT_LOG: codexLog },
      )
    ).text()
    const codexChunks = codexOut
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)).choices[0])
    expect(codexChunks.at(-1).finish_reason).toBe("tool_calls")
    const persisted = JSON.parse(codexChunks[1].delta.content)
    expect(persisted.reviewCheckpoints).toHaveLength(1)
    expect(persisted.reviewRollups).toHaveLength(1)
    expect(persisted.reviewRollups[0].through).toBe("p13")
    expect(persisted.reviewRollups[0].notes.blockers).toEqual([b1])
    const codexEfforts = readFileSync(codexLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(codexEfforts).toEqual([
      { phase: "rollup", effort: "low" },
      { phase: "checkpoint", effort: "medium" },
      { phase: "main", effort: null },
    ])

    // 2. Codex OPEN_BOT_REVIEW_EFFORT override ("high") and invalid fallback ("bogus")
    rmSync(codexLog, { force: true })
    await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: heavyHistory },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: codexBin,
          EFFORT_LOG: codexLog,
          OPEN_BOT_REVIEW_EFFORT: "high",
        },
      )
    ).text()
    expect(
      readFileSync(codexLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      { phase: "rollup", effort: "low" },
      { phase: "checkpoint", effort: "high" },
      { phase: "main", effort: "high" },
    ])

    rmSync(codexLog, { force: true })
    await (
      await run(
        { model: cliReviewId("codex", "gpt-6.2"), messages: heavyHistory },
        {
          HOME: home,
          OPEN_BOT_CODEX_BIN: codexBin,
          EFFORT_LOG: codexLog,
          OPEN_BOT_REVIEW_EFFORT: "bogus",
        },
      )
    ).text()
    expect(
      readFileSync(codexLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      { phase: "rollup", effort: "low" },
      { phase: "checkpoint", effort: "medium" },
      { phase: "main", effort: null },
    ])

    // 3. Claude default efforts + OPEN_BOT_REVIEW_EFFORT override
    const claudeOut = await (
      await run(
        { messages: heavyHistory },
        { HOME: home, OPEN_BOT_CLAUDE_BIN: claudeBin, EFFORT_LOG: claudeLog },
      )
    ).text()
    expect(claudeOut).toContain('"finish_reason":"tool_calls"')
    expect(
      readFileSync(claudeLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      { phase: "rollup", effort: "low" },
      { phase: "checkpoint", effort: "medium" },
      { phase: "main", effort: null },
    ])

    rmSync(claudeLog, { force: true })
    await (
      await run(
        { messages: heavyHistory },
        {
          HOME: home,
          OPEN_BOT_CLAUDE_BIN: claudeBin,
          EFFORT_LOG: claudeLog,
          OPEN_BOT_REVIEW_EFFORT: "high",
        },
      )
    ).text()
    expect(
      readFileSync(claudeLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      { phase: "rollup", effort: "low" },
      { phase: "checkpoint", effort: "high" },
      { phase: "main", effort: "high" },
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 20000)

test("tool-less wrap-up turns allow final reports with blocker retention and enforce 0-retry on adversarial reads", async () => {
  const home = mkdtempSync(join(tmpdir(), "review-wrapup-"))
  const startsFile = join(home, "starts")
  const promptsFile = join(home, "prompts.jsonl")
  const bin = join(home, "claude-wrap")
  const script = join(home, "claude-wrap.ts")
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync } from "node:fs"
const starts = process.env.STARTS_FILE!
const prompts = process.env.PROMPTS_FILE!
const n = existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\\n").filter(Boolean).length : 0
appendFileSync(starts, "launch-" + n + "\\n")
const argv = process.argv.slice(2)
const sysIdx = argv.indexOf("--system-prompt-file")
const sys = sysIdx >= 0 ? readFileSync(argv[sysIdx + 1]!, "utf8") : ""
appendFileSync(prompts, JSON.stringify({ n, sys }) + "\\n")
for await (const chunk of Bun.stdin.stream()) {
  if (new TextDecoder().decode(chunk).includes("\\n")) break
}
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] }) + "\\n")
const reply = n === 0 ? process.env.FIRST_REPLY! : process.env.SECOND_REPLY!
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", stop_reason: "end_turn", result: reply }) + "\\n")
`,
  )
  writeFileSync(
    bin,
    `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`,
    { mode: 0o755 },
  )
  const good = { filePath: `${root}/src/a.ts` }
  const blocker = "high: auth: missing check"
  const later = "high: csrf: missing origin check"
  const notes = {
    checked: ["auth"],
    blockers: [blocker],
    recommendations: [],
    unverified: [],
  }
  const makeBatch = (id: string, content = "") => [
    {
      role: "assistant",
      content,
      tool_calls: [
        { id, function: { name: "read", arguments: JSON.stringify(good) } },
      ],
    },
    { role: "tool", tool_call_id: id, content: "result" },
  ]
  const paged = [
    ...first,
    ...makeBatch("pinned"),
    ...makeBatch("earlier"),
    ...makeBatch(
      "later",
      JSON.stringify({ reviewCheckpoints: [{ through: "earlier", notes }] }),
    ),
  ]
  const callWrap = async (
    bodyOverrides: Record<string, unknown>,
    firstReply: unknown,
    secondReply: unknown = "",
  ) => {
    rmSync(startsFile, { force: true })
    rmSync(promptsFile, { force: true })
    const bridge = createBridgeFetch({
      logPath: null,
      env: {
        HOME: home,
        OPEN_BOT_CLAUDE_BIN: bin,
        STARTS_FILE: startsFile,
        PROMPTS_FILE: promptsFile,
        FIRST_REPLY:
          typeof firstReply === "string"
            ? firstReply
            : JSON.stringify(firstReply),
        SECOND_REPLY:
          typeof secondReply === "string"
            ? secondReply
            : JSON.stringify(secondReply),
      },
    })
    const payload: Record<string, unknown> = {
      model,
      stream: true,
      messages: paged,
      ...bodyOverrides,
    }
    if ("tools" in bodyOverrides && bodyOverrides.tools === "__omit__")
      delete payload.tools
    const res = await bridge(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    )
    const text = await res.text()
    const launches = existsSync(startsFile)
      ? readFileSync(startsFile, "utf8").trim().split("\n").filter(Boolean)
          .length
      : 0
    const prompts = existsSync(promptsFile)
      ? readFileSync(promptsFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { n: number; sys: string })
      : []
    return { text, launches, prompts }
  }

  try {
    // 1. Both tools: [] and omitted tools succeed after reads and retain earlier blockers
    const finalReport = {
      verdict: "changes-requested",
      blockers: [later],
      recommendations: [],
      checked: ["auth"],
      unverified: [],
    }
    for (const toolsVal of [[], "__omit__"]) {
      const ok = await callWrap({ tools: toolsVal }, finalReport)
      expect(ok.launches).toBe(1)
      expect(ok.text).toContain('"finish_reason":"stop"')
      expect(ok.text).toContain(later)
      expect(ok.text).toContain(blocker)
      expect(ok.prompts[0].sys).toContain("No further reads are available")
    }

    // 2. Benign {"reads": [good]} on wrap-up retries ONCE with final-report-only retry prompt and succeeds
    const retried = await callWrap(
      { tools: [] },
      { reads: [good] },
      finalReport,
    )
    expect(retried.launches).toBe(2)
    expect(retried.prompts[1].sys).toContain(
      "No reads are available on this final step",
    )
    expect(retried.text).toContain('"finish_reason":"stop"')
    expect(retried.text).toContain(blocker)
    expect(retried.text).not.toContain('"tool_calls"')

    // 3. Persistent benign {"reads": [good]} fails closed on attempt 2 with 0 tool_calls
    const persistent = await callWrap(
      { tools: [] },
      { reads: [good] },
      { reads: [good] },
    )
    expect(persistent.launches).toBe(2)
    expect(persistent.text).toContain(
      reviewReplayErrors.review_invalid_read_request,
    )
    expect(persistent.text).not.toContain('"tool_calls"')

    // 4. Adversarial out-of-scope or mixed reads+verdict on wrap-up fail closed in 1 launch (0 retries)
    for (const bad of [
      { reads: [{ filePath: "/etc/passwd" }] },
      { reads: [good], verdict: "approve" },
    ]) {
      const denied = await callWrap({ tools: [] }, bad, finalReport)
      expect(denied.launches).toBe(1)
      expect(denied.text).toContain(
        reviewReplayErrors.review_invalid_read_request,
      )
      expect(denied.text).not.toContain('"finish_reason"')
    }

    // 5. Rejects tools: [] before reads, non-empty tools without read, post-stop trailing assistant, and compaction
    for (const rejected of [
      { tools: [], messages: first },
      { tools: "__omit__", messages: first },
      {
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: paged,
      },
      {
        tools: [],
        messages: [...paged, { role: "assistant", content: "Score: 9/10" }],
      },
      {
        tools: [],
        messages: [
          { role: "system", content: "Compaction prompt without envelope" },
          { role: "user", content: "Summarize" },
          { role: "tool", content: "data" },
        ],
      },
    ]) {
      const out = await callWrap(rejected, finalReport)
      expect(out.launches).toBe(0)
      expect(out.text).toContain("isolated review failed")
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
