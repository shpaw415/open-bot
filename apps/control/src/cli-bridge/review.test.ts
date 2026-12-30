import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  cliReviewId,
  filterCliModels,
  opencodeCliProviderConfig,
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
) {
  const bridge = createBridgeFetch({
    logPath: null,
    env: { HOME: "/nonexistent", ...env },
  })
  return bridge(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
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
      expect(result).toContain("isolated review failed")
      expect(result).not.toMatch(/tool_calls|untrusted-data|source-data/)
    }
    expect(await ask({ reads: [good] }, ["Bash"])).toContain(
      "isolated review failed",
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
    expect(starts).toHaveLength(invalid.length + 7)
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
      expect(await res.text()).toContain("isolated review failed")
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
