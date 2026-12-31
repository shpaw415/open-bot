#!/usr/bin/env bun
// The private delivery key lives for exactly one invocation. Do not retry
// a dropped connection. The owner may already have spent the approval.
import {
  encode,
  rsa,
  siteOrigin,
  unpack,
  waitMs,
} from "../apps/control/src/password-manager/protocol"

const usage = `ob-password request --session SESSION --origin https://example.com
Wait up to four minutes for the dashboard owner to unlock Passwords and
approve one account. Set the calling tool timeout to at least 270 seconds.
Success writes one JSON username/password pair to stdout. Route it directly
to the authorized consumer. Tool history may retain the output.
Never request master passwords, codes or keys. Do not retry. Use VNC for
verification or if credentials cannot be used safely.`

async function main(args: string[]) {
  if (args.length === 1 && ["-h", "--help"].includes(args[0]!)) {
    console.log(usage)
    return 0
  }
  const [command, sessionFlag, sessionId, siteFlag, site] = args
  const origin = siteOrigin(site)
  if (
    args.length !== 5 ||
    command !== "request" ||
    sessionFlag !== "--session" ||
    !sessionId ||
    !/^ses_[a-zA-Z0-9_-]{1,128}$/.test(sessionId) ||
    siteFlag !== "--origin" ||
    !origin
  ) {
    console.error(usage)
    return 2
  }
  const token = process.env.OPEN_BOT_LLM_TOKEN
  if (
    !token ||
    (process.env.OPEN_BOT_SESSION_ID &&
      process.env.OPEN_BOT_SESSION_ID !== sessionId)
  )
    throw new Error()
  const server = new URL(
    process.env.OPEN_BOT_CONTROL_URL || "http://open-bot:8787",
  )
  if (
    server.username ||
    server.password ||
    !["http:", "https:"].includes(server.protocol)
  )
    throw new Error()
  const keys = await crypto.subtle.generateKey(
    { ...rsa, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) },
    false,
    ["encrypt", "decrypt"],
  )
  const recipient = encode(
    await crypto.subtle.exportKey("spki", keys.publicKey),
  )
  const response = await fetch(new URL("/api/passwords/request", server), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(waitMs + 15000),
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ sessionId, origin, recipient }),
  })
  if (!response.ok) {
    const reason =
      response.status === 410
        ? "Cancelled or expired."
        : response.status === 409
          ? "Request unavailable or already pending."
          : "Request refused."
    console.error("ob-password: " + reason + " Do not retry.")
    return 1
  }
  const result = await response.json()
  if (typeof result.id !== "string") throw new Error()
  const pair = await unpack(
    keys.privateKey,
    { id: result.id, sessionId, origin, recipient, expiresAt: 0 },
    result,
  )
  process.stdout.write(JSON.stringify(pair) + "\n")
  return 0
}
if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch {
    console.error("ob-password: Unable to confirm delivery. Do not retry.")
    process.exitCode = 1
  }
}
