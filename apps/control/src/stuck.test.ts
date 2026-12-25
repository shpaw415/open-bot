import { describe, expect, test } from "bun:test"
import {
  newestMessageTime,
  newestTool,
  STUCK_TOOL_MS,
  stalledToolStart,
  toolLimit,
} from "./stuck"

const running = (start: number, command = "") => ({
  parts: [
    {
      type: "tool",
      state: { status: "running", time: { start }, input: { command } },
    },
  ],
})

describe("stuck tools", () => {
  test("ignores a finished tool and a young running tool", () => {
    const now = 1_000_000
    expect(
      stalledToolStart(
        [
          {
            parts: [
              {
                type: "tool",
                state: { status: "completed", time: { start: 1 } },
              },
            ],
          },
        ],
        now,
      ),
    ).toBeNull()
    expect(stalledToolStart([running(now - 1_000)], now)).toBeNull()
    expect(newestTool([running(50)])).toEqual({
      status: "running",
      start: 50,
      command: "",
    })
  })

  test("only the newest running tool at the time limit is stuck", () => {
    const now = 2_000_000
    const messages = [
      running(now - STUCK_TOOL_MS - 1),
      {
        parts: [
          {
            type: "tool",
            state: { status: "completed", time: { start: now - 1_000 } },
          },
        ],
      },
    ]
    expect(stalledToolStart(messages, now)).toBeNull()
    expect(stalledToolStart([running(now - STUCK_TOOL_MS)], now)).toBe(
      now - STUCK_TOOL_MS,
    )
    expect(stalledToolStart("nope", now)).toBeNull()
  })

  test("desktop nav commands get a shorter budget than the default", () => {
    expect(toolLimit("ob-nav --session s --goal g")).toBe(0.75 * STUCK_TOOL_MS)
    expect(toolLimit("sleep 500")).toBe(STUCK_TOOL_MS)
  })

  test("blender pipelines get long budgets", () => {
    expect(
      toolLimit('blender-team "an owl" -o /home/agent/workspace/o.glb'),
    ).toBe(6 * STUCK_TOOL_MS)
    expect(toolLimit("blender --background --python-expr 'import bpy'")).toBe(
      3 * STUCK_TOOL_MS,
    )
  })

  test("a documented ob-thread wait gets the long teammate budget", () => {
    expect(toolLimit("ob-thread wait ses_abc --timeout 90")).toBe(
      6 * STUCK_TOOL_MS,
    )
    expect(toolLimit("ob-thread list")).toBe(STUCK_TOOL_MS)
    const now = 10_000_000
    expect(
      stalledToolStart(
        [running(now - STUCK_TOOL_MS, "  ob-thread wait ses_abc  ")],
        now,
      ),
    ).toBeNull()
  })

  test("a tool frozen by a killed turn is stale once the session is re-prompted", () => {
    const now = 10_000_000
    const corpse = {
      info: { time: { created: now - STUCK_TOOL_MS - 60_000 } },
      parts: [
        {
          type: "tool",
          state: {
            status: "running",
            time: { start: now - STUCK_TOOL_MS - 30_000 },
            input: { command: "sleep 500" },
          },
        },
      ],
    }
    expect(newestMessageTime([corpse])).toBe(now - STUCK_TOOL_MS - 60_000)
    expect(stalledToolStart([corpse], now)).toBe(now - STUCK_TOOL_MS - 30_000)
    // the corpse stops mattering once a fresh turn created newer messages
    const reprompted = [
      corpse,
      { info: { time: { created: now - 5_000 } }, parts: [] },
    ]
    expect(newestTool(reprompted)).toEqual({
      status: "running",
      start: now - STUCK_TOOL_MS - 30_000,
      command: "sleep 500",
    })
    expect(stalledToolStart(reprompted, now)).toBeNull()
  })

  test("a live tool running inside the newest message is not stale", () => {
    const now = 10_000_000
    const live = {
      info: { time: { created: now - STUCK_TOOL_MS - 2_000 } },
      parts: [
        {
          type: "tool",
          state: {
            status: "running",
            time: { start: now - STUCK_TOOL_MS },
            input: { command: "sleep 500" },
          },
        },
      ],
    }
    expect(stalledToolStart([live], now)).toBe(now - STUCK_TOOL_MS)
  })

  test("messages without timestamps never count as stale", () => {
    const now = 10_000_000
    const start = now - STUCK_TOOL_MS - 1
    expect(stalledToolStart([running(start, "sleep 500")], now)).toBe(start)
    expect(newestMessageTime(["nope"])).toBe(0)
    expect(newestMessageTime(null)).toBe(0)
  })
})
