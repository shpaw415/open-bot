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
      delta.tool_calls = delta.tool_calls.map((call, index) => ({
        index,
        ...call,
      }))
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
    index,
    delta: {},
    finish_reason: (reply.choices as Json[])[i]!.finish_reason ?? "stop",
  }))
  return [
    { ...base, choices },
    { ...base, choices: finish, usage: reply.usage },
  ]
}

// Version 1 owns the OpenAI envelopes. Legacy ChatAdapter objects continue
// to provide their own envelopes, including tool-call and vision payloads.
function connector(module: Json, model: string) {
  if (module.apiVersion === undefined) return module
  if (module.apiVersion !== 1) throw Error()
  const chat = record(module.chat)
  const meta = {
    id: "chatcmpl-" + crypto.randomUUID(),
    created: Math.floor(Date.now() / 1000),
    model,
  }
  function part(input: unknown) {
    const { text, finish, usage } = record(input)
    if (
      typeof text !== "string" ||
      ![undefined, "stop", "length"].includes(finish as string)
    )
      throw Error()
    const stats = usage && record(usage)
    let counts:
      | {
          prompt_tokens: number
          completion_tokens: number
          total_tokens: number
        }
      | undefined
    if (stats) {
      const { input, output } = stats as { input: number; output: number }
      if (![input, output].every((n) => Number.isSafeInteger(n) && n >= 0))
        throw Error()
      counts = {
        prompt_tokens: input,
        completion_tokens: output,
        total_tokens: input + output,
      }
    }
    return { text, finish, usage: counts }
  }
  const { request, response, stream } = chat
  if (typeof request !== "function" || typeof response !== "function")
    throw Error()
  return {
    request,
    response(value: unknown, input: Json) {
      const { text, finish, usage } = part(response(value, input))
      return {
        ...meta,
        object: "chat.completion",
        usage,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: finish ?? "stop",
          },
        ],
      }
    },
    stream:
      typeof stream !== "function"
        ? undefined
        : async function* (lines: AsyncIterable<string>, input: Json) {
            let first = true
            let finished = false
            for await (const item of stream(lines, input)) {
              if (finished) throw Error()
              const { text, finish, usage } = part(item)
              yield {
                ...meta,
                object: "chat.completion.chunk",
                usage,
                choices: [
                  {
                    index: 0,
                    delta: {
                      ...(first && { role: "assistant" }),
                      content: text,
                    },
                    finish_reason: finish ?? null,
                  },
                ],
              }
              first = false
              finished = !!finish
            }
            if (!finished) throw Error()
          },
  }
}

async function main() {
  const input = lines()
  const { source, chat } = JSON.parse((await input.next()).value!)
  const path = `${process.cwd()}/adapter.ts`
  await Bun.write(path, source)
  const adapter = connector(
    record((await import(path)).default),
    chat.model,
  ) as any
  record(adapter)
  if (
    typeof adapter.response !== "function" ||
    (adapter.stream !== undefined && typeof adapter.stream !== "function")
  )
    throw Error()
  const streaming = chat.stream === true
  const native = streaming && !!adapter.stream
  const request = record(
    await adapter.request({ ...structuredClone(chat), stream: native }),
  )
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
