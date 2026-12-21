import { expect, test } from "bun:test"
import { siteEvidence, siteGates, siteTiming } from "./site-gates"

function report(skipped: string[] = []) {
  const titles = [...new Set(Object.values(siteGates).flat())]
  const body = titles
    .map((title) =>
      skipped.includes(title)
        ? `<testcase name="${title}" assertions="0"><skipped /></testcase>`
        : `<testcase name="${title}" assertions="1" />`,
    )
    .join("\n")
  return `<testsuites tests="${titles.length}" failures="0" skipped="${skipped.length}">${body}</testsuites>`
}

test("site verification requires evidence for each gate and identifies unrun Docker checks", () => {
  const full = report()
  const staticRun = report(siteGates.dynamic.slice(0, 2))
  expect(siteEvidence(full, true).gates).toEqual({
    static: "passed",
    isolation: "passed",
    recovery: "passed",
    dynamic: "passed",
    live: "passed",
  })
  expect(siteEvidence(staticRun, false).gates).toMatchObject({
    dynamic: "not run",
    live: "not run",
  })
  expect(() => siteEvidence(staticRun, true)).toThrow()
  expect(() =>
    siteEvidence(report(siteGates.dynamic.slice(1, 3)), false),
  ).toThrow()
  for (const invalid of [
    full.slice(0, -5),
    full.replace('failures="0"', 'failures="1"'),
    full.replace('assertions="1"', 'assertions="0"'),
    full.replace("SQLITE_FULL", "removed"),
    full.replace("a replay gap", "removed"),
  ])
    expect(() => siteEvidence(invalid, true)).toThrow()
})

test("the first byte report is mandatory and only carries bounded numerical fields", () => {
  const sample = { firstMs: 0.5, warmSamples: 30, p50Ms: 0.08, p95Ms: 0.12 }
  const output = JSON.stringify({
    loopback: { ...sample, extra: "private" },
    traffic: { requests: 34 },
  })
  expect(siteTiming(`bun test\n${output}`)).toEqual(sample)
  for (const text of [
    "",
    `${output}\n${output}`,
    output.replace("30", "0"),
    output.replace("0.08", "1"),
    output.replace("0.5", "-1"),
    output.replace("0.12", "null"),
  ])
    expect(() => siteTiming(text)).toThrow()
})
