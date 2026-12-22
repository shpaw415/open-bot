import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import journal from "../drizzle/meta/_journal.json"
import { applyMigrations } from "./migrate"
import { workerStore } from "./workers"

const digest = (data: string) => createHash("sha256").update(data).digest("hex")
const migrations = join(import.meta.dir, "../drizzle")
// The pilot SQL files moved intact. Replay them with their original timestamps,
// including the three releases newer than main's renderer migration.
const pilot = [
  1797805530081, 1797806234716, 1797811252488, 1797816101428, 1797817367672,
  1797818558836,
]
function schema(db: Database) {
  return db
    .query("SELECT type, name FROM sqlite_master ORDER BY type, name")
    .all()
}

test("the integration journal preserves main and links every snapshot", () => {
  const { entries } = journal
  expect(entries[47]).toMatchObject({
    tag: "0047_chat_renderer_files",
    when: 1797813892020,
  })
  let previous = ""
  for (const entry of entries.slice(46)) {
    const prefix = entry.tag.slice(0, 4)
    expect(Number(prefix)).toBe(entry.idx)
    expect(entry.when).toBeGreaterThan(entries[entry.idx - 1].when)
    const snapshot = JSON.parse(
      readFileSync(join(migrations, "meta", `${prefix}_snapshot.json`), "utf8"),
    )
    if (previous) expect(snapshot.prevId).toBe(previous)
    if (entry.idx >= 47)
      expect(snapshot.tables.chat_renderer_files).toBeDefined()
    previous = snapshot.id
  }
})

