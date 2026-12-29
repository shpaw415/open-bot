#!/usr/bin/env bun
// An offline job has no tab, browser session, URL or credential options.
export {}
function fail(status: string): never {
  console.error(JSON.stringify({ version: 1, engine: "blood", status }))
  process.exit(1)
}
const args = process.argv.slice(2)
if (args[0] === "--help") {
  console.log(
    "ob-blood --session ROOT screenshot|text|links|markdown [--viewport 1280x800] [--expect TEXT] < self-contained.html > output\nOffline draft only. No secrets. JSON receipt on stderr. Verify final previews in Chrome.",
  )
  process.exit(0)
}
const [flag, sessionId, operation, ...options] = args
if (
  flag !== "--session" ||
  !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId || "") ||
  !["screenshot", "text", "links", "markdown"].includes(operation)
)
  fail("usage")
const body: Record<string, unknown> = { sessionId, operation }
while (options.length) {
  const name = options.shift(),
    value = options.shift()
  if (!value) fail("usage")
  if (name === "--viewport" && /^\d{3,4}x\d{3,4}$/.test(value))
    [body.width, body.height] = value.split("x").map(Number)
  else if (name === "--expect") body.expect = value
  else fail("usage")
}
const chunks: Buffer[] = []
let bytes = 0
for await (const chunk of Bun.stdin.stream()) {
  bytes += chunk.byteLength
  if (bytes > 120000) fail("input_limit")
  chunks.push(Buffer.from(chunk))
}
body.html = Buffer.concat(chunks).toString("utf8")
const token = process.env.OPEN_BOT_LLM_TOKEN
if (!token) fail("unauthorized")
const base = process.env.OPEN_BOT_CONTROL_URL || "http://open-bot:8787"
try {
  const res = await fetch(base + "/api/blood", {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  })
  if (!res.ok)
    fail(
      res.status === 401 || res.status === 403 ? "denied" : "invalid_request",
    )
  const { data, ...receipt } = (await res.json()) as Record<string, unknown>
  if (receipt.engine !== "blood" || receipt.version !== 1) fail("unavailable")
  console.error(JSON.stringify(receipt))
  if (receipt.status !== "ok" || typeof data !== "string") process.exit(1)
  await Bun.write(Bun.stdout, Buffer.from(data, "base64"))
} catch {
  fail("transport")
}
