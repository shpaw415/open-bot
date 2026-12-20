type Sample = { n: number; p50: number; p95: number }
export type DesktopReport = {
  wakeMs: Sample
  desktopPssMiB: Sample
  failures: number
}
export type OrderReport = {
  placement: string
  image: string
  failures: number
  warmMs: Sample
  coldMs: Sample
  idlePssMiB: Sample
  desktop: Record<string, number>
  afterReopen: Record<string, number>
}

export function workerGates(desktop: DesktopReport, reports: OrderReport[]) {
  const pair = reports.filter((r) => r.placement !== "single")
  const shared = pair.find((r) => r.placement === "shared")
  const dedicated = pair.find((r) => r.placement === "dedicated")
  function valid(s: Sample, n: number) {
    return s?.n >= n && Number.isFinite(s.p95) && s.p95 >= s.p50 && s.p50 > 0
  }
  if (
    !shared ||
    !dedicated ||
    pair.length !== 2 ||
    shared.image !== dedicated.image ||
    !valid(desktop.wakeMs, 20) ||
    !valid(desktop.desktopPssMiB, 1) ||
    pair.some(
      (r) =>
        !valid(r.warmMs, 100) ||
        !valid(r.coldMs, 20) ||
        !valid(r.idlePssMiB, 20),
    )
  ) {
    throw Error("Incomplete Worker or desktop observations")
  }
  return {
    successful:
      desktop.failures === 0 && reports.every((r) => r.failures === 0),
    noWake: reports.every((r) =>
      [r.desktop, r.afterReopen].every((counts) =>
        [
          "lifecycle",
          "wake",
          "ensurePage",
          "spawn",
          "touch",
          "start",
          "exec",
          "pageWake",
        ].every((key) => counts[key] === 0),
      ),
    ),
    warm: pair.every((r) => r.warmMs.p95 < 100),
    cold: pair.every((r) => r.coldMs.p95 < desktop.wakeMs.p95),
    idle:
      shared.idlePssMiB.p50 <
      Math.min(dedicated.idlePssMiB.p50, desktop.desktopPssMiB.p50),
  }
}
