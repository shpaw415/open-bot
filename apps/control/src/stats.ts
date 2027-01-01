import { cpus } from "node:os"
import type { Db } from "@open-bot/db"
import { diskLimit, type DiskPolicy } from "./disk-policy"
import { GIB, inspectDisk } from "./disk-storage"
import { desktopExec, desktopPhase, parseSharedProjectMounts } from "./docker"
import { names } from "./env"
import type { EventHub } from "./events"
import {
  backgroundInventory,
  monitorInterval,
  singleFlight,
} from "./maintenance"
import { sh } from "./shell"

export { effectiveDiskMaxGb } from "./disk-policy"

// The desktop's RAM is a cgroup cap; Chromium renderers start dying
// ("Aw Snap") as usage closes on it, with no other signal. The sampler
// fires one notice per episode at 85% and sweeps zombie tabs at 90%,
// re-arming only when the desktop drains back under 75%.
export const MEMORY_WARN_RATIO = 0.85
export const MEMORY_ACT_RATIO = 0.9
export const MEMORY_REARM_RATIO = 0.75

export type DesktopSample = {
  at: number
  diskUsed: number
  diskTotal: number
  hardGb?: number
  diskFull?: boolean
  memUsed: number
  memMax: number
  cpuPercent: number
  cpuMaxPercent: number
}

export type HardwareStats = {
  phase: Awaited<ReturnType<typeof desktopPhase>>
  cached: boolean
  sample: DesktopSample | null
  diskPolicy: DiskPolicy
  diskMaxBytes: number | null
  history: DesktopSample[]
}

const MAX_SAMPLES = 60
const SAMPLE_INTERVAL_MS = 30_000
const PROBE_TIMEOUT_MS = 15_000

const history = new Map<string, DesktopSample[]>()
/** One alert/sweep per pressure episode, per desktop. */
const memoryLatched = new Set<string>()

export function memoryRatio(sample: DesktopSample): number | null {
  return sample.memMax > 0 ? sample.memUsed / sample.memMax : null
}

export function memoryLatchedFor(userId: string) {
  return memoryLatched.has(userId)
}

/**
 * One alert per episode. Sweep tabs if the first warning is already at
 * 90% or higher. Only a valid reading below 75% re-arms the warning.
 */
export function memoryPressureDecision(
  userId: string,
  ratio: number,
): { alert: boolean; sweep: boolean } {
  if (!Number.isFinite(ratio) || ratio < 0)
    return { alert: false, sweep: false }
  if (ratio < MEMORY_REARM_RATIO) memoryLatched.delete(userId)
  if (ratio < MEMORY_WARN_RATIO || memoryLatched.has(userId))
    return { alert: false, sweep: false }
  memoryLatched.add(userId)
  return { alert: true, sweep: ratio >= MEMORY_ACT_RATIO }
}

async function sweepTabs(userId: string): Promise<void> {
  // Best-effort: close crashed/unresponsive tabs so a thrashing renderer
  // stops competing for the cgroup. The sweep script refuses user-held
  // screens itself.
  await desktopExec(
    userId,
    "opencode",
    ["/usr/local/bin/ob-tab-sweep.sh"],
    PROBE_TIMEOUT_MS,
  ).catch(() => undefined)
}

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
  tb: 1000 ** 4,
  pb: 1000 ** 5,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
}

function parseBytes(text: string): number | null {
  const match = text.trim().match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/i)
  if (!match) return null
  const unit = BYTE_UNITS[match[2]?.toLowerCase() ?? ""]
  if (!unit) return null
  const bytes = Number(match[1]) * unit
  return Number.isFinite(bytes) ? Math.round(bytes) : null
}

export function parseSize(text: string) {
  return parseBytes(text) ?? 0
}

export function parsePercent(text: string) {
  const value = Number.parseFloat(text)
  return Number.isFinite(value) ? value : 0
}

export function parseDuTotal(text: string) {
  let total = 0
  for (const line of text.trim().split("\n")) {
    const value = Number(line.split(/\s+/)[0])
    if (Number.isFinite(value) && value > 0) total += value
  }
  return total
}

function probe(args: string[]) {
  return sh(args, undefined, PROBE_TIMEOUT_MS)
}

