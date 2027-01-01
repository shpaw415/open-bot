// CLI subscription providers: Codex, Claude Code, Muse and Antigravity exposed
// to opencode as custom OpenAI-compatible providers through the in-desktop
// bridge (server.ts in this directory, copied into the image at
// /opt/open-bot/cli-bridge/). The CLIs are full agents, not model APIs:
// the bridge hands each opencode chat request to the CLI's headless mode
// and streams its text back as one assistant message. The CLI runs its
// own tool loop in the same workspace with the same PATH, so the ob-*
// CLIs stay reachable through its shell; opencode's own tools and the
// OpenViking plugin tools are not passed through. Plugin reviews use a
// separate wire model with CLI tools disabled (review.ts).
//
// This module is the single registry shared by the control plane
// (login/logout, auth sync, /api/providers), the image entrypoint
// (opencode.json provider entries, re-derived every boot by
// apply-config.ts from the same shapes below), and the bridge itself.

export const CLI_BRIDGE_PORT = 4760
// Set by control on both initial and resumed automation turns. The bridge
// selects a final reply from protocol events, never from user-supplied JSON.
export const CRON_FINAL_REPLY =
  "This automation publishes only your final reply. Keep progress updates separate."
export const CLI_BRIDGE_URL = `http://127.0.0.1:${CLI_BRIDGE_PORT}/v1`
// Dummy key written into opencode's auth.json while the CLI is logged in;
// opencode treats the entry as "connected" and passes it to the bridge,
// which ignores it (the CLI's own subscription login is the real auth).
export const CLI_BRIDGE_KEY = "open-bot-cli-bridge"

export type CliId = "claude-code" | "muse-code" | "antigravity" | "codex"

// How the bridge keeps a conversation with the CLI. Absent: one
// headless run per turn (the CLI is started over with the flattened
// thread). Present: one harness process per conversation, spoken to
// over the CLI's own stateful protocol (session.ts).
export type CliSession =
  // The Agent Client Protocol (Antigravity).
  | { kind: "acp" }
  // Claude Code's bidirectional stream-json.
  | { kind: "claude" }
  // Muse's session host (`muse serve`, MSP).
  | { kind: "muse" }
  // Codex's app-server.
  | { kind: "codex" }

export type CliModel = {
  // Model id inside the opencode provider entry. Bare ids must stay
  // unique across the CLI providers: the bridge routes on this alone.
  id: string
  name: string
  // Value for the CLI's --model flag; null omits the flag (CLI default).
  cliModel: string | null
  context: number
  output: number
  // Thinking-effort variant ids, forwarded to the CLI's effort flag.
  variants: string[]
}

export type CliProvider = {
  id: CliId
  label: string
  description: string
  bin: string
  // Env var the bridge checks first for the binary path (tests, overrides).
  binEnv: string
  loginArgs: string[]
  logoutArgs: string[]
  models: CliModel[]
  // The CLI publishes its own catalog (`agy models`), and it is both
  // plan-specific and revised often: what opencode offers is rebuilt from
  // what the signed-in account can use (discovery in antigravity.ts) and
  // `models` above is only the fallback.
  discover?: boolean
  // How this CLI's sign-in completes, shown on the Providers page.
  loginHint?: string
  session?: CliSession
}

// Models a CLI discovered for the signed-in account, by provider id.
export type DiscoveredModels = Partial<Record<CliId, CliModel[]>>

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"]
const MUSE_EFFORTS = ["low", "medium", "high", "xhigh", "max"]

// opencode counts context against these to decide when to compact; the
// bridge never forwards max_tokens (the CLI decides its own output size),
// so a conservative window only compacts early, never overflows.
export const CLI_MODEL_LIMIT = { context: 200_000, output: 32_000 }

// `agy models` slugs carry the thinking level in their name
// (gemini-4-hydrogen-high), so each one is its own model here with no
// effort variants. Fallback only: a signed-in desktop replaces the list
// with what the account actually offers.
function agyModel(slug: string, name: string): CliModel {
  return {
    id: slug,
    name,
    cliModel: slug,
    ...CLI_MODEL_LIMIT,
    variants: [],
  }
}

