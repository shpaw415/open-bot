import { nearBottom } from "./chat-view"

// Shared model + thinking-effort logic for the chat composer and the Config
// page. The server owns the truth: PUT /api/model silently drops a saved
// effort the new model no longer supports, and PUT /api/thinking validates
// against the current model. These helpers keep every UI honest about that
// contract — no local-only selection that never reaches the engine.

const EFFORT_LABELS: Record<string, string> = {
  none: "Désactivée",
  minimal: "Minimale",
  low: "Faible",
  medium: "Moyenne",
  high: "Haute",
  xhigh: "Très haute",
  max: "Maximale",
  thinking: "Réflexion activée",
}

const EN_EFFORT_LABELS: Record<string, string> = {
  none: "Off", minimal: "Minimal", low: "Low", medium: "Medium",
  high: "High", xhigh: "Extra high", max: "Maximum", thinking: "Reasoning on",
}

export function effortLabel(variant: string, fr = true): string {
  return (
    (fr ? EFFORT_LABELS : EN_EFFORT_LABELS)[variant] ?? variant.charAt(0).toUpperCase() + variant.slice(1)
  )
}

/** Sentinel effort value meaning "follow the model's own default". */
export const MODEL_DEFAULT_EFFORT = ""

/**
 * The effort that survives a move to a model exposing these variants.
 * An unsupported level is dropped (to the model default), never kept
 * silently — the server applies the same rule on PUT /api/model.
 */
export function effortForModel(
  variants: readonly string[],
  effort: string,
): string {
  if (!effort) return MODEL_DEFAULT_EFFORT
  return variants.includes(effort) ? effort : MODEL_DEFAULT_EFFORT
}

/**
 * Options for the effort picker: the "Model default" sentinel first, then
 * this model's variants. A saved effort the list no longer knows about stays
 * visible so the display never lies about what is stored server-side.
 */
export function effortOptions(
  variants: readonly string[],
  current: string,
): string[] {
  const options =
    !current || variants.includes(current)
      ? [...variants]
      : [...variants, current]
  return [MODEL_DEFAULT_EFFORT, ...options]
}

export type OrbActivity = "initialize" | "working"

/**
 * Visual orb phase for the active turn. These are presentation states, not
 * measurements: initialize (desktop booting) and the accepted-send window
 * read as "thinking", live turn activity reads as "working". A null activity
 * means no orb at all.
 */
export function orbState(
  activity: OrbActivity | null,
  sending: boolean,
): "thinking" | "working" | null {
  if (!activity) return null
  return activity === "initialize" || sending ? "thinking" : "working"
}

/**
 * Reading mode: the reader scrolled up to read history, so the bottom
 * chrome (orb row + composer toolbar) shrinks out of the way. Enter and
 * exit use different distances from the bottom — collapsing the orb row
 * and composer frees log height, which cuts the measured gap by the same
 * amount; if the remaining gap drops below READING_EXIT_PX, both
 * ResizeObserver reconciliation and subsequent scroll events immediately
 * bounce back out of reading mode.
 *
 * The exit distance matches STICK_PX in chat-view.ts (nearBottom), so
 * leaving reading mode and re-sticking to the bottom are the same event.
 */
export const READING_ENTER_PX = 240
export const READING_EXIT_PX = 48
export const READING_HYSTERESIS_MARGIN_PX = 80

function positivePx(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : 0
}

/**
 * Upper-bound estimate of the vertical log height gained when entering
 * reading mode (collapsing `.ob-orb-row` and slimming `.ob-composer`).
 * Combines live DOM measurements with layout minimums so an in-flight
 * entrance animation never underestimates the shrink.
 */
export function estimateReadingChromeShrinkPx(input: {
  hasOrbRow: boolean
  mobile: boolean
  compact: boolean
  orbRowHeightPx?: number
  actionsHeightPx?: number
  fieldRowHeightPx?: number
}): number {
  const orbShrink = input.hasOrbRow
    ? Math.max(
        positivePx(input.orbRowHeightPx),
        orbSizePx(input.mobile, false) + 4,
      )
    : 0
  const actionsShrink = Math.max(
    positivePx(input.actionsHeightPx),
    input.compact ? 92 : 44,
  )
  // Composer shell delta when slimming: Stack gap absorbed by negative
  // margin-top (8px), vertical padding (8px desktop / 4px mobile),
  // bottom margin (up to 12px), plus 1 textarea row on desktop (minRows 2 -> 1).
  const rowShrink = input.mobile
    ? 0
    : Math.max(28, positivePx(input.fieldRowHeightPx))
  const shellShrink = 8 + (input.mobile ? 4 : 8) + 12 + rowShrink
  return orbShrink + actionsShrink + shellShrink
}

export function readingEnterThresholdPx(chromeShrinkPx = 0): number {
  const shrink = positivePx(chromeShrinkPx)
  return Math.max(
    READING_ENTER_PX,
    READING_EXIT_PX + shrink + READING_HYSTERESIS_MARGIN_PX,
  )
}

export function nextReadingMode(
  gapPx: number,
  current: boolean,
  chromeShrinkPx = 0,
): boolean {
  if (gapPx > readingEnterThresholdPx(chromeShrinkPx)) return true
  if (gapPx < READING_EXIT_PX) return false
  return current
}

/**
 * Orb canvas size. The animation never goes away while a turn runs — at
 * the bottom it keeps its full presence; while reading it stays alive at
 * mini size in the same status line (AgentOrb's compact path renders
 * fine below 64px, orbit ring dropped).
 */
export function orbSizePx(mobile: boolean, reading: boolean): number {
  if (reading) return 32
  return mobile ? 80 : 112
}

