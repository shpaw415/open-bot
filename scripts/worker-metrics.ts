import { readFileSync } from "node:fs"

export function summarize(values: number[]) {
  if (!values.length || !values.every((v) => Number.isFinite(v) && v >= 0))
    throw Error("Missing or invalid observations")
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number) =>
    Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2))
  return { n: values.length, p50: at(0.5), p95: at(0.95), max: at(1) }
}

// Local systemd Docker daemon, cgroup v2. Exclude reclaimable file cache.
export function workingMiB(id: string) {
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
  return usage / 2 ** 20
}

export function docker(...args: string[]) {
  const result = Bun.spawnSync(["docker", ...args], { timeout: 10000 })
  if (result.exitCode !== 0) throw Error(`Docker ${args[0]} failed`)
  return result.stdout.toString().trim()
}

export function runners(instance: string) {
  const ids = docker(
    "ps",
    "-aq",
    "--no-trunc",
    "--filter",
    `label=open-bot.worker=${instance}`,
  )
  return ids ? ids.split("\n") : []
}

// The pilot supervisor and Edge Runtime run as the same uid. Snapshot the
// list before starting awk and omit the sampling shell. Fail on unreadable PSS.
export function runnerMemory(ids: string[]) {
  let working = 0,
    pss = 0
  for (const id of ids) {
    working += workingMiB(id)
    const kib = Number(
      docker(
        "exec",
        id,
        "sh",
        "-ec",
        `
      set --
      for p in /proc/[0-9]*; do
        if [ "$p" != "/proc/$$" ]; then set -- "$@" "$p/smaps_rollup"; fi
      done
      awk '/^Pss:/ { total+=$2; n++ } END { if(n != ARGC-1 || n < 2) exit 1; print total }' "$@"
    `,
      ),
    )
    if (!Number.isFinite(kib) || kib <= 0) throw Error("Invalid PSS sample")
    pss += kib / 1024
  }
  return { working, pss }
}
