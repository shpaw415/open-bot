import { asPlanAnswer } from "../../../packages/agent-ui/plugin-plan"
import { keyApprovalIds } from "../../../packages/message-sync/plugin-key"
import { parseCouncilReceipt } from "./council-receipt"

const WORKSPACE = "/home/agent/workspace/"
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i
const VIDEO_EXT = /\.(mp4|webm)$/i
const MODEL3D_EXT = /\.glb$/i
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i

export type ChatPart = {
  id?: string
  messageID?: string
  type?: string
  auto?: boolean
  text?: string
  synthetic?: boolean
  ignored?: boolean
  mime?: string
  url?: string
  filename?: string
  /** Display-only harness activity. A full part supersedes streamed updates. */
  steps?: { id: string; tool: string; title: string; status: string }[]
  incremental?: boolean
  /** Tool parts only: the opencode tool name (read, bash, grep…). */
  tool?: string
  /** Tool parts only: run state as opencode reports it. */
  state?: {
    status?: string
    title?: string
    time?: { start?: number; end?: number }
  }
}

export type ChatMessage = {
  /** Set on a snapshot so a page can omit the parent approval receipt. */
  keyApprovalParent?: string
  info?: {
    id?: string
    role?: string
    parentID?: string
    providerID?: string
    modelID?: string
    finish?: string
    tokens?: {
      total?: number
      input?: number
      output?: number
      reasoning?: number
      cache?: { read?: number; write?: number }
    }
    summary?: boolean | { diffs?: unknown[] }
    time?: { created?: number; completed?: number }
    error?: {
      name?: string
      data?: { message?: string; isRetryable?: boolean }
    }
  }
  parts?: ChatPart[]
}

export type ModelActivity = "initialize" | "working" | "done"

const STICK_PX = 48

export function nearBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
): boolean {
  return scrollHeight - scrollTop - clientHeight < STICK_PX
}

function isCompaction(message: ChatMessage): boolean {
  return message.info?.summary === true
}

type ChatLanguage = "en" | "fr"

/** A question's answer as the thread's next prompt: the control plane posts
 * `[ob-answer:<id>]` + the human wording + delivery rules + a JSON payload.
 * Display keeps only the human wording — the raw prompt is machine text. */
export function answerReplyText(text: string, lang: ChatLanguage = "fr"): string | null {
  if (!text.startsWith("[ob-answer:")) return null
  const en = lang === "en"
  const body = text.replace(/^\[ob-answer:[^\]\n]*\][ \t]*/, "")
  const head = body.split("\n", 1)[0]?.trim() ?? ""
  const plan = /^Plugin plan v(\d+)\.$/.exec(head)
  const prefix = "Réponse du tableau de bord : "
  if (plan || head.startsWith(prefix)) {
    try {
      // Only the final serialized envelope can extend the first line.
      // An answer can itself contain newlines, JSON or delivery wording.
      const { request, response } = JSON.parse(body.slice(body.lastIndexOf("\n") + 1))
      if (plan && request?.version === Number(plan[1])) {
        const answer = asPlanAnswer(response)
        if (answer?.action === "start")
          return `Plan v${plan[1]} · ${en ? "Start development" : "Démarrer le développement"}`
        if (answer?.action === "changes")
          return `Plan v${plan[1]} · ${en ? "Changes requested" : "Modifications demandées"}\n${answer.text}`
      }
      if (!plan && request && !request.ui && !request.signIn && typeof response === "string" &&
          body.startsWith(`${prefix}${response}.\nDashboard response for this run only.`))
        return en ? `Answer: ${response}` : `${prefix}${response}.`
      if (!plan && request?.kind === "approval" && response === "Approved once")
        return en ? "Approved once" : "Approuvé une fois"
      if (!plan && request?.screen === true)
        return en ? "Screen task marked complete" : "Tâche à l’écran marquée comme terminée"
    } catch {
      // A partial transcript can still show the original human heading.
    }
    if (plan) return `Plan v${plan[1]}`
    if (en) return `Answer: ${head.slice(prefix.length)}`
  }
  if (head.startsWith("Dashboard response for this run only."))
    return en ? "Dashboard response" : "Réponse du tableau de bord"
  if (head === "Form submitted.") return en ? head : "Formulaire envoyé."
  return head || (en ? "Dashboard response" : "Réponse du tableau de bord")
}

function messageText(message: ChatMessage) {
  if (isCompaction(message)) return ""
  return (message.parts ?? [])
    .filter(
      (part) =>
        !part.synthetic &&
        !part.ignored &&
        (!part.type || part.type === "text") &&
        Boolean(part.text),
    )
    .map((part) => part.text ?? "")
    .join("\n\n")
}

export function visibleText(message: ChatMessage, lang: ChatLanguage = "fr"): string {
  const text = messageText(message)
  return answerReplyText(text, lang) ?? text
}

// Speakable prose for read-aloud: plugin-card payloads, screen/tour/council
// markers, fenced code blocks, images, dividers, and link URLs carry no voice
// — strip them, unwrap inline backticks and emphasis, and flatten light
// markdown so the sentence sounds natural.
export function speakableText(input: string): string {
  const text = splitPluginCards(input)
    .map((segment) => (segment.kind === "text" ? (segment.text ?? "") : ""))
    .join("\n\n")
  const clean = splitCouncil(splitPreview(splitScreenHandoff(text).text).text)
    .text.replace(/```[\s\S]*?```/g, " ")
    .replace(/\[\[ob-tour:[^\]]+\]\]/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*([-*_])(?:\s*\1){2,}\s*$/gm, " ")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/(\*\*|__|~~)/g, "")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, "$1$2")
    .replace(/(^|[^\w_])_([^_\n]+)_(?=[^\w_]|$)/g, "$1$2")
    .replace(/\n{2,}/g, " ")
    .replace(/\n/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
  return clean
}

const SCREEN_IMAGE = /!\[[^\]]*\]\(open-bot:\/\/screen\)/g
const SCREEN_LINK = /\[[^\]]*\]\(open-bot:\/\/screen\)/g
const SCREEN_LINE = /(^|\n)\s*open-bot:\/\/screen\s*(?=\n|$)/g
const PREVIEW_IMAGE = /!\[[^\]]*\]\(open-bot:\/\/preview(\/[^)\s]*)?\)/g
const PREVIEW_LINK = /\[[^\]]*\]\(open-bot:\/\/preview(\/[^)\s]*)?\)/g
const PREVIEW_LINE = /(^|\n)\s*open-bot:\/\/preview(\/[^\s]*)?\s*(?=\n|$)/g
const COUNCIL_IMAGE =
  /!\[[^\]]*\]\(open-bot:\/\/council\/([a-z0-9][a-z0-9-]*)\)/gi
