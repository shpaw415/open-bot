// The desktop bridge exposes each CLI harness to OpenCode as a chat
// provider. Prefer the conversation protocol, with optional one-shot
// transports for CLIs that support them. Tool events are display only.

import { createHash } from "node:crypto"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { acpActivity, activityWriter, headlessActivity } from "./activity"
import {
  type AcpHooks,
  AntigravityAuthError,
  type AntigravitySession,
  openAntigravitySession,
  rememberedCliModels,
  syncAntigravityMcp,
} from "./antigravity"
import {
  continuationOf,
  handoffOf,
  replyFingerprint,
  resentOf,
  threadMessages,
} from "./conversation"
import {
  errorStageOf,
  harnessTransports,
  rememberedHarnessModels,
} from "./harness"
import { claudeScope, museScopeArgs, skillFilePrompt } from "./launch-scope"
import {
  bridgeMcpServers,
  CLI_BRIDGE_PORT,
  type CliEvent,
  type CliId,
  type CliRoute,
  type CliSession,
  claudeMcpConfig,
  cliModelsFor,
  cliProviders,
  completionBody,
  completionChunk,
  CRON_FINAL_REPLY,
  flattenMessages,
  localTitle,
  looksLoggedOut,
  type MuseMcpPlan,
  museFailedMcpServer,
  museMcpPlan,
  opencodeSkillPaths,
  type PersonaScope,
  parseAntigravityLine,
  parseClaudeLine,
  parseMuseLine,
  parsePersonaScope,
  parsePositiveMs,
  personaScopeKey,
  routeCliModel,
  REVIEW_PREFIX,
  routeReviewModel,
  scopeMcpServers,
  skillRefusal,
  TITLE_SYSTEM_PREFIX,
  threadSessionIdFromSystem,
  threadUsage,
  usageChunk,
} from "./providers"
import { ReviewReplayError, reviewStep } from "./review"
import {
  SessionAuthError,
  type SessionBlock,
  type SessionHandle,
  type SessionOpenOptions,
  type SessionTransport,
  SessionTurnError,
} from "./session"
import {
  parseClaudeRateLimitPayload,
  readActiveAccountMarker,
  readDesktopUsageCache,
  recordDesktopUsageSnapshot,
  refreshDesktopSubscriptionUsage,
} from "./subscription-usage"

type Usage = { promptTokens: number; completionTokens: number }

export type BridgeOptions = {
  port?: number
  hostname?: string
  workspace?: string
  env?: Record<string, string | undefined>
  logPath?: string | null
}

function logLine(path: string | null, row: Record<string, unknown>) {
  if (!path) return
  try {
    mkdirSync(join(homedir(), ".open-bot"), { recursive: true })
    appendFileSync(path, `${JSON.stringify({ ts: Date.now(), ...row })}\n`)
  } catch {
    // logging must never fail a request
  }
}

function binFor(route: CliRoute, env: Record<string, string | undefined>) {
  return env[route.provider.binEnv] || route.provider.bin
}

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
}

type PreparedRun = {
  args: string[]
  stdin?: string
  // Extra spawn env (muse MCP secret leaves referenced from -c values).
  env?: Record<string, string>
  cleanup: () => void
}

function tempFile(tag: string, ext: string, bytes: Uint8Array | string) {
  const path = join(
    "/tmp",
    `ob-cli-bridge-${tag}-${process.pid}-${Math.floor(Math.random() * 1e9)}.${ext}`,
  )
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" })
  return path
}

function opencodeConfigPath(env: Record<string, string | undefined>) {
  return (
    env.OPEN_BOT_OPENCODE_CONFIG ??
    join(homedir(), ".config", "opencode", "opencode.json")
  )
}

function readOpencodeConfig(env: Record<string, string | undefined>): unknown {
  try {
    return JSON.parse(readFileSync(opencodeConfigPath(env), "utf8"))
  } catch {
    return null
  }
}

// Each CLI discovers skills in its own root; the desktop's skills live
// in opencode's roots (seed skills, user skills, plugin-registered
// paths). Mirror them over so trigger-word discovery works the same in
// every agent. Custom skills stored in OpenViking are not on disk by
// design — those load through the OpenViking MCP tools, as in opencode.
const CLI_SKILL_ROOTS: Record<CliId, string> = {
  "claude-code": ".claude/skills",
  "muse-code": ".agents/skills",
  antigravity: ".gemini/antigravity-cli/skills",
  // Codex's own user skills directory.
  codex: ".agents/skills",
}

// One line of the CLI's stream → a bridge event. Only the CLIs with a
// headless run have one.
const LINE_PARSERS: Partial<Record<CliId, (line: string) => CliEvent | null>> =
  {
    "claude-code": parseClaudeLine,
    "muse-code": parseMuseLine,
    antigravity: parseAntigravityLine,
  }
const parseNothing = () => null

export function syncCliSkills(opts: {
  home: string
  config: unknown
  only?: CliId
}): Partial<Record<CliId, string[]>> {
  const sources = [
    join(opts.home, ".config", "opencode", "skills"),
    ...opencodeSkillPaths(opts.config),
  ]
  const available = new Map<string, string>()
  for (const source of sources) {
    let entries: string[] = []
    try {
      entries = readdirSync(source)
    } catch {
      continue
    }
    for (const name of entries) {
      if (existsSync(join(source, name, "SKILL.md"))) {
        available.set(name, join(source, name))
      }
    }
  }
  const statePath = join(opts.home, ".open-bot", "cli-skill-sync.json")
  let previous: Record<string, string[]> = {}
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as {
      targets?: Record<string, string[]>
    }
    if (parsed.targets) previous = parsed.targets
  } catch {
    previous = {}
  }
  const targets: Record<string, string[]> = { ...previous }
  const synced: Partial<Record<CliId, string[]>> = {}
  for (const provider of cliProviders) {
    if (opts.only && provider.id !== opts.only) continue
    const root = join(opts.home, CLI_SKILL_ROOTS[provider.id])
    const names: string[] = []
    for (const [name, from] of available) {
      try {
        mkdirSync(root, { recursive: true })
        cpSync(from, join(root, name), { recursive: true, force: true })
        names.push(name)
      } catch {
        // one unreadable skill must not block the rest (or the turn)
      }
    }
    // Drop skills the sync used to manage that left the source roots;
    // skills the user installed natively in the CLI root stay untouched.
    for (const stale of previous[root] ?? []) {
      if (!available.has(stale)) {
        rmSync(join(root, stale), { recursive: true, force: true })
      }
    }
    targets[root] = names
    synced[provider.id] = names
  }
  try {
    mkdirSync(join(opts.home, ".open-bot"), { recursive: true })
    writeFileSync(statePath, JSON.stringify({ targets }))
  } catch {
    // state is an optimization for deletions, never load-bearing
  }
  return synced
}

