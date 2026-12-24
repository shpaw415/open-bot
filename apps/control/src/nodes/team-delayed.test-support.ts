import { superviseTeam } from "./supervise-team"
import { teamEngine } from "./team-engine"

// A separate forced command for the two-member SSH fixture. Stall the
// first inspection after successful registration, then resume normally.
let checks = 0
await superviseTeam(process.argv[2], process.env.SSH_ORIGINAL_COMMAND ?? "", {
  ...teamEngine,
  running(id) {
    if (++checks === 3) Bun.sleepSync(3200)
    return teamEngine.running(id)
  },
})
process.exit(0)
