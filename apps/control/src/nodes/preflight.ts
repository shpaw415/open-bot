import { randomBytes } from "node:crypto"
import type { openDesktopInspection } from "@open-bot/db"
import { type DesktopNode, desktopInventory } from "./fleet"
import { conflictingHosts, parseHostReply } from "./host-separation"
import { binding, command, parseReply, unavailable } from "./protocol"
import { probeDesktop, readinessServices } from "./readiness"
import type { ReadinessService } from "./route-protocol"
import { desktopRoutes } from "./routes"
import { sshExchange } from "./ssh"

type Inspection = Pick<
  ReturnType<typeof openDesktopInspection>,
  "activeByGeneration" | "password"
>
type Status =
  | "assignment"
  | "inspect"
  | "host-conflict"
  | ReadinessService
  | "ready"

// Use only inspect and fixed service probes. The normal supervisor client
// persists observations and the coordinator can start missing containers.
export async function inspectDesktops(
  db: Inspection,
  inventory: readonly DesktopNode[],
  current: () => boolean,
  separateHosts = false,
) {
  return inspectDesktopGrants(
    db,
    desktopInventory(db, inventory).grants,
    current,
    separateHosts,
  )
}

// Gateways use the peers already pinned by desktopInventory, restricted to
// their approved logins. Never reread the inventory after asynchronous setup.
export async function inspectDesktopGrants(
  db: Inspection,
  grants: ReturnType<typeof desktopInventory>["grants"],
  current: () => boolean,
  separateHosts: boolean,
  signal?: AbortSignal,
) {
  if (!grants.size || grants.size > 32) throw unavailable()
  if (
    separateHosts &&
    new Set(Array.from(grants.values(), (grant) => grant.node)).size < 2
  )
    throw unavailable()
  const nonce = separateHosts ? randomBytes(32).toString("hex") : null
  const observations: {
    node: string
    stamps: ReturnType<typeof parseHostReply>
  }[] = []
  const routes = desktopRoutes(db, (node, digest, service) => {
    const grant = grants.get(digest)
    if (!grant || grant.node !== node) throw unavailable()
    const peer = grant.routes.get(service)
    if (!peer) throw unavailable()
    return peer
  })
  const targets = Array.from(grants, ([digest, grant]) => {
    const { owner, generation, revision } = grant
    const password = db.password(owner)
    function authorized() {
      const row = db.activeByGeneration(generation)
      return (
        !signal?.aborted &&
        !!password &&
        !!row &&
        row.revision === revision &&
        row.desired === "running" &&
        row.observed === "running" &&
        binding(row) === digest &&
        db.password(owner) === password &&
        current()
      )
    }
    async function inspect(): Promise<Status> {
      let stage: Status = "assignment"
      try {
        const row = db.activeByGeneration(generation)
        if (!row || !password || !authorized()) return stage
        stage = "inspect"
        const request = command(row, "inspect").line
        const line = nonce ? `${request} hosts ${nonce}` : request
        const reply = await sshExchange(grant.lifecycle, signal)(line)
        if (nonce)
          observations.push({
            node: grant.node,
            stamps: parseHostReply(line, reply),
          })
        else if (parseReply(line, reply) !== "running") return stage
        for (const service of readinessServices(row)) {
          if (!authorized()) return "assignment"
          stage = service
          await probeDesktop(
            routes,
            { owner, generation, authorized },
            service,
            () => password,
          )
        }
        return authorized() ? "ready" : "assignment"
      } catch {
        return stage
      }
    }
    return { inspect, authorized, node: grant.node }
  })
  const results: Status[] = []
  const pending = targets.entries()
  async function worker() {
    for (const [index, target] of pending) {
      results[index] = await target.inspect()
    }
  }
  try {
    await Promise.all(Array.from({ length: 4 }, worker))
    // One slow host must not hide a withdrawal on an earlier result.
    const conflicts = conflictingHosts(observations)
    return results.map((status, i): Status => {
      if (status !== "ready") return status
      if (!targets[i].authorized()) return "assignment"
      return conflicts.has(targets[i].node) ? "host-conflict" : "ready"
    })
  } finally {
    routes.shutdown()
  }
}