function prepareClaude(
  route: CliRoute,
  flat: ReturnType<typeof flattenMessages>,
  effort: string | undefined,
  env: Record<string, string | undefined>,
  config: unknown,
  scope?: PersonaScope,
): PreparedRun {
  const temps: string[] = []
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode",
    "bypassPermissions",
  ]
  if (route.model.cliModel) args.push("--model", route.model.cliModel)
  if (effort) args.push("--effort", effort)
  const scoped = claudeScope(flat.system, env, scope)
  args.push(...scoped.args)
  if (scoped.prompt) {
    const file = tempFile("system", "txt", scoped.prompt)
    temps.push(file)
    args.push("--system-prompt-file", file)
  }
  const mcp = claudeMcpConfig(config, env, scope?.mcp)
  if (mcp) {
    const file = tempFile("claude-mcp", "json", mcp)
    temps.push(file)
    args.push("--mcp-config", file)
  }
  let prompt = flat.prompt
  flat.images.forEach((image, index) => {
    const file = tempFile(
      `image-${index}`,
      IMAGE_EXT[image.mediaType] ?? "png",
      Buffer.from(image.dataBase64, "base64"),
    )
    temps.push(file)
    prompt += `\n\n[attached image ${index + 1}: ${file} — open it with your file reading tool]`
  })
  return {
    args,
    stdin: prompt,
    cleanup: () => {
      for (const file of temps) rmSync(file, { force: true })
    },
  }
}

function prepareMuse(
  route: CliRoute,
  flat: ReturnType<typeof flattenMessages>,
  effort: string | undefined,
  workspace: string,
  plan: MuseMcpPlan,
): PreparedRun {
  const temps: string[] = []
  const args = [
    "exec",
    "--json",
    "--yolo",
    "--no-session-log",
    "--disable-reminders",
    "--workspace",
    workspace,
    ...plan.args,
  ]
  if (route.model.cliModel) args.push("--model", route.model.cliModel)
  if (effort) args.push("--reasoning-effort", effort)
  for (const [index, image] of flat.images.entries()) {
    const file = tempFile(
      `image-${index}`,
      IMAGE_EXT[image.mediaType] ?? "png",
      Buffer.from(image.dataBase64, "base64"),
    )
    temps.push(file)
    args.push("--image", file)
  }
  // muse exec has no system-prompt flag; the system text leads the prompt.
  const prompt = flat.system
    ? `System instructions:\n${flat.system}\n\n---\n\n${flat.prompt}`
    : flat.prompt
  const file = tempFile("prompt", "txt", prompt)
  temps.push(file)
  args.push("--prompt-file", file)
  return {
    args,
    env: plan.env,
    cleanup: () => {
      for (const item of temps) rmSync(item, { force: true })
    },
  }
}

// Settings for one run only (`--settings` is never saved): nobody can
// answer a headless prompt, so artifact reviews never wait, and the
// agent's file tools reach the whole home the way the ob-* CLIs on PATH
// already do. The workspace is trusted for the same reason.
function antigravitySettings(workspace: string) {
  return JSON.stringify({
    allowNonWorkspaceAccess: true,
    artifactReviewPolicy: "always-proceed",
    trustedWorkspaces: [workspace],
  })
}

function prepareAntigravity(
  route: CliRoute,
  flat: ReturnType<typeof flattenMessages>,
  workspace: string,
): PreparedRun {
  const temps: string[] = []
  const args = [
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    // The transcript is sent as typed: a message that happens to start
    // with "/" must not run as a command.
    "--disable-slash-commands",
  ]
  if (route.model.cliModel) args.push("--model", route.model.cliModel)
  args.push("--settings", antigravitySettings(workspace))
  // The CLI has no system-prompt flag; the system text leads the prompt.
  let prompt = flat.system
    ? `System instructions:\n${flat.system}\n\n---\n\n${flat.prompt}`
    : flat.prompt
  // Its stdin protocol takes text blocks only, so an image travels as a
  // file for the CLI's own reading tool.
  flat.images.forEach((image, index) => {
    const file = tempFile(
      `image-${index}`,
      IMAGE_EXT[image.mediaType] ?? "png",
      Buffer.from(image.dataBase64, "base64"),
    )
    temps.push(file)
    prompt += `\n\n[attached image ${index + 1}: ${file} — open it with your file reading tool]`
  })
  return {
    args,
    // The prompt rides stdin: Linux caps a single argv entry at 128 KB,
    // far below what a long transcript needs.
    stdin: `${prompt}\n`,
    cleanup: () => {
      for (const item of temps) rmSync(item, { force: true })
    },
  }
}

// ---- One harness process per conversation -------------------------------
//
// T3 Code's shape for subscription harnesses: Claude Code, Muse, Codex
// and Antigravity each keep a stateful process per conversation, so the
// harness keeps its own context — the files it read, the commands it
// ran — and a follow-up turn is one small prompt instead of the
// flattened thread and a cold start. Which conversation a request
// belongs to is read from the dashboard session ID in the system prompt
// and the turns it holds (conversation.ts). Each harness uses its own
// protocol (session.ts, harness.ts, antigravity.ts).
//
// Nothing here is certain to work on every harness version, so a turn
// that fails on this path before its first token is served by the
// headless run below; the trace in the log line says which one answered.

// Each conversation is a harness process (hundreds of MB resident), and
// the desktop's memory is capped: a few at a time, dropped when idle.
const MAX_CONVERSATIONS = 3
const CONVERSATION_IDLE_MS = 15 * 60_000
const CANCEL_SETTLE_MS = 5000
// How often a silent stream says it is still there.
const KEEPALIVE_MS = 15_000

type SessionConversation = {
  // Fingerprints of the turns the harness holds, the reply it gave
  // last included.
  turns: string[]
  session: SessionHandle | null
  // What the session fixed at startup (a model or effort that is a
  // process flag); empty when it can change per turn.
  key: string
  hooks: AcpHooks
  busy: boolean
  lastUsed: number
  // The skills a scoped agent was refused on the running turn.
  refused: string[]
}

// Conversations by provider: one pool per harness.
type ConversationPool = Map<string, SessionConversation[]>

const conversationView = (conversations: SessionConversation[]) =>
  conversations.map((item) => ({
    turns: item.turns,
    busy: item.busy,
    live: item.session?.live === true,
  }))

async function closeConversation(conversation: SessionConversation) {
  const session = conversation.session
  conversation.session = null
  if (session) await session.close().catch(() => null)
}

function sweepConversations(
  pool: ConversationPool,
  now = Date.now(),
  idleMs = CONVERSATION_IDLE_MS,
) {
  for (const conversations of pool.values()) {
    for (const conversation of [...conversations]) {
      if (conversation.busy || !conversation.session) continue
      const idle = now - conversation.lastUsed >= idleMs
      if (conversation.session.live && !idle) continue
      conversations.splice(conversations.indexOf(conversation), 1)
      void closeConversation(conversation)
    }
  }
}

// ACP content blocks: the message's text and its images as the bytes the
// agent reads itself (no temporary file to name in the prompt).
function contentBlocks(content: unknown): SessionBlock[] {
  const blocks: SessionBlock[] = []
  if (typeof content === "string") {
    if (content) blocks.push({ type: "text", text: content })
    return blocks
  }
  if (!Array.isArray(content)) return blocks
  for (const part of content) {
    const row = part as {
      type?: unknown
      text?: unknown
      image_url?: { url?: unknown }
    } | null
    if (row?.type === "text" && typeof row.text === "string" && row.text) {
      blocks.push({ type: "text", text: row.text })
      continue
    }
    const url = row?.type === "image_url" ? row.image_url?.url : undefined
    const match =
      typeof url === "string" ? /^data:([^;,]+)[^,]*,(.+)$/s.exec(url) : null
    if (match)
      blocks.push({ type: "image", data: match[2], mimeType: match[1] })
  }
  return blocks
}

