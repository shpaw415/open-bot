import { parseCommand, unavailable } from "./protocol"
import { supervise, verifyRunning } from "./supervisor"

// Disposable SSH fixture only. Exercise the normal grant, lock, container
// and reply checks with a synthetic second identity on a single test host.
if (import.meta.main) {
  try {
    const request = process.env.SSH_ORIGINAL_COMMAND ?? ""
    if (!parseCommand(request).hostNonce) throw unavailable()
    process.stdout.write(
      supervise(process.argv[2], request, {
        running(id) {
          verifyRunning(id)
          return true
        },
        change() {
          throw unavailable()
        },
        identity: () => ({
          machine: "1".repeat(32),
          boot: "11111111-1111-4111-8111-111111111111",
          daemon: "aaaabbbb-cccc-dddd-eeee-000000000000",
        }),
      }),
    )
  } catch {
    process.exitCode = 1
  }
}
