// Standalone Bun program. Only the container loads the submitted module.
import { once } from "node:events"

type Json = Record<string, unknown>

async function* lines() {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let tail = ""
  for await (const bytes of Bun.stdin.stream()) {
    const parts = decoder.decode(bytes, { stream: true }).split("\n")
    parts[0] = tail + parts[0]
    tail = parts.pop()!
    for (const line of parts) yield line.replace(/\r$/, "")
  }
  tail += decoder.decode()
  if (tail) yield tail
}

async function write(text: string) {
  if (!process.stdout.write(text)) await once(process.stdout, "drain")
}

function record(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error()
  return value as Json
}

function synthesize(reply: Json, chat: Json) {
  if (!Array.isArray(reply.choices) || !reply.choices.length) throw Error()
  const choices = reply.choices.map((choice, index) => {
    const delta = { ...record(choice.message) }
    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls = delta.tool_calls.map((call, index) => ({ index, ...call }))
    }
    return { index, ...choice, message: undefined, delta, finish_reason: null }
  })
  const base = {
    id: reply.id ?? `chatcmpl-${crypto.randomUUID()}`,
    created: reply.created ?? Math.floor(Date.now() / 1000),
    model: reply.model ?? chat.model,
    object: "chat.completion.chunk",
  }
  const finish = choices.map(({ index }, i) => ({
    index, delta: {}, finish_reason: (reply.choices as Json[])[i]!.finish_reason ?? "stop",
  }))
  return [{ ...base, choices }, { ...base, choices: finish, usage: reply.usage }]
}

async function main() {
  const input = lines()
  const { source, chat } = JSON.parse((await input.next()).value!)
  const path = `${process.cwd()}/adapter.ts`
  await Bun.write(path, source)
  const adapter = (await import(path)).default
  record(adapter)
  if (typeof adapter.response !== "function" ||
      (adapter.stream !== undefined && typeof adapter.stream !== "function")) throw Error()
  const streaming = chat.stream === true
  const native = streaming && !!adapter.stream
  const request = record(await adapter.request({ ...structuredClone(chat), stream: native }))
  if (!adapter.stream) request.stream = false
  await write(JSON.stringify({ request }) + "\n")

  if (native) {
    for await (const chunk of adapter.stream(input, chat)) {
      await write(`data: ${JSON.stringify(record(chunk))}\n\n`)
    }
  } else {
    let body = ""
    for await (const line of input) body += line + "\n"
    const reply = record(await adapter.response(JSON.parse(body), chat))
    if (!streaming) return write(JSON.stringify(reply) + "\n")
    for (const chunk of synthesize(reply, chat)) {
      await write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
  }
  await write("data: [DONE]\n\n")
}

await main().catch(() => process.exit(1))
