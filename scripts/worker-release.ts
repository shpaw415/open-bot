// Operator-side evidence only. Nothing here installs code, opens ingress or grants access.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { desktopImages } from "./worker-gates"

export const gates = [
  "types",
  "ci",
  "legacy",
  "marketplace",
  "workers",
  "bindings",
  "sites",
  "isolation",
  "overlap",
  "orders",
  "ordersLoaded",
  "rooms",
  "roomsLoaded",
  "v2",
  "v2Loaded",
] as const
export type Gate = (typeof gates)[number]
export type Candidate = {
  commit: string
  image: string
  desktopImages: ReturnType<typeof desktopImages>
}
export type Preflight = {
  decision: "awaiting-target" | "hold"
  candidate: Candidate
  run: string
  finished: number
  results: Record<Gate, boolean>
}

const minute = 60000
const day = 24 * 60 * minute
const digest = (s: unknown) =>
  typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s)
const uuid = (s: unknown) =>
  typeof s === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    s,
  )

export function ready(report: Preflight, candidate: Candidate, now: number) {
  return (
    report.decision === "awaiting-target" &&
    uuid(report.run) &&
    Number.isSafeInteger(report.finished) &&
    report.finished <= now &&
    now - report.finished < day &&
    /^[a-f0-9]{40}$/.test(candidate.commit) &&
    digest(candidate.image) &&
    isDeepStrictEqual(
      candidate.desktopImages,
      desktopImages(candidate.desktopImages),
    ) &&
    isDeepStrictEqual(report.candidate, candidate) &&
    gates.every((gate) => report.results?.[gate] === true) &&
    Object.keys(report.results).length === gates.length
  )
}

// One trusted host records the original assessment and consumes it before
// reading any target input. Never release a claim, even on crash or timeout.
export function recordPreflight(dir: string, report: Preflight) {
  if (!uuid(report.run)) throw Error("Invalid run")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, `${report.run}.json`), JSON.stringify(report), {
    flag: "wx",
    mode: 0o600,
  })
}

export function claim(
  dir: string,
  report: Preflight,
  candidate: Candidate,
  now: number,
) {
  if (
    !ready(report, candidate, now) ||
    !isDeepStrictEqual(
      report,
      JSON.parse(readFileSync(join(dir, `${report.run}.json`), "utf8")),
    )
  )
    throw Error("Missing preflight")
  writeFileSync(join(dir, `${report.run}.used`), String(now), {
    flag: "wx",
    mode: 0o600,
  })
}

// An independently supervised target supplies these observations through a
// private pipe. IDs identify one monitored deployment, never a dashboard login.
export type Target = {
  run: string
  candidate: Candidate
  controlImage: string
  owner: string
  target: string
}
export const reviews = [
  "trustedOwner",
  "loadIncidentsResolved",
  "externalDns",
  "externalTls",
  "proxyLimits",
  "rollback",
  "revocation",
  "ownerWorkflow",
] as const
type Setup = {
  scope: Target
  start: number
  checks: Record<(typeof reviews)[number], boolean>
}
export const phases = ["http", "objects", "sockets"] as const
type Traffic = { requests: number; warmP95Ms: number }
export type Interval = {
  scope: Target
  end: number
  phase: (typeof phases)[number]
  traffic: Partial<Record<Interval["phase"], Traffic>>
  peakWorkingBytes: number
  errors: number
  wakes: number
  healthy: boolean
}

function record(value: unknown, keys: readonly string[]) {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

// Require a continuous day, including all prior surfaces after each expansion.
// Wall time binds the source to UTC. A monotonic clock prevents fast-forwarding
// by changing the clock or replaying a day's worth of buffered observations.
export function monitor(
  report: Preflight,
  candidate: Candidate,
  setup: Setup,
  now: number,
  monotonic: number,
) {
  const { scope, start, checks } = setup
  if (
    !ready(report, candidate, now) ||
    !record(setup, ["scope", "start", "checks"]) ||
    !record(scope, ["run", "candidate", "controlImage", "owner", "target"]) ||
    !isDeepStrictEqual(scope.candidate, candidate) ||
    scope.run !== report.run ||
    !digest(scope.controlImage) ||
    !uuid(scope.owner) ||
    !uuid(scope.target) ||
    !Number.isSafeInteger(start) ||
    start < report.finished ||
    start > now ||
    now - start > 5000 ||
    !record(checks, reviews) ||
    !reviews.every((key) => checks[key] === true)
  )
    throw Error("Target review incomplete")

  let stage = -1
  let end = start
  let stopped = false
  return {
    observe(row: Interval, at: number, tick: number) {
      if (stopped) throw Error("Run closed")
      stopped = true // an exception permanently fences this run
      const next = phases.indexOf(row.phase)
      const required = phases.slice(0, next + 1)
      if (
        !isDeepStrictEqual(row.scope, scope) ||
        next < 0 ||
        next < stage ||
        next > stage + 1 ||
        !record(row, [
          "scope",
          "phase",
          "end",
          "traffic",
          "peakWorkingBytes",
          "errors",
          "wakes",
          "healthy",
        ]) ||
        row.end !== end + minute ||
        row.end > at ||
        at - row.end > 15000 ||
        Math.abs(tick - monotonic - (at - now)) > 5000 ||
        !record(row.traffic, required) ||
        row.healthy !== true ||
        !Number.isSafeInteger(row.peakWorkingBytes) ||
        row.peakWorkingBytes <= 0 ||
        row.errors !== 0 ||
        row.wakes !== 0
      )
        throw Error("Invalid or unhealthy interval")
      for (const name of required) {
        const sample = row.traffic[name]
        if (
          !sample ||
          !record(sample, ["requests", "warmP95Ms"]) ||
          !Number.isSafeInteger(sample.requests) ||
          sample.requests < 1 ||
          !Number.isFinite(sample.warmP95Ms) ||
          sample.warmP95Ms <= 0 ||
          sample.warmP95Ms >= 100
        )
          throw Error("Traffic gate failed")
      }
      end = row.end
      stage = next
      const complete = end - start === day
      if (complete && stage !== phases.length - 1)
        throw Error("Incomplete rollout")
      stopped = complete
      return complete ? "review" : "observing"
    },
  }
}
