import { expect, test } from "bun:test"
import { sandboxDigest, sandboxInput, sandboxProfile } from "./sandbox-grant"
import { reserveNodeSandbox } from "./sandbox-session"
import { sandboxFixture } from "./sandbox-test-support"

test("node reservations validate authorization, timing, image and input atomically", () => {
  const { db, login, plan } = sandboxFixture()
  try {
    const reserve = (changes: Partial<typeof plan>) =>
      reserveNodeSandbox(db, login, { ...plan, ...changes }, ["east"])
    for (const changes of [
      { image: "sandbox:latest" },
      { expiresAt: Date.now() + 2000 },
      { expiresAt: Date.now() + 130000 },
      { idleMs: 999 },
      { idleMs: 60001 },
      { diskMiB: 0 },
      { input: { ...plan.input, source: "/home/agent/.ssh/key" } },
    ])
      expect(() => reserve(changes)).toThrow()
    expect(() =>
      reserveNodeSandbox(db, { ...login, owner: "other" }, plan, ["east"]),
    ).toThrow()
    expect(() => reserveNodeSandbox(db, login, plan, [])).toThrow()
    expect(db.placement.active()).toHaveLength(0)
    const grant = reserve({})
    expect(grant.assignment).toMatchObject({
      kind: "sandbox",
      cpuMillis: 1000,
      memoryMiB: 1024,
      diskMiB: 128,
      node: "east",
    })
    expect(JSON.stringify(grant)).not.toContain("hello")
    expect(() => reserve({})).toThrow()
    expect(sandboxProfile({ ...grant, profile: "code" }).network).toBe("off")
    expect(sandboxDigest(grant)).not.toBe(
      sandboxDigest({ ...grant, profile: "code" }),
    )
    for (const changes of [
      { cpuMillis: 1 },
      { volumes: ["private"] },
      { revision: 1 },
      { kind: "desktop" as const },
    ])
      expect(() =>
        sandboxProfile({
          ...grant,
          assignment: { ...grant.assignment, ...changes },
        }),
      ).toThrow()
  } finally {
    db.close()
  }
})
test("sandbox snapshots enforce the copy-in exclusions and UTF-8 bound", () => {
  const source = "/home/agent/demo.txt"
  for (const text of ["", "\0", "\ud800", "é".repeat(4097)])
    expect(() => sandboxInput({ source, text })).toThrow()
  for (const name of [
    "../escape",
    ".env",
    ".openviking/k",
    "auth.json",
    "cert.pem",
  ])
    expect(() =>
      sandboxInput({ source: `/home/agent/${name}`, text: "test" }),
    ).toThrow()
  expect(sandboxInput({ source, text: "é".repeat(4096) }).payload.length).toBe(
    10924,
  )
  expect(sandboxInput().inputHash).toBeNull()
})
