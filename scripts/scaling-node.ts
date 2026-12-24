import { createHash } from "node:crypto"
import { readFileSync, statfsSync } from "node:fs"
import { fields, operatorInput } from "../apps/control/src/nodes/operator-files"
import { unavailable } from "../apps/control/src/nodes/protocol"
import { dockerCLI, dockerEnv } from "../apps/control/src/nodes/supervisor"
import { checkWorkerImage } from "../apps/control/src/workers/runner"
import { capacity, label, parsePlanJson } from "./scaling-plan"

const hash = (value: string) => createHash("sha256").update(value).digest("hex")

export function nodeGrant(value: unknown) {
  fields(value, ["id", "region", "capacity", "images"])
  const raw = value as Record<string, unknown>
  const size = capacity(raw.capacity, "capacity")
  const roles = new Set<string>()
  for (const kind of size.kinds) {
    if (kind === "desktop") {
      roles.add("agent")
      roles.add("screen")
      roles.add("memory")
    } else roles.add(kind)
  }
  fields(raw.images, [...roles])
  const images: Record<string, string> = {}
  const used = new Set<string>()
  for (const role of [...roles].sort()) {
    const id = (raw.images as Record<string, unknown>)[role]
    if (
      typeof id !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(id) ||
      used.has(id)
    )
      throw unavailable()
    used.add(id)
    images[role] = id
  }
  const grant = {
    id: label(raw.id, "id"),
    region: label(raw.region, "region"),
    capacity: size,
    images,
  }
  return { ...grant, digest: hash(`ob-capacity-v1\n${JSON.stringify(grant)}`) }
}

export function nodeDocker(...args: string[]) {
  const p = Bun.spawnSync([...dockerCLI, ...args], {
    env: dockerEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    killSignal: "SIGKILL",
    timeout: 5000,
  })
  if (p.exitCode !== 0) throw unavailable()
  return p.stdout.toString().trim()
}

// Linux reports kB in units of 1024 bytes. Missing data is never a zero
// reading, which could otherwise turn a failed probe into a VM purchase.
export function availableMemoryMiB(meminfo: string) {
  function kib(name: string) {
    const rows = meminfo
      .split("\n")
      .filter((line) => line.startsWith(`${name}:`))
    const match = /^[ \t]+([0-9]+)[ \t]+kB$/.exec(
      rows[0]?.slice(name.length + 1) ?? "",
    )
    if (rows.length !== 1 || !match) throw unavailable()
    const value = Number(match[1])
    if (!Number.isSafeInteger(value)) throw unavailable()
    return value
  }
  const total = kib("MemTotal")
  const available = kib("MemAvailable")
  if (total === 0 || available > total) throw unavailable()
  return Math.floor(available / 1024)
}

// Trusted host report. Never accept a Docker argument from the SSH request.
export async function inspectNode(
  path: string,
  request: string,
  vacancy?: () => "empty" | "busy",
) {
  const file = operatorInput(path)
  const {
    capacity: spec,
    images,
    digest,
  } = nodeGrant(parsePlanJson(file.bytes.toString("utf8")))
  const nonce = request.split(" ")[2]
  const activity = vacancy && request === `ob-activity-v1 ${digest} ${nonce}`
  const measure = activity || request === `ob-memory-v1 ${digest} ${nonce}`
  if (
    !/^[a-f0-9]{64}$/.test(nonce) ||
    (!measure && request !== `ob-capacity-v1 ${digest} ${nonce}`)
  )
    throw unavailable()
  const info = JSON.parse(
    nodeDocker(
      "info",
      "--format",
      '{"ID":{{json .ID}},"OSType":{{json .OSType}},"Architecture":{{json .Architecture}},"NCPU":{{json .NCPU}},"MemTotal":{{json .MemTotal}},"DockerRootDir":{{json .DockerRootDir}}}',
    ),
  )
  const machine = readFileSync("/etc/machine-id", "utf8").trim()
  if (
    !/^[0-9a-f]{32}$/.test(machine) ||
    typeof info.ID !== "string" ||
    !info.ID ||
    info.OSType !== "linux" ||
    info.Architecture !== "x86_64" ||
    !Number.isSafeInteger(info.NCPU) ||
    info.NCPU * 1000 < spec.cpuMillis ||
    !Number.isSafeInteger(info.MemTotal) ||
    info.MemTotal < spec.memoryMiB * 1048576 ||
    typeof info.DockerRootDir !== "string" ||
    !info.DockerRootDir.startsWith("/")
  )
    throw unavailable()
  const fs = statfsSync(info.DockerRootDir, { bigint: true })
  if (fs.bavail * fs.bsize < BigInt(spec.diskMiB) * 1048576n)
    throw unavailable()
  for (const image of Object.values(images)) {
    if (
      nodeDocker(
        "image",
        "inspect",
        "--format",
        "{{.Id}} {{.Os}} {{.Architecture}}",
        image,
      ) !== `${image} linux amd64`
    )
      throw unavailable()
  }
  if (images.worker) await checkWorkerImage(images.worker)
  const readings: (number | string)[] = []
  if (measure)
    readings.push(availableMemoryMiB(readFileSync("/proc/meminfo", "utf8")))
  if (activity) readings.push(vacancy())
  if (!file.current()) throw unavailable()
  // A common nonce detects aliases within one run without returning stable IDs.
  return [
    request,
    hash(`${nonce} host ${machine}`),
    hash(`${nonce} daemon ${info.ID}`),
    ...readings,
  ].join(" ")
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw unavailable()
    console.log(
      await inspectNode(
        process.argv[2],
        process.env.SSH_ORIGINAL_COMMAND ?? "",
      ),
    )
  } catch {
    process.exitCode = 1
  }
}
