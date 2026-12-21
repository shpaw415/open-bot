import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "./index"

test("0048 preserves existing installs, revisions and applied logs across migration and reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-migrate-0048-"))
  const path = join(dir, "live.sqlite")
  try {
    const db = openDatabase(path)
    db.createInstalledPlugin({
      id: "legacy",
      userId: "owner",
      pluginId: "ordinary",
      version: "1.0.0",
      manifest: '{"id":"ordinary"}',
      applied: '{"tools":["example"]}',
      enabled: true,
      readme: null,
      createdAt: 1,
      updatedAt: 1,
    })
    const before = db.installedPlugin("owner", "ordinary")
    db.close()
    const raw = new Database(path)
    raw.exec(`
      DROP TRIGGER worker_room_pause;
      DROP TRIGGER worker_room_replaced;
      DROP TRIGGER worker_room_purge;
      DROP TRIGGER worker_room_uninstall;
      DROP TRIGGER worker_room_owner_remove;
      DROP TRIGGER worker_room_owner_revoke;
      DROP TABLE worker_room_alarms_v1;
      DROP TABLE worker_room_log_v1;
      DROP TABLE worker_rooms_v1;
      DROP TRIGGER worker_revision;
      DROP TRIGGER worker_remove;
      DROP TRIGGER worker_user_remove;
      DROP TRIGGER worker_user_disabled;
      DROP TRIGGER worker_replaced;
      DROP TRIGGER worker_ledger_user_remove;
      DROP TABLE worker_ledgers;
      DROP TABLE worker_grants;
      DROP TABLE worker_deployments;
      DROP TABLE worker_bundles;
      DELETE FROM __drizzle_migrations WHERE created_at>=1797813893020;
    `)
    raw.close()
    for (let i = 0; i < 2; i++) {
      const upgraded = openDatabase(path)
      try {
        upgraded.workers.recover()
        expect(upgraded.installedPlugin("owner", "ordinary")).toEqual(before)
        expect(upgraded.workers.deployment("legacy")).toBeNull()
      } finally {
        upgraded.close()
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
