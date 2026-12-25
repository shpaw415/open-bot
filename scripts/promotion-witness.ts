// Separate forced command for the one-time maintenance promotion.
// The local journal is consumed before replying, including on disconnect.
import { transitionOnce } from "./fence-controller"
import type { Transport } from "./nova-session"
import { check } from "./offline-storage"
import { observation } from "./standby-witness"

export async function promotionReply(
  args: string[],
  request: string,
  send: Transport = fetch,
) {
  const match =
    /^ob-promote-v2 ([a-f0-9]{64}) ([a-f0-9]{64}) [a-f0-9]{64}$/.exec(request)
  check(match)
  await transitionOnce(
    args,
    { action: "promote-and-rotate", pin: match[1], tree: match[2] },
    send,
  )
  return observation(request, "maintenance")
}

if (import.meta.main) {
  try {
    console.log(
      await promotionReply(
        process.argv.slice(2),
        process.env.SSH_ORIGINAL_COMMAND ?? "",
      ),
    )
  } catch {
    process.exitCode = 2
  }
}
