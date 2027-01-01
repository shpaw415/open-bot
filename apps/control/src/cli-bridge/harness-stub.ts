import { appendFileSync, readFileSync } from "node:fs"

const kind = process.argv[2]
const capture = process.env.STUB_CAPTURE
const automation = process.env.STUB_AUTOMATION
// Synchronous on purpose: a stub that exits on a prompt must have
// written its lines first.
const record = (row: Record<string, unknown>) => {
  if (capture)
    appendFileSync(
      capture,
      `${JSON.stringify({
        kind,
        pid: process.pid,
        ...(process.env.OPEN_BOT_SESSION_ID
          ? { sessionId: process.env.OPEN_BOT_SESSION_ID }
          : {}),
        ...row,
      })}\n`,
    )
}

const text = (value: unknown): string =>
  typeof value === "string" ? value : ""

if (kind === "muse" && process.argv[4] === "list") {
  const skills = process.argv[3] === "skills"
  const file = process.env.STUB_MUSE_SKILL_FILE
  if (skills && file) console.log(readFileSync(file, "utf8"))
  else
    console.log(
      skills
        ? (process.env.STUB_MUSE_SKILLS ?? '{"skills":[]}')
        : (process.env.STUB_MUSE_MCP ?? '{"servers":[]}'),
    )
  process.exit(0)
}
if (kind === "muse" && process.argv[3] === "exec") {
  record({ argv: process.argv.slice(3) })
  const output = (text: string) => JSON.stringify({
    payload_type: "run.output.delta",
    payload: { kind: "run_output_delta", text },
  })
  if (automation) {
    console.log(output("Checking first."))
    console.log(JSON.stringify({
      payload_type: "run.tool_call.started", payload: { id: "check", tool: "bash" },
    }))
    // A valid last JSONL record need not be followed by a newline.
    process.stdout.write(output(automation))
  } else console.log(output("headless"))
  process.exit(0)
}
const claudeSystem = () => {
  const index = process.argv.indexOf("--system-prompt-file")
  return index >= 0 ? readFileSync(process.argv[index + 1], "utf8") : undefined
}

if (kind === "claude" && !process.argv.includes("--input-format")) {
  // The headless run: drains stdin, emits two text deltas + a result.
  record({ argv: process.argv.slice(3), system: claudeSystem() })
  await Bun.stdin.text()
  const say = (line: Record<string, unknown>) =>
    process.stdout.write(`${JSON.stringify(line)}\n`)
  say({ type: "system", subtype: "init" })
  say({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "head" },
    },
  })
  say({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "less" },
    },
  })
  say({
    type: "result",
    subtype: "success",
    is_error: false,
    result: automation || "headless",
    usage: { input_tokens: 3, output_tokens: 1 },
  })
  process.exit(0)
}

if (kind === "claude") {
  record({ argv: process.argv.slice(3), system: claudeSystem() })
  let buffer = ""
  let turn = 0
  let announced = false
  const say = (line: Record<string, unknown>) =>
    process.stdout.write(`${JSON.stringify(line)}\n`)
  const delta = (chunk: string) =>
    say({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        delta: { type: "text_delta", text: chunk },
      },
    })
  for await (const chunk of Bun.stdin.stream()) {
    buffer += new TextDecoder().decode(chunk)
    let at = buffer.indexOf("\n")
    while (at >= 0) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      at = buffer.indexOf("\n")
      let message: { message?: { content?: unknown } } | null = null
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const content = message?.message?.content
      const prompt = Array.isArray(content)
        ? content
            .map((item) => text((item as { text?: unknown })?.text))
            .join("")
        : text(content)
      record({ prompt })
      turn++
      if (!announced) {
        announced = true
        say({ type: "system", subtype: "init", session_id: "ses_stub" })
      }
      if (prompt.includes("DIE")) process.exit(7)
      if (prompt.includes("HANG")) continue
      if (prompt.includes("LOGOUT")) {
        // The real CLI's signed-out reply: a synthetic message, streamed.
        say({
          type: "stream_event",
          event: { type: "message_start", message: { model: "<synthetic>" } },
        })
        delta("Not logged in · Please run /login")
        say({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Not logged in",
          usage: { input_tokens: 0, output_tokens: 0 },
        })
        // Like the real CLI: the process stays until its input closes.
      }
      if (prompt.includes("FAIL")) {
        say({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: "Credit balance too low",
        })
        continue
      }
      say({ type: "system", subtype: "status", status: "requesting" })
      if (automation) delta("Checking first.")
      say({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Bash",
              input: { command: "ls -la" },
            },
          ],
        },
      })
      say({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: "file.txt",
            },
          ],
        },
      })
      delta("ses")
      delta(`sion-${turn}`)
      say({
        type: "result",
        subtype: "success",
        is_error: false,
        result: automation || "",
        usage: { input_tokens: 11, output_tokens: 2 },
      })
    }
  }
  process.exit(0)
}

