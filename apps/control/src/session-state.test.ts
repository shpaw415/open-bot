import { expect, spyOn, test } from "bun:test"
import {
  fetchSessionStatusMap,
  parseSessionStatusMap,
  type SessionStatusMap,
  sessionObservation,
} from "./session-state"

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
test("only a verified inactive member with an overdue missing brief needs relaunch", () => {
  const at = Date.now() - 600001
  expect(sessionObservation({}, "m", [], at)).toMatchObject({
    state: "never_started",
    running: false,
    relaunch: 'ob-thread post m "<the brief>"',
  })
  expect(sessionObservation({}, "m", [], 0).state).toBe("starting")
  expect(sessionObservation({}, "m", [], Date.now()).state).toBe("starting")
  expect(sessionObservation(null, "m", [], at).state).toBe("unknown")
  expect(sessionObservation({}, "m", null, at).state).toBe("unknown")
  expect(sessionObservation({ m: { type: "busy" } }, "m", [], at).state).toBe(
    "busy",
  )
})

test("#576 only plugin reviews require a complete stop before reporting idle", () => {
  const resume = "ob-plugin council resume DIR"
  const maps: SessionStatusMap[] = [{}, { m: { type: "idle" } }]
  for (const map of maps) {
    for (const partial of [
      { finish: "stop" },
      { time: { completed: Date.now() } },
    ]) {
      const messages = [{ info: { role: "assistant", ...partial } }]
      expect(sessionObservation(map, "m", messages).state).toBe("idle")
      expect(
        sessionObservation(map, "m", messages, Date.now(), resume).state,
      ).toBe("starting")
      expect(
        sessionObservation(map, "m", messages, Date.now() - 121_000, resume)
          .state,
      ).toBe("stalled")
      expect(
        sessionObservation(null, "m", messages, Date.now(), resume).state,
      ).toBe("unknown")
    }
    const final = [
      {
        info: {
          role: "assistant",
          finish: "stop",
          time: { completed: Date.now() },
        },
      },
    ]
    expect(sessionObservation(map, "m", final, null, resume).state).toBe("idle")
  }
})

test("each rejected desktop status read releases its body before retry", async () => {
  let released = 0
  const send = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          cancel() {
            released++
            return new Promise<void>(() => {})
          },
        }),
        { status: 503 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ run: { type: "busy" } }))
  try {
    expect(await fetchSessionStatusMap("http://status.test", {})).toEqual({
      run: { type: "busy" },
    })
    expect(released).toBe(1)
    expect(send.mock.calls.map(([, init]) => init?.redirect)).toEqual([
      "error",
      "error",
    ])
  } finally {
    send.mockRestore()
  }
})
