// bun scripts/bench-chat-stream.ts — synthetic immutable tail updates, no network.
import { type ChatMessage, createStreamingTranscript } from "../apps/web/src/chat-view"
import { mediaRefs } from "../apps/web/src/media-manifest"

// Transcript only: one open turn, without any intervening user boundaries.
const project = createStreamingTranscript()
const tools: ChatMessage[] = Array.from({ length: 500 }, (_, i) => ({
  info: { id: String(i), role: i ? "assistant" : "user" },
  parts: [i ? { type: "tool", tool: "read" } : { type: "text", text: "start" }],
}))
const samples: number[] = []
for (let i = 0; i < 120; i++) {
  const messages = [...tools, { info: { role: "assistant" }, parts: [{ type: "text", text: `reply ${i}` }] }]
  const start = performance.now()
  project(messages, [])
  if (i >= 20) samples.push(performance.now() - start)
}
samples.sort((a, b) => a - b)
console.log({ tools: 499, medianMs: samples[50], p95Ms: samples[95] })

for (const length of [100, 1000]) {
  const transcriptBubbles = createStreamingTranscript()
  const history: ChatMessage[] = Array.from({ length }, (_, i) => ({
    info: { id: `msg_${i}`, role: i % 2 ? "assistant" : "user" },
    parts: [{ type: "text", text: i % 2 ? `## Result ${i}\n${"A paragraph with **details** and a [file](notes.md).\n".repeat(12)}` : `Request ${i}` }],
  }))
  const media = new Map<string, string>()
  let previous = transcriptBubbles(history, [], media)
  const times: number[] = []
  let changed = 0
  for (let i = 0; i < 120; i++) {
    const messages = history.slice()
    messages[length - 1] = { ...history[length - 1], parts: [{ type: "text", text: "word ".repeat(i + 1) }] }
    const start = performance.now()
    const rows = transcriptBubbles(messages, [], media)
    mediaRefs(messages)
    const elapsed = performance.now() - start
    if (i >= 20) times.push(elapsed)
    changed = rows.filter((row, j) => row !== previous[j]).length
    previous = rows
  }
  times.sort((a, b) => a - b)
  console.log({ length, medianMs: times[50], p95Ms: times[95], changed })
}
