import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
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

    // Check the SQL Drizzle actually emits so filtering in JS cannot
    // accidentally restore full history reads.
    const db = openDatabase(":memory:")
    const prepared = spyOn(Database.prototype, "prepare")
    try {
      db.postJobsForTarget("a", "t")
      db.liveSandboxes("a")
      db.liveSandboxes()
      const [post, scoped, sweep] = prepared.mock.calls.map(([query]) => query)
      expect(plan(post)).toContain(
        "cron_user_target (user_id=? AND target_session_id=?)",
      )
      expect(plan(scoped)).toContain(
        "sandbox_threads_user (user_id=? AND state=?)",
      )
      expect(plan(sweep)).toContain("COVERING INDEX sandbox_threads_user")
      expect(plan(sweep)).toContain("INTEGER PRIMARY KEY (rowid=?)")
    } finally {
      prepared.mockRestore()
      db.close()
    }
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

test("the sandbox sweep keeps only live states and an explicit scope never widens", () => {
  const db = openDatabase(":memory:")
  try {
    for (const [userId, state] of [
      ["b", "starting"],
      ["a", "destroyed"],
      ["a", "running"],
      ["b", "error"],
      ["a", "starting"],
    ] as const) {
      const id = `${userId}-${state}`
      db.createSandboxThread({
        id,
        userId,
        state,
        sessionId: state === "starting" ? null : id,
        profileId: null,
        profile: "{}",
        container: id,
        network: id,
        tokenHash: id,
        createdAt: 1,
        expiresAt: 2, // Expired live rows still need cleanup by the sweep.
        lastActiveAt: 1,
      })
    }
    expect(db.liveSandboxes().map((row) => row.id)).toEqual([
      "b-starting",
      "a-running",
      "a-starting",
    ])
    expect(db.liveSandboxes("a").map((row) => row.id)).toEqual([
      "a-running",
      "a-starting",
    ])
    expect(db.liveSandboxes("b").map((row) => row.id)).toEqual(["b-starting"])
    expect(db.liveSandboxes("")).toEqual([])
    expect(db.liveSandboxes("unknown")).toEqual([])
  } finally {
    db.close()
  }
})
