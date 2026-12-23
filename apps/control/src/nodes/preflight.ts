import type { openDesktopInspection } from "@open-bot/db"
import { type DesktopNode, desktopInventory } from "./fleet"
import { binding, command, parseReply, unavailable } from "./protocol"
import { probeDesktop, readinessServices } from "./readiness"
import type { ReadinessService } from "./route-protocol"
import { desktopRoutes } from "./routes"
import { sshExchange } from "./ssh"

type Inspection = Pick<
  ReturnType<typeof openDesktopInspection>,
  "activeByGeneration" | "password"
>
type Status = "assignment" | "inspect" | ReadinessService | "ready"

// Use only inspect and fixed service probes. The normal supervisor client
// persists observations and the coordinator can start missing containers.
export async function inspectDesktops(
  db: Inspection,
  inventory: readonly DesktopNode[],
  current: () => boolean,
) {
  const { grants, lookup } = desktopInventory(db, inventory)
  if (!grants.size || grants.size > 32) throw unavailable()
  const routes = desktopRoutes(db, (node, digest, service) => {
    const peer = lookup(node, digest).routes.get(service)
    if (!peer) throw unavailable()
    return peer
  })
  const targets = Array.from(grants, ([digest, grant]) => {
    const { owner, generation, revision } = grant
    const password = db.password(owner)
    function authorized() {
      const row = db.activeByGeneration(generation)
      return (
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
        const { line } = command(row, "inspect")
        const reply = await sshExchange(grant.lifecycle)(line)
        if (parseReply(line, reply) !== "running") return stage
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
    return { inspect, authorized }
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
    return results.map((status, i) =>
      status === "ready" && !targets[i].authorized() ? "assignment" : status,
    )
  } finally {
    routes.shutdown()
  }
}
