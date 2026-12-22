// An offline gate for anonymized results. Never starts a user's agent or changes defaults.
export const pilots = ["stock-dashboard", "floating-voice"] as const
type Trial = {
  pilot: (typeof pilots)[number]
  pair: number
  react: boolean
  pass: boolean
  minutes: number
  lines: number
  errors: number
  repairs: number
  regression: boolean
}
const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0)
function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return (sorted[mid]! + sorted[sorted.length % 2 ? mid : mid - 1]!) / 2
}
export function score(trials: Trial[]) {
  if (trials.length !== 20) throw Error("Expected ten pairs")
  const results: Trial[] = []
  for (const pilot of pilots) {
    const runs = trials.filter((r) => r.pilot === pilot)
    const checks = pilot === "stock-dashboard" ? 10 : 8
    const largest = Math.max(
      0,
      ...runs.filter((r) => r.pass).map((r) => r.lines),
    )
    for (let pair = 1; pair <= 5; pair++)
      for (const react of [false, true]) {
        const row = runs.find((r) => r.pair === pair && r.react === react)
        if (
          !row ||
          typeof row.pass !== "boolean" ||
          typeof row.regression !== "boolean" ||
          ![row.minutes, row.lines, row.errors, row.repairs].every(
            (n) => Number.isFinite(n) && n >= 0,
          ) ||
          ![row.lines, row.errors, row.repairs].every(Number.isInteger) ||
          row.errors > checks ||
          (row.pass &&
            (row.minutes > 60 ||
              row.repairs > 12 ||
              !row.minutes ||
              !row.lines))
        )
          throw Error("Invalid or missing paired result")
        results.push(
          row.pass
            ? row
            : {
                ...row,
                lines: largest + 1,
                minutes: 60,
                repairs: 12,
                errors: checks,
              },
        )
      }
  }
  function summarize(react: boolean) {
    const arm = results.filter((r) => r.react === react)
    const wins = arm.filter((r) => r.pass)
    const metrics = (rows: Trial[]) => ({
      minutes: median(rows.map((r) => r.minutes)),
      lines: median(rows.map((r) => r.lines)),
    })
    return {
      ...metrics(arm),
      successfulOnly: wins.length ? metrics(wins) : null,
      success: wins.length,
      counts: pilots.map(
        (pilot) => wins.filter((r) => r.pilot === pilot).length,
      ),
      errors: sum(arm.map((r) => r.errors)),
      repairs: sum(arm.map((r) => r.repairs)),
    }
  }
  const baseline = summarize(false),
    react = summarize(true)
  const eligible =
    react.success >= 9 &&
    baseline.counts.every((n, i) => n > 0 && react.counts[i]! >= n) &&
    react.minutes <= baseline.minutes * 0.75 &&
    react.lines <= baseline.lines * 0.75 &&
    react.errors <= baseline.errors &&
    react.repairs <= baseline.repairs &&
    !results.some((r) => r.regression)
  return { baseline, react, authoringGate: eligible }
}
if (import.meta.main) {
  const result = score(await Bun.file(process.argv[2]!).json())
  console.log(JSON.stringify(result, null, 2))
  if (!result.authoringGate) process.exitCode = 1
}
