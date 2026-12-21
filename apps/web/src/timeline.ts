import {
  type ChatMessage,
  cronResultBody,
  type TranscriptEntry,
  visibleMessages,
} from "./chat-view"

// The thread rendered as derived timeline rows (the T3 Code model):
// message bubbles stay bubbles, but the tool work an assistant turn
// performed — invisible before, when only text parts rendered —
// becomes one summary row per turn ("worked 2 min · 12 steps") that
// expands to the step list. Work is aggregated from the raw messages,
// not the bubbles: burst merging in threadBubbles folds several
// assistant messages into one bubble and keeps only the first one's
// parts, so bubble parts would undercount.

export type WorkStep = {
  tool: string
  title: string
  status: string
}

export type TurnWork = {
  steps: WorkStep[]
  /** Last assistant completion minus first assistant creation of the turn. */
  durationMs: number | null
  running: boolean
}

export type TimelineRow =
  | { kind: "message"; entry: TranscriptEntry; index: number }
  | { kind: "work"; key: string; work: TurnWork }

// Streaming updates replace messages immutably. Cache empty results too.
const stepsByMessage = new WeakMap<ChatMessage, WorkStep[]>()

function messageSteps(message: ChatMessage): WorkStep[] {
  const cached = stepsByMessage.get(message)
  if (cached) return cached
  const steps: WorkStep[] = []
  // A bridge call may complete in a later reasoning part, after the
  // harness sent assistant text. Ids are local to one assistant message.
  const positions = new Map<string, number>()
  let legacy = 0
  for (const part of message.parts ?? []) {
    if (part.type === "harness-steps") {
      for (const { id, tool, title, status } of part.steps ?? []) {
        const step = {
          tool,
          title,
          status: status === "running" && message.info?.time?.completed != null
            ? ""
            : status,
        }
        const key = id.startsWith("legacy-") ? `legacy-${++legacy}` : id
        const index = positions.get(key)
        if (index === undefined) {
          if (positions.size >= 1000) continue
          positions.set(key, steps.length)
          steps.push(step)
        } else {
          steps[index] = step
        }
      }
      continue
    }

    if (part.type !== "tool") continue
    const tool = part.tool?.trim() || "tool"
    steps.push({
      tool,
      title: part.state?.title?.trim() || tool,
      status: part.state?.status ?? "",
    })
  }
  stepsByMessage.set(message, steps)
  return steps
}

// Keep one summary per first contributor. Check every contributor, since
// older messages can also be replaced, removed or moved between turns.
const summaries = new WeakMap<ChatMessage, {
  sources: ChatMessage[]
  idle: TurnWork
  live?: TurnWork
}>()

function summarize(sources: ChatMessage[], running: boolean): TurnWork {
  const first = sources[0]!
  let cached = summaries.get(first)
  if (
    !cached || cached.sources.length !== sources.length ||
    cached.sources.some((message, i) => message !== sources[i])
  ) {
    const steps: WorkStep[] = []
    let start: number | undefined
    let end: number | undefined
    for (const message of sources) {
      steps.push(...messageSteps(message))
      const { created, completed } = message.info?.time ?? {}
      if (created == null || completed == null) continue
      start = Math.min(start ?? created, created)
      end = Math.max(end ?? completed, completed)
    }
    const durationMs = start == null || end == null ? null : Math.max(0, end - start)
    cached = { sources: sources.slice(), idle: { steps, durationMs, running: false } }
    summaries.set(first, cached)
  }
  if (!running) return cached.idle
  return (cached.live ??= { ...cached.idle, running: true })
}

/**
 * Work per turn, keyed by turn number: how many user messages precede
 * the turn's assistant messages (lead-in assistants before any user
 * message are turn 0). Receipt/pending bubbles have no raw message
 * and never carry work.
 */
export function turnWorkByTurn(messages: ChatMessage[]): Map<number, TurnWork> {
  return collectWork(messages, false)
}

function isVisibleUserBoundary(message: ChatMessage): boolean {
  if (message.info?.role !== "user") return false
  const visible = visibleMessages([message])[0]
  if (!visible) return false
  return cronResultBody(visible.text) === null
}

function collectWork(messages: ChatMessage[], live: boolean) {
  const work = new Map<number, TurnWork>()
  const sources: ChatMessage[] = []
  let turn = 0
  for (const message of messages) {
    const role = message.info?.role
    if (role === "user") {
      if (isVisibleUserBoundary(message)) {
        if (sources.length) work.set(turn, summarize(sources, false))
        sources.length = 0
        turn++
      }
    } else if (role === "assistant" && messageSteps(message).length) {
      sources.push(message)
    }
  }
  if (sources.length) work.set(turn, summarize(sources, live))
  return work
}

/**
 * Interleaves entries with their turn's work row. A turn's row lands
 * right after its last assistant bubble — flushed when the next user
 * bubble starts a new turn, or at the end — so a tool-only turn that
 * rendered no assistant bubble at all (the live mid-work case) still
 * gets its row. `live` marks the final turn's work as still running.
 */
export function timelineRows(
  entries: TranscriptEntry[],
  messages: ChatMessage[],
  opts: { live?: boolean } = {},
): TimelineRow[] {
  const work = collectWork(messages, Boolean(opts.live))
  const rows: TimelineRow[] = []
  // Turn number = user bubbles seen so far; assistant bubbles belong
  // to the current turn (lead-in assistants before any user: turn 0).
  let turn = 0
  const flushWorkFor = (turnIndex: number) => {
    const turnWork = work.get(turnIndex)
    if (!turnWork || turnWork.steps.length === 0) return
    rows.push({
      kind: "work",
      key: `work-${turnIndex}`,
      work: turnWork,
    })
  }
  entries.forEach((entry, index) => {
    if (entry.message.info?.role === "user" && entry.pendingId === null) {
      flushWorkFor(turn)
      turn++
    }
    rows.push({ kind: "message", entry, index })
  })
  flushWorkFor(turn)
  return rows
}

export function formatWorkDuration(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ""
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest ? `${minutes} min ${rest} s` : `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  return mins ? `${hours} h ${mins} min` : `${hours} h`
}
