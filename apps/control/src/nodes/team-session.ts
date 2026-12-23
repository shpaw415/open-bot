import type { Db } from "@open-bot/db"
import { type ProjectHost, teamDesktopCurrent } from "../team-desktop-placement"
import { leaseLine, leaseStopped } from "./node-lease"
import { unavailable } from "./protocol"
import { type Peer, sshOptions } from "./ssh"
import { type TeamGrant, teamDigest, teamMembers } from "./team-grant"
import { type MemoryApproval, teamNotes } from "./team-memory"

type Approval = {
  memory?: MemoryApproval
  peer: Peer
  digest: string
  // Return the current independently verified inventory, or null on withdrawal.
  inventory: () => readonly ProjectHost[] | null
}

// An isolated exercise. Only one controller owns the reservation. No user
// ingress, automatic retry, reattachment, deletion or fallback to local Docker.
export async function runTeamDesktop(
  db: Db,
  input: TeamGrant,
  approval: Approval,
  signal: AbortSignal,
) {
  const grant = structuredClone(input)
  const { assignment: row, expiresAt } = grant
  const digest = teamDigest(grant)
  const count = teamMembers(grant).size
  const { node, generation } = row
  const store = db.placement
  let running = false
  function authorized() {
    try {
      const hosts = approval.inventory()
      if (
        !hosts ||
        signal.aborted ||
        approval.digest !== digest ||
        expiresAt <= Date.now() ||
        expiresAt > Date.now() + 120000
      )
        return false
      const current = teamDesktopCurrent(
        db,
        running ? { ...row, observed: "running" } : row,
        hosts,
      )
      return current && Date.now() < expiresAt && !signal.aborted
    } catch {
      return false
    }
  }
  if (!authorized()) throw unavailable()
  const lifetime = new AbortController()
  const live = AbortSignal.any([signal, lifetime.signal])
  let renewedUntil = 0
  const memory = approval.memory
  const notes =
    memory &&
    teamNotes(
      db,
      row,
      memory,
      () => running && authorized() && performance.now() < renewedUntil,
      live,
    )
  const child = Bun.spawn(
    ["/usr/bin/ssh", ...sshOptions(approval.peer), `ob-team-v1 ${digest}`],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 165000,
      killSignal: "SIGKILL",
    },
  )
  void child.exited.then(() => lifetime.abort())
  let started = 0
  try {
    const reader = child.stdout.getReader()
    for (;;) {
      const line = await leaseLine(reader)
      const match = /^(start|running) ([a-f0-9-]{36})$/.exec(line)
      if (!match || match[1] !== (started < count ? "start" : "running"))
        throw unavailable()
      const renewed = performance.now() + 3000
      const allow = !live.aborted && authorized() && performance.now() < renewed
      const first = allow && started === count && !running
      if (first) {
        store.started(node, generation)
        running = true
      }
      if (!allow) {
        lifetime.abort()
        store.stop(node, generation)
      } else if (started < count) started++
      await child.stdin.write(`${allow ? "allow" : "stop"} ${match[2]}\n`)
      await child.stdin.flush()
      if (allow && running) renewedUntil = renewed
      if (first && notes) {
        // Registration may use the handle asynchronously. Never block the
        // renewal loop. Failure revokes the handle and requests a clean stop.
        void Promise.resolve()
          .then(() => memory.ready(notes))
          .catch(() => lifetime.abort())
      }
      if (!allow) {
        await leaseStopped(reader, match[2])
        if ((await child.exited) !== 0) throw unavailable()
        store.stopped(node, generation)
        return { wasRunning: running }
      }
    }
  } catch {
    lifetime.abort()
    try {
      child.kill("SIGKILL")
      await child.exited
    } finally {
      if (started) store.stop(node, generation)
    }
    throw unavailable()
  }
}
