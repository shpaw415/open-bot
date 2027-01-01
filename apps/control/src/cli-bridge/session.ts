// One harness process per conversation — the shape T3 Code gives its
// subscription harnesses (Claude Code, Muse, Codex, Antigravity). The
// desktop is allow-all, so nobody can answer a permission prompt or a
// question in a headless turn: every transport approves tool use and
// declines what was meant for the user.
//
// This module is the contract between the bridge's conversation runner
// (server.ts) and each transport. The CLIs are spoken to over their own
// stateful protocol — ACP (acp-session.ts), Claude Code's bidirectional
// stream-json, Muse's MSP, Codex's app-server (harness.ts) — with no
// dependency beyond bun: the bridge runs in the desktop image as bare
// .ts files.

import type { Activity } from "./activity"
import { parsePositiveMs, type PersonaScope } from "./providers"

export type ReviewErrorStage =
  | "spawn"
  | "initialize"
  | "account_read"
  | "thread_start"
  | "turn"
  | "read_request"
  | "checkpoint"
  | "request"

export type Usage = {
  promptTokens: number
  completionTokens: number
}

// A prompt as the transports take it: the ACP content shapes.
export type SessionBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }

export type SessionTurnResult = {
  stopReason?: string
  usage?: Usage
  // Some transports supply the final answer separately from progress deltas.
  finalText?: string
}

export type SessionHandle = {
  // False once the harness process is gone.
  live: boolean
  // The turn's text as it streams; set by the runner for one turn.
  onDelta: ((text: string) => void) | undefined
  onActivity?: (event: Activity) => void
  // Runs one turn to its end. The runner already streamed the text
  // through onDelta; the result carries how it ended and what it used.
  prompt(
    blocks: SessionBlock[],
    turn?: Pick<SessionOpenOptions, "model" | "effort">,
  ): Promise<SessionTurnResult>
  // Recheck catalogs that the CLI can reload while the thread is alive.
  canContinue?(): Promise<boolean>
  // Switches the model for the next turn, when the protocol can.
  setModel?(model: string): Promise<void>
  // Ends the running turn, if any.
  cancel(): void
  close(): Promise<void>
}

export type SessionOpenOptions = {
  env: Record<string, string | undefined>
  cwd: string
  // The desktop's opencode.json, for its MCP servers.
  config: unknown
  systemPrompt: string
  finalOnly?: boolean
  model: string | null
  effort: string | undefined
  // The persona's scope for the thread, when it restricts anything.
  scope?: PersonaScope
}

export type OpenedSession = {
  session: SessionHandle
  // True when the harness already holds the system instructions.
  systemPromptAppended: boolean
}

export type SessionTransport = {
  label: string
  open: (opts: SessionOpenOptions) => Promise<OpenedSession>
  // What a session fixes at startup. A turn that asks for another
  // value reopens the conversation's session (told the thread so far).
  sessionKey?: (opts: SessionOpenOptions) => string
}

// The harness has no sign-in: the turn is a 401, and the headless run
// (which would say the same) is skipped.
export class SessionAuthError extends Error {
  readonly stage?: ReviewErrorStage
  constructor(message: string, stage?: ReviewErrorStage) {
    super(message)
    this.name = "SessionAuthError"
    this.stage = stage
  }
}

// The harness ran the turn and reported its failure (a model error, a
// refused request): an answer, not a transport problem, so the headless
// run is not tried behind it.
export class SessionTurnError extends Error {
  readonly code?: string
  readonly stage?: ReviewErrorStage
  constructor(
    message: string,
    options?: { code?: string; stage?: ReviewErrorStage },
  ) {
    super(message)
    this.name = "SessionTurnError"
    this.code = options?.code
    this.stage = options?.stage
  }
}

// MSP's command ids must be UUIDv7.
export function uuidv7(): string {
  const ms = BigInt(Date.now())
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  for (let i = 5; i >= 0; i--)
    bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn)
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((n) => n.toString(16).padStart(2, "0"))
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`
}

export const SETUP_TIMEOUT_MS = 30_000

export function setupTimeout(env: Record<string, string | undefined>) {
  return parsePositiveMs(env.OPEN_BOT_ACP_TIMEOUT_MS, SETUP_TIMEOUT_MS)
}
