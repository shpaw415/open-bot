import { names, opencodeImage } from "../env"
import { AcpClient, acpInitialize } from "./acp"
import { completionBody, completionChunk, threadUsage, usageChunk } from "./providers"

const workspace = "/home/agent/workspace"
const limit = 1024 * 1024

// Killing docker exec alone can orphan the desktop command. Keep the exec's
// stdin open as a lease, even after delivering EOF to a one-shot CLI. Bound
// raw bytes here too, before AcpClient buffers an unterminated JSON-RPC line.
const supervise = String.raw`
import os, queue, signal, subprocess, sys, threading
def stop(*args):
    raise SystemExit(1)
signal.signal(signal.SIGALRM, stop)
signal.alarm(int(sys.argv[1]))
cli = sys.argv[2] == 'cli'
first = sys.stdin.buffer.readline()
if not first.endswith(b'\n'): stop()
p = subprocess.Popen(sys.argv[3:], start_new_session=True, stdin=subprocess.PIPE,
    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    env={k: os.environ[k] for k in ('HOME', 'PATH')})
# Watch EOF independently of the writer: even a child that never reads a
# large prompt must be cancellable while its input pipe is full.
pending = queue.SimpleQueue()
def watch():
    try:
        for line in sys.stdin.buffer:
            if cli: break
            pending.put(line)
    finally:
        os.kill(os.getpid(), signal.SIGALRM)
def feed():
    try:
        p.stdin.write(first)
        p.stdin.flush()
        if cli:
            p.stdin.close()
            return
        while True:
            p.stdin.write(pending.get())
            p.stdin.flush()
    except OSError:
        os.kill(os.getpid(), signal.SIGALRM)
status = 1
try:
    threading.Thread(target=watch, daemon=True).start()
    threading.Thread(target=feed, daemon=True).start()
    remaining = 4194304
    while data := p.stdout.read1(65536):
        remaining -= len(data)
        if remaining < 0: stop()
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
    status = p.wait()
finally:
    signal.alarm(0)
    signal.signal(signal.SIGALRM, signal.SIG_IGN)
    try: os.killpg(p.pid, signal.SIGKILL)
    except ProcessLookupError: pass
    p.wait()
    os._exit(0 if status == 0 else 1)
`

function transcript(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 4096)
    throw new Error("Invalid external messages")
  let remaining = limit
  return raw.map((message) => {
    const role = message?.role
    let content = message?.content
    if (Array.isArray(content))
      content = content.filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text).join("\n")
    if (!["user", "system", "developer", "assistant", "tool"].includes(role) ||
        typeof content !== "string" || (remaining -= Buffer.byteLength(content)) < 0)
      throw new Error("Invalid external messages")
    return { role: role as string, content }
  })
}