const COUNCIL_LINK =
  /\[[^\]]*\]\(open-bot:\/\/council\/([a-z0-9][a-z0-9-]*)\)/gi
const COUNCIL_LINE =
  /(^|\n)\s*open-bot:\/\/council\/([a-z0-9][a-z0-9-]*)\s*(?=\n|$)/gi

export type VisibleMessage = ChatMessage & {
  /** Human answers are plain text, including any pasted markdown. */
  dashboardReply?: true
  keyHandoffBlocked?: true
  /** Synthetic or mixed-role output must never reach assistant renderers. */
  rendererExcluded?: true
  /** Original identities of a merged bubble. Never trust role promotion for speech. */
  speechSources?: { id: string; role?: string; completed?: number; text: string }[]
  text: string
  images: string[]
  handoff: boolean
  /** Stable raw opencode message id that carried `open-bot://screen` (survives
   *  burst merging, pagination shifts, and media URL pinning). */
  handoffMessageId: string
  preview: boolean
  previewPath: string
  council: string
  /** Every council named by this message's markers, in order (a thread can
   * run several councils at once; `council` stays the first for older
   * readers). */
  councils: string[]
  sentAt: number | null
  /** Id of the last raw opencode message folded into this bubble (a burst
   * merge keeps the first message's `info`, so `info.id` alone cannot name
   * the bubble's end). "" for synthetic bubbles with no raw message. */
  lastMessageId: string
}

export type SendStatus = "queued" | "sending" | "sent" | "failed"

export type SendReceipt = {
  id: string
  text: string
  files?: string[]
  status: SendStatus
  sentAt: number
  baseline: number
}

export type TranscriptEntry = {
  message: VisibleMessage
  mark: SendStatus | null
  pendingId: string | null
}

export function showLiveScreen(input: {
  handoff: boolean
  isLast: boolean
  held: boolean
  dismissed: boolean
}): boolean {
  return input.handoff && input.isLast && !input.held && !input.dismissed
}

/**
 * What the in-thread screen card shows for one handoff bubble. Older
 * shares are receipts whatever the desktop does now; a live hold wins
 * over a stale postponed stamp (takeover from the Desktop tab); an open
 * stage pane collapses the card so only one frame drives.
 */
export type ScreenCardState =
  | "older"
  | "done"
  | "later"
  | "asleep"
  | "error"
  | "opening"
  | "held"
  | "opened"
  | "live"

export function screenCardState(input: {
  isLast: boolean
  held: boolean
  outcome: "none" | "done" | "later"
  running: boolean
  screenLive: boolean
  screenError: string
  opened: boolean
}): ScreenCardState {
  if (!input.isLast) return "older"
  if (input.opened) return "opened"
  if (input.held) return "held"
  if (input.outcome !== "none") return input.outcome
  if (!input.running) return "asleep"
  if (!input.screenLive) return input.screenError ? "error" : "opening"
  return "live"
}

export { RESUME_PROMPT, SCREEN_DONE_PROMPT } from "../../../packages/message-sync"

export type ScreenOutcomeKind = "done" | "later"

export type ScreenOutcomeRecord = {
  stamp: string
  kind: ScreenOutcomeKind
}

export function legacyHandoffStamp(message: {
  text: string
  sentAt: number | null
}): string {
  return `${message.sentAt ?? 0}:${message.text.slice(0, 80)}`
}

export function handoffStamp(message: {
  text: string
  sentAt: number | null
  handoffMessageId?: string
}): string {
  if (message.handoffMessageId) return `id:${message.handoffMessageId}`
  return legacyHandoffStamp(message)
}

export function matchesHandoffStamp(
  storedStamp: string,
  message: {
    text: string
    sentAt: number | null
    handoffMessageId?: string
  },
): boolean {
  if (!storedStamp) return false
  return (
    storedStamp === handoffStamp(message) ||
    storedStamp === legacyHandoffStamp(message)
  )
}

export function lastHandoffStamp(
  bubbles: {
    message: {
      handoff: boolean
      text: string
      sentAt: number | null
      handoffMessageId?: string
    }
  }[],
): string {
  for (let i = bubbles.length - 1; i >= 0; i--) {
    const bubble = bubbles[i]
    if (bubble?.message.handoff) return handoffStamp(bubble.message)
  }
  return ""
}

/**
 * True when the user has already replied in the transcript after the handoff
 * bubble (either via `SCREEN_DONE_PROMPT` or any normal follow-up message).
 * Automatic council/teammate push wakes arrive with `role: "user"` too, so
 * they are excluded and do not close an active handoff.
 */
export function isHandoffResolvedByTranscript(
  bubbles: {
    message: Pick<ChatMessage, "info"> & { text: string }
  }[],
  handoffIndex: number,
): boolean {
  if (handoffIndex < 0) return false
  for (let i = handoffIndex + 1; i < bubbles.length; i++) {
    const msg = bubbles[i]?.message
    if (!msg || msg.info?.role !== "user") continue
    if (parseCouncilReceipt(msg.text)) continue
    return true
  }
  return false
}

export function resolveScreenOutcome(input: {
  bubbles: {
    message: Pick<ChatMessage, "info"> & {
      handoff: boolean
      text: string
      sentAt: number | null
      handoffMessageId?: string
    }
  }[]
  index: number
  lastHandoff: number
  stored: ScreenOutcomeRecord | null
}): "none" | ScreenOutcomeKind {
  if (input.index < 0 || input.index !== input.lastHandoff) return "none"
  const bubble = input.bubbles[input.index]?.message
  if (!bubble?.handoff) return "none"
  if (isHandoffResolvedByTranscript(input.bubbles, input.index)) return "done"
  if (input.stored && matchesHandoffStamp(input.stored.stamp, bubble)) {
    return input.stored.kind
  }
  return "none"
}

const SCREEN_OUTCOME_PREFIX = "ob-screen-outcome:"
const SCREEN_DISMISS_PREFIX = "ob-screen-dismiss:"

function parseStoredOutcome(raw: string | null): ScreenOutcomeRecord | null {
  if (!raw) return null
  const split = raw.indexOf("|")
  if (split <= 0) return null
  const kind = raw.slice(0, split)
  if (kind !== "done" && kind !== "later") return null
  const stamp = raw.slice(split + 1)
  return stamp ? { stamp, kind } : null
}

