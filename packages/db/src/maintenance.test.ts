import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { join } from "node:path"
import { openDatabase } from "./index"
import { applyMigrations } from "./migrate"

test("recurring reads use covering predicates and recent titles require no sort", () => {
  const sql = new Database(":memory:")
  try {
    applyMigrations(sql, join(import.meta.dir, "../drizzle"))
    function plan(query: string) {
      return sql
        .query("EXPLAIN QUERY PLAN " + query)
        .all()
        .map((row) => (row as { detail: string }).detail)
        .join(" ")
    }
    for (const filter of [
      "state IN ('answered','sending')",
      "state='pending' AND expires_at>0",
    ]) {
      expect(
        plan(
          "SELECT * FROM agent_questions WHERE source='thread' AND " + filter,
        ),
      ).toContain("questions_delivery (source=? AND state=?")
    }
    expect(
      plan("SELECT DISTINCT user_id FROM installed_plugins WHERE enabled=1"),
    ).toContain("COVERING INDEX installed_plugins_enabled_user")
    const recent = plan(
      "SELECT * FROM thread_titles WHERE user_id='u' ORDER BY created_at DESC LIMIT 40",
    )
    expect(recent).toContain("titles_recent")
    expect(recent).not.toContain("TEMP B-TREE")
    expect(
      plan(
        "SELECT DISTINCT user_id FROM delegation_watches WHERE woken_at IS NULL AND pending=0",
      ),
    ).toContain("delegation_watches_recovery")
  } finally {
    sql.close()
  }
})

test("sweeps select only outstanding watches and enabled plugin owners", () => {
  const db = openDatabase(":memory:")
  try {
    for (const [i, userId] of ["owed", "owed", "done", "pending"].entries()) {
      db.createDelegationWatch({
        id: String(i),
        userId,
        kind: "persona",
        creatorSessionId: "creator",
        subjectSessionId: String(i),
        councilId: null,
        createdAt: 1,
        wokenAt: userId === "done" ? 2 : null,
        pending: userId === "pending",
      })
      db.createInstalledPlugin({
        id: String(i),
        userId,
        pluginId: "plugin-" + i,
        version: "1.0.0",
        manifest: "{}",
        readme: null,
        enabled: userId === "owed",
        createdAt: 1,
        updatedAt: 1,
      })
    }
    expect(db.delegationRecoveryUsers()).toEqual([{ userId: "owed" }])
    expect(db.enabledPluginUsers()).toEqual([{ userId: "owed" }])
  } finally {
    db.close()
  }
})
