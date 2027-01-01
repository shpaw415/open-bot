/** A discussion about one revision. Never a grant to install or publish. */
export type PluginPlan = {
  plugin: string
  effort: "minimal" | "medium" | "high"
  version: number
}

export type PlanAnswer = { action: "start" } | { action: "changes"; text: string }

// Only decode answers for a server-created plan, never an ordinary reply.
export function asPlanAnswer(answer: unknown): PlanAnswer | null {
  if (!answer || typeof answer !== "object" || !("action" in answer)) return null
  const fields = Object.keys(answer).length
  if (answer.action === "start" && fields === 1) return { action: "start" }
  if (answer.action === "changes" && fields === 2 && "text" in answer &&
      typeof answer.text === "string" && answer.text.length <= 2000 && answer.text.trim())
    return { action: "changes", text: answer.text }
  return null
}

export function planAnswer(value: string | null): PlanAnswer | null {
  if (!value) return null
  try {
    return asPlanAnswer(JSON.parse(value))
  } catch {
    // Missing or malformed receipts cannot start work.
    return null
  }
}
