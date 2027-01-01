// The session transports (harness.ts) through the real bridge, against
// the protocol stub in harness-stub.ts. What is asserted is the
// contract with each harness: one process per conversation, one new
// turn on a continued session, the sign-in and failure answers, and the
// fallback to the headless run when the session never answers.

import { beforeEach, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  discoverHarnessModels,
  openTestSession,
  readHarnessModelsCache,
  rememberedHarnessModels,
} from "./harness"
import { createBridgeFetch, refusalNote, refusalReply } from "./server"
import { CRON_FINAL_REPLY } from "./providers"
import type { OpenedSession } from "./session"

const dir = mkdtempSync(join(tmpdir(), "ob-harness-"))
const home = join(dir, "home")
mkdirSync(home, { recursive: true })
const stub = join(import.meta.dir, "harness-stub.ts")
const capture = join(dir, "capture.jsonl")

function stubBin(kind: string) {
  const path = join(dir, `${kind}-stub`)
  writeFileSync(path, `#!/bin/sh\nexec bun '${stub}' ${kind} "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

type Row = {
  kind: string
  pid: number
  sessionId?: string
  argv?: string[]
  prompt?: string
  system?: string
  sessionStart?: Record<string, unknown>
  threadStart?: Record<string, unknown>
  turnStart?: Record<string, unknown>
}

const launches = (kind?: string): Row[] =>
  readFileSync(capture, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row)
    .filter((row) => !kind || row.kind === kind)

const env = {
  ...process.env,
  HOME: home,
  STUB_CAPTURE: capture,
  OPEN_BOT_OPENCODE_CONFIG: join(dir, "missing-opencode.json"),
  OPEN_BOT_CLAUDE_BIN: stubBin("claude"),
  OPEN_BOT_MUSE_BIN: stubBin("muse"),
  OPEN_BOT_CODEX_BIN: stubBin("codex"),
}
delete (env as Record<string, string | undefined>).OPEN_BOT_CLI_TRANSPORT

async function completions(extra: Record<string, string> = {}) {
  const bridge = createBridgeFetch({
    workspace: dir,
    env: { ...env, ...extra },
    logPath: null,
  })
  return async (body: Record<string, unknown>, signal?: AbortSignal) => {
    const res = await bridge(
      new Request("http://bridge.local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      }),
    )
    return {
      status: res.status,
      body: (await res.json()) as {
        choices?: { message: { content: string } }[]
        error?: { message: string }
      },
    }
  }
}

const user = (content: string) => ({ role: "user", content })
const reply = (content: string) => ({ role: "assistant", content })
const answer = (out: {
  body: { choices?: { message: { content: string } }[] }
}) => out.body.choices?.[0]?.message.content

beforeEach(() => rmSync(capture, { force: true }))

test("Claude Code keeps one session for a conversation", async () => {
  const ask = await completions()
  const first = await ask({
    model: "haiku",
    messages: [user("first question")],
  })
  expect(answer(first)).toBe("session-1")
  const second = await ask({
    model: "haiku",
    messages: [
      user("first question"),
      reply(answer(first) ?? ""),
      user("second question"),
    ],
  })
  expect(answer(second)).toBe("session-2")
  // One process, and the second turn was told the new turn alone.
  expect(launches("claude").filter((row) => row.argv)).toHaveLength(1)
  expect(
    launches("claude").flatMap((row) => (row.prompt ? [row.prompt] : [])),
  ).toEqual(["first question", "second question"])
})

test("a Claude Code turn on another model opens a new session, told the thread", async () => {
  const ask = await completions()
  await ask({ model: "haiku", messages: [user("first question")] })
  const second = await ask({
    model: "sonnet",
    messages: [
      user("first question"),
      reply("session-1"),
      user("second question"),
    ],
  })
  // The new process counts its own turns.
  expect(answer(second)).toBe("session-1")
  const argv = launches("claude").flatMap((row) => (row.argv ? [row.argv] : []))
  expect(argv).toHaveLength(2)
  expect(argv[1]).toEqual(expect.arrayContaining(["--model", "sonnet"]))
  // The new session was told the thread so far, the new turn included.
  const prompts = launches("claude").flatMap((row) =>
    row.prompt ? [row.prompt] : [],
  )
  expect(prompts.at(-1)).toContain("first question")
  expect(prompts.at(-1)).toContain("second question")
})

test("a signed-out Claude Code is a 401 on the session path, with no headless run", async () => {
  const ask = await completions()
  const out = await ask({ model: "haiku", messages: [user("LOGOUT")] })
  expect(out.status).toBe(401)
  expect(out.body.error?.message).toBe(
    "Claude Code is not logged in. Open Config → Providers and log in.",
  )
  expect(launches("claude").filter((row) => row.argv)).toHaveLength(1)
  expect(launches("claude")[0]?.argv).toContain("--input-format")
})

test("a signed-out turn ends its harness process", async () => {
  const ask = await completions()
  const out = await ask({ model: "haiku", messages: [user("LOGOUT")] })
  expect(out.status).toBe(401)
  // Claude Code keeps its process until its input closes: the bridge
  // closes it, instead of keeping a session that can answer nothing.
  const pid = launches("claude").find((row) => row.argv)?.pid as number
  await Bun.sleep(500)
  expect(() => process.kill(pid, 0)).toThrow()
})

test("the usage opencode sees is its thread's, not the harness's", async () => {
  const ask = await completions()
  const messages = [
    { role: "system", content: "s".repeat(400) },
    user("u".repeat(40)),
  ]
  const plain = await ask({ model: "haiku", messages })
  // The stub's own result says 11 input tokens: the harness's context,
  // which opencode does not hold.
  const out = await stream({
    model: "haiku",
    messages,
    stream_options: { include_usage: true },
  })
  const usage = frames(out.body).find(
    (frame) => (frame as { usage?: unknown }).usage,
  ) as { usage: { prompt_tokens: number; completion_tokens: number } }
  // (400 + 40) / 4 = 110; the reply "session-1" is 9 characters.
  // (400 + 40) / 4 = 110 — the bridge's own note to the harness is not
  // part of the thread — and the reply "session-1" is 9 characters.
  expect(usage.usage.prompt_tokens).toBe(110)
  expect(usage.usage.completion_tokens).toBe(3)
  expect(
    (plain.body as { usage: { prompt_tokens: number } }).usage.prompt_tokens,
  ).toBe(110)
})

test("a failure Claude Code itself reported is not retrun headless", async () => {
  const ask = await completions()
  const out = await ask({ model: "haiku", messages: [user("FAIL")] })
  expect(out.status).toBe(502)
  expect(out.body.error?.message).toBe("Credit balance too low")
  expect(launches("claude").filter((row) => row.argv)).toHaveLength(1)
})

test("a session that dies before answering hands the turn to the headless run", async () => {
  const ask = await completions()
  const out = await ask({ model: "haiku", messages: [user("DIE")] })
  expect(out.status).toBe(200)
  expect(answer(out)).toBe("headless")
  const argv = launches("claude").flatMap((row) => (row.argv ? [row.argv] : []))
  expect(argv).toHaveLength(2)
  expect(argv[0]).toContain("--input-format")
  expect(argv[1]).not.toContain("--input-format")
})

test("Muse streams the agent message over MSP and is told the desktop's servers", async () => {
  const config = join(dir, "opencode-muse.json")
  writeFileSync(
    config,
    JSON.stringify({
      mcp: { files: { type: "local", command: ["npx", "srv"] } },
    }),
  )
  const ask = await completions({ OPEN_BOT_OPENCODE_CONFIG: config })
  const out = await ask({
    model: "default",
    reasoning_effort: "high",
    messages: [{ role: "system", content: "be brief" }, user("hello")],
  })
  // The reasoning item's delta is not the reply.
  expect(answer(out)).toBe("muse turn-1")
  const start = launches("muse").find((row) => row.sessionStart)
    ?.sessionStart as Record<string, unknown>
  expect(start.approvalMode).toBe("allowAll")
  expect(start.workspaceRoot).toBe(dir)
  const configSent = start.config as Record<string, unknown>
  // The bridge's own note rides the system instructions.
  expect(String(configSent.developerPrompt)).toContain("be brief")
  expect(configSent.mcpServers).toEqual({
    files: {
      transport: "stdio",
      command: "npx",
      args: ["srv"],
      env: {},
    },
  })
  const turn = launches("muse").find((row) => row.turnStart)?.turnStart
  expect(turn?.reasoningEffort).toBe("high")
})

test("a Muse session is asked again without the MCP server that could not start", async () => {
  const config = join(dir, "opencode-muse-dead.json")
  writeFileSync(
    config,
    JSON.stringify({
      mcp: {
        dead: { type: "local", command: ["npx", "dead"] },
        files: { type: "local", command: ["npx", "srv"] },
      },
    }),
  )
  const ask = await completions({ OPEN_BOT_OPENCODE_CONFIG: config })
  const out = await ask({ model: "default", messages: [user("hello")] })
  expect(out.status).toBe(200)
  expect(answer(out)).toBe("muse turn-1")
  const starts = launches("muse").flatMap((row) =>
    row.sessionStart
      ? [row.sessionStart.config as { mcpServers?: object }]
      : [],
  )
  expect(starts.map((item) => Object.keys(item.mcpServers ?? {}))).toEqual([
    ["dead", "files"],
    ["files"],
  ])
  // One process answered: the session was retried on it.
  expect(launches("muse").filter((row) => row.argv)).toHaveLength(1)
})

test("a Muse turn the model refused is a 502 in the model's words, run once", async () => {
  const ask = await completions()
  const out = await ask({ model: "default", messages: [user("FAIL")] })
  expect(out.status).toBe(502)
  expect(out.body.error?.message).toBe(
    "API error 402: Billing verification failed.",
  )
  expect(launches("muse").filter((row) => row.argv)).toHaveLength(1)
})

test("an aborted Muse turn is cancelled and answers 499", async () => {
  const ask = await completions()
  const controller = new AbortController()
  const pending = ask(
    { model: "default", messages: [user("HANG")] },
    controller.signal,
  )
  await Bun.sleep(150)
  controller.abort()
  expect((await pending).status).toBe(499)
})

test("Codex answers signed-out before any turn, and streams its thread otherwise", async () => {
  const out = await (await completions({ STUB_CODEX_OUT: "1" }))({
    model: "gpt-6.2-sol",
    messages: [user("hello")],
  })
  expect(out.status).toBe(401)
  expect(out.body.error?.message).toBe(
    "Codex is not logged in. Open Config → Providers and log in.",
  )
  expect(
    launches("codex").flatMap((row) => (row.threadStart ? [1] : [])),
  ).toHaveLength(0)

  rmSync(capture, { force: true })
  const config = join(dir, "opencode-codex.json")
  writeFileSync(
    config,
    JSON.stringify({
      mcp: { files: { type: "local", command: ["npx", "srv"] } },
    }),
  )
  const ask = await completions({ OPEN_BOT_OPENCODE_CONFIG: config })
  const first = await ask({
    model: "gpt-6.2-sol",
    reasoning_effort: "high",
    messages: [{ role: "system", content: "be brief" }, user("hello")],
  })
  expect(answer(first)).toBe("codex-1")
  const second = await ask({
    model: "gpt-6.2-sol",
    reasoning_effort: "low",
    messages: [
      { role: "system", content: "be brief" },
      user("hello"),
      reply("codex-1"),
      user("more"),
    ],
  })
  expect(answer(second)).toBe("codex-2")
  const start = launches("codex").find((row) => row.threadStart)
    ?.threadStart as Record<string, unknown>
  expect(start.approvalPolicy).toBe("never")
  expect(start.sandbox).toBe("danger-full-access")
  expect(start.ephemeral).toBe(true)
  expect(String(start.developerInstructions)).toContain("be brief")
  expect(start.config).toEqual({
    mcp_servers: { files: { command: "npx", args: ["srv"] } },
  })
  expect(launches("codex").filter((row) => row.argv)).toHaveLength(1)
})

test("a Codex turn that failed is a 502 in Codex's words", async () => {
  const ask = await completions()
  const out = await ask({ model: "gpt-6.2-sol", messages: [user("FAIL")] })
  expect(out.status).toBe(502)
  expect(out.body.error?.message).toBe("usage limit reached")
  // sandboxError in ordinary chat stays a normal 502 SessionTurnError, not review isolation.
  const sb = await ask({
    model: "gpt-6.2-sol",
    messages: [user("SANDBOX_ERR")],
  })
  expect(sb.status).toBe(502)
  expect(sb.body.error?.message).toBe("sandbox write failed")
})

test("the harness catalogs are discovered, remembered and offered", async () => {
  const found = await discoverHarnessModels({ home, env, cwd: dir })
  expect(found["muse-code"]?.map((model) => model.id)).toEqual([
    "muse-wonder-1.0",
  ])
  expect(found["muse-code"]?.[0]?.variants).toEqual(["low", "high"])
  expect(found.codex?.map((model) => [model.id, model.cliModel])).toEqual([
    ["gpt-stub", "gpt-stub"],
  ])
  expect(readHarnessModelsCache(home, "codex")?.[0]?.name).toBe(
    "Codex · GPT Stub",
  )
  expect(rememberedHarnessModels(home).codex).toHaveLength(1)
  rmSync(join(home, ".open-bot/cli-bridge/muse-models.json"))
  const partial = await discoverHarnessModels({
    home,
    env: { ...env, OPEN_BOT_CODEX_BIN: "/nonexistent" },
    cwd: dir,
    preferCached: true,
  })
  expect(partial.codex?.[0]?.id).toBe("gpt-stub")
  expect(partial["muse-code"]?.[0]?.id).toBe("muse-wonder-1.0")
  // A harness that is not there discovers nothing and keeps the old catalog.
  const again = await discoverHarnessModels({
    home,
    env: { ...env, OPEN_BOT_CODEX_BIN: "/nonexistent" },
    cwd: dir,
  })
  expect(again.codex).toBeUndefined()
  expect(readHarnessModelsCache(home, "codex")).toHaveLength(1)
})

test("openTestSession exposes each transport's contract", async () => {
  for (const kind of ["claude", "muse", "codex"] as const) {
    rmSync(capture, { force: true })
    const opened: OpenedSession = await openTestSession(kind, {
      env,
      cwd: dir,
      config: {},
      systemPrompt: "",
      model: null,
      effort: undefined,
    })
    expect(opened.systemPromptAppended).toBe(false)
    let streamed = ""
    opened.session.onDelta = (text) => {
      streamed += text
    }
    const result = await opened.session.prompt([{ type: "text", text: "hi" }])
    expect(streamed).toContain(
      kind === "claude" ? "sion-1" : kind === "muse" ? "turn-1" : "dex-1",
    )
    expect(result.stopReason).toBe("end_turn")
    await opened.session.close()
    expect(opened.session.live).toBe(false)
  }
})

// A streaming answer, every frame — the comment lines a client ignores
// included.
async function stream(
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
) {
  const bridge = createBridgeFetch({
    workspace: dir,
    env: { ...env, ...extra },
    logPath: null,
  })
  const res = await bridge(
    new Request("http://bridge.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: true, ...body }),
    }),
  )
  return { status: res.status, body: await res.text() }
}

type Frame = { choices?: { delta?: Record<string, unknown> }[] }

const frames = (text: string): Frame[] =>
  text
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as Frame)

const ofDelta = (text: string, key: string) =>
  frames(text)
    .map((frame) => frame.choices?.[0]?.delta?.[key])
    .filter((value): value is string => typeof value === "string")
    .join("")

function expectActivity(
  value: string | undefined,
  tool: string,
  title: string,
  preview?: string,
) {
  const events = value
    ?.trim()
    .split("\n")
    .map((line) => {
      expect(line.startsWith("[ob-step] ")).toBe(true)
      return JSON.parse(line.slice(10))
    })
  expect(events).toEqual(
    ["running", "completed"].map((status) => ({
      id: "1",
      tool,
      title,
      status,
      ...(preview ? { preview } : {}),
    })),
  )
}

test("the bridge reports safe activity separately from replies on every transport", async () => {
  const cases = [
    ["haiku", "bash", "session-1"],
    ["default", "bash", "muse turn-1"],
    ["gpt-6.2-sol", "bash", "codex-1"],
  ] as const
  for (const [model, activity, reply] of cases) {
    const out = await stream({ model, messages: [user("hello")] })
    expect(out.status).toBe(200)
    // The stream opens at once, so a client waiting for bytes has them.
    expect(out.body.startsWith(": open\n\n")).toBe(true)
    expectActivity(
      ofDelta(out.body, "reasoning_content"),
      activity,
      "Run command",
      "ls -la",
    )
    expect(ofDelta(out.body, "content")).toBe(reply)
  }
})

test("#673 automation replies use provider boundaries, keep tool activity and never replay commentary", async () => {
  const marker = '[ob-ask]{"kind":"decision","title":"Pick","question":"Which?","options":["a","b","c"]}'
  const extra = { STUB_AUTOMATION: marker }
  const system = { role: "system", content: CRON_FINAL_REPLY }
  const model = "gpt-6.2-sol"
  for (const provider of [model, "haiku", "default"]) {
    const out = await stream({ model: provider, messages: [system, user("run")] }, extra)
    expect(ofDelta(out.body, "content")).toBe(marker)
    expectActivity(ofDelta(out.body, "reasoning_content"), "bash", "Run command", "ls -la")
  }
  const ask = await completions(extra)
  const first = [system, user("COMPLETED_ONLY")]
  expect(answer(await ask({ model, messages: first }))).toBe(marker)
  expect(answer(await ask({ model, messages: [...first, reply(marker), user("UNPHASED")] }))).toBe(marker)
  const turns = launches("codex").filter((r) => r.turnStart)
  expect(turns.at(-1)?.pid).toBe(turns.at(-2)?.pid)
  const empty = await ask({ model, messages: [system, user("ONLY_PROGRESS")] })
  expect(empty.status).toBe(502)
  expect(JSON.stringify(empty.body)).not.toContain("Checking first.")
  expect(launches("codex").filter((r) => r.prompt?.includes("ONLY_PROGRESS"))).toHaveLength(1)
  // An explicit empty final answer must not revive an earlier decision.
  const missing = await ask({ model, messages: [system, user("EMPTY_FINAL")] })
  expect(missing.status).toBe(502)
  expect(JSON.stringify(missing.body)).not.toContain(marker)
  // A copied instruction in user data never changes ordinary chat streaming.
  const ordinary = await stream({ model, messages: [user(CRON_FINAL_REPLY)] }, extra)
  expect(ofDelta(ordinary.body, "content")).toBe("Checking first." + marker)
  const headless = await completions({ ...extra, OPEN_BOT_CLI_TRANSPORT: "headless" })
  expect(answer(await headless({ model: "haiku", messages: first }))).toBe(marker)
  expect(answer(await headless({ model: "default", messages: first }))).toBe(marker)
  const agy = join(dir, "agy-cron")
  writeFileSync(agy, `#!/bin/sh\nexec bun '${join(import.meta.dir, "agy-stub.ts")}' "$@"\n`, { mode: 0o755 })
  const acp = await completions({
    ...extra, OPEN_BOT_AGY_BIN: agy,
    STUB_TOOLS: "1", STUB_AGY_REPLY: marker,
  })
  expect(answer(await acp({ model: "gemini-4-hydrogen-high", messages: first }))).toBe(marker)
})

