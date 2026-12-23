import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { lockSidecar } from "../workers/lease"
import { parseCommand, type State, unavailable } from "./protocol"

// A private grant directory belongs to one generation for its entire life.
// Only the operator can provision containers or write grant.json. A key's
// forced command supplies this path, independently of the SSH request.
type Grant = {
  binding: string
  memory: string | null
  agent: string
  screen: string
}
export type Engine = {
  running: (id: string) => boolean
  change: (id: string, action: "start" | "stop") => void
}

export const dockerCLI = [
  "/usr/bin/docker",
  "--host=unix:///var/run/docker.sock",
]
export const dockerEnv = { PATH: "/usr/bin:/bin", HOME: "/nonexistent" }
function docker(...args: string[]) {
  const child = Bun.spawnSync([...dockerCLI, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 20000,
    killSignal: "SIGKILL",
    env: dockerEnv,
  })
  if (child.exitCode !== 0) throw unavailable()
  return child.stdout.toString("utf8").trim()
}

const local: Engine = {
  running(id) {
    // Match the entire container ID. Reject restart policies that could
    // revive a stopped desktop behind the controller's back.
    const info = docker(
      "container",
      "inspect",
      "--format",
      "{{.Id}} {{.HostConfig.RestartPolicy.Name}} {{.State.Status}}",
      id,
    )
    if (info === `${id} no running`) return true
    if (info === `${id} no created` || info === `${id} no exited`) return false
    throw unavailable()
  },
  change(id, action) {
    docker("container", action, id)
  },
}

function observe(ids: string[], engine: Engine): State {
  const running = ids.filter((id) => engine.running(id))
  return running.length === ids.length
    ? "running"
    : running.length === 0
      ? "stopped"
      : "partial"
}

export function readGrant(
  directory: string,
  op: { binding: string; members: number },
) {
  const grant: Grant = JSON.parse(
    readFileSync(join(directory, "grant.json"), "utf8"),
  )
  if (grant.binding !== op.binding) throw unavailable()
  const ids = [grant.agent, grant.screen]
  if (grant.memory !== null) ids.unshift(grant.memory)
  if (
    ids.length !== op.members ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => typeof id === "string" && /^[0-9a-f]{64}$/.test(id))
  )
    throw unavailable()

  return { grant, ids }
}

export function verifyRunning(id: string) {
  if (!local.running(id)) throw unavailable()
}

export function supervise(directory: string, request: string, engine = local) {
  const op = parseCommand(request)
  const lease = lockSidecar(join(directory, "lifecycle.lock"))
  try {
    const { ids } = readGrant(directory, op)
    // Only an explicitly provisioned, intact grant can start containers.
    // A missing lock is recreated empty by lockSidecar, never armed.
    const armed =
      lease.stat.size === 64n && readFileSync(lease.fd, "utf8") === op.binding
    if (op.action === "wake" && !armed) throw unavailable()
    if (op.action === "stop") {
      // Persist the one-way fence before the first external side effect.
      // A failed stop is retryable but a delayed wake is never allowed.
      if (armed && writeSync(lease.fd, "X") !== 1) throw unavailable()
      fsyncSync(lease.fd)
      const dir = openSync(directory, "r")
      try {
        fsyncSync(dir)
      } finally {
        closeSync(dir)
      }
    }
    if (op.action === "wake") {
      observe(ids, engine)
      for (const id of ids) if (!engine.running(id)) engine.change(id, "start")
    }
    if (op.action === "stop") {
      let failed = false
      for (const id of ids.reverse()) {
        try {
          if (engine.running(id)) engine.change(id, "stop")
        } catch {
          failed = true
        }
      }
      if (failed) throw unavailable()
    }
    return `${request} ${observe(ids, engine)}\n`
  } finally {
    lease.release()
  }
}

// No shell parsing, arbitrary container arguments, service ports or socket
// forwarding. Do not return Docker output, credentials or host paths.
if (import.meta.main) {
  try {
    const directory = process.argv[2]
    if (!directory?.startsWith("/")) throw unavailable()
    process.stdout.write(
      supervise(directory, process.env.SSH_ORIGINAL_COMMAND ?? ""),
    )
  } catch {
    process.exitCode = 1
  }
}