// What a new conversation is told first: the thread so far, with the
// system instructions in front unless the harness already holds them.
// The images travel as the bytes the harness reads itself.
function catchUpBlocks(
  flat: ReturnType<typeof flattenMessages>,
  systemHeld: boolean,
): SessionBlock[] {
  const prompt = systemHeld
    ? flat.prompt
    : `System instructions:\n${flat.system}\n\n---\n\n${flat.prompt}`
  return [
    ...contentBlocks(prompt),
    ...flat.images.map((image) => ({
      type: "image" as const,
      data: image.dataBase64,
      mimeType: image.mediaType,
    })),
  ]
}

// The transports that are not ACP, by session kind (harness.ts).
const HARNESS_TRANSPORTS: Partial<
  Record<CliSession["kind"], SessionTransport>
> = harnessTransports

// Antigravity's ACP session in the runner's contract. The text arrives
// through the conversation's ACP hooks, which forward to onDelta.
const acpHandle = (agent: AntigravitySession): SessionHandle => ({
  get live() {
    return agent.live
  },
  onDelta: undefined,
  async prompt(blocks) {
    const result = await agent.client.request<{
      stopReason?: unknown
      usage?: Record<string, unknown>
    }>("session/prompt", { sessionId: agent.sessionId, prompt: blocks })
    const usage = result?.usage
    const count = (key: string) => {
      const value = usage?.[key]
      return typeof value === "number" && Number.isFinite(value) ? value : 0
    }
    return {
      stopReason:
        typeof result?.stopReason === "string" ? result.stopReason : undefined,
      // This agent's inputTokens leaves the cached read out (T3 Code's
      // reading of the same counters), so the prompt is the sum.
      usage: usage
        ? {
            promptTokens: count("inputTokens") + count("cachedReadTokens"),
            completionTokens: count("outputTokens"),
          }
        : undefined,
    }
  },
  setModel: (model) => agent.setModel(model),
  cancel: () => {
    agent.client.notify("session/cancel", { sessionId: agent.sessionId })
  },
  close: () => agent.close(),
})

type SessionAsk = SessionOpenOptions & {
  hooks: AcpHooks
  // The skills a scoped agent was refused on the running turn.
  refused: string[]
}

function sessionKeyFor(
  provider: CliRoute["provider"],
  opts: SessionOpenOptions,
  threadSessionId: string,
  skills: string[],
) {
  const base =
    provider.session?.kind === "acp"
      ? personaScopeKey(opts.scope)
      : (provider.session?.kind &&
          HARNESS_TRANSPORTS[provider.session.kind]?.sessionKey?.(opts)) ||
        ""
  // Startup instructions outlive individual requests. Track only stable
  // inputs, since the rest of the system prompt includes transient context.
  // Never retain credentials in the session key or print it in logs.
  const persona =
    /<open-bot-persona-revision value="([a-f0-9]+)"\/>/.exec(
      opts.systemPrompt,
    )?.[1] ??
    /For this thread only, answer as [\s\S]*?This does not replace desktop, memory, or safety rules\./.exec(
      opts.systemPrompt,
    )?.[0]
  return createHash("sha256")
    .update(
      JSON.stringify([
        threadSessionId,
        opts.finalOnly,
        base,
        persona,
        // A session holds these instructions at startup even while the
        // dashboard is using another provider.
        opts.systemPrompt
          .split("\n")
          .filter((line) =>
            /^(This thread's active local project is |Company shared OpenViking is active|The user holds this screen\.)/.test(
              line,
            ),
          ),
        skills,
        // Omitting effort on a reused Codex thread preserves the previous
        // override. Reopen on a switch between default and explicit effort.
        opts.effort !== undefined,
        bridgeMcpServers(opts.config, opts.env, opts.scope?.mcp),
        opencodeSkillPaths(opts.config),
      ]),
    )
    .digest("hex")
}

// Opens the provider's session on its own protocol.
async function openSession(provider: CliRoute["provider"], opts: SessionAsk) {
  const kind = provider.session?.kind
  const transport = kind ? HARNESS_TRANSPORTS[kind] : undefined
  if (transport) return transport.open(opts)
  // A scoped thread asks before each tool call: the agent reads its
  // skills as files, so the calls that reach into one outside the
  // persona's list are the ones refused.
  const scopedSkills = opts.scope?.skills
  const gate = scopedSkills ? skillGate(opts.env, scopedSkills) : undefined
  const opened = await openAntigravitySession({
    ...opts,
    ...(scopedSkills ? { skipPermissions: false } : {}),
    mcp: opts.scope?.mcp,
    skills: scopedSkills,
    refuseToolCall: gate
      ? (toolCall) => {
          const reason = gate(toolCall)
          // The refusal is the turn's answer when the agent gives up.
          if (reason) opts.refused.push(skillOf(reason))
          return reason
        }
      : undefined,
  })
  return {
    session: acpHandle(opened.session),
    systemPromptAppended: opened.systemPromptAppended,
  }
}

const skillOf = (reason: string) => /"([^"]+)"/.exec(reason)?.[1] ?? reason

// What the thread reads under an agent's own words when it was refused
// on the way: the refusal carries no reason back through ACP, and the
// agent guesses ("the file does not exist").
export function refusalNote(names: readonly string[]) {
  const unique = [...new Set(names)]
  if (unique.length === 0) return ""
  const list = unique.map((name) => `\`${name}\``).join(", ")
  return unique.length === 1
    ? `\n\n> Refused by this personality's scope: the skill ${list} is outside its list, so the agent could not use it.`
    : `\n\n> Refused by this personality's scope: the skills ${list} are outside its list, so the agent could not use them.`
}

// What the thread reads when a scoped agent gave up on a refusal.
export function refusalReply(names: readonly string[]) {
  const unique = [...new Set(names)]
  if (unique.length === 0) return ""
  return unique.length === 1
    ? `I couldn't complete that within this personality: it needed a skill outside its scope (${unique[0]}). Ask for a personality that includes it, or rephrase the request.`
    : `I couldn't complete that within this personality: it needed skills outside its scope (${unique.join(", ")}). Ask for a personality that includes them, or rephrase the request.`
}

// What a scoped Antigravity session may reach: the skills mirrored into
// its root, kept to the persona's list. A root that cannot be read
// refuses nothing (there is nothing to know).
function skillGate(env: Record<string, string | undefined>, allowed: string[]) {
  let names: string[] = []
  try {
    names = readdirSync(join(env.HOME || "", CLI_SKILL_ROOTS.antigravity))
  } catch {
    names = []
  }
  const known = new Set(names)
  const keep = new Set(allowed)
  return (toolCall: Record<string, unknown>) =>
    skillRefusal(toolCall, keep, known)
}

// Turns the bridge cannot serve on a session and the headless run takes.
class AcpUnavailable extends Error {}

