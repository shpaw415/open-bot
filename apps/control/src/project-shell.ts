import { readFileSync } from "node:fs"
import { names } from "./env"

const headerSize = 8
const maxQueued = 1024 * 1024 + headerSize
let relay: string | undefined

// A Docker-managed TTY survives the client that opened it. Put the PTY
// inside the desktop and tie its lifetime to the attached input pipe.
export function spawnProjectShell(
  userId: string,
  opts: {
    cwd: string
    cols: number
    rows: number
    onData: (data: Uint8Array) => void
  },
) {
  relay ??= readFileSync(new URL("./project-shell.py", import.meta.url), "utf8")
  const proc = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      "-e",
      "TERM=xterm-256color",
      "-w",
      opts.cwd,
      names(userId).opencode,
      "/usr/bin/python3",
      "-I",
      "-S",
      "-c",
      relay,
      String(opts.rows),
      String(opts.cols),
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  )

  let closed = false
  function close() {
    if (closed) return
    closed = true
    const fallback = setTimeout(() => proc.kill("SIGKILL"), 3000)
    void proc.exited.then(() => clearTimeout(fallback))
    try {
      void Promise.resolve(proc.stdin.end()).catch(() => {})
    } catch {
      // The desktop stopped first.
    }
  }
  const exited = (async () => {
    try {
      for await (const chunk of proc.stdout) {
        if (!closed) opts.onData(chunk)
      }
    } finally {
      close()
    }
    return proc.exited
  })()
  let queued = 0
  function send(bytes?: Uint8Array, cols = 0, rows = 0) {
    if (closed) return
    const size = bytes?.byteLength ?? 0
    if (headerSize + size + queued > maxQueued) throw new Error("terminal input overflow")
    const frame = Buffer.allocUnsafe(headerSize + size)
    frame.writeUInt32BE(size, 0)
    frame.writeUInt16BE(rows, 4)
    frame.writeUInt16BE(cols, 6)
    if (bytes) frame.set(bytes, headerSize)
    const written = proc.stdin.write(frame)
    if (typeof written !== "number") {
      queued += frame.length
      void written.then(() => {
        queued -= frame.length
      }, close)
    }
  }
  return {
    exited,
    close,
    write(bytes: Uint8Array) {
      if (bytes.length) send(bytes)
    },
    resize(cols: number, rows: number) {
      send(undefined, cols, rows)
    },
  }
}
