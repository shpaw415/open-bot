// Session transports for the harnesses that are not ACP agents: Claude
// Code's bidirectional stream-json, Muse's MSP (`muse serve`) and
// Codex's app-server. One process per conversation; the protocol facts
// in here were read off the real CLIs (session.ts holds the contract).
//
// Verified against Claude Code 2.1.287, Muse Code 1.4.25 and codex-cli
// 0.175.0 on a machine with no sign-in for the first and third and a
// Muse account whose turns end on a billing error: the handshake, the
// turn start, the streamed-failure and the logged-out paths are
// observed; a successful model reply is exercised by the stub in
// harness-stub.ts only.

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {
  ACP_METHOD_NOT_FOUND,
  AcpClient,
  AcpClosedError,
  AcpError,
} from "./acp"
import { claudeActivity, codexActivity, museActivity } from "./activity"
import { codexCanContinue, codexThreadConfig } from "./codex-config"
import { claudeScope, museScopeArgs } from "./launch-scope"
import {
  bridgeMcpServers,
  type CliId,
  type CliModel,
  type CliSession,
  claudeMcpConfig,
  type DiscoveredModels,
  looksAuthFailure,
  looksLoggedOut,
  museFailedMcpServer,
  parseClaudeLine,
  parsePositiveMs,
  personaScopeKey,
  PROVIDER_LIMIT,
  scopeMcpServers,
} from "./providers"
import {
  type OpenedSession,
  type ReviewErrorStage,
  SessionAuthError,
  type SessionHandle,
  type SessionOpenOptions,
  type SessionTransport,
  SessionTurnError,
  type SessionTurnResult,
  setupTimeout,
  uuidv7,
} from "./session"
import {
  parseClaudeRateLimitPayload,
  parseCodexAppServerRateLimits,
  readActiveAccountMarker,
  recordDesktopUsageSnapshot,
} from "./subscription-usage"

// The server a refused session/start names. `muse exec` says "Required
// MCP server `X` failed"; MSP's own wording for it is not observed, so
// a message that names a configured server beside "MCP" counts too.
function refusedMcpServer(message: string, servers: Record<string, unknown>) {
  const named = museFailedMcpServer(message)
  if (named) return named
  if (!/mcp/i.test(message)) return null
  return (
    Object.keys(servers).find((name) =>
      new RegExp(`mcp server ['\x60"]?${name}\\b`, "i").exec(message),
    ) ?? null
  )
}

const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

const textOf = (value: unknown) =>
  typeof value === "string" && value ? value : null

const notLoggedIn = (label: string, stage?: ReviewErrorStage) =>
  new SessionAuthError(
    `${label} is not logged in. Open Config → Providers and log in.`,
    stage,
  )

export class ReviewOutdatedCliError extends Error {
  readonly stage: ReviewErrorStage
  constructor(message: string, stage: ReviewErrorStage = "initialize") {
    super(message)
    this.name = "ReviewOutdatedCliError"
    this.stage = stage
  }
}

export class ReviewIsolationError extends Error {
  readonly stage: ReviewErrorStage
  constructor(message: string, stage: ReviewErrorStage = "thread_start") {
    super(message)
    this.name = "ReviewIsolationError"
    this.stage = stage
  }
}

export class ReviewTimeoutError extends Error {
  readonly stage: ReviewErrorStage
  constructor(message: string, stage: ReviewErrorStage = "turn") {
    super(message)
    this.name = "ReviewTimeoutError"
    this.stage = stage
  }
}

export class ReviewCliUnavailableError extends Error {
  readonly stage: ReviewErrorStage
  constructor(message: string, stage: ReviewErrorStage = "spawn") {
    super(message)
    this.name = "ReviewCliUnavailableError"
    this.stage = stage
  }
}

export function errorStageOf(error: unknown): ReviewErrorStage | undefined {
  if (
    error instanceof ReviewOutdatedCliError ||
    error instanceof ReviewIsolationError ||
    error instanceof ReviewTimeoutError ||
    error instanceof ReviewCliUnavailableError ||
    error instanceof SessionAuthError ||
    error instanceof SessionTurnError
  )
    return error.stage
  if (
    error &&
    typeof error === "object" &&
    "stage" in error &&
    typeof (error as { stage?: unknown }).stage === "string"
  )
    return (error as { stage: ReviewErrorStage }).stage
  return undefined
}

function tempFile(tag: string, ext: string, bytes: string | Uint8Array) {
  const path = join(
    "/tmp",
    `ob-cli-bridge-${tag}-${process.pid}-${Math.floor(Math.random() * 1e9)}.${ext}`,
  )
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" })
  return path
}

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
}

const spawnEnv = (env: Record<string, string | undefined>) =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  ) as Record<string, string>

// ---- Claude Code (stream-json, one process per conversation) ---------------

type TurnSlot = {
  deltas: string
  texts: string[]
  resolve: (result: SessionTurnResult) => void
  reject: (error: unknown) => void
}

