import type { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { desc, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { type NodeSpec, PlacementError, placementStore } from "./placement"
import { placementNodes, scalingNodes } from "./schema"

export type Lifecycle = typeof scalingNodes.$inferSelect
type Transition =
  | { phase: "starting"; policy: string }
  | { phase: "binding"; machine: string }
  | { phase: "ready"; machine: string; capacity: Omit<NodeSpec, "id"> }
  | { phase: "draining" | "deleting" | "removed" }

// Internal storage for one trusted controller. Include the last tombstone in
// the snapshot so an old empty inventory cannot survive an entire lifecycle.
export function scalingJournal(sqlite: Database) {
  const db = drizzle(sqlite)
  const placement = placementStore(sqlite)
  function latest() {
    return (
      db.select().from(scalingNodes).orderBy(desc(sql`rowid`)).limit(1).get() ??
      null
    )
  }
  function held(node: string) {
    return (
      placement.active().some((p) => p.node === node) ||
      placement
        .pendingMoves()
        .some((m) => m.node === node || m.destination === node)
    )
  }
  function stale(): never {
    throw new PlacementError("stale")
  }
  function next(previous: Lifecycle | null, change: Transition) {
    if (!isDeepStrictEqual(latest(), previous)) stale()
    if (change.phase === "starting") {
      if (previous && previous.phase !== "removed") stale()
      return db
        .insert(scalingNodes)
        .values({
          node: `pool-${randomUUID()}`,
          policy: change.policy,
          phase: "starting",
        })
        .returning()
        .get()
    }
    if (!previous) return stale()
    const { node, phase } = previous
    const row = db
      .select()
      .from(placementNodes)
      .where(eq(placementNodes.id, node))
      .get()
    if (change.phase === "binding") {
      if (phase !== "starting" || row || previous.machine !== null) stale()
      return db
        .update(scalingNodes)
        .set({ machine: change.machine })
        .where(eq(scalingNodes.node, node))
        .returning()
        .get()
    }
    if (change.phase === "ready") {
      if (previous.machine !== null && previous.machine !== change.machine)
        stale()
      if (phase !== "starting" || row) stale()
      placement.register({ ...change.capacity, id: node })
    } else if (change.phase === "draining") {
      if (phase !== "ready" || !row || held(node)) stale()
      placement.drain(node, true)
    } else if (change.phase === "removed" && phase === "starting") {
      if (previous.machine !== null || row || held(node)) stale()
    } else if (
      !row?.draining ||
      held(node) ||
      (change.phase === "deleting"
        ? phase !== "draining"
        : phase !== "deleting")
    )
      stale()
    return db
      .update(scalingNodes)
      .set({
        phase: change.phase,
        machine: change.phase === "ready" ? change.machine : previous.machine,
      })
      .where(eq(scalingNodes.node, node))
      .returning()
      .get()
  }

  return {
    get inTransaction() {
      return sqlite.inTransaction
    },
    latest,
    held,
    // Exclude managed nodes, including drained tombstones, so a forgotten
    // manual host cannot quietly disappear from the budget and fit checks.
    manual: () =>
      db
        .select()
        .from(placementNodes)
        .where(
          sql`${placementNodes.id} NOT IN (SELECT ${scalingNodes.node} FROM ${scalingNodes})`,
        )
        .all(),
    assess: placement.assess,
    next: sqlite.transaction(next).immediate,
    atomic<T>(run: () => T) {
      // A nested transaction only releases a savepoint. Provider dispatch
      // requires an independent durable commit on this connection.
      if (sqlite.inTransaction) stale()
      return sqlite.transaction(run).immediate()
    },
  }
}
