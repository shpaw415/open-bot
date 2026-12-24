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

/** A worker's interim progress update pushed to its delegating thread. */
export function formatTeammateUpdate(
  sessionId: string,
  emittedAt: number,
  message: string,
): string {
  return `[teammate update from ${sessionId}] ${emittedAtSentence(emittedAt)} ${message}`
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
  /^\[council: [^\]\n]+\] Review completion unverified for /,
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

export function staleSnapshotBanner(
  emittedAt: number,
  councilName: string,
  memberCount: number,
): string {
  const emitted = new Date(emittedAt).toISOString()
  return (
    `[stale snapshot] This wake was emitted at ${emitted} and the council's membership changed ` +
    `since (${memberCount} member${memberCount === 1 ? "" : "s"} now). Treat the list below as a historical ` +
    `snapshot, not proof that the present members finished: run \`ob-thread council status ${councilName}\` ` +
    `before closing the council or resuming anyone.\n\n`
  )
}

export function lateWakeBanner(emittedAt: number, waited: string): string {
  const emitted = new Date(emittedAt).toISOString()
  return (
    `[late wake] This wake was emitted at ${emitted} and waited ${waited} to reach you. ` +
    "The council or teammate it names may have changed or closed since: check what still exists " +
    "before acting on it (`ob-thread councils`).\n\n"
  )
}

export type DeferredPostSkip =
  | "no_target"
  | "session_gone"
  | "council_closed"
  | "busy"
  | "newer_turn"
  | "waiting_for_user"

export type DeferredPostOutcome =
  | { kind: "delivered" }
  | { kind: "skipped"; reason: DeferredPostSkip }

export type DeferredPostResult =
  | DeferredPostOutcome
  | { kind: "failed"; error: string }

const DEFERRED_SKIP_REASON: Record<DeferredPostSkip, string> = {
  no_target: "the job names no target session",
  session_gone:
    "the member's session no longer exists — deleted, or its council was closed",
  council_closed: "the member's council was closed",
  busy: "the member is already running — it was resumed by someone else",
  newer_turn:
    "the member started a newer turn after the relaunch was scheduled",
  waiting_for_user:
    "the member is waiting for the user's answer to its request — the user answers in the dashboard and that answer resumes it by itself; nothing to post",
}

const DEFERRED_PREVIEW_LIMIT = 160

function deferredPreview(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > DEFERRED_PREVIEW_LIMIT
    ? `${trimmed.slice(0, DEFERRED_PREVIEW_LIMIT - 1)}…`
    : trimmed
}

/** The `cron_notice` summary of a spent deferred post. */
export function deferredPostNotice(
  outcome: DeferredPostResult,
  sessionId: string | null,
  message: string,
): string {
  const member = sessionId ?? "(no target)"
  if (outcome.kind === "delivered")
    return `deferred relaunch delivered — member ${member} was posted "${deferredPreview(message)}"`
  if (outcome.kind === "failed")
    return `deferred relaunch failed (${outcome.error}) — member ${member}; post it directly or schedule it again with ob-thread post ${member} --at`
  return `deferred relaunch skipped (${DEFERRED_SKIP_REASON[outcome.reason]}) — member ${member}`
}

/** The one line the member's coordinator receives once the job is spent.
 * It says when the outcome was written, right after its first sentence. */
export function deferredPostLine(
  prefix: string,
  outcome: DeferredPostResult,
  sessionId: string | null,
  message: string,
  emittedAt: number,
): string {
  const member = sessionId ?? "(no target)"
  const stamp = ` ${emittedAtSentence(emittedAt)}`
  const tail = " This is an automatic notice, not a user reply."
  if (outcome.kind === "delivered")
    return `${prefix} Deferred relaunch delivered: member ${member} was posted "${deferredPreview(message)}" and is working again.${stamp} Its completion wake follows when it goes idle — nothing to do until then.${tail}`
  if (outcome.kind === "failed")
    return `${prefix} Deferred relaunch FAILED: member ${member} could not be posted (${outcome.error}).${stamp} Post it directly, or schedule it again with \`ob-thread post ${member} --at <time> "continue: ..."\` once the desktop answers.${tail}`
  return `${prefix} Deferred relaunch skipped: ${DEFERRED_SKIP_REASON[outcome.reason]} (member ${member}) — no prompt was sent.${stamp}${tail}`
}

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
