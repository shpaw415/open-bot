type Sample = { n: number; p50: number; p95: number }
export function desktopImages(value: Record<string, string>) {
  const { OPENCODE_IMAGE, COMPUTER_IMAGE, VIKING_IMAGE } = value
  const images = { OPENCODE_IMAGE, COMPUTER_IMAGE, VIKING_IMAGE }
  if (
    !Object.values(images).every(
      (id) => typeof id === "string" && /^sha256:[a-f0-9]{64}$/.test(id),
    )
  )
    throw Error("Missing desktop image ID")
  return images
}

export type DesktopReport = {
  wakeMs: Sample
  desktopPssMiB: Sample
  failures: number
}
export type OrderReport = {
  starts: number
  startupMs: Sample
  commitMs: Sample
  queueMs: Sample
  fanoutMs: Sample
  placement: string
  image: string
  failures: number
  warmMs: Sample
  coldMs: Sample
  evictionMs: Sample
  idlePssMiB: Sample
  desktop: Record<string, number>
  afterReopen: Record<string, number>
}

function valid(s: Sample, n: number, allowZero = false) {
  return (
    Number.isSafeInteger(s?.n) &&
    s.n === n &&
    Number.isFinite(s.p95) &&
    Number.isFinite(s.p50) &&
    s.p95 >= s.p50 &&
    (allowZero ? s.p50 >= 0 : s.p50 > 0)
  )
}

function noWake(counts: Record<string, number>) {
  return [
    "lifecycle",
    "wake",
    "ensurePage",
    "spawn",
    "touch",
    "start",
    "exec",
    "pageWake",
  ].every((key) => counts?.[key] === 0)
}

// The single-isolate baseline bypasses the broker, so has no commit metrics.
export function verifyOrderSamples(reports: OrderReport[], image: string) {
  const single = reports.find((r) => r.placement === "single")
  if (
    reports.length !== 3 ||
    !single ||
    reports.some((r) => r.image !== image) ||
    !valid(single.coldMs, 20) ||
    !valid(single.warmMs, 100) ||
    !valid(single.idlePssMiB, 20) ||
    !valid(single.evictionMs, 20)
  )
    throw Error("Incomplete Worker benchmark")
}

export function workerGates(desktop: DesktopReport, reports: OrderReport[]) {
  const pair = reports.filter((r) => r.placement !== "single")
  const shared = pair.find((r) => r.placement === "shared")
  const dedicated = pair.find((r) => r.placement === "dedicated")
  if (
    !shared ||
    !dedicated ||
    pair.length !== 2 ||
    shared.image !== dedicated.image ||
    !valid(desktop.wakeMs, 20) ||
    !valid(desktop.desktopPssMiB, 3) ||
    pair.some(
      (r) =>
        r.starts !== (r.placement === "dedicated" ? 42 : 21) ||
        !valid(r.startupMs, 21) ||
        !valid(r.commitMs, 129, true) ||
        !valid(r.queueMs, 129, true) ||
        !valid(r.fanoutMs, 129, true) ||
        !valid(r.warmMs, 100) ||
        !valid(r.coldMs, 20) ||
        !valid(r.evictionMs, 20) ||
        !valid(r.idlePssMiB, 20),
    )
  ) {
    throw Error("Incomplete Worker or desktop observations")
  }
  return {
    successful:
      desktop.failures === 0 && reports.every((r) => r.failures === 0),
    noWake: reports.every((r) => noWake(r.desktop) && noWake(r.afterReopen)),
    warm: pair.every((r) => r.warmMs.p95 < 100),
    cold: pair.every((r) => r.coldMs.p95 < desktop.wakeMs.p95),
    idle:
      shared.idlePssMiB.p50 <
      Math.min(dedicated.idlePssMiB.p50, desktop.desktopPssMiB.p50),
  }
}

// An empty test filter or an accidentally skipped benchmark can exit zero.
export function checkRoomReport(
  output: string,
  mode: string,
  image: string,
  version: 1 | 2 = 1,
) {
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith('{"roomSize":'))
  if (lines.length !== 1) throw Error("Expected exactly one room report")
  const report = JSON.parse(lines[0])
  const paced = mode === "paced"
  if (
    report.version !== version ||
    report.image !== image ||
    report.paced !== paced ||
    report.roomSize !== (paced ? 16 : Number(mode)) ||
    report.starts !== (paced ? 1 : 20) ||
    !noWake(report.desktop) ||
    !valid(report.startupMs, report.starts) ||
    !valid(report.commitMs, paced ? 125 : 120, true) ||
    !valid(report.fanoutMs, paced ? 125 : 120, true) ||
    !valid(report.queueMs, paced ? 125 : 120, true) ||
    !valid(report.warmMs, paced ? 124 : 100) ||
    report.warmMs.p95 >= 100 ||
    (paced &&
      (!Number.isFinite(report.elapsedMs) ||
        report.elapsedMs < 60000 ||
        !Number.isFinite(report.messagesPerSecond) ||
        report.messagesPerSecond < 1.9 ||
        Math.abs(report.messagesPerSecond - 124000 / report.elapsedMs) >
          0.0001)) ||
    (!paced &&
      (!valid(report.coldMs, 20) ||
        !valid(report.idleControlMiB, 5) ||
        !valid(report.idleRoomMiB, 5) ||
        !Array.isArray(report.addedKiBPerSocket) ||
        report.addedKiBPerSocket.length !== 5 ||
        !report.addedKiBPerSocket.every(Number.isFinite)))
  )
    throw Error("Incomplete or mismatched room observations")
}
