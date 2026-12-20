import { expect, test } from "bun:test"
import adapter from "./adapter"

test("connector request and offline fixture replies", async () => {
  const messages = [{ role: "user", content: "Hi" }]
  expect(
    adapter.chat.request({ model: "demo", messages, stream: false }),
  ).toEqual({ model: "demo", conversation: messages, stream: false })
  expect(adapter.chat.response({ answer: "Hi", done: true }).text).toBe("Hi")
  expect(() => adapter.chat.response({ done: false })).toThrow()
  async function* lines() {
    yield '{"answer":"H","done":false}'
    yield '{"answer":"i","done":true}'
  }
  const output = []
  for await (const chunk of adapter.chat.stream(lines()))
    output.push(chunk.text)
  expect(output.join("")).toBe("Hi")
})
