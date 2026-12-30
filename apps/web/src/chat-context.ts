import {
  compactionState,
  type ContextBudget,
} from "../../../packages/message-sync/compaction"
import type { ChatMessage } from "./chat-view"
import type { ComposerModel } from "./composer-catalogs"

export type ChatContext = {
  state:
    | "empty"
    | "unknown"
    | "normal"
    | "warning"
    | "full"
    | "automatic"
    | "manual"
    | "pending"
    | "failed"
    | "stopped"
  used?: number
  model?: string
  budget?: ContextBudget
  percent?: number
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function measured(tokens: NonNullable<ChatMessage["info"]>["tokens"]) {
  if (!tokens) return
  if (tokens.total !== undefined && !count(tokens.total)) return
  if (tokens.total) return tokens.total
  const { input, output, cache } = tokens
  if (!count(input) || !count(output)) return
  const read = cache?.read ?? 0
  const write = cache?.write ?? 0
  if (!count(read) || !count(write)) return
  const sum = input + output + read + write
  if (sum && count(sum)) return sum
}

export function chatContext(
  messages: ChatMessage[],
  models: ComposerModel[],
  selected: string,
  busy: boolean,
  ready: boolean,
): ChatContext {
  if (!ready) return { state: "unknown" }
  if (!messages.length)
    return busy ? { state: "unknown" } : { state: "empty", percent: 0 }
  const compact = compactionState(messages)
  if (compact) {
    if (compact === "resuming") return { state: "pending" }
    if (!busy && (compact === "automatic" || compact === "manual"))
      return { state: "stopped" }
    return { state: compact }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info
    if (
      info?.role !== "assistant" ||
      !info.finish ||
      info.finish === "error" ||
      info.error
    )
      continue
    if (info.summary === true || !info.providerID || !info.modelID) break
    const model = info.providerID + "/" + info.modelID
    if (selected && selected !== model) break
    const used = measured(info.tokens)
    const budget = models.find(
      (m) => m.providerID === info.providerID && m.modelID === info.modelID,
    )?.budget
    if (!budget || !count(budget.usable) || !budget.usable)
      return { state: "unknown", model, used }
    if (!used) return { state: "unknown", model, budget }
    const percent =
      used >= budget.usable
        ? 100
        : Math.min(99, Math.floor((used * 100) / budget.usable))
    return {
      state: percent === 100 ? "full" : percent >= 80 ? "warning" : "normal",
      percent,
      used,
      model,
      budget,
    }
  }
  return { state: "unknown" }
}