for (const version of ["main", 47, 48, 49, 50, 51, 52] as const) {
  test(`upgrade from ${version === "main" ? "main with renderers" : `Worker pilot 00${version}`} preserves content and pauses old authority once`, () => {
    const dir = mkdtempSync(join(tmpdir(), "worker-history-"))
    const db = new Database(join(dir, "upgrade.sqlite"))
    const fresh = new Database(":memory:")
    try {
      const entries = journal.entries.slice(0, 47)
      if (version === "main") entries.push(journal.entries[47])
      else {
        for (let i = 0; i <= version - 47; i++)
          entries.push({
            ...journal.entries[48 + i],
            idx: 47 + i,
            when: pilot[i],
          })
      }
      mkdirSync(join(dir, "meta"))
      writeFileSync(
        join(dir, "meta/_journal.json"),
        JSON.stringify({ entries }),
      )
      for (const { tag } of entries)
        symlinkSync(join(migrations, `${tag}.sql`), join(dir, `${tag}.sql`))
      applyMigrations(db, dir)
      db.exec(`
        INSERT INTO users (id,email,password_hash,role,created_at) VALUES ('u','u@invalid','-','admin',1);
        INSERT INTO installed_plugins (id,user_id,plugin_id,version,manifest,created_at,updated_at)
          VALUES ('ordinary','u','ordinary','1.0.0','{}',1,1);
      `)
      const plugin = db.query(
        "SELECT enabled, frame_revision FROM installed_plugins WHERE id=?",
      )
      const ordinary = plugin.get("ordinary")
      if (version === "main") {
        db.exec(
          "INSERT INTO chat_renderer_files VALUES ('ordinary','renderer.html','reviewed')",
        )
      } else {
        db.exec(`
          INSERT INTO installed_plugins (id,user_id,plugin_id,version,manifest,created_at,updated_at)
            VALUES ('w','u','w','1.0.0','{"worker":{"entry":"worker.ts"}}',1,1);
          INSERT INTO worker_bundles VALUES ('b','u','w','${digest("code")}','code','active',NULL,1),
            ('c','u','w','${digest("candidate")}','candidate','staged',NULL,2);
          INSERT INTO worker_deployments SELECT id,'b',frame_revision,'grant','endpoint' FROM installed_plugins WHERE id='w';
        `)
        if (version >= 48)
          db.exec(`
          INSERT INTO worker_ledgers VALUES ('w','u','orders');
          INSERT INTO worker_grants VALUES ('w','rev','other','rev','LEDGER','record','grant');
        `)
        if (version >= 49)
          db.exec(`
          INSERT INTO worker_rooms_v1 VALUES ('w','room','generation',4,1,'period','rev',0,1);
          INSERT INTO worker_room_log_v1 VALUES ('w','room',1,'u','period','event','fingerprint',4,1);
          INSERT INTO worker_room_alarms_v1 VALUES ('w','room','generation','delivery','u','rev','period','reset',10,0,'pending');
        `)
        if (version >= 50)
          db.exec(`
          INSERT INTO hosted_sites VALUES ('s','u','notes',1,'build',0,NULL);
          INSERT INTO site_builds VALUES ('build','s','notes','hash',1,2,0,1);
          INSERT INTO site_files VALUES ('build','index.html','digest',X'4142');
        `)
        if (version >= 52)
          db.exec("INSERT INTO site_notes VALUES ('s','[\"hello\"]')")
      }
      applyMigrations(db, migrations)
      expect(
        db.query("SELECT * FROM worker_bundles WHERE phase='staged'").get(),
      ).toBeNull()
      workerStore(db).recover()
      applyMigrations(fresh, migrations)
      expect(schema(db)).toEqual(schema(fresh))
      expect(plugin.get("ordinary")).toEqual(ordinary)
      if (version !== "main") {
        expect(plugin.get("w")).toMatchObject({ enabled: 0 })
        expect(db.query("SELECT payload FROM worker_bundles").all()).toEqual([
          { payload: "code" },
        ])
        expect(
          db
            .query("SELECT authority,endpoint_digest FROM worker_deployments")
            .get(),
        ).toEqual({ authority: null, endpoint_digest: null })
        expect(db.query("SELECT * FROM worker_grants").all()).toEqual([])
        if (version >= 48)
          expect(
            db.query("SELECT table_name FROM worker_ledgers").get(),
          ).toEqual({ table_name: "orders" })
        if (version >= 49) {
          expect(
            db.query("SELECT * FROM worker_room_usage_v1 ORDER BY scope").all(),
          ).toEqual([
            { scope: "global", entries: 1 },
            { scope: "i:w", entries: 1 },
          ])
          expect(
            db.query("SELECT count,period,alarms FROM worker_rooms_v1").get(),
          ).toEqual({ count: 4, period: null, alarms: 0 })
          expect(
            db.query("SELECT status FROM worker_room_alarms_v1").get(),
          ).toEqual({ status: "paused" })
          expect(
            db.query("SELECT event_id FROM worker_room_log_v1").get(),
          ).toEqual({ event_id: "event" })
        }
        if (version >= 50)
          expect(
            db.query("SELECT hex(bytes) AS data FROM site_files").get(),
          ).toEqual({ data: "4142" })
        if (version >= 52)
          expect(db.query("SELECT notes FROM site_notes").get()).toEqual({
            notes: '["hello"]',
          })
        db.exec(
          "INSERT INTO chat_renderer_files VALUES ('ordinary','renderer.html','reviewed')",
        )
      }
      const renderer = db.query("SELECT content FROM chat_renderer_files")
      expect(renderer.get()).toEqual({ content: "reviewed" })
      db.exec(
        "UPDATE installed_plugins SET version='2.0.0' WHERE id='ordinary'",
      )
      expect(renderer.get()).toBeNull()
      db.exec(`
        UPDATE installed_plugins SET enabled=1 WHERE id='w';
        UPDATE worker_deployments SET authority='renewed',
          revision=(SELECT frame_revision FROM installed_plugins WHERE id='w');
      `)
      const after = plugin.get("w")
      db.close()
      const reopened = new Database(join(dir, "upgrade.sqlite"))
      try {
        applyMigrations(reopened, migrations)
        workerStore(reopened).recover()
        expect(
          reopened
            .query(
              "SELECT enabled,frame_revision FROM installed_plugins WHERE id='w'",
            )
            .get(),
        ).toEqual(after)
        if (version !== "main")
          expect(
            reopened.query("SELECT authority FROM worker_deployments").get(),
          ).toEqual({ authority: "renewed" })
      } finally {
        reopened.close()
      }
    } finally {
      db.close()
      fresh.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
