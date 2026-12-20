import { expect, test } from "bun:test"
import { workerGates } from "./worker-gates"
import { summarize } from "./worker-metrics"

const sample = (n: number, value: number) => summarize(Array(n).fill(value))
const desktop = {
  wakeMs: sample(20, 8000),
  desktopPssMiB: sample(3, 400),
  failures: 0,
}
const zero = {
  lifecycle: 0,
  wake: 0,
  ensurePage: 0,
  spawn: 0,
  touch: 0,
  start: 0,
  exec: 0,
  pageWake: 0,
}
const shared = {
  placement: "shared",
  image: "same",
  failures: 0,
  desktop: zero,
  afterReopen: zero,
  warmMs: sample(100, 80),
  coldMs: sample(20, 600),
  idlePssMiB: sample(20, 120),
}
const dedicated = {
  ...shared,
  placement: "dedicated",
  idlePssMiB: sample(20, 155),
}
test("release comparisons require same-image observations and complete sample counts", () => {
  expect(() => workerGates(desktop, [shared])).toThrow()
  expect(() =>
    workerGates(desktop, [shared, { ...dedicated, image: "other" }]),
  ).toThrow()
  expect(() =>
    workerGates({ ...desktop, wakeMs: sample(19, 8000) }, [shared, dedicated]),
  ).toThrow()
  expect(() =>
    workerGates(desktop, [shared, { ...dedicated, warmMs: sample(99, 50) }]),
  ).toThrow()
  expect(summarize(Array.from({ length: 20 }, (_, i) => 20 - i))).toEqual({
    n: 20,
    p50: 10,
    p95: 19,
    max: 20,
  })
})
test("a tie misses each strict gate and a wake after reopening also blocks release", () => {
  expect(
    Object.values(workerGates(desktop, [shared, dedicated])).every(Boolean),
  ).toBe(true)
  const bad = {
    ...dedicated,
    failures: 1,
    afterReopen: { ...zero, touch: 1 },
    warmMs: sample(100, 100),
    coldMs: desktop.wakeMs,
    idlePssMiB: shared.idlePssMiB,
  }
  expect(workerGates(desktop, [shared, bad])).toEqual({
    successful: false,
    noWake: false,
    warm: false,
    cold: false,
    idle: false,
  })
})
