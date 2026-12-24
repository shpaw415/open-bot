import { Database } from "bun:sqlite"
import { eq, ne } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import {
  appSettings,
  desktopMoves,
  desktops,
  placementNodes,
  placements,
  scalingNodes,
  vikingProjects,
  workerLedgers,
} from "./schema"

// Older single-host snapshots can predate the entire placement registry.
// A first VM may have a durable intent before any host is registered.
export function assertLocalBackup(sqlite: Database) {
  for (const name of [
    "placement_nodes",
    "scaling_nodes",
    "placements",
    "desktop_moves",
  ]) {
    if (
      sqlite
        .query("SELECT 1 FROM sqlite_master WHERE name = ? COLLATE NOCASE")
        .get(name) &&
      sqlite.query(`SELECT 1 FROM ${name} LIMIT 1`).get()
    )
      throw Error("Registered fleet requires offline backup and recovery")
  }
}

export function assertLocalBackupFile(path: string) {
  const sqlite = new Database(path, { readonly: true })
  try {
    sqlite.transaction(() => assertLocalBackup(sqlite))()
  } finally {
    sqlite.close()
  }
}

// Project only storage and placement metadata. Keep the same reader open
// across inspection to detect commits even when a change is later reversed.
export function inspectFleetBackup<T>(
  path: string,
  inspect: (rows: FleetRows) => T,
) {
  const sqlite = new Database(path, { readonly: true })
  try {
    const version = () => sqlite.query("PRAGMA data_version").values()[0][0]
    const before = version()
    const rows = sqlite.transaction(() => inventory(sqlite))()
    const result = inspect(rows)
    if (version() !== before) throw Error("Fleet changed during inspection")
    return result
  } finally {
    sqlite.close()
  }
}

export type FleetRows = ReturnType<typeof inventory>

function inventory(sqlite: Database) {
  if (sqlite.query("PRAGMA quick_check").values()[0]?.[0] !== "ok")
    throw Error("Invalid fleet database")
  const db = drizzle(sqlite)
  return {
    nodes: db.select().from(placementNodes).all(),
    pool: db.select().from(scalingNodes).all(),
    assignments: db
      .select()
      .from(placements)
      .where(ne(placements.observed, "removed"))
      .all(),
    moves: db
      .select()
      .from(desktopMoves)
      .where(ne(desktopMoves.state, "cancelled"))
      .all(),
    ledgers: db
      .select({
        installation: workerLedgers.installation,
        owner: workerLedgers.userId,
        table: workerLedgers.tableName,
      })
      .from(workerLedgers)
      .all(),
    owners: db.select({ owner: desktops.userId }).from(desktops).all(),
    projects: db
      .select({ projectId: vikingProjects.id, slug: vikingProjects.slug })
      .from(vikingProjects)
      .all(),
    team: db
      .select({ value: appSettings.value })
      .from(appSettings)
      .where(eq(appSettings.key, "team_config"))
      .get()?.value,
  }
}
