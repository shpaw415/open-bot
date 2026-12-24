import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { duringStartup } from "./assigned-worker-overlap"
import {
  gatewayCases,
  gatewayEvidence,
  gatewayReports,
} from "./gateway-evidence"

const xml = `<testsuites tests="5" failures="0" skipped="0">
${gatewayCases.map((name) => `<testcase name="${name}" assertions="1"/>`).join("\n")}
</testsuites>`
const writer = { depth: 2, elapsedMs: 1800, stage: "notified", status: 200 }
const read = { depth: 0, elapsedMs: 1799, stage: "lookup", status: 200 }
const row = (gateway: string, ...deliveries: unknown[]) =>
  JSON.stringify({ gateway, deliveries })
const admin = row("admin", read, writer)
const approval = row("approval", writer, read)
const output = `${admin}\n${approval}`

test("gateway evidence requires both committed deliveries and read-only duplicates, in either order", () => {
  expect(gatewayEvidence(0, [admin, approval], xml)).toEqual({
    cases: 5,
    reports: [
      { gateway: "admin", deliveries: [read, writer] },
      { gateway: "approval", deliveries: [writer, read] },
    ],
  })
  for (const invalid of [
    admin,
    `${admin}\n${admin}`,
    `${output}\n${admin}`,
    `${row("approval", writer, writer)}\n${admin}`,
    `${row("approval", writer, { ...read, stage: "queue" })}\n${admin}`,
    `${row("approval", writer, { ...read, status: 503 })}\n${admin}`,
    `${row("approval", writer, { ...read, elapsedMs: 0 })}\n${admin}`,
  ])
    expect(() => gatewayEvidence(0, invalid.split("\n"), xml)).toThrow()
  for (const broken of [
    xml.replace('skipped="0"', 'skipped="1"'),
    xml.replace('assertions="1"', 'assertions="0"'),
    xml.replace("admin", "other"),
    "",
  ])
    expect(() => gatewayEvidence(0, [admin, approval], broken)).toThrow()
  expect(() => gatewayEvidence(1, [admin, approval], xml)).toThrow()
})

test("failed startup measurements disclose only bounded host fields", () => {
  const sentinel = "private-sentinel"
  const sample = row(
    "approval",
    { ...writer, status: 503, stage: "aborted", other: sentinel },
    read,
  )
  expect(() => gatewayEvidence(1, [sample], "")).toThrow(
    Error(
      `Gateway startup exercise failed [${row("approval", { ...writer, status: 503, stage: "aborted" }, read)}]`,
    ),
  )
  for (const invalid of [
    `{"gateway":${sentinel}`,
    row(sentinel, writer, read),
    row("approval", { ...writer, stage: sentinel }, read),
    row("approval", writer, { ...read, elapsedMs: 60001 }),
    row("admin", null, writer),
    row("approval", writer, { ...read, depth: 3 }),
    row("approval", writer, { ...read, status: 1000 }),
  ])
    expect(() => gatewayEvidence(1, [invalid], "")).toThrow(
      "Invalid gateway delivery measurements",
    )
  expect(() => gatewayEvidence(0, ["ob_session=example"], xml)).toThrow(
    "Unexpected credential material",
  )
})

test("a missing reply preserves the other delivery only as failure evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-test-"))
  try {
    expect(gatewayReports(dir)).toEqual([])
    const file = join(dir, "gateway-approval.json")
    const partial = row("approval", writer)
    writeFileSync(file, partial)
    const reports = gatewayReports(dir)
    expect(reports).toEqual([partial])
    for (const code of [0, 1])
      expect(() => gatewayEvidence(code, [...reports, admin], xml)).toThrow(
        partial,
      )
    writeFileSync(file, "x".repeat(1025))
    expect(() => gatewayReports(dir)).toThrow("Oversized gateway report")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a failed wake is distinct from a completed wake without a test window", async () => {
  const run = (wake: () => Promise<boolean>) =>
    duringStartup(
      wake,
      async () => false,
      async () => {
        throw Error("unexpected delivery")
      },
    )
  await expect(
    run(async () => {
      throw Error("private-sentinel")
    }),
  ).rejects.toThrow(Error("Desktop wake failed"))
  await expect(run(async () => false)).rejects.toThrow(
    Error("Desktop wake failed"),
  )
  await expect(run(async () => true)).rejects.toThrow(
    "No startup window for assigned orders",
  )
})

test("the startup window accepts a finished delivery and preserves evidence on overrun", async () => {
  const evidence = gatewayEvidence(0, [admin, approval], xml)
  const later = Promise.withResolvers<boolean>()
  const result = await duringStartup(
    () => later.promise,
    async () => true,
    async () => {
      setImmediate(() => later.resolve(true))
      return evidence
    },
  )
  expect(result).toMatchObject(evidence)
  const early = Promise.withResolvers<boolean>()
  const late = duringStartup(
    () => early.promise,
    async () => true,
    async () => {
      early.resolve(true)
      return evidence
    },
  )
  await expect(late).rejects.toThrow(
    "Assigned orders outlasted desktop startup",
  )
  await expect(late).rejects.toThrow(JSON.stringify(evidence.reports))
})

test("after launch, delivery failures take precedence over a sanitized wake failure", async () => {
  for (const failed of [true, false]) {
    const startup = Promise.withResolvers<boolean>()
    const result = duringStartup(
      () => startup.promise,
      async () => true,
      async () => {
        startup.reject(Error("private-sentinel"))
        if (failed) throw Error("Delivery failed")
        return { cases: 2 }
      },
    )
    await expect(result).rejects.toThrow(
      Error(failed ? "Delivery failed" : "Desktop wake failed"),
    )
  }
})