function defaultStorage(kind: "local" | "session"): Storage | null {
  try {
    if (typeof window === "undefined") return null
    return kind === "local" ? window.localStorage : window.sessionStorage
  } catch {
    return null
  }
}

export function readScreenOutcome(
  sessionId: string,
  local: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null = defaultStorage("local"),
  session: Pick<Storage, "getItem" | "removeItem"> | null = defaultStorage("session"),
): ScreenOutcomeRecord | null {
  if (!sessionId) return null
  const key = `${SCREEN_OUTCOME_PREFIX}${sessionId}`
  const legacyKey = `${SCREEN_DISMISS_PREFIX}${sessionId}`
  try {
    const fromLocal = parseStoredOutcome(local?.getItem(key) ?? null)
    if (fromLocal) return fromLocal
    const fromSession = parseStoredOutcome(session?.getItem(key) ?? null)
    if (fromSession) {
      local?.setItem(key, `${fromSession.kind}|${fromSession.stamp}`)
      session?.removeItem(key)
      return fromSession
    }
    const legacy = local?.getItem(legacyKey) ?? session?.getItem(legacyKey) ?? null
    if (legacy) {
      local?.setItem(key, `done|${legacy}`)
      local?.removeItem(legacyKey)
      session?.removeItem(legacyKey)
      return { stamp: legacy, kind: "done" }
    }
  } catch {
    // Storage unavailable (private mode / quota)
  }
  return null
}

export function saveScreenOutcome(
  sessionId: string,
  outcome: ScreenOutcomeRecord,
  local: Pick<Storage, "setItem" | "removeItem"> | null = defaultStorage("local"),
  session: Pick<Storage, "removeItem"> | null = defaultStorage("session"),
): void {
  if (!sessionId || !outcome.stamp) return
  const key = `${SCREEN_OUTCOME_PREFIX}${sessionId}`
  const legacyKey = `${SCREEN_DISMISS_PREFIX}${sessionId}`
  try {
    local?.setItem(key, `${outcome.kind}|${outcome.stamp}`)
    local?.removeItem(legacyKey)
    session?.removeItem(key)
    session?.removeItem(legacyKey)
  } catch {
    // Storage unavailable
  }
}

export function removeScreenOutcome(
  sessionId: string,
  local: Pick<Storage, "removeItem"> | null = defaultStorage("local"),
  session: Pick<Storage, "removeItem"> | null = defaultStorage("session"),
): void {
  if (!sessionId) return
  const key = `${SCREEN_OUTCOME_PREFIX}${sessionId}`
  const legacyKey = `${SCREEN_DISMISS_PREFIX}${sessionId}`
  try {
    local?.removeItem(key)
    local?.removeItem(legacyKey)
    session?.removeItem(key)
    session?.removeItem(legacyKey)
  } catch {
    // Storage unavailable
  }
}

export function previewPath(raw: string): string {
  if (!raw || raw === "/") return "/"
  if (
    raw.includes("..") ||
    raw.includes("\\") ||
    raw.includes("?") ||
    raw.includes("#")
  )
    return "/"
  if (!raw.startsWith("/")) return "/"
  return raw
}

export function previewFrameSrc(frameUrl: string, path: string): string {
  if (!frameUrl.startsWith("/api/preview/frame/")) return ""
  const base = frameUrl.endsWith("/") ? frameUrl : `${frameUrl}/`
  const rest = path.startsWith("/") ? path.slice(1) : path
  if (rest.includes("..") || rest.includes("\\")) return base
  return `${base}${rest}`
}

export function showLivePreview(input: {
  preview: boolean
  isLast: boolean
}): boolean {
  return input.preview && input.isLast
}

export function splitPreview(text: string): {
  text: string
  preview: boolean
  path: string
} {
  const found = text.match(/open-bot:\/\/preview(\/[^\s)]*)?/)
  if (!found) return { text, preview: false, path: "" }
  const stripped = text
    .replace(PREVIEW_IMAGE, "")
    .replace(PREVIEW_LINK, "")
    .replace(PREVIEW_LINE, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  PREVIEW_IMAGE.lastIndex = 0
  PREVIEW_LINK.lastIndex = 0
  PREVIEW_LINE.lastIndex = 0
  return { text: stripped, preview: true, path: previewPath(found[1] ?? "") }
}

// Council reply marker: ![council: name](open-bot://council/name) (or a bare
// link/line). Stripped from the bubble; the slug opens the council viewer.
// One reply can announce several councils (a thread can run teams in
// parallel), so every marker's slug is collected, in text order, deduped.
export function splitCouncil(text: string): {
  text: string
  council: string
  councils: string[]
} {
  const found: { slug: string; at: number }[] = []
  const collect = (pattern: RegExp, group: number) => {
    pattern.lastIndex = 0
    for (const hit of text.matchAll(pattern)) {
      const slug = (hit[group] ?? "").toLowerCase()
      if (slug) found.push({ slug, at: hit.index ?? 0 })
    }
    pattern.lastIndex = 0
  }
  collect(COUNCIL_IMAGE, 1)
  collect(COUNCIL_LINK, 1)
  collect(COUNCIL_LINE, 2)
  found.sort((a, b) => a.at - b.at)
  const slugs = [...new Set(found.map((hit) => hit.slug))]
  if (slugs.length === 0) return { text, council: "", councils: [] }
  const stripped = text
    .replace(COUNCIL_IMAGE, "")
    .replace(COUNCIL_LINK, "")
    .replace(COUNCIL_LINE, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  COUNCIL_IMAGE.lastIndex = 0
  COUNCIL_LINK.lastIndex = 0
  COUNCIL_LINE.lastIndex = 0
  return { text: stripped, council: slugs[0] ?? "", councils: slugs }
}

/** Stage fit: scale the remote screen to the frame, or native 1:1. */
export type VncFit = "scale" | "native"

export function vncFrameSrc(
  path: string,
  interactive: boolean,
  fit: VncFit = "scale",
): string {
  const query = new URLSearchParams({
    autoconnect: "1",
    resize: fit === "native" ? "off" : "scale",
    path,
    view_only: interactive ? "0" : "1",
  })
  return `/desktop/view/vnc.html?${query}`
}

export function splitScreenHandoff(text: string): {
  text: string
  handoff: boolean
} {
  const handoff =
    SCREEN_IMAGE.test(text) || SCREEN_LINK.test(text) || SCREEN_LINE.test(text)
  SCREEN_IMAGE.lastIndex = 0
  SCREEN_LINK.lastIndex = 0
  SCREEN_LINE.lastIndex = 0
  if (!handoff) return { text, handoff: false }
  const stripped = text
    .replace(SCREEN_IMAGE, "")
    .replace(SCREEN_LINK, "")
    .replace(SCREEN_LINE, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  SCREEN_IMAGE.lastIndex = 0
  SCREEN_LINK.lastIndex = 0
  SCREEN_LINE.lastIndex = 0
  return { text: stripped, handoff: true }
}

export function workspaceImagePath(raw: string): string | null {
  return workspaceMediaPath(raw, IMAGE_EXT)
}

export function workspaceVideoPath(raw: string): string | null {
  return workspaceMediaPath(raw, VIDEO_EXT)
}

export function workspaceModel3dPath(raw: string): string | null {
  return workspaceMediaPath(raw, MODEL3D_EXT)
}

function workspaceMediaPath(raw: string, ext: RegExp): string | null {
  let path = raw.trim()
  if (!path || path.includes("\0") || path.includes("\\")) return null
  if (path.startsWith("file://")) {
    try {
      const url = new URL(path)
      if (url.protocol !== "file:") return null
      path = decodeURIComponent(url.pathname)
    } catch {
      return null
    }
  } else {
    if (path.includes("?") || path.includes("#")) return null
    try {
      path = decodeURIComponent(path)
    } catch {
      return null
    }
  }
  if (!path.startsWith(WORKSPACE)) return null
  const rest = path.slice(WORKSPACE.length)
  if (!rest) return null
  const segments = rest.split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".."))
    return null
  if (!ext.test(rest)) return null
  return `${WORKSPACE}${rest}`
}

