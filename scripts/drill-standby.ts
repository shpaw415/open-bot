// Disposable cold-standby drill. Only the independent witness is reachable.
// No service startup, node connection, promotion or public traffic here.
import { randomBytes, randomUUID } from "node:crypto"
import { constants, copyFileSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fields, operatorFile } from "../apps/control/src/nodes/operator-files"
import type { Peer } from "../apps/control/src/nodes/ssh"
import { workerLease } from "../apps/control/src/workers/lease"
import { openDatabase } from "../packages/db/src"
import { inspectFleetBackup } from "../packages/db/src/fleet-inventory"
import { binding } from "./fence-controller"
import { check, privateDirectory } from "./offline-storage"
import { recoverFleet, requirePaused } from "./recover-fleet"
import { probe } from "./register-scaling-nodes"
import { machine, witnessPeer } from "./standby-ssh"
import { observation } from "./standby-witness"

type Plan = {
  action: "drill"
  handoff: unknown
  witness: Peer
  protectedThrough: number
  interruptedAt: number
  expiresAt: number
  maxRecoveryMs: number
  maxDataLossMs: number
}

function policy(path: string, start: number) {
  const file = operatorFile(path)
  const plan = file.value as Plan
  fields(plan, [
    "action",
    "handoff",
    "witness",
    "protectedThrough",
    "interruptedAt",
    "expiresAt",
    "maxRecoveryMs",
    "maxDataLossMs",
  ])
  const {
    action,
    handoff,
    witness,
    protectedThrough,
    interruptedAt,
    expiresAt,
    maxRecoveryMs,
    maxDataLossMs,
  } = plan
  check(
    action === "drill" &&
      [
        protectedThrough,
        interruptedAt,
        expiresAt,
        maxRecoveryMs,
        maxDataLossMs,
      ].every(Number.isSafeInteger) &&
      protectedThrough > 0 &&
      protectedThrough <= interruptedAt &&
      interruptedAt <= start &&
      expiresAt > start &&
      maxRecoveryMs >= 0 &&
      maxDataLossMs >= 0,
  )
  // The original binding supplies identity only. The witness checks a fresh
  // independent approval and the sealed journal for each challenge.
  const { a, prefix } = binding(handoff, "bind")
  const peer = witnessPeer(path, witness)
  return {
    plan,
    a,
    prefix,
    options: peer.options,
    current: () => {
      check(file.current())
      peer.current()
    },
  }
}

// Exercise the actual controller lease and SQLite initialization on a
// separate copy. The recovered control tree never becomes the writer.
function exerciseDatabase(work: string, dir: string) {
  const candidate = join(work, "candidate")
  mkdirSync(candidate, { mode: 0o700 })
  const path = join(candidate, "open-bot.sqlite")
  copyFileSync(
    join(dir, "control/open-bot.sqlite"),
    path,
    constants.COPYFILE_EXCL,
  )
  const marker = randomUUID()
  const key = `standby-drill:${marker}`
  for (const first of [true, false]) {
    const lease = workerLease(candidate, false)
    check(lease)
    try {
      const db = openDatabase(path)
      try {
        if (first) {
          check(db.getSetting(key) === null)
          db.setSetting(key, marker)
        }
        check(db.getSetting(key) === marker)
        check(
          inspectFleetBackup(
            path,
            (rows) =>
              rows.nodes.length > 0 && rows.nodes.every((n) => n.draining),
          ),
        )
        requirePaused(path)
        // Only the dedicated lock conflict status proves exclusion. A
        // broken binary, timeout or filesystem error must fail the drill.
        const contender = Bun.spawnSync(
          [
            "/usr/bin/flock",
            "-n",
            "-E",
            "75",
            join(candidate, ".worker-instance.lock"),
            "/usr/bin/true",
          ],
          {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            timeout: 2000,
          },
        )
        check(contender.exitCode === 75)
      } finally {
        db.close()
      }
    } finally {
      lease.release()
    }
  }
}

export async function drillStandby(
  args: string[],
  exchange = probe,
  localId = machine,
) {
  check(
    process.platform === "linux" && (args.length === 8 || args.length === 9),
  )
  const [
    path,
    scratch,
    database,
    latest,
    archive,
    key,
    approval,
    record,
    ...external
  ] = args
  const start = Date.now()
  const mono = performance.now()
  const { plan, a, prefix, options, current } = policy(path, start)
  const root = privateDirectory(scratch)
  check(readdirSync(scratch).length === 0)
  let last = start
  function elapsed() {
    current()
    check(privateDirectory(scratch) === root)
    const now = Date.now()
    const duration = Math.ceil(performance.now() - mono)
    check(
      now >= last &&
        duration >= 0 &&
        Math.max(now, start + duration) < plan.expiresAt,
    )
    last = now
    return Math.max(now - start, duration)
  }
  async function observe() {
    check(localId() === a.standby)
    elapsed()
    const request = `ob-standby-v1 ${randomBytes(32).toString("hex")}`
    const signal = AbortSignal.timeout(20000)
    const sent = performance.now()
    const wall = Date.now()
    const reply = await exchange(options, request, signal)
    check(
      !signal.aborted &&
        performance.now() - sent < 20000 &&
        Date.now() - wall < 20000 &&
        reply === `${observation(request, prefix)}\n`,
    )
    elapsed()
  }
  await observe()
  const result = await recoverFleet(
    [
      "--reconcile",
      database,
      latest,
      archive,
      key,
      approval,
      record,
      scratch,
      ...external,
    ],
    {
      mode: "drill",
      archiveSha256: a.archiveSha256,
      async run(work, dir, createdAt) {
        check(plan.protectedThrough <= createdAt && createdAt <= start)
        await observe()
        exerciseDatabase(work, dir)
        await observe()
      },
    },
  )
  check(result.status === "rehearsed" && readdirSync(scratch).length === 0)
  const recoveryMs = start - plan.interruptedAt + elapsed()
  const potentialLossMs = plan.interruptedAt - plan.protectedThrough
  const recoveryMet = recoveryMs <= plan.maxRecoveryMs
  const dataLossMet = potentialLossMs <= plan.maxDataLossMs
  return {
    ok: recoveryMet && dataLossMet,
    status: "rehearsed",
    recoveryMs,
    potentialLossMs,
    recoveryMet,
    dataLossMet,
  }
}

if (import.meta.main) {
  try {
    const result = await drillStandby(process.argv.slice(2))
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 3
  } catch {
    console.log(JSON.stringify({ ok: false, status: "unavailable" }))
    process.exitCode = 2
  }
}
