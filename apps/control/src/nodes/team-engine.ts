import { isDeepStrictEqual } from "node:util"
import { PROJECT_VOLUME_PREFIX } from "../../../../packages/team-projects"
import { unavailable } from "./protocol"
import { dockerCLI, dockerEnv } from "./supervisor"
import type { TeamMount } from "./team-grant"

function docker(...args: string[]) {
  const child = Bun.spawnSync([...dockerCLI, ...args], {
    env: dockerEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 10000,
    killSignal: "SIGKILL",
  })
  if (child.exitCode !== 0) throw unavailable()
  return child.stdout.toString().trim()
}

// Inspect only lifecycle and mount metadata. Never fetch container environments.
const inspect = [
  "{{.Id}}",
  "{{.State.Status}}",
  "{{.HostConfig.RestartPolicy.Name}}",
  "{{.HostConfig.NetworkMode}}",
  "{{.HostConfig.Privileged}}",
  "{{.HostConfig.ReadonlyRootfs}}",
  "{{json .HostConfig.CapDrop}}",
  "{{json .HostConfig.CapAdd}}",
  "{{json .HostConfig.Binds}}",
  "{{json .HostConfig.VolumesFrom}}",
  '{{json (index .HostConfig "Tmpfs")}}',
  "{{json .HostConfig.Mounts}}",
  "{{json .Mounts}}",
].join("\n")

export function verifyTeamContainer(
  id: string,
  expected: TeamMount[],
  info: string,
) {
  const fields = info.split("\n")
  if (
    fields.length !== 13 ||
    fields[0] !== id ||
    fields[1] !== "created" ||
    fields[2] !== "no" ||
    fields[3] !== "none" ||
    fields[4] !== "false" ||
    fields[5] !== "true" ||
    fields[6] !== '["ALL"]' ||
    !fields.slice(7, 11).every((v) => v === "null")
  )
    throw unavailable()
  const declared = JSON.parse(fields[11])
  const actual = JSON.parse(fields[12])
  if (
    !Array.isArray(declared) ||
    !Array.isArray(actual) ||
    actual.length !== expected.length ||
    declared.length !== expected.length
  )
    throw unavailable()
  for (const { name, path, writable } of expected) {
    const spec = declared.find((m) => m.Target === path)
    const seen = actual.find((m) => m.Destination === path)
    if (
      spec?.Type !== "volume" ||
      spec.Source !== name ||
      (spec.ReadOnly ?? false) !== !writable ||
      !isDeepStrictEqual(spec.VolumeOptions, { NoCopy: true }) ||
      seen?.Type !== "volume" ||
      seen.Name !== name ||
      seen.Driver !== "local" ||
      seen.RW !== writable
    )
      throw unavailable()
  }
}

export const teamEngine = {
  verify(members: Map<string, TeamMount[]>) {
    const volumes = new Set<string>()
    const exclusive = new Map<string, string[]>()
    for (const [id, mounts] of members) {
      verifyTeamContainer(
        id,
        mounts,
        docker("container", "inspect", "--format", inspect, id),
      )
      for (const { name } of mounts) {
        volumes.add(name)
        if (!name.startsWith(PROJECT_VOLUME_PREFIX)) {
          const ids = exclusive.get(name) ?? []
          ids.push(id)
          exclusive.set(name, ids)
        }
      }
    }
    // Include stopped containers. Only the screen and agent can share X11.
    for (const [name, ids] of exclusive) {
      const actual = docker(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `volume=${name}`,
      ).split("\n")
      if (!isDeepStrictEqual(actual.sort(), ids.sort())) throw unavailable()
    }
    const names = [...volumes]
    const lines = docker(
      "volume",
      "inspect",
      "--format",
      "{{.Name}} {{.Driver}} {{.Scope}} {{json .Options}}",
      ...names,
    ).split("\n")
    if (
      lines.length !== names.length ||
      names.some((name, i) => lines[i] !== `${name} local local null`)
    )
      throw unavailable()
  },
  start(id: string) {
    docker("container", "start", id)
  },
  running(id: string) {
    return (
      docker("container", "inspect", "--format", "{{.State.Status}}", id) ===
      "running"
    )
  },
  stop(id: string) {
    docker("container", "stop", "--time=2", id)
    const state = docker(
      "container",
      "inspect",
      "--format",
      "{{.State.Status}}",
      id,
    )
    if (state !== "exited" && state !== "created") throw unavailable()
  },
}
