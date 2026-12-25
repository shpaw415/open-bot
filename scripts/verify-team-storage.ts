// Offline qualification only. Each SSH key runs a fixed role against a
// disposable mount. No request parameters select commands or file paths.
import { resolve } from "node:path"
import { fleetEndpoint } from "../apps/control/src/nodes/fleet"
import { leaseLine } from "../apps/control/src/nodes/node-lease"
import { fields, operatorFile } from "../apps/control/src/nodes/operator-files"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { type Peer, sshOptions } from "../apps/control/src/nodes/ssh"

const roles = ["source", "peer", "viewer"] as const
type Role = (typeof roles)[number]
type Inventory = Record<Role, Peer> & { expiresAt: number }

export function storageInventory(input: unknown, now: number) {
  fields(input, [...roles, "expiresAt"])
  const config = input as Inventory
  const identities = new Set<string>()
  const endpoints = new Set<string>()
  for (const role of roles) {
    const peer = config[role]
    fields(peer, ["address", "port", "user", "identity", "knownHosts"])
    if (
      typeof peer.address !== "string" ||
      typeof peer.user !== "string" ||
      typeof peer.identity !== "string" ||
      typeof peer.knownHosts !== "string" ||
      resolve(peer.identity) !== peer.identity ||
      resolve(peer.knownHosts) !== peer.knownHosts ||
      identities.has(peer.identity)
    )
      throw unavailable()
    sshOptions(peer)
    identities.add(peer.identity)
    const endpoint = fleetEndpoint(peer.address, peer.port)
    if (role !== "viewer" && endpoints.has(endpoint)) throw unavailable()
    endpoints.add(endpoint)
  }
  if (
    !Number.isSafeInteger(config.expiresAt) ||
    config.expiresAt <= now ||
    config.expiresAt > now + 300000
  )
    throw unavailable()
  return config
}

function connect(peer: Peer, role: Role, nonce: string, check: () => void) {
  check()
  const child = Bun.spawn(
    ["/usr/bin/ssh", ...sshOptions(peer), "ob-team-storage-v1"],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 90000,
      killSignal: "SIGKILL",
    },
  )
  const reader = child.stdout.getReader()
  async function step(phase: string) {
    check()
    await child.stdin.write(`${phase} ${nonce}\n`)
    await child.stdin.flush()
    if ((await leaseLine(reader)) !== `${role} ${phase} ${nonce}`)
      throw unavailable()
    check()
  }
  return {
    step,
    async finish() {
      await child.stdin.end()
      if (!(await reader.read()).done || (await child.exited) !== 0)
        throw unavailable()
      check()
    },
    stop() {
      if (child.exitCode === null) child.kill("SIGKILL")
      return child.exited
    },
  }
}

export async function verifyTeamStorage(args: string[]) {
  if (args.length !== 1) throw unavailable()
  const approval = operatorFile(args[0])
  const config = storageInventory(approval.value, Date.now())
  const deadline = performance.now() + 90000
  const nonce = crypto.randomUUID()
  const clients: ReturnType<typeof connect>[] = []
  let withdrawn = false
  function check() {
    if (
      withdrawn ||
      performance.now() >= deadline ||
      Date.now() >= config.expiresAt ||
      !approval.current()
    )
      throw unavailable()
  }
  function open(role: Role) {
    const client = connect(config[role], role, nonce, check)
    clients.push(client)
    return client
  }
  const timer = setInterval(() => {
    try {
      check()
    } catch {
      withdrawn = true
      for (const client of clients) void client.stop()
    }
  }, 200)
  try {
    const source = open("source")
    const peer = open("peer")
    const viewer = open("viewer")
    await Promise.all(clients.map((c) => c.step("ready")))
    await source.step("create")
    await peer.step("contend")
    await viewer.step("inspect")
    await source.step("replace")
    await peer.step("publish")
    await source.step("contend")
    await viewer.step("published")
    await peer.step("release")
    await source.step("restore")
    await peer.step("restored")
    await viewer.step("restored")
    await source.step("remove")
    await peer.step("removed")
    await viewer.step("removed")
    await Promise.all(clients.map((c) => c.finish()))
    check()
    return { ok: true, scope: "disposable-mounts", placementAuthorized: false }
  } finally {
    clearInterval(timer)
    await Promise.allSettled(clients.map((c) => c.stop()))
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await verifyTeamStorage(process.argv.slice(2))))
  } catch {
    console.log(
      JSON.stringify({ ok: false, error: "storage probe incomplete" }),
    )
    process.exitCode = 1
  }
}