export function workspaceImageSrc(path: string): string {
  return `/api/workspace/image?path=${encodeURIComponent(path)}`
}

export function workspaceVideoSrc(path: string): string {
  return `/api/workspace/video?path=${encodeURIComponent(path)}`
}

export function workspaceModel3dSrc(path: string): string {
  return `/api/workspace/model3d?path=${encodeURIComponent(path)}`
}

const AGENT_HOME = "/home/agent/"
const IMAGE_FILE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i

// Mirrors the control plane's /api/workspace/file allowlist
// (workspace-file.ts): if it is not listed here, the endpoint will 404 it,
// so the chat leaves the reference as plain text instead of a dead link.
const FILE_EXT = new Set([
  "txt",
  "md",
  "markdown",
  "csv",
  "tsv",
  "log",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "ini",
  "conf",
  "xml",
  "html",
  "htm",
  "ts",
  "mts",
  "cts",
  "tsx",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "c",
  "h",
  "cpp",
  "cc",
  "cxx",
  "hpp",
  "cs",
  "php",
  "sh",
  "bash",
  "zsh",
  "css",
  "scss",
  "less",
  "sql",
  "swift",
  "kt",
  "lua",
  "pl",
  "vue",
  "gitignore",
  "gitattributes",
  "editorconfig",
  "pdf",
  "svg",
  "bmp",
  "ico",
  "avif",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "mp4",
  "webm",
  "mov",
  "glb",
  "stl",
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "flac",
  "zip",
  "gz",
  "tgz",
  "tar",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
  "epub",
])

function fileExtOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1)
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return base.startsWith(".") ? base.slice(1).toLowerCase() : ""
  return base.slice(dot + 1).toLowerCase()
}

function sensitiveFileBase(base: string): boolean {
  const name = base.toLowerCase()
  if (name === ".env" || name.startsWith(".env.")) return true
  if (name === "auth.json" || name.endsWith("-auth.json")) return true
  if (name === ".npmrc" || name === ".netrc" || name === ".pypirc") return true
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/.test(name)) return true
  if (/\.(pem|key|p12|pfx)$/.test(name)) return true
  return false
}

function protectedAgentPath(path: string): boolean {
  const segments = path.slice(AGENT_HOME.length).split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".."))
    return true
  if (segments.includes(".ssh") || segments.includes(".open-bot")) return true
  if (segments.includes(".openviking")) return true
  if (segments[0] === ".config" && segments[1] === "open-bot") return true
  return sensitiveFileBase(segments[segments.length - 1] ?? "")
}

/** Canonical /home/agent path for any disk spelling, or null. `explicit`
 * marks spellings that unambiguously name the desktop disk (absolute,
 * file://, ~/, ./, ../) as opposed to a bare relative href. */
function parseAgentDiskPath(
  raw: string,
  baseDir = "/home/agent/workspace",
): { path: string; explicit: boolean } | null {
  let path = raw.trim()
  if (!path || path.includes("\0") || path.includes("\\")) return null
  let explicit = true
  if (path.startsWith("file://")) {
    try {
      const url = new URL(path)
      if (url.protocol !== "file:") return null
      if (url.hostname && url.hostname !== "localhost") return null
      path = decodeURIComponent(url.pathname)
    } catch {
      return null
    }
  } else {
    // Any other scheme (https:, mailto:, open-bot:) is not a disk path.
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return null
    const cut = path.search(/[#?]/)
    if (cut >= 0) path = path.slice(0, cut)
    try {
      path = decodeURIComponent(path)
    } catch {
      return null
    }
  }
  if (path.startsWith("~/")) path = `${AGENT_HOME}${path.slice(2)}`
  // Coding-agent line suffixes: app.ts:42 / app.ts:42:5 name the file.
  path = path.replace(/:\d+(?::\d+)?$/, "")
  if (path.startsWith(AGENT_HOME)) return { path, explicit }
  if (path.startsWith("/")) return null
  // Relative spellings resolve against the agent's working directory.
  explicit =
    path.startsWith("./") ||
    path.startsWith("../") ||
    path === ".." ||
    path.startsWith("workspace/") ||
    path.startsWith("home/agent/")
  if (/\s/.test(path)) return null
  const base = path.startsWith("home/agent/")
    ? []
    : baseDir.replace(/\/+$/g, "").split("/").filter(Boolean)
  if (base.length && (base[0] !== "home" || base[1] !== "agent")) return null
  const segments = [...base]
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (segments.length <= 2) return null
      segments.pop()
      continue
    }
    segments.push(seg)
  }
  const resolved = `/${segments.join("/")}`
  if (!resolved.startsWith(AGENT_HOME)) return null
  return { path: resolved, explicit }
}

/**
 * A viewable desktop file an agent referenced, in any spelling it emits:
 * /home/agent/…, file://…, ~/…, path:line, #L10 fragments, and relative
 * paths from its /home/agent/workspace working directory. Bare relative
 * hrefs need a file extension (and never .html, the conventional relative
 * web link) so ordinary markdown links are not hijacked onto the disk.
 */
