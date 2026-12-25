import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "../packages/db/src"
import { PlanError, previewScalingPlan, readScalingPlan } from "./scaling-plan"

const example = join(import.meta.dir, "../deploy/scaling.example.json")
const source = readFileSync(example, "utf8")
const plan = JSON.parse(source)
const preview = (options: Record<string, unknown>) =>
  previewScalingPlan(JSON.stringify({ ...plan, ...options }))

test("example separates retained costs from VM hours and fits the placement registry", () => {
  const report = readScalingPlan(example)
  expect(report).toEqual(preview({}))
  expect(report.monthly).toEqual({
    baseline: "35.000000",
    warm: "35.000000",
    maximum: "89.000000",
    budget: "100.000000",
  })
  expect(report.budgetReachedAt).toBeNull()
  expect(report.belowBudgetNodes).toBe(1)
  expect(report.pool?.monthlyPerNode).toBe("54.000000")
  const db = openDatabase(":memory:")
  try {
    const { placement } = db
    for (const node of report.manual) placement.register(node)
    if (!report.pool) throw Error("Missing example pool")
    placement.register({
      id: "extra",
      region: report.region,
      ...report.pool.capacity,
    })
    placement.quota("worker", 1, 1)
    const request = {
      kind: "worker" as const,
      generation: "trial",
      workload: "trial",
      owner: "alice",
      region: report.region,
      pinnedNode: "extra",
      cpuMillis: 2000,
      memoryMiB: 512,
      diskMiB: 128,
      volumes: [],
    }
    expect(placement.reserve(request, ["extra"]).placement.node).toBe("extra")
  } finally {
    db.close()
  }
})

test("single and manual-only hosted modes have no replaceable costs", () => {
  const single = preview({
    mode: "single",
    manual: plan.manual.slice(0, 1),
    pool: null,
  })
  expect(single.monthly.maximum).toBe("15.000000")
  expect(single.pool).toBeNull()
  const hosted = preview({
    mode: "hosted",
    pool: null,
    fixedMonthlyMicros: { ...plan.fixedMonthlyMicros, control: 12000000 },
  })
  expect(hosted.monthly.warm).toBe("47.000000")
  expect(hosted.belowBudgetNodes).toBe(0)
})

test("freeze at equality for baseline, warm and peak including the last micro", () => {
  const pool = { ...plan.pool, warm: 1, max: 3 }
  for (const [budgetMicros, stage, count] of [
    [1, "baseline", 0],
    [35000000, "baseline", 0],
    [89000000, "warm", 0],
    [89000001, "maximum", 1],
    [197000000, "maximum", 2],
    [197000001, null, 3],
  ] as const) {
    const result = preview({ pool, budgetMicros })
    expect(result.budgetReachedAt).toBe(stage)
    expect(result.belowBudgetNodes).toBe(count)
    expect(result.monthly.warm).toBe("89.000000")
    expect(result.monthly.maximum).toBe("197.000000")
  }
})

test("month length and large totals use exact arithmetic", () => {
  for (const days of [28, 29, 30, 31]) {
    const r = preview({ days, pool: { ...plan.pool, hourlyMicros: 1 } })
    expect(r.pool?.monthlyPerNode).toBe(`0.000${days * 24}`)
  }
  const r = preview({
    pool: { ...plan.pool, hourlyMicros: Number.MAX_SAFE_INTEGER, max: 128 },
  })
  expect(r.monthly.maximum).toBe("830103483316964.730560")
  expect(r.belowBudgetNodes).toBe(0)
})

test("reject missing, unrecognized, inconsistent and out-of-range settings", () => {
  const { pool, manual } = plan
  for (const change of [
    { version: 2 },
    { mode: "unknown" },
    { region: "/etc" },
    { currency: "CAD " },
    { days: 27 },
    { days: 32 },
    { budgetMicros: 0 },
    { budgetMicros: 2 ** 53 },
    { mode: "single" },
    { mode: "single", pool: null },
    { manual: [] },
    { manual: [manual[0], manual[0]] },
    { manual: Array(129).fill(manual[0]) },
    { manual: [{ ...manual[0], id: "*" }] },
    { fixedMonthlyMicros: { ...plan.fixedMonthlyMicros, network: undefined } },
    { fixedMonthlyMicros: { ...plan.fixedMonthlyMicros, backups: -1 } },
    { manual: [{ ...manual[0], token: "hidden" }] },
    { pool: false },
    ...[
      { max: 0 },
      { max: 129 },
      { warm: 2 },
      { warm: -1 },
      { hourlyMicros: 0 },
      { flavor: "" },
      { hourlyMicros: 0.1 },
    ].map((o) => ({ pool: { ...pool, ...o } })),
  ])
    expect(() => preview(change)).toThrow(PlanError)
})

