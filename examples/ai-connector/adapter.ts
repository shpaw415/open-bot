import type { ConnectorV1 } from "../../packages/plugin-kit/src/connector"

function read(value: unknown) {
  const row = value as { answer?: unknown; done?: unknown }
  if (typeof row?.answer !== "string" || typeof row.done !== "boolean")
    throw Error("Invalid reply")
  return { text: row.answer, finish: row.done ? ("stop" as const) : undefined }
}
export default {
  apiVersion: 1,
  chat: {
    request({ model, messages, stream }) {
      return { model, conversation: messages, stream }
    },
    response(value) {
      const result = read(value)
      if (!result.finish) throw Error("Incomplete reply")
      return result
    },
    async *stream(lines) {
      for await (const line of lines) {
        if (!line.trim()) continue
        const result = read(JSON.parse(line))
        yield result
        if (result.finish) return
      }
      throw Error("Incomplete stream")
    },
  },
} satisfies ConnectorV1
