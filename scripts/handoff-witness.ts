// A separate forced command and key from the read-only drill witness.
// The local journal is consumed before replying, including on disconnect.
import { transitionOnce } from "./fence-controller"
import type { Transport } from "./nova-session"
import { check } from "./offline-storage"
import { observation } from "./standby-witness"

export async function transferReply(
  args: string[],
  request: string,
  send: Transport = fetch,
) {
  const match =
    /^ob-handoff-v2 ([a-f0-9]{64}) ([a-f0-9]{64}) [a-f0-9]{64}$/.exec(request)
  check(match)
  await transitionOnce(
    args,
    { action: "transfer", pin: match[1], tree: match[2] },
    send,
  )
  return observation(request, "transferred")
}

if (import.meta.main) {
  try {
    console.log(
      await transferReply(
        process.argv.slice(2),
        process.env.SSH_ORIGINAL_COMMAND ?? "",
      ),
    )
  } catch {
    process.exitCode = 2
  }
}