async function openClaudeSession(
  opts: SessionOpenOptions,
  review = false,
  setupSignal?: AbortSignal,
  onStage?: (stage: ReviewErrorStage) => void,
): Promise<OpenedSession> {
  const bin = opts.env.OPEN_BOT_CLAUDE_BIN || "claude"
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...(review
      ? [
          "--safe-mode",
          "--restricted",
          "--tools",
          "",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--permission-mode",
          "dontAsk",
          "--no-session-persistence",
        ]
      : ["--permission-mode", "bypassPermissions"]),
  ]
  const temps: string[] = []
  if (opts.model) args.push("--model", opts.model)
  // The effort is a startup flag: a turn asking for another one
  // reopens the session (sessionKey below).
  if (opts.effort) args.push("--effort", opts.effort)
  const scoped = review
    ? { args: [], prompt: opts.systemPrompt }
    : claudeScope(opts.systemPrompt, opts.env, opts.scope)
  args.push(...scoped.args)
  if (scoped.prompt) {
    const file = tempFile("claude-system", "txt", scoped.prompt)
    temps.push(file)
    args.push("--system-prompt-file", file)
  }
  const mcp = !review && claudeMcpConfig(opts.config, opts.env, opts.scope?.mcp)
  if (mcp) {
    const file = tempFile("claude-mcp", "json", mcp)
    temps.push(file)
    args.push("--mcp-config", file)
  }
  const cleanup = () => {
    for (const file of temps) rmSync(file, { force: true })
  }
  if (setupSignal?.aborted) {
    cleanup()
    throw setupSignal.reason ?? new DOMException("Aborted", "AbortError")
  }
  const spawnHome = opts.env.HOME || homedir()
  const spawnMarker = readActiveAccountMarker(spawnHome, "claude-code")
  onStage?.("spawn")
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">
  try {
    proc = Bun.spawn({
      cmd: [bin, ...args],
      cwd: opts.cwd,
      env: spawnEnv(opts.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
  } catch {
    cleanup()
    if (review)
      throw new ReviewCliUnavailableError(`${bin} could not be started`, "spawn")
    throw new Error(`${bin} could not be started`)
  }
  // Claude Code's own notices (its signed-out reply among them) arrive
  // as a message from a "<synthetic>" model: streamed like a reply, they
  // are not one, and the turn's result says what they were.
  const state = {
    live: true,
    turn: null as TurnSlot | null,
    synthetic: false,
    verified: !review,
    initViolation: false,
    toolUsed: false,
  }
  let stderrTail = ""
  const stderrDone = new Response(proc.stderr)
    .text()
    .then((text) => {
      stderrTail = text.slice(-2000)
    })
    .catch(() => {})
  const handle = (line: string) => {
    // Only JSON lines are events; a banner line is noise.
    let raw: Record<string, unknown> | null = null
    try {
      raw = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (review && raw?.type === "system" && raw.subtype === "init") {
      state.verified =
        Array.isArray(raw.tools) &&
        raw.tools.length === 0 &&
        Array.isArray(raw.mcp_servers) &&
        raw.mcp_servers.length === 0
      if (!state.verified) {
        state.initViolation = true
        session.cancel()
      }
    }
    // Capture Claude Code subscription rate-limit frames passively (zero
    // extra OAuth polling calls, avoids Anthropic /api/oauth/usage 429s).
    if (
      raw?.type === "rate_limit_event" ||
      raw?.rate_limit_info ||
      raw?.rate_limits
    ) {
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
      if (raw?.type === "rate_limit_event") return
    }
    // A tool call is reported when the agent makes it, before its
    // result comes back.
    if (raw?.type === "stream_event") {
      const inner = raw.event as {
        type?: unknown
        message?: { model?: unknown }
      } | null
      if (inner?.type === "message_start")
        state.synthetic = inner.message?.model === "<synthetic>"
    }
    if ((review || opts.finalOnly) && raw?.type === "assistant") {
      const content = (raw.message as { content?: unknown } | undefined)
        ?.content
      if (
        Array.isArray(content) &&
        content.some(
          (block) =>
            block &&
            typeof block === "object" &&
            (block as { type?: unknown }).type === "tool_use",
        )
      ) {
        if (review) {
          state.toolUsed = true
          session.cancel()
        } else if (state.turn) {
          // The assistant envelope can contain both a preamble and tool_use.
          state.turn.deltas = ""
          state.turn.texts.length = 0
          if (session.onActivity) claudeActivity(raw, session.onActivity)
          return
        }
      }
    }
    if (raw && session.onActivity) claudeActivity(raw, session.onActivity)
    // The init line (system/init) is not a start signal: measured on
    // 2.1.287, Claude Code sends it after the first user message, not
    // at startup, so the first turn is what proves the session.
    const event = parseClaudeLine(line)
    const turn = state.turn
    // Claude Code sends the reply as partial deltas under
    // --include-partial-messages; the whole-message event is a fallback.
    if (event?.delta) {
      if (!state.synthetic) {
        if (state.turn) state.turn.deltas += event.delta
        session.onDelta?.(event.delta)
      }
      return
    }
    if (event?.assistantText) {
      state.turn?.texts.push(event.assistantText)
      return
    }
    if (!event?.result || !turn) return
    state.turn = null
    const text = turn.deltas || turn.texts.join("") || event.result.text
    const signIn = `${event.result.error ?? ""}\n${text}\n${stderrTail}`
    if (review) {
      if (state.initViolation || state.toolUsed) {
        turn.reject(
          new ReviewIsolationError(
            "Claude Code did not confirm review isolation",
            state.initViolation ? "initialize" : "turn",
          ),
        )
        return
      }
      if (event.result.isError || state.synthetic) {
        if (looksAuthFailure(signIn)) {
          turn.reject(notLoggedIn("Claude Code", "turn"))
        } else if (PROVIDER_LIMIT.test(signIn)) {
          turn.reject(
            new SessionTurnError(
              event.result.error?.trim() || text || "Claude Code rate limit",
              { code: "rate_limit", stage: "turn" },
            ),
          )
        } else {
          turn.reject(
            new SessionTurnError(
              event.result.error?.trim() || text || "Claude Code run failed",
              { stage: "turn" },
            ),
          )
        }
        return
      }
      // Keep non-error auth detection narrow so Security verdicts mentioning
      // HTTP 401 or session expiry never false-positive as signed out.
      if (looksLoggedOut(signIn) && !event.result.usage?.completionTokens) {
        turn.reject(notLoggedIn("Claude Code", "turn"))
        return
      }
      if (!state.verified) {
        turn.reject(
          new ReviewIsolationError(
            "Claude Code did not confirm review isolation",
            "initialize",
          ),
        )
        return
      }
      if (raw?.stop_reason !== "end_turn") {
        turn.reject(
          new SessionTurnError(
            "Claude Code did not complete an isolated review",
            { stage: "turn" },
          ),
        )
        return
      }
      if (!turn.deltas && text) session.onDelta?.(text)
      turn.resolve({ stopReason: "end_turn", usage: event.result.usage })
      return
    }
    // A reply that never streamed still reaches the runner as one delta.
    if (!state.synthetic && !turn.deltas && text) session.onDelta?.(text)
    if (event.result.isError) {
      turn.reject(
        looksLoggedOut(signIn)
          ? notLoggedIn("Claude Code")
          : new SessionTurnError(
              event.result.error?.trim() || text || "Claude Code run failed",
            ),
      )
    } else if (
      looksLoggedOut(signIn) &&
      !event.result.usage?.completionTokens
    ) {
      turn.reject(notLoggedIn("Claude Code"))
    } else {
      turn.resolve({
        stopReason: "end_turn",
        usage: event.result.usage,
        ...(opts.finalOnly && !state.synthetic
          ? { finalText: event.result.text || turn.texts.at(-1) }
          : {}),
      })
    }
  }
  const stdoutDone = (async () => {
    if (!(proc.stdout instanceof ReadableStream)) return
    const reader = proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    const eat = (chunk: string) => {
      buffer += chunk
      let at = buffer.indexOf("\n")
      while (at >= 0) {
        handle(buffer.slice(0, at))
        buffer = buffer.slice(at + 1)
        at = buffer.indexOf("\n")
      }
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      eat(decoder.decode(value, { stream: true }))
    }
    const tail = decoder.decode()
    if (tail) eat(tail)
    if (buffer.trim()) handle(buffer)
  })().catch(() => {})
  void proc.exited.then(async (code) => {
    state.live = false
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled([stdoutDone, stderrDone]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, 500)
        }),
      ])
    } finally {
      clearTimeout(drainTimer)
    }
    const turn = state.turn
    state.turn = null
    if (!turn) return
    if (review) {
      if (state.initViolation || state.toolUsed) {
        turn.reject(
          new ReviewIsolationError(
            "Claude Code did not confirm review isolation",
            state.initViolation ? "initialize" : "turn",
          ),
        )
      } else if (looksAuthFailure(stderrTail)) {
        turn.reject(notLoggedIn("Claude Code", "turn"))
      } else if (PROVIDER_LIMIT.test(stderrTail)) {
        turn.reject(
          new SessionTurnError(
            stderrTail.trim().slice(-500) || "Claude Code rate limit",
            { code: "rate_limit", stage: "turn" },
          ),
        )
      } else {
        turn.reject(
          new ReviewCliUnavailableError(
            stderrTail.trim().slice(-500) ||
              `Claude Code exited with code ${code}`,
            "turn",
          ),
        )
      }
      return
    }
    turn.reject(
      new Error(
        stderrTail.trim().slice(-500) ||
          `Claude Code exited with code ${code}`,
      ),
    )
  })
  let closing: Promise<void> | null = null
  const session: SessionHandle = {
    get live() {
      return state.live
    },
    onDelta: undefined,
    prompt: (blocks) =>
      new Promise((resolve, reject) => {
        if (!state.live || state.turn) {
          reject(new Error("the Claude Code session is not taking a turn"))
          return
        }
        const content = blocks.map((block) =>
          block.type === "image"
            ? {
                type: "image",
                source: {
                  type: "base64",
                  media_type: block.mimeType,
                  data: block.data,
                },
              }
            : { type: "text", text: block.text },
        )
        state.synthetic = false
        state.turn = { deltas: "", texts: [], resolve, reject }
        try {
          proc.stdin.write(
            `${JSON.stringify({
              type: "user",
              message: { role: "user", content },
            })}\n`,
          )
        } catch (error) {
          state.turn = null
          reject(
            review
              ? new ReviewCliUnavailableError(describe(error), "turn")
              : error,
          )
        }
      }),
    // The stream-json interrupt request is not verified on this
    // version: a cancelled turn ends its process, and the conversation
    // with it.
    cancel: () => {
      state.live = false
      try {
        proc.kill()
      } catch {
        // already gone
      }
    },
    close: () => {
      if (closing) return closing
      state.live = false
      closing = (async () => {
        // Never await stdin.end() before kill: a hung child with an unread
        // >64 KiB pipe buffer would deadlock teardown and leak the slot.
        void Promise.resolve()
          .then(() => proc.stdin.end())
          .catch(() => {})
        try {
          proc.kill()
        } catch {
          // already gone
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            proc.exited,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                try {
                  proc.kill(9)
                } catch {
                  // already gone
                }
                resolve()
              }, review ? 200 : 3000)
            }),
          ])
          await proc.exited.catch(() => null)
        } finally {
          clearTimeout(timer)
          cleanup()
        }
      })()
      return closing
    },
  }
  if (setupSignal?.aborted) {
    await session.close()
    throw setupSignal.reason ?? new DOMException("Aborted", "AbortError")
  }
  return { session, systemPromptAppended: Boolean(opts.systemPrompt) }
}