test("a non-streaming answer carries the same activity", async () => {
  const ask = await completions()
  const out = await ask({ model: "default", messages: [user("hello")] })
  expectActivity(
    (out.body as { choices: { message: { reasoning_content?: string } }[] })
      .choices[0].message.reasoning_content,
    "bash",
    "Run command",
    "ls -la",
  )
})

test("a silent turn keeps its stream open", async () => {
  const controller = new AbortController()
  const bridge = createBridgeFetch({
    workspace: dir,
    env: { ...env, OPEN_BOT_CLI_KEEPALIVE_MS: "150" },
    logPath: null,
  })
  const pending = bridge(
    new Request("http://bridge.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "default",
        stream: true,
        messages: [user("HANG")],
      }),
      signal: controller.signal,
    }),
  )
  setTimeout(() => controller.abort(), 1000)
  const out = await pending
  const text = await out.text()
  expect(text.startsWith(": open\n\n: keep-alive\n\n")).toBe(true)
  // One every 150 ms in a second: the stream was never silent for long.
  expect(text.split(": keep-alive").length - 1).toBeGreaterThanOrEqual(4)
  // A comment is not an event: nothing reached a client before the abort.
  expect(ofDelta(text, "content")).toBe("")
})

test("a retry of an aborted turn resumes the session that started it", async () => {
  const ask = await completions()
  const controller = new AbortController()
  const turn = { model: "default", messages: [user("HANG")] }
  const first = ask(turn, controller.signal)
  await Bun.sleep(250)
  controller.abort()
  expect((await first).status).toBe(499)
  // opencode retries the request it aborted: the same thread again.
  const again = await ask(turn)
  expect(again.status).toBe(200)
  expect(answer(again)).toBe("muse turn-2")
  const rows = launches("muse")
  // One harness process, asked for the turn twice on the same session.
  expect(rows.filter((row) => row.argv)).toHaveLength(1)
  const turns = rows.filter((row) => row.turnStart)
  expect(turns).toHaveLength(2)
  expect(new Set(turns.map((row) => row.pid)).size).toBe(1)
})

