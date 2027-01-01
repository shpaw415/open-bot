import { readFileSync } from "node:fs"
import { join } from "node:path"
import { names, opencodeImage } from "./env"
import { HttpError } from "./http-error"
import { docker } from "./shell"

export const GIB = 1024 ** 3
const probe = readFileSync(new URL("./disk-probe.py", import.meta.url), "utf8")
const label = "open-bot-disk"
type PersonalRole = "opencode" | "computer" | "viking"
export type DiskReading = {
  capacity: number
  used: number
  device: string
  full: boolean
}

export function diskLayout(id: string) {
  const n = names(id)
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !n.key)
    throw new Error("Invalid disk owner")
  const root = `/var/lib/open-bot/disks/${n.key}`
  const volumes = {
    home: n.home,
    local: n.usrLocal,
    x11: n.x11,
    viking: n.vikingData,
  }
  return { root, volumes }
}

export function verifyDiskVolumes(id: string, input: string) {
  const { root, volumes } = diskLayout(id)
  const rows = JSON.parse(input)
  if (!Array.isArray(rows) || rows.length !== 4) throw Error("Incomplete disk")
  for (const [role, name] of Object.entries(volumes)) {
    const row = rows.find((v) => v.Name === name)
    const opts = row?.Options
    if (
      row?.Driver !== "local" ||
      row.Labels?.[label] !== id ||
      opts?.type !== "none" ||
      opts.o !== "bind" ||
      opts.device !== `${root}/${role}` ||
      Object.keys(opts).length !== 3
    )
      throw Error("Invalid desktop volume")
  }
}

// Probe through Docker even when control runs in Compose. The trusted image
// sees only this disk, without a socket, writable layer, network or capabilities.
export async function inspectDisk(
  id: string,
  gb: number,
): Promise<DiskReading> {
  try {
    const { root, volumes } = diskLayout(id)
    verifyDiskVolumes(
      id,
      await docker(
        ["volume", "inspect", ...Object.values(volumes)],
        undefined,
        15_000,
      ),
    )
    const out = await docker(
      [
        "run",
        "--pull=never",
        "--rm",
        "-i",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=16",
        "--memory=64m",
        "--entrypoint=/usr/bin/python3",
        "--mount",
        `type=bind,src=${root},dst=/disk,readonly`,
        ...Object.entries(volumes).flatMap(([role, name]) => [
          "--mount",
          `type=volume,src=${name},dst=/check/${role},volume-nocopy,readonly`,
        ]),
        opencodeImage,
        "-IS",
        "-",
        id,
        String(gb),
      ],
      probe,
      30_000,
    )
    const row: DiskReading = JSON.parse(out)
    if (
      !Number.isSafeInteger(row.capacity) ||
      row.capacity <= 0 ||
      row.capacity > gb * GIB ||
      !Number.isSafeInteger(row.used) ||
      row.used < 0 ||
      row.used > row.capacity ||
      typeof row.full !== "boolean" ||
      !/^\d+:\d+$/.test(row.device)
    )
      throw Error("Invalid disk reading")
    return row
  } catch {
    throw new HttpError(
      409,
      `Cannot verify the ${gb} GiB private disk for ${id}. Prepare or mount it on the Docker host before using Block.`,
      "disk_unverified",
    )
  }
}

export function blockArgs(role: PersonalRole, gb: number) {
  if (!gb) return []
  return [
    "--label",
    `${label}=${gb}`,
    "--read-only",
    "--log-driver=local",
    "--log-opt=max-size=5m",
    "--log-opt=max-file=2",
    "--tmpfs",
    "/tmp:rw,exec,nosuid,nodev,size=256m,mode=1777",
    "--tmpfs",
    "/run:rw,nosuid,nodev,size=32m",
    ...(role === "viking"
      ? [
          "--tmpfs",
          "/app/.openviking:rw,nosuid,nodev,size=32m",
          "--tmpfs",
          "/root:rw,nosuid,nodev,size=64m",
        ]
      : []),
    ...(role === "opencode"
      ? [
          "--security-opt",
          `seccomp=${join(import.meta.dir, "desktop-seccomp/chrome.json")}`,
          "-e",
          "OPEN_BOT_DISK_BLOCK=1",
        ]
      : []),
  ]
}

