import { emittedAtOf, isInternalPrompt } from "./internal-prompt"

// A wake that was never answered is marked stale when the thread next
// speaks (#341). A council wake was delivered on 12-08 and handled in the
// turn it started; three days later the person split the thread at that
// wake, so the branch's history ended with it, and the branch's first turn
// went off reconciling a council closed days before. Nothing was replayed —
// the wake was read late, as the last prompt of the thread, with nothing
// saying it was old. A coordinator thread's last prompt is often a wake, and
// splitting at the last complete point after a cut turn is a normal
// recovery, so the shape recurs. No state is kept: the line is derived from
// the thread's own newest messages each time a prompt is prepared.

/**
 * The newest messages the tail readers ask opencode for. The queue flush
 * classifies the last turn from the newest assistant one; the stale check
 * needs the person's last prompt and the turn that follows it. With no
 * `limit` opencode answers with the whole transcript — 74 MB for one real
 * thread, fetched on every drain tick while the gate held. Measured on
 * opencode 1.19.6: `limit` answers with the newest N messages.
 */
export const TAIL_MESSAGES = 40

/** A wake this old with nothing after it that finished was never answered. */
export const STALE_WAKE_MS = 10 * 60_000

// The read rides every dashboard prompt: past this the thread's tail is
// unknown and the prompt goes on without the line.
const TAIL_TIMEOUT_MS = 2_000

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

// A timestamp as opencode writes it (milliseconds) or as an ISO instant.
function instantOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string" && value.trim()) {
    const at = Date.parse(value)
    return Number.isFinite(at) ? at : null
  }
  return null
}

// What a prompt said, as the control plane wrote it: its own text parts.
// A recalled-context part is `synthetic` and is not what was written.
function promptText(message: Record<string, unknown>): string {
  const parts = message.parts
  if (!Array.isArray(parts)) return ""
  return parts
    .map((part) => {
      const row = record(part)
      return row &&
        row.type === "text" &&
        row.synthetic !== true &&
        typeof row.text === "string"
        ? row.text
        : ""
    })
    .join("\n")
    .trim()
}

/**
 * The line for a prompt about to be sent to a thread whose last prompt is
 * an internal one that was never answered — or "" whenever that is not
 * what the newest messages show. All of it must hold:
 * - the last user-role message is an internal prompt;
 * - every message after it is an assistant message and none has a finish:
 *   a turn that completed, or only progressed to its tool calls, answered
 *   it (or the thread was split at that message and there is nothing);
 * - it is older than STALE_WAKE_MS by the stamp in its text when it has
 *   one (a prompt written before the stamp is dated by its message time).
 */
export function staleWakeLine(messages: unknown, now: number): string {
  if (!Array.isArray(messages)) return ""
  // Every entry must be a message: a tail of another shape is not read.
  const infos: (Record<string, unknown> | null)[] = []
  for (const entry of messages) {
    const message = record(entry)
    if (!message) return ""
    infos.push(record(message.info))
  }
  // Newest first, and nothing older than the last prompt is looked at.
  let index = messages.length - 1
  for (; index >= 0; index--) {
    const info = infos[index]
    if (!info) return ""
    const role = info.role
    if (role === "user") break
    if (role !== "assistant") return ""
    const finish = info.finish
    if (typeof finish === "string" && finish !== "") return ""
  }
  if (index < 0) return ""
  const info = infos[index]
  if (!info) return ""
  const text = promptText(messages[index] as Record<string, unknown>)
  if (!isInternalPrompt(text)) return ""
  const time = record(info.time)
  const at = emittedAtOf(text) ?? instantOf(time?.created)
  if (at === null || now - at < STALE_WAKE_MS) return ""
  return (
    "Stale wake: the previous prompt in this thread is an automatic wake — written by the control plane, not by the person — " +
    `emitted at ${new Date(at).toISOString()}, and it was never answered here: its turn was cut, or the thread was split at that message. ` +
    "Read it as history, not as pending work. Before acting on it, check what still exists " +
    "(`ob-thread councils`, `ob-thread council status <name>`) — a council that no longer exists owes nothing — " +
    "then do what the message in front of you asks."
  )
}

/** A thread's newest messages, or null when opencode does not answer. */
export async function readThreadTail(
  base: string,
  auth: HeadersInit,
  sessionId: string,
): Promise<unknown[] | null> {
  try {
    const res = await fetch(
      `${base}/session/${encodeURIComponent(sessionId)}/message?limit=${TAIL_MESSAGES}`,
      { headers: auth, signal: AbortSignal.timeout(TAIL_TIMEOUT_MS) },
    )
    if (!res.ok) return null
    const tail: unknown = await res.json()
    return Array.isArray(tail) ? tail : null
  } catch {
    return null
  }
}

/**
 * The stale-wake line for a thread's next prompt. It can neither throw nor
 * outlast TAIL_TIMEOUT_MS: an unreadable tail adds nothing.
 */
export async function staleWakeLineFor(
  base: string,
  auth: HeadersInit,
  sessionId: string,
  now = Date.now(),
): Promise<string> {
  try {
    return staleWakeLine(await readThreadTail(base, auth, sessionId), now)
  } catch {
    return ""
  }
}
