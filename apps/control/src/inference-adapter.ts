import { spawn } from "node:child_process"
import { once } from "node:events"
import { opencodeImage } from "./env"

type Json = Record<string, unknown>
type Send = (payload: Json, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>
const MiB = 1024 * 1024
const failure = () => new Error("Inference adapter failed")

function docker(program: string, seconds: number) {
  const name = `ob-adapter-${crypto.randomUUID()}`
  const child = spawn("docker", [
    "run", "--pull", "never", "--rm", "-i", "--name", name,
    "--network", "none", "--read-only", "--no-healthcheck", "--log-driver", "none",
    "--tmpfs", "/tmp:size=16m,noexec,nosuid,nodev,mode=1777", "--workdir", "/tmp",
    "--user", "65534:65534", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "256m", "--memory-swap", "256m", "--cpus", "1", "--pids-limit", "64",
    "--ulimit", "nofile=256:256", "--ulimit", "core=0:0",
    "--entrypoint", "/usr/bin/env", "--", opencodeImage,
    "-i", "HOME=/tmp", "/usr/bin/timeout", "-s", "KILL", String(seconds),
    "/usr/local/bin/bun", "--no-install", "-e", program,
  ], { stdio: ["pipe", "pipe", "ignore"] })
  return {
    child,
    async terminate() {
      child.kill("SIGKILL")
      // Killing the attached CLI alone does not stop the daemon's container.
      const rm = spawn("docker", ["rm", "-f", name], {
        stdio: "ignore", timeout: 5000, killSignal: "SIGKILL",
      })
      await once(rm, "close")
    },
  }
}

// stdout is untrusted, including any logging or forged protocol messages.
async function* frames(stdout: AsyncIterable<Buffer>, streaming: boolean) {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let event: string | undefined
  let tail = ""
  let total = 0
  let count = 0
  for await (const bytes of stdout) {
    total += bytes.length
    if (total > 16 * MiB) throw failure()
    const text = decoder.decode(bytes, { stream: true })
    let start = 0
    for (;;) {
      const end = text.indexOf("\n", start)
      if (end < 0) break
      const line = tail + text.slice(start, end)
      tail = ""
      start = end + 1
      if (event !== undefined) {
        if (line !== "") throw failure()
        yield event
        event = undefined
      } else {
        if (++count > 65536) throw failure()
        if (streaming && count > 1) event = line
        else yield line
      }
    }
    tail += text.slice(start)
  }
  if (event !== undefined || tail || decoder.decode()) throw failure()
}

function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure()
  return value as Json
}

export async function runAdapter(
  source: string, chat: Json, send: Send, signal: AbortSignal, probe: boolean,
): Promise<ReadableStream<Uint8Array>> {
  return superviseAdapter(docker, probe ? 30_000 : 300_000, source, chat, send, signal)
}

// Dependency injection for trusted fixtures only. No runtime switch to local execution.
export async function superviseAdapter(
  launch: typeof docker, timeoutMs: number, source: string, chat: Json, send: Send, signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  let job: ReturnType<typeof docker>
  let header: string
  const streaming = chat.stream === true
  try {
    if (Buffer.byteLength(source) > MiB) throw failure()
    header = JSON.stringify({ source, chat }) + "\n"
    if (Buffer.byteLength(header) > 8 * MiB) throw failure()
    const program = await Bun.file(import.meta.dir + "/inference-adapter-runner.ts").text()
    signal.throwIfAborted()
    job = launch(program, Math.ceil(timeoutMs / 1000))
  } catch {
    throw failure()
  }

  const { child } = job
  const abort = new AbortController()
  const ready = Promise.withResolvers<ReadableStream<Uint8Array>>()
  let upstream: ReadableStreamDefaultReader<Uint8Array> | undefined
  let output: ReadableStreamDefaultController<Uint8Array>
  let ended = false
  const timer = setTimeout(stop, timeoutMs)
  function finish() {
    ended = true
    clearTimeout(timer)
    signal.removeEventListener("abort", stop)
    abort.abort()
    void upstream?.cancel().catch(() => {})
    child.stdin.destroy()
  }
  function stop() {
    if (ended) return
    finish()
    ready.reject(failure())
    output.error(failure())
    return job.terminate().catch(() => {})
  }
  const result = new ReadableStream<Uint8Array>({
    start(controller) { output = controller },
    cancel: stop,
  })
  signal.addEventListener("abort", stop, { once: true })
  child.stdin.on("error", stop)
  const exit = once(child, "close").then(([code]) => {
    if (code !== 0) void stop()
  }, stop)

  async function pump() {
    let size = 0
    while (!ended && upstream) {
      const { done, value } = await upstream.read()
      if (done) break
      size += value.byteLength
      if (size > 16 * MiB) throw failure()
      if (!child.stdin.write(value)) await once(child.stdin, "drain", { signal: abort.signal })
    }
    child.stdin.end()
  }

  async function exchange() {
    child.stdin.write(header)
    const replies = frames(child.stdout, streaming)
    const first = await replies.next()
    if (first.done || ended || Buffer.byteLength(first.value) > 8 * MiB) throw failure()
    const payload = object(JSON.parse(first.value).request)
    // Only this first frame can initiate an upstream call.
    upstream = (await send(payload, abort.signal)).getReader()
    if (ended) return upstream.cancel()
    void pump().catch(stop)
    if (streaming) ready.resolve(result)
    let terminal: string | undefined
    for await (const frame of replies) {
      if (terminal || ended) throw failure()
      if (!streaming) {
        const reply = object(JSON.parse(frame))
        if (reply.error !== undefined) throw failure()
        terminal = JSON.stringify(reply)
      } else if (frame === "data: [DONE]") {
        terminal = frame + "\n\n"
      } else {
        if (!frame.startsWith("data: ")) throw failure()
        const chunk = object(JSON.parse(frame.slice(6)))
        if (chunk.error !== undefined || chunk.object !== "chat.completion.chunk" || !Array.isArray(chunk.choices)) throw failure()
        output.enqueue(Buffer.from(`data: ${JSON.stringify(chunk)}\n\n`))
      }
    }
    await exit
    if (ended || !terminal) throw failure()
    finish()
    output.enqueue(Buffer.from(terminal))
    output.close()
    ready.resolve(result)
  }
  void exchange().catch(stop)
  return ready.promise
}
