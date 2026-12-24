import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"
import { workerLimits } from "../apps/control/src/workers/resources"

const limit = 64 * 1024
const kinds = ["desktop", "memory", "worker", "sandbox"] as const
type Kind = (typeof kinds)[number]

// Only fixed field names and array positions may reach the diagnostic channel.
export class PlanError extends Error {}
function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new PlanError(`Invalid scaling plan field ${field}`)
}

function fields<K extends string>(value: unknown, path: string, keys: K[]) {
  check(value && typeof value === "object" && !Array.isArray(value), path)
  for (const key of keys) check(Object.hasOwn(value, key), `${path}.${key}`)
  check(Object.keys(value).length === keys.length, path)
  return value as Record<K, unknown>
}

function integer(value: unknown, path: string, min = 0, max = 0x7fffffff) {
  check(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
    path,
  )
  return value
}

export function label(value: unknown, path: string) {
  check(
    typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(value),
    path,
  )
  return value
}

function micros(value: unknown, path: string, min = 0) {
  return BigInt(integer(value, path, min, Number.MAX_SAFE_INTEGER))
}

export function decimal(amount: bigint) {
  return `${String(amount / 1000000n)}.${String(amount % 1000000n).padStart(6, "0")}`
}

export function capacity(value: unknown, path: string) {
  const c = fields(value, path, [
    "kinds",
    "cpuMillis",
    "memoryMiB",
    "diskMiB",
    "volumeSlots",
  ])
  const allowed = c.kinds
  check(
    Array.isArray(allowed) &&
      allowed.length > 0 &&
      allowed.every((k): k is Kind => kinds.includes(k)) &&
      new Set(allowed).size === allowed.length,
    `${path}.kinds`,
  )
  // Minimum to fit each advertised workload individually. Keep setup free
  // of the sandbox runtime and its installed dependencies.
  const worker = allowed.includes("worker")
  const sandbox = allowed.includes("sandbox")
  const desktop = allowed.includes("desktop")
  const slots = desktop ? 2 : sandbox || allowed.includes("memory") ? 1 : 0
  return {
    kinds: allowed.slice().sort(),
    cpuMillis: integer(
      c.cpuMillis,
      `${path}.cpuMillis`,
      worker ? workerLimits.cpus * 1000 : sandbox || desktop ? 1000 : 1,
    ),
    memoryMiB: integer(
      c.memoryMiB,
      `${path}.memoryMiB`,
      Math.max(
        worker ? workerLimits.memoryMiB : 1,
        sandbox || desktop ? 1024 : 1,
      ),
    ),
    diskMiB: integer(c.diskMiB, `${path}.diskMiB`, sandbox ? 1 : 0),
    volumeSlots: integer(c.volumeSlots, `${path}.volumeSlots`, slots),
  }
}

function poolPlan(value: unknown) {
  if (value === null) return null
  const p = fields(value, "pool", [
    "flavor",
    "hourlyMicros",
    "warm",
    "max",
    "capacity",
  ])
  const max = integer(p.max, "pool.max", 1, 128)
  const size = capacity(p.capacity, "pool.capacity")
  check(!size.kinds.includes("memory"), "pool.capacity.kinds")
  return {
    flavor: label(p.flavor, "pool.flavor"),
    hourly: micros(p.hourlyMicros, "pool.hourlyMicros", 1),
    warm: integer(p.warm, "pool.warm", 0, max),
    max,
    capacity: size,
  }
}

export function parsePlanJson(text: string): unknown {
  try {
    // All accepted labels and keys are ASCII tokens without whitespace.
    // Reject duplicate keys, escaped aliases and lossy numeric conversions.
    if (Buffer.byteLength(text) > limit) throw Error()
    const value = JSON.parse(text)
    if (JSON.stringify(value) !== text.replace(/[ \t\r\n]/g, "")) throw Error()
    return value
  } catch {
    throw new PlanError("Expected a scaling plan in plain JSON up to 64 KiB")
  }
}

export function previewScalingPlan(text: string) {
  const p = fields(parsePlanJson(text), "plan", [
    "version",
    "mode",
    "region",
    "currency",
    "days",
    "budgetMicros",
    "fixedMonthlyMicros",
    "manual",
    "pool",
  ])
  check(p.version === 1, "version")
  const mode = p.mode
  check(mode === "single" || mode === "hosted" || mode === "hybrid", "mode")
  const region = label(p.region, "region")
  check(
    typeof p.currency === "string" && /^[A-Z]{3}$/.test(p.currency),
    "currency",
  )
  const days = integer(p.days, "days", 28, 31)
  const budget = micros(p.budgetMicros, "budgetMicros", 1)
  const fixed = fields(p.fixedMonthlyMicros, "fixedMonthlyMicros", [
    "control",
    "network",
    "storage",
    "backups",
  ])
  let baseline = 0n
  const charges = Object.entries(fixed).map(([key, value]) => {
    const amount = micros(value, `fixedMonthlyMicros.${key}`)
    baseline += amount
    return { item: key, monthly: decimal(amount) }
  })
  check(
    Array.isArray(p.manual) && p.manual.length >= 1 && p.manual.length <= 128,
    "manual",
  )
  const seen = new Set<string>()
  const manual = p.manual.map((node, index) => {
    const path = `manual[${index}]`
    const n = fields(node, path, ["id", "monthlyMicros", "capacity"])
    const id = label(n.id, `${path}.id`)
    check(!seen.has(id), `${path}.id`)
    seen.add(id)
    const amount = micros(n.monthlyMicros, `${path}.monthlyMicros`)
    baseline += amount
    return {
      id,
      region,
      ...capacity(n.capacity, `${path}.capacity`),
      monthly: decimal(amount),
    }
  })
  const pool = poolPlan(p.pool)
  check(mode !== "single" || (manual.length === 1 && !pool), "mode")
  const perNode = (pool?.hourly ?? 0n) * BigInt(24 * days)
  const warm = baseline + perNode * BigInt(pool?.warm ?? 0)
  const maximum = baseline + perNode * BigInt(pool?.max ?? 0)
  // New capacity freezes at equality. Never round the threshold through a float.
  const affordable =
    pool && baseline < budget ? Number((budget - baseline - 1n) / perNode) : 0
  return {
    previewOnly: true,
    mode,
    region,
    currency: p.currency,
    days,
    charges,
    manual,
    pool: pool && {
      ...pool,
      hourly: decimal(pool.hourly),
      monthlyPerNode: decimal(perNode),
    },
    monthly: {
      baseline: decimal(baseline),
      warm: decimal(warm),
      maximum: decimal(maximum),
      budget: decimal(budget),
    },
    belowBudgetNodes: Math.min(pool?.max ?? 0, affordable),
    budgetReachedAt:
      baseline >= budget
        ? "baseline"
        : warm >= budget
          ? "warm"
          : maximum >= budget
            ? "maximum"
            : null,
  }
}

export function readScalingPlan(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw Error()
    const bytes = Buffer.alloc(stat.size + 1)
    if (readSync(fd, bytes) !== stat.size) throw Error()
    return previewScalingPlan(bytes.toString("utf8", 0, stat.size))
  } finally {
    closeSync(fd)
  }
}
