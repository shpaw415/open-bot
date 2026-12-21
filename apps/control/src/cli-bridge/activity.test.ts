import { expect, test } from "bun:test"
import {
  acpActivity,
  activityWriter,
  claudeActivity,
  codexActivity,
  headlessActivity,
  museActivity,
} from "./activity"

function capture() {
  const lines: string[] = []
  const { emit } = activityWriter((line) => lines.push(line))
  return { lines, emit }
}
test("concurrent calls keep separate ids and only publish sanitized terminal updates", () => {
  const { lines, emit } = capture()
  const call = {
    id: "sensitive",
    type: "commandExecution",
    command: "never publish",
  }
  codexActivity("item/started", call, emit)
  codexActivity("item/started", call, emit)
  codexActivity(
    "item/started",
    { ...call, id: "another", type: "mcpToolCall", server: "sensitive" },
    emit,
  )
  codexActivity(
    "item/completed",
    { ...call, id: "another", type: "mcpToolCall", status: "completed" },
    emit,
  )
  codexActivity("item/completed", { ...call, exitCode: 1 }, emit)
  codexActivity("item/completed", call, emit)
  codexActivity("item/started", { type: "reasoning" }, emit)
  expect(lines.map((line) => JSON.parse(line.slice(10)))).toEqual([
    { id: "1", tool: "bash", title: "Run command", status: "running" },
    { id: "2", tool: "mcp", title: "Call MCP tool", status: "running" },
    { id: "2", tool: "mcp", title: "Call MCP tool", status: "completed" },
    { id: "1", tool: "bash", title: "Run command", status: "error" },
  ])
})
test("tool failures use the same display record on ACP, Claude, and Muse", () => {
  const { lines, emit } = capture()
  acpActivity({ toolCallId: 1, kind: "read", title: "private" }, emit)
  acpActivity({ toolCallId: 1, status: "failed" }, emit)
  claudeActivity(
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: 2, name: "private" }] },
    },
    emit,
  )
  claudeActivity(
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: 2, is_error: true }],
      },
    },
    emit,
  )
  museActivity("item/started", { item: { kind: "toolCall", id: 3 } }, emit)
  museActivity(
    "item/completed",
    { item: { kind: "toolCall", id: 3, status: "failed" } },
    emit,
  )
  expect(lines).toHaveLength(6)
  expect(lines.join("")).not.toContain("private")
  expect(lines.filter((line) => line.includes('"error"'))).toHaveLength(3)
})
test("headless adapters use the same sanitized activity and enforce bounds", () => {
  const { lines, emit } = capture()
  headlessActivity(
    "claude-code",
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "a", name: "Read" }] },
    }),
    emit,
  )
  headlessActivity(
    "muse-code",
    JSON.stringify({
      payload_type: "run.tool.started",
      payload: { id: "b", name: "write_file" },
    }),
    emit,
  )
  headlessActivity(
    "antigravity",
    JSON.stringify({
      event: "step_update",
      step_update: { step_id: "c", step_type: "run_command" },
    }),
    emit,
  )
  expect(lines.map((line) => JSON.parse(line.slice(10)).tool)).toEqual([
    "read",
    "edit",
    "bash",
  ])
  for (let id = 0; id < 2000; id++)
    emit({ id, tool: "tool", status: "running" })
  expect(lines).toHaveLength(1000)
})
test("Muse reports terminal failures and non-toolCall work with its protocol names", () => {
  const { lines, emit } = capture()
  for (const [id, kind, status] of [
    ["1", "webSearch", "completed"],
    ["2", "userShell", "rejected"],
    ["3", "subagent", "timedOut"],
  ]) {
    museActivity("item/completed", { item: { kind, id, status } }, emit)
  }
  expect(
    lines.map((line) => {
      const { tool, status } = JSON.parse(line.slice(10))
      return [tool, status]
    }),
  ).toEqual([
    ["web", "completed"],
    ["bash", "error"],
    ["task", "error"],
  ])
})

test("only a short command prefix enters activity, never tool output, scripts or credentials", () => {
  for (const command of [
    "curl -H 'Authorization: Bearer hidden' https://example.org",
    "cd /home/agent && git clone https://name:hidden@example.org/repo",
    "echo hidden",
    "printf hidden",
    "API_KEY=hidden npm test",
    "python3 -c 'print(\"hidden\")'",
    "cat <<EOF\nhidden\nEOF",
    "node run.js --password hidden",
    "git config user.name hidden",
    "rg sk-hidden",
    "ls -la\ncat hidden",
    "pwd && ob-secret get hidden",
    "bash -lc 'curl --user bob:hidden'",
    "git status --short\u001b[31mhidden",
    "docker login -u hidden",
    "cat .env.hidden",
    "ls /tmp/\u202ehidden",
  ]) {
    const { emit, lines } = capture()
    codexActivity(
      "item/started",
      {
        type: "commandExecution",
        id: "hidden",
        command,
        aggregatedOutput: "hidden",
      },
      emit,
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain("hidden")
  }
})

test("file activity projects paths, never contents or arbitrary MCP inputs", () => {
  const { emit, lines } = capture()
  codexActivity(
    "item/completed",
    {
      type: "fileChange",
      id: 1,
      changes: [{ path: "src/demo.ts", diff: "hidden" }],
    },
    emit,
  )
  claudeActivity(
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: 2,
            name: "Read",
            input: { file_path: "/home/agent/notes.md", text: "hidden" },
          },
        ],
      },
    },
    emit,
  )
  museActivity(
    "item/started",
    { item: { kind: "userShell", id: 3, commandText: "pwd && ls -la" } },
    emit,
  )
  codexActivity(
    "item/started",
    {
      type: "mcpToolCall",
      id: 4,
      arguments: { command: "ls hidden", path: "hidden.txt" },
    },
    emit,
  )
  expect(lines.map((line) => JSON.parse(line.slice(10)).preview)).toEqual([
    "src/demo.ts",
    "/home/agent/notes.md",
    "pwd && ls -la",
    undefined,
  ])
  expect(lines.join("")).not.toContain("hidden")
})