// ---- Muse (MSP session host) ---------------------------------------------

type MuseSlot = {
  deltas: string
  // The items whose deltas are the agent's reply.
  messages: Set<string>
  turnId: string | null
  error: string | null
  resolve: (result: SessionTurnResult) => void
  reject: (error: unknown) => void
}

const MSP_APPROVE = (request: { params: Record<string, unknown> }) => {
  const choices = (request.params.availableChoices ?? []) as {
    choiceId?: unknown
    decision?: unknown
  }[]
  const pick = choices.find((item) =>
    ["approved", "approvedForSession"].includes(String(item.decision)),
  )
  return { choiceId: pick?.choiceId ?? choices[0]?.choiceId }
}

async function openMuseSession(
  opts: SessionOpenOptions,
): Promise<OpenedSession> {
  const bin = opts.env.OPEN_BOT_MUSE_BIN || "muse"
  const timeoutMs = setupTimeout(opts.env)
  const readScope = () => museScopeArgs(bin, opts.cwd, opts.env, opts.scope)
  const scopeArgs = await readScope()
  // --no-session-log: memory-only sessions, like the headless run.
  const argv = [
    bin,
    "serve",
    "--trust-workspace",
    "--disable-sandbox",
    "--no-session-log",
    ...scopeArgs,
  ]
  const state = {
    live: true,
    slot: null as MuseSlot | null,
    sessionId: null as string | null,
  }
  const temps: string[] = []
  const client = await AcpClient.spawn({
    argv,
    cwd: opts.cwd,
    env: spawnEnv(opts.env),
    onNotification: (method, params) => {
      const slot = state.slot
      if (!slot) return
      const row = params as {
        sessionId?: unknown
        turnId?: unknown
        itemId?: unknown
        delta?: unknown
        field?: unknown
        item?: { itemId?: unknown; kind?: unknown; id?: unknown }
        terminal?: unknown
        error?: { message?: unknown } | null
      }
      if (
        typeof row.sessionId === "string" &&
        row.sessionId !== state.sessionId
      )
        return
      if (slot.turnId && row.turnId && row.turnId !== slot.turnId) return
      if (method === "item/started" && row.item?.kind === "agentMessage") {
        const id = row.item.itemId ?? row.item.id
        if (typeof id === "string") {
          if (opts.finalOnly && !slot.messages.has(id)) {
            slot.messages.clear()
            slot.deltas = ""
          }
          slot.messages.add(id)
        }
      } else if (
        (method === "item/started" ||
          method === "item/updated" ||
          method === "item/completed") &&
        session.onActivity
      ) {
        museActivity(method, row, (event) => {
          if (opts.finalOnly && method === "item/started") slot.deltas = ""
          session.onActivity?.(event)
        })
      } else if (method === "item/delta") {
        const text =
          typeof row.itemId === "string" &&
          slot.messages.has(row.itemId) &&
          (row.field === undefined || row.field === "text") &&
          typeof row.delta === "string"
            ? row.delta
            : ""
        if (!text) return
        slot.deltas += text
        session.onDelta?.(text)
      } else if (
        method === "turn/completed" &&
        (slot.turnId === null ||
          row.turnId === undefined ||
          row.turnId === slot.turnId)
      ) {
        state.slot = null
        if (row.terminal === "cancelled")
          slot.resolve({ stopReason: "cancelled" })
        else if (row.terminal !== "completed" || slot.error)
          slot.reject(
            new SessionTurnError(
              slot.error ||
                textOf(row.error?.message) ||
                "Muse ended the turn without completing it",
            ),
          )
        else if (!slot.deltas)
          slot.reject(new Error("Muse ended the turn without a reply"))
        else slot.resolve({
          stopReason: "end_turn",
          ...(opts.finalOnly ? { finalText: slot.deltas } : {}),
        })
      }
    },
    // Nobody can answer for the user in a headless turn: tool use is
    // approved, a question is refused.
    onAgentRequest: (request, respond, reject) => {
      if (request.method === "approval/request") {
        respond(MSP_APPROVE(request))
        return
      }
      reject(ACP_METHOD_NOT_FOUND, "nobody can answer in a headless turn")
    },
    onExit: () => {
      state.live = false
      const slot = state.slot
      state.slot = null
      slot?.reject(
        new Error(client.stderr().trim().slice(-500) || "Muse exited"),
      )
    },
  })
  const fail = (error: unknown) => {
    void client.close()
    return error
  }
  // Muse refuses a session whose MCP server cannot start; the server
  // is dropped and the session asked for again.
  const servers = scopeMcpServers(
    bridgeMcpServers(opts.config, opts.env),
    opts.scope?.mcp,
  )
  const dropped = new Set<string>()
  let session: SessionHandle
  try {
    await client.request(
      "initialize",
      {
        clientInfo: {
          name: "open_bot_cli_bridge",
          title: "Open-bot",
          version: "1",
        },
        capabilities: { requestedCapabilities: ["sessionMcp"] },
      },
      { timeoutMs },
    )
    client.notify("initialized", {})
    for (;;) {
      const mcpServers: Record<string, unknown> = {}
      for (const [name, server] of Object.entries(servers)) {
        if (dropped.has(name)) continue
        // A closed union: Muse fails session/start on an entry without
        // its transport arm ("mcpServers does not match the supported
        // shape", measured on 1.4.28).
        mcpServers[name] =
          server.kind === "stdio"
            ? {
                transport: "stdio",
                command: server.command,
                args: server.args,
                env: server.env,
              }
            : {
                transport: "streamableHttp",
                url: server.url,
                headers: server.headers,
              }
      }
      session = {
        get live() {
          return state.live
        },
        // Muse can discover a new skill while the process is alive. A
        // changed deny list requires a fresh host with new -c overrides.
        canContinue:
          opts.scope?.skills != null || opts.scope?.mcp != null
            ? async () =>
                JSON.stringify(await readScope()) === JSON.stringify(scopeArgs)
            : undefined,
        onDelta: undefined,
        prompt: (blocks, turnOptions = opts) =>
          new Promise((resolve, reject) => {
            if (!state.live || state.slot || !state.sessionId) {
              reject(new Error("the Muse session is not taking a turn"))
              return
            }
            const mySlot = {
              deltas: "",
              messages: new Set<string>(),
              turnId: null as string | null,
              error: null as string | null,
              resolve,
              reject,
            }
            state.slot = mySlot
            client
              .request<{ turnId?: unknown }>(
                "turn/start",
                {
                  commandId: uuidv7(),
                  sessionId: state.sessionId,
                  input: blocks.flatMap((block) => {
                    if (block.type === "text")
                      return [{ type: "text", text: block.text }]
                    // The image part's field names are not verified on
                    // this version: the file is named instead, read by
                    // the harness's own file tool.
                    const path = tempFile(
                      "muse-image",
                      IMAGE_EXT[block.mimeType] ?? "png",
                      Buffer.from(block.data, "base64"),
                    )
                    temps.push(path)
                    return [
                      {
                        type: "text",
                        text: `[attached image: ${path} — open it with your file reading tool]`,
                      },
                    ]
                  }),
                  ...(turnOptions.effort
                    ? { reasoningEffort: turnOptions.effort }
                    : {}),
                },
                { timeoutMs: 120_000 },
              )
              .then((result) => {
                if (state.slot === mySlot)
                  mySlot.turnId = String(result?.turnId ?? "")
              })
              .catch((error: unknown) => {
                if (state.slot === mySlot) {
                  state.slot = null
                  mySlot.reject(error)
                }
              })
          }),
        cancel: () => {
          if (!state.sessionId) return
          client.notify("turn/cancel", {
            commandId: uuidv7(),
            sessionId: state.sessionId,
            ...(state.slot?.turnId ? { turnId: state.slot.turnId } : {}),
          })
        },
        close: async () => {
          state.live = false
          await client.close()
          for (const path of temps) rmSync(path, { force: true })
        },
      } as SessionHandle
      try {
        const opened = await client.request<{
          session?: { sessionId?: unknown }
        }>(
          "session/start",
          {
            commandId: uuidv7(),
            workspaceRoot: opts.cwd,
            approvalMode: "allowAll",
            ...(opts.model ? { modelId: opts.model } : {}),
            ...(opts.systemPrompt || Object.keys(mcpServers).length
              ? {
                  config: {
                    ...(opts.systemPrompt
                      ? { developerPrompt: opts.systemPrompt }
                      : {}),
                    ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
                  },
                }
              : {}),
          },
          { timeoutMs },
        )
        const sessionId = opened?.session?.sessionId
        if (typeof sessionId !== "string" || !sessionId)
          throw new Error("Muse opened no session")
        state.sessionId = sessionId
        return { session, systemPromptAppended: Boolean(opts.systemPrompt) }
      } catch (error) {
        const failed = refusedMcpServer(
          error instanceof Error ? error.message : "",
          servers,
        )
        if (!failed || !(failed in servers) || dropped.has(failed))
          throw fail(error)
        dropped.add(failed)
      }
    }
  } catch (error) {
    throw fail(error)
  }
}

