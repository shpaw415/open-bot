import type { Database } from "bun:sqlite"
import { isDeepStrictEqual } from "node:util"
import { asc, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import {
  PROJECT_SLUG_PATTERN,
  PROJECT_VOLUME_PREFIX,
  RESERVED_PROJECT_SLUGS,
  TEAM_DISPLAY_PREFIX,
} from "../../team-projects"
import {
  desktopMoves,
  placementNodes,
  placementQuotas,
  placements,
  type TeamDesktopStorage,
} from "./schema"

const kinds = ["desktop", "memory", "worker", "sandbox"] as const
type Kind = (typeof kinds)[number]
type Placement = typeof placements.$inferSelect
type Move = typeof desktopMoves.$inferSelect
export type DesktopMove = Omit<Move, "state">
export type DesktopMoveReceipt = DesktopMove & {
  sourceRemoved: true
  detached: readonly string[]
  destinationVerified: true
}
export type NodeSpec = Omit<
  typeof placementNodes.$inferSelect,
  "draining" | "kinds"
> & {
  kinds: Kind[]
}
export type PlacementRequest = Omit<
  Placement,
  "desired" | "observed" | "node" | "kind" | "revision" | "teamStorage"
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

// The registry stores a sorted set of exclusive volume IDs. A trusted
// operator must separately identify and verify their mount roles.
function moveRequest(input: DesktopMove): DesktopMove {
  const {
    generation,
    source,
    node,
    revision,
    owner,
    destination,
    home,
    usrLocal,
    personalMemory,
  } = input
  for (const value of [
    generation,
    source,
    node,
    owner,
    destination,
    home,
    usrLocal,
  ])
    id(value)
  if (personalMemory !== null) id(personalMemory)
  count(revision)
  validate(source !== generation && node !== destination)
  return {
    generation,
    source,
    node,
    revision: Math.abs(revision),
    owner,
    destination,
    home,
    usrLocal,
    personalMemory,
  }
}

type Reservation = PlacementRequest & { teamStorage: TeamDesktopStorage | null }

// Project identities and Docker volume names must agree in both directions.
// Keep the role mapping in the replay key even if the exclusive ID set matches.
function teamStorage(input: TeamDesktopStorage, request: PlacementRequest) {
  const { home, usrLocal, personalMemory, memoryMode, projects } = input
  const ids =
    personalMemory === null
      ? [home, usrLocal]
      : [home, usrLocal, personalMemory]
  validate(
    request.kind === "desktop" &&
      request.owner === request.workload &&
      request.pinnedNode !== null &&
      ["personal", "managed", "external"].includes(memoryMode) &&
      (memoryMode === "personal") === (personalMemory !== null) &&
      isDeepStrictEqual(unique(ids), unique(request.volumes)) &&
      Array.isArray(projects) &&
      projects.length > 0,
  )
  const names = new Set<string>()
  const keys = new Set<string>()
  const mounts = projects.map(({ projectId, volume, readOnly }) => {
    id(projectId)
    validate(
      typeof volume === "string" && volume.startsWith(PROJECT_VOLUME_PREFIX),
    )
    const slug = volume.slice(PROJECT_VOLUME_PREFIX.length)
    validate(
      PROJECT_SLUG_PATTERN.test(slug) &&
        !RESERVED_PROJECT_SLUGS.has(slug) &&
        typeof readOnly === "boolean" &&
        !names.has(volume) &&
        !keys.has(projectId),
    )
    names.add(volume)
    keys.add(projectId)
    return { projectId, volume, readOnly }
  })
  mounts.sort((a, b) => (a.volume < b.volume ? -1 : 1))
  return { home, usrLocal, personalMemory, memoryMode, projects: mounts }
}

function checkProjects(request: Reservation, rows: Placement[]) {
  const byId = new Map<string, string>()
  const byVolume = new Map<string, string>()
  // Project and display volumes may outlive their desktop. Even without an
  // active mount, new exclusive claims (including moves) must stay away.
  if (
    request.volumes.some(
      (volume) =>
        volume.startsWith(PROJECT_VOLUME_PREFIX) ||
        volume.startsWith(TEAM_DISPLAY_PREFIX),
    )
  )
    throw new PlacementError("conflict")
  for (const mount of request.teamStorage?.projects ?? []) {
    byId.set(mount.projectId, mount.volume)
    byVolume.set(mount.volume, mount.projectId)
  }
  for (const row of rows) {
    if (row.volumes.some((volume) => byVolume.has(volume)))
      throw new PlacementError("conflict")
    for (const { projectId, volume } of row.teamStorage?.projects ?? []) {
      if (!byId.has(projectId) && !byVolume.has(volume)) continue
      if (byId.get(projectId) !== volume || row.node !== request.pinnedNode)
        throw new PlacementError("conflict")
    }
  }
}

function fits(
  node: typeof placementNodes.$inferSelect,
  request: Reservation,
  active: Placement[],
) {
  let { cpuMillis, memoryMiB, diskMiB, volumeSlots } = node
  const projects = new Set(request.teamStorage?.projects.map((p) => p.volume))
  for (const row of active) {
    for (const p of row.teamStorage?.projects ?? []) projects.add(p.volume)
    cpuMillis -= row.cpuMillis
    memoryMiB -= row.memoryMiB
    diskMiB -= row.diskMiB
    volumeSlots -= row.volumes.length
  }
  return (
    cpuMillis >= request.cpuMillis &&
    memoryMiB >= request.memoryMiB &&
    diskMiB >= request.diskMiB &&
    volumeSlots >= request.volumes.length + projects.size
  )
}

// Rank fitting nodes only. A preference must never create demand for a VM.
// Pending or uncertain work counts until the supervisor confirms its state.
function contentionRank(
  kind: Kind,
  node: typeof placementNodes.$inferSelect,
  held: Placement[],
) {
  if (kind === "desktop")
    return held.some(
      (row) => row.kind === "worker" && row.observed !== "stopped",
    )
      ? 1
      : 0
  if (kind !== "worker" || !node.kinds.includes("desktop")) return 0

  let rank = 1
  for (const row of held) {
    if (row.kind !== "desktop") continue
    // A destination hold carries the source row, even after its stop.
    if (row.node !== node.id || row.desired !== row.observed) return 3
    if (row.observed === "running") rank = 2
  }
  return rank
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

  function pendingMoves() {
    return db
      .select()
      .from(desktopMoves)
      .where(eq(desktopMoves.state, "reserved"))
      .all()
  }

  function findMove(generation: string) {
    return db
      .select()
      .from(desktopMoves)
      .where(eq(desktopMoves.generation, generation))
      .get()
  }

  function chooseNode(
    request: Reservation,
    ready: readonly string[],
    replacing?: string,
  ) {
    const rows = active().filter((row) => row.generation !== replacing)
    checkProjects(request, rows)
    const byNode = new Map<string, Placement[]>()
    for (const row of rows) {
      const list = byNode.get(row.node) ?? []
      list.push(row)
      byNode.set(row.node, list)
    }
    // Holds charge the whole group to the destination, but have no
    // independent quota, volume ownership or authority to launch.
    const sources = new Map(rows.map((row) => [row.generation, row]))
    for (const move of pendingMoves()) {
      if (move.source === replacing) continue
      const source = sources.get(move.source)
      if (!source) throw new PlacementError("stale")
      const list = byNode.get(move.destination) ?? []
      list.push(source)
      byNode.set(move.destination, list)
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
      sameKind.filter((r) => r.owner === request.owner).length >= quota.perOwner
    )
      throw new PlacementError("quota")

    validate(Array.isArray(ready))
    const online = new Set(ready)
    const candidates = db
      .select()
      .from(placementNodes)
      .where(eq(placementNodes.draining, false))
      .orderBy(asc(placementNodes.id))
      .all()
    let best: (typeof candidates)[number] | undefined
    let bestRank = Infinity
    for (const node of candidates) {
      const held = byNode.get(node.id) ?? []
      if (
        !online.has(node.id) ||
        node.region !== request.region ||
        (request.pinnedNode && request.pinnedNode !== node.id) ||
        !node.kinds.includes(request.kind) ||
        !fits(node, request, held)
      )
        continue
      if (request.pinnedNode) return node
      const rank = contentionRank(request.kind, node, held)
      if (rank === 0) return node
      if (rank < bestRank) {
        best = node
        bestRank = rank
      }
    }
    if (!best) throw new PlacementError("capacity")
    return best
  }

  function reservation(
    input: PlacementRequest,
    storage: TeamDesktopStorage | null,
  ) {
    const { workload, owner, generation, pinnedNode, kind } = input
    id(workload)
    id(owner)
    id(generation)
    if (pinnedNode !== null) id(pinnedNode)
    validate(kinds.includes(kind))
    return {
      workload,
      owner,
      generation,
      pinnedNode,
      kind,
      ...resources(input),
      volumes: unique(input.volumes),
      teamStorage: storage === null ? null : teamStorage(storage, input),
    }
  }

  // Probe under the scaler's transaction. Reuse all placement checks without
  // issuing a reservation or recording a generation for work that cannot run.
  function assess(input: PlacementRequest, ready: readonly string[]) {
    const request = reservation(input, null)
    if (find(request.generation) || findMove(request.generation))
      throw new PlacementError("conflict")
    return chooseNode(request, ready).id
  }

  // A generation is also the stable operation key. A replay returns the
  // recorded outcome, including a tombstone, never permission to launch again.
  const reserve = sqlite.transaction(
    (
      input: PlacementRequest,
      ready: readonly string[],
      storage: TeamDesktopStorage | null,
    ) => {
      const request = reservation(input, storage)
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
      if (findMove(request.generation)) throw new PlacementError("conflict")
      const node = chooseNode(request, ready)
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
      if (
        action === "removed" &&
        pendingMoves().some((move) => move.source === generation)
      )
        throw new PlacementError("conflict")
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

  function matchMove(request: DesktopMove) {
    const previous = findMove(request.generation)
    if (
      previous &&
      !isDeepStrictEqual(previous, { ...request, state: previous.state })
    )
      throw new PlacementError("conflict")
    return previous
  }

  function moveSource(move: DesktopMove, ready: readonly string[]) {
    const row = find(move.source)
    if (
      !row ||
      row.node !== move.node ||
      row.revision !== move.revision ||
      row.kind !== "desktop" ||
      row.owner !== move.owner ||
      row.workload !== move.owner ||
      row.pinnedNode !== null ||
      row.observed === "removed"
    )
      throw new PlacementError("stale")
    // The first transfer establishes the operator-verified role mapping.
    // Later transfers must preserve it even if the sorted ID set matches.
    const prior = findMove(move.source)
    if (
      prior &&
      (prior.state !== "committed" ||
        prior.destination !== row.node ||
        prior.owner !== row.owner ||
        prior.home !== move.home ||
        prior.usrLocal !== move.usrLocal ||
        prior.personalMemory !== move.personalMemory)
    )
      throw new PlacementError("conflict")
    const volumes = [move.home, move.usrLocal]
    if (move.personalMemory !== null) volumes.push(move.personalMemory)
    if (!isDeepStrictEqual(unique(volumes), row.volumes))
      throw new PlacementError("conflict")
    chooseNode(
      { ...row, kind: "desktop", pinnedNode: move.destination },
      ready,
      move.source,
    )
    return row
  }

  // Reserve the destination and make stop intent durable in the same
  // transaction. A concurrent resume must either win first or be fenced.
  const reserveMove = sqlite.transaction(
    (input: DesktopMove, ready: readonly string[]) => {
      const request = moveRequest(input)
      const previous = matchMove(request)
      if (previous) return { created: false, move: previous }
      if (
        find(request.generation) ||
        pendingMoves().some((move) => move.source === request.source)
      )
        throw new PlacementError("conflict")
      const row = moveSource(request, ready)
      if (row.desired === "sleeping" && row.observed === "sleeping") {
        db.update(placements)
          .set({ desired: "stopped" })
          .where(eq(placements.generation, row.generation))
          .run()
      } else if (row.desired !== "stopped" || row.observed !== "stopped") {
        throw new PlacementError("stale")
      }
      const move = db
        .insert(desktopMoves)
        .values({ ...request, state: "reserved" })
        .returning()
        .get()
      return { created: true, move }
    },
  )

  // External verification is the trusted controller's responsibility.
  // Keep all provider and filesystem operations outside this transaction.
  const commitMove = sqlite.transaction(
    (receipt: DesktopMoveReceipt, ready: readonly string[]) => {
      const request = moveRequest(receipt)
      const move = matchMove(request)
      if (!move || move.state === "cancelled") throw new PlacementError("stale")
      if (move.state === "committed") return { created: false, move }
      const row = moveSource(request, ready)
      if (row.desired !== "stopped" || row.observed !== "stopped")
        throw new PlacementError("stale")
      validate(
        receipt.sourceRemoved === true &&
          receipt.destinationVerified === true &&
          Array.isArray(receipt.detached) &&
          isDeepStrictEqual(unique(receipt.detached), row.volumes),
      )
      db.update(placements)
        .set({ observed: "removed" })
        .where(eq(placements.generation, row.generation))
        .run()
      db.insert(placements)
        .values({
          ...row,
          generation: move.generation,
          node: move.destination,
          revision: 0,
          desired: "running",
          observed: "pending",
        })
        .run()
      const committed = db
        .update(desktopMoves)
        .set({ state: "committed" })
        .where(eq(desktopMoves.generation, move.generation))
        .returning()
        .get()
      return { created: true, move: committed }
    },
  )

  // Cancellation never reverses a terminal stop or recycles a generation.
  const cancelMove = sqlite.transaction(
    (input: DesktopMove & { destinationUnused: true }) => {
      const move = matchMove(moveRequest(input))
      if (!move || move.state === "committed") throw new PlacementError("stale")
      if (move.state === "cancelled") return move
      validate(input.destinationUnused === true)
      return db
        .update(desktopMoves)
        .set({ state: "cancelled" })
        .where(eq(desktopMoves.generation, move.generation))
        .returning()
        .get()
    },
  )

  return {
    assess,
    pendingMoves,
    moveByGeneration(generation: string) {
      id(generation)
      return findMove(generation) ?? null
    },
    reserveMove: reserveMove.immediate,
    commitMove: commitMove.immediate,
    cancelMove: cancelMove.immediate,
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
      reserve.immediate(input, ready, null),
    reserveTeamDesktop: (
      input: PlacementRequest,
      storage: TeamDesktopStorage,
      ready: readonly string[],
    ) => {
      validate(storage != null)
      return reserve.immediate(input, ready, storage)
    },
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
