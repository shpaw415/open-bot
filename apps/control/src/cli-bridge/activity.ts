import { stepPreview } from "./step-preview"

// These are display events. They must never enter the model's tool_calls
// array, which would ask OpenCode to execute the same action a second time.
export const stepTitles = {
  bash: "Run command",
  read: "Read file",
  edit: "Edit files",
  search: "Search files",
  web: "Search web",
  mcp: "Call MCP tool",
  task: "Run subagent",
  skill: "Load skill",
  tool: "Use tool",
} as const

type Tool = keyof typeof stepTitles
type Status = "running" | "completed" | "error"
export type Activity = {
  id: unknown
  tool?: Tool
  status: Status
  input?: unknown
}
type Emit = (event: Activity) => void

// Never use untrusted tool names as labels.
export function toolKind(name: unknown): Tool {
  if (typeof name !== "string") return "tool"
  const key = name.toLowerCase()
  if (key.startsWith("mcp__") || key === "mcptoolcall") return "mcp"
  switch (key) {
    case "bash":
    case "usershell":
    case "shell":
    case "execute":
    case "commandexecution":
    case "exec_command":
    case "run_command":
      return "bash"
    case "read":
    case "read_file":
    case "view_file":
      return "read"
    case "edit":
    case "write":
    case "multiedit":
    case "delete":
    case "move":
    case "apply_patch":
    case "filechange":
    case "write_file":
      return "edit"
    case "grep":
    case "glob":
    case "search":
    case "list_directory":
      return "search"
    case "websearch":
    case "webfetch":
    case "fetch":
    case "web_search":
      return "web"
    case "task":
    case "subagent":
    case "agent":
    case "collabagenttoolcall":
      return "task"
    case "skill":
    case "read_skill":
    case "load_skill":
      return "skill"
    default:
      return "tool"
  }
}

export function toolFailed(item: Record<string, unknown>) {
  return (
    item.is_error === true ||
    item.isError === true ||
    !!item.error ||
    (typeof item.exitCode === "number" && item.exitCode !== 0) ||
    /^(failed|error|rejected|timedOut|declined|cancelled|canceled|denied|aborted|interrupted)$/i.test(
      String(item.status ?? item.terminal ?? item.state),
    )
  )
}

// Only project a known field, never serialize a tool input or output.
function previewOf(tool: Tool, input: unknown) {
  if (!input || typeof input !== "object") return
  const fields = input as Record<string, unknown>
  return stepPreview(
    tool,
    tool === "bash"
      ? (fields.command ??
          fields.cmd ??
          fields.CommandLine ??
          fields.command_line)
      : (fields.file_path ??
          fields.filePath ??
          fields.path ??
          fields.Path ??
          fields.AbsolutePath ??
          fields.TargetFile),
  )
}

export function activityWriter(write?: (line: string) => void) {
  const steps = new Map<
    unknown,
    { id: string; tool: Tool; status: Status; preview?: string }
  >()
  return {
    get size() {
      return steps.size
    },
    emit({ id, tool, status, input }: Activity) {
      const key =
        typeof id === "number" ||
        (typeof id === "string" && id.length > 0 && id.length <= 512)
          ? id
          : Symbol()
      let step = steps.get(key)
      if (step) {
        if (step.status !== "running") return
        // Some providers first announce a call and supply its input later.
        if (step.tool === "tool" && tool) step.tool = tool
        const preview = step.preview ?? previewOf(step.tool, input)
        if (status === "running" && preview === step.preview) return
        step.preview = preview
        step.status = status
      } else {
        if (!tool || steps.size >= 1000) return
        step = {
          id: String(steps.size + 1),
          tool,
          status,
          preview: previewOf(tool, input),
        }
        steps.set(key, step)
      }
      write?.(
        `[ob-step] ${JSON.stringify({ ...step, title: stepTitles[step.tool] })}`,
      )
    },
  }
}

export function claudeActivity(raw: Record<string, unknown>, emit: Emit) {
  const content = (raw.message as { content?: unknown } | null)?.content
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (raw.type === "assistant" && block?.type === "tool_use")
      emit({
        id: block.id,
        tool: toolKind(block.name),
        input: block.input,
        status: "running",
      })
    if (raw.type === "user" && block?.type === "tool_result")
      emit({
        id: block.tool_use_id,
        status: toolFailed(block) ? "error" : "completed",
      })
  }
}

export function codexActivity(
  method: string,
  item: Record<string, unknown> | undefined,
  emit: Emit,
) {
  if (!item || (method !== "item/started" && method !== "item/completed"))
    return
  switch (item.type) {
    case "commandExecution":
    case "fileChange":
    case "webSearch":
    case "mcpToolCall":
    case "collabAgentToolCall":
    case "imageView":
    case "imageGeneration":
    case "tool":
    case "dynamicToolCall":
      emit({
        id: item.id,
        input:
          item.type === "commandExecution"
            ? item
            : item.type === "fileChange" && Array.isArray(item.changes)
              ? item.changes[0]
              : (item.arguments ?? item.input),
        tool: toolKind(
          item.type === "dynamicToolCall" || item.type === "tool"
            ? (item.tool ?? item.name)
            : item.type,
        ),
        status:
          method === "item/started"
            ? "running"
            : toolFailed(item) || item.success === false
              ? "error"
              : "completed",
      })
  }
}