test("Antigravity's tool calls are reported once, however it updates them", async () => {
  const agy = join(dir, "agy-stub-bin")
  writeFileSync(
    agy,
    `#!/bin/sh\nexec bun '${join(import.meta.dir, "agy-stub.ts")}' "$@"\n`,
  )
  chmodSync(agy, 0o755)
  const out = await stream(
    { model: "gemini-4-hydrogen-high", messages: [user("hello")] },
    { OPEN_BOT_AGY_BIN: agy, STUB_TOOLS: "1" },
  )
  expect(out.status).toBe(200)
  expectActivity(
    ofDelta(out.body, "reasoning_content"),
    "bash",
    "Run command",
    "ls -la",
  )
  expect(ofDelta(out.body, "content")).toContain("hello")
})

test("a thread's title is answered without starting a harness", async () => {
  const titleRequest = (stream: boolean) => ({
    model: "haiku",
    stream,
    messages: [
      {
        role: "system",
        content:
          "You are a title generator. You output ONLY a thread title. Nothing else.\n\n<task>…",
      },
      { role: "user", content: "Generate a title for this conversation:\n" },
      { role: "user", content: "## Fix the login bug" },
    ],
  })
  const ask = await completions()
  const plain = await ask(titleRequest(false))
  expect(answer(plain)).toBe("Fix the login bug")
  const out = await stream(titleRequest(true))
  expect(ofDelta(out.body, "content")).toBe("Fix the login bug")
  // No harness was started for it: nothing was even recorded.
  expect(existsSync(capture)).toBe(false)
})

