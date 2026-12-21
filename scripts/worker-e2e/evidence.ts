export const placements = ["dedicated", "shared", "legacy"] as const
export type Measurement = {
  phase: "awake" | "asleep"
  placement: (typeof placements)[number]
  dispatches: number
  commits: number
  starts: number
  elapsedMs: number
  commitMs: number
  wake: number
}

// Do not forward arbitrary subprocess output, even when a child fails.
export function measurements(output: string, phase: Measurement["phase"]) {
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith('{"phase":'))
  return measurementRows(
    lines.map((line) => JSON.parse(line)),
    phase,
  )
}

export function measurementRows(
  rows: Measurement[],
  phase: Measurement["phase"],
) {
  if (rows.length !== placements.length)
    throw Error("Missing Worker measurements")
  return placements.map((placement, index) => {
    const data = rows[index]
    const { commits, dispatches, starts, wake, elapsedMs, commitMs } = data
    if (
      data.phase !== phase ||
      data.placement !== placement ||
      wake !== 0 ||
      commits !== (placement === "legacy" ? 1 : 2) ||
      dispatches !== commits * 2 ||
      ![starts, elapsedMs, commitMs].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      starts < 1 ||
      elapsedMs === 0 ||
      commitMs > elapsedMs
    )
      throw Error("Invalid Worker evidence")
    return {
      phase,
      placement,
      commits,
      dispatches,
      starts,
      wake,
      elapsedMs,
      commitMs,
    }
  })
}

export function asserted(xml: string, required: readonly string[]) {
  const summary = xml.match(
    /<testsuites [^>]*tests="(\d+)"[^>]*failures="0" skipped="0"/,
  )
  const rows = Array.from(
    xml.matchAll(/<testcase name="([^"]+)"[^>]*assertions="(\d+)"\s*(\/?)>/g),
  )
  if (
    !summary ||
    !xml.trimEnd().endsWith("</testsuites>") ||
    !rows.length ||
    rows.length !== Number(summary[1]) ||
    rows.some((r) => !r[3])
  )
    throw Error("Incomplete Worker test run or unexpected skip")
  for (const title of required)
    if (!rows.some((r) => r[1].startsWith(title) && Number(r[2]) > 0))
      throw Error(`Missing required check for ${title}`)
  return rows.length
}

// The isolated checks use 32-byte hex credentials. Their diagnostic channel
// has no reason to carry tokens, digests or session cookies, even on success.
export function checkPrivateOutput(...logs: string[]) {
  if (
    logs.some((log) => /[a-f0-9]{64}|(?:ob_session|__Host-ob_site)=/i.test(log))
  )
    throw Error("Unexpected credential material in Worker diagnostics")
}
