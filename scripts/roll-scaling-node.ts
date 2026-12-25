import { randomUUID } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { operatorInput } from "../apps/control/src/nodes/operator-files"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { inspectNode, nodeDocker, nodeGrant } from "./scaling-node"
import { parsePlanJson } from "./scaling-plan"

type Grant = ReturnType<typeof nodeGrant>

export function rolloutPair(
  previous: Grant,
  candidate: Grant,
  roles = new Map<string, string>(),
) {
  if (
    previous.id !== candidate.id ||
    previous.region !== candidate.region ||
    !isDeepStrictEqual(previous.capacity, candidate.capacity)
  )
    throw unavailable()
  for (const grant of [previous, candidate]) {
    for (const [role, id] of Object.entries(grant.images)) {
      if (roles.has(id) && roles.get(id) !== role) throw unavailable()
      roles.set(id, role)
    }
  }
  return [previous.digest, candidate.digest].join(" ")
}

// Stage local image IDs under dedicated content-addressed tags. Never
// repoint a release tag or use an unverified tag as a source.
export function retainImage(image: string, docker = nodeDocker) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw unavailable()
  const tag = `open-bot-rollout:sha256-${image.slice(7)}`
  const existing = docker("image", "ls", "--no-trunc", "--quiet", tag)
  if (existing && existing !== image) throw unavailable()
  if (!existing) docker("image", "tag", image, tag)
  if (docker("image", "inspect", "--format", "{{.Id}}", tag) !== image)
    throw unavailable()
}

function read(path: string) {
  const file = operatorInput(path)
  const grant = nodeGrant(parsePlanJson(file.bytes.toString("utf8")))
  return { ...file, path, grant }
}

function publish(dir: string, bytes: Buffer, current: () => boolean) {
  const tmp = join(dir, `.active-${randomUUID()}`)
  const fd = openSync(tmp, "wx", 0o600)
  let renamed = false
  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
    if (!current()) throw unavailable()
    renameSync(tmp, join(dir, "active.json"))
    renamed = true
    const parent = openSync(dir, "r")
    try {
      fsyncSync(parent)
    } finally {
      closeSync(parent)
    }
  } finally {
    closeSync(fd)
    if (!renamed) unlinkSync(tmp)
  }
}

// Dedicated forced command. No caller-selected files, image IDs or Docker
// arguments. Only the active capacity grant changes, never a live workload.
export async function rollNode(
  dir: string,
  request: string,
  inspect = inspectNode,
  retain = retainImage,
) {
  const lock = lockSidecar(join(dir, "rollout.lock"))
  try {
    const previous = read(join(dir, "previous.json"))
    const candidate = read(join(dir, "candidate.json"))
    const active = read(join(dir, "active.json"))
    const pair = rolloutPair(previous.grant, candidate.grant)
    const [, op, , , nonce, host, daemon] = request.split(" ")
    const forward = op === "stage" || op === "next"
    const mutate = op === "next" || op === "rollback"
    const prefix = ["ob-roll-v1", op, pair, nonce].join(" ")
    const expected = mutate ? ` ${host} ${daemon}` : ""
    if (
      !["stage", "next", "fallback", "rollback"].includes(op) ||
      !/^[a-f0-9]{64}$/.test(nonce) ||
      request !== prefix + expected ||
      (mutate && !/^ [a-f0-9]{64} [a-f0-9]{64}$/.test(expected))
    )
      throw unavailable()
    const old = active.grant.digest === previous.grant.digest
    const fresh = active.grant.digest === candidate.grant.digest
    if (!(old || fresh) || (mutate && (old === fresh || old !== forward)))
      throw unavailable()
    const current = () =>
      previous.current() && candidate.current() && active.current()
    async function inspectGrant(input: ReturnType<typeof read>) {
      const command = ["ob-capacity-v1", input.grant.digest, nonce].join(" ")
      const report = await inspect(input.path, command)
      const suffix = report.slice(command.length)
      if (
        !input.current() ||
        !report.startsWith(command) ||
        !/^ [a-f0-9]{64} [a-f0-9]{64}$/.test(suffix)
      )
        throw unavailable()
      return suffix
    }
    // The fallback remains testable if a candidate image has disappeared.
    const observed = await inspectGrant(previous)
    if ((forward && (await inspectGrant(candidate)) !== observed) || !current())
      throw unavailable()
    if (mutate && observed !== expected) throw unavailable()
    const staged = new Set(Object.values(previous.grant.images))
    if (forward)
      for (const id of Object.values(candidate.grant.images)) staged.add(id)
    for (const id of staged) {
      if (!current()) throw unavailable()
      retain(id)
    }
    if (!current()) throw unavailable()
    let selected = fresh ? "candidate" : "previous"
    if (mutate) {
      const target = forward ? candidate : previous
      publish(dir, target.bytes, current)
      const installed = read(active.path)
      if (
        installed.grant.digest !== target.grant.digest ||
        (await inspectGrant(installed)) !== observed ||
        !previous.current() ||
        !candidate.current()
      )
        throw unavailable()
      selected = forward ? "candidate" : "previous"
    }
    return `${prefix} ${selected}${observed}`
  } finally {
    lock.release()
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw unavailable()
    console.log(
      await rollNode(process.argv[2], process.env.SSH_ORIGINAL_COMMAND ?? ""),
    )
  } catch {
    process.exitCode = 1
  }
}
