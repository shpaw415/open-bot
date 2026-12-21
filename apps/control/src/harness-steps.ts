import { stepTitles } from "./cli-bridge/activity"
import { isCliProviderId } from "./cli-bridge/providers"
import { stepPreview } from "./cli-bridge/step-preview"
import type { HubEvent } from "./events"

// OpenCode stores bridge activity as reasoning. Only the dashboard receives
// these display parts. They are never tool calls or inputs to another agent.
type Tool = keyof typeof stepTitles
type Step = {
  id: string
  tool: Tool
  title: string
  status: "running" | "completed" | "error" | ""
}
type Part = {
  id: string
  messageID: string
  sessionID: string
  type: string
  text?: string
  time?: { end?: number }
}
type Info = {
  id: string
  sessionID: string
  role: string
  providerID?: string
  summary?: unknown
  time?: { completed?: number }
}

function isHarness(info?: Info): info is Info {
  return (
    info?.role === "assistant" &&
    info.summary !== true &&
    isCliProviderId(info.providerID)
  )
}

function parseStep(line: string, ordinal: number): Step | null {
  if (line.length > 512) return null
  if (line.startsWith("[tool] ")) {
    // Old bridge titles included commands, arguments and file names. Do
    // not repeat those. A legacy start alone conveys no outcome.
    const tool = /^\[tool\] (\$ |Bash:)/.test(line) ? "bash" : "tool"
    return {
      id: "legacy-" + ordinal,
      tool,
      title: stepTitles[tool],
      status: line.startsWith("[tool] failed: ") ? "error" : "",
    }
  }
  if (!line.startsWith("[ob-step] ")) return null
  try {
    const { id, tool, title, status, preview } = JSON.parse(
      line.slice("[ob-step] ".length),
    )
    if (
      typeof id !== "string" ||
      !/^(?:[1-9]\d{0,2}|1000)$/.test(id) ||
      typeof tool !== "string" ||
      !Object.hasOwn(stepTitles, tool) ||
      title !== stepTitles[tool as Tool] ||
      (status !== "running" && status !== "completed" && status !== "error")
    )
      return null
    // Recheck persisted data as well as live deltas. Old bridges only
    // supply the fixed title, which also covers rejected previews.
    const safe = stepPreview(tool, preview)
    return {
      id,
      tool: tool as Tool,
      title: safe && safe === preview ? safe : title,
      status,
    }
  } catch {
    return null
  }
}

// Handle fragmented lines, multiple records per chunk and a final part
// without a trailing newline. Bound both buffered data and emitted changes.
class StepStream {
  readonly steps = new Map<string, Step>()
  private pending = ""
  // Each call can announce a start, one late preview and one result.
  private remaining = 768_000
  private lines = 0

  push(text: string, final = false) {
    const updates: Step[] = []
    const chunk = text.slice(0, this.remaining)
    this.remaining -= chunk.length
    const lines = (this.pending + chunk).split("\n", 3001)
    this.pending = final ? "" : (lines.pop() ?? "").slice(0, 513)
    for (const line of lines) {
      if (++this.lines > 3000) break
      const step = parseStep(line, this.lines)
      if (!step || (this.steps.size >= 1000 && !this.steps.has(step.id)))
        continue
      this.steps.set(step.id, step)
      updates.push(step)
    }
    return updates
  }
}

function displayPart(part: Part, steps: Step[]) {
  const { id, messageID, sessionID } = part
  return { type: "harness-steps", id, messageID, sessionID, steps }
}

function persistedPart(part: Part) {
  const stream = new StepStream()
  stream.push(typeof part.text === "string" ? part.text : "", true)
  return displayPart(part, [...stream.steps.values()])
}

// One tracker per user's EventHub pump. A reasoning part starts empty,
// then OpenCode sends only deltas until the next text chunk or turn end.
// A read during that gap still has the empty part, even after many calls.
export class HarnessSteps {
  private messages = new Map<
    string,
    {
      sessionID: string
      current?: { part: Part; stream: StepStream }
    }
  >()

