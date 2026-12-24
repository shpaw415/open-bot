import { join } from "node:path"
import { runNodeLease } from "./node-lease"
import { operatorFile } from "./operator-files"
import { unavailable } from "./protocol"
import { teamEngine } from "./team-engine"
import { readTeamFile } from "./team-file-reader"
import {
  type TeamGrant,
  teamCommand,
  teamDigest,
  teamMembers,
} from "./team-grant"

export async function superviseTeam(
  directory: string,
  request: string,
  engine = teamEngine,
) {
  const file = operatorFile(join(directory, "team.json"))
  const grant = file.value as TeamGrant
  const digest = teamDigest(grant)
  if (request !== teamCommand(grant)) throw unavailable()
  const members = teamMembers(grant)
  await runNodeLease(
    directory,
    "team",
    digest,
    grant.expiresAt,
    file.current,
    (ask) => {
      let reply: string | undefined
      return runTeamGroup([...members.keys()], engine, async (phase) => {
        if (phase !== "running" || !grant.projectFiles) return ask(phase)
        let index = "-"
        if (
          !(await ask(
            phase,
            (value) => {
              index = value
            },
            reply,
          ))
        )
          return false
        reply = index === "-" ? undefined : readTeamFile(grant, index)
        return true
      })
    },
    () => engine.verify(members),
  )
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