const ANTIGRAVITY_FALLBACK: CliModel[] = [
  agyModel("gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"),
  agyModel("gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"),
  agyModel("gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"),
  agyModel("gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"),
  agyModel("gemini-4-carbon-low", "Gemini 4 Carbon (Low)"),
  agyModel("gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"),
  agyModel("gemini-4-carbon-high", "Gemini 4 Carbon (High)"),
  agyModel("gemini-4-neon-low", "Gemini 4 Neon (Low)"),
  agyModel("gemini-4-neon-medium", "Gemini 4 Neon (Medium)"),
  agyModel("gemini-4-neon-high", "Gemini 4 Neon (High)"),
  agyModel("gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"),
  agyModel("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
  agyModel("gemini-pro-orchestrator-neon", "Orchestrator (Neon)"),
]

// Each Codex model carries its reasoning efforts as variants (the
// catalog reports them per model). Fallback only.
function codexModel(id: string, name: string): CliModel {
  return {
    id,
    name: `Codex · ${name}`,
    cliModel: id,
    ...CLI_MODEL_LIMIT,
    variants: ["low", "medium", "high", "xhigh"],
  }
}

export const cliProviders: CliProvider[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    description:
      "Claude Code CLI with your Anthropic subscription login (claude auth login). Runs its own agent loop in the workspace.",
    bin: "claude",
    binEnv: "OPEN_BOT_CLAUDE_BIN",
    loginArgs: ["auth", "login"],
    logoutArgs: ["auth", "logout"],
    session: { kind: "claude" },
    models: [
      {
        id: "opus",
        name: "Claude Code · Opus",
        cliModel: "opus",
        context: 200_000,
        output: 32_000,
        variants: CLAUDE_EFFORTS,
      },
      {
        id: "sonnet",
        name: "Claude Code · Sonnet",
        cliModel: "sonnet",
        context: 200_000,
        output: 32_000,
        variants: CLAUDE_EFFORTS,
      },
      {
        id: "haiku",
        name: "Claude Code · Haiku",
        cliModel: "haiku",
        context: 200_000,
        output: 32_000,
        variants: CLAUDE_EFFORTS,
      },
    ],
  },
  {
    id: "muse-code",
    label: "Muse",
    description:
      "Muse CLI with your Meta subscription login (muse login). Runs its own agent loop in the workspace.",
    bin: "muse",
    binEnv: "OPEN_BOT_MUSE_BIN",
    loginArgs: ["login"],
    logoutArgs: ["logout"],
    session: { kind: "muse" },
    models: [
      {
        id: "default",
        name: "Muse · Default",
        cliModel: null,
        context: 200_000,
        output: 32_000,
        variants: MUSE_EFFORTS,
      },
    ],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    description:
      "Google Antigravity CLI with your Google account sign-in (agy login): the Gemini models your Google AI plan includes. Runs its own agent loop in the workspace.",
    bin: "agy",
    binEnv: "OPEN_BOT_AGY_BIN",
    // Both are the desktop launcher's (images/opencode/agy.sh): the sign-in
    // is `agy acp --login`, the sign-out the ACP `logout` method.
    loginArgs: ["login"],
    logoutArgs: ["logout"],
    session: { kind: "acp" },
    discover: true,
    loginHint:
      "Open the sign-in link, sign in with your Google account, then paste the authorization code shown on the page.",
    models: ANTIGRAVITY_FALLBACK,
  },
  {
    id: "codex",
    label: "Codex",
    description:
      "Codex CLI with your ChatGPT subscription login (codex login). Runs its own agent loop in the workspace.",
    bin: "codex",
    binEnv: "OPEN_BOT_CODEX_BIN",
    loginArgs: ["login", "--device-auth"],
    logoutArgs: ["logout"],
    session: { kind: "codex" },
    // `codex app-server` lists the models the account may use
    // (discovery in harness.ts); `models` is only the fallback.
    discover: true,
    loginHint:
      "Copy the one-time code, open the sign-in link, sign in with your ChatGPT account, and enter the code on the page.",
    models: [
      codexModel("gpt-6.2-sol", "GPT-6.2-Sol"),
      codexModel("gpt-6.2", "GPT-6.2"),
    ],
  },
]

export function isCliProviderId(value: unknown): value is CliId {
  return cliProviders.some((item) => item.id === value)
}

export function cliProviderById(id: string): CliProvider | undefined {
  return cliProviders.find((item) => item.id === id)
}

export type CliRoute = { provider: CliProvider; model: CliModel }

// The bridge receives the bare model id from opencode's OpenAI-compatible
// call. Accept (and strip) a "<provider>/" prefix defensively. A model the
// CLI published for this account routes like a registered one.
export function routeCliModel(
  modelId: string,
  discovered: DiscoveredModels = {},
): CliRoute | null {
  const bare = modelId.includes("/")
    ? (modelId.split("/").slice(1).join("/") ?? modelId)
    : modelId
  if (bare.startsWith(REVIEW_PREFIX)) return null
  for (const provider of cliProviders) {
    const model =
      provider.models.find((item) => item.id === bare) ??
      discovered[provider.id]?.find((item) => item.id === bare)
    if (model) return { provider, model }
  }
  return null
}

// The models opencode offers for a provider: what the CLI published for
// this account when anybody has discovered them, the registry otherwise.
export function cliModelsFor(
  provider: CliProvider,
  discovered: DiscoveredModels = {},
): CliModel[] {
  const found = discovered[provider.id]
  return found?.length ? found : provider.models
}

// The opencode.json `.provider` entries for every CLI. No apiKey in
// options on purpose: connected state comes from the auth.json entry the
// control plane syncs from the CLI's real login state.
export const PROVIDER_TIMEOUT_MS = 30 * 60_000

// Provider errors that mean a metered limit, not a refusal: the same turn
// can run again once the limit lifts (#65).
export const PROVIDER_LIMIT =
  /usage limit|rate.?limit|quota|too many requests|\b429\b/i

const MAX_TIMEOUT_MS = 24 * 60 * 60_000

export function parsePositiveMs(
  raw: string | undefined,
  fallback: number,
): number {
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 1
    ? Math.min(Math.floor(n), MAX_TIMEOUT_MS)
    : fallback
}

