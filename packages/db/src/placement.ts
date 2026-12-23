import type { Database } from "bun:sqlite"
import { isDeepStrictEqual } from "node:util"
import { asc, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { placementNodes, placementQuotas, placements } from "./schema"

const kinds = ["desktop", "memory", "worker", "sandbox"] as const
type Kind = (typeof kinds)[number]
type Placement = typeof placements.$inferSelect
type NodeSpec = Omit<
  typeof placementNodes.$inferSelect,
  "draining" | "kinds"
> & {
  kinds: Kind[]
}
export type PlacementRequest = Omit<
  Placement,
  "desired" | "observed" | "node" | "kind" | "revision"
> & { kind: Kind }

export class PlacementError extends Error {
  constructor(
    readonly code: "invalid" | "conflict" | "quota" | "capacity" | "stale",
  ) {
    super(`Placement ${code}`)
  }
}

function validate(ok: boolean) {
  if (!ok) throw new PlacementError("invalid")
}

function id(value: string) {
  validate(
    typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value),
  )
}

function count(value: number, min = 0) {
  validate(Number.isInteger(value) && value >= min && value <= 0x7fffffff)
}

// Project only persisted fields. Structural callers can carry metadata and
// SQLite stores -0 as 0. Replaying either case must match the original row.
function resources({
  region,
  cpuMillis,
  memoryMiB,
  diskMiB,
}: NodeSpec | PlacementRequest) {
  id(region)
  count(cpuMillis, 1)
  count(memoryMiB, 1)
  count(diskMiB)
  return { region, cpuMillis, memoryMiB, diskMiB: Math.abs(diskMiB) }
}

function unique<T extends string>(values: T[]) {
  validate(Array.isArray(values) && values.length <= 128)
  const sorted = [...values].sort()
  for (const value of sorted) id(value)
  validate(new Set(sorted).size === sorted.length)
  return sorted
}

function fits(
  node: typeof placementNodes.$inferSelect,
  request: PlacementRequest,
  active: Placement[],
) {
  let { cpuMillis, memoryMiB, diskMiB, volumeSlots } = node
  for (const row of active) {
    cpuMillis -= row.cpuMillis
    memoryMiB -= row.memoryMiB
    diskMiB -= row.diskMiB
    volumeSlots -= row.volumes.length
  }
  return (
    cpuMillis >= request.cpuMillis &&
    memoryMiB >= request.memoryMiB &&
    diskMiB >= request.diskMiB &&
    volumeSlots >= request.volumes.length
  )
}

