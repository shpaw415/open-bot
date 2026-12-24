import type { Database } from "bun:sqlite"
import { randomToken, sha256 } from "../apps/control/src/passwords"
import {
  SERVICE_GENERATION_SETTING,
  SHARED_VIKING_ROOT_KEY_SETTING,
} from "../apps/control/src/runtime-keys"
import { check } from "./offline-storage"

// Bound memory even when the archive contains years of sandbox history.
// Finish each read before updating. None of these writes change rowids.
function* rows(
  db: Database,
  table: "desktops" | "sandbox_threads" | "installed_plugins",
) {
  const page = db
    .query<{ id: bigint }, [bigint]>(
      `SELECT rowid AS id FROM ${table} WHERE rowid>=? ORDER BY rowid LIMIT 256`,
    )
    .safeIntegers(true)
  let next = -(1n << 63n)
  while (next < 1n << 63n) {
    const batch = page.all(next)
    if (!batch.length) return
    for (const { id } of batch) yield id
    next = batch[batch.length - 1].id + 1n
  }
}

// Only inside the promoted copy's maintenance transaction. Never write
// credentials back into captured volumes or expose them in the receipt.
export function rotateStandbyAuthority(db: Database) {
  check(db.inTransaction)
  const now = Date.now()
  const desktop =
    db.query(`UPDATE desktops SET llm_token=?, opencode_password=?, viking_key=?
    WHERE rowid=?`)
  for (const id of rows(db, "desktops"))
    check(
      desktop.run(randomToken(), randomToken(), randomToken(), id).changes ===
        1,
    )

  // The managed root is separate from the external Team provider config.
  // Rotate even a retained managed key while external memory is selected.
  const generation = randomToken()
  const sharedRoot = randomToken()
  const setting = db.query("SELECT 1 FROM app_settings WHERE key=?")
  const retained = !!setting.get(SHARED_VIKING_ROOT_KEY_SETTING)
  check(
    db.run("UPDATE app_settings SET value=?, updated_at=? WHERE key=?", [
      sharedRoot,
      now,
      SHARED_VIKING_ROOT_KEY_SETTING,
    ]).changes === Number(retained),
  )
  check(
    db.run(
      `INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
      [SERVICE_GENERATION_SETTING, generation, now],
    ).changes === 1,
  )

  // Keep the sandbox/session association so a retired thread can never
  // fall through to the desktop. This performs no Docker cleanup.
  const retire = db.query(
    "UPDATE sandbox_threads SET state='destroyed',token_hash=? WHERE rowid=?",
  )
  for (const id of rows(db, "sandbox_threads"))
    check(retire.run(sha256(randomToken()), id).changes === 1)

  // A NULL secret means public access. Never clear an existing secret.
  // Existing Worker rows were already quarantined by pauseWorkerSnapshot.
  const pause =
    db.query(`UPDATE installed_plugins SET enabled=0,frame_revision=?,
    webhook_token=CASE WHEN webhook_token IS NULL THEN NULL ELSE ? END,updated_at=?
    WHERE rowid=?`)
  for (const id of rows(db, "installed_plugins"))
    check(
      pause.run(randomToken().slice(0, 32), randomToken(), now, id).changes ===
        1,
    )
  db.exec(`DELETE FROM app_settings WHERE key GLOB 'ai_grants:*' OR key GLOB 'plugin_services:*';
    DELETE FROM invites WHERE used_at IS NULL OR used_at=0;`)

  const saved = db.query("SELECT 1 FROM app_settings WHERE key=? AND value=?")
  check(saved.get(SERVICE_GENERATION_SETTING, generation))
  if (retained) check(saved.get(SHARED_VIKING_ROOT_KEY_SETTING, sharedRoot))
  requireRetiredAuthority(db)
}

export function requireRetiredAuthority(db: Database) {
  const generation = db
    .query<{ value: string }, [string]>(
      "SELECT value FROM app_settings WHERE key=?",
    )
    .get(SERVICE_GENERATION_SETTING)
  check(generation && /^[a-f0-9]{64}$/.test(generation.value))
  check(
    !db
      .query(`SELECT 1 FROM app_settings WHERE key GLOB 'ai_grants:*' OR key GLOB 'plugin_services:*'
    UNION ALL SELECT 1 FROM invites WHERE used_at IS NULL OR used_at=0
    UNION ALL SELECT 1 FROM installed_plugins WHERE enabled<>0
    UNION ALL SELECT 1 FROM sandbox_threads WHERE state<>'destroyed' LIMIT 1`)
      .get(),
  )
}
