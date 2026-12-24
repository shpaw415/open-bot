import type { Db } from "@open-bot/db"
import { type ProjectHost, teamDesktopCurrent } from "../team-desktop-placement"
import { leaseLine, leaseStopped } from "./node-lease"
import { unavailable } from "./protocol"
import { type Peer, sshOptions } from "./ssh"
import { teamFiles } from "./team-files"
import {
  type TeamGrant,
  teamCommand,
  teamDigest,
  teamMembers,
} from "./team-grant"
import { type MemoryApproval, teamNotes } from "./team-memory"

type Approval = {
  memory?: MemoryApproval
  peer: Peer
  digest: string
  // Return the current independently verified inventory, or null on withdrawal.
  inventory: () => readonly ProjectHost[] | null
}

// Withdraw dashboard access even if the peer stops mid-frame. Allow one
// additional renewal interval to request a clean stop from a late peer.
export async function teamFileRenewal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
  lifetime: AbortController,
) {
  const remaining = Math.max(0, deadline - performance.now())
  const retire = setTimeout(() => lifetime.abort(), Math.ceil(remaining))
  const disconnect = setTimeout(
    () => void reader.cancel().catch(() => {}),
    Math.ceil(remaining) + 3000,
  )
  try {
    return await leaseLine(reader, 11000)
  } finally {
    clearTimeout(retire)
    clearTimeout(disconnect)
  }
}

// An isolated exercise. Only one controller owns the reservation. No
// automatic retry, reattachment, deletion or fallback to local Docker.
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
  if (grant.projectFiles && !memory) throw unavailable()
  const files = grant.projectFiles && teamFiles(grant.projectFiles, live)
  const notes =
    memory &&
    teamNotes(
      db,
      row,
      memory,
      () => running && authorized() && performance.now() < renewedUntil,
      live,
      files,
    )
  const child = Bun.spawn(
    ["/usr/bin/ssh", ...sshOptions(approval.peer), teamCommand(grant)],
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
      const line =
        files && running
          ? await teamFileRenewal(reader, renewedUntil, lifetime)
          : await leaseLine(reader)
      const match =
        /^(start|running) ([a-f0-9-]{36})(?: ([A-Za-z0-9+/]+=*))?$/.exec(line)
      if (match?.[3] && (!files || !running)) throw unavailable()
      if (!match || match[1] !== (started < count ? "start" : "running"))
        throw unavailable()
      const renewed = performance.now() + 3000
      const allow =
        !live.aborted &&
        authorized() &&
        performance.now() < renewed &&
        (!files || !running || performance.now() < renewedUntil)
      const first = allow && started === count && !running
      if (first) {
        store.started(node, generation)
        running = true
      }
      if (!allow) {
        lifetime.abort()
        store.stop(node, generation)
      } else if (started < count) started++
      const request =
        allow && running && files ? ` ${files.exchange(match[3])}` : ""
      await child.stdin.write(
        `${allow ? "allow" : "stop"} ${match[2]}${request}\n`,
      )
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