// MSP and the app-server are JSON-RPC 2.0 over newline-delimited stdio.
type Rpc = { id?: number; method?: string; params?: Record<string, unknown> }
const send = (row: unknown) => process.stdout.write(`${JSON.stringify(row)}\n`)
const reply = (id: number, result: unknown) =>
  send({ jsonrpc: "2.0", id, result })
const refuse = (id: number, message: string) =>
  send({ jsonrpc: "2.0", id, error: { code: -32000, message } })
const note = (method: string, params: Record<string, unknown>) =>
  send({ jsonrpc: "2.0", method, params })

if (kind === "muse") {
  record({ argv: process.argv.slice(3) })
  let turn = 0
  let hung = false
  for await (const chunk of Bun.stdin.stream()) {
    for (const line of new TextDecoder().decode(chunk).split("\n")) {
      if (!line.trim()) continue
      const row = JSON.parse(line) as Rpc
      const params = row.params ?? {}
      if (!row.method) continue
      if (row.id === undefined) {
        // A notification from the bridge: only the cancel ends a turn.
        if (row.method === "turn/cancel")
          note("turn/completed", {
            sessionId: "ses_muse",
            turnId: `t${turn}`,
            terminal: "cancelled",
          })
        continue
      }
      const { id, method } = row
      if (method === "initialize") {
        reply(id, {
          experimentalApi: false,
          grantedCapabilities: ["sessionMcp"],
        })
      } else if (method === "model/list") {
        reply(id, {
          models: [
            {
              modelId: "muse-wonder-1.0",
              displayLabel: "Wonder",
              contextLimit: 900_000,
              outputLimit: 64_000,
              variants: ["low", "high"],
            },
          ],
        })
      } else if (method === "session/start") {
        const servers = (
          params.config as { mcpServers?: Record<string, unknown> } | undefined
        )?.mcpServers
        record({ sessionStart: params })
        // The real host's closed union: every entry names a transport it
        // knows, and nothing else (measured on Muse 1.4.28).
        const supported = (entry: unknown) => {
          const row = entry as Record<string, unknown> | null
          if (row?.transport === "stdio") return typeof row.command === "string"
          return (
            row?.transport === "streamableHttp" && typeof row.url === "string"
          )
        }
        if (servers && !Object.values(servers).every(supported)) {
          refuse(
            id,
            "invalid session/start config: mcpServers does not match the supported shape",
          )
          continue
        }
        if (servers?.dead) {
          refuse(id, "Required MCP server `dead` failed to start")
          continue
        }
        reply(id, { session: { sessionId: "ses_muse" }, viewCursor: "v1" })
      } else if (method === "turn/start") {
        turn++
        const prompt = (params.input as { text?: string }[])
          .map((item) => item.text)
          .join("")
        record({ prompt, turnStart: params })
        const turnId = `t${turn}`
        reply(id, {
          commandId: params.commandId,
          turnId,
          disposition: "started",
          startedNewTurn: true,
          status: "accepted",
        })
        if (automation) {
          note("item/started", {
            sessionId: "ses_muse", item: { kind: "agentMessage", itemId: "progress" },
          })
          note("item/delta", {
            sessionId: "ses_muse", itemId: "progress", delta: "Checking first.",
          })
        }
        note("item/started", {
          sessionId: "ses_muse",
          item: { kind: "agentMessage", itemId: `m${turn}` },
          viewCursor: "v2",
        })
        // HANG hangs once: a client that retries the same turn finds the
        // session answering it the second time.
        if (prompt.includes("HANG") && !hung) {
          hung = true
          continue
        }
        if (prompt.includes("FAIL") || prompt.includes("LOGOUT")) {
          note("turn/completed", {
            sessionId: "ses_muse",
            turnId,
            terminal: "failed",
            error: {
              kind: "modelError",
              message: "API error 402: Billing verification failed.",
            },
          })
          continue
        }
        note("item/started", {
          sessionId: "ses_muse",
          item: {
            kind: "toolCall",
            itemId: "tool1",
            tool: "bash",
            args: JSON.stringify({ command: "ls -la" }),
            title: "list files",
          },
          viewCursor: "v2b",
        })
        note("item/completed", {
          sessionId: "ses_muse",
          itemId: "tool1",
          item: { kind: "toolCall" },
          viewCursor: "v2c",
        })
        note("item/delta", {
          sessionId: "ses_muse",
          itemId: `m${turn}`,
          delta: automation ? automation.slice(0, 5) : "muse ",
          field: "text",
          viewCursor: "v3",
        })
        await Bun.sleep(400)
        // A reasoning item's delta is not the reply.
        note("item/started", {
          sessionId: "ses_muse",
          item: { kind: "reasoning", itemId: "r1" },
          viewCursor: "v3",
        })
        note("item/delta", {
          sessionId: "ses_muse",
          itemId: "r1",
          delta: "thinking…",
          viewCursor: "v4",
        })
        note("item/delta", {
          sessionId: "ses_muse",
          itemId: `m${turn}`,
          delta: automation ? automation.slice(5) : `turn-${turn}`,
          field: "text",
          viewCursor: "v5",
        })
        note("item/completed", {
          sessionId: "ses_muse",
          itemId: `m${turn}`,
          item: { kind: "agentMessage" },
          viewCursor: "v6",
        })
        note("turn/completed", {
          sessionId: "ses_muse",
          turnId,
          terminal: "completed",
        })
      } else {
        refuse(id, `stub refuses ${method}`)
      }
    }
  }
}

