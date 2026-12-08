// Compact activity tail for `ob-thread activity` (#200/#201). Plain
// `read` prints text messages, so a busy teammate mid tool-loop reads as
// "nothing new" while its real progress — the tool calls — stays hidden;
// the only text in sight being the brief and the session-start injection.
// This derives what the teammate has been DOING from the newest raw
// messages: one bounded row per tool call (tool, title, status, duration,
// touched paths) plus text leads, with the startup noise skipped and
// counted instead of printed. Pure: no HTTP, no clock, unit-testable.
import { stripAnsi } from "./login-urls"
import { redactSecrets } from "./watchdog-rules"

export const ACTIVITY_DEFAULT_LIMIT = 40
export const ACTIVITY_MAX_LIMIT = 1000
export const ACTIVITY_ROW_CAP = 40
export const ACTIVITY_TITLE_CAP = 120
export const ACTIVITY_LEAD_CAP = 160
export const ACTIVITY_PATH_CAP = 160
export const ACTIVITY_PATH_MAX = 3

/** `state.input` keys that name a file-ish thing the tool touched, most
 * specific first. Matched on the normalized key (`filePath`, `file_path`
 * and `filepath` are the same key). */
const PATH_KEYS = ["filepath", "filename", "path", "file", "pattern"]

export type ActivityRow = {
  /** Epoch ms: the tool's start, else the message's creation time. */
  at: number
  /** The opencode tool name, or `text` for a text lead. */
  tool: string
  /** `state.title` (or the tool name); the 160-char lead on text rows. */
  title: string
  /** `state.status` as reported (`completed`, `error`, `running`…). */
  status: string
  /** `time.end - time.start`; null while running or untimed. */
  ms: number | null
  /** Up to three file-ish strings from `state.input`. */
  paths?: string[]
  /** Text rows only: the message role (`user`, `assistant`). */
  role?: string
  /** Error rows only: a lead of the tool's error. */
  error?: string
}

export type ThreadActivity = {
  rows: ActivityRow[]
  /** What was skipped instead of printed: `synthetic` counts the
   * synthetic/ignored text parts (the session-start memory/profile/skills
   * injection), `summary` the compaction summary messages, and `toolOnly`
   * the scanned messages that carry no visible text — the entries plain
   * `read` hides as tool-only; here each of their tool parts is a row. */
  elided: { synthetic: number; toolOnly: number; summary: number }
  /** Raw messages in the whole thread. */
  total: number
  /** Raw messages the rows were derived from (the newest `limit`). */
  scanned: number
  /** Rows beyond ACTIVITY_ROW_CAP, oldest first. */
  dropped: number
}

type PartLike = {
  type?: unknown
  text?: unknown
  synthetic?: unknown
  ignored?: unknown
  tool?: unknown
  state?: {
    status?: unknown
    title?: unknown
    error?: unknown
    input?: unknown
    time?: { start?: unknown; end?: unknown }
  }
}

type MessageLike = {
  info?: {
    role?: unknown
    summary?: unknown
    time?: { created?: unknown }
  }
  parts?: unknown
}

/** One printable line: ANSI escape sequences and control characters
 * dropped (a tool title can carry colored command output), whitespace
 * runs folded to single spaces. Secrets are masked first with the shared
 * watchdog redaction: opencode sets a shell tool's title to its raw command
 * line, and a key spelled there must not reach the coordinator's context. */
function fold(text: string): string {
  return redactSecrets(stripAnsi(text)).replace(/\s+/g, " ").trim()
}

function clip(text: string, cap: number): string {
  return text.length <= cap ? text : `${text.slice(0, cap - 1)}…`
}

function foldClip(text: string, cap: number): string {
  return clip(fold(text), cap)
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "")
}

export function activityPaths(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return []
  const ranked = Object.entries(input as Record<string, unknown>)
    .map(([key, value], index) => ({
      value,
      index,
      rank: PATH_KEYS.indexOf(normalizeKey(key)),
    }))
    .filter((entry) => entry.rank !== -1)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
  const paths: string[] = []
  for (const { value } of ranked) {
    if (typeof value !== "string") continue
    const path = foldClip(value, ACTIVITY_PATH_CAP)
    if (!path || paths.includes(path)) continue
    paths.push(path)
    if (paths.length >= ACTIVITY_PATH_MAX) break
  }
  return paths
}

