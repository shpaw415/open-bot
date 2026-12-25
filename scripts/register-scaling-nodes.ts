import { Database } from "bun:sqlite"
import { randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { fleetEndpoint } from "../apps/control/src/nodes/fleet"
import { fields, operatorInput } from "../apps/control/src/nodes/operator-files"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { type Peer, sshOptions } from "../apps/control/src/nodes/ssh"
import { placementStore } from "../packages/db/src/placement"
import { nodeGrant } from "./scaling-node"
import { parsePlanJson, previewScalingPlan } from "./scaling-plan"

function claim(seen: Set<string>, value: string) {
  if (seen.has(value)) throw unavailable()
  seen.add(value)
}

// Compare the public key independently of filenames and private key comments.
export function publicKey(identity: string) {
  const result = Bun.spawnSync(
    ["/usr/bin/ssh-keygen", "-y", "-P", "", "-f", identity],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
      killSignal: "SIGKILL",
    },
  )
  const key = result.stdout.toString().split(" ")[1]?.trim()
  if (result.exitCode !== 0 || !key) throw unavailable()
  return key
}

export async function probe(
  options: string[],
  request: string,
  signal?: AbortSignal,
) {
  const child = Bun.spawn(["/usr/bin/ssh", "-n", ...options, request], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 25000,
    signal,
    killSignal: "SIGKILL",
  })
  let line = ""
  try {
    for await (const bytes of child.stdout) {
      if (line.length + bytes.length > 384) throw unavailable()
      line += Buffer.from(bytes).toString("latin1")
    }
    if ((await child.exited) !== 0) throw unavailable()
    return line
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited
  }
}

// No SSH or file parsing while holding a write lock. A failed first join
// never mutates an existing fleet or changes its scheduling authority.
function bootstrap(
  path: string,
  grants: ReturnType<typeof nodeGrant>[],
  current: () => boolean,
) {
  const db = new Database(path, { readwrite: true, create: false })
  try {
    const registry = placementStore(db)
    db.transaction(() => {
      if (!current() || db.query("SELECT 1 FROM placement_nodes LIMIT 1").get())
        throw unavailable()
      for (const { id, region, capacity } of grants) {
        registry.register({ id, region, ...capacity })
        registry.drain(id, true)
      }
      if (!current()) throw unavailable()
    }).immediate()
  } finally {
    db.close()
  }
}

// Both operator paths use the same endpoint, capacity and key checks.
export function manualTargets(
  planPath: string,
  inventoryPath: string,
  mode: "registration" | "update" | "rollback" | "telemetry",
  reserved?: {
    address: string
    identity: string
    knownHosts: string
    probeKey: string
  },
) {
  const rolling = mode === "update" || mode === "rollback"
  const input = operatorInput(planPath)
  const text = input.bytes.toString("utf8")
  const plan = previewScalingPlan(text)
  const inventory = operatorInput(inventoryPath)
  const checks = [input.current, inventory.current]
  const entries = parsePlanJson(inventory.bytes.toString("utf8"))
  if (
    ((mode === "registration" || mode === "update") && plan.budgetReachedAt) ||
    plan.manual.length > 32 ||
    !Array.isArray(entries) ||
    entries.length !== plan.manual.length
  )
    throw unavailable()
  const endpoints = new Set<string>()
  const files = new Set<string>()
  const keys = new Set<string>()
  if (reserved) {
    endpoints.add(fleetEndpoint(reserved.address, 22))
    files.add(reserved.identity)
    files.add(reserved.knownHosts)
    keys.add(reserved.probeKey.split(" ")[1])
  }
  const manual = new Map(plan.manual.map((node) => [node.id, node]))
  const targets = entries.map((entry) => {
    fields(
      entry,
      rolling
        ? ["id", "peer", "images", "candidate"]
        : ["id", "peer", "images"],
    )
    const node = manual.get(entry.id)
    if (!node) throw unavailable()
    manual.delete(node.id)
    const { id, region, monthly: _, ...capacity } = node
    const grant = nodeGrant({ id, region, capacity, images: entry.images })
    fields(entry.peer, ["address", "port", "user", "knownHosts", "identity"])
    const peer: Peer = entry.peer
    if (
      ![peer.user, peer.identity, peer.knownHosts].every(
        (v) => typeof v === "string",
      )
    )
      throw unavailable()
    const options = sshOptions(peer)
    claim(endpoints, fleetEndpoint(peer.address, peer.port))
    for (const path of [peer.identity, peer.knownHosts]) {
      if (path !== resolve(path)) throw unavailable()
      claim(files, path)
      const file = operatorInput(path)
      if (!file.bytes.length) throw unavailable()
      checks.push(file.current)
    }
    claim(keys, publicKey(peer.identity))
    return {
      grant,
      peer,
      options,
      candidate: rolling
        ? nodeGrant({ id, region, capacity, images: entry.candidate })
        : null,
    }
  })
  return { text, targets, current: () => checks.every((check) => check()) }
}

export async function registerScalingNodes(args: string[], exchange = probe) {
  const [mode, planPath, inventoryPath, database] = args
  if (
    !(
      (mode === "--check" && args.length === 3) ||
      (mode === "--register" && args.length === 4)
    )
  )
    throw unavailable()
  const checks: (() => boolean)[] = []
  if (mode === "--register") {
    if (!isAbsolute(database)) throw unavailable()
    const file = lstatSync(database, { bigint: true })
    if (!file.isFile()) throw unavailable()
    checks.push(() => {
      const now = lstatSync(database, { bigint: true })
      return now.dev === file.dev && now.ino === file.ino
    })
  }
  const fleet = manualTargets(planPath, inventoryPath, "registration")
  checks.push(fleet.current)
  const nonce = randomBytes(32).toString("hex")
  const targets = fleet.targets.map(({ grant, options }) => ({
    grant,
    options,
    request: ["ob-capacity-v1", grant.digest, nonce].join(" "),
  }))
  const hosts = new Set<string>()
  const daemons = new Set<string>()
  const deadline = performance.now() + 30000
  const current = () =>
    performance.now() < deadline && checks.every((check) => check())
  // At most four sessions at once. Settle the entire batch on failure.
  for (let i = 0; i < targets.length; i += 4) {
    if (!current()) throw unavailable()
    const batch = targets.slice(i, i + 4)
    const results = await Promise.allSettled(
      batch.map(async ({ options, request }) => {
        const response = await exchange(options, request)
        const match = /^([a-f0-9]{64}) ([a-f0-9]{64})\n$/.exec(
          response.slice(request.length + 1),
        )
        if (!match || !response.startsWith(`${request} `)) throw unavailable()
        claim(hosts, match[1])
        claim(daemons, match[2])
      }),
    )
    if (results.some((r) => r.status === "rejected")) throw unavailable()
  }
  if (!current()) throw unavailable()
  if (mode === "--register")
    bootstrap(
      database,
      targets.map((t) => t.grant),
      current,
    )
  return {
    checked: targets.length,
    registeredDraining: mode === "--register" ? targets.length : 0,
  }
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(await registerScalingNodes(process.argv.slice(2))),
    )
  } catch {
    console.error("Manual node verification or registration failed")
    process.exitCode = 1
  }
}
