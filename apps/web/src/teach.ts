import { pluginDeliveryId } from "../../../packages/message-sync/plugin-delivery"
import { isBrowserKeyApproval } from "../../../packages/message-sync/plugin-key"
import { type ChatMessage, visibleText } from "./chat-view"

export type Lesson = { name: string; description: string; body: string }
export type Demonstration = { source: string; frames: string[] }

// Tool titles can be raw command lines. Keep only the names of successful
// operations; never include arguments, reasoning, attachments or tool output.
export function chatLesson(
  messages: ChatMessage[],
  through: string,
): Demonstration | null {
  const end = messages.findIndex((m) => m.info?.id === through)
  const last = messages[end]?.info
  if (!last || last.role !== "assistant" || last.error || !through) return null
  const lines: string[] = []
  let turns = 0
  for (let i = end; i >= 0 && turns < 4 && i > end - 100; i--) {
    const message = messages[i]
    const role = message?.info?.role
    if (
      !message ||
      (role !== "user" && role !== "assistant") ||
      message.info?.error ||
      message.info?.summary === true
    )
      continue
    const text = visibleText(message, "fr", messages)
      .trim()
      .replace(/data:[^\s]+;base64,[^\s]+/gi, "[attachment]")
    if (role === "user" && (isBrowserKeyApproval(text) || pluginDeliveryId(text)))
      continue
    if (role === "user" && text) turns++
    const tools = (message.parts ?? []).flatMap((p) =>
      p.type === "tool" &&
      p.state?.status === "completed" &&
      !p.synthetic &&
      !p.ignored &&
      p.tool
        ? [p.tool]
        : [],
    )
    if (text || tools.length)
      lines.unshift(
        `${role}: ${text.slice(0, 3000)}${tools.length ? ` [${tools.join(", ")}]` : ""}`,
      )
  }
  return { source: lines.join("\n\n").slice(-16000), frames: [] }
}

export function repeatedRequest(messages: ChatMessage[]) {
  const requests = messages
    .slice(-100)
    .filter((m) => m.info?.role === "user")
    .map((m) =>
      visibleText(m)
        .slice(0, 512)
        .toLowerCase()
        .replace(/\d+/g, "#")
        .replace(/\s+/g, " ")
        .trim(),
    )
  const latest = requests.at(-1)
  return Boolean(
    latest &&
      latest.length >= 18 &&
      !latest.startsWith("[") &&
      requests.filter((s) => s === latest).length >= 3,
  )
}

const variable = /\{\{([a-z][a-z0-9_]{0,47})\}\}/g
export function parameters(body: string) {
  return [
    ...new Set(Array.from(body.matchAll(variable), (m) => m[1] as string)),
  ]
}
export function bindLesson(body: string, values: Record<string, string>) {
  return body
    .replace(variable, (token, key: string) =>
      Object.hasOwn(values, key) ? values[key]?.trim() || token : token,
    )
    .trim()
}