test("a signed-out Claude Code streams nothing before the 401", async () => {
  // Its notice is streamed like a reply, from a synthetic model: it is
  // not the answer, and must not land in the thread as one.
  const out = await stream({ model: "haiku", messages: [user("LOGOUT")] })
  expect(out.status).toBe(200)
  expect(ofDelta(out.body, "content")).toBe("")
  expect(out.body).toContain("Claude Code is not logged in.")
})

// The persona scope tag the control plane writes into the prompt.
const scopedSystem = (skills?: string, mcp?: string) => {
  const attrs = [
    skills === undefined ? "" : ` skills="${skills}"`,
    mcp === undefined ? "" : ` mcp="${mcp}"`,
  ].join("")
  return {
    role: "system",
    content: `Be brief.\n\n<open-bot-persona-scope${attrs}/>`,
  }
}
const agyLog = () =>
  readFileSync(join(dir, "agy-scope.log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as Row & {
          method?: string
          params?: Record<string, unknown>
          permission?: unknown
        },
    )

test("a scope's MCP list reaches every harness as the servers it is given", async () => {
  const config = join(dir, "opencode-scope.json")
  writeFileSync(
    config,
    JSON.stringify({
      mcp: {
        files: { type: "local", command: ["npx", "srv"] },
        other: { type: "local", command: ["npx", "other"] },
      },
    }),
  )
  // Muse: the servers ride session/start.
  const muse = await completions({ OPEN_BOT_OPENCODE_CONFIG: config })
  await muse({
    model: "default",
    messages: [scopedSystem(undefined, "files"), user("hello")],
  })
  const start = launches("muse").find((row) => row.sessionStart)
    ?.sessionStart as {
    config?: { mcpServers?: Record<string, unknown> }
  }
  expect(Object.keys(start.config?.mcpServers ?? {})).toEqual(["files"])
  // Nothing allowed: no server is named at all.
  rmSync(capture, { force: true })
  await muse({
    model: "default",
    messages: [scopedSystem(undefined, ""), user("hello")],
  })
  const none = launches("muse").find((row) => row.sessionStart)
    ?.sessionStart as {
    config?: { mcpServers?: Record<string, unknown> }
  }
  expect(none.config?.mcpServers).toBeUndefined()
  // Antigravity: the servers ride session/new.
  rmSync(capture, { force: true })
  const agy = join(dir, "agy-scope-bin")
  writeFileSync(
    agy,
    `#!/bin/sh\nexec bun '${join(import.meta.dir, "agy-stub.ts")}' "$@"\n`,
  )
  chmodSync(agy, 0o755)
  const log = join(dir, "agy-scope.log")
  rmSync(log, { force: true })
  const grav = await completions({
    OPEN_BOT_OPENCODE_CONFIG: config,
    OPEN_BOT_AGY_BIN: agy,
    STUB_LOG: log,
  })
  await grav({
    model: "gemini-4-hydrogen-high",
    messages: [scopedSystem(undefined, "files"), user("hello")],
  })
  expect(agyLog().find((row) => row.argv)?.argv).toContain(
    "--include-default-customizations=false",
  )
  const created = agyLog().find((row) => row.method === "session/new")
    ?.params as {
    mcpServers?: { name: string }[]
  }
  expect(created.mcpServers?.map((server) => server.name)).toEqual(["files"])
})

