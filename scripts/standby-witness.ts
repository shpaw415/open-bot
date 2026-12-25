// Forced SSH command on the independent witness. Never interpret request
// text as arguments or offer a mutating operation to the standby.
import { createHash } from "node:crypto"
import { operatorFile } from "../apps/control/src/nodes/operator-files"
import { binding, fenceController } from "./fence-controller"
import type { Transport } from "./nova-session"
import { check } from "./offline-storage"

export function observation(request: string, prefix: string) {
  return createHash("sha256")
    .update(request)
    .update("\n")
    .update(prefix)
    .digest("hex")
}

export async function witnessReply(
  args: string[],
  request: string,
  send: Transport = fetch,
) {
  check(args.length === 3 && /^ob-standby-v1 [a-f0-9]{64}$/.test(request))
  const approval = operatorFile(args[1])
  const { prefix } = binding(approval.value, "check")
  const result = await fenceController(["--check", ...args], send)
  check(result.state === "stopped-and-locked" && approval.current())
  return observation(request, prefix)
}

if (import.meta.main) {
  try {
    console.log(
      await witnessReply(
        process.argv.slice(2),
        process.env.SSH_ORIGINAL_COMMAND ?? "",
      ),
    )
  } catch {
    process.exitCode = 2
  }
}
