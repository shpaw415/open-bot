export type ContextBudget = {
  context: number
  usable: number
  auto: boolean
  estimated: boolean
}

type Message = {
  info?: {
    id?: string
    parentID?: string
    role?: string
    summary?: unknown
    finish?: string
    error?: { name?: string }
  }
  parts?: { type?: string; auto?: boolean }[]
}

export type CompactionState =
  | "automatic"
  | "manual"
  | "pending"
  | "resuming"
  | "failed"
  | "stopped"
  | "unknown"

// Inspect only the newest cycle. A summary measures its own prompt, never the
// reduced conversation. Keep that boundary until a regular step has finished.
export function compactionState(
  messages: Message[],
): CompactionState | undefined {
  let summary: Message["info"]
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]
    const info = row?.info
    if (!info || (row.parts !== undefined && !Array.isArray(row.parts)))
      return "unknown"
    if (info.role === "assistant") {
      if (info.summary !== true) {
        if (info.finish && info.finish !== "error" && !info.error) return
        continue
      }
      if (info.error)
        return /abort/i.test(info.error.name ?? "") ? "stopped" : "failed"
      if (info.finish === "error") return "failed"
      if (summary) return "unknown"
      summary = info
    } else if (info.role === "user") {
      const request = row.parts?.find((p) => p?.type === "compaction")
      if (!request) continue
      if (summary && (!info.id || info.id !== summary.parentID))
        return "unknown"
      if (summary?.finish) return request.auto === true ? "resuming" : "pending"
      return request.auto === true ? "automatic" : "manual"
    } else return "unknown"
  }
  if (summary) return "unknown"
}
