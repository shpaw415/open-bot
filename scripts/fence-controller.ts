// Run on an independent Linux witness, never on either controller. One
// handoff per durable witness directory. The witness cannot start a server,
// unlock one, attach a disk or authorize traffic.
import { createHash } from "node:crypto"
import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  fields,
  operatorFile,
  operatorInput,
} from "../apps/control/src/nodes/operator-files"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { novaSession, type Transport } from "./nova-session"
import { canonical, check, identity, privateDirectory } from "./offline-storage"
import { label } from "./scaling-plan"

type Approval = {
  action: "bind" | "stop-and-lock" | "check" | "transfer" | "promote-and-rotate"
  issuedAt: number
  expiresAt: number
  deployment: string
  region: string
  project: string
  user: string
  creator: string
  instance: string
  volume: string
  standby: string
  archiveSha256: string
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
export function binding(input: unknown, action: Approval["action"]) {
  fields(input, [
    "action",
    "issuedAt",
    "expiresAt",
    "deployment",
    "region",
    "project",
    "user",
    "creator",
    "instance",
    "volume",
    "standby",
    "archiveSha256",
  ])
  const a = input as Approval
  const {
    deployment,
    region,
    project,
    user,
    creator,
    instance,
    volume,
    standby,
    archiveSha256,
  } = a
  label(deployment, "deployment")
  check(
    a.action === action &&
      Number.isSafeInteger(a.issuedAt) &&
      Number.isSafeInteger(a.expiresAt) &&
      a.expiresAt - a.issuedAt <= 300000,
  )
  check(typeof region === "string" && /^[A-Z]{2,12}[0-9]{1,3}$/.test(region))
  for (const id of [project, user, creator])
    check(typeof id === "string" && /^[a-f0-9]{32}$/.test(id))
  for (const id of [instance, volume, standby])
    check(typeof id === "string" && uuid.test(id))
  check(
    new Set([instance, volume, standby]).size === 3 &&
      typeof archiveSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(archiveSha256),
  )
  const pin = createHash("sha256")
    .update(
      JSON.stringify([
        deployment,
        region,
        project,
        user,
        creator,
        instance,
        volume,
        standby,
        archiveSha256,
      ]),
    )
    .digest("hex")
  return { a, prefix: `${pin}\nbound\n` }
}

// Commit one immutable intent per operation before sending anything. After
// lost acknowledgement only a new provider observation can advance it.
function journal(dir: string, prefix: string, write: boolean) {
  const root = privateDirectory(dir)
  const path = join(dir, "controller.fence")
  const existing = canonical(path)
  check(existing.isFile() && existing.size > 0n)
  const lock = lockSidecar(path, write ? "create" : "inspect")
  const { fd, stat } = lock
  try {
    check(
      identity(existing) === identity(stat) &&
        process.getuid &&
        stat.uid === BigInt(process.getuid()) &&
        (stat.mode & 0o7777n) === 0o600n &&
        stat.size <= 288n,
    )
    let expected = stat
    function stable() {
      const file = canonical(path)
      check(
        privateDirectory(dir) === root &&
          file.nlink === 1n &&
          identity(file) === identity(expected) &&
          file.ctimeNs === expected.ctimeNs,
      )
    }
    stable()
    const bytes = Buffer.alloc(Number(stat.size))
    check(readSync(fd, bytes, 0, bytes.length, 0) === bytes.length)
    const text = bytes.toString()
    check(text.startsWith(prefix))
    const history = text.slice(prefix.length)
    // Either operation can be skipped if the machine is already stopped
    // or locked. A torn record must never be interpreted as a new handoff.
    check(
      /^(?:stop\n)?(?:lock\n)?(?:sealed\n(?:transferred [a-f0-9]{64}(?:\n| [a-f0-9]{64}\n(?:maintenance(?:-v2)?\n)?))?)?$/.test(
        history,
      ),
    )
    const sealed = history.includes("sealed\n")
    const available = history.endsWith("sealed\n")
    // A legacy transfer remains inspectable but has no tree identity.
    const candidate = /transferred ([a-f0-9]{64} [a-f0-9]{64})\n$/.exec(
      history,
    )?.[1]
    check(write || sealed)
    function append(
      mark:
        | "stop"
        | "lock"
        | "sealed"
        | `transferred ${string}`
        | "maintenance-v2",
    ) {
      stable()
      check(write)
      if (candidate) check(mark === "maintenance-v2")
      else if (available)
        check(/^transferred [a-f0-9]{64} [a-f0-9]{64}$/.test(mark))
      else
        check(
          !sealed &&
            (mark === "sealed" ||
              (mark === "lock" && !history.includes("lock")) ||
              (mark === "stop" && !history)),
        )
      const data = Buffer.from(`${mark}\n`)
      check(
        writeSync(fd, data, 0, data.length, Number(stat.size)) === data.length,
      )
      fsyncSync(fd)
      expected = fstatSync(fd, { bigint: true })
      stable()
    }
    return {
      append,
      stable,
      sealed,
      available,
      candidate,
      release: lock.release,
    }
  } catch (error) {
    lock.release()
    throw error
  }
}

function observed(list: Record<string, unknown>, a: Approval) {
  check(
    Array.isArray(list.servers) &&
      list.servers.length === 1 &&
      (list.servers_links === undefined ||
        isDeepStrictEqual(list.servers_links, [])),
  )
  const server = list.servers[0]
  check(
    server.id === a.instance &&
      server.tenant_id === a.project &&
      server.user_id === a.creator &&
      server.name === `ob-${a.deployment}-control` &&
      isDeepStrictEqual(server.metadata, {
        open_bot_role: "control",
        open_bot_deployment: a.deployment,
      }) &&
      isDeepStrictEqual(server["os-extended-volumes:volumes_attached"], [
        { id: a.volume, delete_on_termination: false },
      ]) &&
      server["OS-EXT-STS:task_state"] === null &&
      typeof server.locked === "boolean",
  )
  const power = server["OS-EXT-STS:power_state"]
  const state = server["OS-EXT-STS:vm_state"]
  if (server.status === "ACTIVE") {
    check(!server.locked && power === 1 && state === "active")
    return "os-stop"
  }
  check(server.status === "SHUTOFF" && power === 4 && state === "stopped")
  return server.locked ? null : "lock"
}

// Bootstrap is separate from provider access. Never recreate a lost
// journal or initialize a handoff inside an existing witness directory.
function bind(dir: string, path: string) {
  const parent = dirname(dir)
  const parentId = privateDirectory(parent)
  check(join(parent, basename(dir)) === dir && canonical(path).nlink === 1n)
  const input = operatorFile(path)
  const { a, prefix } = binding(input.value, "bind")
  const now = Date.now()
  check(input.current() && a.issuedAt <= now && now < a.expiresAt)
  mkdirSync(dir, { mode: 0o700 })
  const root = privateDirectory(dir)
  const file = join(dir, "controller.fence")
  // Keep the file empty and locked until both directory entries are durable.
  // A crash before this point leaves an unusable binding, never a fresh one.
  const lock = lockSidecar(file)
  try {
    check(lock.stat.size === 0n)
    for (const entry of [dir, parent]) {
      const fd = openSync(entry, "r")
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    }
    function current() {
      const time = Date.now()
      check(
        time >= now &&
          time < a.expiresAt &&
          input.current() &&
          privateDirectory(parent) === parentId &&
          privateDirectory(dir) === root &&
          identity(canonical(file)) === identity(lock.stat),
      )
    }
    current()
    writeFileSync(lock.fd, prefix)
    fsyncSync(lock.fd)
    current()
  } finally {
    lock.release()
  }
  return { ok: true, state: "bound" } as const
}

// Both operators independently pin the absolute destination. The request
// carries its digest, the tree digest and a fresh nonce over pinned SSH.
export function destinationPin(prefix: string, target: string) {
  check(
    typeof target === "string" &&
      isAbsolute(target) &&
      target !== "/" &&
      join(dirname(target), basename(target)) === target &&
      !/\p{C}/u.test(target),
  )
  return createHash("sha256")
    .update(JSON.stringify([prefix, target]))
    .digest("hex")
}

type Transition = {
  action: "transfer" | "promote-and-rotate"
  pin: string
  tree: string
}

function transferBinding(input: unknown, { action, pin }: Transition) {
  const { target, ...approval } = input as Approval & { target: string }
  const bound = binding(approval, action)
  check(destinationPin(bound.prefix, target) === pin)
  return bound
}

async function run(args: string[], send: Transport, transfer?: Transition) {
  const [action, dir, path, secret] = args
  check(process.platform === "linux")
  if (action === "--bind" && args.length === 3) return bind(dir, path)
  const write = action === "--fence"
  check(args.length === 4 && (write || action === "--check"))
  for (const file of [path, secret]) check(canonical(file).nlink === 1n)
  const input = operatorFile(path)
  const { a, prefix } = transfer
    ? transferBinding(input.value, transfer)
    : binding(input.value, write ? "stop-and-lock" : "check")
  const credential = operatorInput(secret)
  const token = credential.bytes.toString("utf8").replace(/\n$/, "")
  const start = Date.now()
  const elapsed = performance.now()
  const signal = AbortSignal.timeout(15000)
  const log = journal(dir, prefix, write || !!transfer)
  try {
    const candidate = transfer && `${transfer.pin} ${transfer.tree}`
    if (transfer) {
      check(!write)
      check(
        transfer.action === "transfer"
          ? log.available
          : log.candidate === candidate,
      )
    }
    function current() {
      log.stable()
      const now = Date.now()
      const duration = performance.now() - elapsed
      check(
        !signal.aborted &&
          duration < 15000 &&
          now >= start &&
          now - start < 15000 &&
          start >= a.issuedAt &&
          now < a.expiresAt &&
          start + duration < a.expiresAt &&
          input.current() &&
          credential.current(),
      )
      return true
    }
    const session = novaSession(a, token, send, signal, current, "fence", () =>
      check(write && current()),
    )
    await session.authenticate()
    const list = await session.request("GET", "/detail?limit=2")
    const operation = observed(list, a)
    current()
    if (transfer) {
      check(!operation)
      if (transfer.action === "promote-and-rotate") {
        log.append("maintenance-v2")
        current()
        return { ok: true, state: "maintenance" } as const
      }
      log.append(`transferred ${candidate}`)
      current()
      return { ok: true, state: "transferred" } as const
    }
    if (operation) {
      log.append(operation === "lock" ? "lock" : "stop")
      await session.request("POST", `/${a.instance}/action`, {
        [operation]: null,
      })
      current()
      return { ok: false, state: "pending" } as const
    }
    if (!log.sealed) log.append("sealed")
    current()
    return { ok: true, state: "stopped-and-locked" } as const
  } finally {
    log.release()
  }
}

export async function transitionOnce(
  args: string[],
  step: Transition,
  send: Transport,
) {
  check(
    args.length === 3 &&
      [step.pin, step.tree].every((id) => /^[a-f0-9]{64}$/.test(id)),
  )
  const result = await run(["--check", ...args], send, step)
  check(
    result.state ===
      (step.action === "transfer" ? "transferred" : "maintenance"),
  )
}

export async function fenceController(args: string[], send: Transport = fetch) {
  try {
    return await run(args, send)
  } catch {
    throw Error("Controller fence unavailable")
  }
}

if (import.meta.main) {
  try {
    const report = await fenceController(process.argv.slice(2))
    console.log(JSON.stringify(report))
    if (!report.ok) process.exitCode = 3
  } catch {
    console.log(JSON.stringify({ ok: false, state: "unavailable" }))
    process.exitCode = 2
  }
}
