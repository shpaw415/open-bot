import { describe, expect, test } from "bun:test"
import {
  ACTIVITY_DEFAULT_LIMIT,
  ACTIVITY_LEAD_CAP,
  ACTIVITY_MAX_LIMIT,
  ACTIVITY_PATH_CAP,
  ACTIVITY_PATH_MAX,
  ACTIVITY_ROW_CAP,
  ACTIVITY_TITLE_CAP,
  activityPaths,
  parseActivityLimit,
  threadActivity,
} from "./thread-activity"

// The #200/#201 shape: a teammate whose only text is the brief plus the
// session-start injection, followed by a long run of tool-only messages.
const T0 = Date.UTC(2026, 11, 8, 14, 3, 0)
const at = (seconds: number) => T0 + seconds * 1000

function tool(
  name: string,
  state: Record<string, unknown>,
  createdSeconds = 0,
) {
  return {
    info: { role: "assistant", time: { created: at(createdSeconds) } },
    parts: [{ type: "tool", tool: name, state }],
  }
}

function text(role: string, body: string, createdSeconds = 0, extra = {}) {
  return {
    info: { role, time: { created: at(createdSeconds) }, ...extra },
    parts: [{ type: "text", text: body }],
  }
}

const brief = {
  info: { role: "user", time: { created: at(0) } },
  parts: [
    {
      type: "text",
      synthetic: true,
      text: `<openviking-context>\n${"profile and skills ".repeat(400)}</openviking-context>`,
    },
    { type: "text", text: "Implement CSV export in ~/project/report-app" },
  ],
}