test("a new excluded Muse skill reopens the host before the next turn", async () => {
  const file = join(dir, "muse-skills.json")
  writeFileSync(file, '{"skills":[]}')
  const ask = await completions({ STUB_MUSE_SKILL_FILE: file })
  const messages = [scopedSystem("", ""), user("first")]
  const first = await ask({ model: "default", messages })
  messages.push(reply(answer(first) ?? ""), user("second"))
  const second = await ask({ model: "default", messages })
  expect(answer(second)).toBe("muse turn-2")
  writeFileSync(
    file,
    JSON.stringify({
      skills: [
        {
          name: "new",
          id: "new",
          scope: "user",
          path: "new",
          activation: "on",
        },
      ],
    }),
  )
  messages.push(reply(answer(second) ?? ""), user("third"))
  const third = await ask({ model: "default", messages })
  expect(answer(third)).toBe("muse turn-1")
  const spawns = launches("muse").filter((row) => row.argv)
  expect(spawns).toHaveLength(2)
  expect(spawns.at(-1)?.argv?.join(" ")).toContain('"new":"off"')
})

for (const transport of ["session", "headless"]) {
  test(`Claude ${transport} disables inherited servers and supplies a scoped skill index`, async () => {
    for (const name of ["apps", "web-perf"]) {
      const skill = join(home, ".claude", "skills", name)
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, "SKILL.md"), "demo")
    }
    const claude = await completions({ OPEN_BOT_CLI_TRANSPORT: transport })
    const out = await claude({
      model: "haiku",
      messages: [scopedSystem("apps", ""), user("hello")],
    })
    expect(out.status).toBe(200)
    const rows = launches("claude")
    const argv = rows.find((row) => row.argv)?.argv ?? []
    expect(argv).toContain("--strict-mcp-config")
    expect(argv).not.toContain("--mcp-config")
    expect(argv).toContain("--disable-slash-commands")
    const system = rows.find((row) => row.system)?.system
    expect(system).toContain("Available names are apps.")
    expect(system).not.toContain("web-perf")
    const none = await claude({
      model: "haiku",
      messages: [scopedSystem("", ""), user("no skills")],
    })
    expect(none.status).toBe(200)
    const empty = launches("claude")
      .filter((row) => row.system)
      .at(-1)
    expect(empty?.system).toContain("No desktop skill files")
    expect(empty?.system).not.toContain("SKILL.md")
  })

  test(`Muse ${transport} scopes the skill inventory without changing saved activations`, async () => {
    const skills = [
      { name: "apps", id: "apps", scope: "user", path: "a", activation: "on" },
      { name: "mail", id: "mail", scope: "user", path: "b", activation: "on" },
      { name: "off", id: "off", scope: "user", path: "c", activation: "off" },
      {
        name: "repo",
        id: "repo",
        scope: "project",
        path: "d",
        activation: "on",
      },
      {
        name: "plan",
        id: "bundled:plan",
        scope: "bundled",
        path: "e",
        activation: "on",
      },
    ]
    const muse = await completions({
      OPEN_BOT_CLI_TRANSPORT: transport,
      STUB_MUSE_SKILLS: JSON.stringify({ skills }),
    })
    const out = await muse({
      model: "default",
      messages: [scopedSystem("apps off", ""), user("hello")],
    })
    expect(out.status).toBe(200)
    const argv = launches("muse").find((row) => row.argv)?.argv ?? []
    const flag = argv.find((arg) => arg.startsWith("skills.activation="))
    expect(
      JSON.parse(flag?.slice("skills.activation=".length) ?? "null"),
    ).toMatchObject({
      user: { b: "off", c: "off" },
      projects: { [dir]: { d: "off" } },
      bundled: { "bundled:plan": "off" },
    })
    expect(flag).not.toContain('"a":')
  })

  test(`Muse ${transport} refuses active native servers before any turn`, async () => {
    const muse = await completions({
      OPEN_BOT_CLI_TRANSPORT: transport,
      STUB_MUSE_MCP: '{"servers":[{"name":"native","enabled":true}]}',
    })
    const out = await muse({
      model: "default",
      messages: [scopedSystem(undefined, ""), user("hello")],
    })
    expect(out.status).toBe(502)
    expect(out.body.error?.message).toContain("native MCP servers")
    expect(existsSync(capture)).toBe(false)
  })
}

