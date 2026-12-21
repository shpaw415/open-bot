import { expect, test } from "bun:test"
import {
  acpActivity,
  activityWriter,
  claudeActivity,
  codexActivity,
  museActivity,
} from "./cli-bridge/activity"
import { EventHub, type HubEvent } from "./events"
import { HarnessSteps } from "./harness-steps"
import { syncMessages } from "./messages-sync"
import { trimDashboardMessages } from "./messages-trim"

const info = { id: "m", sessionID: "s", providerID: "codex", role: "assistant" }
const part = {
  id: "p",
  sessionID: "s",
  messageID: "m",
  type: "reasoning",
  text: "",
}
const start = { type: "message.updated", properties: { info } }
const open = { type: "message.part.updated", properties: { part } }
const delta = (value: string) => ({
  type: "message.part.delta",
  properties: {
    sessionID: "s",
    messageID: "m",
    partID: "p",
    field: "text",
    delta: value,
  },
})

function fixture() {
  const lines: string[] = []
  const writer = activityWriter((line) => lines.push(line + "\n"))
  writer.emit({ id: "private command", tool: "bash", status: "running" })
  writer.emit({ id: "private command", status: "completed" })
  writer.emit({ id: "private tool", tool: "mcp", status: "error" })
  return lines
}

test("socket sends only display changes during work, HTTP sync retains them and a full part replaces them", async () => {
  const [running, completed, error] = fixture()
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of [
        start,
        open,
        delta(running.slice(0, 24)),
        delta(running.slice(24)),
        delta(completed + "private reasoning\n" + error),
      ]) {
        controller.enqueue(
          new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"),
        )
      }
    },
  })
  const daemon = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(upstream, {
        headers: { "content-type": "text/event-stream" },
      }),
  })
  const observed: HubEvent[] = []
  const hub = new EventHub(
    async () => ({ base: daemon.url.origin, auth: "" }),
    undefined,
    (_, event) => observed.push(event),
  )
  try {
    const sent: any[] = []
    hub.attach(
      {
        send(frame) {
          sent.push(JSON.parse(frame))
        },
      },
      "u",
    )
    for (let i = 0; i < 100 && observed.length < 3; i++) await Bun.sleep(10)
    expect(observed).toHaveLength(3)
    expect(JSON.stringify(observed)).toContain("private reasoning")
    expect(JSON.stringify(sent)).not.toContain("private")
    expect(sent.some((e) => e.type === "message.part.delta")).toBe(false)
    const steps = sent
      .filter((e) => e.properties?.part?.incremental)
      .map((e) => e.properties.part.steps)
    expect(steps).toEqual([
      [{ id: "1", status: "running", tool: "bash", title: "Run command" }],
      [
        { id: "1", status: "completed", tool: "bash", title: "Run command" },
        { id: "2", status: "error", tool: "mcp", title: "Call MCP tool" },
      ],
    ])
    const live = hub.harnessSteps("u")
    if (!live) throw new Error("Missing pump")
    const sync = await syncMessages(
      [{ info, parts: [part] }],
      { known: [] },
      null,
      live,
    )
    const finalPart = { ...part, text: running + completed + error }
    const final = live.observe({ ...open, properties: { part: finalPart } })
    const expected = {
      type: "harness-steps",
      id: "p",
      messageID: "m",
      sessionID: "s",
      steps: steps[1],
    }
    expect(sync.updates?.[0]?.message).toEqual({ info, parts: [expected] })
    expect(final.properties).toEqual({ part: expected })
    expect(live.snapshot(part)).toBeUndefined()
    expect(hub.harnessSteps("other")).toBeUndefined()
    const reloaded = await syncMessages([{ info, parts: [finalPart] }], {
      digest: sync.digest,
    })
    expect(reloaded.unchanged).toBe(true)
  } finally {
    hub.forget("u")
    daemon.stop(true)
  }
})

