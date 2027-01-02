import { expect, test } from "bun:test"
import { pluginDeliveryPrompt } from "../../../packages/message-sync/plugin-delivery"
import { bindLesson, chatLesson, parameters, repeatedRequest } from "./teach"

test("a lesson stops at the chosen assistant reply and excludes hidden context and raw command lines", () => {
  const messages = [
    {
      info: { role: "user" },
      parts: [{ text: "compare prices" }, { text: "private", synthetic: true }],
    },
    {
      info: { role: "user" },
      parts: [{ text: pluginDeliveryPrompt("cadcraft") }],
    },
    {
      info: { id: "1", role: "assistant" },
      parts: [
        {
          type: "tool",
          tool: "read",
          state: { status: "completed", title: "private" },
        },
        { type: "reasoning", text: "private" },
        { type: "tool", tool: "failed", state: { status: "error" } },
        { text: "done" },
      ],
    },
    { info: { role: "user" }, parts: [{ text: "later" }] },
  ]
  expect(chatLesson(messages, "1")?.source).toBe(
    "user: compare prices\n\nassistant: done [read]",
  )
  expect(chatLesson(messages, "missing")).toBeNull()
})
test("suggestions tolerate changing dates and input values bind once, literally", () => {
  const msgs = [1, 2, 3].map((day) => ({
    info: { role: "user" },
    parts: [{ text: `Compare supplier price lists for March ${day}` }],
  }))
  expect(repeatedRequest(msgs.slice(1))).toBe(false)
  expect(repeatedRequest(msgs)).toBe(true)
  const source = "{{path}} {{path}} {{limit}}"
  expect(parameters(source)).toEqual(["path", "limit"])
  expect(bindLesson(source, { path: "$&" })).toBe("$& $& {{limit}}")
})
