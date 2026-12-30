// Only a new council chooses an effort. Existing reviews without one keep
// their original prompt and receipt format, including after a resume.
export const reviewTargets = { minimal: 7, medium: 8.5, high: 10 } as const
export type ReviewEffort = keyof typeof reviewTargets

export function isReviewEffort(value: unknown): value is ReviewEffort {
  return typeof value === "string" && Object.hasOwn(reviewTargets, value)
}

export const scoreInstructions = `Write a plain text final report, no JSON, bullets or fences. Use one field per line:
Score: 8.5/10
Change: ui.tsx, the result count is hard to find, put it beside the filter
Checked: traced search and empty results
Unverified: live mobile layout
Score independently from 0 to 10 (at most one decimal). Start at 10 and deduct for evidenced issues in your role. Reserve 10 for no outstanding changes. For each deduction give a concrete change with location, impact and fix. Use Required: instead of Change: for any security or privacy risk, data loss, broken core behavior, missing agreed requirement, release violation or incomplete source coverage. Required changes prevent approval at every effort. At 10 omit change lines. Include at least one Checked: line with evidence. Use Unverified: only for outstanding live checks. Repeat fields as needed except Score. Never invent work to reach a score.`

function invalid(reason: string, detail: string) {
  return { ok: false as const, reason, detail }
}

// No partial parsing: dropping a malformed line could hide a required fix.
// The bridge also uses this parser before carrying forward page evidence.
export function parseScore(text: string) {
  const lines = text.trim().split(/\r?\n/)
  const match = /^Score: (10(?:\.0)?|[0-9](?:\.[0-9])?)\/10$/.exec(
    lines.shift()?.trim() ?? "",
  )
  if (!match)
    return invalid(
      "invalid_score",
      "Start with Score: N/10 from 0 to 10, with at most one decimal",
    )
  const score = Number(match[1])
  const blockers: string[] = []
  const recommendations: string[] = []
  const checked: string[] = []
  const unverified: string[] = []
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const field = /^(Required|Change|Checked|Unverified): (.+)$/.exec(line)
    const value = field?.[2]?.trim()
    if (
      !field ||
      !value ||
      /^(?:none|n\/a|no changes?)(?: needed)?[.!]?$/i.test(value)
    )
      return invalid(
        "invalid_score_field",
        "Use a nonempty Required, Change, Checked or Unverified line. Omit empty fields.",
      )
    switch (field[1]) {
      case "Required":
        blockers.push(value)
        break
      case "Change":
        recommendations.push(value)
        break
      case "Checked":
        checked.push(value)
        break
      case "Unverified":
        unverified.push(value)
        break
    }
  }
  if (!checked.length)
    return invalid(
      "invalid_checked",
      "Include at least one Checked line with source evidence",
    )
  if (score < 10 && !blockers.length && !recommendations.length)
    return invalid(
      "missing_change",
      "Give a concrete change for each deduction",
    )
  if (score === 10 && (blockers.length || recommendations.length))
    return invalid(
      "inconsistent_score",
      "A 10/10 report cannot request changes",
    )
  return {
    ok: true as const,
    score,
    blockers,
    recommendations,
    checked,
    unverified,
  }
}