test("only registered assistant harnesses project activity, with bounded safe history", () => {
  const text =
    fixture().join("") +
    [
      "[tool] $ run private command",
      "[tool] Read: private file",
      "private reasoning",
      '[ob-step] {"tool":"read","title":"private","id":"3","status":"running"}',
      '[ob-step] {"tool":"constructor","title":"private","id":"4","status":"running"}',
      '[ob-step] {"tool":"read","title":"Read file","id":"1001","status":"running"}',
      "[ob-step] malformed",
      "[tool] " + "x".repeat(1000),
    ].join("\n")
  const raw = { ...part, text }
  for (const providerID of [
    "codex",
    "antigravity",
    "muse-code",
    "claude-code",
  ]) {
    const msg = {
      info: { ...info, providerID },
      parts: [raw, { type: "tool", tool: "read" }],
    }
    trimDashboardMessages([msg])
    expect(JSON.stringify(msg)).not.toContain("private")
    expect(msg.parts[0]).toMatchObject({
      type: "harness-steps",
      steps: [
        { tool: "bash", status: "completed" },
        { tool: "mcp", status: "error" },
        { tool: "bash", status: "" },
        { tool: "tool", status: "" },
      ],
    })
    expect(msg.parts[1]).toEqual({ type: "tool", tool: "read" })
  }
  for (const other of [
    { ...info, role: "user" },
    { ...info, providerID: "openai" },
    { ...info, summary: true },
  ]) {
    const msg = { info: other, parts: [raw] }
    trimDashboardMessages([msg])
    expect(msg.parts[0]).toBe(raw)
    const live = new HarnessSteps()
    live.observe({ ...start, properties: { info: other } })
    live.observe(open)
    expect(live.delta(delta(text))).toBeNull()
  }
})

test("live activity is scoped to the exact open session, message, part and field and ends on idle", () => {
  const live = new HarnessSteps()
  live.observe(start)
  live.observe(open)
  const event = delta(fixture()[0])
  for (const key of ["sessionID", "messageID", "partID", "field"]) {
    expect(
      live.delta({
        ...event,
        properties: { ...event.properties, [key]: "other" },
      }),
    ).toBeNull()
  }
  expect(live.delta(event)).toBeTruthy()
  live.observe({ type: "session.idle", properties: { sessionID: "s" } })
  expect(live.delta(event)).toBeNull()
  expect(live.snapshot(part)).toBeUndefined()
})

test("after a control restart the open history part accepts later deltas and eventually reconciles", () => {
  const live = new HarnessSteps()
  trimDashboardMessages([{ info, parts: [part] }], undefined, live)
  expect(live.delta(delta(fixture()[0]))).toBeTruthy()
  const late = { ...part, id: "q" }
  live.observe({ ...open, properties: { part: late } })
  trimDashboardMessages([{ info, parts: [part] }], undefined, live)
  expect(live.delta(delta(fixture()[0]))).toBeNull()
  expect(live.snapshot(late)).toBeDefined()
})

test("a malformed or oversized stream stays bounded", () => {
  const live = new HarnessSteps()
  live.observe(start)
  live.observe(open)
  expect(live.delta(delta("x".repeat(10000)))).toBeNull()
  expect(live.delta(delta("\n" + "[tool] private\n".repeat(5000)))).toBeTruthy()
  expect(live.snapshot(part)?.steps).toHaveLength(1000)
  expect(live.delta(delta(fixture()[0]))).toBeNull()
})