describe("threadActivity rows", () => {
  test("one row per tool part with title, status, duration, and paths", () => {
    const view = threadActivity([
      brief,
      tool("read", {
        status: "completed",
        title: "/home/agent/workspace/src/index.ts",
        time: { start: at(10), end: at(10) + 12 },
        input: { filePath: "/home/agent/workspace/src/index.ts" },
      }),
      tool("edit", {
        status: "completed",
        title: "apps/control/src/threads.ts",
        time: { start: at(20), end: at(20) + 1_250 },
        input: {
          filePath: "apps/control/src/threads.ts",
          oldString: "a",
          newString: "b",
        },
      }),
      tool("bash", {
        status: "error",
        title: "bun test",
        time: { start: at(30), end: at(30) + 3_000 },
        input: { command: "bun test" },
        error: "exit code 1\n3 failed",
      }),
      tool("grep", {
        status: "running",
        title: "TODO",
        time: { start: at(40) },
      }),
    ])
    expect(view.rows).toEqual([
      {
        at: at(0),
        tool: "text",
        title: "Implement CSV export in ~/project/report-app",
        status: "",
        ms: null,
        role: "user",
      },
      {
        at: at(10),
        tool: "read",
        title: "/home/agent/workspace/src/index.ts",
        status: "completed",
        ms: 12,
        paths: ["/home/agent/workspace/src/index.ts"],
      },
      {
        at: at(20),
        tool: "edit",
        title: "apps/control/src/threads.ts",
        status: "completed",
        ms: 1_250,
        paths: ["apps/control/src/threads.ts"],
      },
      {
        at: at(30),
        tool: "bash",
        title: "bun test",
        status: "error",
        ms: 3_000,
        error: "exit code 1 3 failed",
      },
      { at: at(40), tool: "grep", title: "TODO", status: "running", ms: null },
    ])
    expect(view.elided).toEqual({ synthetic: 1, toolOnly: 4, summary: 0 })
    expect(view.total).toBe(5)
    expect(view.scanned).toBe(5)
    expect(view.dropped).toBe(0)
  })

  test("assistant text is a lead row and tool parts keep message order", () => {
    const view = threadActivity([
      {
        info: { role: "assistant", time: { created: at(1) } },
        parts: [
          { type: "step-start" },
          { type: "reasoning", text: "thinking about it" },
          {
            type: "tool",
            tool: "write",
            state: { status: "completed", title: "out.csv", time: {} },
          },
          { type: "text", text: "Wrote the file." },
          { type: "step-finish" },
          { type: "snapshot" },
        ],
      },
    ])
    expect(view.rows).toEqual([
      {
        at: at(1),
        tool: "write",
        title: "out.csv",
        status: "completed",
        ms: null,
      },
      {
        at: at(1),
        tool: "text",
        title: "Wrote the file.",
        status: "",
        ms: null,
        role: "assistant",
      },
    ])
    expect(view.elided.toolOnly).toBe(0)
  })

  test("synthetic and ignored parts and summary messages are elided and counted", () => {
    const view = threadActivity([
      {
        info: { role: "user", time: { created: at(0) } },
        parts: [
          {
            type: "text",
            text: "<system-reminder>hidden</system-reminder>",
            synthetic: true,
          },
          { type: "text", text: "ignored too", ignored: true },
          { type: "text", text: "the real brief" },
        ],
      },
      {
        info: { role: "assistant", summary: true, time: { created: at(5) } },
        parts: [{ type: "text", text: "compaction summary of the thread" }],
      },
      tool("bash", { status: "completed", title: "ls", time: {} }, 9),
    ])
    expect(view.rows.map((row) => row.tool)).toEqual(["text", "bash"])
    expect(view.rows[0]?.title).toBe("the real brief")
    expect(view.elided).toEqual({ synthetic: 2, toolOnly: 1, summary: 1 })
  })

  test("only the newest limit messages are scanned and total keeps the thread length", () => {
    const messages = [
      text("user", "old brief", 0),
      ...Array.from({ length: 9 }, (_, i) =>
        tool(
          "bash",
          { status: "completed", title: `old ${i}`, time: {} },
          i + 1,
        ),
      ),
      text("assistant", "recent reply", 20),
    ]
    const view = threadActivity(messages, 3)
    expect(view.total).toBe(11)
    expect(view.scanned).toBe(3)
    expect(view.rows.map((row) => row.title)).toEqual([
      "old 7",
      "old 8",
      "recent reply",
    ])
    expect(threadActivity(messages).total).toBe(11)
    expect(threadActivity(messages).scanned).toBe(11)
  })

  test("rows are capped at the newest 40 and the cut is reported", () => {
    const messages = Array.from({ length: 60 }, (_, i) =>
      tool("bash", { status: "completed", title: `step ${i}`, time: {} }, i),
    )
    const view = threadActivity(messages, 60)
    expect(view.rows).toHaveLength(ACTIVITY_ROW_CAP)
    expect(view.rows[0]?.title).toBe(`step ${60 - ACTIVITY_ROW_CAP}`)
    expect(view.rows.at(-1)?.title).toBe("step 59")
    expect(view.dropped).toBe(20)
    expect(view.scanned).toBe(60)
    // The default window holds 40 messages; a row each fits without a cut.
    expect(threadActivity(messages).dropped).toBe(0)
    expect(threadActivity(messages).scanned).toBe(ACTIVITY_DEFAULT_LIMIT)
  })

  test("titles, text leads, paths, and errors are single-line and capped", () => {
    const view = threadActivity([
      text("user", `line one\nline two\ttab  ${"x".repeat(400)}`, 0),
      tool(
        "bash",
        {
          status: "error",
          title: `echo \x1b[31m${"a".repeat(300)}\x1b[0m\nsecond line`,
          time: { start: at(1), end: at(1) + 5 },
          error: `boom\n${"e".repeat(500)}`,
        },
        1,
      ),
      tool(
        "glob",
        {
          status: "completed",
          title: "",
          time: {},
          input: { pattern: `**/*${"p".repeat(400)}.ts`, path: "   " },
        },
        2,
      ),
    ])
    const [lead, bash, glob] = view.rows
    expect(lead?.title).toHaveLength(ACTIVITY_LEAD_CAP)
    expect(lead?.title.startsWith("line one line two tab")).toBe(true)
    expect(lead?.title.endsWith("…")).toBe(true)
    expect(bash?.title).toHaveLength(ACTIVITY_TITLE_CAP)
    expect(bash?.title.startsWith("echo aaa")).toBe(true)
    // No newline, tab, or escape byte survives into the row.
    expect(bash?.title).not.toMatch(/[\n\t]/)
    expect([...(bash?.title ?? "")].every((ch) => ch.charCodeAt(0) >= 32)).toBe(
      true,
    )
    expect(bash?.error).toHaveLength(ACTIVITY_LEAD_CAP)
    expect(bash?.error?.startsWith("boom eee")).toBe(true)
    expect(glob?.title).toBe("glob")
    expect(glob?.paths?.[0]).toHaveLength(ACTIVITY_PATH_CAP)
    expect(glob?.paths).toHaveLength(1)
  })

  test("a missing or unusable time falls back to the message time, then zero", () => {
    const view = threadActivity([
      tool("bash", { status: "completed", title: "untimed", time: {} }, 7),
      {
        info: { role: "assistant" },
        parts: [
          {
            type: "tool",
            tool: "bash",
            state: {
              status: "completed",
              title: "backwards clock",
              time: { start: at(10), end: at(5) },
            },
          },
        ],
      },
    ])
    expect(view.rows[0]).toMatchObject({ at: at(7), ms: null })
    expect(view.rows[1]).toMatchObject({ at: at(10), ms: null })
  })

  test("malformed entries never throw and count as text-less", () => {
    const view = threadActivity([
      null,
      "nope",
      { info: { role: "assistant" }, parts: "not an array" },
      { info: null, parts: [null, 3, { type: "tool" }, { type: "text" }] },
      { parts: [{ type: "text", text: "   " }] },
    ])
    expect(view.rows).toEqual([
      { at: 0, tool: "tool", title: "tool", status: "", ms: null },
    ])
    expect(view.elided.toolOnly).toBe(5)
    expect(threadActivity("not a list")).toEqual({
      rows: [],
      elided: { synthetic: 0, toolOnly: 0, summary: 0 },
      total: 0,
      scanned: 0,
      dropped: 0,
    })
  })
})