async function runSession(
  route: CliRoute,
  body: Record<string, unknown>,
  opts: RunOpts,
  handlers: RunHandlers,
  config: unknown,
  pool: ConversationPool,
  effort: string | undefined,
  flat: ReturnType<typeof flattenMessages>,
  skills: string[],
): Promise<RunOutcome> {
  opts.sweep?.()
  let conversations = pool.get(route.provider.id)
  if (!conversations) {
    conversations = []
    pool.set(route.provider.id, conversations)
  }
  const scope = opts.scope
  // Older ACP agents take the system prompt in the first user turn.
  // Include the scoped skill paths there as well as in session/new.
  if (route.provider.id === "antigravity" && scoped(scope)) {
    const root = join(opts.env.HOME || homedir(), CLI_SKILL_ROOTS.antigravity)
    flat.system = skillFilePrompt(flat.system, root, scope?.skills ?? skills)
  }
  const thread = threadMessages(body.messages)
  const ask = {
    model: route.model.cliModel,
    effort,
    scope,
    finalOnly: opts.finalOnly,
  }
  const threadSessionId = threadSessionIdFromSystem(flat.system)
  const key = sessionKeyFor(
    route.provider,
    {
      ...ask,
      env: opts.env,
      cwd: opts.workspace,
      config,
      systemPrompt: flat.system,
    },
    threadSessionId,
    skills,
  )
  const usable = conversations.filter(
    (item) => !item.session?.live || item.key === key,
  )
  const view = conversationView(usable)
  const continued = continuationOf(view, thread)
  // The same thread a live session already holds is a client's retry of
  // a turn it aborted: that session is asked for the turn again.
  const resent = continued ? null : resentOf(view, thread)
  // A longer prefix alone cannot identify an unbound caller. Only catch
  // up a named dashboard thread with an unchanged launch configuration.
  const handoff =
    threadSessionId && !continued && !resent ? handoffOf(view, thread) : null
  const picked = continued ?? resent ?? handoff
  let conversation: SessionConversation
  let prompt: SessionBlock[] = []
  if (picked) {
    conversation = usable[picked.conversation] as SessionConversation
    if ("after" in picked) {
      const messages = body.messages as unknown[]
      const missing = messages.slice(messages.indexOf(picked.after) + 1)
      prompt = catchUpBlocks(flattenMessages(missing, true), true)
      if (opts.trace) opts.trace.acp = "handoff"
    } else {
      prompt = contentBlocks(
        (picked.message as { content?: unknown } | null)?.content,
      )
      if (opts.trace) opts.trace.acp = continued ? "continued" : "resent"
    }
  } else {
    const idle = conversations.filter((item) => !item.busy)
    while (conversations.length >= MAX_CONVERSATIONS && idle.length > 0) {
      const oldest = idle.shift() as SessionConversation
      conversations.splice(conversations.indexOf(oldest), 1)
      void closeConversation(oldest)
    }
    if (conversations.length >= MAX_CONVERSATIONS)
      throw new AcpUnavailable("every harness process is busy")
    conversation = {
      turns: [],
      session: null,
      key: "",
      hooks: {},
      busy: true,
      lastUsed: Date.now(),
      refused: [],
    }
    conversations.push(conversation)
    if (opts.trace) opts.trace.acp = "new"
  }
  // Antigravity streams through its ACP notifications; the other
  // harnesses through the session's own onDelta.
  conversation.hooks.onNotification = (_method: string, params: unknown) => {
    const update = (params as { update?: Record<string, unknown> } | null)
      ?.update
    if (!update) return
    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      const emit = conversation.session?.onActivity
      if (emit) acpActivity(update, emit)
      return
    }
    if (update.sessionUpdate !== "agent_message_chunk") return
    const chunk = update.content as { type?: unknown; text?: unknown } | null
    if (chunk?.type !== "text" || typeof chunk.text !== "string" || !chunk.text)
      return
    conversation.session?.onDelta?.(chunk.text)
  }
  conversation.refused.length = 0
  // Whether this turn opens the session the conversation will run on.
  let fresh = !picked || conversation.session === null

  let streamed = ""
  let sawDelta = false
  const activity = activityWriter(handlers.onActivity)
  conversation.busy = true
  let settle: (() => void) | undefined
  try {
    if (
      conversation.session?.canContinue &&
      !(await conversation.session.canContinue())
    ) {
      await closeConversation(conversation)
      if (opts.trace) opts.trace.acp = "new"
      fresh = true
    }
    if (handlers.signal.aborted) throw new BridgeError(499, "request aborted")
    if (fresh) {
      const opened = await openSession(route.provider, {
        env: opts.env,
        cwd: opts.workspace,
        config,
        systemPrompt: flat.system,
        hooks: conversation.hooks,
        refused: conversation.refused,
        ...ask,
      })
      conversation.session = opened.session
      conversation.key = key
      prompt = catchUpBlocks(flat, opened.systemPromptAppended)
    }
    const session = conversation.session as SessionHandle
    if (route.model.cliModel) await session.setModel?.(route.model.cliModel)
    session.onDelta = (text) => {
      sawDelta = true
      streamed += text
      if (!opts.finalOnly) handlers.onDelta(text)
    }
    session.onActivity = (event) => {
      // ACP supplies chunks without message IDs. A new tool call ends
      // the preamble. Repeated status updates do not start another call.
      const before = activity.size
      activity.emit(event)
      if (opts.finalOnly && activity.size > before) streamed = ""
    }

    // A prompt ends its turn on cancel; a harness that does not answer
    // it loses its process, and the turn with it.
    let settled = false
    const onCancel = () => {
      session.cancel()
      setTimeout(() => {
        if (!settled) void closeConversation(conversation)
      }, CANCEL_SETTLE_MS).unref?.()
    }
    if (handlers.signal.aborted) throw new BridgeError(499, "request aborted")
    handlers.signal.addEventListener("abort", onCancel, { once: true })
    settle = () => {
      settled = true
      handlers.signal.removeEventListener("abort", onCancel)
    }
    // Whether sent as full history, missed exchanges or a single follow-up,
    // the session now has all user turns. A cancelled prompt can be retried
    // on the same session without replaying intermediate work.
    conversation.turns = thread.map((item) => item.turn.fp)
    const result = await session.prompt(prompt, ask).finally(() => settle?.())
    if (handlers.signal.aborted || result.stopReason === "cancelled") {
      throw new BridgeError(499, "request aborted")
    }
    if (opts.finalOnly) {
      // A silent refusal still needs an explanation. Chat footnotes must
      // never be appended to a structured automation reply.
      streamed = result.finalText ?? streamed
      if (!streamed.trim()) streamed = refusalReply(conversation.refused)
      if (!streamed)
        throw new BridgeError(502, `${route.provider.label} ended the automation without a final reply`)
      sawDelta = true
      handlers.onDelta(streamed)
    } else {
      const refusal = sawDelta
        ? refusalNote(conversation.refused)
        : refusalReply(conversation.refused)
      if (refusal) {
        sawDelta = true
        streamed += refusal
        handlers.onDelta(refusal)
      }
    }
    if (sawDelta) {
      conversation.turns.push(
        replyFingerprint(streamed) ?? `${conversation.turns.length}`,
      )
      return { text: streamed, usage: result.usage }
    }
    // Once tool activity already ran and streamed reasoning frames, never fall
    // back to headless re-execution (which would duplicate side-effecting tools).
    if (activity.size > 0)
      throw new BridgeError(
        502,
        `${route.provider.label} ended the turn without a reply`,
      )
    // No reply and no error is not an answer only this path could give:
    // let the headless run try.
    throw new AcpUnavailable(
      `${route.provider.label} ended the turn without a reply`,
    )
  } catch (error) {
    if (
      error instanceof AntigravityAuthError ||
      error instanceof SessionAuthError
    ) {
      // A signed-out harness is worth nothing to the next turn: its
      // process goes now (Claude Code keeps a session open after its
      // signed-out reply, until its input closes).
      void closeConversation(conversation)
      throw new BridgeError(
        401,
        `${route.provider.label} is not logged in. Open Config → Providers and log in.`,
      )
    }
    // The harness answered with a failure: the headless run would say
    // the same.
    if (error instanceof SessionTurnError)
      throw new BridgeError(502, describe(error))
    if (handlers.signal.aborted && !(error instanceof BridgeError))
      throw new BridgeError(499, "request aborted")
    // A reply or tool activity already streaming cannot be taken back: the turn fails.
    if (sawDelta || activity.size > 0)
      throw error instanceof BridgeError
        ? error
        : new BridgeError(502, describe(error))
    throw error
  } finally {
    settle?.()
    // What the harness was told, for the log: the system text after the
    // skills list opencode shows its own agent was left out.
    if (opts.trace) opts.trace.systemChars = flat.system.length
    if (opts.trace)
      opts.trace.configuredMcpServers = Object.keys(
        scopeMcpServers(bridgeMcpServers(config, opts.env), opts.scope?.mcp),
      ).length
    if (opts.trace && scoped(opts.scope))
      opts.trace.scope = [
        opts.scope?.skills != null ? "skills" : "",
        opts.scope?.mcp != null ? "mcp" : "",
      ]
        .filter(Boolean)
        .join(",")
    if (opts.trace && activity.size) opts.trace.tools = activity.size
    if (conversation.session) {
      conversation.session.onDelta = undefined
      conversation.session.onActivity = undefined
    }
    conversation.busy = false
    conversation.lastUsed = Date.now()
    // A conversation that never opened, or lost its harness, is worth
    // nothing to the next turn and leaves the pool (left behind, it
    // would count towards the few a desktop keeps).
    if (!conversation.session?.live) {
      const idx = conversations.indexOf(conversation)
      if (idx >= 0) conversations.splice(idx, 1)
    }
  }
}

