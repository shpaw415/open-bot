import { createHash } from "node:crypto"
import { unavailable } from "./protocol"

type Stamps = readonly [string, string, string]

// Keep the host and daemon domains aligned with the capacity probe. Compare
// boot IDs separately so two environments on one kernel also fail the drill.
export function hostStamps(
  nonce: string,
  { machine, boot, daemon }: { machine: string; boot: string; daemon: string },
): Stamps {
  if (
    !/^[a-f0-9]{64}$/.test(nonce) ||
    !/^[a-f0-9]{32}$/.test(machine) ||
    /^0+$/.test(machine) ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(boot) ||
    /^[0-]+$/.test(boot) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9:-]{1,127}$/.test(daemon)
  )
    throw unavailable()
  const stamp = (label: string, value: string) =>
    createHash("sha256").update(`${nonce} ${label} ${value}`).digest("hex")
  return [stamp("host", machine), stamp("boot", boot), stamp("daemon", daemon)]
}

export function parseHostReply(line: string, reply: string): Stamps {
  const prefix = `${line} running `
  if (!reply.startsWith(prefix)) throw unavailable()
  const match = /^([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{64})\n$/.exec(
    reply.slice(prefix.length),
  )
  if (!match) throw unavailable()
  return [match[1], match[2], match[3]]
}

// At most 32 grants. Compare every pair so inconsistent observations on one
// named node retire all its results, independent of SSH completion order.
export function conflictingHosts(
  observations: readonly { node: string; stamps: Stamps }[],
) {
  const conflicts = new Set<string>()
  for (const [i, a] of observations.entries()) {
    for (const b of observations.slice(i + 1)) {
      const same = a.node === b.node
      if (a.stamps.some((stamp, j) => (stamp === b.stamps[j]) !== same)) {
        conflicts.add(a.node)
        conflicts.add(b.node)
      }
    }
  }
  return conflicts
}