test("a scoped Antigravity session asks before each call and refuses a skill outside the list", async () => {
  for (const name of ["apps", "web-perf"])
    mkdirSync(join(home, ".gemini", "antigravity-cli", "skills", name), {
      recursive: true,
    })
  const agy = join(dir, "agy-scope-bin")
  writeFileSync(
    agy,
    `#!/bin/sh\nexec bun '${join(import.meta.dir, "agy-stub.ts")}' "$@"\n`,
  )
  chmodSync(agy, 0o755)
  const log = join(dir, "agy-scope.log")
  const ask = async (skills: string, prompt: string) => {
    rmSync(log, { force: true })
    const run = await completions({ OPEN_BOT_AGY_BIN: agy, STUB_LOG: log })
    const out = await run({
      model: "gemini-4-hydrogen-high",
      messages: [scopedSystem(skills, undefined), user(prompt)],
    })
    expect(out.status).toBe(200)
    return agyLog().find((row) => row.permission)?.permission
  }
  // With a skill list the agent asks instead of running unchecked.
  const refused = await ask("apps", "SKILL:web-perf")
  expect(agyLog().find((row) => row.argv)?.argv).not.toContain(
    "--dangerously-skip-permissions",
  )
  expect(refused).toMatchObject({
    outcome: { outcome: "selected", optionId: "reject" },
  })
  // A skill on the list, and a call that names no skill, go through.
  expect(await ask("apps", "SKILL:apps")).toMatchObject({
    outcome: { outcome: "selected", optionId: "allow" },
  })
  // Refused, the agent gives up without a word: the refusal is the answer.
  {
    rmSync(log, { force: true })
    const run = await completions({ OPEN_BOT_AGY_BIN: agy, STUB_LOG: log })
    const out = await run({
      model: "gemini-4-hydrogen-high",
      messages: [scopedSystem("apps", undefined), user("SKILL:web-perf")],
    })
    expect(out.status).toBe(200)
    expect(answer(out)).toContain("a skill outside its scope (web-perf)")
  }
  // Cron still explains a silent refusal. A real final reply must not
  // acquire the host's ordinary chat footnote and break strict validation.
  const marker = '[ob-ask]{"kind":"decision","title":"Next step","question":"Which?","options":["Skip","Wait"]}'
  for (const reply of [marker, ""]) {
    rmSync(log, { force: true })
    const run = await completions({
      OPEN_BOT_AGY_BIN: agy, STUB_LOG: log, STUB_AGY_REPLY: reply,
    })
    const out = await run({
      model: "gemini-4-hydrogen-high",
      messages: [
        { role: "system", content: CRON_FINAL_REPLY },
        scopedSystem("apps", undefined),
        user("SKILL:web-perf"),
      ],
    })
    expect(agyLog().find((row) => row.permission)?.permission).toMatchObject({
      outcome: { outcome: "selected", optionId: "reject" },
    })
    expect(out.status).toBe(200)
    expect(answer(out)).toBe(reply || refusalReply(["web-perf"]))
  }
  expect(await ask("apps", "ASK")).toMatchObject({
    outcome: { outcome: "selected", optionId: "allow" },
  })
  // Without a skill list nothing changes: the agent runs unchecked.
  rmSync(log, { force: true })
  const run = await completions({ OPEN_BOT_AGY_BIN: agy, STUB_LOG: log })
  await run({
    model: "gemini-4-hydrogen-high",
    messages: [scopedSystem(undefined, "files"), user("ASK")],
  })
  expect(agyLog().find((row) => row.argv)?.argv).toContain(
    "--dangerously-skip-permissions",
  )
})

test("a changed scope is another session; a scoped Antigravity turn never falls back headless", async () => {
  const muse = await completions()
  await muse({ model: "default", messages: [user("hello")] })
  await muse({
    model: "default",
    messages: [scopedSystem("apps", undefined), user("hello")],
  })
  expect(launches("muse").filter((row) => row.argv)).toHaveLength(2)
  // The headless run shares an MCP file and skips permissions: forced
  // headless on a scoped thread is refused, not run outside the scope.
  const agy = join(dir, "agy-scope-bin")
  writeFileSync(
    agy,
    `#!/bin/sh\nexec bun '${join(import.meta.dir, "agy-stub.ts")}' "$@"\n`,
  )
  chmodSync(agy, 0o755)
  const grav = await completions({
    OPEN_BOT_AGY_BIN: agy,
    OPEN_BOT_AGY_TRANSPORT: "headless",
  })
  const out = await grav({
    model: "gemini-4-hydrogen-high",
    messages: [scopedSystem("apps", "files"), user("hello")],
  })
  expect(out.status).toBe(502)
  expect(out.body.error?.message).toContain(
    "cannot honor this personality's scope",
  )
})

test("a refusal is told to the thread, under the agent's words or alone", () => {
  // The refusal carries no reason back through the protocol, and the
  // agent guesses; the thread reads what happened.
  expect(refusalNote(["web-perf"])).toContain(
    "Refused by this personality's scope: the skill `web-perf` is outside its list",
  )
  expect(refusalNote(["a", "a", "b"])).toContain("`a`, `b`")
  expect(refusalNote([])).toBe("")
  expect(refusalReply(["web-perf"])).toContain(
    "it needed a skill outside its scope (web-perf)",
  )
  expect(refusalReply(["a", "b"])).toContain("skills outside its scope (a, b)")
  expect(refusalReply([])).toBe("")
})

test("a tail-forked thread opens a fresh harness session with its own OPEN_BOT_SESSION_ID", async () => {
  const sysFor = (id: string) => ({
    role: "system",
    content: `This thread's screen id (also your session id, for ob-thread --from) is ${id}.`,
  })
  const ask = await completions()
  const first = await ask({
    model: "haiku",
    messages: [sysFor("ses_orig"), user("first question")],
  })
  expect(answer(first)).toBe("session-1")
  const forked = await ask({
    model: "haiku",
    messages: [
      sysFor("ses_fork"),
      user("first question"),
      reply(answer(first) ?? ""),
      user("start a council"),
    ],
  })
  expect(answer(forked)).toBe("session-1")
  const spawns = launches("claude").filter((row) => row.argv)
  expect(spawns).toHaveLength(2)
  expect(spawns.map((row) => row.sessionId)).toEqual(["ses_orig", "ses_fork"])
})