async function diskUsage(userId: string, hard: number, inspection: string) {
  if (hard) {
    const { capacity, used, full } = await inspectDisk(userId, hard)
    return { diskTotal: capacity, diskUsed: used, diskFull: full, hardGb: hard }
  }
  // An unmounted folder under workspace/shared still consumes private space.
  const projects = parseSharedProjectMounts(inspection.split("\n")[1] ?? "[]")
  if (!projects) return null
  const n = names(userId)
  const [disk, size, usage] = await Promise.all([
    desktopExec(userId, "opencode", ["df", "-PB1", "/"], PROBE_TIMEOUT_MS),
    probe([
      "docker",
      "ps",
      "-as",
      "--filter",
      `name=^/${n.opencode}$`,
      "--format",
      "{{.Size}}",
    ]),
    // Team mounts can share the same device as the personal home.
    probe([
      "docker",
      "exec",
      "-u",
      "root",
      n.opencode,
      "timeout",
      "-k",
      "1s",
      "12s",
      "du",
      "-sbx",
      ...projects.map(({ mountPath }) => `--exclude=${mountPath}`),
      "/home/agent",
      "/usr/local",
    ]),
  ])
  if (disk.code || size.code || usage.code) return null
  const diskTotal = Number(
    disk.stdout.trim().split("\n").at(-1)?.split(/\s+/)[1],
  )
  const layer = parseBytes(size.stdout.trim().split("(")[0] ?? "")
  const volumes = parseDuTotal(usage.stdout)
  if (!(diskTotal > 0) || layer === null || !volumes) return null
  return { diskTotal, diskUsed: layer + volumes }
}

async function readDesktopSample(
  userId: string,
  hard: number,
): Promise<DesktopSample | null> {
  const n = names(userId)
  const statsRequest = probe([
    "docker",
    "stats",
    "--no-stream",
    "--format",
    "{{json .}}",
    n.opencode,
  ])
  const inspection = probe([
    "docker",
    "inspect",
    "-f",
    "{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}\n{{json .Mounts}}",
    n.opencode,
  ])
  const [stats, inspect, disk] = await Promise.all([
    statsRequest,
    inspection,
    inspection.then(({ stdout }) => diskUsage(userId, hard, stdout)),
  ])
  if (stats.code !== 0 || inspect.code !== 0 || !disk) return null
  let memUsed: number | null
  let memLimit = 0
  let cpuPercent = 0
  try {
    const parsed = JSON.parse(stats.stdout.trim().split("\n").at(-1) ?? "") as {
      CPUPerc?: string
      MemUsage?: string
    }
    cpuPercent = parsePercent(parsed.CPUPerc ?? "")
    const [used, limit] = (parsed.MemUsage ?? "").split("/")
    memUsed = parseBytes(used ?? "")
    if (memUsed === null) return null
    memLimit = parseSize(limit ?? "")
  } catch {
    return null
  }
  const [memoryRaw, nanoCpusRaw] = inspect.stdout.trim().split(/\s+/)
  const memoryMax = Number(memoryRaw)
  const nanoCpus = Number(nanoCpusRaw)
  const memMax = memoryMax > 0 ? memoryMax : memLimit
  const cpuCores = nanoCpus > 0 ? nanoCpus / 1e9 : Math.max(1, cpus().length)
  if (!(memMax > 0)) return null
  return {
    at: Date.now(),
    ...disk,
    memUsed,
    memMax,
    cpuPercent,
    cpuMaxPercent: cpuCores * 100,
  }
}

// Dashboard refreshes and the sampler share the expensive stats/du probes.
// A failed or timed-out probe falls back to the last successful sample.
const sampleDesktop = singleFlight((key: string) => {
  const [id, hard] = JSON.parse(key) as [string, number]
  return readDesktopSample(id, hard).catch(() => null)
})

export async function hardwareStats(
  userId: string,
  db: Db,
): Promise<HardwareStats> {
  const phase = await desktopPhase(userId)
  const { policy, gb, hard } = diskLimit(db, userId)
  const live =
    phase === "running"
      ? await sampleDesktop(JSON.stringify([userId, hard]))
      : null
  const rows = (history.get(userId) ?? []).filter(
    (row) => (row.hardGb ?? 0) === hard,
  )
  return {
    phase,
    cached: !live && rows.length > 0,
    sample: live ?? rows.at(-1) ?? null,
    diskPolicy: policy,
    diskMaxBytes: gb ? gb * GIB : null,
    history: rows,
  }
}