export function restartPolicy(args: string[]) {
  return args.some((arg) => arg.startsWith(`${label}=`))
    ? "no"
    : "unless-stopped"
}

// Check the actual destinations when adopting an existing writer. An image
// label alone cannot establish which disk Docker attached to the container.
function correctMounts(id: string, container: string, raw: string) {
  const n = names(id)
  const required =
    container === n.opencode
      ? [
          [n.home, "/home/agent"],
          [n.usrLocal, "/usr/local"],
          [n.x11, "/tmp/.X11-unix"],
        ]
      : container === n.viking
        ? [[n.vikingData, "/data"]]
        : [[n.x11, "/tmp/.X11-unix"]]
  const mounts = JSON.parse(raw)
  return (
    Array.isArray(mounts) &&
    required.every(([name, target]) =>
      mounts.some(
        (m) =>
          m.Type === "volume" &&
          m.Name === name &&
          m.Destination === target &&
          m.RW === true,
      ),
    )
  )
}

// Existing container names belong to the same lifecycle as the named
// volumes. Never activate Block over a running or auto-restarting writer.
export async function checkDiskContainers(
  id: string,
  gb: number,
  changing: boolean,
) {
  const n = names(id)
  const expected = [n.opencode, n.computer, n.viking]
  const list = (
    await docker(
      [
        "ps",
        "-a",
        "--format",
        "{{.Names}}",
        ...expected.flatMap((name) => ["--filter", `name=^/${name}$`]),
      ],
      undefined,
      15_000,
    )
  )
    .trim()
    .split("\n")
    .filter(Boolean)
  let running = false
  for (const name of list) {
    if (!expected.includes(name)) throw Error("Unexpected disk writer")
    const result = await docker(
      [
        "inspect",
        "--type=container",
        "--format",
        '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.ReadonlyRootfs}} {{index .Config.Labels "open-bot-disk"}} {{.HostConfig.Privileged}} {{len .HostConfig.CapAdd}}\n{{json .Mounts}}',
        name,
      ],
      undefined,
      15_000,
    )
    const [status, mounts] = result.trim().split("\n")
    const [state, restart, readOnly, capacity, privileged, extraCaps] =
      status!.split(/\s+/)
    const stopped = state === "exited" || state === "created"
    if (!stopped) running = true
    if (changing && !stopped)
      throw new HttpError(
        409,
        `Stop desktop ${id} and its sidecars before changing hard disk limits.`,
        "disk_running",
      )
    if (
      gb &&
      (restart !== "no" ||
        (!stopped &&
          (state !== "running" ||
            readOnly !== "true" ||
            capacity !== String(gb) ||
            privileged !== "false" ||
            extraCaps !== "0" ||
            !mounts ||
            !correctMounts(id, name, mounts))))
    )
      throw new HttpError(
        409,
        `Remove stale desktop containers for ${id} offline before using Block.`,
        "disk_stale",
      )
  }
  return running
}

// Deleting a bind-backed Docker volume leaves its data on the host.
// Refuse before any cleanup or in-place restore, even after leaving Block.
export async function requireOrdinaryVolumes(ids: string[]) {
  if (!ids.length) return
  const expected = new Set(
    ids.flatMap((id) => Object.values(diskLayout(id).volumes)),
  )
  const output = await docker(
    ["volume", "ls", "--format", "{{.Name}}"],
    undefined,
    15_000,
  )
  const found = output
    .trim()
    .split("\n")
    .filter((name) => expected.has(name))
  for (let i = 0; i < found.length; i += 64) {
    const batch = found.slice(i, i + 64)
    const rows = JSON.parse(
      await docker(["volume", "inspect", ...batch], undefined, 15_000),
    )
    if (
      !Array.isArray(rows) ||
      rows.length !== batch.length ||
      rows.some(
        (v) =>
          v.Driver !== "local" ||
          v.Labels?.[label] ||
          Object.keys(v.Options ?? {}).length,
      )
    )
      throw new HttpError(
        409,
        "This desktop uses managed storage. Back up and migrate its disk offline before deleting, resetting or restoring it.",
        "disk_managed",
      )
  }
}
