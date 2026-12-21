import { expect, test } from "bun:test"
import { orderDiagnostics, roomDiagnostics } from "./worker-diagnostics"
import {
  checkRoomReport,
  desktopImages,
  verifyOrderSamples,
  workerGates,
} from "./worker-gates"
import { summarize } from "./worker-metrics"
import { checkOverlap, checkWindow, failureTrace } from "./worker-overlap"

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
  starts: 21,
  startupMs: sample(21, 450),
  commitMs: sample(129, 5),
  fanoutMs: sample(129, 0),
  queueMs: sample(129, 1),
  image: "same",
  failures: 0,
  desktop: zero,
  afterReopen: zero,
  warmMs: sample(100, 80),
  coldMs: sample(20, 600),
  idlePssMiB: sample(20, 120),
  evictionMs: sample(20, 2100),
}
const dedicated = {
  ...shared,
  placement: "dedicated",
  starts: 42,
  idlePssMiB: sample(20, 155),
}
test("release comparisons require same-image observations and complete sample counts", () => {
  expect(() => workerGates(desktop, [shared])).toThrow()
  for (const invalid of [
    { evictionMs: sample(19, 2100) },
    { starts: 41 },
    { commitMs: sample(128, 3) },
  ])
    expect(() =>
      workerGates(desktop, [shared, { ...dedicated, ...invalid }]),
    ).toThrow()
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

test("a skipped, duplicate or wrong-image room benchmark cannot pass verification", () => {
  const row = JSON.stringify({
    roomSize: 16,
    version: 1,
    paced: true,
    image: "reviewed",
    starts: 1,
    desktop: zero,
    elapsedMs: 62000,
    messagesPerSecond: 2,
    startupMs: sample(1, 500),
    commitMs: sample(125, 3),
    queueMs: sample(125, 0),
    fanoutMs: sample(125, 1),
    warmMs: sample(124, 55),
  })
  const check = (text: string) => checkRoomReport(text, "paced", "reviewed")
  expect(() => check(`bun test\n${row}\n`)).not.toThrow()
  for (const bad of [
    "",
    "(skip)",
    `${row}\n${row}`,
    row.replace("reviewed", "other"),
    row.replace("124", "123"),
    ...[
      { elapsedMs: 58000 },
      { messagesPerSecond: 1.89 },
      { warmMs: sample(124, 100) },
      { fanoutMs: undefined },
      { queueMs: { n: 125, p50: 0, p95: null } },
      { desktop: { ...zero, wake: 1 } },
    ].map((fields) => JSON.stringify({ ...JSON.parse(row), ...fields })),
  ])
    expect(() => check(bad)).toThrow()
  expect(() => checkRoomReport(row, "paced", "reviewed", 2)).toThrow()
  expect(() => checkRoomReport(row, "16", "reviewed")).toThrow()
})

test("eviction runs require paired socket and control samples", () => {
  const row = {
    roomSize: 8,
    version: 1,
    paced: false,
    image: "reviewed",
    starts: 20,
    desktop: zero,
    coldMs: sample(20, 300),
    warmMs: sample(100, 45),
    startupMs: sample(20, 200),
    commitMs: sample(120, 5),
    queueMs: sample(120, 1),
    fanoutMs: sample(120, 0),
    idleControlMiB: sample(5, 75),
    idleRoomMiB: sample(5, 76),
    addedKiBPerSocket: [1, 2, -3, 4, 5],
  }
  const check = (changes: object) =>
    checkRoomReport(JSON.stringify({ ...row, ...changes }), "8", "reviewed")
  expect(() => check({})).not.toThrow()
  for (const bad of [
    { addedKiBPerSocket: "12345" },
    { idleControlMiB: undefined },
    { idleRoomMiB: sample(4, 20) },
  ])
    expect(() => check(bad)).toThrow()
})

test("release timings keep the single baseline and pin all desktop images", () => {
  const single = { ...shared, placement: "single" }
  verifyOrderSamples([shared, dedicated, single], "same")
  for (const reports of [
    [shared, dedicated],
    [shared, dedicated, { ...single, image: "other" }],
    [shared, dedicated, { ...single, coldMs: sample(1, 1) }],
  ])
    expect(() => verifyOrderSamples(reports, "same")).toThrow()
  const digest = `sha256:${"a".repeat(64)}`
  const images = {
    OPENCODE_IMAGE: digest,
    COMPUTER_IMAGE: digest,
    VIKING_IMAGE: digest,
  }
  expect(desktopImages({ ...images, unrelated: "private" })).toEqual(images)
  expect(() => desktopImages({ ...images, VIKING_IMAGE: "latest" })).toThrow()
})

function evidence() {
  const image = `sha256:${"a".repeat(64)}`
  const windows = (["duplicates", "distinct", "2", "8"] as const).map(
    (scenario, i) => {
      const room = i > 1
      const began = (i + 1) * 1000
      const entries = Array.from(
        { length: room ? 6 : i === 0 ? 16 : 8 },
        (_, j) => {
          const write = i !== 0 || j === 0
          const starts = Number(i !== 1 && j === 0)
          return {
            at: began + 50,
            elapsedMs: 100,
            queueMs: 0,
            starts,
            startupMs: starts * 10,
            status: 200,
            depth: room || !write ? 0 : 2,
            stage: write ? ("notified" as const) : ("lookup" as const),
            commitMs: write ? 1 : undefined,
            fanoutMs: write ? 0 : undefined,
            secret: "private",
          }
        },
      )
      return {
        scenario,
        began,
        running: began + 20,
        ended: began + 500,
        flushes: [began + 70],
        entries,
      }
    },
  )
  return {
    image,
    desktopImages: {
      OPENCODE_IMAGE: image,
      COMPUTER_IMAGE: image,
      VIKING_IMAGE: image,
    },
    windows,
    pressure: {
      elapsedMs: 5000,
      flushMs: { n: 50, p50: 1, p95: 2, max: 3, secret: "private" },
    },
  }
}
test("overlap requires four distinct desktop starts with disk flushes during the requests", () => {
  const report = evidence()
  expect(JSON.stringify(checkOverlap(report, report.image))).not.toContain(
    "private",
  )
  expect(() => checkOverlap(report, "other")).toThrow()
  const [duplicates, distinct, two, eight] = report.windows
  for (const window of [
    { ...two, running: two.began + 60 },
    { ...duplicates, ended: duplicates.began + 80 },
    { ...distinct, flushes: [] },
    { ...eight, flushes: [eight.began + 160] },
    { ...two, flushes: [two.began + 35] },
    { ...two, entries: two.entries.slice(1) },
  ])
    expect(() => checkWindow(window)).toThrow()
  report.windows[3] = two
  expect(() => checkOverlap(report, report.image)).toThrow()
})
test("overlap requires exact runner starts, transaction counts and fan-out", () => {
  for (const [i, change] of [
    [0, { starts: 0, startupMs: 0 }],
    [1, { starts: 1, startupMs: 2 }],
    [2, { depth: 2 }],
    [3, { status: 503 }],
    [0, { commitMs: undefined }],
    [1, { fanoutMs: undefined }],
    [2, { startupMs: 0 }],
    [3, { elapsedMs: NaN }],
  ] as const) {
    const window = evidence().windows[i]
    Object.assign(window.entries[0], change)
    expect(() => checkWindow(window)).toThrow()
  }
})
test("failed overlap diagnostics discard test logs, credentials and unknown stages", () => {
  const line = JSON.stringify({
    failedOverlap: "distinct",
    entries: [{ stage: "invoke", status: 503, secret: "private" }],
  })
  expect(JSON.stringify(failureTrace(`private\n${line}`))).toBe(
    '{"failedOverlap":"distinct","entries":[{"stage":"invoke","status":503}]}',
  )
  expect(() => failureTrace(line.replace("invoke", "private"))).toThrow()
  expect(() => failureTrace(line.replace("503", '"private"'))).toThrow()
  expect(failureTrace(`${line}\n${line}`)).toBeUndefined()
})

test("room diagnostics retain a failed command or missed timing gate without raw fields", () => {
  const row = {
    roomTrace: "2",
    slow: [],
    phase: "client",
    elapsedMs: 33000,
    desktopCalls: 0,
    version: 1,
    attempts: 1,
    starts: 1,
    secret: "private",
    entries: [{ stage: "invoke", status: 503, secret: "private" }],
  }
  const failed = JSON.stringify(row)
  const slow = JSON.stringify({ ...row, roomTrace: "8", warmP95Ms: 108 })
  const result = roomDiagnostics(`private\n${failed}\n${slow}`)
  expect(result[0].entries[0]).toMatchObject({ stage: "invoke", status: 503 })
  expect(result[1].warmP95Ms).toBe(108)
  expect(JSON.stringify(result)).not.toContain("private")
  for (const change of [
    { entries: [] },
    { version: 3 },
    { roomTrace: "private" },
    { slow: [{ stage: "private" }] },
    { phase: "private" },
    { desktopCalls: "private" },
    { attempts: -1 },
    { warmP95Ms: "private" },
    { entries: [{ status: "private" }] },
  ])
    expect(() =>
      roomDiagnostics(JSON.stringify({ ...row, ...change })),
    ).toThrow()
})

test("order diagnostics retain failures and named gates only", () => {
  const row = {
    orderTrace: "shared",
    slow: [],
    phase: "burst",
    warm: 100,
    cold: 20,
    burst: 1,
    failures: 7,
    entries: [{ stage: "retired", secret: "private" }],
  }
  const output =
    JSON.stringify(row) +
    '\n{"gates":{"successful":false,"noWake":true,"warm":true,"cold":true,"idle":true,"private":false}}'
  const report = orderDiagnostics(output)
  expect(report.missed).toEqual(["successful"])
  expect(report.orders[0].entries[0].stage).toBe("retired")
  expect(JSON.stringify(report)).not.toContain("private")
  expect(() => orderDiagnostics(output.replace("retired", "private"))).toThrow()
})
