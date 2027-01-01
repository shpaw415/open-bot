import {
  type Desktop,
  type PlacementRequest,
  validCpuCores,
  validMemoryMb,
} from "@open-bot/db"

// These limits are also used by the single-host Docker launcher.
export const desktopDefaults = { cpuCores: 2, memoryMb: 4096 } as const
export const screenLimits = { cpuCores: 0.5, memoryMb: 512 } as const
export const personalMemoryLimits = { cpuCores: 1, memoryMb: 1536 } as const

type DesktopStorage = {
  home: string
  usrLocal: string
  // null when team memory has its own managed or external placement.
  personalMemory: string | null
  pinnedNode: string | null
  region: string
  // Explicit scheduler reservation. Independent of the single-host disk policy.
  diskMiB: number
}

// Build one reservation per desktop, never one per screen or chat thread.
// Only opaque resource IDs and limits may cross the placement boundary.
export function desktopPlacement(
  desktop: Pick<Desktop, "userId" | "cpuCores" | "memoryMb">,
  storage: DesktopStorage,
  generation: string,
): PlacementRequest {
  const cpu = desktop.cpuCores ?? desktopDefaults.cpuCores
  const memory = desktop.memoryMb ?? desktopDefaults.memoryMb
  if (!validCpuCores(cpu) || !validMemoryMb(memory))
    throw new Error("Invalid desktop limits")
  const volumes = [storage.home, storage.usrLocal]
  // Multiplication can put an exact value just above an integer (2.007
  // cores). Compare in cores so only genuine fractions round upward.
  const whole = Math.floor(cpu * 1000)
  const agentMillis = whole / 1000 < cpu ? whole + 1 : whole
  let cpuMillis = agentMillis + screenLimits.cpuCores * 1000
  let memoryMiB = memory + screenLimits.memoryMb
  if (storage.personalMemory !== null) {
    volumes.push(storage.personalMemory)
    cpuMillis += personalMemoryLimits.cpuCores * 1000
    memoryMiB += personalMemoryLimits.memoryMb
  }
  return {
    generation,
    owner: desktop.userId,
    workload: desktop.userId,
    kind: "desktop",
    region: storage.region,
    pinnedNode: storage.pinnedNode,
    diskMiB: storage.diskMiB,
    volumes,
    cpuMillis,
    memoryMiB,
  }
}
