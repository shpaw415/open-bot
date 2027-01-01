// OpenCode keeps the full transcript. Only the isolated CLI's view is paged.
// The brief and first read batch (checklist, manifest, directive and skill
// index) stay verbatim on every page. Never split or clip a read result.
import { parseScore } from "./review-score"
import { reviewReplayErrors } from "./providers"
import type { ReviewErrorStage } from "./session"

export const REVIEW_HISTORY_BYTES = 1024 * 1024
export const REVIEW_BATCH_LIMIT = 12
export const NOTES_MAX_BYTES = 16 * 1024
export const ROLLUP_NOTES_MAX_BYTES = 256 * 1024
export const MAX_STEP_CHECKPOINTS = REVIEW_BATCH_LIMIT * 2
export const MAX_STEP_ROLLUPS = 4

export type ReviewErrorReason = keyof typeof reviewReplayErrors

export class ReviewReplayError extends Error {
  readonly reason: ReviewErrorReason
  readonly stage?: ReviewErrorStage
  constructor(reason: ReviewErrorReason, stage?: ReviewErrorStage) {
    super(reviewReplayErrors[reason])
    this.name = "ReviewReplayError"
    this.reason = reason
    this.stage = stage
  }
}

type Message = {
  role: string
  content?: string | null
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}

type Read = { id: string; request: string; result: string }
type Notes = {
  checked: string[]
  blockers: string[]
  recommendations: string[]
  unverified: string[]
}
type Checkpoint = { through: string; notes: Notes }
type Rollup = { through: string; notes: Notes }
type PreviousEntry = { through: string; requests: string[]; notes: Notes }

function invalid(): never {
  throw new ReviewReplayError("review_checkpoint_failed", "checkpoint")
}

export function unwrapJsonBlock(text: string): string {
  const trimmed = text.trim()
  const fenced =
    /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(trimmed)
  if (!fenced || fenced[1].includes("```")) return trimmed
  return fenced[1].trim()
}

function parse(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    invalid()
  }
}