  private track(info: Info) {
    if (this.messages.size >= 64 && !this.messages.has(info.id)) {
      const oldest = this.messages.keys().next().value
      if (oldest !== undefined) this.messages.delete(oldest)
    }
    if (this.messages.get(info.id)?.sessionID !== info.sessionID)
      this.messages.set(info.id, { sessionID: info.sessionID })
  }

  observe(event: HubEvent): HubEvent {
    const p = event.properties as
      | {
          info?: Info
          part?: Part
          sessionID?: string
          messageID?: string
          partID?: string
        }
      | undefined
    if (!p) return event
    if (event.type === "message.updated" && p.info?.id) {
      if (!isHarness(p.info) || p.info.time?.completed != null)
        this.messages.delete(p.info.id)
      else this.track(p.info)
    } else if (event.type === "message.removed" && p.messageID) {
      this.messages.delete(p.messageID)
    } else if (
      event.type === "session.idle" ||
      event.type === "session.deleted"
    ) {
      const session = p.sessionID ?? p.info?.id
      for (const [id, message] of this.messages)
        if (message.sessionID === session) this.messages.delete(id)
    } else if (event.type === "message.part.removed" && p.messageID) {
      const message = this.messages.get(p.messageID)
      if (message?.current && message.current.part.id === p.partID)
        delete message.current
    } else if (
      event.type === "message.part.updated" &&
      p.part?.type === "reasoning"
    ) {
      const part = p.part
      const message = this.messages.get(part.messageID)
      if (!message || message.sessionID !== part.sessionID) return event
      if (!part.text && part.time?.end == null) {
        if (message.current?.part.id !== part.id)
          message.current = { part, stream: new StepStream() }
        return {
          ...event,
          properties: {
            part: displayPart(part, [...message.current.stream.steps.values()]),
          },
        }
      }
      if (message.current?.part.id === part.id) delete message.current
      return { ...event, properties: { part: persistedPart(part) } }
    }
    return event
  }

  delta(event: HubEvent): HubEvent | null {
    const p = event.properties as
      | {
          messageID: string
          sessionID: string
          partID: string
          field: string
          delta: string
        }
      | undefined
    if (p?.field !== "text" || typeof p.delta !== "string") return null
    const current = this.messages.get(p.messageID)?.current
    if (
      !current ||
      current.part.id !== p.partID ||
      current.part.sessionID !== p.sessionID
    )
      return null
    const steps = current.stream.push(p.delta)
    if (!steps.length) return null
    // Only the changes cross the socket. Full snapshots replace these
    // under the original part id on completion, refresh and reconnect.
    return {
      type: "message.part.updated",
      properties: {
        part: { ...displayPart(current.part, steps), incremental: true },
      },
    }
  }

  // If control restarted in the middle of a turn, the first history
  // response can identify the still-open part for subsequent deltas.
  // Never let an older HTTP snapshot replace a newer SSE part.
  restore(info: Info, part: Part) {
    if (
      !info.id ||
      !info.sessionID ||
      info.id !== part.messageID ||
      info.sessionID !== part.sessionID ||
      info.time?.completed != null ||
      part.time?.end != null ||
      part.text ||
      !part.id
    )
      return
    this.track(info)
    const message = this.messages.get(info.id)
    if (message && !message.current)
      message.current = { part, stream: new StepStream() }
  }

  snapshot(part: Part) {
    const current = this.messages.get(part.messageID)?.current
    if (
      current &&
      current.part.id === part.id &&
      current.part.sessionID === part.sessionID
    )
      return displayPart(part, [...current.stream.steps.values()])
  }
}

export function projectHarnessParts(message: object, live?: HarnessSteps) {
  const { info, parts } = message as { info?: Info; parts?: Part[] }
  if (!isHarness(info) || !Array.isArray(parts)) return
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part?.type !== "reasoning") continue
    if (!part.text) live?.restore(info, part)
    parts[i] = (!part.text && live?.snapshot(part)) || persistedPart(part)
  }
}