export function agentFilePath(raw: string, baseDir?: string): string | null {
  const parsed = parseAgentDiskPath(raw, baseDir)
  if (!parsed) return null
  const { path } = parsed
  if (protectedAgentPath(path)) return null
  const ext = fileExtOf(path)
  if (!parsed.explicit && (!ext || ext === "html" || ext === "htm")) return null
  if (ext && !FILE_EXT.has(ext)) return null
  return path
}

export function workspaceFileSrc(path: string): string {
  return `/api/workspace/file?path=${encodeURIComponent(path)}`
}

/** Disk link targets an <img>/<video>/3D renderer can actually show. */
function mediaFileSrc(path: string): string | null {
  const image = workspaceImagePath(path)
  if (image) return workspaceImageSrc(image)
  const video = workspaceVideoPath(path)
  if (video) return workspaceVideoSrc(video)
  const model = workspaceModel3dPath(path)
  if (model) return workspaceModel3dSrc(model)
  return null
}

/** Viewable URL for a markdown link to a desktop file, or null when the
 * href is not a disk reference. Workspace media keeps its specialized
 * magic-checked endpoints; everything else goes to the generic file one. */
export function chatLinkUrl(url: string, baseDir?: string): string | null {
  const path = agentFilePath(url, baseDir)
  if (!path) return null
  return mediaFileSrc(path) ?? workspaceFileSrc(path)
}

const BARE_DISK_PATH =
  /(?:file:\/\/(?:localhost)?)?\/home\/agent\/[^\s<>"'`)\]}]+|~\/[^\s<>"'`)\]}]+/g

/** Bare desktop paths mentioned in prose, for linkification. Trailing
 * sentence punctuation is trimmed and every hit is re-validated, so an
 * escaping or secret path never becomes a link. */
export function findAgentFilePaths(
  text: string,
): { start: number; end: number; path: string }[] {
  const out: { start: number; end: number; path: string }[] = []
  BARE_DISK_PATH.lastIndex = 0
  for (const hit of text.matchAll(BARE_DISK_PATH)) {
    const start = hit.index ?? 0
    let token = hit[0]
    while (token && /[.,;:!?]$/.test(token)) token = token.slice(0, -1)
    if (!token) continue
    const path = agentFilePath(token)
    if (!path) continue
    out.push({ start, end: start + token.length, path })
  }
  BARE_DISK_PATH.lastIndex = 0
  return out
}

/** Pins message media to immutable snapshot URLs, keyed `${messageId}\n${path}`. */
export type MediaMap = ReadonlyMap<string, string>

export function mediaKey(messageId: string, path: string): string {
  return `${messageId}\n${path}`
}

export function pinMediaUrls(
  text: string,
  messageId: string,
  media: MediaMap | undefined,
): string {
  if (!media || media.size === 0 || !messageId) return text
  return text.replace(/\]\((<[^>\n]+>|[^)\s]+)\)/g, (whole, target: string) => {
    const bare =
      target.startsWith("<") && target.endsWith(">")
        ? target.slice(1, -1)
        : target
    const pinned = media.get(mediaKey(messageId, bare))
    return pinned ? `](${pinned})` : whole
  })
}

export function chatImageUrl(url: string, baseDir?: string): string {
  const trimmedUrl = url.trim()
  if (trimmedUrl.startsWith("/api/workspace/")) return trimmedUrl
  const local = workspaceImagePath(url)
  if (local) return workspaceImageSrc(local)
  const video = workspaceVideoPath(url)
  if (video) return workspaceVideoSrc(video)
  const model = workspaceModel3dPath(url)
  if (model) return workspaceModel3dSrc(model)
  // Media outside ~/workspace, svg/bmp/… images, and files embedded with
  // image syntax by mistake still resolve through the generic file
  // endpoint; the img renderer turns a non-media target into a link.
  const file = agentFilePath(url, baseDir)
  if (file) return workspaceFileSrc(file)
  if (/^https:\/\//i.test(trimmedUrl)) return trimmedUrl
  return ""
}

export function chatLinkOpensExternally(href: string | undefined): boolean {
  if (!href) return false
  if (/^(https?:)?\/\//i.test(href)) return true
  // Served desktop files open beside the thread, never instead of it.
  return (
    href.startsWith("/api/workspace/") || href.startsWith("/api/media/items/")
  )
}

function markdownTarget(path: string): string {
  return /[\s()]/.test(path) ? `<${path}>` : path
}

export function embedWorkspaceImages(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim()
      const bare = trimmed.replace(/^`|`$/g, "")
      // The whole line (optionally backticked) must be the path; agent
      // spellings like file://… and ~/… canonicalize to `path` first. A
      // bare relative filename stays text — it may just be prose.
      if (!parseAgentDiskPath(bare)?.explicit) return line
      const path = agentFilePath(bare)
      if (!path) return line
      const name = path.slice(path.lastIndexOf("/") + 1)
      if (
        IMAGE_FILE_EXT.test(path) ||
        VIDEO_EXT.test(path) ||
        MODEL3D_EXT.test(path)
      )
        return `![${name}](${markdownTarget(path)})`
      return `[${name}](${markdownTarget(path)})`
    })
    .join("\n")
}

export function visibleImages(
  message: ChatMessage,
  media?: MediaMap,
): string[] {
  if (isCompaction(message)) return []
  const messageId = typeof message.info?.id === "string" ? message.info.id : ""
  const out: string[] = []
  for (const part of message.parts ?? []) {
    if (part.synthetic || part.ignored || part.type !== "file" || !part.url)
      continue
    const data = safeDataImage(part.url, part.mime)
    if (data) {
      out.push(data)
      continue
    }
    const path = workspaceImagePath(part.url)
    if (path) {
      out.push(media?.get(mediaKey(messageId, path)) ?? workspaceImageSrc(path))
      continue
    }
    const file = agentFilePath(part.url)
    if (file && IMAGE_FILE_EXT.test(file)) out.push(workspaceFileSrc(file))
  }
  return out
}

function safeDataImage(url: string, mime?: string): string | null {
  const compact = url.trim().replace(/\s/g, "")
  const match = DATA_IMAGE.exec(compact)
  if (!match || !mime) return null
  if (`image/${match[1]?.toLowerCase()}` !== mime.toLowerCase()) return null
  return compact
}

