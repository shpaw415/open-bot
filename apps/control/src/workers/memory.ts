import { readFileSync } from "node:fs"

// Local systemd Docker daemon, cgroup v2. Exclude reclaimable file cache.
export function workingBytes(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Expected full Docker ID")
  const read = (file: string) =>
    readFileSync(
      `/sys/fs/cgroup/system.slice/docker-${id}.scope/memory.${file}`,
      "utf8",
    )
  const usage =
    Number(read("current")) -
    Number(read("stat").match(/^inactive_file (\d+)$/m)?.[1])
  if (!Number.isFinite(usage) || usage <= 0)
    throw Error("Invalid cgroup sample")
  return usage
}