// Fixed wire messages shared by the isolated bridge and council diagnostics.
// Never forward CLI error strings or excerpts of the review history.
export const reviewReplayErrors = {
  review_checkpoint_failed:
    "The isolated review could not verify a page checkpoint or preserve its blockers. Check council status and resume on unchanged source.",
  review_history_limit:
    "Isolated review history exceeded 1 MiB before a verdict. Resume with narrower reads using offset and limit.",
  review_replay_failed:
    "The isolated CLI failed on a large review. Check provider context and sign-in, then resume with narrower reads using offset and limit.",
  review_auth_required:
    "Isolated review sign-in expired or failed. Re-authenticate the CLI provider in Config -> Providers, then resume on unchanged source.",
  review_cli_outdated:
    "Installed CLI does not support isolated plugin reviews. Update and rebuild the desktop image before resuming.",
  review_isolation_failed:
    "Isolated review could not confirm tool-free read-only isolation. Update the desktop image or check CLI settings before resuming.",
  review_rate_limited:
    "Isolated review hit a provider rate limit or usage limit. Wait for the limit to reset, then resume on unchanged source.",
  review_timeout:
    "Isolated review timed out before finishing. Resume on unchanged source with narrower reads using offset and limit.",
  review_invalid_read_request:
    "Isolated review requested an invalid or out-of-scope file read. Resume on unchanged source.",
  review_cli_unavailable:
    "Isolated review CLI could not start or exited unexpectedly. Check the desktop image and provider status before resuming.",
  review_cli_turn_failed:
    "Isolated review CLI failed to complete the review turn. Check provider status and resume on unchanged source.",
  review_bridge_failed:
    "Isolated review failed in the desktop CLI bridge. Check sign-in and update the desktop image before resuming.",
} as const

// A separate wire model makes review dispatch fail closed even on a desktop
// that predates isolated review. Never select this mode from chat text.
export const REVIEW_PREFIX = "ob-review-v1-"
export function cliReviewId(provider: string, model: string) {
  if (
    (provider !== "codex" && provider !== "claude-code") ||
    !/^[a-zA-Z0-9][\w.+-]*$/.test(model) ||
    model.startsWith(REVIEW_PREFIX)
  )
    return null
  return `${REVIEW_PREFIX}${provider}-${model}`
}

export function routeReviewModel(
  id: string,
  discovered: DiscoveredModels,
): CliRoute | null {
  for (const provider of cliProviders) {
    if (provider.id !== "codex" && provider.id !== "claude-code") continue
    const model = cliModelsFor(provider, discovered).find(
      (m) => cliReviewId(provider.id, m.id) === id,
    )
    if (model?.cliModel) return { provider, model }
  }
  return null
}

export function opencodeCliProviderConfig(discovered: DiscoveredModels = {}) {
  const out: Record<string, unknown> = {}
  for (const provider of cliProviders) {
    const models: Record<string, unknown> = {}
    for (const model of cliModelsFor(provider, discovered)) {
      if (model.id.startsWith(REVIEW_PREFIX)) continue
      const variants: Record<string, unknown> = {}
      for (const variant of model.variants) {
        variants[variant] = { reasoningEffort: variant }
      }
      models[model.id] = {
        name: model.name,
        limit: { context: model.context, output: model.output },
        variants,
      }
      const reviewId = cliReviewId(provider.id, model.id)
      if (reviewId && model.cliModel)
        models[reviewId] = {
          name: `${model.name} (plugin review)`,
          limit: { context: model.context, output: model.output },
          tool_call: true,
        }
    }
    out[provider.id] = {
      npm: "@ai-sdk/openai-compatible",
      name: `${provider.label} (subscription)`,
      api: CLI_BRIDGE_URL,
      options: {
        baseURL: CLI_BRIDGE_URL,
        // opencode aborts a provider request that sends no headers, or
        // no stream chunk, for 5 minutes. An agent that works through
        // tool calls says nothing for far longer than that (measured: a
        // turn killed at 300 s and retried from zero), so the window is
        // widened here and the bridge's keep-alive covers the stream.
        headerTimeout: PROVIDER_TIMEOUT_MS,
        chunkTimeout: PROVIDER_TIMEOUT_MS,
        // The harness's tool calls reach the thread as reasoning
        // (the CLI runs its own loop; opencode sees one message).
        includeReasoning: true,
      },
      models,
    }
  }
  return out
}

// Appended to the system prompt handed to the CLI: the desktop contract
// carries over (OpenViking arrives as the same MCP server opencode uses,
// skills are synced into the CLI's own skill roots, ob-* CLIs are on
// PATH); only opencode-native surfaces stay behind.
// opencode lists every skill it knows in the system prompt — 716 on a
// desktop, ~273 000 characters, nine tenths of what a bridged turn is
// told — for an agent that loads them with its own `skill` tool. A
// harness needs none of that list: the same skills are mirrored into
// its own skill roots (CLI_SKILL_ROOTS) and it lists them itself, so
// the block is left out of what the harness is told. A system prompt
// without the markers is passed as it is.
export const SKILLS_BLOCK_START = "<available_skills>"
export const SKILLS_BLOCK_END = "</available_skills>"
const SKILLS_LEAD_IN = "Skills provide specialized instructions"
export const SKILLS_NOTE =
  "Use the skills in your session catalog within the thread personality’s scope."

