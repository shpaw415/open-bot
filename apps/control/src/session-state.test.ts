import { expect, test } from "bun:test"
import { parseSessionStatusMap, sessionObservation } from "./session-state"

test("status maps reject error envelopes and malformed rows", () => {
  for (const value of [
    null,
    [],
    { error: "failed" },
    { id: null },
    { id: { type: 1 } },
  ])
    expect(parseSessionStatusMap(value)).toBeNull()
  expect(parseSessionStatusMap({})).toEqual({})
  expect(parseSessionStatusMap({ id: { type: "busy" } })).not.toBeNull()
})

test("unavailable status cannot turn pending work into idle or busy", () => {
  const finished = { info: { role: "assistant", finish: "stop" } }
  const prompt = { info: { role: "user", time: { created: Date.now() } } }
  expect(sessionObservation(null, "id", [finished])).toMatchObject({
    state: "idle",
    running: false,
    source: "messages",
  })
  expect(sessionObservation(null, "id", [finished, prompt])).toMatchObject({
    state: "unknown",
    running: null,
  })
  expect(sessionObservation({}, "id", [finished, prompt])).toMatchObject({
    state: "starting",
    running: true,
  })
  expect(
    sessionObservation({ id: { type: "busy" } }, "id", [finished]),
  ).toMatchObject({ state: "busy", source: "live" })
  expect(sessionObservation({}, "id", null)).toMatchObject({
    state: "unknown",
    running: null,
  })
})
