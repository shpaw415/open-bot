import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { workerStages } from "../apps/control/src/workers/stages"
import { asserted, checkPrivateOutput } from "./worker-e2e/evidence"

const scenarios = ["approval", "admin"]
export const gatewayCases = [
  "order gateway validates before reserving and cannot reopen after failure or closure",
  "idle approval failure permanently denies the still-bound upstream",
  "close waits for a pending receipt read after disconnect",
  ...scenarios.map(
    (loss) =>
      `HTTPS orders commit once while the desktop sleeps and fence retries on loss of ${loss}`,
  ),
]

function sample(line: string) {
  // A subprocess error can include private request values. Project only
  // bounded host measurements, even when reporting a failed delivery.
  try {
    const { gateway, deliveries } = JSON.parse(line)
    if (
      !scenarios.includes(gateway) ||
      !Array.isArray(deliveries) ||
      deliveries.length > 2
    )
      throw Error()
    const pair = deliveries.map(({ depth, elapsedMs, stage, status }) => {
      if (
        ![0, 1, 2].includes(depth) ||
        !Number.isSafeInteger(elapsedMs) ||
        elapsedMs <= 0 ||
        elapsedMs > 60000 ||
        !(stage === "ingress" || workerStages.includes(stage)) ||
        !Number.isInteger(status) ||
        status < 100 ||
        status > 599
      )
        throw Error()
      return { depth, elapsedMs, stage, status }
    })
    return { gateway, deliveries: pair }
  } catch {
    throw Error("Invalid gateway delivery measurements")
  }
}

// The test child has exited. Read only the two private measurement files,
// never pipes shared with Nginx or other descendants.
export function gatewayReports(dir: string) {
  return scenarios.flatMap((loss) => {
    const file = join(dir, `gateway-${loss}.json`)
    if (!existsSync(file)) return []
    if (statSync(file).size > 1024) throw Error("Oversized gateway report")
    return [readFileSync(file, "utf8")]
  })
}

export function gatewayEvidence(code: number, lines: string[], xml: string) {
  checkPrivateOutput(...lines)
  if (lines.length > scenarios.length)
    throw Error("Unexpected gateway deliveries")
  const reports = lines.map(sample)
  if (
    code !== 0 ||
    reports.some(
      ({ deliveries }) =>
        !deliveries.some(
          (d) => d.depth === 2 && d.stage === "notified" && d.status === 200,
        ) ||
        !deliveries.some(
          (d) => d.depth === 0 && d.stage === "lookup" && d.status === 200,
        ),
    )
  )
    throw Error(`Gateway startup exercise failed ${JSON.stringify(reports)}`)
  if (scenarios.some((loss) => !reports.some((r) => r.gateway === loss)))
    throw Error("Missing gateway deliveries")
  const cases = asserted(xml, gatewayCases)
  if (cases !== gatewayCases.length)
    throw Error("Unexpected gateway case count")
  return { cases, reports }
}