function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// The title of the thread a request names, when it is opencode's
// title request: the user's first message stands in for it.
function titleFor(body: Record<string, unknown>) {
  const system = flattenMessages(body.messages).system
  if (!system.startsWith(TITLE_SYSTEM_PREFIX)) return null
  const thread = threadMessages(body.messages)
  for (let at = thread.length - 1; at >= 0; at--) {
    const item = thread[at]
    if (item.turn.role !== "user") continue
    const content = (item.message as { content?: unknown } | null)?.content
    return localTitle(
      system,
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => (part as { text?: unknown } | null)?.text)
              .filter((text): text is string => typeof text === "string")
              .join(" ")
          : "",
    )
  }
  return null
}

type RunHandlers = {
  onDelta: (text: string) => void
  // One line per tool call the harness makes.
  onActivity?: (line: string) => void
  signal: AbortSignal
}

type RunOutcome = {
  text: string
  usage?: Usage
}

class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

// Whether a scope restricts anything at all.
const scoped = (scope: PersonaScope | undefined) =>
  Boolean(scope && (scope.skills !== null || scope.mcp !== null))

type RunOpts = Required<Pick<BridgeOptions, "workspace">> & {
  finalOnly?: boolean
  env: Record<string, string | undefined>
  // How the turn was served, for the run's log line.
  trace?: Record<string, unknown>
  // The bridge's idle reaper, run before a conversation is opened.
  sweep?: () => void
  // The persona's scope for the thread, when the prompt carries one.
  scope?: PersonaScope
}

async function runCli(
  route: CliRoute,
  body: Record<string, unknown>,
  opts: RunOpts,
  handlers: RunHandlers,
  pool: ConversationPool = new Map(),
): Promise<RunOutcome> {
  const flat = flattenMessages(body.messages)
  const threadSessionId = threadSessionIdFromSystem(flat.system)
  const runOpts = {
    ...opts,
    finalOnly: flat.system.includes(CRON_FINAL_REPLY),
    env: threadSessionId ? { ...opts.env, OPEN_BOT_SESSION_ID: threadSessionId } : opts.env,
  }
  const effortRaw =
    typeof body.reasoning_effort === "string"
      ? body.reasoning_effort
      : undefined
  const effort =
    effortRaw && route.model.variants.includes(effortRaw)
      ? effortRaw
      : undefined
  const config = readOpencodeConfig(runOpts.env)
  // Skills first: the CLI inventories its skill roots at startup.
  let skills: string[] = []
  try {
    skills =
      syncCliSkills({
        home: runOpts.env.HOME || homedir(),
        config,
        only: route.provider.id,
      })[route.provider.id]?.sort() ?? []
  } catch {
    // discovery degrades to the transcript; never fail the turn
  }
  const bin = binFor(route, runOpts.env)
  const session = route.provider.session
  const headless =
    runOpts.env.OPEN_BOT_CLI_TRANSPORT === "headless" ||
    (route.provider.id === "antigravity" &&
      runOpts.env.OPEN_BOT_AGY_TRANSPORT === "headless")
  if (session && !headless) {
    try {
      const outcome = await runSession(
        route,
        body,
        runOpts,
        handlers,
        config,
        pool,
        effort,
        flat,
        skills,
      )
      if (runOpts.trace) runOpts.trace.transport = session.kind
      return outcome
    } catch (error) {
      // Only a turn that never started streaming may change horses.
      if (error instanceof BridgeError) throw error
      if (session.kind === "codex") throw new BridgeError(502, describe(error))
      // A scoped startup failure may be a rejected isolation setting.
      // Retrying with another transport must never bypass it.
      if (scoped(runOpts.scope)) throw new BridgeError(502, describe(error))
      if (runOpts.trace) runOpts.trace.acpError = describe(error).slice(0, 240)
    }
  }
  if (route.provider.id === "codex")
    throw new BridgeError(502, "Codex has no headless run")
  if (route.provider.id === "antigravity" && scoped(runOpts.scope))
    throw new BridgeError(
      502,
      "The headless run cannot honor this personality's scope; remove OPEN_BOT_CLI_TRANSPORT=headless",
    )
  if (route.provider.id === "claude-code") {
    return runOnce(
      prepareClaude(route, flat, effort, runOpts.env, config, runOpts.scope),
      bin,
      route,
      runOpts,
      handlers,
    )
  }
  if (route.provider.id === "antigravity") {
    // The CLI takes no MCP servers per run: the desktop's servers live in
    // its own config file, aligned here so the run sees what opencode sees.
    if (runOpts.trace) runOpts.trace.transport = "headless"
    try {
      syncAntigravityMcp({
        home: runOpts.env.HOME || homedir(),
        config,
        env: runOpts.env,
      })
    } catch {
      // the run goes ahead with whatever servers the file already holds
    }
    return runOnce(
      prepareAntigravity(route, flat, runOpts.workspace),
      bin,
      route,
      runOpts,
      handlers,
    )
  }
  if (runOpts.trace) runOpts.trace.transport = "headless"
  // Muse fails the whole run when a configured MCP server cannot
  // start; drop the named server and retry while nothing streamed yet.
  const servers = scopeMcpServers(
    bridgeMcpServers(config, runOpts.env),
    runOpts.scope?.mcp,
  )
  const scopeArgs = await museScopeArgs(
    bin,
    runOpts.workspace,
    runOpts.env,
    runOpts.scope,
  )
  const dropped = new Set<string>()
  for (;;) {
    const plan = museMcpPlan(servers, dropped)
    if (plan.names.length + dropped.size !== Object.keys(servers).length)
      throw new BridgeError(
        502,
        "Muse exec cannot address this MCP server name. Use the default Muse session transport.",
      )
    plan.args.push(...scopeArgs)
    let emitted = 0
    try {
      return await runOnce(
        prepareMuse(route, flat, effort, runOpts.workspace, plan),
        bin,
        route,
        runOpts,
        {
          signal: handlers.signal,
          onActivity: (line) => {
            emitted++
            handlers.onActivity?.(line)
          },
          onDelta: (text) => {
            emitted++
            handlers.onDelta(text)
          },
        },
      )
    } catch (error) {
      const failed =
        error instanceof BridgeError ? museFailedMcpServer(error.message) : null
      if (
        emitted > 0 ||
        !failed ||
        !plan.names.includes(failed) ||
        dropped.has(failed)
      ) {
        throw error
      }
      dropped.add(failed)
    }
  }
}

