import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "./index"

test("0046 upgrades existing installs and preserves revisions through unrelated updates and reopens", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-frame-revisions-"))
  const path = join(dir, "test.sqlite")
  try {
    const db = openDatabase(path)
    for (const id of ["main", "secondary"])
      db.createInstalledPlugin({
        id,
        userId: "u",
        pluginId: id,
        version: "1.0.0",
        readme: null,
        enabled: true,
        manifest: JSON.stringify({ id }),
        createdAt: 1,
        updatedAt: 1,
      })
    db.close()
    // Roll this fixture back to migration 0045 with both rows populated.
    const raw = new Database(path)
    raw.exec(`
      DROP TRIGGER worker_room_pause;
      DROP TRIGGER worker_revision;
      DROP TRIGGER chat_renderer_delete;
      DROP TRIGGER chat_renderer_replace;
      DROP TABLE chat_renderer_files;
      DROP TRIGGER installed_plugins_revision_insert;
      DROP TRIGGER installed_plugins_revision_replace;
      DROP TRIGGER installed_plugins_revision_enabled;
      ALTER TABLE installed_plugins DROP COLUMN frame_revision;
      DELETE FROM __drizzle_migrations WHERE created_at >= 1797743650934;
    `)
    raw.close()
    const upgraded = openDatabase(path)
    const rev = () => upgraded.installedPlugin("u", "main")!.frameRevision
    const initial = rev()
    expect(initial).toMatch(/^[0-9a-f]{32}$/)
    expect(upgraded.installedPlugin("u", "secondary")!.frameRevision).not.toBe(
      initial,
    )
    upgraded.setInstalledPluginLatest("u", "main", "2.0.0")
    upgraded.setInstalledPluginEnabled("u", "main", true)
    expect(rev()).toBe(initial)
    upgraded.updateInstalledPlugin("u", "main", {
      version: "1.0.0",
      manifest: '{"id":"main"}',
      readme: null,
    })
    const replacement = rev()
    expect(replacement).not.toBe(initial)
    upgraded.close()
    const reopened = openDatabase(path)
    expect(reopened.installedPlugin("u", "main")!.frameRevision).toBe(
      replacement,
    )
    reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
