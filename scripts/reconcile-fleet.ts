// Compare a trusted capture with independently mounted, fenced exports.
// No controller starts here. Matching files cannot prove physical isolation.
import { Database } from "bun:sqlite"
import { readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  operatorFile,
  parseOperatorJson,
} from "../apps/control/src/nodes/operator-files"
import { interruptedDispatch } from "../packages/db/src"
import type { Approval } from "./backup-fleet"
import { snapshotControl } from "./capture-control"
import { fleetSources } from "./capture-fleet"
import { transfer } from "./copy-desktop-storage"
import {
  canonical,
  check,
  identity,
  inspectVolume,
  privateDirectory,
  storageMounts,
} from "./offline-storage"

export function requireSettled(database: string) {
  const db = new Database(database, { readonly: true })
  try {
    // A completed dispatch can still have an asynchronous publication.
    // The thread queue tracks uncertain sends only in controller memory.
    const uncertain = db
      .query(`SELECT 1 FROM cron_jobs
      WHERE dispatch_id IS NOT NULL OR last_error = ?
      OR (claimed_due_at IS NOT NULL AND
        (typeof(claimed_due_at) <> 'integer' OR next_run_at <= claimed_due_at))
      UNION ALL SELECT 1 FROM cron_notices WHERE summary IS NULL
      UNION ALL SELECT 1 FROM thread_queue
      UNION ALL SELECT 1 FROM agent_questions WHERE state IN ('answered','sending')
      UNION ALL SELECT 1 FROM thread_deletions WHERE expires_at IS NULL
      LIMIT 1`)
      .get(interruptedDispatch)
    check(!uncertain)
    for (const { value } of db
      .query<{ value: string }, []>(
        "SELECT value FROM app_settings WHERE key GLOB 'companion_tasks:*'",
      )
      .iterate()) {
      const state = parseOperatorJson(Buffer.from(value)) as {
        tasks: { status: string }[]
      }
      check(
        Array.isArray(state.tasks) &&
          state.tasks.every((t) =>
            ["done", "failed", "cancelled"].includes(t.status),
          ),
      )
    }
  } finally {
    db.close()
  }
}

export function reconciliation(
  database: string,
  path: string,
  original: string,
  parent: string,
  inventory: Omit<Approval, "root">,
) {
  const input = operatorFile(path)
  const { root, ...latest } = input.value as Approval
  check(
    isDeepStrictEqual(latest, inventory) &&
      identity(canonical(path)) !== identity(canonical(original)),
  )
  const control = dirname(database)
  const roots = [root, control, parent, path]
  check(new Set(roots).size === roots.length)
  for (const dir of roots)
    check(dir !== "/" && roots.every((other) => !other.startsWith(`${dir}/`)))
  const exclude = [privateDirectory(parent), identity(canonical(original))]
  check(!exclude.includes(identity(canonical(control))))
  const mounts = storageMounts(roots)
  const before = fleetSources(database, path, exclude)
  requireSettled(database)

  function current() {
    check(
      isDeepStrictEqual(mounts, storageMounts(roots)) &&
        isDeepStrictEqual(before, fleetSources(database, path, exclude)) &&
        input.current(),
    )
  }
  async function compare(work: string, dir: string, checkpoint: string) {
    // Snapshot into separate scratch, never the restore tree. Include WAL
    // commits and all plugin databases, even if their row counts agree.
    check((await snapshotControl(before.control, work)) === checkpoint)
    const recovered = join(dir, "control")
    requireSettled(join(recovered, "open-bot.sqlite"))
    for (const name of before.control.media)
      transfer([`${join(control, name)}/`], join(recovered, name), true)
    for (const name of ["media-vault", "workspace-media"])
      check(
        readdirSync(recovered).includes(name) ===
          before.control.media.includes(name),
      )

    // Each volume root may itself be a mount. Verify each separately
    // with -x, including exact hardlink sets in both directions.
    const excluded = new Set(exclude)
    for (const { id } of inventory.nodes) {
      const node = join(root, id)
      for (const volume of readdirSync(node)) {
        const from = join(node, volume)
        const to = join(dir, "volumes", id, volume)
        check(
          isDeepStrictEqual(
            inspectVolume(from, excluded),
            inspectVolume(to, excluded),
          ),
        )
        transfer([`${from}/`], to, true)
      }
    }
  }
  return { current, compare }
}