async function runOnce(
  prepared: PreparedRun,
  bin: string,
  route: CliRoute,
  opts: RunOpts,
  handlers: RunHandlers,
): Promise<RunOutcome> {
  const spawnHome = opts.env.HOME || homedir()
  const spawnMarker =
    route.provider.id === "claude-code"
      ? readActiveAccountMarker(spawnHome, "claude-code")
      : null
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">
  try {
    proc = Bun.spawn({
      cmd: [bin, ...prepared.args],
      cwd: opts.workspace,
      env: { ...opts.env, ...prepared.env } as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
  } catch {
    prepared.cleanup()
    throw new BridgeError(
      502,
      `${route.provider.label} CLI (${bin}) is not installed in this desktop. Rebuild images, then sleep and start the desktop.`,
    )
  }
  const onAbort = () => {
    try {
      proc.kill()
    } catch {
      // already exited
    }
  }
  handlers.signal.addEventListener("abort", onAbort, { once: true })
  const activity = activityWriter(handlers.onActivity)
  const parse = LINE_PARSERS[route.provider.id] ?? parseNothing
  let streamed = ""
  let sawDelta = false
  const assistantTexts: string[] = []
  let result: CliEvent["result"]
  let stderrTail = ""
  // Non-event stdout (CLI banners, fatal startup lines) — the failure
  // detail when a run dies before producing events.
  let stdoutTail = ""
  const stderrDone = (async () => {
    if (proc.stderr instanceof ReadableStream) {
      stderrTail = (await new Response(proc.stderr).text()).slice(-2000)
    }
  })().catch(() => {})
  try {
    if (prepared.stdin !== undefined) {
      proc.stdin?.write(prepared.stdin)
    }
    await proc.stdin?.end()
    if (!(proc.stdout instanceof ReadableStream)) {
      throw new BridgeError(
        502,
        `${route.provider.label} CLI gave no output stream`,
      )
    }
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    const eat = (chunk: string) => {
      buffer += chunk
      let at = buffer.indexOf("\n")
      while (at >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        if (
          route.provider.id === "claude-code" &&
          line.includes("rate_limit")
        ) {
          try {
            const raw: unknown = JSON.parse(line)
            const snap = parseClaudeRateLimitPayload(raw, Date.now(), "passive")
            if (snap) {
              recordDesktopUsageSnapshot(
                spawnHome,
                spawnMarker
                  ? {
                      ...snap,
                      accountId: spawnMarker.accountId,
                      accountRevision: spawnMarker.revision,
                    }
                  : snap,
              )
            }
          } catch {
            // non-json line
          }
        }
        const before = activity.size
        headlessActivity(route.provider.id, line, activity.emit)
        if (opts.finalOnly && activity.size > before) {
          streamed = ""
          assistantTexts.length = 0
        }
        const event = parse(line)
        if (!event && line.trim()) {
          stdoutTail = `${stdoutTail}${line}\n`.slice(-2000)
        }
        if (event?.delta) {
          sawDelta = true
          streamed += event.delta
          if (!opts.finalOnly) handlers.onDelta(event.delta)
        } else if (event?.assistantText && (!opts.finalOnly || activity.size === before)) {
          assistantTexts.push(event.assistantText)
        } else if (event?.result) {
          result = event.result
        }
        at = buffer.indexOf("\n")
      }
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      eat(decoder.decode(value, { stream: true }))
    }
    eat(decoder.decode())
    // The last JSONL record may be a reply delta without a trailing newline.
    if (buffer.trim()) eat("\n")
    const code = await proc.exited
    await stderrDone
    if (handlers.signal.aborted) throw new BridgeError(499, "request aborted")
    const fallback = opts.finalOnly
      ? result?.text || assistantTexts.at(-1) || streamed
      : sawDelta
        ? streamed
        : assistantTexts.join("") || result?.text || ""
    if (result?.isError) {
      // A failed run whose own words say it needs a sign-in is a
      // logged-out CLI (Antigravity reports one as an error result).
      if (looksLoggedOut(`${result.error ?? ""}\n${stderrTail}`)) {
        throw new BridgeError(
          401,
          `${route.provider.label} is not logged in. Open Config → Providers and log in.`,
        )
      }
      throw new BridgeError(
        502,
        result.error?.trim() ||
          result.text ||
          `${route.provider.label} run failed`,
      )
    }
    // A run that says it needs a sign-in is a logged-out CLI whatever
    // its exit code (Claude Code exits 1 on its "Not logged in" reply).
    if (looksLoggedOut(fallback) && !result?.usage?.completionTokens) {
      throw new BridgeError(
        401,
        `${route.provider.label} is not logged in. Open Config → Providers and log in.`,
      )
    }
    if (code !== 0) {
      const detail = (stderrTail.trim() || stdoutTail.trim() || fallback).slice(
        -500,
      )
      throw new BridgeError(
        502,
        detail || `${route.provider.label} CLI exited with code ${code}`,
      )
    }
    if (!fallback && looksLoggedOut(stderrTail)) {
      throw new BridgeError(
        401,
        `${route.provider.label} is not logged in. Open Config → Providers and log in.`,
      )
    }
    if (looksLoggedOut(fallback) && !result?.usage?.completionTokens) {
      throw new BridgeError(
        401,
        `${route.provider.label} is not logged in. Open Config → Providers and log in.`,
      )
    }
    if (opts.finalOnly && !fallback.trim())
      throw new BridgeError(502, `${route.provider.label} ended the automation without a final reply`)
    if ((opts.finalOnly || !sawDelta) && fallback) handlers.onDelta(fallback)
    return { text: fallback, usage: result?.usage }
  } finally {
    handlers.signal.removeEventListener("abort", onAbort)
    prepared.cleanup()
  }
}

function errorResponse(error: unknown) {
  const status = error instanceof BridgeError ? error.status : 502
  const message = error instanceof Error ? error.message : "cli bridge failed"
  return Response.json(
    { error: { message, type: "cli_bridge_error" } },
    { status },
  )
}

// The request handler, split from Bun.serve so tests drive it directly
// (real HTTP in tests breaks under the web suite's DOM globals).
export function createBridgeFetch(options: BridgeOptions = {}) {
  const env = options.env ?? (process.env as Record<string, string | undefined>)
  const workspace =
    options.workspace ?? env.OPEN_BOT_WORKSPACE ?? "/home/agent/workspace"
  const logPath =
    options.logPath === undefined
      ? join(homedir(), ".open-bot", "cli-bridge.log")
      : options.logPath
  const home = env.HOME || homedir()
  const encoder = new TextEncoder()
  const conversations: ConversationPool = new Map()
  const inFlightByProvider = new Map<CliId, number>()
  const fencedUntil = new Map<CliId, number>()
  const FENCE_TTL_MS = 30_000

  function isFenced(provider: CliId): boolean {
    const until = fencedUntil.get(provider) ?? 0
    if (until > Date.now()) return true
    if (until > 0) fencedUntil.delete(provider)
    return false
  }

  function providerBusyCount(provider: CliId): number {
    const tracked = inFlightByProvider.get(provider) ?? 0
    const list = conversations.get(provider) ?? []
    let busyConvs = 0
    for (const item of list) {
      if (item.busy) busyConvs++
    }
    return Math.max(tracked, busyConvs)
  }

  async function closeProviderConversations(
    provider: CliId,
    includeBusy: boolean,
  ) {
    const list = conversations.get(provider)
    if (!list?.length) return
    const toClose: SessionConversation[] = []
    for (const item of [...list]) {
      if (!includeBusy && item.busy) continue
      const idx = list.indexOf(item)
      if (idx >= 0) list.splice(idx, 1)
      toClose.push(item)
    }
    for (const item of toClose) {
      await closeConversation(item)
    }
  }

  async function chatCompletions(req: Request) {
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null
    if (!body) {
      return Response.json(
        { error: { message: "invalid JSON body", type: "cli_bridge_error" } },
        { status: 400 },
      )
    }
    const modelId = typeof body.model === "string" ? body.model : ""
    const discovered = {
      ...rememberedCliModels(home),
      ...rememberedHarnessModels(home),
    }
    const review = modelId.startsWith(REVIEW_PREFIX)
    const route = review
      ? routeReviewModel(modelId, discovered)
      : routeCliModel(modelId, discovered)
    if (!route) {
      return Response.json(
        {
          error: {
            message: `unknown CLI bridge model: ${modelId || "(empty)"}`,
            type: "cli_bridge_error",
          },
        },
        { status: 404 },
      )
    }
    if (isFenced(route.provider.id)) {
      return Response.json(
        {
          error: {
            message: `${route.provider.label} account switch in progress — retry shortly`,
            type: "account_switch_in_progress",
          },
        },
        { status: 503, headers: { "retry-after": "2" } },
      )
    }
    inFlightByProvider.set(
      route.provider.id,
      (inFlightByProvider.get(route.provider.id) ?? 0) + 1,
    )
    let released = false
    const releaseInFlight = () => {
      if (released) return
      released = true
      const next = (inFlightByProvider.get(route.provider.id) ?? 1) - 1
      if (next <= 0) inFlightByProvider.delete(route.provider.id)
      else inFlightByProvider.set(route.provider.id, next)
    }
    const id = `chatcmpl-${crypto.randomUUID()}`
    const started = Date.now()
    let scope: ReturnType<typeof parsePersonaScope> | undefined
    let title: string | false | null
    try {
      scope = parsePersonaScope(body.messages) ?? undefined
      title = !review && titleFor(body)
    } catch (err) {
      releaseInFlight()
      throw err
    }

    const stream = body.stream === true
    const includeUsage = Boolean(
      (body.stream_options as { include_usage?: unknown } | undefined)
        ?.include_usage,
    )
    const finish = (
      ok: boolean,
      error?: string,
      trace: Record<string, unknown> = {},
    ) => {
      releaseInFlight()
      logLine(logPath, {
        provider: route.provider.id,
        model: route.model.id,
        ms: Date.now() - started,
        ok,
        ...(error ? { error: error.slice(0, 240) } : {}),
        ...trace,
      })
    }

    // A thread's title: answered here, no harness is started for it.
    if (title) {
      finish(true, undefined, { title: true })
      if (!stream)
        return Response.json(completionBody(id, route.model.id, title))
      const frame = (
        delta: Record<string, unknown>,
        stop: string | null = null,
      ) =>
        `data: ${JSON.stringify(completionChunk(id, route.model.id, delta, stop))}\n\n`
      return new Response(
        `${frame({ role: "assistant" })}${frame({ content: title })}${frame({}, "stop")}data: [DONE]\n\n`,
        {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          },
        },
      )
    }

    if (!stream) {
      if (review) {
        releaseInFlight()
        return Response.json(
          { error: { message: "Reviews require an OpenCode stream" } },
          { status: 400 },
        )
      }
      const trace: Record<string, unknown> = {}
      let reasoning = ""
      try {
        const outcome = await runCli(
          route,
          body,
          { workspace, env, trace, sweep: bridgeFetch.sweep, scope },
          {
            onDelta: () => {},
            onActivity: (line: string) => {
              reasoning += `${line}\n`
            },
            signal: req.signal,
          },
          conversations,
        )
        finish(true, undefined, {
          ...trace,
          harnessUsage: outcome.usage,
        })
        return Response.json(
          completionBody(
            id,
            route.model.id,
            outcome.text,
            threadUsage(body.messages, outcome.text),
            reasoning || undefined,
          ),
        )
      } catch (error) {
        finish(
          false,
          error instanceof Error ? error.message : String(error),
          trace,
        )
        return errorResponse(error)
      }
    }

    // Errors surface before the first token as a real HTTP error when the
    // CLI fails fast (missing binary, instant auth failure) only if they
    // happen before we start streaming; runCli is lazy, so stream errors
    // after headers go out become an SSE error frame + [DONE] without a
    // finish chunk, which opencode reports as a failed turn.
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const sse = new ReadableStream<Uint8Array>({
      start(item) {
        controller = item
      },
    })
    const send = (payload: unknown) => {
      try {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
        )
      } catch {
        // client gone
      }
    }
    // opencode drops a provider stream that sends no headers, then no
    // chunk, for 5 minutes, and an agent working through tool calls is
    // silent for longer (measured: a turn killed at 300 s and retried
    // from zero). The first bytes go out with the headers and a
    // comment follows on a heartbeat: a comment line is not an event,
    // no client reads one as output.
    const comment = (text: string) => {
      try {
        controller.enqueue(encoder.encode(`: ${text}\n\n`))
      } catch {
        // client gone
      }
    }
    comment("open")
    const heartbeat = setInterval(
      () => comment("keep-alive"),
      Number(env.OPEN_BOT_CLI_KEEPALIVE_MS) || KEEPALIVE_MS,
    )
    heartbeat.unref?.()
    void (async () => {
      let sentRole = false
      const trace: Record<string, unknown> = {}
      try {
        if (review) {
          trace.review = true
          const outerTimeoutMs = parsePositiveMs(
            env.OPEN_BOT_REVIEW_TIMEOUT_MS,
            25 * 60_000,
          )
          const outerTimeout = AbortSignal.timeout(outerTimeoutMs)
          const reviewSignal = AbortSignal.any([req.signal, outerTimeout])
          const delta = await reviewStep(
            route,
            body,
            env,
            reviewSignal,
          ).catch((error) => {
            if (req.signal.aborted) {
              trace.reviewErrorKind = "review_aborted"
              throw new Error("Isolated review request aborted")
            }
            if (outerTimeout.aborted) {
              const stage =
                error instanceof ReviewReplayError
                  ? (error.stage ?? "turn")
                  : (errorStageOf(error) ?? "turn")
              const timeoutError = new ReviewReplayError(
                "review_timeout",
                stage,
              )
              trace.reviewErrorKind = timeoutError.reason
              trace.reviewErrorStage = timeoutError.stage
              throw timeoutError
            }
            if (error instanceof ReviewReplayError) {
              trace.reviewErrorKind = error.reason
              if (error.stage) trace.reviewErrorStage = error.stage
              throw error
            }
            trace.reviewErrorKind = "review_request_invalid"
            trace.reviewErrorStage = "request"
            // CLI errors can include the review prompt, source and credentials.
            throw new Error(
              `${route.provider.label} isolated review failed. Check sign-in and update the desktop image before resuming.`,
            )
          })
          send(completionChunk(id, modelId, { role: "assistant" }))
          send(completionChunk(id, modelId, delta))
          send(
            completionChunk(
              id,
              modelId,
              {},
              "tool_calls" in delta ? "tool_calls" : "stop",
            ),
          )
          // Estimate the original OpenCode transcript for diagnostics.
          // Sending that size as an optional usage frame triggers
          // automatic compaction during reads or even after the verdict.
          trace.reviewUsageEstimate = threadUsage(
            body.messages,
            JSON.stringify(delta),
          )
          finish(true, undefined, trace)
          return
        }
        const outcome = await runCli(
          route,
          body,
          { workspace, env, trace, sweep: bridgeFetch.sweep, scope },
          {
            signal: req.signal,
            onDelta: (text: string) => {
              if (!sentRole) {
                sentRole = true
                send(completionChunk(id, route.model.id, { role: "assistant" }))
              }
              send(completionChunk(id, route.model.id, { content: text }))
            },
            // The harness's tool calls, as reasoning: the CLI runs its
            // own loop, and opencode would otherwise see a silent turn.
            onActivity: (line: string) => {
              if (!sentRole) {
                sentRole = true
                send(completionChunk(id, route.model.id, { role: "assistant" }))
              }
              send(
                completionChunk(id, route.model.id, {
                  reasoning_content: `${line}\n`,
                }),
              )
            },
          },
          conversations,
        )
        if (!sentRole)
          send(completionChunk(id, route.model.id, { role: "assistant" }))
        send(completionChunk(id, route.model.id, {}, "stop"))
        if (includeUsage) {
          send(
            usageChunk(
              id,
              route.model.id,
              threadUsage(body.messages, outcome.text),
            ),
          )
        }
        finish(true, undefined, { ...trace, harnessUsage: outcome.usage })
      } catch (error) {
        finish(
          false,
          error instanceof Error ? error.message : String(error),
          trace,
        )
        send({
          error: {
            message:
              error instanceof Error ? error.message : "cli bridge failed",
            type: "cli_bridge_error",
          },
        })
      } finally {
        clearInterval(heartbeat)
        try {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
          controller.close()
        } catch {
          // already closed
        }
      }
    })()
    return new Response(sse, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      },
    })
  }

  const bridgeFetch = async function bridgeFetch(
    req: Request,
  ): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === "/healthz") return Response.json({ ok: true })
    if (url.pathname === "/v1/models" && req.method === "GET") {
      const discovered = {
        ...rememberedCliModels(home),
        ...rememberedHarnessModels(home),
      }
      return Response.json({
        object: "list",
        data: cliProviders.flatMap((provider) =>
          cliModelsFor(provider, discovered).map((model) => ({
            id: model.id,
            object: "model",
            owned_by: provider.id,
          })),
        ),
      })
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      return chatCompletions(req)
    }
    if (url.pathname === "/v1/sessions/fence" && req.method === "POST") {
      const providerParam = url.searchParams.get("provider") ?? ""
      const op = url.searchParams.get("op") ?? ""
      const force = url.searchParams.get("force") === "1"
      const matched = cliProviders.find((p) => p.id === providerParam)
      if (!matched) {
        return Response.json(
          { error: { message: "unknown provider", type: "cli_bridge_error" } },
          { status: 400 },
        )
      }
      if (op === "begin") {
        const activeCount = providerBusyCount(matched.id)
        if (!force && activeCount > 0) {
          return Response.json(
            { ok: false, busy: true, activeCount },
            { status: 409 },
          )
        }
        fencedUntil.set(matched.id, Date.now() + FENCE_TTL_MS)
        await closeProviderConversations(matched.id, force)
        return Response.json({
          ok: true,
          fencedUntil: fencedUntil.get(matched.id),
        })
      }
      if (op === "end") {
        fencedUntil.delete(matched.id)
        return Response.json({ ok: true })
      }
      return Response.json(
        {
          error: {
            message: "op must be begin or end",
            type: "cli_bridge_error",
          },
        },
        { status: 400 },
      )
    }
    if (url.pathname === "/v1/subscription-usage" && req.method === "GET") {
      const cache = readDesktopUsageCache(home)
      const items = Object.values(cache.items).filter(Boolean)
      return Response.json({ items })
    }
    if (
      url.pathname === "/v1/subscription-usage/refresh" &&
      req.method === "POST"
    ) {
      const force = url.searchParams.get("force") === "1"
      const items = await refreshDesktopSubscriptionUsage({
        home,
        env,
        cwd: workspace,
        force,
      })
      return Response.json({ items })
    }
    return Response.json(
      { error: { message: "not found", type: "cli_bridge_error" } },
      { status: 404 },
    )
  }
  // Idle agent processes are reaped between requests too.
  bridgeFetch.sweep = () =>
    sweepConversations(
      conversations,
      Date.now(),
      Number(env.OPEN_BOT_ACP_IDLE_MS) || CONVERSATION_IDLE_MS,
    )
  return bridgeFetch
}

export function createBridge(options: BridgeOptions = {}) {
  const bridgeFetch = createBridgeFetch(options)
  setInterval(() => bridgeFetch.sweep?.(), 60_000).unref?.()
  return Bun.serve({
    port: options.port ?? CLI_BRIDGE_PORT,
    hostname: options.hostname ?? "127.0.0.1",
    idleTimeout: 255,
    fetch(req, srv) {
      srv.timeout(req, 0)
      return bridgeFetch(req)
    },
  })
}

if (import.meta.main) {
  const server = createBridge()
  console.log(`cli-bridge listening on ${server.hostname}:${server.port}`)
}
