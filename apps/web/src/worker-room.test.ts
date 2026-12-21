import { expect, test } from "bun:test"
import { applyRoomBatches } from "./worker-room"

const snapshot = Object.freeze({ sequence: 40, count: 8 })
const batch = (sequence: number, value: number) => ({
  sequence,
  events: [{ type: "count", value }],
})

test("advance once per complete batch across retried pages and alarm resets", () => {
  const first = batch(41, 9)
  const state = applyRoomBatches(snapshot, [batch(40, 1), first, batch(41, 99)])
  expect(state).toEqual({ sequence: 41, count: 9 })
  expect(applyRoomBatches(state, [first])).toBe(state)
  expect(applyRoomBatches(state, [first, batch(42, 0)])).toEqual({
    sequence: 42,
    count: 0,
  })
  expect(snapshot).toEqual({ sequence: 40, count: 8 })
})

test("stop at a gap or partial batch and resume from the last complete one", () => {
  const first = batch(41, 9)
  const second = batch(42, 10)
  const third = batch(43, 11)
  for (const invalid of [
    third,
    undefined,
    null,
    { sequence: 42 },
    { sequence: 42, events: [] },
    { sequence: 42, events: [...second.events, ...third.events] },
    { sequence: 42, events: [{ type: "count" }] },
    { sequence: 42, events: [{ type: "delta", value: 1 }] },
    { sequence: 42, events: [{ ...second.events[0], extra: 1 }] },
    { ...second, partial: true },
    batch(42, -1),
    batch(42, 1.5),
    batch(42, NaN),
    batch(42, Number.MAX_SAFE_INTEGER + 1),
    batch(42.5, 1),
  ]) {
    const state = applyRoomBatches(snapshot, [first, invalid, second, third])
    expect(state).toEqual({ sequence: 41, count: 9 })
    expect(applyRoomBatches(state, [second, third])).toEqual({
      sequence: 43,
      count: 11,
    })
  }
})

test("invalid and oversized pages never change the cursor", () => {
  const full = Array.from({ length: 128 }, (_, i) => batch(41 + i, i))
  expect(applyRoomBatches(snapshot, full)).toEqual({
    sequence: 168,
    count: 127,
  })
  const first = batch(41, 9)
  for (const page of [
    undefined,
    {},
    first,
    JSON.stringify([first]).slice(0, -1),
    Array(129).fill(first),
  ])
    expect(applyRoomBatches(snapshot, page)).toBe(snapshot)
})

test("a grouped replay advances through a reset only after the entire frame validates", () => {
  const events = [9, 0, 1].map((value) => ({ type: "count", value }))
  const frame = { sequence: 43, events }
  const applied = applyRoomBatches(snapshot, [frame])
  expect(applied).toEqual({ sequence: 43, count: 1 })
  expect(applyRoomBatches(applied, [frame])).toBe(applied)
  for (const invalid of [
    { sequence: 43, events: events.slice(0, 2) },
    {
      sequence: 43,
      events: [events[0], { type: "count", value: -1 }, events[2]],
    },
    { sequence: 49, events: [...events, ...events, ...events] },
  ])
    expect(applyRoomBatches(snapshot, [invalid])).toBe(snapshot)
})
