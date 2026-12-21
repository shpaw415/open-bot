import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  claim,
  gates,
  type Interval,
  monitor,
  type Preflight,
  phases,
  ready,
  recordPreflight,
  reviews,
} from "./worker-release"

const start = 1_800_000_000_000
const minute = 60000
const image = `sha256:${"a".repeat(64)}`
const candidate = {
  commit: "b".repeat(40),
  image,
  desktopImages: {
    OPENCODE_IMAGE: image,
    COMPUTER_IMAGE: image,
    VIKING_IMAGE: image,
  },
}
function passed<K extends string>(keys: readonly K[]) {
  return Object.fromEntries(keys.map((k) => [k, true])) as Record<K, boolean>
}
const report: Preflight = {
  decision: "awaiting-target",
  candidate,
  run: crypto.randomUUID(),
  finished: start - 1,
  results: passed(gates),
}
const scope = {
  candidate,
  run: report.run,
  owner: crypto.randomUUID(),
  target: crypto.randomUUID(),
  controlImage: image,
}
const setup = { scope, checks: passed(reviews), start }
function session() {
  return monitor(report, candidate, setup, start, 0)
}
function sample(n: number, phase: Interval["phase"] = "http"): Interval {
  return {
    scope,
    end: start + n * minute,
    phase,
    peakWorkingBytes: 1024,
    healthy: true,
    errors: 0,
    wakes: 0,
    traffic: Object.fromEntries(
      phases
        .slice(0, phases.indexOf(phase) + 1)
        .map((k) => [k, { requests: 60, warmP95Ms: 22 }]),
    ),
  }
}

test("release preflight requires every gate on the same fresh candidate", () => {
  expect(ready(report, candidate, start)).toBeTrue()
  for (const gate of gates)
    expect(
      ready(
        { ...report, results: { ...report.results, [gate]: false } },
        candidate,
        start,
      ),
    ).toBeFalse()
  for (const finished of [start + 1, start - 1440 * minute])
    expect(ready({ ...report, finished }, candidate, start)).toBeFalse()
  expect(
    ready(report, { ...candidate, commit: "c".repeat(40) }, start),
  ).toBeFalse()
  expect(
    ready(
      report,
      {
        ...candidate,
        desktopImages: {
          ...candidate.desktopImages,
          COMPUTER_IMAGE: `sha256:${"d".repeat(64)}`,
        },
      },
      start,
    ),
  ).toBeFalse()
  for (const key of reviews)
    expect(() =>
      monitor(
        report,
        candidate,
        { ...setup, checks: { ...setup.checks, [key]: false } },
        start,
        0,
      ),
    ).toThrow()
})

test("one owner progresses through HTTP, objects and sockets across 1440 observed minutes", () => {
  const run = session()
  for (let n = 1; n <= 1440; n++) {
    const row = sample(n, phases[Math.floor((n - 1) / 480)])
    expect(run.observe(row, row.end, n * minute)).toBe(
      n === 1440 ? "review" : "observing",
    )
  }
  expect(() =>
    run.observe(sample(1441, "sockets"), start + 1441 * minute, 1441 * minute),
  ).toThrow()
})

test("an interrupted or unhealthy pilot cannot resume or skip a phase", () => {
  const good = sample(1)
  for (const invalid of [
    sample(1, "objects"),
    sample(2),
    { ...good, errors: 1 },
    { ...good, wakes: 1 },
    { ...good, healthy: false },
    { ...good, peakWorkingBytes: 0 },
    { ...good, traffic: {} },
    { ...good, private: "never disclose" },
    { ...good, traffic: { http: { requests: 0, warmP95Ms: 1 } } },
    { ...good, traffic: { http: { requests: 1, warmP95Ms: 100 } } },
    ...["owner", "target", "run", "candidate", "controlImage"].map((key) => ({
      ...good,
      scope: { ...scope, [key]: crypto.randomUUID() },
    })),
  ]) {
    const run = session()
    expect(() =>
      run.observe(invalid, invalid.end, invalid.end - start),
    ).toThrow()
    expect(() => run.observe(good, good.end, minute)).toThrow()
  }
  for (const row of [
    good,
    sample(2, "sockets"),
    { ...sample(2, "objects"), traffic: good.traffic },
  ]) {
    const run = session()
    run.observe(good, good.end, minute)
    expect(() => run.observe(row, row.end, row.end - start)).toThrow()
  }
  for (const [at, tick] of [
    [good.end - 1, minute],
    [good.end + 15001, minute + 15001],
    [good.end, 0],
  ])
    expect(() => session().observe(good, at, tick)).toThrow()
})

test("a full day without sockets does not complete the pilot", () => {
  const run = session()
  for (let n = 1; n < 1440; n++)
    run.observe(sample(n), start + n * minute, n * minute)
  expect(() =>
    run.observe(sample(1440, "objects"), start + 1440 * minute, 1440 * minute),
  ).toThrow()
})

test("a held, edited or already consumed preflight cannot start another monitor", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-decision-"))
  try {
    expect(() => claim(dir, report, candidate, start)).toThrow()
    expect(ready({ ...report, decision: "hold" }, candidate, start)).toBeFalse()
    recordPreflight(dir, report)
    expect(() =>
      claim(dir, { ...report, finished: start }, candidate, start),
    ).toThrow()
    claim(dir, report, candidate, start)
    expect(() => claim(dir, report, candidate, start)).toThrow()
    expect(() => recordPreflight(dir, report)).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("release CLI refuses an unpinned checkout or missing report without echoing inputs", () => {
  for (const [args, decision] of [
    [["preflight"], "hold"],
    [["monitor", "/missing/private-marker"], "stop-and-revoke"],
  ] as const) {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "verify-worker-release.ts"),
        ...args,
      ],
      {
        env: { PATH: process.env.PATH, TEST_WORKER_IMAGE: "private-marker" },
      },
    )
    expect(child.exitCode).toBe(1)
    expect(child.stderr.toString()).toBe("")
    expect(JSON.parse(child.stdout.toString())).toEqual({ decision })
  }
})