export function visibleMessages(
  messages: ChatMessage[],
  media?: MediaMap,
  lang: ChatLanguage = "fr",
): VisibleMessage[] {
  const out: VisibleMessage[] = []
  for (const message of messages) {
    const messageId =
      typeof message.info?.id === "string" ? message.info.id : ""
    const raw = messageText(message)
    const reply = answerReplyText(raw, lang)
    const pinned = reply ?? pinMediaUrls(
      embedWorkspaceImages(raw),
      messageId,
      media,
    )
    // Assistant-only markers (`open-bot://screen|preview|council`): user
    // prompts and server-pushed wakes that quote a worker's `Last reply:`
    // must never hijack `lastHandoff`, `lastPreview`, or `markerNames`.
    // `[cron-result:...]` rows land with `role: "user"` and are promoted
    // to assistant bubbles in `mergeVisible`, so they keep marker parsing.
    const isUser =
      message.info?.role === "user" && cronResultBody(pinned) === null
    const parsed = isUser
      ? { text: pinned, handoff: false }
      : splitScreenHandoff(pinned)
    const preview = isUser
      ? { text: parsed.text, preview: false, path: "" }
      : splitPreview(parsed.text)
    const council = isUser
      ? { text: preview.text, council: "", councils: [] }
      : splitCouncil(preview.text)
    const images = visibleImages(message, media)
    if (
      !council.text.trim() &&
      images.length === 0 &&
      !parsed.handoff &&
      !preview.preview &&
      !council.council
    )
      continue
    out.push({
      ...message,
      ...(reply !== null ? { dashboardReply: true as const } : {}),
      speechSources: [{
        id: messageId, role: message.info?.role,
        completed: message.info?.error ? undefined : message.info?.time?.completed,
        text: council.text,
      }],
      text: council.text,
      images,
      handoff: parsed.handoff,
      handoffMessageId: parsed.handoff ? messageId : "",
      preview: preview.preview,
      previewPath: preview.path,
      council: council.council,
      councils: council.councils,
      sentAt: messageSentAt(message),
      lastMessageId: messageId,
    })
  }
  return guardKeyHandoffs(out, messages)
}

// A key approval turn cannot request a screen, even while the card is live.
// Cancellation may have no wake. Keep this independent of the latest card,
// stored screen outcomes and the user's actual hold on the desktop.
function guardKeyHandoffs(visible: VisibleMessage[], messages: ChatMessage[]) {
  let approvals: Set<string> | undefined
  for (const [index, message] of visible.entries()) {
    if (!message.handoff || message.info?.role !== "assistant") continue
    const parent = message.info.parentID
    if (!parent) continue
    if (message.keyApprovalParent !== parent) {
      approvals ??= keyApprovalIds(messages)
      if (!approvals.has(parent)) continue
    }
    // Replace the instruction, including read-aloud text, without changing
    // the raw message or the context-independent streaming cache.
    visible[index] = {
      ...message,
      keyHandoffBlocked: true,
      rendererExcluded: true,
      text: "",
      images: [],
      speechSources: [],
      preview: false,
      previewPath: "",
      council: "",
      councils: [],
      handoff: false,
      handoffMessageId: "",
    }
  }
  return visible
}

export function cronResultBody(text: string): string | null {
  if (!text.startsWith("[cron-result:")) return null
  const split = text.indexOf("\n")
  return (split === -1 ? "" : text.slice(split)).trim()
}

export type PluginCardBlock = {
  plugin: string
  type: string
  data: Record<string, unknown>
}

export type TextSegment =
  | { kind: "text"; text: string }
  | { kind: "plugin-card"; block: PluginCardBlock }

const PLUGIN_CARD_FENCE =
  /```plugin-card[ \t]*:?[ \t]*([\w-]*)[ \t]*\r?\n([\s\S]*?)```/g

/** Parses ```plugin-card fenced blocks the agent emits into chat replies. */
export function splitPluginCards(text: string): TextSegment[] {
  const out: TextSegment[] = []
  let cursor = 0
  PLUGIN_CARD_FENCE.lastIndex = 0
  for (const match of text.matchAll(PLUGIN_CARD_FENCE)) {
    const start = match.index ?? 0
    if (start > cursor) {
      out.push({ kind: "text", text: text.slice(cursor, start) })
    }
    let parsed: unknown = null
    try {
      parsed = JSON.parse(match[2] ?? "")
    } catch {
      parsed = null
    }
    const record =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    const data =
      record.data &&
      typeof record.data === "object" &&
      !Array.isArray(record.data)
        ? (record.data as Record<string, unknown>)
        : {}
    out.push({
      kind: "plugin-card",
      block: {
        plugin:
          typeof record.plugin === "string" ? record.plugin : (match[1] ?? ""),
        type: typeof record.type === "string" ? record.type : "",
        data,
      },
    })
    cursor = start + match[0].length
  }
  if (cursor < text.length) {
    out.push({ kind: "text", text: text.slice(cursor) })
  }
  return out.length > 0 ? out : [{ kind: "text", text }]
}

const BUBBLE_GAP_MS = 5 * 60_000

function messageSentAt(message: ChatMessage): number | null {
  const created = message.info?.time?.created
  return typeof created === "number" && Number.isFinite(created)
    ? created
    : null
}

function sameBurst(prevAt: number | null, nextAt: number | null): boolean {
  if (prevAt == null || nextAt == null) return true
  return nextAt - prevAt < BUBBLE_GAP_MS
}

export function userMessageCount(messages: ChatMessage[]): number {
  return messages.reduce(
    (count, message) => (message.info?.role === "user" ? count + 1 : count),
    0,
  )
}

const NETWORK_ERROR =
  /cannot connect|unable to connect|socket connection|typo in the url|econn\w*|etimedout|fetch failed|network error/i

export type TurnError = {
  messageId: string
  detail: string
  retryable: boolean
}

/**
 * Detects a dead turn: the last message is an assistant reply that ended with
 * an error instead of completing (provider outage, aborted stream, storage
 * failure). Aborted-by-user turns are not turn errors.
 * Auto-retry is only for connection drops. SDK `isRetryable` is not enough:
 * quota and spend rejections (HTTP 429) are marked retryable and must be shown.
 */
export function turnError(messages: ChatMessage[]): TurnError | null {
  const last = messages[messages.length - 1]
  const info = last?.info
  if (!info || info.role !== "assistant" || info.summary === true) return null
  const error = info.error
  if (!error || typeof error !== "object") return null
  const name = typeof error.name === "string" ? error.name : ""
  const raw =
    typeof error.data?.message === "string" && error.data.message
      ? error.data.message
      : name
  if (!raw) return null
  if (/abort/i.test(name) || /abort/i.test(raw)) return null
  return {
    messageId: typeof info.id === "string" ? info.id : "",
    detail: raw.length > 160 ? `${raw.slice(0, 159)}…` : raw,
    retryable: NETWORK_ERROR.test(raw),
  }
}

