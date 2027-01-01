import {
  cliProviderById,
  cliReviewId,
  REVIEW_PREFIX,
  reviewReplayErrors,
} from "./cli-bridge/providers"

// Only our fixed bridge errors carry retry advice. Never quote an arbitrary
// provider error in a diagnostic or feed it into the next review.
export function reviewReplayFailure(messages: unknown, sessionId: string) {
  if (!Array.isArray(messages)) return
  const end = messages.at(-1)?.info
  if (
    end?.role !== "assistant" ||
    end.summary ||
    end.sessionID !== sessionId ||
    typeof end.modelID !== "string" ||
    !end.modelID.startsWith(REVIEW_PREFIX) ||
    end.error?.name !== "UnknownError"
  )
    return
  for (const [reason, message] of Object.entries(reviewReplayErrors))
    if (
      end.error.data?.message ===
      JSON.stringify({ message, type: "cli_bridge_error" })
    )
      return { reason, detail: message }
  const provider =
    typeof end.providerID === "string"
      ? cliProviderById(end.providerID)
      : undefined
  if (
    provider &&
    (provider.id === "codex" || provider.id === "claude-code") &&
    cliReviewId(
      provider.id,
      end.modelID.slice(`${REVIEW_PREFIX}${provider.id}-`.length),
    ) === end.modelID &&
    end.error.data?.message ===
      JSON.stringify({
        message: `${provider.label} isolated review failed. Check sign-in and update the desktop image before resuming.`,
        type: "cli_bridge_error",
      })
  )
    return {
      reason: "review_bridge_failed",
      detail: reviewReplayErrors.review_bridge_failed,
    }
}

// OpenCode 1.19.6 may retain several small read batches in the tail.
// Only a failure can match this path. A verdict still needs its own link.
function interruptedReads(
  messages: any[],
  startId: unknown,
  sessionId: string,
) {
  const last = messages.at(-3).info
  const from = messages.findIndex((row) => row?.info?.id === startId)
  if (from < 0 || from > messages.length - 3 || !last.parentID) return false
  const reads = messages.slice(from, -2)
  return (
    reviewRowsBound(messages.slice(from), sessionId) &&
    reads.every((row, i) => {
      const { info, parts } = row
      return (
        info.role === "assistant" &&
        !info.summary &&
        !info.error &&
        info.parentID === last.parentID &&
        info.modelID === last.modelID &&
        info.providerID === last.providerID &&
        info.finish === "tool-calls" &&
        Number.isSafeInteger(info.time?.created) &&
        Number.isSafeInteger(info.time?.completed) &&
        info.time.created > 0 &&
        info.time.completed >= info.time.created &&
        (!i || info.time.created >= reads[i - 1].info.time.completed) &&
        parts.length >= 3 &&
        parts[0].type === "step-start" &&
        parts.at(-1).type === "step-finish" &&
        parts.at(-1).reason === "tool-calls" &&
        parts
          .slice(1, -1)
          .every(
            (part: any) =>
              part.type === "tool" &&
              part.tool === "read" &&
              part.state?.status === "completed",
          )
      )
    })
  )
}

// Older bridges refuse OpenCode's separate, tool-less compaction request.
// Distinguish a stopped report from an interrupted turn with no verdict.
export function reviewCompaction(messages: unknown, sessionId: string) {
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
    !["stop", "tool-calls"].includes(final.finish) ||
    !Array.isArray(report.parts) ||
    report.parts.at(-1)?.type !== "step-finish" ||
    report.parts.at(-1)?.reason !== final.finish ||
    request?.info?.role !== "user" ||
    !Array.isArray(request.parts) ||
    request.parts.length !== 1 ||
    marker?.type !== "compaction" ||
    marker.auto !== true ||
    marker.overflow !== false ||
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
  if (
    end.error.data?.message !==
    JSON.stringify({
      message: `${provider.label} isolated review failed. Check sign-in and update the desktop image before resuming.`,
      type: "cli_bridge_error",
    })
  )
    return false
  if (final.finish === "stop")
    return marker.tail_start_id === final.id ? "report" : false
  return interruptedReads(messages, marker.tail_start_id, sessionId)
    ? "interrupted"
    : false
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