function parseModelJson(text: string) {
  return parse(unwrapJsonBlock(text))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function hasAssistantContent(content: unknown): boolean {
  return content != null && content !== ""
}

function stringList(items: unknown): items is string[] {
  return (
    Array.isArray(items) &&
    items.every((item) => typeof item === "string" && item.trim())
  )
}

function validNotesShape(notes: unknown): notes is Notes {
  if (!isPlainObject(notes)) return false
  const keys = Object.keys(notes)
  if (
    keys.length !== 4 ||
    !["checked", "blockers", "recommendations", "unverified"].every((key) =>
      Object.hasOwn(notes, key),
    )
  )
    return false
  const candidate = notes as unknown as Notes
  return (
    [
      candidate.checked,
      candidate.blockers,
      candidate.recommendations,
      candidate.unverified,
    ].every(stringList) && candidate.checked.length > 0
  )
}

function validNotes(
  notes: unknown,
  maxBytes = NOTES_MAX_BYTES,
): notes is Notes {
  return (
    validNotesShape(notes) &&
    Buffer.byteLength(JSON.stringify(notes)) <= maxBytes
  )
}

function validEntryShape(
  entry: unknown,
): entry is { through: string; notes: unknown } {
  if (!isPlainObject(entry)) return false
  const keys = Object.keys(entry)
  return (
    keys.length === 2 &&
    keys.every((key) => key === "through" || key === "notes") &&
    typeof entry.through === "string" &&
    entry.through.length > 0
  )
}

function blockersByteLength(items: string[]): number {
  return items.length ? Buffer.byteLength(JSON.stringify(items)) : 0
}

function rollupNotesLimit(uniqueBlockers: string[]): number {
  return Math.min(
    ROLLUP_NOTES_MAX_BYTES,
    Math.max(
      NOTES_MAX_BYTES,
      blockersByteLength(uniqueBlockers) + NOTES_MAX_BYTES,
    ),
  )
}

// Keep the reviewer's own wording and ordering. Append each missing original
// once, without trying to match findings by severity, path or stable ID.
export function retainBlockers(reported: string[], earlier: string[]) {
  const seen = new Set(reported)
  const missing = [...new Set(earlier)].filter((item) => !seen.has(item))
  return missing.length ? [...reported, ...missing] : reported
}

type CheckpointRequest = (page: string, retry: boolean) => Promise<string>

async function pageNotes(
  replay: string,
  checkpoint: CheckpointRequest,
  options?: { maxBytes?: number; requiredBlockers?: string[] },
): Promise<Notes> {
  const maxBytes = options?.maxBytes ?? NOTES_MAX_BYTES
  const required = options?.requiredBlockers ?? []
  const first = await checkpoint(replay, false)
  const score = first.trimStart().startsWith("Score:")
    ? parseScore(first)
    : null
  if (score && !score.ok) invalid()
  // An early final score can trigger the same single correction as the
  // legacy JSON report. Neither format can approve an intermediate page.
  const draft = score ? { blockers: score.blockers } : parseModelJson(first)
  let earlier: string[] | undefined
  if (validNotesShape(draft)) {
    const merged = required.length
      ? { ...draft, blockers: retainBlockers(draft.blockers, required) }
      : draft
    if (Buffer.byteLength(JSON.stringify(merged)) <= maxBytes) return merged
    earlier = merged.blockers
  } else {
    // A reviewer can follow the pinned final-report schema too early. Never
    // let a correction erase a finding or clear an unaccounted-for rejection.
    if (!isPlainObject(draft)) invalid()
    const draftBlockers = draft.blockers
    if (
      (draftBlockers !== undefined && !stringList(draftBlockers)) ||
      (draft.verdict === "changes-requested" && !draftBlockers?.length)
    )
      invalid()
    const combined = retainBlockers(draftBlockers ?? [], required)
    if (combined.length) earlier = combined
  }

  const corrected = parseModelJson(await checkpoint(replay, true))
  if (!validNotesShape(corrected)) invalid()
  const finalNotes = earlier?.length
    ? { ...corrected, blockers: retainBlockers(corrected.blockers, earlier) }
    : corrected
  if (Buffer.byteLength(JSON.stringify(finalNotes)) > maxBytes) invalid()
  return finalNotes
}

export async function reviewPages(
  history: Message[],
  target: number,
  checkpoint: CheckpointRequest,
  rollup?: CheckpointRequest,
) {
  // A short review needs neither another invocation nor a different wire format.
  const raw = JSON.stringify(history)
  const added: Checkpoint[] = []
  const rollups: Rollup[] = []
  const blockers: string[] = []
  if (
    history[1]?.role !== "assistant" ||
    (Buffer.byteLength(raw) <= target &&
      !history.some(
        (m) => m.role === "assistant" && hasAssistantContent(m.content),
      ))
  )
    return { replay: raw, added, rollups, blockers }

  const pending: Read[] = []
  const previous: PreviousEntry[] = []
  const seen = new Set<string>()
  let pinned: Message[] = []
  function record(entry: unknown) {
    if (!validEntryShape(entry)) invalid()
    const { through, notes } = entry
    const end = pending.findIndex((read) => read.id === through)
    // Validate saved and newly combined notes before consuming any reads.
    if (end < 0 || !validNotes(notes)) invalid()
    const requests = pending.splice(0, end + 1).map((read) => read.request)
    previous.push({ through, requests, notes })
    blockers.push(...notes.blockers)
  }

  function applyRollup(entry: unknown) {
    if (!validEntryShape(entry)) invalid()
    const { through, notes } = entry
    const end = previous.findIndex((item) => item.through === through)
    if (end < 1) invalid()
    const folded = previous.slice(0, end + 1)
    const earlierBlockers = [
      ...new Set(folded.flatMap((item) => item.notes.blockers)),
    ]
    if (!validNotes(notes, rollupNotesLimit(earlierBlockers))) invalid()
    const present = new Set(notes.blockers)
    if (earlierBlockers.some((item) => !present.has(item))) invalid()
    const earlierSet = new Set(earlierBlockers)
    previous.splice(0, end + 1, {
      through,
      requests: folded.flatMap((item) => item.requests),
      notes,
    })
    for (const item of notes.blockers) {
      if (!earlierSet.has(item)) blockers.push(item)
    }
  }

  const serializePrevious = () =>
    previous.map(({ requests, notes }) => ({ requests, notes }))

  // Only bridge-authored assistant messages can checkpoint earlier reads.
  // Never scan tool text for markers or trust model-supplied paths or ranges.
  for (let i = 1; i < history.length; ) {
    const assistant = history[i++]
    const calls = assistant.tool_calls
    if (
      assistant.role !== "assistant" ||
      !Array.isArray(calls) ||
      !calls.length ||
      calls.length > REVIEW_BATCH_LIMIT
    )
      invalid()
    if (hasAssistantContent(assistant.content)) {
      if (typeof assistant.content !== "string") invalid()
      const saved = parse(assistant.content)
      if (!isPlainObject(saved)) invalid()
      const keys = Object.keys(saved)
      if (
        !keys.length ||
        keys.some((k) => k !== "reviewCheckpoints" && k !== "reviewRollups")
      )
        invalid()
      const checkpoints = saved.reviewCheckpoints
      const savedRollups = saved.reviewRollups
      if (
        checkpoints !== undefined &&
        (!Array.isArray(checkpoints) || !checkpoints.length)
      )
        invalid()
      if (
        savedRollups !== undefined &&
        (!Array.isArray(savedRollups) || !savedRollups.length)
      )
        invalid()
      if (checkpoints) for (const entry of checkpoints) record(entry)
      if (savedRollups) for (const entry of savedRollups) applyRollup(entry)
    }
    for (const call of calls) {
      const result = history[i++]
      if (
        call?.function?.name !== "read" ||
        typeof call.function.arguments !== "string" ||
        typeof call.id !== "string" ||
        !call.id ||
        seen.has(call.id) ||
        result?.role !== "tool" ||
        result.tool_call_id !== call.id ||
        typeof result.content !== "string"
      )
        invalid()
      seen.add(call.id)
      if (pinned.length)
        pending.push({
          id: call.id,
          request: call.function.arguments,
          result: result.content,
        })
    }
    if (!pinned.length) pinned = history.slice(0, i)
  }
  if (!pending.length) return { replay: raw, added, rollups, blockers }

  while (true) {
    if (rollup && previous.length >= 2 && rollups.length < MAX_STEP_ROLLUPS) {
      const serialized = serializePrevious()
      const baseBytes = Buffer.byteLength(
        JSON.stringify({ pinned, previous: serialized, page: [] }),
      )
      const uniqueBlockers = [
        ...new Set(previous.flatMap((item) => item.notes.blockers)),
      ]
      const blockersBytes = blockersByteLength(uniqueBlockers)
      const notesBytes = previous.reduce(
        (sum, item) => sum + Buffer.byteLength(JSON.stringify(item.notes)),
        0,
      )
      if (
        blockersBytes + NOTES_MAX_BYTES <= ROLLUP_NOTES_MAX_BYTES &&
        baseBytes > Math.floor(target / 2) &&
        notesBytes >= blockersBytes + NOTES_MAX_BYTES * 2
      ) {
        const rollupReplay = JSON.stringify({ pinned, previous: serialized })
        const notes = await pageNotes(rollupReplay, rollup, {
          maxBytes: rollupNotesLimit(uniqueBlockers),
          requiredBlockers: uniqueBlockers,
        })
        const entry: Rollup = {
          through: previous[previous.length - 1]!.through,
          notes,
        }
        applyRollup(entry)
        rollups.push(entry)
      }
    }
    const page: Read[] = []
    const data = { pinned, previous: serializePrevious(), page }
    let bytes = Buffer.byteLength(JSON.stringify(data))
    for (const read of pending) {
      const size =
        Buffer.byteLength(JSON.stringify(read)) + (page.length ? 1 : 0)
      // Allow one indivisible read past the target, subject to the hard ceiling.
      if (page.length && bytes + size > target) break
      page.push(read)
      bytes += size
    }
    const replay = JSON.stringify(data)
    if (page.length === pending.length)
      return { replay, added, rollups, blockers }
    // Bound provider fan-out even for malformed histories without the expected
    // checkpoints, while tolerating a prior uncheckpointed fast-path batch.
    if (added.length >= MAX_STEP_CHECKPOINTS) invalid()
    const entry: Checkpoint = {
      through: page[page.length - 1]!.id,
      notes: await pageNotes(replay, checkpoint),
    }
    record(entry)
    added.push(entry)
  }
}
