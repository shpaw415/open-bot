import { expect, test } from "bun:test"
import { type ChatMessage, createStreamingTranscript, transcriptBubbles } from "./chat-view"
import { mediaRefs } from "./media-manifest"

function msg(id: string, text: string, role = "assistant"): ChatMessage {
  return { info: { id, role }, parts: [{ type: "text", text }] }
}

test("streaming matches full projection across bursts, receipts and history edits", () => {
  const project = createStreamingTranscript()
  const history = [msg("1", "hi", "user"), msg("2", "first"), msg("3", "next", "user")]
  const first = project(history, [])
  const live = [...history, msg("4", "part"), msg("5", "", "user"), msg("6", "continued")]
  const receipt = { id: "r", text: "next", status: "sent" as const, baseline: 1, sentAt: 1 }
  const updated = project(live, [receipt])
  expect(updated).toEqual(transcriptBubbles(live, [receipt]))
  expect(updated[1]).toBe(first[1])
  expect(updated[2]?.mark).toBe("sent")
  for (const window of [[msg("0", "older"), ...live], live.slice(1), history, []]) {
    expect(project(window, [receipt], undefined, 1)).toEqual(transcriptBubbles(window, [receipt], undefined, 1))
  }
})

test("a replacement message with the same id refreshes media references", () => {
  const old = msg("a", "/home/agent/workspace/first.png")
  const next = msg("a", "/home/agent/workspace/second.png")
  expect(mediaRefs([old, old])).toHaveLength(1)
  expect(mediaRefs([next])[0]?.path).toContain("second.png")
})
