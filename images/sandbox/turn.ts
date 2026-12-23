// One disposable OpenCode session. The daemon's system message stays here.
// Only a fixed request marker and a confirmation can leave this process.
import { createHash } from "node:crypto"
import { writeSync } from "node:fs"

type RequestBody = {
  model: "chat" | "small"
  messages: [{ role: "user"; content: string }]
  stream: false
}

export function matchesTurn(value: unknown, approved: RequestBody) {
  const body = value as {
    model?: unknown
    tools?: unknown
    tool_choice?: unknown
    stream?: unknown
    messages?: unknown[]
  }
  if (
    body?.model !== approved.model ||
    body.stream !== true ||
    body.tools !== undefined ||
    body.tool_choice !== undefined ||
    !Array.isArray(body.messages) ||
    body.messages.length !== 2
  )
    return false
  const [system, user] = body.messages as {
    role?: unknown
    content?: unknown
  }[]
  return (
    system?.role === "system" &&
    typeof system.content === "string" &&
    user?.role === "user" &&
    user.content === approved.messages[0].content
  )
}

export function confirmsTurn(
  value: unknown,
  session: string,
  model: string,
  text: string,
) {
  const response = value as {
    info?: {
      role?: unknown
      agent?: unknown
      sessionID?: unknown
      providerID?: unknown
      modelID?: unknown
      finish?: unknown
      error?: unknown
      id?: unknown
    }
    parts?: {
      type?: unknown
      sessionID?: unknown
      messageID?: unknown
      text?: unknown
    }[]
  }
  const info = response?.info
  const parts = response?.parts
  return (
    info?.role === "assistant" &&
    info.error == null &&
    info.agent === "sandbox" &&
    info.sessionID === session &&
    info.providerID === "open-bot-sandbox" &&
    info.modelID === model &&
    info.finish === "stop" &&
    typeof info.id === "string" &&
    /^msg_[a-zA-Z0-9]+$/.test(info.id) &&
    Array.isArray(parts) &&
    parts.length === 3 &&
    parts[0]?.type === "step-start" &&
    parts[1]?.type === "text" &&
    parts[1].text === text &&
    parts[2]?.type === "step-finish" &&
    parts.every((p) => p.sessionID === session && p.messageID === info.id)
  )
}

function stream(model: string, content: string) {
  const prefix = {
    id: "chatcmpl-sandbox",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
  }
  const lines = [{ role: "assistant", content }, {}].map(
    (delta, i) =>
      `data: ${JSON.stringify({ ...prefix, choices: [{ index: 0, delta, finish_reason: i ? "stop" : null }] })}\n\n`,
  )
  return new Response(`${lines.join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

async function run() {
  const reader = Bun.stdin.stream().getReader()
  async function line() {
    let data = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done || data.length + value.length > 11000) throw Error()
      data += Buffer.from(value).toString("latin1")
      if (data.endsWith("\n"))
        return Buffer.from(data.trimEnd(), "base64").toString("utf8")
    }
  }
  const serialized = await line()
  if (createHash("sha256").update(serialized).digest("hex") !== process.argv[2])
    throw Error()
  const approved: RequestBody = JSON.parse(serialized)
  const { model, messages } = approved
  const config = await Bun.file(
    "/home/sandbox/.config/opencode/opencode.json",
  ).json()
  const { apiKey } = config.provider["open-bot-sandbox"].options
  const password = process.env.OPENCODE_SERVER_PASSWORD
  if (!password || !/^[a-f0-9]{64}$/.test(apiKey)) throw Error()
  let claimed = false
  let answer: string | undefined
  const denied = () => new Response(null, { status: 403 })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 4097,
    maxRequestBodySize: 65536,
    idleTimeout: 30,
    error: denied,
    async fetch(req) {
      const url = new URL(req.url)
      if (
        claimed ||
        req.method !== "POST" ||
        url.pathname !== "/v1/chat/completions" ||
        url.search ||
        req.headers.get("authorization") !== `Bearer ${apiKey}` ||
        req.headers.get("content-type") !== "application/json"
      )
        return denied()
      const body = await req.json()
      if (claimed || req.signal.aborted || !matchesTurn(body, approved))
        return denied()
      claimed = true
      writeSync(1, "request\n")
      answer = await line()
      return stream(model, answer)
    },
  })
  const signal = AbortSignal.timeout(40000)
  async function post(path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:4096${path}`, {
      headers: {
        authorization: `Basic ${btoa(`opencode:${password}`)}`,
        "content-type": "application/json",
      },
      method: "POST",
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    })
    if (!response.ok) throw Error()
    return response.json()
  }
  try {
    const { id } = await post("/session", {
      title: "Reviewed turn",
      agent: "sandbox",
      permission: [{ permission: "*", pattern: "*", action: "deny" }],
    })
    if (typeof id !== "string" || !/^ses_[a-zA-Z0-9]+$/.test(id)) throw Error()
    const message = await post(`/session/${id}/message`, {
      agent: "sandbox",
      model: { providerID: "open-bot-sandbox", modelID: model },
      parts: [{ type: "text", text: messages[0].content }],
    })
    if (!answer || !confirmsTurn(message, id, model, answer)) throw Error()
    writeSync(1, "confirmed\n")
  } finally {
    await server.stop(true)
  }
}

if (import.meta.main) {
  try {
    await run()
    process.exit(0)
  } catch {
    process.exit(1)
  }
}
