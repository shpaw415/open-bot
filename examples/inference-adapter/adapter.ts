import type { ChatAdapter } from "../../packages/plugin-kit/src/index"

function reply(value: unknown) {
  const part = value as { message?: { content?: unknown }; done?: unknown; done_reason?: unknown }
  if (typeof part?.message?.content !== "string" || typeof part.done !== "boolean")
    throw new Error("Invalid Ollama chat reply")
  return {
    content: part.message.content,
    finish_reason: part.done ? (part.done_reason === "length" ? "length" : "stop") : null,
  }
}

function completion(model: unknown) {
  return { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model }
}

export default {
  request(chat) {
    return { model: chat.model, messages: chat.messages, stream: chat.stream === true }
  },

  response(value, chat) {
    const { content, finish_reason } = reply(value)
    if (!finish_reason) throw new Error("Incomplete Ollama chat reply")
    return {
      ...completion(chat.model), object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason }],
    }
  },

  async *stream(lines, chat) {
    const meta = { ...completion(chat.model), object: "chat.completion.chunk" }
    let first = true
    for await (const line of lines) {
      if (!line.trim()) continue
      const { content, finish_reason } = reply(JSON.parse(line))
      const delta = first ? { role: "assistant", content } : { content }
      yield { ...meta, choices: [{ index: 0, delta, finish_reason }] }
      if (finish_reason) return
      first = false
    }
    throw new Error("Incomplete Ollama stream")
  },
} satisfies ChatAdapter
