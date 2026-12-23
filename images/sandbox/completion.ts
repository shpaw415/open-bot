// One approved non-streaming request. The only data sent out of the
// container is a fixed request marker. Control already holds the prompt.
import { createHash } from "node:crypto"
import { writeSync } from "node:fs"

const config = await Bun.file(
  "/home/sandbox/.config/opencode/opencode.json",
).json()
const { apiKey } = config.provider["open-bot-sandbox"].options
const digest = process.argv[2]
if (!/^[a-f0-9]{64}$/.test(apiKey) || !/^[a-f0-9]{64}$/.test(digest))
  process.exit(1)
let claimed = false
const denied = () => new Response(null, { status: 403 })
Bun.serve({
  hostname: "127.0.0.1",
  port: 4097,
  maxRequestBodySize: 16384,
  idleTimeout: 30,
  async fetch(req) {
    if (
      claimed ||
      req.method !== "POST" ||
      new URL(req.url).pathname !== "/v1/chat/completions" ||
      new URL(req.url).search ||
      req.headers.get("authorization") !== `Bearer ${apiKey}` ||
      req.headers.get("content-type") !== "application/json"
    )
      return denied()
    const bytes = await req.arrayBuffer()
    if (
      claimed ||
      req.signal.aborted ||
      createHash("sha256").update(new Uint8Array(bytes)).digest("hex") !==
        digest
    )
      return denied()
    claimed = true
    writeSync(1, "request\n")
    const result = await Bun.stdin.text()
    if (!result) return denied()
    const content = Buffer.from(result, "base64").toString("utf8")
    const { model } = JSON.parse(new TextDecoder().decode(bytes))
    return Response.json({
      id: "chatcmpl-sandbox",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content },
        },
      ],
    })
  },
  error: denied,
})
writeSync(1, "ready\n")
