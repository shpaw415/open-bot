// OpenCode keeps the full transcript. Only the isolated CLI's view is paged.
// The brief and first read batch (checklist, manifest, directive and skill
// index) stay verbatim on every page. Never split or clip a read result.
import { reviewReplayErrors } from "./providers"

export const REVIEW_HISTORY_BYTES = 1024 * 1024
export const REVIEW_BATCH_LIMIT = 12

export class ReviewReplayError extends Error {
  constructor(reason: keyof typeof reviewReplayErrors) {
    super(reviewReplayErrors[reason])
  }
}

type Message = {
  role: string
  content: string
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

function invalid(): never {
  throw new ReviewReplayError("review_checkpoint_failed")
}

function parse(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    invalid()
  }
}

function validateNotes(notes: Notes): Notes {
  if (
    !notes ||
    Object.keys(notes).length !== 4 ||
    ![
      notes.checked,
      notes.blockers,
      notes.recommendations,
      notes.unverified,
    ].every(
      (items) =>
        Array.isArray(items) &&
        items.every((item) => typeof item === "string" && item.trim()),
    ) ||
    !notes.checked.length ||
    Buffer.byteLength(JSON.stringify(notes)) > 16 * 1024
  )
    invalid()
  return notes
}

export async function reviewPages(
  history: Message[],
  target: number,
  checkpoint: (page: string) => Promise<string>,
) {
  // A short review needs neither another invocation nor a different wire format.
  const raw = JSON.stringify(history)
  const added: Checkpoint[] = []
  const blockers: string[] = []
  if (
    history[1].role !== "assistant" ||
    (Buffer.byteLength(raw) <= target &&
      !history.some((m) => m.role === "assistant" && m.content))
  )
    return { replay: raw, added, blockers }

  const pending: Read[] = []
  const previous: { requests: string[]; notes: Notes }[] = []
  const seen = new Set<string>()
  let pinned: Message[] = []
  function record(entry: Checkpoint) {
    if (!entry || typeof entry.through !== "string") invalid()
    const { through, notes } = entry
    const end = pending.findIndex((read) => read.id === through)
    if (end < 0) invalid()
    const requests = pending.splice(0, end + 1).map((read) => read.request)
    previous.push({ requests, notes: validateNotes(notes) })
    blockers.push(...notes.blockers)
  }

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
    if (assistant.content) {
      const saved = parse(assistant.content)?.reviewCheckpoints
      if (!Array.isArray(saved) || !saved.length) invalid()
      for (const entry of saved) record(entry)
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
  if (!pending.length) return { replay: raw, added, blockers }

  while (true) {
    const page: Read[] = []
    const data = { pinned, previous, page }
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
    if (page.length === pending.length) return { replay, added, blockers }
    // At most one new batch (12 reads) per step. Bound provider fan-out
    // even for malformed histories without the expected checkpoints.
    if (added.length >= REVIEW_BATCH_LIMIT) invalid()
    const entry = {
      through: page[page.length - 1].id,
      notes: parse(await checkpoint(replay)),
    }
    record(entry)
    added.push(entry)
  }
}
