// The prompts the control plane writes into a thread itself: council and
// teammate wakes, a stalled member, a worker's interim update, the outcome
// of a deferred relaunch, a replaced screen. They land as user-role
// messages, so a thread's last prompt is often one of them, and one read
// long after it was written — a thread split at a wake, a desktop that went
// down under its turn — reads like work the person just asked for (#341).
// Each says when it was emitted, right after its first sentence — the
// interim update right after its prefix, since its sentences are the
// worker's.

/** The sentence every internal prompt carries. */
export function emittedAtSentence(at: number): string {
  return `Emitted at ${new Date(at).toISOString()}.`
}

// How each internal prompt opens, exactly as its writer builds it. The one
// list `isInternalPrompt` matches from, so a new internal prompt is added
// here or is not recognised.
const INTERNAL_PROMPT_PREFIXES = [
  // A council's completion wake, and a teammate's own (delegations.ts).
  /^\[council: [^\]\n]+\] All \d+ members? finished their work\./,
  /^\[teammate\] Teammate [^\n]+ finished its current work\./,
  // A member that went idle while its siblings still run (holderWake).
  /^\[council: [^\]\n]+\] Member \S+ went idle without a completion receipt/,
  // A spent deferred relaunch, under either prefix (deferredPostLine in
  // thread-post.ts).
  /^\[(?:council: [^\]\n]+|teammate)\] Deferred relaunch (?:delivered|FAILED|skipped): /,
  // A worker's interim update (notifyParent in threads.ts).
  /^\[teammate update from \S+\] /,
  // A replaced screen (notifyScreenReplaced in screens.ts).
  /^\[screen\] This thread's screen was re-provisioned: /,
]

/**
 * Whether a prompt's text is one the control plane wrote. Matched against
 * the start of the trimmed text only: a person's message that quotes a wake
 * further down is still the person's message.
 */
export function isInternalPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return INTERNAL_PROMPT_PREFIXES.some((prefix) => prefix.test(trimmed))
}

// Only the head of the text is searched: the stamp follows the first
// sentence, and a wake's quoted "Last reply" or a worker's update may
// repeat the sentence — the first one is the control plane's own.
const STAMP_HEAD = 1000
const EMITTED_AT =
  /Emitted at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\./

/**
 * When an internal prompt says it was emitted: null for a prompt written
 * before the stamp existed, or one whose stamp cannot be read.
 */
export function emittedAtOf(text: string): number | null {
  const match = EMITTED_AT.exec(text.slice(0, STAMP_HEAD))
  if (!match) return null
  const at = Date.parse(match[1])
  return Number.isFinite(at) ? at : null
}