test("both manual and pooled capacity need room for the permitted workload types", () => {
  for (const change of [
    { kinds: [] },
    { kinds: ["site"] },
    { kinds: ["worker", "worker"] },
    { cpuMillis: 1999 },
    { memoryMiB: 1023 },
    { volumeSlots: 0 },
    { diskMiB: -1 },
    { diskMiB: 0 },
    { cpuMillis: 2 ** 31 },
    { kinds: ["worker"], memoryMiB: 511 },
    { kinds: ["desktop"], volumeSlots: 1 },
    { kinds: ["desktop"], cpuMillis: 999 },
    { kinds: ["desktop"], memoryMiB: 1023 },
    { kinds: ["sandbox"], cpuMillis: 999 },
    { kinds: ["memory"], volumeSlots: 0 },
  ]) {
    const capacity = { ...plan.pool.capacity, ...change }
    expect(() => preview({ pool: { ...plan.pool, capacity } })).toThrow(
      PlanError,
    )
    expect(() =>
      preview({ manual: [{ ...plan.manual[0], capacity }] }),
    ).toThrow(PlanError)
  }
  expect(() =>
    preview({ pool: { ...plan.pool, capacity: plan.manual[0].capacity } }),
  ).toThrow(PlanError)
})

test("a sandbox fits exactly one scratch slot with positive disk", () => {
  const capacity = {
    kinds: ["sandbox" as const],
    cpuMillis: 1000,
    memoryMiB: 1024,
    diskMiB: 1,
    volumeSlots: 1,
  }
  const report = preview({
    manual: [{ ...plan.manual[0], capacity }],
    pool: { ...plan.pool, capacity },
  })
  expect(report.manual[0]).toMatchObject(capacity)
  expect(report.pool?.capacity).toEqual(capacity)
})

test("ambiguous, oversized and malformed plans fail without revealing input", () => {
  for (const text of [
    '{"secret":"private"',
    source.replace('"version"', '"budgetMicros":1,"version"'),
    source.replace('"mode"', '"__proto__":{},"mode"'),
    source.replace("75000", "75000.000000000000001"),
    source.replace("75000", "75e3"),
    source.replace("75000", "-0"),
    source.replace('"currency"', '"curr\\u0065ncy"'),
    " ".repeat(65536) + source,
  ])
    expect(() => previewScalingPlan(text)).toThrow(PlanError)
})

test("setup handles plans before Docker or quick start and redacts input on failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-plan-"))
  const path = join(dir, "private.json")
  function run(...args: string[]) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "setup.ts"),
        ...args,
      ],
      {
        cwd: dir,
        env: { OPEN_BOT_IN_DOCKER: "1", OPEN_BOT_QUICK: "1", PATH: dir },
        timeout: 5000,
      },
    )
    return {
      code: result.exitCode,
      out: result.stdout.toString(),
      error: result.stderr.toString(),
    }
  }
  try {
    const flag = "--scaling-plan"
    const ok = run(flag, example)
    expect(ok.code).toBe(0)
    expect(JSON.parse(ok.out)).toEqual(readScalingPlan(example))
    expect(ok.error).toBe("")
    writeFileSync(path, JSON.stringify({ ...plan, budgetMicros: 1 }))
    const frozen = run(flag, path)
    expect(frozen.code).toBe(3)
    expect(JSON.parse(frozen.out).budgetReachedAt).toBe("baseline")
    writeFileSync(path, JSON.stringify({ ...plan, private: "private" }))
    for (const args of [
      [flag],
      [flag, path],
      [flag, dir],
      [flag, `${path}-missing`],
      [flag, "--quick"],
      ["--custom", flag, path],
      [flag, path, "--quick"],
      ["--scaling-plan=private"],
    ]) {
      const result = run(...args)
      expect(result.code).toBe(2)
      expect(result.out).toBe("")
      expect(result.error).not.toContain("private")
    }
    expect(run("--help").out).toContain(flag)
    expect(run("--quick").code).toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
