import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, pauseWorkerSnapshot, type ThreadDeletion } from "./index"

const job: ThreadDeletion = {
  userId: "alice",
  id: "batch",
  ids: ["ses_a", "ses_b"],
  done: 1,
  failed: ["ses_a"],
  phase: "deleting",
  expiresAt: null,
}

test("0064 upgrades an existing DB, survives reopen and excludes destructive work from backups", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-deletions-db-"))
  const path = join(dir, "control.sqlite")
  const backup = join(dir, "backup.sqlite")
  try {
    const db = openDatabase(path)
    db.setSetting("marker", "keep")
    db.close()
    const legacy = new Database(path)
    legacy.exec(`
      DROP TABLE thread_deletions;
      DELETE FROM __drizzle_migrations WHERE created_at >= 1798067748933;
    `)
    legacy.close()
    const upgraded = openDatabase(path)
    expect(upgraded.pendingThreadDeletions()).toEqual([])
    upgraded.saveThreadDeletion(job)
    upgraded.close()
    // Use the same consistent snapshot as control, including WAL frames.
    const source = new Database(path, { readonly: true })
    source.run("VACUUM INTO ?", [backup])
    source.close()
    const detached = new Database(backup, { readonly: true })
    expect(detached.query("SELECT id FROM thread_deletions").get()).toEqual({
      id: job.id,
    })
    detached.close()
    pauseWorkerSnapshot(backup)
    const restored = openDatabase(backup)
    expect(restored.threadDeletion("alice")).toBeUndefined()
    expect(restored.getSetting("marker")).toBe("keep")
    restored.close()
    const live = openDatabase(path)
    expect(live.threadDeletion("alice")).toEqual(job)
    expect(live.pendingThreadDeletions()).toEqual([{ userId: "alice" }])
    live.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stale callbacks cannot advance a newer batch or resurrect reset or deleted accounts", () => {
  const db = openDatabase(":memory:")
  try {
    db.saveThreadDeletion(job)
    db.saveThreadDeletion({ ...job, userId: "bob" })
    expect(db.updateThreadDeletion(job, { phase: "cleanup" })).toBe(true)
    expect(db.updateThreadDeletion(job, { done: 2 })).toBe(false)
    db.resetDesktopState("alice")
    expect(db.threadDeletion("alice")).toBeUndefined()
    expect(db.updateThreadDeletion(job, { done: 2 })).toBe(false)
    db.saveThreadDeletion({ ...job, id: "replacement" })
    expect(db.updateThreadDeletion(job, { done: 2 })).toBe(false)
    expect(db.threadDeletion("alice")?.done).toBe(1)
    db.deleteUser("alice")
    expect(db.threadDeletion("alice")).toBeUndefined()
    expect(db.pendingThreadDeletions()).toEqual([{ userId: "bob" }])
  } finally {
    db.close()
  }
})