test("same-scope persona edits reopen Codex and updated effort and model ride the next turn", async () => {
  const ask = await completions()
  const system = (revision: string) => ({
    role: "system",
    content: `<open-bot-persona-revision value="${revision}"/>\nPersona ${revision}\n<open-bot-persona-scope skills="" mcp=""/>`,
  })
  const history = [user("hello")]
  for (const [revision, model, effort] of [
    ["aa", "gpt-6.2-sol", "low"],
    ["bb", "gpt-6.2-sol", "low"],
    ["bb", "gpt-6.2", "high"],
  ] as const) {
    const out = await ask({
      model,
      reasoning_effort: effort,
      messages: [system(revision), ...history],
    })
    expect(out.status).toBe(200)
    history.push(reply(answer(out) ?? ""), user("next"))
  }
  const rows = launches("codex")
  const starts = rows.flatMap((row) =>
    row.threadStart ? [row.threadStart] : [],
  )
  expect(starts).toHaveLength(2)
  expect(starts[1]?.developerInstructions).toContain("Persona bb")
  const turns = rows.flatMap((row) => (row.turnStart ? [row.turnStart] : []))
  expect(turns[2]).toMatchObject({ model: "gpt-6.2", effort: "high" })
})

test("Codex drops a removed server on the next turn even with unchanged allowlists", async () => {
  const config = join(dir, "scope-change.json")
  writeFileSync(
    config,
    JSON.stringify({ mcp: { files: { type: "local", command: ["files"] } } }),
  )
  const ask = await completions({ OPEN_BOT_OPENCODE_CONFIG: config })
  const messages = [scopedSystem(undefined, "files"), user("hello")]
  const model = "gpt-6.2-sol"
  const first = await ask({ model, messages })
  expect(first.status).toBe(200)
  writeFileSync(config, "{}")
  const second = await ask({
    model,
    messages: [...messages, reply(answer(first) ?? ""), user("again")],
  })
  expect(second.status).toBe(200)
  const starts = launches("codex").flatMap((row) =>
    row.threadStart ? [row.threadStart] : [],
  )
  expect(starts).toHaveLength(2)
  expect(starts[0]?.config).toMatchObject({
    mcp_servers: { files: { command: "files" } },
  })
  expect(starts[1]?.config).not.toHaveProperty("mcp_servers")
})

test("returning from explicit effort to default clears sticky settings", async () => {
  for (const model of ["gpt-6.2-sol", "default"]) {
    const ask = await completions()
    const first = await ask({
      model,
      reasoning_effort: "high",
      messages: [user("one")],
    })
    const next = await ask({
      model,
      messages: [user("one"), reply(answer(first) ?? ""), user("two")],
    })
    expect(answer(next)).toBe(answer(first))
  }
})
test("forced Muse exec reports an unsupported dotted server instead of silently dropping it", async () => {
  const config = join(dir, "dotted-mcp.json")
  writeFileSync(
    config,
    JSON.stringify({
      mcp: { "files.local": { type: "local", command: ["example"] } },
    }),
  )
  const ask = await completions({
    OPEN_BOT_CLI_TRANSPORT: "headless",
    OPEN_BOT_OPENCODE_CONFIG: config,
  })
  const out = await ask({ model: "default", messages: [user("hi")] })
  expect(out.status).toBe(502)
  expect(out.body.error?.message).toContain("default Muse session")
})

test("every harness refreshes persona instructions without confusing transient system context for an edit", async () => {
  const agy = join(dir, "agy-persona")
  writeFileSync(
    agy,
    `#!/bin/sh\nexec bun '${join(import.meta.dir, "agy-stub.ts")}' "$@"\n`,
    { mode: 0o755 },
  )
  for (const [kind, model] of [
    ["claude", "haiku"],
    ["muse", "default"],
    ["codex", "gpt-6.2-sol"],
    ["agy", "gemini-4-hydrogen-high"],
  ]) {
    const log = join(dir, "agy-scope.log")
    rmSync(log, { force: true })
    rmSync(capture, { force: true })
    const ask = await completions({ OPEN_BOT_AGY_BIN: agy, STUB_LOG: log })
    const history: { role: string; content: string }[] = []
    for (const [revision, turn] of [
      ["a", "one"],
      ["a", "two"],
      ["b", "three"],
    ]) {
      const system = {
        role: "system",
        content: `<open-bot-persona-revision value="${revision}"/>\nPersona ${revision}\nTransient ${turn}`,
      }
      history.push(user(turn))
      const out = await ask({ model, messages: [system, ...history] })
      expect(out.status).toBe(200)
      history.push(reply(answer(out) ?? ""))
    }
    const rows = kind === "agy" ? agyLog() : launches(kind)
    expect(rows.filter((row) => row.argv)).toHaveLength(2)
    expect(rows.filter((row) => row.prompt).at(-1)?.prompt).toContain(
      "Conversation so far",
    )
  }
}, 10000)

test("a returning Codex thread gets missing exchanges, images and tool diagnostics once", async () => {
  const ask = await completions()
  const model = "gpt-6.2-sol"
  const system = {
    role: "system",
    content:
      "This thread's screen id (also your session id, for ob-thread --from) is ses_transfer.",
  }
  const image = (data: string) => ({
    type: "image_url",
    image_url: { url: `data:image/png;base64,${data}` },
  })
  const start = [
    system,
    {
      role: "user",
      content: [{ type: "text", text: "already known" }, image("QUFB")],
    },
  ]
  const first = await ask({ model, messages: start })
  const messages = [
    ...start,
    reply(answer(first) ?? ""),
    user("check the build"),
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "c1", function: { name: "bash", arguments: "never replay me" } },
      ],
    },
    {
      role: "tool",
      tool_call_id: "c1",
      content: `started${"x".repeat(8000)}final error`,
    },
    reply("the build failed"),
    {
      role: "user",
      content: [{ type: "text", text: "fix it" }, image("QkJC")],
    },
  ]
  const next = await ask({ model, messages })
  expect(next.status).toBe(200)
  const again = await ask({
    model,
    messages: [...messages, reply(answer(next) ?? ""), user("now what")],
  })
  expect(again.status).toBe(200)
  const rows = launches("codex")
  expect(rows.filter((r) => r.threadStart)).toHaveLength(1)
  const prompts = rows.filter((r) => r.prompt)
  const handoff = prompts[1]?.prompt ?? ""
  expect(handoff).toContain("Conversation since your last reply")
  expect(handoff).not.toContain("already known")
  expect(handoff).toContain("check the build")
  expect(handoff).toContain("[tool result from bash] started")
  expect(handoff).toContain("tool output truncated")
  expect(handoff).toContain("final error")
  expect(handoff).not.toContain("never replay me")
  expect(handoff).toContain("the build failed")
  expect(handoff.endsWith("fix it\n[image attached]")).toBe(true)
  const input = prompts[1]?.turnStart?.input as { type: string; path: string }[]
  expect(input.map((block) => block.type)).toEqual(["text", "localImage"])
  expect(readFileSync(input[1]?.path ?? "", "utf8")).toBe("BBB")
  expect(prompts[2]?.prompt).toBe("now what")
})