for (const providerID of ["codex", "claude-code", "muse-code", "antigravity"]) {
  test(`${providerID} command preview survives fragmented live deltas, sync and reload`, async () => {
    const assistant = { ...info, providerID }
    const lines: string[] = []
    const { emit } = activityWriter((line) => lines.push(`${line}\n`))
    const id = "private-id"
    const command = "cd /home/agent/workspace && git status --short"
    switch (providerID) {
      case "codex": {
        const call = { id, type: "commandExecution" }
        codexActivity(
          "item/started",
          { ...call, command: `/bin/bash -lc '${command}'` },
          emit,
        )
        codexActivity(
          "item/completed",
          { ...call, aggregatedOutput: "private" },
          emit,
        )
        break
      }
      case "claude-code":
        claudeActivity(
          {
            type: "assistant",
            message: {
              content: [
                { type: "tool_use", id, name: "Bash", input: { command } },
              ],
            },
          },
          emit,
        )
        claudeActivity(
          {
            type: "user",
            message: {
              content: [
                { type: "tool_result", tool_use_id: id, content: "private" },
              ],
            },
          },
          emit,
        )
        break
      case "muse-code": {
        const item = {
          itemId: id,
          kind: "toolCall",
          tool: "bash",
          args: JSON.stringify({ command, description: "private" }),
        }
        museActivity("item/started", { item }, emit)
        museActivity(
          "item/completed",
          { item: { ...item, status: "completed", output: "private" } },
          emit,
        )
        break
      }
      case "antigravity":
        acpActivity(
          {
            toolCallId: id,
            kind: "execute",
            rawInput: { CommandLine: command },
            title: "private",
          },
          emit,
        )
        acpActivity(
          { toolCallId: id, status: "completed", rawOutput: "private" },
          emit,
        )
        break
    }
    expect(lines).toHaveLength(2)
    const live = new HarnessSteps()
    live.observe({ ...start, properties: { info: assistant } })
    live.observe(open)
    expect(live.delta(delta(lines[0].slice(0, 73)))).toBeNull()
    const update = live.delta(delta(lines[0].slice(73)))
    const expected = {
      id: "1",
      tool: "bash",
      title: command,
      status: "running",
    }
    expect(update?.properties).toMatchObject({ part: { steps: [expected] } })
    const sync = await syncMessages(
      [{ info: assistant, parts: [part] }],
      { known: [] },
      null,
      live,
    )
    expect(sync.updates?.[0]?.message).toMatchObject({
      parts: [{ steps: [expected] }],
    })
    live.delta(delta(lines[1]))
    const saved = {
      info: assistant,
      parts: [{ ...part, text: lines.join("") }],
    }
    expect(trimDashboardMessages([saved])).toEqual([
      { info: assistant, parts: [live.snapshot(part)] },
    ])
    expect(saved.parts[0]).toMatchObject({
      steps: [{ ...expected, status: "completed" }],
    })
    expect(JSON.stringify(saved)).not.toContain("private")
  })
}

test("untrusted previews in history never replace the validated fallback", () => {
  for (const preview of [
    "curl -H 'Authorization: Bearer private'",
    "ls\nprivate",
    "cat .env",
    "ls --token private",
    `ls ${"a/".repeat(80)}`,
    { command: "ls" },
  ]) {
    const text =
      "[ob-step] " +
      JSON.stringify({
        id: "1",
        tool: "bash",
        status: "running",
        title: "Run command",
        preview,
      })
    const saved = { info, parts: [{ ...part, text }] }
    trimDashboardMessages([saved])
    expect(saved.parts[0]).toMatchObject({ steps: [{ title: "Run command" }] })
  }
})

test("one thousand commands can gain a preview and finish without losing the final step", () => {
  const lines: string[] = []
  const { emit } = activityWriter((line) => lines.push(line))
  const command = `cd /home/agent/workspace && ls ${"src/".repeat(18)} index.ts another-long-file-name.ts`
  for (let id = 1; id <= 1000; id++) {
    emit({ id, tool: "bash", status: "running" })
    emit({ id, input: { command }, status: "running" })
    emit({ id, status: "completed" })
  }
  const live = new HarnessSteps()
  live.observe(start)
  live.observe(open)
  live.delta(delta(`${lines.join("\n")}\n`))
  const steps = live.snapshot(part)?.steps ?? []
  expect(steps).toHaveLength(1000)
  expect(steps.at(-1)).toMatchObject({
    id: "1000",
    status: "completed",
    title: expect.stringMatching(/^cd .* …$/),
  })
  expect(steps[0].title.length).toBeLessThanOrEqual(120)
})
