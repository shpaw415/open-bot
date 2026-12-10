// The session transports (harness.ts) through the real bridge, against
// the protocol stub in harness-stub.ts. What is asserted is the
// contract with each harness: one process per conversation, one new
// turn on a continued session, the sign-in and failure answers, and the
// fallback to the headless run when the session never answers.

import { beforeEach, expect, test } from "bun:test"
import {
  chmodSync,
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
import { createBridgeFetch } from "./server"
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
  argv?: string[]
  prompt?: string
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
    "mcp_servers.files.command": "npx",
    "mcp_servers.files.args": ["srv"],
  })
  expect(launches("codex").filter((row) => row.argv)).toHaveLength(1)
})

test("a Codex turn that failed is a 502 in Codex's words", async () => {
  const ask = await completions()
  const out = await ask({ model: "gpt-6.2-sol", messages: [user("FAIL")] })
  expect(out.status).toBe(502)
  expect(out.body.error?.message).toBe("usage limit reached")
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
