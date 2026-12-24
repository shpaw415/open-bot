import { input, required, user } from "../workers/fixtures.test-support"
import { type harness, ref } from "../workers/listener.test-support"
import type { Peer } from "./ssh"

type Harness = ReturnType<typeof harness>
export async function prepare(h: Harness, secure = true) {
  const first = await h.activate()
  const { secret } = secure
    ? await h.run({ op: "rotate", target: ref(first) })
    : { secret: "" }
  const current = await h.intake()
  const consumer = ref(current)
  const provider = required(current.route?.providers[0])
  await h.run({ op: "bind", target: consumer, provider })
  const grant = required((await h.intake()).route?.grant).id
  for (const id of ["a", "b"])
    h.db.placement.register({
      id,
      region: "east",
      kinds: ["worker"],
      cpuMillis: 2000,
      memoryMiB: 512,
      diskMiB: 2048,
      volumeSlots: 1,
    })
  h.db.placement.quota("worker", 4, 2)
  const request = { user, consumer, input, eventId: "event-1" }
  const receipts = async (listener = h) =>
    (await listener.run({ op: "receipts", target: consumer, grant })).deliveries
  return {
    pilot: required(h.assignedOrders),
    secret,
    request,
    receipts,
    provider,
    grant,
  }
}

export function target(peer: Peer, node: string) {
  return {
    peer,
    node,
    region: "east",
    diskMiB: 128,
    expiresAt: Date.now() + 90000,
  }
}

export function targets() {
  const peer = {
    address: "127.0.0.1",
    port: 2222,
    user: "pilot",
    identity: "/test/intake",
    knownHosts: "/test/hosts",
  }
  const intake = target(peer, "a")
  const ledger = target({ ...peer, identity: "/test/ledger" }, "b")
  return { intake, ledger }
}
