import { Database } from "bun:sqlite"
import { randomBytes } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { placementStore } from "../packages/db/src/placement"
import { scalingJournal } from "../packages/db/src/scaling"
import { manualTargets, probe } from "./register-scaling-nodes"
import { rolloutPair } from "./roll-scaling-node"

export async function updateFleet(args: string[], exchange = probe) {
  const [action, plan, inventory, path] = args
  if (
    args.length !== 4 ||
    !["stage", "next", "rollback"].includes(action) ||
    process.platform !== "linux" ||
    realpathSync(path) !== path
  )
    throw unavailable()
  const original = lstatSync(path, { bigint: true })
  if (!original.isFile() || original.nlink !== 1n) throw unavailable()
  const lease = lockSidecar(`${path}.rollout.lock`)
  try {
    const back = action === "rollback"
    const fleet = manualTargets(plan, inventory, back ? "rollback" : "update")
    if (fleet.targets.length < 2) throw unavailable()
    const db = new Database(path, { readwrite: true, create: false })
    try {
      const journal = scalingJournal(db)
      const placements = placementStore(db)
      const latest = journal.latest()
      if (latest && latest.phase !== "removed") throw unavailable()
      const signal = AbortSignal.timeout(90000)
      const nonce = randomBytes(32).toString("hex")
      const roles = new Map<string, string>()
      const targets = fleet.targets.map(({ grant, candidate, options }) => {
        if (!candidate) throw unavailable()
        return {
          grant,
          options,
          pair: rolloutPair(grant, candidate, roles),
          changed: grant.digest !== candidate.digest,
        }
      })
      const current = () => {
        const stat = lstatSync(path, { bigint: true })
        if (
          signal.aborted ||
          stat.dev !== original.dev ||
          stat.ino !== original.ino ||
          stat.nlink !== 1n ||
          !fleet.current()
        )
          throw unavailable()
      }

      // The committed drain is the recovery hold. Never reopen a drain
      // inherited from another invocation, even after a lost SSH response.
      function baseline(drained?: string) {
        const nodes = journal.manual()
        if (
          !isDeepStrictEqual(latest, journal.latest()) ||
          nodes.length !== targets.length
        )
          throw unavailable()
        for (const {
          grant: { id, region, capacity },
        } of targets) {
          const row = nodes.find((node) => node.id === id)
          if (
            !isDeepStrictEqual(row, {
              id,
              region,
              ...capacity,
              draining: id === drained,
            })
          )
            throw unavailable()
        }
      }
      current()
      journal.atomic(() => baseline())
      const hosts = new Set<string>()
      const daemons = new Set<string>()
      async function stage(target: (typeof targets)[number]) {
        const prefix = [
          "ob-roll-v1",
          back ? "fallback" : "stage",
          target.pair,
          nonce,
        ].join(" ")
        const result = await exchange(target.options, prefix, signal)
        const match =
          /^ (previous|candidate) ([a-f0-9]{64}) ([a-f0-9]{64})\n$/.exec(
            result.slice(prefix.length),
          )
        if (
          !result.startsWith(prefix) ||
          !match ||
          hosts.has(match[2]) ||
          daemons.has(match[3])
        )
          throw unavailable()
        hosts.add(match[2])
        daemons.add(match[3])
        return {
          ...target,
          selected: match[1],
          identity: `${match[2]} ${match[3]}`,
        }
      }
      const staged: Awaited<ReturnType<typeof stage>>[] = []
      for (let i = 0; i < targets.length; i += 4) {
        current()
        const batch = await Promise.allSettled(
          targets.slice(i, i + 4).map(stage),
        )
        for (const reply of batch) {
          if (reply.status !== "fulfilled") throw unavailable()
          staged.push(reply.value)
        }
      }
      current()
      const desired = back ? "previous" : "candidate"
      if (back) staged.reverse()
      const pending = staged.filter((t) => t.changed && t.selected !== desired)
      const selected = pending[0]
      if (action === "stage" || !selected) {
        journal.atomic(() => baseline())
        return { checked: staged.length, remaining: pending.length, changed: 0 }
      }

      const node = selected.grant.id
      function drain(enable: boolean) {
        current()
        journal.atomic(() => {
          baseline(enable ? undefined : node)
          if (journal.held(node) || signal.aborted) throw unavailable()
          placements.drain(node, enable)
        })
      }
      drain(true)
      current()
      const prefix = ["ob-roll-v1", action, selected.pair, nonce].join(" ")
      const response = await exchange(
        selected.options,
        `${prefix} ${selected.identity}`,
        signal,
      )
      if (response !== `${[prefix, desired, selected.identity].join(" ")}\n`)
        throw unavailable()
      drain(false)
      return {
        checked: staged.length,
        remaining: pending.length - 1,
        changed: 1,
        node,
      }
    } finally {
      db.close()
    }
  } finally {
    lease.release()
  }
}