test("ACP may provide command input after a start, without duplicating the work step", () => {
  const { emit, lines } = capture()
  acpActivity({ toolCallId: 1, kind: "execute", title: "hidden" }, emit)
  acpActivity({ toolCallId: 1, rawInput: { CommandLine: "git status" } }, emit)
  acpActivity({ toolCallId: 1, rawInput: { CommandLine: "pwd" } }, emit)
  acpActivity({ toolCallId: 1, status: "completed" }, emit)
  expect(
    lines.map((line) => {
      const { id, status, preview } = JSON.parse(line.slice(10))
      return [id, status, preview]
    }),
  ).toEqual([
    ["1", "running", undefined],
    ["1", "running", "git status"],
    ["1", "completed", "git status"],
  ])
})

test("Muse parses only complete bounded MSP arguments and accepts a later update", () => {
  const { emit, lines } = capture()
  const item = {
    itemId: "i",
    kind: "toolCall",
    tool: "bash",
    bashTitle: "hidden",
  }
  museActivity(
    "item/started",
    { item: { ...item, args: '{"command":"ls hidden"' } },
    emit,
  )
  for (const args of [
    JSON.stringify({ command: "ls hidden", description: "x".repeat(16384) }),
    "null",
    "ls hidden",
    JSON.stringify({ command: "ls -la", description: "hidden" }),
  ])
    museActivity("item/updated", { item: { ...item, args } }, emit)
  museActivity("item/completed", { item }, emit)
  museActivity(
    "item/completed",
    {
      item: {
        ...item,
        itemId: "j",
        tool: "read_file",
        args: '{"path":"src/index.ts"}',
      },
    },
    emit,
  )
  expect(lines.map((line) => JSON.parse(line.slice(10)).preview)).toEqual([
    undefined,
    "ls -la",
    "ls -la",
    "src/index.ts",
  ])
  expect(lines.join("")).not.toContain("hidden")
})

test("Muse exec only takes command metadata from a final Bash result for an announced tool", () => {
  const { emit, lines } = capture()
  const task = (task_id: string, kind: string, fields = {}) =>
    headlessActivity(
      "muse-code",
      JSON.stringify({
        payload_type: `task.lifecycle.${kind}`,
        payload: {
          kind: "task_lifecycle",
          event: { task_id, kind, ...fields },
        },
      }),
      emit,
    )
  const chunk = JSON.stringify({
    chunk_id: "exec-1-1",
    command: "git status",
    terminal_status: "completed",
    exit_code: 0,
    output: "hidden",
  })
  task("m", "proposed", { task_kind: "model.meta.response" })
  task("m", "completed")
  task("a", "proposed", { task_kind: "tool.bash" })
  task("a", "output", { chunk: '{"command":"ls hidden"}', final_result: true })
  task("a", "output", {
    chunk: chunk.replace("git status", "ls hidden"),
    final_result: false,
  })
  task("a", "output", { chunk, final_result: true })
  task("a", "completed")
  task("b", "proposed", { task_kind: "tool.mcp__example" })
  task("b", "output", { chunk, final_result: true })
  task("b", "failed")
  expect(
    lines.map((line) => {
      const { tool, status, preview } = JSON.parse(line.slice(10))
      return [tool, status, preview]
    }),
  ).toEqual([
    ["bash", "running", undefined],
    ["bash", "running", "git status"],
    ["bash", "completed", "git status"],
    ["mcp", "running", undefined],
    ["mcp", "error", undefined],
  ])
  expect(lines.join("")).not.toContain("hidden")
})

test("Antigravity accepts late ACP kind and input, file locations and one-shot step states", () => {
  const { emit, lines } = capture()
  acpActivity({ toolCallId: "a", title: "hidden" }, emit)
  acpActivity({ toolCallId: "a", kind: "execute" }, emit)
  acpActivity({ toolCallId: "a", rawInput: '{"CommandLine":"pwd"}' }, emit)
  acpActivity({ toolCallId: "a", status: "completed" }, emit)
  acpActivity(
    { toolCallId: "b", kind: "read", locations: [{ path: "src/index.ts" }] },
    emit,
  )
  for (const state of ["ACTIVE", "DONE"])
    headlessActivity(
      "antigravity",
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 3,
          step_type: "tool",
          tool_name: "run_command",
          command_line: "ls -la",
          state,
          text_delta: "hidden",
        },
      }),
      emit,
    )
  expect(
    lines.map((line) => {
      const { id, tool, status, preview } = JSON.parse(line.slice(10))
      return [id, tool, status, preview]
    }),
  ).toEqual([
    ["1", "tool", "running", undefined],
    ["1", "bash", "running", "pwd"],
    ["1", "bash", "completed", "pwd"],
    ["2", "read", "running", "src/index.ts"],
    ["3", "bash", "running", "ls -la"],
    ["3", "bash", "completed", "ls -la"],
  ])
  expect(lines.join("")).not.toContain("hidden")
})
