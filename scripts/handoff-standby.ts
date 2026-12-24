// An explicit cold handoff. This command cannot release the startup hold,
// start services, or alter the original controller or node exports.
import { Database } from "bun:sqlite"
import { randomBytes } from "node:crypto"
import { lstatSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  fields,
  operatorFile,
  operatorInput,
} from "../apps/control/src/nodes/operator-files"
import type { Peer } from "../apps/control/src/nodes/ssh"
import { binding, destinationPin } from "./fence-controller"
import { canonical, check, identity } from "./offline-storage"
import { recoverFleet, requirePaused } from "./recover-fleet"
import { probe } from "./register-scaling-nodes"
import { machine, witnessPeer } from "./standby-ssh"
import { observation } from "./standby-witness"

type Receive = {
  action: "receive"
  issuedAt: number
  expiresAt: number
  target: string
  handoff: unknown
  witness: Peer
}

function hold(dir: string, pin: string) {
  const control = join(dir, "control")
  writeFileSync(join(control, ".standby-hold"), `${pin}\n`, {
    mode: 0o600,
    flag: "wx",
  })
  const database = join(control, "open-bot.sqlite")
  const db = new Database(database, { readwrite: true, create: false })
  try {
    // Never revive a browser session or unused message relay from backup.
    // Keep spent grants and historical receipts for incident review.
    db.transaction(() => {
      db.exec("DELETE FROM sessions")
      db.run(
        "UPDATE thread_relay_grants SET revoked_at=? WHERE revoked_at IS NULL",
        [Date.now()],
      )
      check(
        !db
          .query(
            "SELECT 1 FROM sessions UNION ALL SELECT 1 FROM thread_relay_grants WHERE revoked_at IS NULL LIMIT 1",
          )
          .get(),
      )
    }).immediate()
    check(db.query("PRAGMA quick_check").values()[0]?.[0] === "ok")
  } finally {
    db.close()
  }
  requirePaused(database)
  const marker = operatorInput(join(control, ".standby-hold"))
  check(marker.bytes.equals(Buffer.from(`${pin}\n`)))
  const staged = canonical(database)
  return () => {
    const file = canonical(database)
    check(
      marker.current() &&
        file.isFile() &&
        file.nlink === 1n &&
        identity(file) === identity(staged) &&
        file.size === staged.size &&
        file.ctimeNs === staged.ctimeNs,
    )
    for (const suffix of ["-journal", "-wal", "-shm"])
      check(!lstatSync(database + suffix, { throwIfNoEntry: false }))
  }
}

export async function handoffStandby(
  args: string[],
  exchange = probe,
  localId = machine,
) {
  check(
    process.platform === "linux" && (args.length === 7 || args.length === 8),
  )
  const [path, database, latest, archive, key, approval, record, ...external] =
    args
  const input = operatorFile(path)
  const plan = input.value as Receive
  fields(plan, [
    "action",
    "issuedAt",
    "expiresAt",
    "target",
    "handoff",
    "witness",
  ])
  const { action, issuedAt, expiresAt, target, handoff, witness } = plan
  const start = Date.now()
  const mono = performance.now()
  check(
    action === "receive" &&
      Number.isSafeInteger(issuedAt) &&
      Number.isSafeInteger(expiresAt) &&
      issuedAt <= start &&
      start - issuedAt <= 300000 &&
      expiresAt > start,
  )
  const { a, prefix } = binding(handoff, "bind")
  const pin = destinationPin(prefix, target)
  const peer = witnessPeer(path, witness)
  let last = start
  function current(reserveMs = 0) {
    peer.current()
    const now = Date.now()
    check(
      input.current() &&
        now >= last &&
        Math.max(now, start + performance.now() - mono) + reserveMs < expiresAt,
    )
    last = now
  }
  check(localId() === a.standby)
  current()
  const result = await recoverFleet(
    [
      "--reconcile",
      database,
      latest,
      archive,
      key,
      approval,
      record,
      target,
      ...external,
    ],
    {
      mode: "handoff",
      archiveSha256: a.archiveSha256,
      prepare(dir) {
        current()
        return hold(dir, pin)
      },
      async transfer(scanMs) {
        check(localId() === a.standby)
        // Reserve the SSH timeout and another pass over the final exports
        // before asking the witness to spend its one transfer.
        const timeout = 20000
        current(timeout + scanMs)
        const request = `ob-handoff-v1 ${pin} ${randomBytes(32).toString("hex")}`
        const signal = AbortSignal.timeout(timeout)
        const sent = performance.now()
        const wall = Date.now()
        const reply = await exchange(peer.options, request, signal)
        check(reply === `${observation(request, "transferred")}\n`)
        current()
        check(
          !signal.aborted &&
            performance.now() - sent < timeout &&
            last - wall < timeout,
        )
        // The durable transfer is complete. Publication still requires the
        // receive approval and immutable inputs throughout the final scan.
        return current
      },
    },
  )
  check(result.status === "held")
  return { ok: true, status: "held" } as const
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await handoffStandby(process.argv.slice(2))))
  } catch {
    console.log(JSON.stringify({ ok: false, status: "unavailable" }))
    process.exitCode = 2
  }
}
