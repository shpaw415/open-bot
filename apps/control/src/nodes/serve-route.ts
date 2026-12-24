import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { exportReader } from "./export-reader"
import { holdReader } from "./hold-reader"
import { unavailable } from "./protocol"
import { parseRoute, type Service, services } from "./route-protocol"
import { dockerCLI, dockerEnv, readGrant, verifyRunning } from "./supervisor"
import { uploadWriter } from "./upload-writer"

// Connect inside the approved container's namespace. This avoids publishing
// ports or resolving a host address that could be reused after a restart.
// The only arguments are a fixed port and a public per-connection nonce.
const relay = `
import os, signal, socket, sys, threading
signal.alarm(900)
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
s.settimeout(None)
def receive():
    try:
        while True:
            chunk = os.read(0, 65536)
            if not chunk:
                break
            s.sendall(chunk)
    finally:
        os._exit(1)
print(sys.argv[2], flush=True)
threading.Thread(target=receive, daemon=True).start()
while True:
    chunk = s.recv(65536)
    if not chunk:
        break
    sys.stdout.buffer.write(chunk)
    sys.stdout.buffer.flush()
`

export function routeTarget(directory: string, line: string, allowed: string) {
  const op = parseRoute(line, allowed)
  const { role, port } = services[op.service]
  const { grant } = readGrant(directory, op)
  const id = grant[role]
  if (!id) throw unavailable()
  const path = join(directory, "lifecycle.lock")
  function check() {
    const stat = lstatSync(path)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== 64 + op.revision ||
      readFileSync(path, "utf8") !== op.binding + ".".repeat(op.revision)
    )
      throw unavailable()
    if (readGrant(directory, op).grant[role] !== id) throw unavailable()
  }
  check()
  return { id, service: op.service, port, nonce: op.nonce, check }
}

const programs: Partial<Record<Service, string>> = {
  hold: holdReader,
  uploads: uploadWriter,
  files: exportReader,
}

async function serve() {
  const [, , directory, allowed] = process.argv
  if (!directory?.startsWith("/")) throw unavailable()
  const target = routeTarget(
    directory,
    process.env.SSH_ORIGINAL_COMMAND ?? "",
    allowed,
  )
  verifyRunning(target.id)
  target.check()
  const program = programs[target.service]
  if ((target.port === null) !== Boolean(program)) throw unavailable()
  const child = Bun.spawn(
    [
      ...dockerCLI,
      "exec",
      "-i",
      "--user",
      program ? "1000:1000" : "65534:65534",
      "--workdir",
      "/",
      target.id,
      "python3",
      "-IS",
      "-c",
      ...(program ? [program] : [relay, String(target.port)]),
      target.nonce,
    ],
    {
      env: dockerEnv,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "ignore",
      timeout: target.service === "hold" ? 315000 : program ? 35000 : 905000,
      killSignal: "SIGKILL",
    },
  )
  // Long-lived streams must not hold the exclusive stop lock.
  const timer = setInterval(() => {
    try {
      target.check()
    } catch {
      child.kill("SIGKILL")
    }
  }, 250)
  try {
    if ((await child.exited) !== 0) throw unavailable()
  } finally {
    clearInterval(timer)
  }
}

if (import.meta.main)
  serve().catch(() => {
    process.exitCode = 1
  })