export async function runExternal(
  userId: string,
  runtime: { protocol: "cli" | "acp"; argv: string[]; sandbox?: boolean; image?: string },
  chat: Record<string, unknown>,
  signal: AbortSignal,
  probe: boolean,
  current: () => boolean,
): Promise<ReadableStream<Uint8Array>> {
  const { protocol, argv } = runtime
  const model = typeof chat.model === "string" ? chat.model : chat.model == null ? "default" : ""
  if (!names(userId).key || !["cli", "acp"].includes(protocol) ||
      !Array.isArray(argv) || argv.length > 128 ||
      argv.some((a) => typeof a !== "string" || a.includes("\0") || a.length > 16384) ||
      !argv[0]?.startsWith("/") || !model.trim() || model.length > 256)
    throw new Error("Invalid external runtime or model")
  const messages = transcript(chat.messages)
  const input = JSON.stringify({ model, messages })
  if (Buffer.byteLength(input) > limit || !messages.some((m) => m.content.trim()))
    throw new Error("Invalid external transcript")

  const seconds = probe ? 15 : 300
  // The operator image must include Python 3 and the runtime. No host mounts,
  // inherited environment, desktop network, credentials or shared sessions.
  const box = runtime.sandbox ? "ob-connector-" + crypto.randomUUID() : ""
  const cmd = box ? ["docker", "run", "--rm", "--pull=never", "--name", box, "-i",
    "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--user=65534:65534", "--pids-limit=64", "--cpus=1", "--memory=512m", "--memory-swap=512m",
    "--tmpfs", "/tmp:size=32m,nosuid,nodev,mode=1777", "--workdir", "/tmp",
    "--no-healthcheck", "--log-driver=none", "--entrypoint=/usr/bin/env", "--", runtime.image ?? opencodeImage,
    "-i", "HOME=/tmp", "PATH=/usr/local/bin:/usr/bin:/bin",
    "/usr/bin/python3", "-I", "-S", "-c", supervise, String(seconds), protocol, ...argv]
    : ["docker", "exec", "-i", "--user", "agent", "--workdir", workspace,
    names(userId).opencode, "/usr/bin/env", "-i", "HOME=/home/agent",
    "PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin",
    "/usr/bin/python3", "-I", "-S", "-c", supervise, String(seconds), protocol, ...argv]
  const id = `chatcmpl-${crypto.randomUUID()}`
  const streaming = chat.stream === true
  const encoder = new TextEncoder()
  let client: AcpClient | undefined
  let sessionId: string | undefined
  let cli: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined
  let stopped = false
  let cleanup: Promise<void> | undefined
  function close() {
    return cleanup ??= (async () => {
      if (client) {
        if (sessionId) client.notify("session/cancel", { sessionId })
        await client.close()
      } else if (cli && cli.exitCode === null) {
        const kill = setTimeout(() => cli?.kill(9), 2000)
        try {
          await cli.stdin.end()
          await cli.exited
        } finally {
          clearTimeout(kill)
        }
      }
    })().catch(() => {}).finally(async () => {
      if (box) await Bun.spawn(["docker","rm","-f",box], {stdout:"ignore",stderr:"ignore"}).exited.catch(() => {})
    })
  }
  function valid() {
    try { return !stopped && !signal.aborted && current() } catch { return false }
  }
  if (!valid()) throw new Error("External turn cancelled")

  let failure: Error | undefined
  let task: Promise<void>
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      function fail() {
        if (stopped) return
        stopped = true
        failure = new Error("External turn failed or cancelled")
        controller.error(failure)
        void close()
      }
      const timer = setTimeout(fail, seconds * 1000)
      const watch = setInterval(() => { if (!valid()) fail() }, 500)
      signal.addEventListener("abort", fail, { once: true })
      let text = ""
      let bytes = 0
      let chunks = 0
      function event(body: unknown) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(body)}\n\n`))
      }
      function append(content: string) {
        if (!content) return
        if (!valid() || ++chunks > 16384 || (bytes += Buffer.byteLength(content)) > limit)
          return fail()
        if (streaming) {
          if (!text) event(completionChunk(id, model, { role: "assistant" }))
          event(completionChunk(id, model, { content }))
        }
        text += content
      }
      async function turn() {
        if (!valid()) throw new Error()
        if (protocol === "cli") {
          cli = Bun.spawn({ cmd, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
          cli.stdin.write(input + "\n")
          const decoder = new TextDecoder("utf-8", { fatal: true })
          for await (const data of cli.stdout) append(decoder.decode(data, { stream: true }))
          append(decoder.decode())
          if (await cli.exited !== 0) throw new Error()
        } else {
          let prompting = false
          client = await AcpClient.spawn({
            argv: cmd, cwd: process.cwd(), env: { ...process.env } as Record<string, string>,
            onNotification(method, raw) {
              const params = raw as { sessionId?: string; update?: {
                sessionUpdate?: string; content?: { type?: string; text?: unknown }
              } } | null
              const update = params?.update
              if (prompting && method === "session/update" && params?.sessionId === sessionId &&
                  update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" &&
                  typeof update.content.text === "string") append(update.content.text)
            },
          })
          if (!valid()) {
            await client.close()
            throw new Error()
          }
          await acpInitialize(client, { name: "open-bot", version: "1" })
          if (!valid()) throw new Error()
          const session = await client.request<{ sessionId: string }>("session/new", { cwd: box ? "/tmp" : workspace, mcpServers: [] })
          sessionId = session.sessionId
          if (!valid() || typeof sessionId !== "string" || !sessionId || sessionId.length > 1024) throw new Error()
          if (model !== "default")
            await client.request("session/set_model", { sessionId, modelId: model })
          if (!valid()) throw new Error()
          prompting = true
          const result = await client.request<{ stopReason: string }>("session/prompt", {
            sessionId, prompt: [{ type: "text", text: messages.map((m) => `${m.role}: ${m.content}`).join("\n\n") }],
          })
          prompting = false
          sessionId = undefined
          if (result.stopReason !== "end_turn") throw new Error()
        }
        await close()
        if (!valid() || !text.trim()) throw new Error()
        const usage = threadUsage(messages, text)
        if (streaming) {
          event(completionChunk(id, model, {}, "stop"))
          event(usageChunk(id, model, usage))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        } else controller.enqueue(encoder.encode(JSON.stringify(completionBody(id, model, text, usage))))
        stopped = true
        controller.close()
      }
      task = turn().catch(fail).finally(() => {
        clearTimeout(timer)
        clearInterval(watch)
        signal.removeEventListener("abort", fail)
        return close()
      })
    },
    cancel() {
      stopped = true
      return close()
    },
  })
  if (!streaming) {
    await task!
    if (failure) throw failure
  }
  return stream
}