/**
 * Whether the composer may slim down to its bare field while reading.
 * Anything that means "the user is composing" keeps the full composer:
 * focus inside it, draft text, staged attachments, or a live voice
 * recording/transcription. Send is unreachable in slim mode, which is
 * safe exactly because an empty, unfocused draft has nothing to send;
 * Stop stays available on the mini orb row beside it.
 */
export function composerSlim(input: {
  reading: boolean
  focused: boolean
  hasDraft: boolean
  hasAttachments: boolean
  voiceBusy: boolean
}): boolean {
  return (
    input.reading &&
    !input.focused &&
    !input.hasDraft &&
    !input.hasAttachments &&
    !input.voiceBusy
  )
}

/**
 * Reconciles sticky-bottom and reading mode after the log content or viewport
 * changes height (e.g. collapsing a tall step list while scrolled up).
 * Hidden containers (clientHeight <= 0) leave state untouched so switching tabs
 * never falsely re-pins a scrolled-up log.
 */
export function reconcileScrollAfterResize(input: {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
  stick: boolean
  reading: boolean
}): { stick: boolean; reading: boolean; scrollToBottom: boolean } {
  if (input.clientHeight <= 0) {
    return { stick: input.stick, reading: input.reading, scrollToBottom: false }
  }
  if (input.stick) {
    return { stick: true, reading: input.reading, scrollToBottom: true }
  }
  const gap = input.scrollHeight - input.scrollTop - input.clientHeight
  if (nearBottom(input.scrollHeight, input.scrollTop, input.clientHeight)) {
    return {
      stick: true,
      reading: nextReadingMode(gap, input.reading),
      scrollToBottom: true,
    }
  }
  return { stick: false, reading: input.reading, scrollToBottom: false }
}

/**
 * Grace window after submitting a message during which the Stop button that
 * replaces Send in-place ignores clicks, mitigating accidental double-clicks
 * on Send from immediately aborting the newly sent turn.
 */
export const STOP_GUARD_MS = 750

/**
 * Primary right-edge composer buttons: while busy with nothing ready to send
 * (disabled Send), Send switches in-place to Stop instead of leaving a
 * disabled Send button next to Stop. Typing a follow-up draft re-enables Send
 * beside Stop so the user can queue a message or still stop the run.
 */
export function composerPrimaryActions(input: {
  canStop: boolean
  sendDisabled: boolean
  stopping: boolean
  stopBusy: boolean
  sending: boolean
  stopGuarded: boolean
}): { showSend: boolean; showStop: boolean; stopDisabled: boolean } {
  return {
    showStop: input.canStop,
    showSend: !input.canStop || !input.sendDisabled,
    stopDisabled:
      input.stopping || input.stopBusy || input.sending || input.stopGuarded,
  }
}

/**
 * Whether the empty-thread landing (brand mark, heading, starter chips)
 * should render in the chat log. Any in-flight send or active turn clears it
 * immediately so the welcome block and its `:has(.ob-starters)` composer
 * bottom offset never collide with or get clipped by the orb row while
 * waiting for the server to accept the first prompt.
 */
export function showWelcomeScreen(input: {
  shownCount: number
  hasMore: boolean
  sending: boolean
  activeActivity: OrbActivity | null
  threadBusy: boolean
}): boolean {
  return (
    input.shownCount === 0 &&
    !input.hasMore &&
    !input.sending &&
    !input.activeActivity &&
    !input.threadBusy
  )
}

/**
 * Human-readable status caption beside the activity orb. Distinguishes
 * middleware review, pre-acceptance upload / sandbox launch, and active
 * agent work so the user gets honest progress feedback in their language.
 */
export function chatActivityLabel(input: {
  activeActivity: OrbActivity | null
  sending: boolean
  reviewing?: boolean
  threadBusy: boolean
  startingSandbox: boolean
  fr: boolean
}): string {
  if (!input.activeActivity) return ""
  if (input.reviewing) {
    return input.fr ? "Validation requise…" : "Awaiting approval…"
  }
  if (input.sending && !input.threadBusy) {
    if (input.startingSandbox) {
      return input.fr ? "Démarrage du bac à sable…" : "Starting sandbox…"
    }
    return input.fr ? "Envoi en cours…" : "Sending…"
  }
  if (input.activeActivity === "initialize") {
    return input.fr ? "Initialisation…" : "Initializing…"
  }
  return input.fr ? "En cours…" : "Working…"
}

const RECORDING_SPACE_IGNORE_SELECTOR =
  'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],.monaco-editor,.xterm'

/**
 * Whether a keydown event while chat voice dictation is active should stop
 * recording. Plain Space (no modifiers, not repeating, not composing, and not
 * typing inside an editable control) stops dictation.
 */
export function shouldStopRecordingOnKeyDown(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "code"
    | "repeat"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "shiftKey"
    | "isComposing"
    | "target"
  >,
): boolean {
  if (event.key !== " " && event.code !== "Space") return false
  if (
    event.repeat ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey ||
    event.isComposing
  ) {
    return false
  }
  if (
    typeof Element !== "undefined" &&
    event.target instanceof Element &&
    event.target.closest(RECORDING_SPACE_IGNORE_SELECTOR)
  ) {
    return false
  }
  return true
}

/** Accessible label & tooltip for the chat composer's click-to-talk mic button. */
export function voiceMicLabel(input: {
  recording: boolean
  mobile: boolean
  fr: boolean
}): string {
  if (input.recording) {
    if (input.mobile) return input.fr ? "Appuyer pour arrêter" : "Tap to stop"
    return input.fr
      ? "Cliquer ou appuyer sur Espace pour arrêter"
      : "Click or press Space to stop"
  }
  if (input.mobile) return input.fr ? "Appuyer pour parler" : "Tap to speak"
  return input.fr ? "Cliquer pour parler" : "Click to speak"
}