export function trimSkillsIndex(system: string): string {
  const start = system.indexOf(SKILLS_BLOCK_START)
  const end = system.indexOf(SKILLS_BLOCK_END)
  // Not a block, or the block is not closed: leave the prompt alone.
  if (start < 0 || end < start) return system
  // The sentence opencode puts in front of its list goes with it.
  const leadIn = system.lastIndexOf(SKILLS_LEAD_IN, start)
  const from = leadIn >= 0 && start - leadIn <= 400 ? leadIn : start
  const before = system.slice(0, from).trimEnd()
  const after = system.slice(end + SKILLS_BLOCK_END.length).trimStart()
  return [before, SKILLS_NOTE, after].filter(Boolean).join("\n")
}

export const CLI_ADAPTER_NOTE = [
  "Bridge note: you are answering as the open-bot desktop agent through a CLI bridge.",
  "Use only skills and MCP tools available in this session and permitted by the thread personality.",
  "Use openviking_* tools only when available and in scope. The ob-* CLIs are on PATH for your shell tool.",
  "opencode-native tools (task subagents) are unavailable — use your own equivalents. Work in the current directory.",
  "Prior messages and tool results are context. Follow the latest user request and send one final message.",
  "Other agents may have changed the shared workspace. Check current state before repeating an action, especially one with side effects.",
].join(" ")

export type FlatImage = { mediaType: string; dataBase64: string }
export type FlattenedRequest = {
  system: string
  prompt: string
  images: FlatImage[]
}

type ChatPart = Record<string, unknown>
type ChatMessageLike = {
  role?: string
  content?: unknown
  name?: string
  tool_call_id?: string
  tool_calls?: unknown
}

function partText(part: ChatPart, images: FlatImage[]): string {
  if (part.type === "text" && typeof part.text === "string") return part.text
  if (part.type === "image_url") {
    const url = (part.image_url as { url?: unknown } | undefined)?.url
    if (typeof url === "string") {
      const match = /^data:([^;,]+)[^,]*,(.+)$/s.exec(url)
      if (match) {
        images.push({
          mediaType: match[1] ?? "image/png",
          dataBase64: match[2] ?? "",
        })
        return "[image attached]"
      }
      return `[image: ${url.slice(0, 120)}]`
    }
  }
  if (part.type === "image") return "[image attached]"
  if (typeof part.text === "string") return part.text
  return ""
}

function messageText(message: ChatMessageLike, images: FlatImage[]): string {
  if (typeof message.content === "string") return message.content
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        part && typeof part === "object"
          ? partText(part as ChatPart, images)
          : "",
      )
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

const TOOL_RESULT_CAP = 4000

// A fresh session gets the available history. A returning one gets only
// the missing exchanges. Neither should replay a previous tool request.
export function flattenMessages(
  messages: unknown,
  handoff = false,
): FlattenedRequest {
  const list: ChatMessageLike[] = Array.isArray(messages)
    ? (messages as ChatMessageLike[])
    : []
  const images: FlatImage[] = []
  const toolNames = new Map<string, string>()
  const systemParts: string[] = []
  const turns: { role: string; text: string }[] = []
  for (const message of list) {
    const role = typeof message.role === "string" ? message.role : "user"
    let text = messageText(message, images)
    if (role === "tool") {
      const name = message.name || toolNames.get(message.tool_call_id ?? "")
      // Keep both the start and the final diagnostic of long command output.
      if (text.length > TOOL_RESULT_CAP) {
        const gap = "\n[… tool output truncated …]\n"
        const tail = 1000
        text =
          text.slice(0, TOOL_RESULT_CAP - tail - gap.length) +
          gap +
          text.slice(-tail)
      }
      text = `[tool result${name ? ` from ${name}` : ""}] ${text}`
    }
    if (role === "assistant" && Array.isArray(message.tool_calls)) {
      const names = message.tool_calls
        .map((call) => {
          const name = call?.function?.name
          if (typeof name !== "string") return ""
          if (typeof call.id === "string") toolNames.set(call.id, name)
          return name
        })
        .filter(Boolean)
      if (names.length)
        text = `${text}\n[assistant called tools: ${names.join(", ")}]`.trim()
    }
    if (!text.trim()) continue
    if (role === "system") systemParts.push(text)
    else turns.push({ role, text })
  }
  const system = [...systemParts.map(trimSkillsIndex), CLI_ADAPTER_NOTE].join(
    "\n\n",
  )
  if (turns.length <= 1) {
    return { system, prompt: turns[0]?.text ?? "", images }
  }
  const label = (role: string) =>
    role === "assistant" ? "Assistant" : role === "tool" ? "Tool" : "User"
  const heading = handoff
    ? "Conversation since your last reply"
    : "Conversation so far"
  const latest = turns.at(-1)?.role === "user" ? turns.pop() : undefined
  const transcript = turns
    .map((turn) => `${label(turn.role)}: ${turn.text}`)
    .join("\n\n")
  return {
    system,
    prompt: `${heading}:\n\n${transcript}\n\n${latest ? `Current user request:\nUser: ${latest.text}` : "Continue as the assistant."}`,
    images,
  }
}