// ---- Model catalogs --------------------------------------------------------
//
// Muse and Codex list their models over the same session protocols, so
// what opencode offers follows what the account may use. The catalog is
// remembered (owner-only file, replaced atomically): the boot-time
// merge and the bridge read it back, and a discovery that fails on a
// boot must not shrink the picker to the registry fallback.

const CACHE_FILES = {
  "muse-code": ["cli-bridge/muse-models.json", "muse"],
  codex: ["cli-bridge/codex-models.json", "codex"],
} as const satisfies Partial<Record<CliId, readonly [string, string]>>

type CatalogId = "muse-code" | "codex"

export function harnessModelsCachePath(home: string, id: CatalogId) {
  return join(home, ".open-bot", CACHE_FILES[id][0])
}

export function readHarnessModelsCache(home: string, id: CatalogId) {
  let models: unknown
  try {
    models = (
      JSON.parse(readFileSync(harnessModelsCachePath(home, id), "utf8")) as {
        models?: unknown
      }
    ).models
  } catch {
    return null
  }
  if (!Array.isArray(models)) return null
  const out: CliModel[] = []
  for (const item of models) {
    const row = item as Partial<CliModel> | null
    const modelId = row?.id
    if (typeof modelId !== "string" || !modelId) continue
    out.push({
      id: modelId,
      name: typeof row.name === "string" && row.name ? row.name : modelId,
      cliModel: typeof row.cliModel === "string" ? row.cliModel : null,
      context: numberOr(row.context, 200_000),
      output: numberOr(row.output, 32_000),
      variants: Array.isArray(row.variants)
        ? row.variants.filter(
            (item): item is string => typeof item === "string",
          )
        : [],
    })
    if (out.length >= 200) break
  }
  return out.length ? out : null
}

