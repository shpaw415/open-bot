// A minimal Agent Client Protocol client for the desktop bridge: JSON-RPC
// 2.0 over the agent's stdio, one message per line, no dependencies (the
// bridge ships as bare .ts files under /opt/open-bot/cli-bridge). This is
// the protocol an editor drives an agent with — the same one T3 Code
// drives `agy acp` with — so the agent keeps one live session per
// conversation instead of a cold run per request.
// Spec: https://agentclientprotocol.com/overview/protocol

export type AcpAgentInfo = { name?: string; title?: string; version?: string }

export type AcpInitializeResult = {
  protocolVersion?: number
  agentCapabilities?: Record<string, unknown>
  authMethods?: { id: string; name?: string; description?: string }[]
  agentInfo?: AcpAgentInfo
}

// A request the agent sends while a turn runs (permission prompts, file
// reads…). `respond` accepts it, `reject` answers with a JSON-RPC error.
export type AcpAgentRequest = {
  id: number | string
  method: string
  params: Record<string, unknown>
}
export type AcpAgentRequestHandler = (
  request: AcpAgentRequest,
  respond: (result: unknown) => void,
  reject: (code: number, message: string) => void,
) => void | Promise<void>

export type AcpClientOptions = {
  argv: string[]
  cwd: string
  env: Record<string, string>
  onNotification?: (method: string, params: unknown) => void
  // Anything not answered here gets "method not found", which is what
  // the spec asks a client to do for requests it does not implement.
  onAgentRequest?: AcpAgentRequestHandler
  onExit?: (code: number | null) => void
}

// The agent's own codes for "sign in first". Antigravity answers -32000
// "Authentication required" and, with no browser to open, -32603 "No
// browser is available here".
export const ACP_AUTH_REQUIRED = -32000
export const ACP_INTERNAL = -32603
export const ACP_METHOD_NOT_FOUND = -32601

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = "AcpError"
  }
}

export class AcpClosedError extends Error {
  constructor(message = "the agent process is gone") {
    super(message)
    this.name = "AcpClosedError"
  }
}

type Pending = {
  method: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer?: ReturnType<typeof setTimeout>
}

const STDERR_TAIL = 2000

export class AcpClient {
  private pending = new Map<number | string, Pending>()
  private nextId = 1
  private stderrTail = ""
  private closed = false
  private closing: Promise<void> | null = null
  readonly exited: Promise<number | null>

  private constructor(
    private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">,
    private readonly options: AcpClientOptions,
  ) {
    this.exited = proc.exited
    const stdoutDone = this.readStdout()
    const stderrDone = this.readStderr()
    void proc.exited.then(async (code) => {
      // Let buffered final JSON-RPC responses and stderr diagnostics drain
      // before rejecting pending requests, bounded so an inherited-FD
      // grandchild can never stall exit handling.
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
      this.onExit(code)
    })
  }

