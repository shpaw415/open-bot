// Only bounded host observations cross the release report boundary.
import type { workerAudit } from "../apps/control/src/workers/audit"
import { workerStages } from "../apps/control/src/workers/stages"

type Entry = Omit<
  ReturnType<ReturnType<typeof workerAudit>["recent"]>[number],
  "id" | "trigger"
>
export function trace({
  at,
  elapsedMs,
  status,
  stage,
  depth,
  queueMs,
  starts,
  startupMs,
  commitMs,
  fanoutMs,
}: Entry) {
  return {
    at,
    elapsedMs,
    status,
    stage,
    depth,
    queueMs,
    starts,
    startupMs,
    commitMs,
    fanoutMs,
  }
}

export function duration(n: unknown) {
  return typeof n === "number" && Number.isFinite(n) && n >= 0
}
// Cold launches, denials and lost calls have separate counts or traces.
// Preserve paired host timings for the slowest completed warm requests.
export function slowWarm(entries: Entry[]) {
  return entries
    .filter((e) => e.status === 200 && e.starts === 0 && e.stage === "notified")
    .sort((a, b) => (b.elapsedMs ?? 0) - (a.elapsedMs ?? 0))
    .slice(0, 6)
    .map(trace)
}

function safeSlow(entries: Entry[]) {
  if (!Array.isArray(entries) || entries.length > 6)
    throw Error("Invalid latency observations")
  return safeEntries(entries)
}

export function safeEntries(entries: Entry[]) {
  return entries.map((e) => {
    const { stage, ...numbers } = trace(e)
    if (
      (stage !== undefined && !workerStages.includes(stage)) ||
      !Object.values(numbers).every((n) => n === undefined || duration(n))
    )
      throw Error("Invalid diagnostic")
    return { stage, ...numbers }
  })
}

export function orderDiagnostics(output: string) {
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith('{"orderTrace":'))
  if (lines.length > 3) throw Error("Too many order reports")
  const orders = lines.map((line) => {
    if (line.length > 8192) throw Error("Invalid order report")
    const {
      orderTrace,
      phase,
      failures,
      cold,
      warm,
      burst,
      warmP95Ms,
      entries,
      slow,
    } = JSON.parse(line)
    if (
      !["shared", "dedicated", "single"].includes(orderTrace) ||
      !["setup", "trials", "restart", "burst", "metrics", "complete"].includes(
        phase,
      ) ||
      ![cold, warm, burst, failures].every(
        (n) => Number.isSafeInteger(n) && n >= 0 && n <= 129,
      ) ||
      (warmP95Ms !== undefined && !duration(warmP95Ms)) ||
      !Array.isArray(entries) ||
      entries.length > 8
    )
      throw Error("Invalid order diagnostic")
    return {
      orderTrace,
      phase,
      failures,
      cold,
      warm,
      burst,
      warmP95Ms,
      entries: safeEntries(entries),
      slow: safeSlow(slow),
    }
  })
  const line = output.split("\n").find((line) => line.startsWith('{"gates":'))
  const gates = line ? JSON.parse(line).gates : undefined
  const missed = line
    ? ["successful", "noWake", "warm", "cold", "idle"].filter(
        (key) => gates?.[key] !== true,
      )
    : undefined
  return { orders, missed }
}

export function roomDiagnostics(output: string) {
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith('{"roomTrace":'))
  if (lines.length > 4) throw Error("Too many room reports")
  return lines.map((line) => {
    if (line.length > 8192) throw Error("Invalid room report")
    const {
      roomTrace,
      phase,
      elapsedMs,
      desktopCalls,
      version,
      attempts,
      starts,
      warmP95Ms,
      messagesPerSecond,
      slow,
      entries,
    } = JSON.parse(line)
    if (
      !["2", "8", "16", "paced"].includes(roomTrace) ||
      ![1, 2].includes(version) ||
      !["setup", "client", "metrics", "cleanup", "complete"].includes(phase) ||
      !duration(elapsedMs) ||
      !Number.isSafeInteger(desktopCalls) ||
      desktopCalls < 0 ||
      ![attempts, starts].every(
        (n) => Number.isSafeInteger(n) && n >= 0 && n <= 125,
      ) ||
      ![warmP95Ms, messagesPerSecond].every(
        (n) => n === undefined || duration(n),
      ) ||
      !Array.isArray(entries) ||
      entries.length !== Math.min(attempts, 6)
    )
      throw Error("Invalid room diagnostic")
    return {
      roomTrace,
      phase,
      elapsedMs,
      desktopCalls,
      version,
      attempts,
      starts,
      warmP95Ms,
      messagesPerSecond,
      slow: safeSlow(slow),
      entries: safeEntries(entries),
    }
  })
}
