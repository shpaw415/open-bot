import { expect, test } from "bun:test"
import { leaseLine, leaseStopped } from "./node-lease"
import { runTeamGroup } from "./supervise-team"
import { verifyTeamContainer } from "./team-engine"
import {
  type TeamGrant,
  teamCommand,
  teamDigest,
  teamMembers,
} from "./team-grant"

const grant: TeamGrant = {
  assignment: {
    generation: "source",
    owner: "alice",
    workload: "alice",
    node: "a",
    pinnedNode: "a",
    region: "east",
    kind: "desktop",
    memoryMiB: 4608,
    cpuMillis: 2500,
    diskMiB: 500,
    volumes: ["home", "tools"],
    desired: "running",
    observed: "pending",
    revision: 0,
    teamStorage: {
      home: "home",
      usrLocal: "tools",
      memoryMode: "managed",
      personalMemory: null,
      projects: [
        { projectId: "design", volume: "ob-proj-design", readOnly: true },
      ],
    },
  },
  agent: "a".repeat(64),
  screen: "b".repeat(64),
  memory: null,
  expiresAt: 1234,
}

test("Team grants bind exact placement, roles, expiry and containers and omit shared memory", () => {
  const members = teamMembers(grant)
  expect(members.size).toBe(2)
  expect(members.get(grant.agent)).toContainEqual({
    name: "ob-proj-design",
    path: "/home/agent/workspace/shared/design",
    writable: false,
  })
  for (const patch of [
    { screen: grant.agent },
    { memory: "c".repeat(64) },
    { agent: "a" },
    { assignment: { ...grant.assignment, revision: 2 } },
    { assignment: { ...grant.assignment, teamStorage: null } },
  ]) {
    const other = { ...grant, ...patch }
    expect(() => teamMembers(other)).toThrow()
    expect(teamDigest(other)).not.toBe(teamDigest(grant))
  }
  expect(teamDigest({ ...grant, expiresAt: 999 })).not.toBe(teamDigest(grant))
})

test("project files require a distinct protocol and a unique mounted root file with an exact digest", () => {
  const file = {
    projectId: "design",
    name: "README.md",
    sha256: "a".repeat(64),
  }
  const other = { ...grant, projectFiles: [file] }
  expect(teamCommand(grant)).toBe(`ob-team-v1 ${teamDigest(grant)}`)
  expect(teamCommand(other)).toBe(`ob-team-files-v1 ${teamDigest(other)}`)
  expect(teamMembers(other)).toEqual(teamMembers(grant))
  expect(teamDigest(other)).not.toBe(teamDigest(grant))
  for (const projectFiles of [
    [],
    [file, file],
    Array.from({ length: 33 }, (_, i) => ({ ...file, name: `${i}.txt` })),
    [{ ...file, projectId: "unmounted" }],
    [{ ...file, sha256: "c" }],
    [{ ...file, root: "/tmp" }],
    ...[
      "../key.txt",
      ".hidden.md",
      "inner/file.txt",
      "plain",
      "run.js",
      "a.txt\n",
    ].map((name) => [{ ...file, name }]),
  ])
    expect(() => teamMembers({ ...grant, projectFiles })).toThrow()
})

test("Docker declarations and actual mounts must both match the complete read-only grant", () => {
  const name = "ob-proj-design"
  const path = "/home/agent/workspace/shared/design"
  const spec = {
    Type: "volume",
    Target: path,
    Source: name,
    ReadOnly: true,
    VolumeOptions: { NoCopy: true },
  }
  const seen = {
    Type: "volume",
    Destination: path,
    Name: name,
    Driver: "local",
    RW: false,
  }
  const fields = [
    grant.agent,
    "created",
    "no",
    "none",
    "false",
    "true",
    '["ALL"]',
    "null",
    "null",
    "null",
    "null",
    JSON.stringify([spec]),
    JSON.stringify([seen]),
  ]
  function check(index: number, value: string) {
    const input = [...fields]
    input[index] = value
    verifyTeamContainer(
      grant.agent,
      [{ name, path, writable: false }],
      input.join("\n"),
    )
  }
  check(0, grant.agent)
  for (const [i, v] of [
    grant.screen,
    "running",
    "always",
    "host",
    "true",
    "false",
    "null",
    '["SYS_ADMIN"]',
    '["bind"]',
    '["other"]',
    "{}",
  ].entries())
    expect(() => check(i, v)).toThrow()
  for (const change of [
    { ReadOnly: false },
    { Target: "/other" },
    { Source: "foreign" },
    { VolumeOptions: { NoCopy: true, Subpath: "child" } },
    { VolumeOptions: {} },
  ])
    expect(() => check(11, JSON.stringify([{ ...spec, ...change }]))).toThrow()
  for (const change of [
    { Type: "bind" },
    { Name: "foreign" },
    { Destination: "/other" },
    { Driver: "remote" },
    { RW: true },
  ])
    expect(() => check(12, JSON.stringify([{ ...seen, ...change }]))).toThrow()
  expect(() => check(12, JSON.stringify([seen, seen]))).toThrow()
})

test("Team challenges accept fragmentation and reject oversized, trailing and unfinished messages", async () => {
  const line = (...parts: string[]) =>
    leaseLine(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(Buffer.from(part))
          controller.close()
        },
      }).getReader(),
    )
  expect(await line("a", "b\n")).toBe("ab")
  for (const data of [
    `${"a".repeat(160)}\n`,
    "a\nextra",
    "a\nb\n",
    "partial",
    "",
  ])
    await expect(line(data)).rejects.toThrow("unavailable")
})

test("a stop receipt requires the matching challenge followed by EOF", async () => {
  const check = (...chunks: string[]) =>
    leaseStopped(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(Buffer.from(chunk))
          controller.close()
        },
      }).getReader(),
      "abc",
    )
  await check("stopped ", "abc\n")
  await expect(check("stopped abc\n", "extra")).rejects.toThrow()
  await expect(check("stopped other\n")).rejects.toThrow()
})

test("partial startup stops all attempted members even after a failed stop", async () => {
  const events: string[] = []
  const ids = ["memory", "agent", "screen"]
  const engine = {
    start(id: string) {
      events.push(`start ${id}`)
    },
    running: () => true,
    stop(id: string) {
      events.push(`stop ${id}`)
      if (id === "agent") throw Error("stop failed")
    },
  }
  await runTeamGroup(ids, engine, async () => events.length === 0)
  expect(events).toEqual(["start memory", "stop memory"])
  events.length = 0
  await expect(
    runTeamGroup(ids, engine, async () => events.length < 2),
  ).rejects.toThrow()
  expect(events).toEqual([
    "start memory",
    "start agent",
    "stop agent",
    "stop memory",
  ])
  events.length = 0
  await expect(
    runTeamGroup(
      ids,
      {
        ...engine,
        start(id) {
          engine.start(id)
          if (id === "agent") throw Error("lost start")
        },
      },
      async () => true,
    ),
  ).rejects.toThrow()
  expect(events).toEqual([
    "start memory",
    "start agent",
    "stop agent",
    "stop memory",
  ])
})