const diskEpisodes = new Map<string, { key: string; stage: number }>()

export function diskPressureDecision(
  userId: string,
  sample: DesktopSample,
  limit: ReturnType<typeof diskLimit>,
) {
  const { policy, gb, hard } = limit
  const max = hard ? sample.diskTotal : gb * GIB
  const ratio = sample.diskFull ? 1 : sample.diskUsed / max
  if (policy === "monitor" || !gb || ratio < 0.75) {
    diskEpisodes.delete(userId)
    return null
  }
  if (!Number.isFinite(ratio) || max <= 0) return null
  const key = policy + gb
  const prior = diskEpisodes.get(userId)
  const stage = ratio >= 1 ? 2 : ratio >= 0.85 ? 1 : 0
  if (!stage || (prior?.key === key && stage <= prior.stage)) return null
  diskEpisodes.set(userId, { key, stage })
  return { full: stage === 2, percent: Math.floor(ratio * 100) }
}

function diskNotices(
  db: Db,
  hub: EventHub,
  id: string,
  sample: DesktopSample,
  limit: ReturnType<typeof diskLimit>,
) {
  const warning = diskPressureDecision(id, sample, limit)
  if (!warning) return
  const { full, percent } = warning
  const title = full ? "Desktop disk limit reached" : "Desktop disk nearly full"
  const body = limit.hard
    ? "Free space on the private desktop disk. Writes fail when it fills."
    : "Free space on the desktop or ask an administrator to raise the disk reference. Writes are still allowed."
  hub.emit(id, {
    type: "hardware.notice",
    properties: { title, body, percent },
  })
  const owner = db.userById(id)
  for (const admin of db.listUsers()) {
    if (admin.role !== "admin" || admin.disabled || admin.id === id) continue
    hub.emit(admin.id, {
      type: "hardware.notice",
      properties: {
        title,
        ownerId: id,
        owner: owner?.email ?? id,
        body,
        percent,
        admin: true,
      },
    })
  }
}

export function startStatsSampler(
  db: Db,
  hub?: EventHub,
  intervalMs = SAMPLE_INTERVAL_MS,
) {
  return monitorInterval(async () => {
    const active = new Set(db.activeDesktops(0).map((row) => row.userId))
    for (const userId of history.keys()) {
      if (!active.has(userId)) history.delete(userId)
    }
    for (const userId of memoryLatched) {
      if (!active.has(userId)) memoryLatched.delete(userId)
    }
    for (const userId of diskEpisodes.keys()) {
      if (!active.has(userId)) diskEpisodes.delete(userId)
    }
    if (!active.size) return
    const state = await backgroundInventory()
    for (const userId of active) {
      if (state(userId) !== "running") continue
      if ((await desktopPhase(userId).catch(() => null)) !== "running") continue
      const limit = diskLimit(db, userId)
      const sample = await sampleDesktop(JSON.stringify([userId, limit.hard]))
      if (!sample) continue
      const rows = history.get(userId) ?? []
      rows.push(sample)
      while (rows.length > MAX_SAMPLES) rows.shift()
      history.set(userId, rows)
      if (hub) diskNotices(db, hub, userId, sample, limit)
      const ratio = memoryRatio(sample)
      if (ratio === null) continue
      const decision = memoryPressureDecision(userId, ratio)
      if (!decision.alert) continue
      const percent = Math.round(ratio * 100)
      if (hub) {
        hub.emit(userId, {
          type: "hardware.notice",
          properties: {
            title: "Desktop memory pressure",
            body: `RAM at ${percent}% of the container cap${
              decision.sweep
                ? " — crashed tabs are being swept"
                : " — heavy tabs may start dying"
            }. Run ob-memory on the desktop for the breakdown.`,
            percent,
          },
        })
      }
      if (decision.sweep) await sweepTabs(userId)
    }
  }, intervalMs)
}
