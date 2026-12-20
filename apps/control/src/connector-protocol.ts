import {
  completionBody,
  completionChunk,
  usageChunk,
} from "./cli-bridge/providers"
import { readUsage } from "./usage"

export type Payload = Record<string, any>
export class Unsupported extends Error {}
export function messagesFor(input: Payload, responses: boolean) {
  if (!responses) return input.messages
  if (
    input.previous_response_id ||
    input.conversation ||
    input.store ||
    input.background ||
    input.include ||
    input.text ||
    input.truncation
  )
    throw new Unsupported()
  const messages =
    typeof input.input === "string"
      ? [{ role: "user", content: input.input }]
      : input.input
  if (!Array.isArray(messages)) throw new Unsupported()
  return [
    ...(input.instructions
      ? [{ role: "system", content: input.instructions }]
      : []),
    ...messages.map((m) => {
      if (typeof m?.content === "string") return m
      if (
        !Array.isArray(m?.content) ||
        m.content.some(
          (p: any) => p?.type !== "input_text" || typeof p.text !== "string",
        )
      )
        throw new Unsupported()
      return {
        role: m.role,
        content: m.content.map((p: any) => p.text).join(""),
      }
    }),
  ]
}

export function nativePayload(chat: Payload, wire: string) {
  if (wire === "chat/completions") return chat
  const { model, messages, stream, max_tokens, temperature, top_p } = chat
  if (
    messages.some(
      (m: Payload) =>
        typeof m.content !== "string" || m.tool_calls || m.role === "tool",
    ) ||
    chat.tools ||
    chat.tool_choice ||
    chat.response_format ||
    chat.reasoning_effort ||
    chat.stop
  )
    throw new Unsupported()
  if (wire === "responses")
    return {
      model,
      input: messages,
      stream,
      max_output_tokens: max_tokens,
      temperature,
      top_p,
      store: false,
    }
  const system: string[] = []
  const turns: Payload[] = []
  for (const { role, content } of messages) {
    if (role === "system" || role === "developer") {
      if (turns.length) throw new Unsupported()
      system.push(content)
    } else turns.push({ role, content })
  }
  if (!turns.length) throw new Unsupported()
  return {
    model,
    messages: turns,
    system: system.join("\n") || undefined,
    stream,
    max_tokens: max_tokens ?? 1024,
    temperature,
    top_p,
  }
}

function responseBody(
  id: string,
  model: string,
  text: string,
  usage?: ReturnType<typeof readUsage>,
) {
  return {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output: [
      {
        type: "message",
        id: "msg_" + id,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: usage && {
      input_tokens: usage.promptTokens,
      output_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
    },
  }
}

async function* events(source: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let pending = "",
    bytes = 0
  for await (const part of source) {
    bytes += part.length
    if (bytes > 16_000_000) throw Error()
    pending += decoder.decode(part, { stream: true })
    const lines = pending.split("\n")
    pending = lines.pop()!
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") {
        yield { type: "done" }
        continue
      }
      const event = JSON.parse(payload)
      if (event.error || event.type === "error") throw Error()
      yield event
    }
  }
  if (pending.trim()) throw Error()
}

// Translate only text across different protocols. Same-wire Chat Completions
// retains structured tool deltas. A truncated stream never reports success.
export async function translate(
  response: Response,
  wire: string,
  responses: boolean,
  stream: boolean,
  model: string,
) {
  if (!response.ok || !response.body) throw Error()
  if (wire === "chat/completions" && !responses) return response
  const id = (responses ? "resp_" : "chatcmpl-") + crypto.randomUUID()
  if (!stream) {
    const data = await response.json()
    if (
      data.status === "incomplete" ||
      data.stop_reason === "max_tokens" ||
      data.choices?.[0]?.finish_reason === "length"
    )
      throw Error()
    const parts =
      wire === "messages"
        ? data.content?.filter((p: Payload) => p.type === "text")
        : wire === "responses"
          ? data.output
              ?.filter((p: Payload) => p.type === "message")
              .flatMap((p: Payload) => p.content)
          : null
    const text =
      parts?.length && parts.every((p: Payload) => typeof p?.text === "string")
        ? parts.map((p: Payload) => p.text).join("")
        : data.choices?.[0]?.message?.content
    if (typeof text !== "string") throw Error()
    const usage = readUsage(data)
    return Response.json(
      responses
        ? responseBody(id, model, text, usage)
        : completionBody(id, model, text, usage ?? undefined),
    )
  }
  const encoder = new TextEncoder()
  async function* generate() {
    let text = "",
      done = false,
      sequence = 0
    let usage: Payload = {}
    function event(type: string, value: Payload) {
      return encoder.encode(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, sequence_number: sequence++, ...value }) +
          "\n\n",
      )
    }
    function chunk(data: unknown) {
      return encoder.encode("data: " + JSON.stringify(data) + "\n\n")
    }
    if (responses) {
      const initial = responseBody(id, model, "")
      yield event("response.created", {
        response: { ...initial, status: "in_progress", output: [] },
      })
      yield event("response.output_item.added", {
        output_index: 0,
        item: { ...initial.output[0], status: "in_progress", content: [] },
      })
      yield event("response.content_part.added", {
        item_id: "msg_" + id,
        output_index: 0,
        content_index: 0,
        part: initial.output[0].content[0],
      })
    } else yield chunk(completionChunk(id, model, { role: "assistant" }))
    for await (const e of events(response.body!)) {
      if (
        e.delta?.stop_reason === "max_tokens" ||
        e.type === "response.incomplete" ||
        e.choices?.[0]?.finish_reason === "length"
      )
        throw Error()
      usage = {
        ...usage,
        ...(e.message?.usage ?? e.response?.usage ?? e.usage),
      }
      if (
        e.type === "message_stop" ||
        e.type === "response.completed" ||
        (wire === "chat/completions" && e.type === "done")
      )
        done = true
      const delta =
        wire === "messages"
          ? e.delta?.text
          : wire === "responses"
            ? e.type === "response.output_text.delta"
              ? e.delta
              : undefined
            : e.choices?.[0]?.delta?.content
      if (typeof delta !== "string" || !delta) continue
      text += delta
      yield responses
        ? event("response.output_text.delta", {
            item_id: "msg_" + id,
            output_index: 0,
            content_index: 0,
            delta,
          })
        : chunk(completionChunk(id, model, { content: delta }))
    }
    if (!done) throw Error()
    const totals = readUsage({ usage })
    if (responses) {
      const result = responseBody(id, model, text, totals)
      const at = { item_id: "msg_" + id, output_index: 0, content_index: 0 }
      yield event("response.output_text.done", { ...at, text })
      yield event("response.content_part.done", {
        ...at,
        part: result.output[0].content[0],
      })
      yield event("response.output_item.done", {
        output_index: 0,
        item: result.output[0],
      })
      yield event("response.completed", { response: result })
    } else {
      yield chunk(completionChunk(id, model, {}, "stop"))
      if (totals) yield chunk(usageChunk(id, model, totals))
      yield encoder.encode("data: [DONE]\n\n")
    }
  }
  const iterator = generate()
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(c) {
        const result = await iterator.next()
        if (result.done) c.close()
        else c.enqueue(result.value)
      },
      async cancel() {
        await iterator.return(undefined)
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}
