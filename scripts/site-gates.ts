// Check Bun's local JUnit evidence as well as the test process exit code.
// Required cases must have assertions and cannot be skipped by a filter.
const dockerCases = [
  "real site workers start lazily, share only by approval, recheck access and retire",
  "the archived field notes example runs HTTP and live commands on Supabase with no desktop",
]
export const siteGates = {
  static: [
    "CLI upload and HTTPS after cold restart",
    "public files, conditional requests",
    "owner metrics separate sites",
    "normal hosting refuses a Worker archive",
    "hosting metrics report actual storage",
  ],
  isolation: [
    "two owners cannot reuse preview credentials",
    "canonical domain reservations serialize",
    "lost proof, stale routing",
    "matching proof alone cannot activate",
    "manifest validation is closed",
    "only the owner opens a preview",
  ],
  recovery: [
    "concurrent promotions choose one revision",
    "an interrupted HTTP upload",
    "SQLITE_FULL preserves retained builds",
    "rollback refuses incompatible binding data",
    "retired builds cannot reclaim",
    "restoring a backup or suspending the site owner",
    "a bounded room survives restarts and paused restore",
  ],
  dynamic: [
    ...dockerCases,
    "a cold-start refusal cannot displace",
    "a site that loses access in the queue",
    "site compute budgets count actual shared dispatch",
    "cold-start limits survive failed launches",
    "mixed and API-only digests bind private code",
    "placements isolate site JSON",
    "notes are read per site",
    "exact approved routes isolate credentials",
  ],
  live: [
    dockerCases[1],
    "a revoked in-flight command",
    "a replay gap, cursor forgery",
    "the gateway handles replay",
    "exact approved routes isolate credentials",
  ],
}

export function siteEvidence(xml: string, workers: boolean) {
  // Bun emits a self-closing testcase on success, a nested skipped or
  // failure element otherwise. Only the two real Docker cases are optional.
  const summary = xml.match(
    /<testsuites [^>]*tests="(\d+)"[^>]*failures="0" skipped="(\d+)"/,
  )
  const rows = Array.from(
    xml.matchAll(/<testcase name="([^"]+)"[^>]*assertions="(\d+)"\s*(\/?)>/g),
  )
  const skipped = rows.filter((r) => !r[3]).map((r) => r[1])
  const expectedSkipped = workers ? 0 : dockerCases.length
  if (
    !summary ||
    !xml.trimEnd().endsWith("</testsuites>") ||
    rows.length !== Number(summary[1]) ||
    Number(summary[2]) !== expectedSkipped ||
    skipped.length !== expectedSkipped ||
    (!workers && !dockerCases.every((title) => skipped.includes(title)))
  )
    throw Error("Incomplete site test run or unexpected skips")
  const passed = rows.filter((r) => r[3] && Number(r[2]) > 0).map((r) => r[1])
  const gates: Record<string, string> = {}
  for (const [name, checks] of Object.entries(siteGates)) {
    if (!workers && (name === "dynamic" || name === "live")) {
      gates[name] = "not run"
      continue
    }
    for (const check of checks) {
      if (!passed.some((title) => title.startsWith(check)))
        throw Error(`Missing site evidence for ${check}`)
    }
    gates[name] = "passed"
  }
  return {
    passed: rows.length - expectedSkipped,
    skipped: expectedSkipped,
    gates,
  }
}

export function siteTiming(output: string) {
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith('{"loopback":'))
  if (lines.length !== 1) throw Error("Expected one site timing probe")
  const { firstMs, warmSamples, p50Ms, p95Ms } = JSON.parse(lines[0]).loopback
  if (
    warmSamples !== 30 ||
    ![firstMs, p50Ms, p95Ms].every((v) => Number.isFinite(v) && v >= 0) ||
    p50Ms > p95Ms
  )
    throw Error("Invalid site timing probe")
  return { firstMs, warmSamples, p50Ms, p95Ms }
}
