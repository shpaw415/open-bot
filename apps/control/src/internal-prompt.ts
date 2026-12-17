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

/**
 * A moment as opencode or the control plane writes it: milliseconds, or an
 * ISO instant. Null for anything else — a finite number outside the range
 * `Date` can represent included, which `toISOString` would throw on.
 */
export function instantOf(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && Math.abs(value) <= 8_640_000_000_000_000
      ? value
      : null
  }
  if (typeof value === "string" && value.trim()) {
    const at = Date.parse(value)
    return Number.isFinite(at) && Math.abs(at) <= 8_640_000_000_000_000
      ? at
      : null
  }
  return null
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
  /^\[council: [^\]\n]+\] Member \S+ never started\./,
  // A member or teammate waiting for the user's answer (waitingWake).
  /^\[council: [^\]\n]+\] Member \S+ is waiting for the user's answer to /,
  /^\[teammate\] \S+ is waiting for the user's answer to /,
  // A spent deferred relaunch, under either prefix (deferredPostLine in
  // thread-post.ts).
  /^\[(?:council: [^\]\n]+|teammate)\] Deferred relaunch (?:delivered|FAILED|skipped): /,
  // A worker's interim update (notifyParent in threads.ts).
  /^\[teammate update from \S+\] /,
  // A replaced screen (notifyScreenReplaced in screens.ts).
  /^\[screen\] This thread's screen was re-provisioned: /,
  // Bounded screen capacity wait queue notices (#377).
  /^\[screen\] A screen slot freed up and is ready for this thread\./,
  /^\[screen\] Bounded screen wait timed out without a free slot\./,
  /^\[secret request\] sr_[a-f0-9-]+: /,
]

// The banners the queue flush stacks in front of a wake (reconcileQueuedMeta
// in thread-queue.ts): one line each, closed by a blank line, each naming
// the time the wake was emitted.
const BANNER = /^\[(?:late wake|stale snapshot)\] [^\n]*\n\n/
const BANNER_TIME =
  /emitted at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/

/**
 * A prompt without the banners stacked in front of it, and the time its
 * outermost banner names. Both are the control plane's, so a bannered wake
 * is still an internal prompt — and a wake written before the stamp
 * existed is dated by its banner.
 */
export function withoutBanners(text: string): {
  text: string
  emittedAt: number | null
} {
  let rest = text.trim()
  let emittedAt: number | null = null
  for (let stacked = 0; stacked < 4; stacked++) {
    const banner = BANNER.exec(rest)
    if (!banner) break
    const time = BANNER_TIME.exec(banner[0])
    const at = time ? instantOf(Date.parse(time[1])) : null
    if (at !== null && emittedAt === null) emittedAt = at
    rest = rest.slice(banner[0].length).trim()
  }
  return { text: rest, emittedAt }
}

/**
 * Whether a prompt's text is one the control plane wrote — banners
 * included. Matched against the start of the trimmed text only: a person's
 * message that quotes a wake further down is still the person's message.
 */
export function isInternalPrompt(text: string): boolean {
  const { text: prompt } = withoutBanners(text)
  if (!prompt) return false
  return INTERNAL_PROMPT_PREFIXES.some((prefix) => prefix.test(prompt))
}

// Only the head of the prompt is searched: the stamp follows the first
// sentence, and a wake's quoted "Last reply" or a worker's update may
// repeat the sentence — the first one is the control plane's own.
const STAMP_HEAD = 1000
const EMITTED_AT =
  /Emitted at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\./

/**
 * When an internal prompt says it was emitted: null for a prompt written
 * before the stamp existed with no banner to date it, or one whose time
 * cannot be read. A banner's time stands in when the stamp is missing.
 */
export function emittedAtOf(text: string): number | null {
  const { text: prompt, emittedAt: bannerAt } = withoutBanners(text)
  const match = EMITTED_AT.exec(prompt.slice(0, STAMP_HEAD))
  if (!match) return bannerAt
  return instantOf(Date.parse(match[1])) ?? bannerAt
}