// opencode names a new thread with a request of its own to the
// session's model. On an agent harness that request is a whole session —
// a second agent process, the subscription's quota, half a minute — for
// one line, so the title is taken from what the user asked instead.
// Null when the request is not that one.
export const TITLE_SYSTEM_PREFIX = "You are a title generator."
export const TITLE_MAX = 50

export function localTitle(system: string, firstMessage: string) {
  if (!system.startsWith(TITLE_SYSTEM_PREFIX)) return null
  const line =
    firstMessage
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean) ?? ""
  const clean = line
    .replace(/[#*`>_~|]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!clean) return null
  if (clean.length <= TITLE_MAX) return clean
  const cut = clean.slice(0, TITLE_MAX).replace(/\s+\S*$/, "")
  return `${cut || clean.slice(0, TITLE_MAX)}…`
}

// The usage opencode must account for is its own thread's: what it
// sent and what it keeps. A harness's reported usage also counts the
// harness's own system prompt, its skills and every tool result it read
// — none of which opencode holds — so taken as-is it made opencode
// compact a small thread after an agentic turn and nudge it to continue
// (measured: one tool call, then a compaction and two more turns).
// The thread's size is estimated from its text; the harness's own
// numbers go to the log.
export const CHARS_PER_TOKEN = 4

export function threadUsage(messages: unknown, reply: string) {
  let chars = 0
  for (const message of Array.isArray(messages)
    ? (messages as ChatMessageLike[])
    : []) {
    const role = typeof message.role === "string" ? message.role : ""
    if (!["system", "user", "assistant", "tool"].includes(role)) continue
    chars += messageText(message, []).length
  }
  return {
    promptTokens: Math.ceil(chars / CHARS_PER_TOKEN),
    completionTokens: Math.ceil(reply.length / CHARS_PER_TOKEN),
  }
}

export type CliEvent = {
  delta?: string
  // Full assistant text from a non-streamed message event (fallback when
  // the CLI emits no partial deltas).
  assistantText?: string
  result?: {
    text: string
    isError: boolean
    // The CLI's own words for a failed run, when it gives any.
    error?: string
    usage?: { promptTokens: number; completionTokens: number }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

// One line of `claude -p --output-format stream-json --include-partial-messages`.
export function parseClaudeLine(line: string): CliEvent | null {
  let event: Record<string, unknown>
  try {
    event = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (event.type === "stream_event") {
    const inner = asRecord(event.event)
    const delta = asRecord(inner?.delta)
    if (inner?.type === "content_block_delta" && delta?.type === "text_delta") {
      return typeof delta.text === "string" ? { delta: delta.text } : null
    }
    return null
  }
  if (event.type === "assistant") {
    const message = asRecord(event.message)
    const content = Array.isArray(message?.content) ? message.content : []
    const text = content
      .map((block) => {
        const row = asRecord(block)
        return row?.type === "text" && typeof row.text === "string"
          ? row.text
          : ""
      })
      .filter(Boolean)
      .join("")
    return text ? { assistantText: text } : null
  }
  if (event.type === "result") {
    const usage = asRecord(event.usage)
    const promptTokens =
      num(usage?.input_tokens) +
      num(usage?.cache_read_input_tokens) +
      num(usage?.cache_creation_input_tokens)
    return {
      result: {
        text: typeof event.result === "string" ? event.result : "",
        isError:
          event.is_error === true ||
          (typeof event.subtype === "string" && event.subtype !== "success"),
        usage: usage
          ? { promptTokens, completionTokens: num(usage.output_tokens) }
          : undefined,
      },
    }
  }
  return null
}

// One line of `muse exec --json` (MSP JSONL). Text arrives as
// run.output.delta payloads; non-JSON banner lines are skipped.
export function parseMuseLine(line: string): CliEvent | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return null
  let event: Record<string, unknown>
  try {
    event = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }
  if (event.payload_type !== "run.output.delta") return null
  const payload = asRecord(event.payload)
  return typeof payload?.text === "string" && payload.text
    ? { delta: payload.text }
    : null
}

// One line of `agy --output-format stream-json`: an `init` event, then
// `step_update` events (an `agent_response` step carries `text_delta`
// fragments), then one `result`. Usage counts the whole run:
// `input_tokens` already includes the cached read and `output_tokens` the
// thinking tokens.
export function parseAntigravityLine(line: string): CliEvent | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return null
  let event: Record<string, unknown>
  try {
    event = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }
  if (event.event === "step_update") {
    const step = asRecord(event.step_update)
    return step?.step_type === "agent_response" &&
      typeof step.text_delta === "string" &&
      step.text_delta
      ? { delta: step.text_delta }
      : null
  }
  if (event.event !== "result") return null
  const result = asRecord(event.result)
  if (!result) return null
  const usage = asRecord(result.usage)
  return {
    result: {
      text: typeof result.response === "string" ? result.response : "",
      isError: result.status !== "SUCCESS",
      error:
        typeof result.error === "string" && result.error
          ? result.error
          : undefined,
      usage: usage
        ? {
            promptTokens: num(usage.input_tokens),
            completionTokens: num(usage.output_tokens),
          }
        : undefined,
    },
  }
}

export function looksLoggedOut(text: string): boolean {
  return /not logged in|please run \/login|run `?muse login|no (saved )?credential|authentication required|authentication failed|please sign in|not logged into antigravity/i.test(
    text,
  )
}

// Broader auth-failure classifier for explicit error frames and RPC rejections
// during isolated reviews (HTTP 401, expired OAuth/session tokens, invalid key).
// Never run this against normal non-error assistant prose.
export function looksAuthFailure(text: string): boolean {
  return (
    looksLoggedOut(text) ||
    /\b401\b|\bunauthorized\b|\bunauthenticated\b|invalid[ _]api[ _]key|token[_ ]?expired|session expired|access token.*expired|refresh[_ ]token|log out and sign in|re-?authenticate|re-?login|run `?codex login|run `?claude auth login/i.test(
      text,
    )
  )
}

export function completionChunk(
  id: string,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

export function usageChunk(
  id: string,
  model: string,
  usage: { promptTokens: number; completionTokens: number },
) {
  return {
    ...completionChunk(id, model, {}, null),
    choices: [],
    usage: {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.promptTokens + usage.completionTokens,
    },
  }
}

export function completionBody(
  id: string,
  model: string,
  text: string,
  usage?: { promptTokens: number; completionTokens: number },
  // What the harness did before it replied, one line per tool call.
  reasoning?: string,
) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: usage?.promptTokens ?? 0,
      completion_tokens: usage?.completionTokens ?? 0,
      total_tokens: (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
    },
  }
}

export type McpServerShape =
  | {
      kind: "stdio"
      command: string
      args: string[]
      env: Record<string, string>
    }
  | { kind: "http"; url: string; headers: Record<string, string> }

function stringMap(value: unknown): Record<string, string> {
  const record = asRecord(value)
  if (!record) return {}
  return Object.fromEntries(
    Object.entries(record).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  )
}

// opencode's mcp map in a neutral shape both CLIs can consume. Unknown
// shapes are dropped, never guessed.
export function mcpServersFromOpencode(
  opencodeConfig: unknown,
): Record<string, McpServerShape> {
  const mcp = asRecord(asRecord(opencodeConfig)?.mcp)
  if (!mcp) return {}
  const servers: Record<string, McpServerShape> = {}
  for (const [name, raw] of Object.entries(mcp)) {
    const entry = asRecord(raw)
    if (!entry || entry.enabled === false) continue
    if (entry.type === "local" && Array.isArray(entry.command)) {
      const command = entry.command.filter(
        (item): item is string => typeof item === "string",
      )
      if (!command.length) continue
      servers[name] = {
        kind: "stdio",
        command: command[0] ?? "",
        args: command.slice(1),
        env: stringMap(entry.environment),
      }
    } else if (entry.type === "remote" && typeof entry.url === "string") {
      servers[name] = {
        kind: "http",
        url: entry.url,
        headers: stringMap(entry.headers),
      }
    }
  }
  return servers
}

// The desktop's OpenViking as a direct streamable-HTTP MCP entry — the
// same server opencode reaches through the plugin's stdio proxy.
// OPENVIKING_API_KEY in the desktop is already the scoped user key,
// whose Bearer form the /mcp endpoint takes.
export function openVikingMcpServer(
  env: Record<string, string | undefined>,
): McpServerShape | null {
  const key = env.OPENVIKING_API_KEY?.trim()
  const explicit = env.OPENVIKING_MCP_URL?.trim()
  const base = env.OPENVIKING_URL?.trim().replace(/\/+$/, "")
  const url = explicit || (base ? `${base}/mcp` : "")
  if (!url || !key) return null
  return {
    kind: "http",
    url,
    headers: { Authorization: `Bearer ${key}` },
  }
}

// The scope a persona gives a thread, as the control plane writes it
// into the prompt for an agent that runs its own tools (personas.ts,
// harnessScopeTag): which skills it may load and which MCP servers it
// may talk to. Null means unrestricted; an empty list, nothing. opencode's
// permission rules reach only its own skill loader and tool map, so a
// harness is told the scope in its instructions and held to it here.
export type PersonaScope = {
  skills: string[] | null
  mcp: string[] | null
}

export function parsePersonaScope(messages: unknown): PersonaScope | null {
  const list = Array.isArray(messages) ? messages : []
  for (const message of list as ChatMessageLike[]) {
    if (message.role !== "system") continue
    const tag = /<open-bot-persona-scope([^>]*)\/>/.exec(
      messageText(message, []),
    )
    if (!tag) continue
    // An attribute that is absent means unrestricted; an empty one, nothing.
    const names = (name: string) => {
      const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag[1])
      return match
        ? match[1].trim()
          ? match[1].trim().split(/\s+/)
          : []
        : null
    }
    return { skills: names("skills"), mcp: names("mcp") }
  }
  return null
}

// What changes a session when the scope does: a thread whose persona was
// narrowed reopens its session instead of continuing a wider one.
export function personaScopeKey(scope: PersonaScope | undefined) {
  if (!scope) return ""
  return `${scope.skills?.join(",") ?? "*"}|${scope.mcp?.join(",") ?? "*"}`
}

const THREAD_SESSION_RE =
  /This thread's screen id \(also your session id, for ob-thread --from\) is ([A-Za-z0-9_-]{1,128})\./

export function threadSessionIdFromSystem(system: string): string {
  return THREAD_SESSION_RE.exec(system)?.[1] ?? ""
}

// The servers a scope lets a harness talk to.
export function scopeMcpServers<T>(
  servers: Record<string, T>,
  allowed: string[] | null | undefined,
): Record<string, T> {
  if (!allowed) return servers
  const keep = new Set(allowed)
  return Object.fromEntries(
    Object.entries(servers).filter(([name]) => keep.has(name)),
  )
}

// Why a tool call reaches into a skill the thread's persona does not
// allow, or null. A harness without a skill loader (Antigravity reads its
// skills as files) is refused the calls that name a skill directory
// outside the list; a call naming no known skill is left alone.
export function skillRefusal(
  toolCall: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  known: ReadonlySet<string>,
): string | null {
  let text = ""
  try {
    text = JSON.stringify(
      [toolCall.title, toolCall.name, toolCall.rawInput, toolCall.args].filter(
        (value) => value !== undefined,
      ),
    )
  } catch {
    return null
  }
  for (const match of text.matchAll(/skills\/([A-Za-z0-9._-]+)/g)) {
    const name = match[1]
    if (known.has(name) && !allowed.has(name))
      return `the skill "${name}" is outside this personality's scope`
  }
  const input = toolCall.rawInput as Record<string, unknown> | undefined
  const named = input?.skill ?? input?.skillName
  if (
    /skill/i.test(String(toolCall.name ?? "")) &&
    typeof named === "string" &&
    known.has(named) &&
    !allowed.has(named)
  )
    return `the skill "${named}" is outside this personality's scope`
  return null
}

// User/plugin MCP servers from opencode.json plus OpenViking, which wins
// its own name: the on-disk entry (when present) is opencode's stdio
// proxy, and both CLIs do better talking to the server directly. A
// scope's list keeps only the servers it allows.
export function bridgeMcpServers(
  opencodeConfig: unknown,
  env: Record<string, string | undefined>,
  allowed?: string[] | null,
): Record<string, McpServerShape> {
  const servers = mcpServersFromOpencode(opencodeConfig)
  const viking = openVikingMcpServer(env)
  if (viking) servers.openviking = viking
  return scopeMcpServers(servers, allowed)
}

function claudeServerEntry(server: McpServerShape): Record<string, unknown> {
  if (server.kind === "stdio") {
    return {
      command: server.command,
      args: server.args,
      ...(Object.keys(server.env).length ? { env: server.env } : {}),
    }
  }
  return {
    type: "http",
    url: server.url,
    ...(Object.keys(server.headers).length ? { headers: server.headers } : {}),
  }
}

// Claude Code's --mcp-config payload for the bridge server set.
export function claudeMcpConfig(
  opencodeConfig: unknown,
  env: Record<string, string | undefined> = {},
  allowed?: string[] | null,
): string | null {
  const servers = bridgeMcpServers(opencodeConfig, env, allowed)
  if (Object.keys(servers).length === 0) return null
  const mcpServers: Record<string, unknown> = {}
  for (const [name, server] of Object.entries(servers)) {
    mcpServers[name] = claudeServerEntry(server)
  }
  return JSON.stringify({ mcpServers })
}

export type MuseMcpPlan = {
  // `-c mcpServers.<name>=<json>` pairs for one exec run.
  args: string[]
  // Secret values referenced as ${VAR} leaves inside those JSON values;
  // the spawn env must carry them or muse refuses the run.
  env: Record<string, string>
  names: string[]
}

const MUSE_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/

// Muse reads MCP servers from settings.json `mcpServers`; the bridge
// passes them per run with `-c mcpServers.<name>=…` so the user's own
// settings stay untouched. Muse refuses literal secrets in -c values:
// header and env values travel as whole-value ${VAR} references backed
// by the returned env. Names muse cannot address are skipped.
export function museMcpPlan(
  servers: Record<string, McpServerShape>,
  exclude: ReadonlySet<string> = new Set(),
): MuseMcpPlan {
  const args: string[] = []
  const env: Record<string, string> = {}
  const names: string[] = []
  let secretIndex = 0
  const secret = (value: string) => {
    const name = `OPEN_BOT_MCP_S${secretIndex++}`
    env[name] = value
    return `\${${name}}`
  }
  for (const [name, server] of Object.entries(servers)) {
    if (!MUSE_SERVER_NAME.test(name) || exclude.has(name)) continue
    const entry: Record<string, unknown> =
      server.kind === "stdio"
        ? {
            command: server.command,
            args: server.args,
            ...(Object.keys(server.env).length
              ? {
                  env: Object.fromEntries(
                    Object.entries(server.env).map(([key, value]) => [
                      key,
                      secret(value),
                    ]),
                  ),
                }
              : {}),
          }
        : {
            url: server.url,
            ...(Object.keys(server.headers).length
              ? {
                  headers: Object.fromEntries(
                    Object.entries(server.headers).map(([key, value]) => [
                      key,
                      secret(value),
                    ]),
                  ),
                }
              : {}),
          }
    args.push("-c", `mcpServers.${name}=${JSON.stringify(entry)}`)
    names.push(name)
  }
  return { args, env, names }
}

// Extra skill roots opencode loads beside ~/.config/opencode/skills
// (the OpenViking plugin registers its bundled skills here). The bridge
// mirrors them into each CLI's own skill root before a run.
export function opencodeSkillPaths(opencodeConfig: unknown): string[] {
  const paths = asRecord(asRecord(opencodeConfig)?.skills)?.paths
  if (!Array.isArray(paths)) return []
  return paths.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  )
}