export function receiptMatches(
  message: ChatMessage,
  receipt: SendReceipt,
): boolean {
  const got = visibleText(message).trim()
  const want = receipt.text.trim()
  const files = receipt.files ?? []
  if (files.length === 0) return got === want
  if (!got.includes("Joined file:")) return false
  if (!want) return true
  return got.startsWith(want)
}

function pendingParts(text: string, files: string[]): ChatPart[] {
  const joined = [text.trim(), ...files.map((name) => `Joined file: ${name}`)]
    .filter(Boolean)
    .join("\n\n")
  if (!joined) return []
  return [{ type: "text", text: joined }]
}

function receiptBubbleIndex(
  messages: ChatMessage[],
  shown: VisibleMessage[],
  receipt: SendReceipt,
  // User messages that exist before a lazily loaded window: baselines are
  // absolute counts, so the walk starts from the skipped count and
  // prepending older pages never shifts a receipt onto the wrong bubble.
  userOffset = 0,
  consumed?: Set<number>,
): number | null {
  let seen = userOffset
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!
    if (message.info?.role !== "user") continue
    const userIndex = seen++
    if (userIndex < receipt.baseline) continue
    if (consumed?.has(i)) continue
    if (!receiptMatches(message, receipt)) continue
    const index = shown.findIndex(
      (bubble) => bubble.info === message.info && bubble.parts === message.parts,
    )
    if (index === -1) continue
    consumed?.add(i)
    return index
  }
  return null
}

export function transcriptBubbles(
  messages: ChatMessage[],
  receipts: SendReceipt[],
  media?: MediaMap,
  userOffset = 0,
): TranscriptEntry[] {
  return withReceipts(messages, threadBubbles(messages, media), receipts, userOffset)
}

// Per pane, keep one immutable prefix. A visible user bubble is a hard
// burst boundary; hidden prompts and cron results are not. Always rebuild
// the open turn so a new assistant part can merge with its predecessor.
export function createStreamingTranscript(lang: ChatLanguage = "fr") {
  let prefix: ChatMessage[] = []
  let bubbles: VisibleMessage[] = []
  let manifest: MediaMap | undefined
  const entries = new WeakMap<VisibleMessage, TranscriptEntry>()
  let parsed = new WeakMap<ChatMessage, VisibleMessage | null>()
  return (messages: ChatMessage[], receipts: SendReceipt[], media?: MediaMap, userOffset = 0) => {
    if (media !== manifest) parsed = new WeakMap()
    if (media !== manifest || prefix.some((item, i) => messages[i] !== item)) {
      prefix = []
      bubbles = []
      manifest = media
    }
    // Long tool-only turns may fill a whole page without a user boundary.
    // Cache the unmerged projection; merging always works on fresh copies.
    const visible: VisibleMessage[] = []
    for (let i = prefix.length; i < messages.length; i++) {
      const message = messages[i]!
      let item = parsed.get(message)
      if (item === undefined) {
        item = visibleMessages([message], media, lang)[0] ?? null
        parsed.set(message, item)
      }
      if (item) visible.push(item)
    }
    // Re-evaluate with the full window when the parent arrives on prepend.
    const tail = mergeVisible(guardKeyHandoffs(visible, messages))
    const shown = bubbles.concat(tail)
    for (let i = shown.length - 1; i >= bubbles.length; i--) {
      const boundary = shown[i]
      if (boundary?.info?.role !== "user") continue
      for (let index = messages.length - 1; index >= prefix.length; index--) {
        const item = messages[index]
        if (item?.info !== boundary.info || item.parts !== boundary.parts) continue
        prefix = messages.slice(0, index + 1)
        bubbles = shown.slice(0, i + 1)
        break
      }
      break
    }
    return withReceipts(messages, shown, receipts, userOffset, entries)
  }
}

function withReceipts(
  messages: ChatMessage[],
  shown: VisibleMessage[],
  receipts: SendReceipt[],
  userOffset: number,
  entries?: WeakMap<VisibleMessage, TranscriptEntry>,
): TranscriptEntry[] {
  const marks = new Map<number, SendStatus>()
  const pending: SendReceipt[] = []
  const consumed = new Set<number>()
  for (const receipt of receipts) {
    const index = receiptBubbleIndex(
      messages,
      shown,
      receipt,
      userOffset,
      consumed,
    )
    if (index != null) {
      marks.set(index, receipt.status === "failed" ? "sent" : receipt.status)
      continue
    }
    if (
      receipt.status === "sent" &&
      ((messages.length === 0 && receipt.baseline > 0) ||
        (messages.length > 0 && userOffset > receipt.baseline))
    ) {
      continue
    }
    pending.push(receipt)
  }
  const out: TranscriptEntry[] = shown.map((message, index) => {
    const mark = marks.get(index) ?? null
    const cached = entries?.get(message)
    if (cached && cached.mark === mark) return cached
    const entry = { message, mark, pendingId: null }
    entries?.set(message, entry)
    return entry
  })
  for (const receipt of pending) {
    const [bubble] = threadBubbles([
      {
        info: { role: "user", time: { created: receipt.sentAt } },
        parts: pendingParts(receipt.text, receipt.files ?? []),
      },
    ])
    if (!bubble) continue
    out.push({
      message: bubble,
      mark: receipt.status,
      pendingId: receipt.id,
    })
  }
  // Queued messages are no longer transcript bubbles: the persisted
  // waiting list renders in its own dock above the composer (T3-style),
  // so the transcript only ever shows messages that were actually sent.
  return out
}

export function threadBubbles(
  messages: ChatMessage[],
  media?: MediaMap,
): VisibleMessage[] {
  return mergeVisible(visibleMessages(messages, media))
}

