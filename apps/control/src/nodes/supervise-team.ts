import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { lockSidecar } from "../workers/lease"
import { operatorFile } from "./operator-files"
import { unavailable } from "./protocol"
import { teamEngine } from "./team-engine"
import { type TeamGrant, teamDigest, teamLine, teamMembers } from "./team-grant"

// The forced command owns the lease. Loss of the controller cannot extend
// access. Even an incomplete launch consumes this grant permanently.
export async function superviseTeam(
  directory: string,
  request: string,
  engine = teamEngine,
) {
  const file = operatorFile(join(directory, "team.json"))
  const grant = file.value as TeamGrant
  const digest = teamDigest(grant)
  if (request !== `ob-team-v1 ${digest}`) throw unavailable()
  const members = teamMembers(grant)
  const lease = lockSidecar(join(directory, "team.lock"))
  try {
    const remaining = grant.expiresAt - Date.now()
    if (
      remaining <= 0 ||
      remaining > 120000 ||
      !process.getuid ||
      lease.stat.uid !== BigInt(process.getuid()) ||
      (lease.stat.mode & 0o7777n) !== 0o600n ||
      lease.stat.size !== 64n ||
      readFileSync(lease.fd, "utf8") !== digest
    )
      throw unavailable()
    const deadline = performance.now() + remaining
    engine.verify(members)
    if (writeSync(lease.fd, "X") !== 1) throw unavailable()
    fsyncSync(lease.fd)
    const fd = openSync(directory, "r")
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }

    const reader = Bun.stdin.stream().getReader()
    let interrupted = false
    const interrupt = () => {
      interrupted = true
    }
    for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const)
      process.on(signal, interrupt)
    function current() {
      return (
        !interrupted &&
        Date.now() < grant.expiresAt &&
        performance.now() < deadline &&
        file.current()
      )
    }
    let stopNonce: string | undefined
    async function ask(phase: "start" | "running") {
      if (!current()) throw unavailable()
      const nonce = crypto.randomUUID()
      const limit = Math.min(3000, deadline - performance.now())
      const until = performance.now() + limit
      const text = `${phase} ${nonce}\n`
      if (writeSync(1, text) !== text.length) throw unavailable()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const reply = await Promise.race([
          teamLine(reader),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(unavailable()), limit)
          }),
        ])
        if (reply === `stop ${nonce}`) {
          stopNonce = nonce
          return false
        }
        if (
          reply !== `allow ${nonce}` ||
          !current() ||
          performance.now() >= until
        )
          throw unavailable()
        return true
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      await runTeamGroup([...members.keys()], engine, ask)
    } finally {
      for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const)
        process.off(signal, interrupt)
    }
    if (!stopNonce) throw unavailable()
    const receipt = `stopped ${stopNonce}\n`
    if (writeSync(1, receipt) !== receipt.length) throw unavailable()
  } finally {
    lease.release()
  }
}

// A timed-out start may already have succeeded. Always attempt retirement
// of that member as well, and report success only if all stops are confirmed.
export async function runTeamGroup(
  ids: string[],
  engine: Pick<typeof teamEngine, "start" | "running" | "stop">,
  ask: (phase: "start" | "running") => Promise<boolean>,
) {
  const attempted: string[] = []
  async function run() {
    for (const id of ids) {
      if (!(await ask("start"))) return
      attempted.push(id)
      engine.start(id)
    }
    for (;;) {
      for (const id of ids) if (!engine.running(id)) throw unavailable()
      if (!(await ask("running"))) return
      await Bun.sleep(500)
    }
  }
  let failed = false
  try {
    await run()
  } catch {
    failed = true
  }
  for (const id of attempted.reverse()) {
    try {
      engine.stop(id)
    } catch {
      failed = true
    }
  }
  if (failed) throw unavailable()
}

if (import.meta.main) {
  try {
    await superviseTeam(process.argv[2], process.env.SSH_ORIGINAL_COMMAND ?? "")
    process.exit(0)
  } catch {
    process.exit(1)
  }
}
