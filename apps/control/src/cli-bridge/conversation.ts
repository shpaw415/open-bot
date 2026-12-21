// Which agent session a chat request belongs to.
//
// OpenCode sends the available thread with each request. Within a thread,
// a session is recognised by the turns it already holds: they must be
// the beginning of the incoming thread, and what follows them is new.
// A thread that no session knows (first turn, a compaction, a fork, a
// bridge restart) starts one, told the thread so far in its first prompt.

import { createHash } from "node:crypto"

export type Turn = { role: "user" | "assistant"; fp: string }

// Whitespace is compared loosely: opencode stores the reply it was
// streamed, and a stray trailing newline must not read as another thread.
function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      const row = part as { type?: unknown; text?: unknown } | null
      return typeof row?.text === "string" ? row.text : ""
    })
    .join("\n")
}

function imagesOf(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((part) => {
    const row = part as { type?: unknown; image_url?: { url?: unknown } } | null
    const url = row?.image_url?.url
    if (row?.type !== "image_url" || typeof url !== "string") return []
    // Only the bytes identify an image; remote URLs are not re-fetched.
    return [createHash("sha256").update(url).digest("hex")]
  })
}

// One message's identity, or null for what carries no turn (the system
// prompt, tool results, an empty message).
export function turnOf(message: unknown): Turn | null {
  const row = message as {
    role?: unknown
    content?: unknown
  } | null
  if (row?.role !== "user" && row?.role !== "assistant") return null
  const text = normalize(textOf(row.content))
  const images = imagesOf(row.content)
  if (!text && images.length === 0) return null
  const fp = createHash("sha256")
    .update(`${row.role}\u0000${text}\u0000${images.join(",")}`)
    .digest("hex")
  return { role: row.role, fp }
}

// Every turn of a thread with the message it came from, in order.
export function threadMessages(
  messages: unknown,
): { turn: Turn; message: unknown }[] {
  return (Array.isArray(messages) ? messages : []).flatMap((message) => {
    const turn = turnOf(message)
    return turn ? [{ turn, message }] : []
  })
}

export function threadTurns(messages: unknown): Turn[] {
  return threadMessages(messages).map((item) => item.turn)
}

// The fingerprint of an assistant reply as the thread will show it.
export function replyFingerprint(text: string): string | null {
  return turnOf({ role: "assistant", content: text })?.fp ?? null
}

export type HeldTurns = { turns: string[] }

// The conversation whose held turns are the beginning of the incoming
// thread, longest match first. -1 when none is.
export function findConversation(
  conversations: readonly HeldTurns[],
  incoming: readonly Turn[],
): number {
  let best = -1
  let bestLength = -1
  for (const [index, conversation] of conversations.entries()) {
    const { turns } = conversation
    if (turns.length > incoming.length || turns.length === 0) continue
    let same = true
    for (let at = 0; at < turns.length; at++) {
      if (turns[at] !== incoming[at]?.fp) {
        same = false
        break
      }
    }
    if (same && turns.length > bestLength) {
      best = index
      bestLength = turns.length
    }
  }
  return best
}

export type Continuation = {
  conversation: number
  // The message the agent has not seen: the new user turn.
  message: unknown
}

export type Resent = { conversation: number; message: unknown }

// The live, idle conversation that already holds exactly this thread —
// what a client's retry of a turn it aborted sends (opencode retries a
// provider request it timed out; the turn is the same one). The harness
// is asked for that last user turn again on the session that already
// did part of the work, instead of a new one told the whole thread.
export function resentOf(
  conversations: readonly (HeldTurns & { busy: boolean; live: boolean })[],
  thread: readonly { turn: Turn; message: unknown }[],
): Resent | null {
  if (thread.length === 0) return null
  const last = thread.at(-1) as { turn: Turn; message: unknown }
  if (last.turn.role !== "user") return null
  for (const [index, conversation] of conversations.entries()) {
    if (
      conversation.busy ||
      !conversation.live ||
      conversation.turns.length !== thread.length
    )
      continue
    const same = thread.every(
      (item, at) => item.turn.fp === conversation.turns[at],
    )
    if (same) return { conversation: index, message: last.message }
  }
  return null
}

// Whether the incoming thread continues a known conversation with a
// single new user turn — the only shape sent as a bare follow-up.
export function continuationOf(
  conversations: readonly (HeldTurns & { busy: boolean; live: boolean })[],
  thread: readonly { turn: Turn; message: unknown }[],
): Continuation | null {
  const index = findConversation(
    conversations,
    thread.map((item) => item.turn),
  )
  if (index < 0) return null
  const conversation = conversations[index]
  const last = thread.at(-1)
  // A turn already running on it cannot take a second prompt.
  if (!conversation || !last || conversation.busy || !conversation.live)
    return null
  if (last.turn.role !== "user") return null
  if (thread.length !== conversation.turns.length + 1) return null
  return { conversation: index, message: last.message }
}

// A dashboard thread returning after other providers answered. The caller
// has already checked the thread ID and launch settings. Only resume at
// a completed exchange, never a busy, interrupted or diverging branch.
// The raw message boundary keeps intervening tool calls and results, which
// do not have user/assistant fingerprints of their own.
export function handoffOf(
  conversations: readonly (HeldTurns & { busy: boolean; live: boolean })[],
  thread: readonly { turn: Turn; message: unknown }[],
) {
  if (thread.at(-1)?.turn.role !== "user") return null
  const index = findConversation(
    conversations,
    thread.map(({ turn }) => turn),
  )
  const conversation = conversations[index]
  if (!conversation?.live || conversation.busy) return null
  const count = conversation.turns.length
  const held = thread[count - 1]
  if (
    held?.turn.role !== "assistant" ||
    thread[count]?.turn.role !== "user" ||
    thread.length < count + 3 ||
    thread.at(-2)?.turn.role !== "assistant"
  )
    return null
  return { conversation: index, after: held.message }
}