test("a handoff falls back to fresh history without identity or after a fork, project, screen or persona change", async () => {
  const id =
    "This thread's screen id (also your session id, for ob-thread --from) is ses_a."
  for (const [before, after] of [
    ["", ""],
    [id, id.replace("ses_a", "ses_b")],
    [id, `${id}\nThis thread's active local project is new.`],
    [id, `${id}\nThe user holds this screen. Do not click.`],
    [id, `${id}\n<open-bot-persona-revision value="aa"/>`],
    [id, `${id}\n<open-bot-persona-scope skills="" mcp=""/>`],
  ] as const) {
    const ask = await completions()
    const model = "haiku"
    const first = await ask({
      model,
      messages: [{ role: "system", content: before }, user("old")],
    })
    const next = await ask({
      model,
      messages: [
        { role: "system", content: after },
        user("old"),
        reply(answer(first) ?? ""),
        user("other agent"),
        reply("updated"),
        user("continue"),
      ],
    })
    expect(next.status).toBe(200)
    const prompt = launches("claude")
      .filter((r) => r.prompt)
      .at(-1)?.prompt
    expect(prompt).toContain("Conversation so far")
    expect(prompt).toContain("old")
    expect(prompt).toContain("updated")
  }
})

test("Codex normal chat retries account/read once with refreshToken while preserving 401 and 502 error semantics", async () => {
  const customDir = mkdtempSync(join(tmpdir(), "ob-codex-refresh-"))
  const reqLog = join(customDir, "reqs.jsonl")
  const script = join(customDir, "codex-auth-stub.ts")
  const bin = join(customDir, "codex-auth-stub")
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs"
const mode = process.env.AUTH_MODE || ""
const log = process.env.REQ_LOG || ""
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n")
let accountCalls = 0
for await (const chunk of Bun.stdin.stream()) {
  for (const line of new TextDecoder().decode(chunk).split("\\n")) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (log) appendFileSync(log, line + "\\n")
    const { id, method } = msg
    if (id === undefined) continue
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { userAgent: "stub" } })
    } else if (method === "account/read") {
      accountCalls++
      if (mode === "timeout") continue
      if (mode === "refresh_null") {
        send({ jsonrpc: "2.0", id, result: { account: accountCalls === 1 ? null : { email: "a@b.test" } } })
      } else if (mode === "refresh_rpc") {
        if (accountCalls === 1) send({ jsonrpc: "2.0", id, error: { code: -32000, message: "token expired" } })
        else send({ jsonrpc: "2.0", id, result: { account: { email: "a@b.test" } } })
      } else if (mode === "persist_auth_rpc") {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "401 Unauthorized: token expired" } })
      } else if (mode === "persist_other_rpc") {
        if (accountCalls === 1) send({ jsonrpc: "2.0", id, result: { account: null } })
        else send({ jsonrpc: "2.0", id, error: { code: -32000, message: "internal backend unavailable" } })
      } else {
        send({ jsonrpc: "2.0", id, result: { account: null } })
      }
    } else if (method === "thread/start") {
      send({ jsonrpc: "2.0", id, result: { thread: { id: "th1", sessionId: "ses_codex" } } })
    } else if (method === "turn/start") {
      send({ jsonrpc: "2.0", id, result: { turn: { id: "t1", status: "inProgress" } } })
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "th1", turnId: "t1", delta: "refreshed-ok" } })
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "th1", turn: { id: "t1", status: "completed" } } })
    }
  }
}
`,
  )
  writeFileSync(
    bin,
    `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`,
    { mode: 0o755 },
  )
  const runMode = async (
    mode: string,
    extra: Record<string, string> = {},
  ) => {
    rmSync(reqLog, { force: true })
    const ask = await completions({
      OPEN_BOT_CODEX_BIN: bin,
      AUTH_MODE: mode,
      REQ_LOG: reqLog,
      ...extra,
    })
    const out = await ask({
      model: "gpt-6.2-sol",
      messages: [user("hello")],
    })
    const accountReads = existsSync(reqLog)
      ? readFileSync(reqLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((r) => r.method === "account/read")
          .map((r) => r.params)
      : []
    return { out, accountReads }
  }
  try {
    // 1. Refreshes on null account and non-timeout RPC error
    for (const mode of ["refresh_null", "refresh_rpc"]) {
      const { out, accountReads } = await runMode(mode)
      expect(out.status).toBe(200)
      expect(answer(out)).toBe("refreshed-ok")
      expect(accountReads).toEqual([
        { refreshToken: false },
        { refreshToken: true },
      ])
    }

    // 2. Timeout does NOT retry and returns 502 (not review-only error)
    const timed = await runMode("timeout", { OPEN_BOT_ACP_TIMEOUT_MS: "150" })
    expect(timed.out.status).toBe(502)
    expect(timed.accountReads).toEqual([{ refreshToken: false }])
    expect(timed.out.body.error?.message).not.toContain("Isolated review")

    // 3. Persistent RPC auth failure -> 401
    const authFail = await runMode("persist_auth_rpc")
    expect(authFail.out.status).toBe(401)
    expect(authFail.out.body.error?.message).toBe(
      "Codex is not logged in. Open Config → Providers and log in.",
    )
    expect(authFail.accountReads).toEqual([
      { refreshToken: false },
      { refreshToken: true },
    ])

    // 4. Persistent non-auth RPC failure -> 502 (raw error, not 401 or review error)
    const rpcFail = await runMode("persist_other_rpc")
    expect(rpcFail.out.status).toBe(502)
    expect(rpcFail.out.body.error?.message).toContain(
      "internal backend unavailable",
    )
    expect(rpcFail.out.body.error?.message).not.toContain("Isolated review")

    // 5. Persistent null account -> 401
    const outFail = await runMode("persist_null")
    expect(outFail.out.status).toBe(401)
    expect(outFail.accountReads).toEqual([
      { refreshToken: false },
      { refreshToken: true },
    ])
  } finally {
    rmSync(customDir, { recursive: true, force: true })
  }
})
