import { cpus } from "node:os"
import type { Db } from "@open-bot/db"
import { desktopExec, desktopPhase } from "./docker"
import { names } from "./env"
import type { EventHub } from "./events"
import {
  backgroundInventory,
  monitorInterval,
  singleFlight,
} from "./maintenance"
import { sh } from "./shell"

export const DISK_CAP_KEY = "desktop_disk_max_gb"
export const MAX_DISK_CAP_GB = 1_000_000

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
  memUsed: number
  memMax: number
  cpuPercent: number
  cpuMaxPercent: number
}

export type HardwareStats = {
  phase: Awaited<ReturnType<typeof desktopPhase>>
  cached: boolean
  sample: DesktopSample | null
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

export function desktopDiskMaxGb(db: Db) {
  const raw = db.getSetting(DISK_CAP_KEY)
  const value = raw === null ? 0 : Number(raw)
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.floor(value), MAX_DISK_CAP_GB)
}

/**
 * The Hardware-view disk cap for one user: the admin-set per-user cap wins
 * over the host-wide "Desktop disk max"; 0 on both means full disk
 * (diskMaxBytes null). Caps are display-only — nothing is enforced or pruned.
 */
export function effectiveDiskMaxGb(
  userGb: number | null | undefined,
  hostGb: number,
) {
  const user = userGb != null && userGb > 0 ? Math.floor(userGb) : 0
  if (user > 0) return Math.min(user, MAX_DISK_CAP_GB)
  return hostGb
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

async function readDesktopSample(
  userId: string,
): Promise<DesktopSample | null> {
  const n = names(userId)
  const [stats, inspect, disk, size, usage] = await Promise.all([
    probe([
      "docker",
      "stats",
      "--no-stream",
      "--format",
      "{{json .}}",
      n.opencode,
    ]),
    probe([
      "docker",
      "inspect",
      "-f",
      "{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}",
      n.opencode,
    ]),
    // df sees the host drive through the overlay; the desktop's own footprint
    // is its writable layer plus the volumes it writes to.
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
    probe([
      "docker",
      "exec",
      "-u",
      "root",
      n.opencode,
      // Killing the host Docker client alone would leave du walking the disk.
      "timeout",
      "-k",
      "1s",
      "12s",
      "du",
      "-sb",
      "/home/agent",
      "/usr/local",
    ]),
  ])
  if (
    stats.code !== 0 ||
    inspect.code !== 0 ||
    disk.code !== 0 ||
    size.code !== 0 ||
    usage.code === 124 ||
    usage.code === 137
  )
    return null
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
  const cols = (disk.stdout.trim().split("\n").at(-1) ?? "").split(/\s+/)
  const diskTotal = Number(cols[1])
  const diskUsed =
    parseSize(
      (size.stdout.trim().split("\n").at(-1) ?? "").split("(")[0] ?? "",
    ) + (usage.code === 0 ? parseDuTotal(usage.stdout) : 0)
  if (!(memMax > 0) || !(diskTotal > 0)) return null
  return {
    at: Date.now(),
    diskUsed,
    diskTotal,
    memUsed,
    memMax,
    cpuPercent,
    cpuMaxPercent: cpuCores * 100,
  }
}

// Dashboard refreshes and the sampler share the expensive stats/du probes.
// A failed or timed-out probe falls back to the last successful sample.
const sampleDesktop = singleFlight((userId: string) =>
  readDesktopSample(userId).catch(() => null),
)

function lastSample(userId: string) {
  const rows = history.get(userId)
  return rows && rows.length > 0 ? (rows[rows.length - 1] ?? null) : null
}

export async function hardwareStats(
  userId: string,
  db: Db,
): Promise<HardwareStats> {
  const phase = await desktopPhase(userId)
  const live = phase === "running" ? await sampleDesktop(userId) : null
  const sample = live ?? lastSample(userId)
  const maxGb = effectiveDiskMaxGb(
    db.desktop(userId)?.diskGb ?? null,
    desktopDiskMaxGb(db),
  )
  return {
    phase,
    cached: !live && !!sample,
    sample,
    diskMaxBytes: maxGb > 0 ? maxGb * 1024 ** 3 : null,
    history: history.get(userId) ?? [],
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
    if (!active.size) return
    const state = await backgroundInventory()
    for (const userId of active) {
      if (state(userId) !== "running") continue
      if ((await desktopPhase(userId).catch(() => null)) !== "running") continue
      const sample = await sampleDesktop(userId)
      if (!sample) continue
      const rows = history.get(userId) ?? []
      rows.push(sample)
      while (rows.length > MAX_SAMPLES) rows.shift()
      history.set(userId, rows)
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