// Trusted, synchronous controller API. Readiness comes from the caller's live
// inventory, never from a database snapshot. No provider I/O inside the lock.
export function placementStore(sqlite: Database) {
  const db = drizzle(sqlite)
  function find(generation: string) {
    return db
      .select()
      .from(placements)
      .where(eq(placements.generation, generation))
      .get()
  }
  function active() {
    return db
      .select()
      .from(placements)
      .where(sql`${placements.observed} <> 'removed'`)
      .all()
  }

  // A generation is also the stable operation key. A replay returns the
  // recorded outcome, including a tombstone, never permission to launch again.
  const reserve = sqlite.transaction(
    (input: PlacementRequest, ready: readonly string[]) => {
      const { workload, owner, generation, pinnedNode, kind } = input
      id(workload)
      id(owner)
      id(generation)
      if (pinnedNode !== null) id(pinnedNode)
      validate(kinds.includes(kind))
      const request = {
        workload,
        owner,
        generation,
        pinnedNode,
        kind,
        ...resources(input),
        volumes: unique(input.volumes),
      }
      const previous = find(request.generation)
      if (previous) {
        const { desired, observed, node, revision } = previous
        if (
          !isDeepStrictEqual(previous, {
            ...request,
            desired,
            observed,
            node,
            revision,
          })
        )
          throw new PlacementError("conflict")
        return { created: false, placement: previous }
      }
      const rows = active()
      const byNode = new Map<string, Placement[]>()
      for (const row of rows) {
        const list = byNode.get(row.node) ?? []
        list.push(row)
        byNode.set(row.node, list)
      }
      const sameKind = rows.filter((r) => r.kind === request.kind)
      const volumes = new Set(request.volumes)
      if (
        sameKind.some((r) => r.workload === request.workload) ||
        rows.some((r) => r.volumes.some((v) => volumes.has(v)))
      )
        throw new PlacementError("conflict")
      const quota = db
        .select()
        .from(placementQuotas)
        .where(eq(placementQuotas.kind, request.kind))
        .get()
      if (
        !quota ||
        sameKind.length >= quota.total ||
        sameKind.filter((r) => r.owner === request.owner).length >=
          quota.perOwner
      )
        throw new PlacementError("quota")

      validate(Array.isArray(ready))
      const online = new Set(ready)
      const node = db
        .select()
        .from(placementNodes)
        .where(eq(placementNodes.draining, false))
        .orderBy(asc(placementNodes.id))
        .all()
        .find(
          (n) =>
            online.has(n.id) &&
            n.region === request.region &&
            (!request.pinnedNode || request.pinnedNode === n.id) &&
            n.kinds.includes(request.kind) &&
            fits(n, request, byNode.get(n.id) ?? []),
        )
      if (!node) throw new PlacementError("capacity")
      const placement = db
        .insert(placements)
        .values({
          ...request,
          node: node.id,
          desired: "running",
          observed: "pending",
        })
        .returning()
        .get()
      return { created: true, placement }
    },
  )

  // Sleep retains the reservation. Only an acknowledged sleep may be
  // reversed, and only against the exact revision selected by control.
  const desktopIntent = sqlite.transaction(
    (
      expected: Pick<Placement, "generation" | "node" | "revision">,
      desired: "running" | "sleeping",
    ) => {
      const row = find(expected.generation)
      if (
        !row ||
        row.kind !== "desktop" ||
        row.node !== expected.node ||
        row.revision !== expected.revision ||
        row.desired === "stopped" ||
        row.observed === "removed"
      )
        throw new PlacementError("stale")
      validate(desired === "running" || desired === "sleeping")
      if (row.desired === desired) return row
      if (desired === "running" && row.observed !== "sleeping")
        throw new PlacementError("stale")
      validate(row.revision < 65536)
      return db
        .update(placements)
        .set({ desired, observed: "pending", revision: row.revision + 1 })
        .where(eq(placements.generation, row.generation))
        .returning()
        .get()
    },
  )

  const transition = sqlite.transaction(
    (
      node: string,
      generation: string,
      action: "started" | "stop" | "stopped" | "removed",
    ) => {
      id(node)
      id(generation)
      const row = find(generation)
      if (!row || row.node !== node) throw new PlacementError("stale")
      if (
        action === "started" &&
        (row.desired !== "running" || row.revision !== 0)
      )
        throw new PlacementError("stale")
      if (action === "stopped" && row.observed === "removed")
        throw new PlacementError("stale")
      if (
        (action === "removed" || action === "stopped") &&
        row.desired !== "stopped"
      )
        throw new PlacementError("stale")
      return db
        .update(placements)
        .set(
          action === "stop"
            ? { desired: "stopped" }
            : { observed: action === "started" ? "running" : action },
        )
        .where(eq(placements.generation, generation))
        .returning()
        .get()
    },
  )

  return {
    register(spec: NodeSpec) {
      const { id: nodeId, volumeSlots } = spec
      id(nodeId)
      count(volumeSlots)
      const allowed = unique(spec.kinds)
      validate(allowed.length > 0 && allowed.every((k) => kinds.includes(k)))
      const node = {
        id: nodeId,
        ...resources(spec),
        volumeSlots: Math.abs(volumeSlots),
        kinds: allowed,
      }
      const saved = db
        .insert(placementNodes)
        .values({ ...node, draining: false })
        .onConflictDoNothing()
        .returning()
        .get()
      if (!saved) {
        const previous = db
          .select()
          .from(placementNodes)
          .where(eq(placementNodes.id, node.id))
          .get()
        if (
          !previous ||
          !isDeepStrictEqual({ ...node, draining: previous.draining }, previous)
        )
          throw new PlacementError("conflict")
      }
    },
    drain(node: string, draining: boolean) {
      id(node)
      validate(typeof draining === "boolean")
      if (
        !db
          .update(placementNodes)
          .set({ draining })
          .where(eq(placementNodes.id, node))
          .returning()
          .get()
      )
        throw new PlacementError("stale")
    },
    quota(kind: Kind, total: number, perOwner: number) {
      validate(kinds.includes(kind))
      count(total)
      count(perOwner)
      db.insert(placementQuotas)
        .values({ kind, total, perOwner })
        .onConflictDoUpdate({
          target: placementQuotas.kind,
          set: { total, perOwner },
        })
        .run()
    },
    active,
    activeByGeneration(generation: string) {
      id(generation)
      const row = find(generation)
      return row?.observed === "removed" ? null : row
    },
    desktopIntent: desktopIntent.immediate,
    observe(
      node: string,
      generation: string,
      desired: Placement["desired"],
      state: "stopped" | "running" | "partial" | "sleeping",
      revision = 0,
    ) {
      id(node)
      id(generation)
      validate(
        state === "stopped" ||
          state === "running" ||
          state === "partial" ||
          (state === "sleeping" && desired === "sleeping"),
      )
      return sqlite
        .transaction(() => {
          const row = find(generation)
          if (
            !row ||
            row.node !== node ||
            row.desired !== desired ||
            row.revision !== revision ||
            row.observed === "removed"
          )
            throw new PlacementError("stale")
          // Inspection can preserve a confirmed sleep, but never establish one.
          if (
            state === "stopped" &&
            row.desired === "sleeping" &&
            row.observed === "sleeping"
          )
            return row
          const observed =
            state === "stopped" && row.observed !== "stopped"
              ? "inactive"
              : state
          if (row.observed === observed) return row
          return db
            .update(placements)
            .set({ observed })
            .where(eq(placements.generation, generation))
            .returning()
            .get()
        })
        .immediate()
    },
    reserve: (input: PlacementRequest, ready: readonly string[]) =>
      reserve.immediate(input, ready),
    started: (node: string, generation: string) =>
      transition.immediate(node, generation, "started"),
    stop: (node: string, generation: string) =>
      transition.immediate(node, generation, "stop"),
    stopped: (node: string, generation: string) =>
      transition.immediate(node, generation, "stopped"),
    // Only after independently verifying removal AND volume detachment.
    removed: (node: string, generation: string) =>
      transition.immediate(node, generation, "removed"),
  }
}