function rememberModels(home: string, id: CatalogId, models: CliModel[]) {
  const path = harnessModelsCachePath(home, id)
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ at: Date.now(), models })}\n`, {
    mode: 0o600,
  })
  renameSync(temp, path)
}

// Asks the harness for its catalog and remembers it: null when it gave
// none (not installed, no sign-in, no network).
async function discoverHarness(
  id: CatalogId,
  opts: { home: string; env: Record<string, string | undefined>; cwd?: string },
  ask: () => Promise<CliModel[]>,
): Promise<CliModel[] | null> {
  const models = await ask().catch((error: unknown) => {
    if (opts.env.OPEN_BOT_HARNESS_DEBUG)
      console.error(`[cli-bridge] ${id} catalog: ${describe(error)}`)
    return []
  })
  if (models.length === 0) return null
  try {
    rememberModels(opts.home, id, models)
  } catch {
    // the cache only saves a later run; the caller still has the models
  }
  return models
}

// The models Muse lists, asked of a session host of its own.
async function askMuse(opts: {
  env: Record<string, string | undefined>
  cwd?: string
}): Promise<CliModel[]> {
  const client = await AcpClient.spawn({
    argv: [opts.env.OPEN_BOT_MUSE_BIN || "muse", "serve", "--no-session-log"],
    cwd:
      opts.cwd ??
      opts.env.OPEN_BOT_WORKSPACE ??
      opts.env.HOME ??
      "/home/agent/workspace",
    env: spawnEnv(opts.env),
  })
  try {
    await client.request(
      "initialize",
      {
        clientInfo: {
          name: "open_bot_cli_bridge",
          title: "Open-bot",
          version: "1",
        },
      },
      { timeoutMs: setupTimeout(opts.env) },
    )
    client.notify("initialized", {})
    const listed = await client.request<{ models?: Record<string, unknown>[] }>(
      "model/list",
      {},
      { timeoutMs: setupTimeout(opts.env) },
    )
    return (listed?.models ?? []).flatMap((row) => {
      const id = row.modelId
      const label = row.displayLabel
      if (typeof id !== "string" || !id) return []
      const variants = Array.isArray(row.variants)
        ? row.variants.filter(
            (item): item is string => typeof item === "string",
          )
        : []
      return [
        {
          id,
          name: `Muse · ${typeof label === "string" && label ? label : id}`,
          cliModel: id,
          context: numberOr(row.contextLimit, 200_000),
          output: numberOr(row.outputLimit, 32_000),
          variants,
        },
      ]
    })
  } finally {
    await client.close()
  }
}

// The models Codex lists: the catalog answers before any sign-in.
async function askCodex(opts: {
  env: Record<string, string | undefined>
  cwd?: string
}): Promise<CliModel[]> {
  const client = await AcpClient.spawn({
    argv: [opts.env.OPEN_BOT_CODEX_BIN || "codex", "app-server"],
    cwd:
      opts.cwd ??
      opts.env.OPEN_BOT_WORKSPACE ??
      opts.env.HOME ??
      "/home/agent/workspace",
    env: spawnEnv(opts.env),
  })
  try {
    await client.request(
      "initialize",
      { clientInfo: { name: "open_bot_cli_bridge", version: "1" } },
      { timeoutMs: setupTimeout(opts.env) },
    )
    client.notify("initialized", {})
    const listed = await client.request<{ data?: Record<string, unknown>[] }>(
      "model/list",
      {},
      { timeoutMs: setupTimeout(opts.env) },
    )
    return (listed?.data ?? []).flatMap((row) => {
      const id = row.model ?? row.id
      if (typeof id !== "string" || !id || row.hidden === true) return []
      const efforts = Array.isArray(row.supportedReasoningEfforts)
        ? row.supportedReasoningEfforts.flatMap((item) => {
            const effort = (item as { reasoningEffort?: unknown })
              .reasoningEffort
            return typeof effort === "string" ? [effort] : []
          })
        : []
      const label = row.displayName
      return [
        {
          id,
          name: `Codex · ${typeof label === "string" && label ? label : id}`,
          cliModel: id,
          ...CODEX_MODEL_LIMIT,
          variants: efforts,
        },
      ]
    })
  } finally {
    await client.close()
  }
}

const CODEX_MODEL_LIMIT = { context: 200_000, output: 32_000 }

export async function discoverHarnessModels(opts: {
  home: string
  env: Record<string, string | undefined>
  cwd?: string
  preferCached?: boolean
  onlyProvider?: "codex" | "muse-code"
}): Promise<DiscoveredModels> {
  const cached: DiscoveredModels =
    opts.preferCached || opts.onlyProvider
      ? rememberedHarnessModels(opts.home)
      : {}
  const probeMuse = !opts.onlyProvider || opts.onlyProvider === "muse-code"
  const probeCodex = !opts.onlyProvider || opts.onlyProvider === "codex"
  const [muse, codex] = await Promise.all([
    probeMuse
      ? (opts.preferCached ? cached["muse-code"] : undefined) ??
        discoverHarness("muse-code", opts, () => askMuse(opts))
      : cached["muse-code"],
    probeCodex
      ? (opts.preferCached ? cached.codex : undefined) ??
        discoverHarness("codex", opts, () => askCodex(opts))
      : cached.codex,
  ])
  return {
    ...(muse ? { "muse-code": muse } : {}),
    ...(codex ? { codex } : {}),
  }
}

// What the harnesses last published, as the bridge needs it on a request.
export function rememberedHarnessModels(home: string): DiscoveredModels {
  const muse = readHarnessModelsCache(home, "muse-code")
  const codex = readHarnessModelsCache(home, "codex")
  return {
    ...(muse ? { "muse-code": muse } : {}),
    ...(codex ? { codex } : {}),
  }
}

const numberOr = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback

// ---- Codex (app-server) ---------------------------------------------------

type CodexErrorObj = {
  message?: unknown
  additionalDetails?: unknown
  codexErrorInfo?: unknown
}

type CodexMessageBuffer = {
  id: string
  phase?: string
  deltas: string
  completedText?: string
}

type CodexSlot = {
  deltas: string
  messages: Map<string, CodexMessageBuffer>
  messageOrder: string[]
  turnId: string | null
  error: string | null
  errorObj: CodexErrorObj | null
  resolve: (result: SessionTurnResult) => void
  reject: (error: unknown) => void
}

function parseCodexErrorInfo(info: unknown): {
  kind: string | null
  httpStatusCode: number | null
} {
  if (typeof info === "string") return { kind: info, httpStatusCode: null }
  if (!info || typeof info !== "object" || Array.isArray(info))
    return { kind: null, httpStatusCode: null }
  const obj = info as Record<string, unknown>
  const statusOf = (rec: unknown): number | null => {
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null
    const r = rec as Record<string, unknown>
    const code = r.httpStatusCode ?? r.http_status_code
    return typeof code === "number" && Number.isFinite(code) ? code : null
  }
  if (typeof obj.type === "string") {
    return { kind: obj.type, httpStatusCode: statusOf(obj) }
  }
  const keys = Object.keys(obj)
  if (!keys.length) return { kind: null, httpStatusCode: null }
  const kind = keys[0]!
  return {
    kind,
    httpStatusCode: statusOf(obj[kind]) ?? statusOf(obj),
  }
}

function classifyCodexTurnError(
  errorObj: CodexErrorObj | null | undefined,
  fallbackMessage: string | null,
  review: boolean,
): Error {
  const message =
    textOf(errorObj?.message) ||
    fallbackMessage ||
    "Codex ended the turn without completing it"
  if (!review) return new SessionTurnError(message)
  const details = textOf(errorObj?.additionalDetails) || ""
  const combined = details ? `${message}\n${details}` : message
  const { kind, httpStatusCode } = parseCodexErrorInfo(errorObj?.codexErrorInfo)
  // Prefer structured codexErrorInfo classifications before text regexes so a
  // structured context/limit message containing "401" never misclassifies.
  if (kind === "sandboxError") return new ReviewIsolationError(message, "turn")
  if (kind === "unauthorized" || httpStatusCode === 401)
    return notLoggedIn("Codex", "turn")
  if (kind === "usageLimitExceeded" || httpStatusCode === 429)
    return new SessionTurnError(message, { code: "rate_limit", stage: "turn" })
  if (kind === "contextWindowExceeded")
    return new SessionTurnError(message, {
      code: "context_window_exceeded",
      stage: "turn",
    })
  if (looksAuthFailure(combined)) return notLoggedIn("Codex", "turn")
  if (PROVIDER_LIMIT.test(combined))
    return new SessionTurnError(message, { code: "rate_limit", stage: "turn" })
  return new SessionTurnError(message, {
    code: kind ?? undefined,
    stage: "turn",
  })
}

function classifyCodexRpcError(error: unknown, stage: ReviewErrorStage): Error {
  if (
    error instanceof ReviewOutdatedCliError ||
    error instanceof ReviewIsolationError ||
    error instanceof ReviewTimeoutError ||
    error instanceof ReviewCliUnavailableError ||
    error instanceof SessionAuthError ||
    error instanceof SessionTurnError
  )
    return error
  if (error instanceof AcpError) {
    if (error.code === -1) return new ReviewTimeoutError(error.message, stage)
    const extra =
      typeof error.data === "string"
        ? error.data
        : error.data
          ? JSON.stringify(error.data)
          : ""
    const combined = extra ? `${error.message}\n${extra}` : error.message
    if (looksAuthFailure(combined)) return notLoggedIn("Codex", stage)
    if (PROVIDER_LIMIT.test(combined))
      return new SessionTurnError(error.message, { code: "rate_limit", stage })
    if (stage === "turn")
      return new SessionTurnError(error.message, { stage })
    return new ReviewCliUnavailableError(error.message, stage)
  }
  if (error instanceof AcpClosedError)
    return new ReviewCliUnavailableError(error.message, stage)
  return error instanceof Error ? error : new Error(String(error))
}

function ensureCodexMessage(slot: CodexSlot, id: string): CodexMessageBuffer {
  let buf = slot.messages.get(id)
  if (!buf) {
    buf = { id, deltas: "" }
    slot.messages.set(id, buf)
    slot.messageOrder.push(id)
  }
  return buf
}

function selectCodexFinalReply(slot: CodexSlot, automation = false): string {
  const textFor = (id: string) => {
    const buf = slot.messages.get(id)
    if (!buf) return ""
    if (automation && buf.completedText !== undefined) return buf.completedText
    return buf.completedText || buf.deltas
  }
  for (let i = slot.messageOrder.length - 1; i >= 0; i--) {
    const id = slot.messageOrder[i]!
    const buf = slot.messages.get(id)
    if (buf?.phase === "final_answer") {
      const text = textFor(id)
      if (text.trim()) return text
      // An explicitly empty final reply supersedes all earlier candidates.
      if (automation) return ""
    }
  }
  for (let i = slot.messageOrder.length - 1; i >= 0; i--) {
    const id = slot.messageOrder[i]!
    const text = slot.messages.get(id)?.phase === "commentary" ? "" : textFor(id)
    if (text.trim()) return text
    if (automation) return ""
  }
  return ""
}

async function openCodexSession(
  opts: SessionOpenOptions,
  review = false,
  setupSignal?: AbortSignal,
  onStage?: (stage: ReviewErrorStage) => void,
): Promise<OpenedSession> {
  const bin = opts.env.OPEN_BOT_CODEX_BIN || "codex"
  const collectReply = review || opts.finalOnly
  const timeoutMs = setupTimeout(opts.env)
  const state = { live: true, slot: null as CodexSlot | null }
  let threadId: string | null = null
  const temps: string[] = []
  const spawnHome = opts.env.HOME || homedir()
  const spawnMarker = readActiveAccountMarker(spawnHome, "codex")
  if (setupSignal?.aborted) {
    throw setupSignal.reason ?? new DOMException("Aborted", "AbortError")
  }
  onStage?.("spawn")
  let client: AcpClient
  try {
    client = await AcpClient.spawn({
      argv: [bin, "app-server"],
      cwd: opts.cwd,
      env: spawnEnv(opts.env),
      onNotification: (method, params) => {
        const row = params as {
          threadId?: unknown
          turnId?: unknown
          itemId?: unknown
          delta?: unknown
          error?: CodexErrorObj | null
          item?: Record<string, unknown>
          turn?: {
            id?: unknown
            status?: unknown
            error?: CodexErrorObj | null
          }
        }
        if (method === "account/rateLimits/updated") {
          const snap = parseCodexAppServerRateLimits(
            params,
            Date.now(),
            "passive",
          )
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
          return
        }
        const slot = state.slot
        if (row.threadId && row.threadId !== threadId) return
        if (slot?.turnId && row.turnId && row.turnId !== slot.turnId) return
        if (method === "error" && slot && row.error) {
          slot.errorObj = row.error
          if (typeof row.error.message === "string")
            slot.error = row.error.message
        }
        if (slot && session.onActivity)
          codexActivity(method, row.item, (event) => {
            if (opts.finalOnly && method === "item/started") {
              slot.messages.clear()
              slot.messageOrder.length = 0
            }
            session.onActivity?.(event)
          })
        if (!slot) return
        if (
          collectReply &&
          method === "item/started" &&
          row.item?.type === "agentMessage"
        ) {
          const buf = ensureCodexMessage(
            slot,
            textOf(row.item.id) ?? "__default__",
          )
          if (typeof row.item.phase === "string") buf.phase = row.item.phase
          return
        }
        if (
          collectReply &&
          method === "item/completed" &&
          row.item?.type === "agentMessage"
        ) {
          const buf = ensureCodexMessage(
            slot,
            textOf(row.item.id) ?? "__default__",
          )
          if (typeof row.item.phase === "string") buf.phase = row.item.phase
          if (typeof row.item.text === "string")
            buf.completedText = row.item.text
          return
        }
        if (
          method === "item/agentMessage/delta" &&
          typeof row.delta === "string"
        ) {
          if (collectReply) {
            const buf = ensureCodexMessage(
              slot,
              textOf(row.itemId) ?? "__default__",
            )
            buf.deltas += row.delta
          } else {
            slot.deltas += row.delta
            session.onDelta?.(row.delta)
          }
        } else if (
          method === "turn/completed" &&
          (slot.turnId === null || row.turn?.id === slot.turnId)
        ) {
          state.slot = null
          const status = row.turn?.status
          if (status === "interrupted")
            slot.resolve({ stopReason: "cancelled" })
          else if (status !== "completed") {
            const terminalError = row.turn?.error ?? slot.errorObj
            slot.reject(
              classifyCodexTurnError(terminalError, slot.error, review),
            )
          } else if (collectReply) {
            const replyText = selectCodexFinalReply(slot, opts.finalOnly)
            if (!replyText)
              slot.reject(
                new SessionTurnError("Codex ended the turn without a reply", {
                  code: "empty_reply",
                  stage: "turn",
                }),
              )
            else {
              session.onDelta?.(replyText)
              slot.resolve({ stopReason: "end_turn" })
            }
          } else if (!slot.deltas)
            slot.reject(new Error("Codex ended the turn without a reply"))
          else slot.resolve({ stopReason: "end_turn" })
        }
      },
      // The thread runs with approvals off; anything still asked is
      // refused rather than answered for the user.
      onAgentRequest: (_request, _respond, reject) => {
        reject(ACP_METHOD_NOT_FOUND, "nobody can answer in a headless turn")
      },
      onExit: () => {
        state.live = false
        const slot = state.slot
        state.slot = null
        if (!slot) return
        const stderr = client.stderr().trim().slice(-500)
        if (review) {
          if (looksAuthFailure(stderr))
            slot.reject(notLoggedIn("Codex", "turn"))
          else if (PROVIDER_LIMIT.test(stderr))
            slot.reject(
              new SessionTurnError(stderr || "Codex rate limit", {
                code: "rate_limit",
                stage: "turn",
              }),
            )
          else
            slot.reject(
              new ReviewCliUnavailableError(stderr || "Codex exited", "turn"),
            )
          return
        }
        slot.reject(new Error(stderr || "Codex exited"))
      },
    })
  } catch (error) {
    if (review)
      throw new ReviewCliUnavailableError(describe(error), "spawn")
    throw error
  }
  const closeClient = () =>
    client.close(review ? { graceMs: 200, termMs: 200 } : undefined)
  const fail = async (error: unknown) => {
    await closeClient()
    return error
  }
  const onSetupAbort = () => {
    void closeClient()
  }
  if (setupSignal) {
    if (setupSignal.aborted) {
      await closeClient()
      throw setupSignal.reason ?? new DOMException("Aborted", "AbortError")
    }
    setupSignal.addEventListener("abort", onSetupAbort, { once: true })
  }
  let session: SessionHandle
  try {
    onStage?.("initialize")
    let init: { userAgent?: string }
    try {
      init = await client.request<{ userAgent?: string }>(
        "initialize",
        {
          clientInfo: { name: "open_bot_cli_bridge", version: "1" },
          ...(review ? { capabilities: { experimentalApi: true } } : {}),
        },
        { timeoutMs },
      )
    } catch (error) {
      throw review ? classifyCodexRpcError(error, "initialize") : error
    }
    client.notify("initialized", {})
    if (review) {
      // Old app-servers can silently ignore an unknown thread/start field.
      const version = /^open_bot_cli_bridge\/(\d+)\.(\d+)\./.exec(
        init.userAgent ?? "",
      )
      if (!version || (Number(version[1]) === 0 && Number(version[2]) < 179))
        throw new ReviewOutdatedCliError(
          "Update Codex for isolated plugin reviews",
          "initialize",
        )
    }
    // A missing sign-in is answered here, not after Codex's own retries.
    onStage?.("account_read")
    if (review) {
      let account: { account?: unknown } | null = null
      try {
        account = await client.request<{ account?: unknown }>(
          "account/read",
          { refreshToken: false },
          { timeoutMs },
        )
      } catch (error) {
        if (!(error instanceof AcpError) || error.code === -1)
          throw classifyCodexRpcError(error, "account_read")
      }
      if (!account?.account) {
        try {
          account = await client.request<{ account?: unknown }>(
            "account/read",
            { refreshToken: true },
            { timeoutMs },
          )
        } catch (error) {
          throw classifyCodexRpcError(error, "account_read")
        }
      }
      if (!account?.account) throw notLoggedIn("Codex", "account_read")
    } else {
      let account: { account?: unknown } | null = null
      try {
        account = await client.request<{ account?: unknown }>(
          "account/read",
          { refreshToken: false },
          { timeoutMs },
        )
      } catch (error) {
        if (!(error instanceof AcpError) || error.code === -1) throw error
      }
      if (!account?.account) {
        try {
          account = await client.request<{ account?: unknown }>(
            "account/read",
            { refreshToken: true },
            { timeoutMs },
          )
        } catch (error) {
          if (error instanceof AcpError && error.code !== -1) {
            const extra =
              typeof error.data === "string"
                ? error.data
                : error.data
                  ? JSON.stringify(error.data)
                  : ""
            const combined = extra
              ? `${error.message}\n${extra}`
              : error.message
            if (looksAuthFailure(combined)) throw notLoggedIn("Codex")
          }
          throw error
        }
      }
      if (!account?.account) throw notLoggedIn("Codex")
    }
    const config = review
      ? {}
      : await codexThreadConfig(client, opts, timeoutMs)
    session = {
      canContinue: codexCanContinue(client, opts, timeoutMs, config),
      get live() {
        return state.live
      },
      onDelta: undefined,
      prompt: (blocks, turnOptions = opts) =>
        new Promise((resolve, reject) => {
          if (!state.live || state.slot || !threadId) {
            reject(new Error("the Codex thread is not taking a turn"))
            return
          }
          const mySlot: CodexSlot = {
            deltas: "",
            messages: new Map(),
            messageOrder: [],
            turnId: null,
            error: null,
            errorObj: null,
            resolve,
            reject,
          }
          state.slot = mySlot
          client
            .request<{ turn?: { id?: unknown } }>(
              "turn/start",
              {
                threadId,
                input: blocks.map((block) => {
                  if (block.type === "text")
                    return { type: "text", text: block.text, text_elements: [] }
                  // Codex reads an image off disk, not off the wire.
                  const path = tempFile(
                    "codex-image",
                    IMAGE_EXT[block.mimeType] ?? "png",
                    Buffer.from(block.data, "base64"),
                  )
                  temps.push(path)
                  return { type: "localImage", path }
                }),
                ...(turnOptions.model ? { model: turnOptions.model } : {}),
                ...(turnOptions.effort ? { effort: turnOptions.effort } : {}),
              },
              { timeoutMs: 120_000 },
            )
            .then((result) => {
              if (state.slot === mySlot)
                mySlot.turnId = String(result?.turn?.id ?? "")
            })
            .catch((error: unknown) => {
              if (state.slot === mySlot) {
                state.slot = null
                mySlot.reject(
                  review ? classifyCodexRpcError(error, "turn") : error,
                )
              }
            })
        }),
      cancel: () => {
        if (!threadId) return
        client.notify("turn/interrupt", {
          threadId,
          ...(state.slot?.turnId ? { turnId: state.slot.turnId } : {}),
        })
      },
      close: async () => {
        state.live = false
        await closeClient()
        for (const path of temps) rmSync(path, { force: true })
      },
    } as SessionHandle
    onStage?.("thread_start")
    let started: {
      thread?: { id?: unknown; ephemeral?: boolean; environments?: unknown[] }
      sandbox?: { type?: string; networkAccess?: boolean }
      isolatedDynamicTools?: boolean
    }
    try {
      started = await client.request(
        "thread/start",
        review
          ? {
              cwd: opts.cwd,
              approvalPolicy: "never",
              sandbox: "read-only",
              isolatedDynamicTools: true,
              dynamicTools: [],
              environments: [],
              ephemeral: true,
              model: opts.model,
              baseInstructions: "Review supplied text only. You have no tools.",
              developerInstructions: opts.systemPrompt,
            }
          : {
              cwd: opts.cwd,
              approvalPolicy: "never",
              sandbox: "danger-full-access",
              ephemeral: true,
              ...(opts.systemPrompt
                ? { developerInstructions: opts.systemPrompt }
                : {}),
              ...(Object.keys(config).length ? { config } : {}),
            },
        {
          timeoutMs: parsePositiveMs(opts.env.OPEN_BOT_ACP_TIMEOUT_MS, 60_000),
        },
      )
    } catch (error) {
      throw review ? classifyCodexRpcError(error, "thread_start") : error
    }
    if (
      review &&
      (started.thread?.ephemeral !== true ||
        started.thread.environments?.length !== 0 ||
        started.sandbox?.type !== "readOnly" ||
        started.sandbox.networkAccess !== false ||
        started.isolatedDynamicTools === false)
    )
      throw new ReviewIsolationError(
        "Codex did not confirm review isolation",
        "thread_start",
      )
    const id = started?.thread?.id
    if (typeof id !== "string" || !id)
      throw review
        ? new ReviewCliUnavailableError("Codex opened no thread", "thread_start")
        : new Error("Codex opened no thread")
    if (setupSignal?.aborted) {
      throw setupSignal.reason ?? new DOMException("Aborted", "AbortError")
    }
    threadId = id
    return { session, systemPromptAppended: Boolean(opts.systemPrompt) }
  } catch (error) {
    throw await fail(error)
  } finally {
    setupSignal?.removeEventListener("abort", onSetupAbort)
  }
}

const DEFAULT_REVIEW_STEP_TIMEOUT_MS = 10 * 60_000

type ReviewWaiter = {
  limit: number
  signal: AbortSignal
  grant: () => void
  onAbort: () => void
}

let reviewActive = 0
const reviewQueue: ReviewWaiter[] = []

function reviewConcurrencyLimit(env: Record<string, string | undefined>) {
  const n = Number(env.OPEN_BOT_REVIEW_CONCURRENCY)
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 4) : 2
}

function drainReviewQueue() {
  while (reviewQueue.length > 0 && reviewActive < reviewQueue[0]!.limit) {
    const waiter = reviewQueue.shift()!
    waiter.signal.removeEventListener("abort", waiter.onAbort)
    if (waiter.signal.aborted) continue
    reviewActive++
    waiter.grant()
  }
}

function acquireReviewSlot(
  limit: number,
  signal: AbortSignal,
): Promise<() => void> {
  signal.throwIfAborted()
  let released = false
  const release = () => {
    if (released) return
    released = true
    reviewActive = Math.max(0, reviewActive - 1)
    drainReviewQueue()
  }
  if (reviewActive < limit && reviewQueue.length === 0) {
    reviewActive++
    return Promise.resolve(release)
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter: ReviewWaiter = {
      limit,
      signal,
      grant: () => resolve(release),
      onAbort: () => {
        const idx = reviewQueue.indexOf(waiter)
        if (idx >= 0) reviewQueue.splice(idx, 1)
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
        drainReviewQueue()
      },
    }
    signal.addEventListener("abort", waiter.onAbort, { once: true })
    reviewQueue.push(waiter)
  })
}

// One fresh process per review step. This never enters the conversation pool,
// inherits an MCP catalog or retries with a regular chat transport.
export async function isolatedReviewText(
  provider: string,
  opts: SessionOpenOptions,
  prompt: string,
  signal: AbortSignal,
) {
  const open =
    provider === "codex"
      ? openCodexSession
      : provider === "claude-code"
        ? openClaudeSession
        : null
  if (!open) throw new Error("Unsupported review provider")
  const release = await acquireReviewSlot(
    reviewConcurrencyLimit(opts.env),
    signal,
  )
  let stage: ReviewErrorStage = "spawn"
  let activity = false
  let stepTimeout: AbortSignal | undefined
  try {
    const stepTimeoutMs = parsePositiveMs(
      opts.env.OPEN_BOT_REVIEW_STEP_TIMEOUT_MS,
      DEFAULT_REVIEW_STEP_TIMEOUT_MS,
    )
    stepTimeout = AbortSignal.timeout(stepTimeoutMs)
    const combined = AbortSignal.any([signal, stepTimeout])
    combined.throwIfAborted()
    const { session } = await open(opts, true, combined, (nextStage) => {
      stage = nextStage
    })
    const abort = () => {
      session.cancel()
      void session.close()
    }
    combined.addEventListener("abort", abort, { once: true })
    try {
      combined.throwIfAborted()
      stage = "turn"
      let text = ""
      session.onActivity = () => {
        activity = true
        session.cancel()
      }
      session.onDelta = (delta) => {
        text += delta
      }
      const result = await session.prompt([{ type: "text", text: prompt }])
      combined.throwIfAborted()
      if (activity)
        throw new ReviewIsolationError(
          "Isolated review attempted tool activity",
          "turn",
        )
      if (result.stopReason !== "end_turn" || !text.trim())
        throw new SessionTurnError("Invalid isolated review turn", {
          stage: "turn",
        })
      return text.trim()
    } finally {
      combined.removeEventListener("abort", abort)
      await session.close()
    }
  } catch (error) {
    if (activity && !signal.aborted && !(error instanceof ReviewIsolationError))
      throw new ReviewIsolationError(
        "Isolated review attempted tool activity",
        "turn",
      )
    if (stepTimeout?.aborted && !signal.aborted)
      throw new ReviewTimeoutError(
        "Isolated review step timed out",
        errorStageOf(error) ?? stage,
      )
    if (signal.aborted && !errorStageOf(error)) {
      const aborted = new Error("Isolated review aborted") as Error & {
        stage?: ReviewErrorStage
      }
      aborted.stage = stage
      throw aborted
    }
    throw error
  } finally {
    release()
  }
}

export const claudeTransport: SessionTransport = {
  label: "Claude Code",
  open: openClaudeSession,
  // The model and the effort are startup flags of the one process.
  // A thread whose persona narrowed its scope reopens the session.
  sessionKey: (opts) =>
    `${opts.model ?? ""}|${opts.effort ?? ""}|${personaScopeKey(opts.scope)}`,
}

export const museTransport: SessionTransport = {
  label: "Muse",
  open: openMuseSession,
  // Chosen when the session starts; the effort rides each turn.
  sessionKey: (opts) => `${opts.model ?? ""}|${personaScopeKey(opts.scope)}`,
}

export const codexTransport: SessionTransport = {
  label: "Codex",
  open: openCodexSession,
  // The thread is created with its MCP servers: a changed scope is
  // another thread.
  sessionKey: (opts) => personaScopeKey(opts.scope),
}

// Every session transport by the registry's session kind.
export const harnessTransports = {
  claude: claudeTransport,
  muse: museTransport,
  codex: codexTransport,
} as const satisfies Partial<Record<CliSession["kind"], SessionTransport>>

// Opens one transport directly: the contract each one keeps, for tests
// and probes.
export async function openTestSession(
  kind: keyof typeof harnessTransports,
  opts: SessionOpenOptions,
): Promise<OpenedSession> {
  return harnessTransports[kind].open(opts)
}
