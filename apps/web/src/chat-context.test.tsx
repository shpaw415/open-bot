import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { applyMessageDelta, type ChatMessage, visibleText } from "./chat-view"
import { chatContext } from "./chat-context"
import { ContextMeter, ContextStatus } from "./ContextMeter"
import trace from "../../../scripts/chat-context-trace.json"

const model = { providerID: "native", modelID: "tiny" }
const budget = { usable: 10000, context: 12000, auto: true, estimated: false }
const catalog = [{ ...model, budget }]
const step = (total: number) => ({
  info: { ...model, role: "assistant", finish: "stop", tokens: { total } },
})
const read = (rows: ChatMessage[], busy = false) =>
  chatContext(rows, catalog, "native/tiny", busy, true)

test("step counts are not cumulative, only actual full usage is red", () => {
  expect(read([])).toEqual({ state: "empty", percent: 0 })
  for (const [count, percent, state] of [
    [7900, 79, "normal"],
    [8000, 80, "warning"],
    [9999, 99, "warning"],
    [10000, 100, "full"],
    [12000, 100, "full"],
  ] as const)
    expect(read([step(9000), step(count)])).toMatchObject({
      percent,
      state,
      used: count,
    })
  const tokens = {
    input: 4000,
    output: 1000,
    reasoning: 500,
    cache: { read: 1000, write: 500 },
    total: 0,
  }
  expect(read([{ info: { ...step(1).info, tokens } }]).percent).toBe(65)
  expect(
    read([{ info: { ...step(1).info, tokens: { ...tokens, total: 7000 } } }])
      .percent,
  ).toBe(70)
  for (const count of [NaN, 0, -2, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])
    expect(read([step(9000), step(count)]).state).toBe("unknown")
  expect(read([step(4500), { info: { role: "assistant" } }]).percent).toBe(45)
  expect(
    chatContext([step(300)], catalog, "other/model", false, true).state,
  ).toBe("unknown")
  expect(chatContext([step(300)], catalog, "", false, false).state).toBe(
    "unknown",
  )
  expect(chatContext([step(300)], [], "", false, true)).toMatchObject({
    state: "unknown",
    used: 300,
  })
})

test("captured native flow resets only after a real resumed measurement", () => {
  let rows: ChatMessage[] = []
  for (const [i, event] of trace.slice(0, -1).entries()) {
    rows = applyMessageDelta(rows, event)!
    expect(read(rows, true).state).toBe(
      (
        [
          "full",
          "full",
          "automatic",
          "automatic",
          "pending",
          "pending",
          "pending",
          "normal",
        ] as const
      )[i]!,
    )
  }
  expect(read(rows).percent).toBe(15)
  const cycle = rows.slice(1, 4)
  const request = cycle[0]!
  const summary = cycle[1]!
  expect(read([summary]).state).toBe("unknown")
  expect(read([request]).state).toBe("stopped")
  expect(
    read([{ ...request, parts: [{ type: "compaction", auto: false }] }], true)
      .state,
  ).toBe("manual")
  expect(
    read([request, { info: { ...summary.info, parentID: "wrong" } }]).state,
  ).toBe("unknown")
  expect(read([...rows, request], true).state).toBe("automatic")
  for (const name of ["MessageAbortedError", "APIError"]) {
    const failed = {
      info: { ...summary.info, error: { name } },
      parts: [{ type: "text", text: "internal summary" }],
    }
    expect(read([request, failed]).state).toBe(
      name === "APIError" ? "failed" : "stopped",
    )
    expect(visibleText(failed)).toBe("")
  }
})

test("accessible English and French details carry source, mode, and progress", () => {
  const value = chatContext(
    [step(8750)],
    [{ ...model, budget: { ...budget, auto: false, estimated: true } }],
    "",
    false,
    true,
  )
  const html = renderToStaticMarkup(<ContextMeter value={value} fr={false} />)
  for (const word of [
    "87%",
    "8,750 / 10,000",
    "Estimated",
    "Automatic compaction off",
    "native/tiny",
    "stroke-dasharray",
  ])
    expect(html).toContain(word)
  expect(renderToStaticMarkup(<ContextMeter value={value} fr />)).toContain(
    "Estimation",
  )
  expect(
    renderToStaticMarkup(<ContextStatus state="automatic" fr />),
  ).toContain("Compactage de la conversation")
})