function mergeVisible(visible: VisibleMessage[]): VisibleMessage[] {
  const out: VisibleMessage[] = []
  const burstAt = new Map<VisibleMessage, number | null>()
  for (const message of visible) {
    const result = cronResultBody(message.text)
    if (result !== null) {
      const bubble: VisibleMessage = {
        ...message,
        info: { ...message.info, role: "assistant" },
        rendererExcluded: true,
        text: result,
        images: [...message.images],
        preview: message.preview,
        previewPath: message.previewPath,
      }
      burstAt.set(bubble, bubble.sentAt)
      out.push(bubble)
      continue
    }
    const role = message.info?.role ?? "message"
    const prev = out[out.length - 1]
    const prevRole = prev?.info?.role ?? "message"
    if (
      prev &&
      !message.keyHandoffBlocked &&
      !prev.keyHandoffBlocked &&
      role !== "user" &&
      prevRole !== "user" &&
      sameBurst(burstAt.get(prev) ?? null, message.sentAt)
    ) {
      if (message.text.trim()) {
        prev.text = prev.text.trim()
          ? `${prev.text}\n\n${message.text}`
          : message.text
      }
      prev.images = [...prev.images, ...message.images]
      prev.handoff = prev.handoff || message.handoff
      if (message.handoff && message.handoffMessageId) {
        prev.handoffMessageId = message.handoffMessageId
      }
      prev.preview = prev.preview || message.preview
      prev.council = prev.council || message.council
      prev.councils = [...new Set([...prev.councils, ...message.councils])]
      if (role !== "assistant") prev.rendererExcluded = true
      prev.speechSources?.push(...(message.speechSources ?? []))
      prev.lastMessageId = message.lastMessageId
      if (message.previewPath) prev.previewPath = message.previewPath
      if (prev.sentAt == null && message.sentAt != null)
        prev.sentAt = message.sentAt
      if (message.sentAt != null) burstAt.set(prev, message.sentAt)
      continue
    }
    const bubble: VisibleMessage = {
      ...message,
      speechSources: message.speechSources?.slice(),
      text: message.text,
      images: [...message.images],
      handoff: message.handoff,
      preview: message.preview,
      previewPath: message.previewPath,
      councils: [...message.councils],
    }
    burstAt.set(bubble, bubble.sentAt)
    out.push(bubble)
  }
  return out
}

export const STALE_TURN_MS = 15_000

export function isPendingTurn(
  pendingSentAt: number | null | undefined,
  now = Date.now(),
): boolean {
  return pendingSentAt != null && now - pendingSentAt < STALE_TURN_MS
}

export function modelActivity(input: {
  phase: "starting" | "running" | "sleeping"
  sending: boolean
  status?: { type?: string }
  messages: ChatMessage[]
  /** Timestamp of the newest unmatched `"sent"` local receipt on this thread,
   *  bridging the brief gap between `prompt_async` acceptance (`sending` →
   *  false) and the first `session.status: busy` / message event. */
  pendingSentAt?: number | null
  now?: number
}): ModelActivity | null {
  if (input.phase === "starting") return "initialize"
  if (input.phase !== "running") return null
  if (input.sending) return "working"
  const status = input.status?.type
  if (status && status !== "idle") return "working"
  const now = input.now ?? Date.now()
  if (isPendingTurn(input.pendingSentAt, now)) {
    return "working"
  }
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const info = input.messages[i]?.info
    if (info?.summary === true) continue
    if (info?.role === "user") {
      // An accepted request with no assistant reply yet is still in
      // flight: the session status can lag the send (or miss it), and the
      // previous turn's completed reply says nothing about this one.
      const created = info.time?.created
      if (created != null && now - created < STALE_TURN_MS) {
        return "working"
      }
      break
    }
    if (info?.role !== "assistant") continue
    const created = info.time?.created
    if (
      info.time &&
      info.time.completed == null &&
      created != null &&
      now - created < STALE_TURN_MS
    ) {
      return "working"
    }
    break
  }
  return "done"
}

export function samePayload(prev: string, next: unknown): boolean {
  return prev === JSON.stringify(next)
}

export type StreamEvent = { type?: string; properties?: unknown }

/** True when an opencode stream event carries data for the given session. */
export function eventTouchesSession(
  event: StreamEvent,
  sessionId: string,
): boolean {
  if (!sessionId) return false
  const props = event.properties
  if (!props || typeof props !== "object") return false
  const record = props as {
    sessionID?: unknown
    info?: { id?: unknown; sessionID?: unknown }
    part?: { sessionID?: unknown }
  }
  return [
    record.sessionID,
    record.info?.id,
    record.info?.sessionID,
    record.part?.sessionID,
  ].some((id) => typeof id === "string" && id === sessionId)
}

function upsertMessageInfo(
  messages: ChatMessage[],
  info: NonNullable<ChatMessage["info"]>,
): ChatMessage[] | null {
  if (typeof info.id !== "string" || !info.id) return null
  const index = messages.findIndex((message) => message.info?.id === info.id)
  if (index === -1) return [...messages, { info }]
  if (messages[index].info === info) return messages
  const next = messages.slice()
  next[index] = { ...messages[index], info }
  return next
}

function upsertMessagePart(
  messages: ChatMessage[],
  part: ChatPart,
): ChatMessage[] | null {
  const partId = part.id
  const messageId = part.messageID
  if (!partId || !messageId) return null
  const index = messages.findIndex((message) => message.info?.id === messageId)
  if (index === -1) return null
  const target = messages[index]
  const parts = target.parts ?? []
  if (part.type === "harness-steps" && part.incremental) {
    const prior = parts.find((row) => row.id === partId)
    const steps = new Map(prior?.steps?.map((step) => [step.id, step]))
    for (const step of part.steps ?? []) steps.set(step.id, step)
    part = { ...part, incremental: undefined, steps: [...steps.values()] }
  }
  const nextParts = parts.some((row) => row.id === partId)
    ? parts.map((row) => (row.id === partId ? part : row))
    : [...parts, part]
  const next = messages.slice()
  next[index] = { ...target, parts: nextParts }
  return next
}

/**
 * Apply one opencode stream event (message.updated / message.part.updated)
 * to a message list. Returns a new array when the delta applied, the same
 * array when it was a no-op, or null when the event cannot be applied
 * confidently and the caller should refetch the whole list.
 */
export function applyMessageDelta(
  messages: ChatMessage[],
  event: StreamEvent,
): ChatMessage[] | null {
  const props = event.properties
  if (!props || typeof props !== "object") return null
  const record = props as { info?: unknown; part?: unknown }
  if (event.type === "message.part.removed") {
    const { messageID, partID } = props as { messageID?: string; partID?: string }
    if (!messageID || !partID) return null
    const index = messages.findIndex((message) => message.info?.id === messageID)
    if (index === -1) return messages
    const target = messages[index]!
    const parts = target.parts
    if (!parts || !parts.some((part) => part.id === partID)) return messages
    const next = messages.slice()
    next[index] = { ...target, parts: parts.filter((part) => part.id !== partID) }
    return next
  }
  if (record.info && typeof record.info === "object")
    return upsertMessageInfo(
      messages,
      record.info as NonNullable<ChatMessage["info"]>,
    )
  if (record.part && typeof record.part === "object")
    return upsertMessagePart(messages, record.part as ChatPart)
  return null
}