// Muse treats a settings MCP server that fails startup as a fatal run
// error naming the server; the bridge drops the named server and
// retries so one dead server cannot take every muse turn down with it.
export function museFailedMcpServer(text: string): string | null {
  const match = /Required MCP server `([^`]+)` failed/.exec(text)
  return match?.[1] ?? null
}

// Antigravity takes no MCP servers per run (`--settings` rejects
// `mcpServers`): they live in ~/.gemini/config/mcp_config.json, whose
// document this builds — the shape `agy mcp add` writes.
export function antigravityMcpDocument(
  servers: Record<string, McpServerShape>,
) {
  const mcpServers: Record<string, unknown> = {}
  for (const [name, server] of Object.entries(servers)) {
    mcpServers[name] =
      server.kind === "stdio"
        ? {
            command: server.command,
            args: server.args,
            ...(Object.keys(server.env).length ? { env: server.env } : {}),
          }
        : {
            serverUrl: server.url,
            ...(Object.keys(server.headers).length
              ? { headers: server.headers }
              : {}),
          }
  }
  return { mcpServers }
}

// Merge the CLI provider entries into an opencode.json document. The
// entrypoint re-applies this every boot (apply-config.ts) so registry
// changes land without a config migration; user entries under other
// provider ids are preserved, ours win their own ids.
export function mergeCliProviderConfig(
  config: unknown,
  discovered: DiscoveredModels = {},
) {
  const root = asRecord(config) ?? {}
  const existing = asRecord(root.provider) ?? {}
  return {
    ...root,
    provider: { ...existing, ...opencodeCliProviderConfig(discovered) },
  }
}

export type CliModelRef = { id: string; name: string }

export type CliStatus = {
  id: CliId
  label: string
  installed: boolean
  loggedIn: boolean
  account: string | null
  // The catalog a discovering CLI last published for this account.
  models?: CliModelRef[]
}

// cli-status.sh key per provider. An image that predates a provider
// simply omits its row: the provider reports not installed.
const CLI_STATUS_KEYS: Record<CliId, string> = {
  "claude-code": "claudeCode",
  "muse-code": "museCode",
  antigravity: "antigravity",
  codex: "codex",
}

const MAX_DISCOVERED_MODELS = 200

function discoveredModels(value: unknown): CliModelRef[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const out: CliModelRef[] = []
  for (const item of value) {
    const row = asRecord(item)
    if (typeof row?.id !== "string" || !row.id) continue
    out.push({
      id: row.id,
      name: typeof row.name === "string" && row.name ? row.name : row.id,
    })
    if (out.length >= MAX_DISCOVERED_MODELS) break
  }
  return out.length ? out : undefined
}

// opencode reports keyless custom providers as connected even when the
// CLI behind them is logged out, so /api/models filters CLI models by
// the probed login state. A null status (probe unavailable) keeps the
// models: the bridge's own login error is clearer than a vanished entry.
export function filterCliModels<
  T extends { providerID: string; modelID?: string },
>(models: T[], status: CliStatus[] | null): T[] {
  const loggedIn = new Set(
    status?.filter((row) => row.loggedIn).map((row) => row.id),
  )
  return models.filter(
    (model) =>
      !isCliProviderId(model.providerID) ||
      (!model.modelID?.startsWith(REVIEW_PREFIX) &&
        (!status || loggedIn.has(model.providerID))),
  )
}

// Parse cli-status.sh output into the /api/providers shape.
export function parseCliStatus(raw: unknown): CliStatus[] | null {
  const root = asRecord(raw)
  if (!root) return null
  const rows = Object.fromEntries(
    cliProviders.map((provider) => [
      provider.id,
      asRecord(root[CLI_STATUS_KEYS[provider.id]]),
    ]),
  ) as Record<CliId, Record<string, unknown> | null>
  if (cliProviders.every((provider) => !rows[provider.id])) return null
  return cliProviders.map((provider) => {
    const row = rows[provider.id]
    const models = discoveredModels(row?.models)
    return {
      id: provider.id,
      label: provider.label,
      installed: row?.installed === true,
      loggedIn: row?.loggedIn === true,
      account:
        typeof row?.account === "string" && row.account ? row.account : null,
      ...(models ? { models } : {}),
    }
  })
}
