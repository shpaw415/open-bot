import type { Database } from "bun:sqlite"
import { and, eq, inArray, lt } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import {
  chromeProfiles as profiles,
  chromeBindings as bindings,
  chromeOperations as operations,
} from "./schema"

export type ChromeProfile = typeof profiles.$inferSelect
export type ChromeBinding = typeof bindings.$inferSelect
export type ChromeOperation = typeof operations.$inferSelect

export function chromeStore(sqlite: Database) {
  const db = drizzle(sqlite)
  const profile = (userId: string, id: string) =>
    and(eq(profiles.userId, userId), eq(profiles.id, id))
  const binding = (userId: string, id: string) =>
    and(eq(bindings.userId, userId), eq(bindings.sessionId, id))
  const operation = (userId: string, id: string) =>
    and(eq(operations.userId, userId), eq(operations.id, id))
  return {
    list(userId: string) {
      return db.select().from(profiles).where(eq(profiles.userId, userId)).all()
    },
    profile(userId: string, id: string) {
      return db.select().from(profiles).where(profile(userId, id)).get()
    },
    add(row: ChromeProfile) {
      db.insert(profiles).values(row).run()
    },
    update(row: ChromeProfile) {
      const { userId, id, revision, ...values } = row
      if (
        !db
          .update(profiles)
          .set({ ...values, revision: revision + 1 })
          .where(and(profile(userId, id), eq(profiles.revision, revision)))
          .returning({ id: profiles.id })
          .get()
      )
        throw Error("stale profile")
    },
    remove(userId: string, id: string) {
      db.delete(profiles).where(profile(userId, id)).run()
    },
    bindings(userId: string) {
      return db.select().from(bindings).where(eq(bindings.userId, userId)).all()
    },
    binding(userId: string, id: string) {
      return db.select().from(bindings).where(binding(userId, id)).get()
    },
    bind(row: ChromeBinding) {
      if (
        !["default", "paused"].includes(row.selected) &&
        !db
          .select({ id: profiles.id })
          .from(profiles)
          .where(profile(row.userId, row.selected))
          .get()
      )
        throw Error("unknown profile")
      db.insert(bindings)
        .values(row)
        .onConflictDoUpdate({
          target: [bindings.userId, bindings.sessionId],
          set: row,
        })
        .run()
    },
    forget(userId: string, id: string) {
      db.delete(bindings).where(binding(userId, id)).run()
    },
    operation(userId: string, id: string) {
      return db.select().from(operations).where(operation(userId, id)).get()
    },
    begin(row: ChromeOperation) {
      db.delete(operations)
        .where(
          and(
            eq(operations.userId, row.userId),
            lt(operations.expiresAt, Date.now()),
            inArray(operations.state, ["complete", "failed"]),
          ),
        )
        .run()
      db.insert(operations).values(row).run()
    },
    mark(userId: string, id: string, state: ChromeOperation["state"]) {
      db.update(operations).set({ state }).where(operation(userId, id)).run()
    },
    unfinished() {
      return db
        .select()
        .from(operations)
        .where(inArray(operations.state, ["reserved", "login"]))
        .all()
    },
  }
}