  static async spawn(options: AcpClientOptions): Promise<AcpClient> {
    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">
    try {
      proc = Bun.spawn({
        cmd: options.argv,
        cwd: options.cwd,
        env: options.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
    } catch (error) {
      throw new AcpClosedError(
        error instanceof Error ? error.message : "could not start the agent",
      )
    }
    return new AcpClient(proc, options)
  }

  /** The last bytes the agent wrote to stderr: the failure detail when a
   * run dies before saying anything on the protocol. */
  stderr() {
    return this.stderrTail
  }

  isClosed() {
    return this.closed
  }

  async request<T = unknown>(
    method: string,
    params: unknown,
    opts: { id?: number; timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.closed) throw new AcpClosedError()
    const id = opts.id ?? this.nextId++
    const message = { jsonrpc: "2.0", id, method, params }
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        method,
        resolve: (value) => resolve(value as T),
        reject,
      }
      if (opts.timeoutMs) {
        pending.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(
            new AcpError(-1, `${method} timed out after ${opts.timeoutMs} ms`),
          )
        }, opts.timeoutMs)
      }
      this.pending.set(id, pending)
      try {
        this.proc.stdin.write(`${JSON.stringify(message)}\n`)
      } catch (error) {
        this.pending.delete(id)
        if (pending.timer) clearTimeout(pending.timer)
        reject(
          new AcpClosedError(
            error instanceof Error
              ? error.message
              : "could not write to the agent",
          ),
        )
      }
    })
  }

  notify(method: string, params: unknown) {
    if (this.closed) return
    try {
      this.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
      )
    } catch {
      // a dead pipe is reported through the exit path
    }
  }

  // A losing timeout still keeps a short-lived caller like the desktop
  // catalog helper alive. Clear it whenever the agent exits, even by signal.
  private async exitedWithin(ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
    })
    try {
      return await Promise.race([this.exited.then(() => true), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  // Closing stdin is how an agent is asked to leave (the spec's stdio
  // transport ends with it); a process still up after a grace period is
  // killed. Single-flight so concurrent abort/finally callers all await exit.
  // Never await stdin.end() before kill: a hung child that stops draining a
  // full >64 KiB pipe would otherwise deadlock teardown forever.
  close(opts?: { graceMs?: number; termMs?: number }): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    const graceMs = opts?.graceMs ?? 3000
    const termMs = opts?.termMs ?? 2000
    this.closing = (async () => {
      void Promise.resolve()
        .then(() => this.proc.stdin.end())
        .catch(() => {})
      if (await this.exitedWithin(graceMs)) return
      try {
        this.proc.kill()
      } catch {
        // already gone
      }
      if (await this.exitedWithin(termMs)) return
      try {
        this.proc.kill(9)
      } catch {
        // already gone
      }
      await this.exited.catch(() => null)
    })()
    return this.closing
  }

  private async readStdout() {
    const reader = this.proc.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    const eat = (chunk: string) => {
      buffer += chunk
      let at = buffer.indexOf("\n")
      while (at >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        if (line.trim()) this.receive(line)
        at = buffer.indexOf("\n")
      }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        eat(decoder.decode(value, { stream: true }))
      }
      eat(decoder.decode())
    } catch {
      // the exit path reports the loss
    }
  }

  private async readStderr() {
    try {
      const text = await new Response(this.proc.stderr).text()
      this.stderrTail = text.slice(-STDERR_TAIL)
    } catch {
      // diagnostics only
    }
  }

  private receive(line: string) {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (message.method !== undefined && message.id !== undefined) {
      // A request from the agent.
      const request: AcpAgentRequest = {
        id: message.id as number | string,
        method: String(message.method),
        params: (message.params as Record<string, unknown>) ?? {},
      }
      const done = Promise.resolve(
        (this.options.onAgentRequest ?? defaultAgentRequestHandler)(
          request,
          (result) => this.respond(request.id, { result }),
          (code, message) =>
            this.respond(request.id, { error: { code, message } }),
        ),
      )
      void done.catch(() =>
        this.respond(request.id, {
          error: { code: ACP_INTERNAL, message: "client handler failed" },
        }),
      )
      return
    }
    if (message.method !== undefined) {
      this.options.onNotification?.(String(message.method), message.params)
      return
    }
    // A response to one of ours.
    const pending = this.pending.get(message.id as number | string)
    if (!pending) return
    this.pending.delete(message.id as number | string)
    if (pending.timer) clearTimeout(pending.timer)
    if (message.error) {
      const error = message.error as {
        code?: unknown
        message?: unknown
        data?: unknown
      }
      pending.reject(
        new AcpError(
          typeof error.code === "number" ? error.code : ACP_INTERNAL,
          typeof error.message === "string"
            ? error.message
            : `${pending.method} failed`,
          error.data,
        ),
      )
      return
    }
    pending.resolve(message.result)
  }

  private respond(id: number | string, payload: Record<string, unknown>) {
    if (this.closed) return
    try {
      this.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`,
      )
    } catch {
      // already gone
    }
  }

  private onExit(code: number | null) {
    this.closed = true
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(
        new AcpClosedError(
          `the agent process exited with code ${code ?? "signal"} during ${pending.method}`,
        ),
      )
    }
    this.options.onExit?.(code)
  }
}

function defaultAgentRequestHandler(
  _request: AcpAgentRequest,
  _respond: (result: unknown) => void,
  reject: (code: number, message: string) => void,
) {
  reject(ACP_METHOD_NOT_FOUND, "method not found")
}

// `initialize` is the conversation's first message and fixes the
// protocol version for everything after it. The client advertises only
// what this bridge can answer: no file or terminal service.
export async function acpInitialize(
  client: AcpClient,
  clientInfo: AcpAgentInfo & { version: string },
  timeoutMs = 60_000,
): Promise<AcpInitializeResult> {
  return client.request<AcpInitializeResult>(
    "initialize",
    {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo,
    },
    { id: 0, timeoutMs },
  )
}

export function isAcpAuthError(error: unknown): boolean {
  if (!(error instanceof AcpError)) return false
  return (
    error.code === ACP_AUTH_REQUIRED ||
    (error.code === ACP_INTERNAL &&
      /^no browser is available here/i.test(error.message))
  )
}

// The option a client answers a permission request with when everything
// is allowed: once, else always. Null when the agent offered no way to
// allow the call.
export function acpAllowOption(params: unknown): string | null {
  const options = (params as { options?: unknown } | null)?.options
  if (!Array.isArray(options)) return null
  const pick = (kind: string) => {
    const option = options.find(
      (item) => (item as { kind?: unknown } | null)?.kind === kind,
    ) as { optionId?: unknown } | undefined
    const id = option?.optionId
    return typeof id === "string" && id ? id : null
  }
  return pick("allow_once") ?? pick("allow_always")
}