// MSP tool calls carry verbatim JSON in args, which may be incomplete or
// malformed. Only project named fields from a bounded, parsed object.
function museInput(item: Record<string, unknown>) {
  if (item.kind === "userShell")
    return { command: item.commandText ?? item.command }
  const args = item.args ?? item.input ?? item.arguments ?? item
  return typeof args === "string" ? parseObject(args) : args
}

function parseObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || value.length > 16_384) return
  try {
    const parsed = JSON.parse(value)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed
  } catch {
    // Keep the fallback title.
  }
  return
}

export function museActivity(
  method: string,
  row: Record<string, unknown>,
  emit: Emit,
) {
  const item = row.item as Record<string, unknown> | undefined
  if (
    !item ||
    !["item/started", "item/updated", "item/completed"].includes(method)
  )
    return
  if (
    !["toolCall", "webSearch", "userShell", "subagent"].includes(
      String(item.kind),
    )
  )
    return
  emit({
    id: item.itemId ?? item.id ?? row.itemId,
    input: museInput(item),
    tool: toolKind(item.tool ?? item.toolName ?? item.name ?? item.kind),
    status:
      method !== "item/completed"
        ? "running"
        : toolFailed(item) || toolFailed(row)
          ? "error"
          : "completed",
  })
}

export function acpActivity(update: Record<string, unknown>, emit: Emit) {
  const status = toolFailed(update)
    ? "error"
    : update.status === "completed"
      ? "completed"
      : "running"
  const tool = toolKind(update.kind ?? update.name)
  const location = Array.isArray(update.locations)
    ? update.locations[0]
    : undefined
  emit({
    id: update.toolCallId,
    tool,
    input:
      typeof update.rawInput === "string"
        ? parseObject(update.rawInput)
        : (update.rawInput ?? location),
    status,
  })
}

// Muse exec 1.5 reports tasks for both tools and internal model work.
// Only a tool proposal can open a row. Subsequent task events without
// a matching proposal are ignored by the writer.
function museTask(event: Record<string, unknown>, emit: Emit) {
  const id = event.task_id
  if (typeof id !== "string" || !id) return
  if (
    event.kind === "proposed" &&
    typeof event.task_kind === "string" &&
    event.task_kind.startsWith("tool.")
  ) {
    emit({ id, tool: toolKind(event.task_kind.slice(5)), status: "running" })
  } else if (event.kind === "output" && event.final_result === true) {
    // The final Bash envelope echoes the command beside stdout. Never
    // look inside stdout, ordinary chunks or the duplicate tool.result.
    const result = parseObject(event.chunk)
    if (
      typeof result?.chunk_id === "string" &&
      typeof result.command === "string" &&
      typeof result.terminal_status === "string"
    )
      emit({
        id,
        input: { command: result.command },
        status: toolFailed({
          status: result.terminal_status,
          exitCode: result.exit_code,
        })
          ? "error"
          : "running",
      })
  } else if (event.kind === "completed" || toolFailed({ status: event.kind })) {
    emit({ id, status: event.kind === "completed" ? "completed" : "error" })
  }
}

// The optional one-shot transports have no session notifications.
export function headlessActivity(provider: string, line: string, emit: Emit) {
  if (!line.trimStart().startsWith("{")) return
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(line)
  } catch {
    return
  }
  if (provider === "claude-code") claudeActivity(raw, emit)
  if (provider === "muse-code") {
    if (typeof raw.method === "string" && raw.params)
      museActivity(raw.method, raw.params as Record<string, unknown>, emit)
    const payload = raw.payload as Record<string, unknown> | undefined
    if (
      payload?.kind === "task_lifecycle" &&
      payload.event &&
      typeof payload.event === "object"
    )
      museTask(payload.event as Record<string, unknown>, emit)
    if (
      payload &&
      typeof raw.payload_type === "string" &&
      /^run\.tool(?:_call)?\.(started|completed|failed)$/.test(raw.payload_type)
    ) {
      emit({
        id: payload.tool_call_id ?? payload.id,
        input: museInput(payload),
        tool: toolKind(payload.tool ?? payload.name ?? payload.tool_name),
        status: raw.payload_type.endsWith(".started")
          ? "running"
          : raw.payload_type.endsWith(".failed") || toolFailed(payload)
            ? "error"
            : "completed",
      })
    }
  }
  if (provider === "antigravity" && raw.event === "step_update") {
    const step = raw.step_update as Record<string, unknown> | undefined
    if (
      step &&
      (step.step_type === "tool_call" ||
        step.step_type === "tool" ||
        toolKind(step.step_type) !== "tool")
    )
      emit({
        id: step.step_id ?? step.step_index ?? raw.step_index,
        input: step.rawInput ?? step.raw_input ?? step.input ?? step,
        tool: toolKind(step.tool_name ?? step.step_type),
        status: toolFailed(step)
          ? "error"
          : step.status === "completed" || step.state === "DONE"
            ? "completed"
            : "running",
      })
  }
}
