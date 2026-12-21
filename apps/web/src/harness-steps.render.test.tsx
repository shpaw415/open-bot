import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import {
  applyMessageDelta,
  type ChatMessage,
  transcriptBubbles,
} from "./chat-view"
import { WorkLine } from "./thread-timeline"
import { timelineRows } from "./timeline"

const command = {
  id: "1",
  tool: "bash",
  title: "cd /home/agent/workspace && ls -la",
  status: "running",
}
const web = { id: "2", tool: "web", title: "Search web", status: "running" }
const info = { id: "a", role: "assistant", time: { created: 100 } }
const part = { type: "harness-steps", id: "p", messageID: "a" }

function work(messages: ChatMessage[], live: boolean) {
  const rows = timelineRows(transcriptBubbles(messages, []), messages, { live })
  const row = rows.find((row) => row.kind === "work")
  if (row?.kind !== "work") throw new Error("Missing work row")
  return row.work
}

test("harness activity paints a live dot before any answer, then merges snapshots and late results", () => {
  let messages: ChatMessage[] = [{ info, parts: [{ ...part, steps: [] }] }]
  function update(id: string, steps: (typeof command)[], incremental = true) {
    const updated = applyMessageDelta(messages, {
      type: "message.part.updated",
      properties: { part: { ...part, id, steps, incremental } },
    })
    if (!updated) throw new Error("Failed to update existing message")
    messages = updated
  }
  update("p", [command])
  const first = work(messages, true)
  const html = renderToStaticMarkup(<WorkLine work={first} lang="en" />)
  expect(html).toContain("ob-work-dot")
  expect(html).toContain("cd /home/agent/workspace &amp;&amp; ls -la")
  expect(html).toContain("Working · 1 step")
  expect(transcriptBubbles(messages, [])).toEqual([])
  update("p", [web])
  expect(work(messages, true).steps).toHaveLength(2)
  update("p", [command, web], false)
  update("q", [
    { ...command, status: "completed" },
    { ...web, status: "error" },
  ])
  const done = work(messages, false)
  expect(done.steps.map((step) => step.status)).toEqual(["completed", "error"])
  expect(done.steps[0].title).toBe(command.title)
  expect(first.steps).toHaveLength(1)
  expect(first.steps[0].status).toBe("running")
  expect(
    renderToStaticMarkup(<WorkLine work={done} lang="en" />),
  ).not.toContain("ob-work-dot")
})

test("step ids restart on a new assistant message, native tool rows survive, private reasoning stays hidden", () => {
  const completed = { created: 100, completed: 250 }
  const messages: ChatMessage[] = [
    {
      info: { ...info, time: completed },
      parts: [
        { ...part, steps: [command] },
        { type: "tool", tool: "grep", state: { status: "completed" } },
        { type: "reasoning", text: "[tool] private data" },
      ],
    },
    {
      info: { ...info, id: "b", time: completed },
      parts: [
        {
          ...part,
          messageID: "b",
          steps: [{ ...command, status: "completed" }],
        },
      ],
    },
  ]
  const done = work(messages, false)
  expect(done.steps.map((step) => step.tool)).toEqual(["bash", "grep", "bash"])
  expect(done.steps.map((step) => step.status)).toEqual([
    "",
    "completed",
    "completed",
  ])
  expect(done.durationMs).toBe(150)
})
