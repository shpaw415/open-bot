import {
  cliProviderById,
  cliReviewId,
  REVIEW_PREFIX,
} from "./cli-bridge/providers"

// OpenCode 1.19.6 can auto-compact *after* a large isolated review has
// stopped. The bridge refuses the compaction agent's separate, tool-less
// request. Recognize only this linked, output-free failure, never an
// arbitrary summary or an earlier JSON reply. Status may have only a tail.
export function postReviewCompaction(messages: unknown, sessionId: string) {
  if (!Array.isArray(messages) || messages.at(-1)?.info?.summary !== true)
    return false
  const report = messages.at(-3)
  const request = messages.at(-2)
  const summary = messages.at(-1)
  const final = report?.info
  const marker = request?.parts?.[0]
  const end = summary.info
  if (
    final?.role !== "assistant" ||
    final.summary ||
    final.error ||
    final.finish !== "stop" ||
    !Array.isArray(report.parts) ||
    report.parts.at(-1)?.type !== "step-finish" ||
    report.parts.at(-1)?.reason !== "stop" ||
    request?.info?.role !== "user" ||
    !Array.isArray(request.parts) ||
    request.parts.length !== 1 ||
    marker?.type !== "compaction" ||
    marker.auto !== true ||
    marker.overflow !== false ||
    marker.tail_start_id !== final.id ||
    end.role !== "assistant" ||
    end.agent !== "compaction" ||
    end.mode !== "compaction" ||
    end.parentID !== request.info.id ||
    end.finish !== undefined ||
    end.error?.name !== "UnknownError" ||
    !Array.isArray(summary.parts) ||
    summary.parts.length !== 1 ||
    summary.parts[0]?.type !== "step-start"
  )
    return false

  if (!reviewRowsBound([report, request, summary], sessionId)) return false
  const times = [
    final.time?.created,
    final.time?.completed,
    request.info.time?.created,
    end.time?.created,
    end.time?.completed,
  ]
  if (
    times.some(
      (at, i) =>
        !Number.isSafeInteger(at) || at <= 0 || (i > 0 && at < times[i - 1]),
    )
  )
    return false

  const { providerID, modelID } = final
  const provider = cliProviderById(providerID)
  if (
    !provider ||
    typeof modelID !== "string" ||
    cliReviewId(
      providerID,
      modelID.slice(`${REVIEW_PREFIX}${providerID}-`.length),
    ) !== modelID ||
    request.info.model?.providerID !== providerID ||
    request.info.model?.modelID !== modelID ||
    end.providerID !== providerID ||
    end.modelID !== modelID
  )
    return false
  return (
    end.error.data?.message ===
    JSON.stringify({
      message: `${provider.label} isolated review failed. Check sign-in and update the desktop image before resuming.`,
      type: "cli_bridge_error",
    })
  )
}

// Status sees a bounded tail. Receipt recovery checks every row, including
// the original prompt, each read and both compaction records.
export function reviewRowsBound(messages: unknown, sessionId: string) {
  if (!sessionId || !Array.isArray(messages)) return false
  const ids = new Set<string>()
  for (const row of messages) {
    const id = row?.info?.id
    if (
      typeof id !== "string" ||
      !id ||
      ids.has(id) ||
      row.info.sessionID !== sessionId ||
      !Array.isArray(row.parts)
    )
      return false
    ids.add(id)
    for (const part of row.parts) {
      if (part?.sessionID !== sessionId || part.messageID !== id) return false
    }
  }
  return true
}