if (kind === "codex") {
  record({ argv: process.argv.slice(3) })
  let turn = 0
  for await (const chunk of Bun.stdin.stream()) {
    for (const line of new TextDecoder().decode(chunk).split("\n")) {
      if (!line.trim()) continue
      const row = JSON.parse(line) as Rpc
      if (!row.method) continue
      const { id, method } = row
      const params = row.params ?? {}
      if (id === undefined) {
        // turn/interrupt
        note("turn/completed", {
          threadId: "th1",
          turn: { id: `c${turn}`, status: "interrupted" },
        })
        continue
      }
      if (method === "initialize")
        reply(id, { userAgent: "stub", codexHome: "/tmp" })
      else if (method === "account/read")
        reply(
          id,
          process.env.STUB_CODEX_OUT
            ? { account: null }
            : { account: { email: "a@b.test" } },
        )
      else if (method === "model/list")
        reply(id, {
          data: [
            {
              model: "gpt-stub",
              displayName: "GPT Stub",
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "high" },
              ],
            },
            { model: "gpt-hidden", hidden: true },
          ],
        })
      else if (method === "config/read")
        reply(id, { config: { mcp_servers: {} } })
      else if (method === "skills/list")
        reply(id, {
          data: [{ cwd: (params.cwds as string[])[0], skills: [], errors: [] }],
        })
      else if (method === "thread/start") {
        record({ threadStart: params })
        reply(id, { thread: { id: "th1", sessionId: "ses_codex" } })
      } else if (method === "turn/start") {
        turn++
        const prompt = (params.input as { text?: string }[])
          .map((item) => item.text)
          .join("")
        record({ prompt, turnStart: params })
        const turnId = `c${turn}`
        note("turn/started", {
          threadId: "th1",
          turn: { id: turnId, status: "inProgress" },
        })
        reply(id, { turn: { id: turnId, status: "inProgress" } })
        if (prompt.includes("HANG")) continue
        if (prompt.includes("SANDBOX_ERR")) {
          note("turn/completed", {
            threadId: "th1",
            turn: {
              id: turnId,
              status: "failed",
              error: {
                message: "sandbox write failed",
                codexErrorInfo: "sandboxError",
              },
            },
          })
          continue
        }
        if (prompt.includes("FAIL")) {
          note("error", { error: { message: "Reconnecting... 1/5" } })
          note("turn/completed", {
            threadId: "th1",
            turn: {
              id: turnId,
              status: "failed",
              error: { message: "usage limit reached" },
            },
          })
          continue
        }
        const codexItem = (id: string, phase?: string, text?: string) =>
          note(text === undefined ? "item/started" : "item/completed", {
            threadId: "th1", turnId, item: { type: "agentMessage", id, phase, text },
          })
        if (automation) {
          codexItem("progress", "commentary")
          note("item/agentMessage/delta", {
            threadId: "th1", turnId, itemId: "progress", delta: "Checking first.",
          })
          codexItem("progress", "commentary", "Checking first.")
        }
        note("item/started", {
          threadId: "th1",
          turnId,
          item: {
            type: "commandExecution",
            id: "cmd1",
            command: "ls -la",
            status: "inProgress",
          },
        })
        note("item/completed", {
          threadId: "th1",
          turnId,
          item: {
            type: "commandExecution",
            id: "cmd1",
            command: "ls -la",
            status: "completed",
          },
        })
        if (automation) {
          if (prompt.includes("EMPTY_FINAL")) {
            codexItem("preliminary", undefined, automation)
            codexItem("answer", "final_answer", "")
          } else if (!prompt.includes("ONLY_PROGRESS")) {
            const phase = prompt.includes("UNPHASED") ? undefined : "final_answer"
            if (!prompt.includes("COMPLETED_ONLY")) {
              codexItem("answer", phase)
              for (const delta of [automation.slice(0, 5), automation.slice(5)])
                note("item/agentMessage/delta", { threadId: "th1", turnId, itemId: "answer", delta })
            }
            codexItem("answer", phase, automation)
          }
          note("turn/completed", { threadId: "th1", turn: { id: turnId, status: "completed" } })
          continue
        }
        note("item/agentMessage/delta", {
          threadId: "th1",
          turnId,
          itemId: "a1",
          delta: "co",
        })
        note("item/agentMessage/delta", {
          threadId: "th1",
          turnId,
          itemId: "a1",
          delta: `dex-${turn}`,
        })
        note("turn/completed", {
          threadId: "th1",
          turn: { id: turnId, status: "completed", error: null },
        })
      } else refuse(id, `stub refuses ${method}`)
    }
  }
}