describe("activityPaths", () => {
  test("takes up to three file-ish strings, most specific key first", () => {
    expect(
      activityPaths({
        command: "cat x",
        content: "not a path",
        pattern: "TODO",
        path: "/home/agent/project/src",
        file_path: "/home/agent/project/src/a.ts",
        filePath: "/home/agent/project/src/b.ts",
        filename: "c.ts",
        nothing: 42,
        file: "",
      }),
    ).toEqual([
      "/home/agent/project/src/a.ts",
      "/home/agent/project/src/b.ts",
      "c.ts",
    ])
    expect(activityPaths({ pattern: "TODO", path: "apps" })).toEqual([
      "apps",
      "TODO",
    ])
  })

  test("non-objects, blanks, duplicates, and over-long values are handled", () => {
    for (const input of [null, undefined, "x", 7, ["a"]])
      expect(activityPaths(input)).toEqual([])
    expect(
      activityPaths({ path: " ", file_path: "a.ts", filepath: "a.ts" }),
    ).toEqual(["a.ts"])
    const long = `${"/".repeat(ACTIVITY_PATH_CAP + 50)}x`
    const [path, ...rest] = activityPaths({ path: long }) ?? []
    expect(path).toHaveLength(ACTIVITY_PATH_CAP)
    expect(rest).toEqual([])
    const five = activityPaths({
      filepath: "a",
      filename: "b",
      path: "c",
      file: "d",
      pattern: "e",
    })
    expect(five).toHaveLength(ACTIVITY_PATH_MAX)
    expect(five).toEqual(["a", "b", "c"])
    expect(activityPaths({ path0: "p", pattern_ish: "q" })).toEqual([])
  })
})

describe("parseActivityLimit", () => {
  test("defaults, clamps, and floors like the page limit", () => {
    expect(parseActivityLimit(null)).toBe(ACTIVITY_DEFAULT_LIMIT)
    expect(parseActivityLimit("")).toBe(ACTIVITY_DEFAULT_LIMIT)
    expect(parseActivityLimit("abc")).toBe(ACTIVITY_DEFAULT_LIMIT)
    expect(parseActivityLimit("0")).toBe(ACTIVITY_DEFAULT_LIMIT)
    expect(parseActivityLimit("-5")).toBe(ACTIVITY_DEFAULT_LIMIT)
    expect(parseActivityLimit("12")).toBe(12)
    expect(parseActivityLimit("2.9")).toBe(2)
    expect(parseActivityLimit("99999")).toBe(ACTIVITY_MAX_LIMIT)
  })
})

test("a secret spelled in a tool's title never reaches the coordinator", () => {
  // opencode sets a shell tool's title to its raw command line.
  const secret = "sk-live-abcdefghijklmnop"
  const [row] = threadActivity(
    [
      tool("bash", {
        status: "completed",
        title: `curl -sS -H 'Authorization: Bearer ${secret}' https://api.test/v1`,
        error: "",
      }),
    ],
    10,
  ).rows
  expect(row.title).toContain("redacted")
  expect(row.title).not.toContain(secret)
  expect(JSON.stringify(row)).not.toContain(secret)
})
