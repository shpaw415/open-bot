import { Database } from "bun:sqlite"
import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { placementStore } from "./placement"
import { appSettings, desktops, users } from "./schema"

// The operator check must never initialize, migrate or update a control DB.
// Use short reads so a concurrent sleep or account change remains visible.
export function openDesktopInspection(path: string) {
  const sqlite = new Database(path, { readonly: true })
  try {
    const db = drizzle(sqlite)
    const { activeByGeneration, moveByGeneration } = placementStore(sqlite)
    return {
      activeByGeneration,
      reservedMove: sqlite.transaction((generation: string) => {
        const move = moveByGeneration(generation)
        if (move?.state !== "reserved") return null
        const source = activeByGeneration(move.source)
        if (
          source?.desired !== "stopped" ||
          source.observed !== "stopped" ||
          source.node !== move.node ||
          source.owner !== move.owner ||
          source.revision !== move.revision
        )
          return null
        return move
      }),
      password(owner: string) {
        const settings = db
          .select({ value: appSettings.value })
          .from(appSettings)
          .where(eq(appSettings.key, "team_config"))
          .get()
        if (settings && JSON.parse(settings.value)?.mode !== "personal")
          return null
        return (
          db
            .select({ password: desktops.opencodePassword })
            .from(desktops)
            .innerJoin(users, eq(desktops.userId, users.id))
            .where(
              and(
                eq(users.id, owner),
                eq(users.disabled, false),
                eq(users.mustChangePassword, false),
              ),
            )
            .get()?.password ?? null
        )
      },
      close: () => sqlite.close(),
    }
  } catch (error) {
    sqlite.close()
    throw error
  }
}