function toolRow(part: PartLike, createdAt: number): ActivityRow {
  const state: PartLike["state"] =
    part.state && typeof part.state === "object" ? part.state : {}
  const tool =
    typeof part.tool === "string" && part.tool.trim()
      ? part.tool.trim()
      : "tool"
  const start = state.time?.start
  const end = state.time?.end
  const timed =
    typeof start === "number" && Number.isFinite(start) && start > 0
      ? start
      : null
  const ms =
    timed !== null &&
    typeof end === "number" &&
    Number.isFinite(end) &&
    end >= timed
      ? Math.round(end - timed)
      : null
  const row: ActivityRow = {
    at: timed ?? createdAt,
    tool,
    title:
      typeof state.title === "string" && state.title.trim()
        ? foldClip(state.title, ACTIVITY_TITLE_CAP)
        : tool,
    status: typeof state.status === "string" ? state.status : "",
    ms,
  }
  const paths = activityPaths(state.input)
  if (paths.length > 0) row.paths = paths
  if (
    row.status === "error" &&
    typeof state.error === "string" &&
    state.error.trim()
  )
    row.error = foldClip(state.error, ACTIVITY_LEAD_CAP)
  return row
}

/** `limit` for the activity view: a whole number from 1 up to the page
 * cap; anything else (missing, garbage, out of range) is the default. */
export function parseActivityLimit(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === "")
    return ACTIVITY_DEFAULT_LIMIT
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 1) return ACTIVITY_DEFAULT_LIMIT
  return Math.min(Math.floor(value), ACTIVITY_MAX_LIMIT)
}

/**
 * Derive the activity tail from a session's raw message list (the same
 * list `read` gets): the newest `limit` messages, one row per tool part
 * and per visible text part, oldest first, capped at ACTIVITY_ROW_CAP.
 * Synthetic/ignored text parts and summary messages never become rows.
 */
export function threadActivity(
  messages: unknown,
  limit = ACTIVITY_DEFAULT_LIMIT,
): ThreadActivity {
  const list = Array.isArray(messages) ? messages : []
  const window =
    limit > 0 && list.length > limit ? list.slice(list.length - limit) : list
  const elided = { synthetic: 0, toolOnly: 0, summary: 0 }
  const rows: ActivityRow[] = []
  for (const item of window) {
    if (!item || typeof item !== "object") {
      elided.toolOnly++
      continue
    }
    const message = item as MessageLike
    const info = message.info
    if (info?.summary === true) {
      elided.summary++
      continue
    }
    const createdAt =
      typeof info?.time?.created === "number" &&
      Number.isFinite(info.time.created)
        ? info.time.created
        : 0
    const role = typeof info?.role === "string" ? info.role : ""
    let visible = false
    const parts = Array.isArray(message.parts) ? message.parts : []
    for (const raw of parts) {
      if (!raw || typeof raw !== "object") continue
      const part = raw as PartLike
      if (part.type === "tool") {
        rows.push(toolRow(part, createdAt))
        continue
      }
      if (part.type && part.type !== "text") continue
      if (part.synthetic || part.ignored) {
        if (typeof part.text === "string" && part.text.trim())
          elided.synthetic++
        continue
      }
      if (typeof part.text !== "string" || !part.text.trim()) continue
      visible = true
      rows.push({
        at: createdAt,
        tool: "text",
        title: foldClip(part.text, ACTIVITY_LEAD_CAP),
        status: "",
        ms: null,
        role,
      })
    }
    if (!visible) elided.toolOnly++
  }
  const dropped = Math.max(0, rows.length - ACTIVITY_ROW_CAP)
  return {
    rows: dropped > 0 ? rows.slice(rows.length - ACTIVITY_ROW_CAP) : rows,
    elided,
    total: list.length,
    scanned: window.length,
    dropped,
  }
}
