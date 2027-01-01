import {
  type AgentQuestion,
  type CronJob,
  type CronNotice,
  type CronRunKind,
  type Db,
  type Desktop,
  DEFAULT_AGENT_STEP_CAP,
} from "@open-bot/db"
import {
  ASK_GUIDE,
  ASK_MARKER,
  answerMarker,
  continuation,
  parseQuestion,
  questionRecord,
} from "./agent-questions"
import { readBoundedText } from "./body-limit"
import { CRON_FINAL_REPLY } from "./cli-bridge/providers"
import { wakeDesktop } from "./desktop-wake"
import { noteCronRunSession } from "./ui-control"
import {
  buildGuardQuestionSpec,
  buildInconclusiveGuardSpec,
  cleanupActiveGuardReviews,
  executeStructuredGuardDecision,
  fallbackGuardProposal,
  fetchNextGuardIssue,
  GUARD_REVIEW_SYSTEM,
  GUARD_REVIEW_TIMEOUT_MS,
  type GuardAnswerOutcome,
  type GuardSessionOps,
  guardReviewPrompt,
  guardSlug,
  parseGuardReview,
  queueGuardDecision,
  resolveGuardDecision,
  resolveLocalGuardCheckout,
} from "./plugin-guard"
import {
  discardReviewView,
  materializeReviewView,
  nativeReviewModel,
  reviewPermissions,
  verifyReadOnlyTranscript,
} from "./plugin-council"
import { desktopPhase, endpoint, opencodeScript, startDesktop } from "./docker"
import { applyThinkingEffort } from "./effort"
import type { EventHub } from "./events"
import { resolveDesktopProviders } from "./key-vault"
import {
  applyPersonaScope,
  personaScope,
  personaSystemLine,
  resolvePersona,
  type ScopeRule,
} from "./personas"
import {
  provisionScreenPrompt,
  stopThreadScreen,
} from "./screens"
import { parseSessionStatusMap } from "./session-state"
import { resolveUserSharedProjectMounts } from "./shared-projects"
import {
  DEFERRED_POST_MESSAGE_LIMIT,
  deferredPostFailure,
  fireDeferredPost,
} from "./thread-post"
import { resolveDesktopSharedVikingMode } from "./viking-shared"

const MINUTE_MS = 60_000
const SWEEP_MS = 30_000
const SEARCH_LIMIT_MS = 4 * 366 * 24 * 60 * 60 * 1000
const PUBLISH_TIMEOUT_MS = 20 * 60 * 1000
const PUBLISH_GRACE_MS = 8_000
const PUBLISH_IDLE_MS = 20_000
const SUMMARY_LIMIT = 8_000
const SCRIPT_TIMEOUT_MS = 120_000
const SCRIPT_OUTPUT_LIMIT = 12_000
const SCRIPT_STORE_LIMIT = 16_000
const MESSAGE_LIMIT = 4_000

const PUBLISH_LINE =
  "Do this work in this temporary session. End with what you did and what you found. Do not create another thread. This session is deleted after the result is copied to the job's thread."

export const CRON_RUN_TITLE = "cron-run:"

export function cronResultMessage(name: string, summary: string): string {
  return `[cron-result: ${name}]\n\n${summary}`
}

type CronFields = {
  minute: Set<number>
  hour: Set<number>
  dom: Set<number>
  month: Set<number>
  dow: Set<number>
  domStar: boolean
  dowStar: boolean
}

function parseField(
  field: string,
  min: number,
  max: number,
  name: string,
): Set<number> {
  const values = new Set<number>()
  for (const part of field.split(",")) {
    if (part === "") throw new Error(`empty item in ${name} field`)
    const slash = part.indexOf("/")
    const range = slash === -1 ? part : part.slice(0, slash)
    const stepText = slash === -1 ? undefined : part.slice(slash + 1)
    const step = stepText === undefined ? 1 : Number.parseInt(stepText, 10)
    if (
      stepText !== undefined &&
      (!Number.isInteger(step) || String(step) !== stepText || step < 1)
    ) {
      throw new Error(`invalid step in ${name} field`)
    }
    let lo = min
    let hi = max
    if (range !== "*" && range !== "") {
      const dash = range.indexOf("-")
      const loText = dash === -1 ? range : range.slice(0, dash)
      const hiText = dash === -1 ? undefined : range.slice(dash + 1)
      lo = Number.parseInt(loText, 10)
      if (!Number.isInteger(lo) || String(lo) !== loText)
        throw new Error(`invalid value in ${name} field`)
      if (hiText === undefined) {
        hi = slash === -1 ? lo : max
      } else {
        hi = Number.parseInt(hiText, 10)
        if (!Number.isInteger(hi) || String(hi) !== hiText)
          throw new Error(`invalid value in ${name} field`)
      }
    }
    if (lo < min || hi > max || lo > hi)
      throw new Error(`${name} field out of range (${min}-${max})`)
    for (let value = lo; value <= hi; value += step) values.add(value)
  }
  return values
}

/** Parse a 5-field cron expression (minute hour dom month dow, UTC). */
export function parseCron(expr: string): CronFields {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5)
    throw new Error("cron expression must have exactly 5 fields")
  const dow = parseField(fields[4] ?? "", 0, 7, "day-of-week")
  if (dow.has(7)) {
    dow.delete(7)
    dow.add(0)
  }
  return {
    minute: parseField(fields[0] ?? "", 0, 59, "minute"),
    hour: parseField(fields[1] ?? "", 0, 23, "hour"),
    dom: parseField(fields[2] ?? "", 1, 31, "day-of-month"),
    month: parseField(fields[3] ?? "", 1, 12, "month"),
    dow,
    domStar: (fields[2] ?? "") === "*",
    dowStar: (fields[4] ?? "") === "*",
  }
}

/** Next matching minute strictly after afterMs, or null within ~4 years. */
export function nextCronTime(expr: string, afterMs: number): number | null {
  let fields: CronFields
  try {
    fields = parseCron(expr)
  } catch {
    return null
  }
  const limit = afterMs + SEARCH_LIMIT_MS
  let t = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  while (t <= limit) {
    const d = new Date(t)
    if (!fields.month.has(d.getUTCMonth() + 1)) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
      continue
    }
    const domOk = fields.domStar || fields.dom.has(d.getUTCDate())
    const dowOk = fields.dowStar || fields.dow.has(d.getUTCDay())
    const dayOk =
      fields.domStar && fields.dowStar
        ? true
        : fields.domStar
          ? dowOk
          : fields.dowStar
            ? domOk
            : domOk || dowOk
    if (!dayOk) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
      continue
    }
    if (!fields.hour.has(d.getUTCHours())) {
      t = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        d.getUTCHours() + 1,
      )
      continue
    }
    if (!fields.minute.has(d.getUTCMinutes())) {
      t += MINUTE_MS
      continue
    }
    return t
  }
  return null
}

/** When the job should run next, or null when it never runs again. */
export function nextRunMs(job: CronJob, fromMs = Date.now()): number | null {
  if (job.kind === "every") {
    if (!job.everySeconds || job.everySeconds < 1) return null
    return fromMs + job.everySeconds * 1000
  }
  if (job.kind === "cron")
    return job.cronExpr ? nextCronTime(job.cronExpr, fromMs) : null
  return job.atMs
}

export function cronPrompt(
  job: Pick<CronJob, "name" | "message"> & {
    scriptOutput?: string
    scriptExit?: number | null
  },
): string {
  const script =
    job.scriptOutput === undefined
      ? ""
      : `\n\nScript output (exit ${job.scriptExit ?? "unknown"}):\n${job.scriptOutput}`
  return `[cron: ${job.name}]\n${job.message}${script}\n\n${PUBLISH_LINE}${GUARD_JOB_RE.test(job.name) ? "" : `\n${ASK_GUIDE}`}`
}

export function parseRunKind(value: unknown): CronRunKind | null {
  if (
    value === "prompt" ||
    value === "script" ||
    value === "both" ||
    value === "auto" ||
    // Accepted so a stored post row round-trips; the cron routes refuse to
    // create or become one (cronRunKindGuard below) — only `ob-thread post
    // --at` mints it, with the target session it needs.
    value === "post"
  )
    return value
  return null
}

/**
 * `post` is not a cron-route run kind (#285). The create route cannot mint
 * one — it has no target session to deliver into — and an edit cannot turn
 * a post into a recurring schedule, where every fire would re-post the same
 * message into the member, or an ordinary job into a post. Returns the
 * refusal, or null when the request is fine.
 */
export function cronRunKindGuard(
  job: CronJob | null,
  body: Record<string, unknown>,
): string | null {
  const requested =
    body.runKind === undefined ? null : parseRunKind(body.runKind)
  if (requested === "post" && job?.runKind !== "post")
    return "runKind post is created by `ob-thread post ID --at TIME`, not by the cron routes"
  if (job?.runKind === "post") {
    if (requested && requested !== "post")
      return "a deferred post keeps runKind post"
    if (body.kind !== undefined && body.kind !== "at")
      return "a deferred post is a one-shot (kind at); it cannot recur"
  }
  return null
}

export function normalizeCronRun(input: {
  runKind: CronRunKind
  message: string
  script: string | null
}): { message: string; script: string | null } | { error: string } {
  // A post's text was accepted by the post route, whose limit is wider.
  const limit =
    input.runKind === "post" ? DEFERRED_POST_MESSAGE_LIMIT : MESSAGE_LIMIT
  const message = input.message.trim().slice(0, limit)
  const scriptRaw = input.script?.trim() ?? ""
  if (scriptRaw.length > SCRIPT_STORE_LIMIT)
    return { error: "script is too long" }
  const script = scriptRaw || null
  if (input.runKind !== "script" && !message)
    return { error: "message is required" }
  // A post is a prompt like any other from the validation's side.
  if (input.runKind !== "prompt" && input.runKind !== "post" && !script)
    return { error: "script is required" }
  return { message, script }
}

export function joinScriptOutput(stdout: string, stderr: string): string {
  const out = stdout.replace(/\s+$/, "")
  const err = stderr.replace(/\s+$/, "")
  if (out && err) return `${out}\n${err}`
  return out || err
}

export function clipScriptOutput(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  if (normalized.length <= SCRIPT_OUTPUT_LIMIT) return normalized
  return `${normalized.slice(0, SCRIPT_OUTPUT_LIMIT - 1)}…`
}

/** Lines starting with this marker summon the agent for auto jobs. */
export const CRON_AGENT_MARKER = "[cron-agent]"

/**
 * Whether an auto job's script output summons the agent (a line starting
 * with the marker), and the output left once the marker lines are stripped.
 */
export function autoRunDecision(output: string): {
  agent: boolean
  output: string
} {
  const lines = output.split("\n")
  const kept = lines.filter(
    (line) => !line.trimStart().startsWith(CRON_AGENT_MARKER),
  )
  if (kept.length === lines.length) return { agent: false, output: "" }
  return { agent: true, output: kept.join("\n").trim() }
}

const EXEC_FAILURE =
  /Error response from daemon|No such container|Cannot connect to the Docker daemon|executable file not found|unable to start container|is not running/i

export type ScriptRun = {
  started: boolean
  code: number | null
  timedOut: boolean
  output: string
  error: string | null
}

export function interpretScriptRun(input: {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError: string | null
}): ScriptRun {
  const output = joinScriptOutput(input.stdout, input.stderr)
  if (input.timedOut) {
    return {
      started: true,
      code: input.code,
      timedOut: true,
      output,
      error: "script timed out",
    }
  }
  if (input.spawnError) {
    return {
      started: false,
      code: input.code,
      timedOut: input.timedOut,
      output,
      error: input.spawnError,
    }
  }
  if (!input.timedOut && input.code !== 0 && EXEC_FAILURE.test(input.stderr)) {
    return {
      started: false,
      code: input.code,
      timedOut: false,
      output,
      error: input.stderr.trim() || "script failed to start",
    }
  }
  return {
    started: true,
    code: input.code,
    timedOut: input.timedOut,
    output,
    error: input.timedOut ? "script timed out" : null,
  }
}

export function scriptBlocksAgent(ran: ScriptRun): string | null {
  if (!ran.started) return ran.error ?? "script failed to start"
  if (ran.timedOut) return "script timed out"
  if (ran.code == null) return "script failed"
  return null
}

export function scriptJobError(ran: ScriptRun): string | null {
  const blocked = scriptBlocksAgent(ran)
  if (blocked) return blocked
  if (ran.code !== 0) return `script exited ${ran.code}`
  return null
}

export function scriptThreadText(ran: ScriptRun): string {
  const body = clipScriptOutput(ran.output)
  if (!ran.started) {
    const detail = ran.error ?? "The script could not run."
    return body ? `${body}\n\n${detail}` : detail
  }
  if (ran.timedOut)
    return body ? `${body}\n\nThe script timed out.` : "The script timed out."
  if (!body) {
    return ran.code === 0
      ? "The script finished with no output."
      : `The script exited ${ran.code ?? "unknown"} with no output.`
  }
  return body
}

export function splitModelRef(
  value: string,
): { providerId: string; modelId: string } | { error: string } {
  const trimmed = value.trim()
  const split = trimmed.indexOf("/")
  if (split <= 0) return { error: "model must be provider/model" }
  const providerId = trimmed.slice(0, split).trim()
  const modelId = trimmed.slice(split + 1).trim()
  if (
    !providerId ||
    !modelId ||
    /\s/.test(providerId) ||
    /\s/.test(modelId) ||
    providerId.length > 80 ||
    modelId.length > 200
  )
    return { error: "model must be provider/model" }
  return { providerId, modelId }
}

/** Model fields from a create/update body. Omitted means leave unchanged. */
export function cronModelFields(
  body: Record<string, unknown>,
):
  | { omitted: true }
  | { providerId: string | null; modelId: string | null }
  | { error: string } {
  const pair =
    "providerID" in body ||
    "modelID" in body ||
    "providerId" in body ||
    "modelId" in body
  const combined = "model" in body
  if (!pair && !combined) return { omitted: true }
  if (pair) {
    const providerKey = "providerID" in body ? body.providerID : body.providerId
    const modelKey = "modelID" in body ? body.modelID : body.modelId
    if (
      (providerKey === null || providerKey === "") &&
      (modelKey === null || modelKey === "")
    )
      return { providerId: null, modelId: null }
    const providerId = String(providerKey ?? "").trim()
    const modelId = String(modelKey ?? "").trim()
    if (
      !providerId ||
      !modelId ||
      /\s/.test(providerId) ||
      /\s/.test(modelId) ||
      providerId.length > 80 ||
      modelId.length > 200
    )
      return { error: "provider and model are both required" }
    return { providerId, modelId }
  }
  if (body.model === null || String(body.model).trim() === "")
    return { providerId: null, modelId: null }
  return splitModelRef(String(body.model))
}

/** Personality from a create/update body. Empty or assistant stores null. */
export function cronPersonaFields(
  body: Record<string, unknown>,
  exists: (id: string) => boolean,
): { omitted: true } | { personaId: string | null } | { error: string } {
  if (!("personaId" in body)) return { omitted: true }
  const raw = body.personaId
  if (raw === null || raw === undefined) return { personaId: null }
  const id = String(raw).trim()
  if (!id || id === "assistant") return { personaId: null }
  if (id.length > 80 || !exists(id)) return { error: "personality not found" }
  return { personaId: id }
}

export function cronRunBody(input: {
  name: string
  message: string
  providerId: string | null
  modelId: string | null
  screenSystem: string
  personaLine: string | null
  scriptOutput?: string
  scriptExit?: number | null
}) {
  const system = [
    input.screenSystem,
    GUARD_JOB_RE.test(input.name) ? null : CRON_FINAL_REPLY,
    input.personaLine,
  ]
    .filter((item): item is string => Boolean(item))
    .join("\n\n")
  const body: {
    parts: { type: "text"; text: string }[]
    system: string
    model?: { providerID: string; modelID: string }
  } = {
    parts: [
      {
        type: "text",
        text: cronPrompt({
          name: input.name,
          message: input.message,
          scriptOutput: input.scriptOutput,
          scriptExit: input.scriptExit,
        }),
      },
    ],
    system,
  }
  if (input.providerId && input.modelId)
    body.model = { providerID: input.providerId, modelID: input.modelId }
  return body
}

type PublishInput = {
  now: number
  startedAt: number
  desktopUp: boolean
  sessionMissing: boolean
  busy: boolean
  seenBusy: boolean
  // When the watcher first observed the run not-busy after having seen it
  // busy. A no-summary settle needs the idle to be *sustained* for
  // PUBLISH_IDLE: the old rule keyed on total run age, so a momentary idle
  // gap minutes into a multi-step run published "no result was published"
  // and discarded the real result (#129). Absent (single-shot settle), the
  // age rule stands — such callers never saw the run busy over time.
  idleSince?: number | null
  summary: string | null
  timeoutMs?: number
}

/** Whether a fired cron run is ready to notify the user. */
export function publishDecision(input: PublishInput): "wait" | "settle" {
  const age = input.now - input.startedAt
  const timeoutMs = input.timeoutMs ?? PUBLISH_TIMEOUT_MS
  if (input.summary) return "settle"
  if (!input.desktopUp) return age >= timeoutMs ? "settle" : "wait"
  if (input.busy) return age >= timeoutMs ? "settle" : "wait"
  if (input.sessionMissing && age >= PUBLISH_GRACE_MS) return "settle"
  if (input.seenBusy) {
    // undefined = no watcher tracking idle (single-shot settle): age rule.
    // null = watcher has not observed an idle stretch yet: never settle.
    if (input.idleSince === undefined) {
      if (age >= PUBLISH_IDLE_MS) return "settle"
    } else if (
      input.idleSince != null &&
      input.now - input.idleSince >= PUBLISH_IDLE_MS
    )
      return "settle"
    else if (age < timeoutMs) return "wait"
  }
  if (age >= timeoutMs) return "settle"
  return "wait"
}

function clip(text: string): string {
  const trimmed = text.replace(/\r\n?/g, "\n").trim()
  if (trimmed.length <= SUMMARY_LIMIT) return trimmed
  return `${trimmed.slice(0, SUMMARY_LIMIT - 1)}…`
}

const INVALID_DECISION =
  "Demande de décision invalide. Aucune autorisation accordée. Le résultat final doit contenir uniquement le marqueur et un objet JSON valide. Pour 2 à 8 options, utilisez le type « decision »."

function messageText(message: unknown, finalReply = false): string {
  if (!message || typeof message !== "object") return ""
  const parts = (message as { parts?: unknown }).parts
  if (!Array.isArray(parts)) return ""
  // Only an explicit boundary separates a tool preamble from the reply.
  // Adjacent plain text parts still form one answer, including any prose.
  const lines: string[] = []
  let phased = false
  for (const part of parts) {
    if (!part || part.ignored || part.synthetic) continue
    if (finalReply && part.type === "tool") {
      lines.length = 0
      phased = false
      continue
    }
    if (part.type && part.type !== "text") continue
    if (finalReply && part.phase === "commentary") continue
    // Even an empty final answer supersedes earlier text and decisions.
    if (finalReply && part.phase === "final_answer" && !phased) {
      lines.length = 0
      phased = true
    }
    if (typeof part.text === "string" && part.text) lines.push(part.text)
  }
  return lines.join("\n\n")
}

/** Last finished assistant reply posted after the cron prompt. */
export function publishedSummary(
  messages: unknown,
  afterMs: number,
): string | null {
  if (!Array.isArray(messages)) return null
  let best: { at: number; text: string } | null = null
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const info = (
      message as {
        info?: {
          role?: string
          summary?: unknown
          error?: unknown
          finish?: string
          time?: { created?: number; completed?: number }
        }
      }
    ).info
    if (!info || info.role !== "assistant" || info.summary === true) continue
    if (info.time?.completed == null || info.error || info.finish === "tool-calls") continue
    const created = info.time.created ?? 0
    if (created < afterMs - 5_000) continue
    const text = messageText(message, true).trim()
    if (!text) continue
    if (!best || created >= best.at) {
      const invalid = text.includes(ASK_MARKER) &&
        ((info.finish != null && info.finish !== "stop") || !parseQuestion(text))
      best = { at: created, text: invalid ? INVALID_DECISION : text }
    }
  }
  return best ? clip(best.text) : null
}

function noticeText(input: {
  summary: string | null
  sessionMissing: boolean
}): string {
  if (input.summary) return input.summary
  if (input.sessionMissing)
    return "The thread was removed before a result was published."
  return "The job finished, but no result was published."
}

async function readPublish(
  base: string,
  sessionId: string,
  headers: Record<string, string>,
  afterMs: number,
  question?: AgentQuestion,
) {
  const session = await opencodeStatus(`${base}/session/${sessionId}`, headers)
  if (session.status === 404)
    return {
      missing: true,
      empty: false,
      busy: false,
      summary: null,
      messageId: null,
      received: false,
    }
  if (!session.ok) throw new Error("cannot verify automation session")
  // Ordinary polls need only the newest message. Keep the whole turn for
  // answer receipts. Guard verification reads its full transcript separately.
  const tail = question ? "" : "?limit=1"
  const [statusMap, messages] = await Promise.all([
    readOpencodeJson(`${base}/session/status`, headers),
    readOpencodeJson(`${base}/session/${sessionId}/message${tail}`, headers),
  ])
  const status = parseSessionStatusMap(statusMap)
  if (!status || !Array.isArray(messages))
    throw new Error("cannot verify automation turn")
  // Only replies following this exact answer count. Timestamps alone can
  // match the previous question, particularly for a quick approval.
  const receipt = question
    ? messages.findIndex(
        (m) =>
          m?.info?.role === "user" &&
          messageText(m).startsWith(answerMarker(question)),
      )
    : -1
  const turn =
    question && question.state !== "answered"
      ? receipt < 0
        ? []
        : messages.slice(receipt + 1)
      : messages
  const last = turn.at(-1)
  const finished =
    last?.info?.role === "assistant" &&
    !last.info.error &&
    !last.info.summary &&
    last.info.time?.completed != null &&
    last.info.finish !== "tool-calls"
  return {
    missing: false,
    empty: messages.length === 0,
    busy: (status[sessionId]?.type ?? "idle") !== "idle",
    received: receipt >= 0,
    messageId:
      finished && typeof last.info.id === "string" ? last.info.id : null,
    summary: finished ? publishedSummary([last], afterMs) : null,
  }
}

const settling = new Set<string>()

async function opencodeRequest(
  url: string,
  headers: Record<string, string>,
  init?: RequestInit,
) {
  const timeout = AbortSignal.timeout(
    init?.method && init.method !== "GET" ? 30_000 : 10_000,
  )
  const res = await fetch(url, {
    ...init,
    headers,
    redirect: "error",
    signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  })
  if (!res.ok) void res.body?.cancel().catch(() => {})
  return res
}

// Status checks never need the body. Do not hold the sweep open for
// a desktop that streams indefinitely or stalls during teardown.
async function opencodeStatus(...args: Parameters<typeof opencodeRequest>) {
  const res = await opencodeRequest(...args)
  if (res.ok) void res.body?.cancel().catch(() => {})
  return res
}

async function readOpencodeJson(url: string, headers: Record<string, string>) {
  const res = await opencodeRequest(url, headers)
  return res.ok ? res.json().catch(() => null) : null
}

// Session-create POST body. Kept pure so tests can assert the exact wire
// shape (permission is the persona skill ruleset; array replaces, null clears).
export function sessionCreateBody(
  title: string,
  parentID?: string,
  permission?: ScopeRule[] | null,
  agent?: string | null,
) {
  const body: Record<string, unknown> = { title }
  if (parentID) body.parentID = parentID
  if (permission && permission.length > 0) body.permission = permission
  if (agent) body.agent = agent
  return body
}

// The no-step-cap variant of the build agent, derived by the image
// entrypoint from agent.build minus its steps guard. `steps: "unlimited"` on
// a thread-create body maps onto it; any other value is a route-level 400.
// Defined beside the binding helpers in effort.ts (#168); re-exported for
// the importers that looked here.
export { UNLIMITED_STEPS_AGENT } from "./effort"

export async function createSession(
  base: string,
  headers: Record<string, string>,
  title: string,
  parentID?: string,
  permission?: ScopeRule[] | null,
  agent?: string | null,
) {
  return createSessionFromBody(
    base,
    headers,
    sessionCreateBody(title, parentID, permission, agent),
  )
}

export async function createSessionFromBody(
  base: string,
  headers: Record<string, string>,
  request: Record<string, unknown>,
  checkCurrent?: () => void,
  signal?: AbortSignal,
) {
  checkCurrent?.()
  const created = await opencodeRequest(`${base}/session`, headers, {
    method: "POST",
    body: JSON.stringify(request),
    signal,
  })
  if (!created.ok) throw new Error(`session create failed (${created.status})`)
  const body = JSON.parse(await readBoundedText(created)) as {
    id?: unknown
  } | null
  // The id becomes a single path segment on subsequent requests. Keep
  // legacy ids as well as the usual ses_ prefix plus up to 128 characters.
  if (typeof body?.id !== "string" || !/^[\w-]{1,132}$/.test(body.id))
    throw new Error("session create returned an invalid id")
  if (!request.parentID) {
    checkCurrent?.()
    await opencodeStatus(`${base}/session/${body.id}`, headers, {
      method: "PATCH",
      body: JSON.stringify({ title: request.title }),
      signal,
    })
  }
  return body.id
}

async function sessionLive(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
) {
  const check = await opencodeStatus(`${base}/session/${sessionId}`, headers)
  if (check.status === 404) return false
  if (!check.ok)
    throw new Error(`Cannot verify delivery thread (${check.status})`)
  return true
}

async function ensureDeliveryThread(
  base: string,
  headers: Record<string, string>,
  sessionId: string | null,
  title: string,
  checkCurrent: () => void,
) {
  if (sessionId && (await sessionLive(base, headers, sessionId)))
    return sessionId
  return createSessionFromBody(base, headers, { title }, checkCurrent)
}

// Plugin publish guards keep one cron job per plugin (ownership sweeps,
// `ob-plugin guard off <id>`, and the script/auto semantics all key on the
// `plugin:<id>:guard` name), but every one of them delivers through a single
// shared per-user thread — one thread-list entry and one screen instead of N.
export const GUARD_JOB_RE = /^plugin:.+:guard$/
export const GUARD_THREAD_TITLE = "Garde des plugins"

const guardJobs = (db: Db, userId: string) =>
  db.cronJobs(userId).filter((job) => GUARD_JOB_RE.test(job.name))

async function deleteSessionWithScreen(
  db: Db,
  userId: string,
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  checkCurrent?: () => void,
) {
  checkCurrent?.()
  await stopThreadScreen(db, userId, sessionId).catch(() => {})
  checkCurrent?.()
  await opencodeStatus(`${base}/session/${sessionId}`, headers, {
    method: "DELETE",
  })
}

/**
 * Resolve (adopt or create) the shared guard delivery thread and point every
 * guard job row at it. Reads fresh rows — the in-hand job's sessionId may be
 * stale after a sibling fire consolidated first. Adoption renames the newest
 * live guard thread to the shared title, then deletes the leftover per-plugin
 * guard threads (machine-created) together with their screens.
 */
export async function ensureGuardDeliveryThread(
  db: Db,
  userId: string,
  base: string,
  headers: Record<string, string>,
  checkCurrent?: () => void,
): Promise<string> {
  const jobs = guardJobs(db, userId)
  const byCreated = [...jobs].sort((a, b) => b.createdAt - a.createdAt)
  let adopted: string | null = null
  for (const job of byCreated) {
    if (!job.sessionId) continue
    if (await sessionLive(base, headers, job.sessionId)) {
      adopted = job.sessionId
      break
    }
  }
  if (!adopted) {
    adopted = await createSessionFromBody(
      base,
      headers,
      { title: GUARD_THREAD_TITLE },
      checkCurrent,
    )
  } else {
    checkCurrent?.()
    await opencodeStatus(`${base}/session/${adopted}`, headers, {
      method: "PATCH",
      body: JSON.stringify({ title: GUARD_THREAD_TITLE }),
    })
  }
  for (const sid of new Set(
    jobs
      .map((job) => job.sessionId)
      .filter((sid): sid is string => Boolean(sid) && sid !== adopted),
  )) {
    if (await sessionLive(base, headers, sid)) {
      await deleteSessionWithScreen(
        db,
        userId,
        base,
        headers,
        sid,
        checkCurrent,
      ).catch(() => {})
    }
  }
  checkCurrent?.()
  for (const job of jobs) {
    if (job.sessionId !== adopted) db.setCronSession(job.id, adopted)
  }
  return adopted
}

/**
 * After the last guard job of a user is removed, delete the shared guard
 * thread (and its screen). Callers pass the sessionIds observed on the guard
 * rows before deletion; desktop-down skips silently. Best effort end to end.
 */
export async function cleanupGuardSharedThread(
  db: Db,
  userId: string,
  candidates: string[],
) {
  if (guardJobs(db, userId).length > 0) return
  const account = db.userById(userId)
  const desktop = db.desktop(userId)
  if (!account || account.disabled || !desktop) return
  if ((await desktopPhase(userId)) !== "running") return
  const base = await endpoint(userId, "opencode", 4096)
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
    "content-type": "application/json",
  }
  for (const sid of new Set(candidates.filter(Boolean))) {
    try {
      if (await sessionLive(base, headers, sid)) {
        await deleteSessionWithScreen(db, userId, base, headers, sid)
      }
    } catch {
      // leftover threads are cosmetic; never fail the caller for them
    }
  }
}

async function postCronResult(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  name: string,
  summary: string,
) {
  const posted = await opencodeStatus(
    `${base}/session/${sessionId}/prompt_async`,
    headers,
    {
      method: "POST",
      body: JSON.stringify({
        noReply: true,
        parts: [{ type: "text", text: cronResultMessage(name, summary) }],
      }),
    },
  )
  if (!posted.ok) throw new Error(`result post failed (${posted.status})`)
}

async function deleteRunSession(
  db: Db,
  userId: string,
  base: string,
  headers: Record<string, string>,
  sessionId: string,
) {
  await stopThreadScreen(db, userId, sessionId)
  await opencodeStatus(`${base}/session/${sessionId}`, headers, {
    method: "DELETE",
  })
}

// Supervised lessons snapshot the reviewed instructions in the job. A clock
// tick queues an approval, never a model turn. Only this server-issued question
// (not an agent's [ob-ask]) can release the empty run session.
export const supervised = "[teach:supervised]\n"
export function lessonApproval(job: CronJob) {
  if (!job.message.startsWith("[teach:supervised]")) return null
  if (
    !job.message.startsWith(supervised) ||
    job.runKind !== "prompt" ||
    job.script ||
    job.deleteAfterRun
  )
    throw new Error("Supervised lessons require a recurring prompt")
  const procedure = job.message.slice(supervised.length).trim()
  const spec = parseQuestion(
    ASK_MARKER +
      JSON.stringify({
        kind: "approval",
        title: job.name,
        context: procedure,
        question:
          "Run this procedure once on your desktop? / Exécuter cette procédure une fois sur votre bureau ?",
      }),
  )
  if (!spec || !procedure || GUARD_JOB_RE.test(job.name))
    throw new Error(
      "Invalid supervised lesson (max 2000 characters; no secrets)",
    )
  return spec
}

export function approvedLesson(
  job: CronJob | null | undefined,
  notice: CronNotice,
  q: AgentQuestion,
) {
  if (q.messageId !== `teach:${notice.id}`) return null
  if (
    !job ||
    !job.enabled ||
    job.userId !== q.userId ||
    job.id !== notice.jobId ||
    job.personaId !== notice.runContext?.personaId ||
    job.providerId !== notice.runContext?.providerId ||
    job.modelId !== notice.runContext?.modelId ||
    q.answer !== "Approved once" ||
    JSON.stringify(lessonApproval(job)) !== JSON.stringify(q.spec)
  )
    throw new Error("Lesson changed")
  return `${answerMarker(q)} ${cronPrompt({ name: job.name, message: q.spec.context })}`
}

async function resumeCronRun(
  db: Db,
  notice: CronNotice,
  q: AgentQuestion,
  base: string,
  headers: Record<string, string>,
  pending: () => boolean,
  hub?: EventHub,
) {
  const { userId, runSessionId } = notice
  if (!runSessionId) return
  const { providerId, modelId, personaId } = notice.runContext ?? {}
  const persona = personaId ? resolvePersona(db, userId, personaId) : null
  if (personaId && !persona) {
    if (db.transitionQuestion(q.id, "answered", "failed"))
      hub?.emit(userId, { type: "questions.changed" })
    return
  }
  if (persona)
    await applyPersonaScope(db, userId, base, headers, runSessionId, persona)
  const screen = await provisionScreenPrompt(db, userId, q.threadId, undefined, undefined, hub, { cron: true })
  const personaLine = persona
    ? await personaSystemLine(db, userId, persona)
    : null
  const lesson = q.messageId === `teach:${notice.id}`
  const body = {
    parts: [{ type: "text", text: continuation(q) }],
    system: [
      screen,
      CRON_FINAL_REPLY,
      ASK_GUIDE,
      personaLine,
    ]
      .filter(Boolean)
      .join("\n\n"),
    ...(providerId && modelId
      ? { model: { providerID: providerId, modelID: modelId } }
      : {}),
  }
  await applyThinkingEffort(db, userId, body)
  const check = await readPublish(
    base,
    runSessionId,
    headers,
    notice.createdAt,
    q,
  )
  if (check.busy || !pending()) return
  if (lesson) {
    try {
      const prompt = approvedLesson(
        db.cronJobById(notice.jobId, userId),
        notice,
        q,
      )
      if (!prompt) throw new Error("Missing approval")
      body.parts = [{ type: "text", text: prompt }]
    } catch {
      if (db.transitionQuestion(q.id, "answered", "failed"))
        hub?.emit(userId, { type: "questions.changed" })
      return
    }
  }
  if (
    check.missing ||
    (lesson
      ? !check.empty
      : check.messageId !== q.messageId ||
        !check.summary ||
        JSON.stringify(parseQuestion(check.summary)) !==
          JSON.stringify(q.spec)) ||
    Date.now() >= q.expiresAt
  ) {
    if (db.transitionQuestion(q.id, "answered", "failed"))
      hub?.emit(userId, { type: "questions.changed" })
    return
  }
  if (!db.transitionQuestion(q.id, "answered", "sending")) return
  const response = await opencodeStatus(
    `${base}/session/${runSessionId}/prompt_async`,
    headers,
    { method: "POST", body: JSON.stringify(body) },
  )
  if (!response.ok || !pending()) return // verify the transcript on the next sweep
  db.transitionQuestion(q.id, "sending", "resumed")
  await postCronResult(
    base,
    headers,
    q.threadId,
    notice.jobName,
    questionRecord(q),
  )
}

const guardSessionOps: GuardSessionOps = {
  createSession,
  deleteRunSession,
}

export async function cleanupGuardJobReviews(
  db: Db,
  userId: string,
  jobId: string,
) {
  await cleanupActiveGuardReviews(db, userId, jobId, deleteRunSession)
}

export async function resolveGuardAnswerNow(
  db: Db,
  q: AgentQuestion,
  decision: string,
  hub?: EventHub,
  ops: GuardSessionOps = guardSessionOps,
): Promise<GuardAnswerOutcome> {
  const notice = db.cronNoticeById(q.runId)
  if (!notice || notice.summary)
    return { status: 409, error: "Question déjà traitée ou expirée." }
  if (settling.has(notice.id))
    return { status: 409, error: "Décision déjà en cours de traitement." }
  settling.add(notice.id)
  try {
    const current = db.cronNoticeById(notice.id)
    if (!current || current.summary)
      return { status: 409, error: "Question déjà traitée ou expirée." }
    return await executeStructuredGuardDecision(
      db,
      current,
      q,
      decision,
      hub,
      ops,
      { alreadyAnswered: false },
    )
  } finally {
    settling.delete(notice.id)
  }
}

const deliveryCancelled = new Error("Notice or desktop changed during delivery")

async function settleCronNotice(
  db: Db,
  notice: CronNotice,
  opts: { force?: boolean; seenBusy?: boolean; idleSince?: number | null } = {},
  hub?: EventHub,
): Promise<{ done: boolean; busy: boolean }> {
  if (notice.summary) return { done: true, busy: false }
  if (settling.has(notice.id)) return { done: false, busy: false }
  settling.add(notice.id)
  try {
    const current = db.cronNoticeById(notice.id)
    if (!current || current.summary) return { done: true, busy: false }
    const q = db.latestRunQuestion("cron", current.id)
    if (q?.state === "pending") return { done: true, busy: false }
    const account = db.userById(current.userId)
    const desktop = db.desktop(current.userId)
    const stop = { done: true, busy: false }
    if (!account || account.disabled || !desktop) return stop
    // A spent one-shot can legitimately outlive its job. The pending notice
    // and the same live desktop, not the job row, authorize delivery.
    const pending = () =>
      db.cronNoticeById(current.id)?.summary === null &&
      liveDesktop(db, desktop)
    const checkPending = () => {
      if (!pending()) throw deliveryCancelled
    }
    if (
      q &&
      !current.runSessionId &&
      GUARD_JOB_RE.test(current.jobName) &&
      q.messageId.startsWith("guard:")
    ) {
      const outcome = await resolveGuardDecision(
        db,
        current,
        q,
        hub,
        guardSessionOps,
      )
      if (!pending()) return stop
      if (outcome.pending) return { done: false, busy: true }
      const deliverySessionId = outcome.deliveryThreadId ?? q.threadId
      db.settleCronNotice(current.id, outcome.summary, deliverySessionId)
      hub?.emit(current.userId, {
        type: "cron.notices",
        properties: {
          id: current.id,
          jobName: current.jobName,
          summary: outcome.summary,
          deliverySessionId,
        },
      })
      hub?.emit(current.userId, { type: "questions.changed" })
      return { done: true, busy: false }
    }
    const headers = {
      authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
      "content-type": "application/json",
    }
    if (q && (q.state === "answered" || q.state === "sending")) {
      if (q.state === "answered" && Date.now() >= q.expiresAt) {
        db.transitionQuestion(q.id, "answered", "failed")
        return { done: true, busy: false }
      }
      await wakeDesktop(db, current.userId)
      const base = await endpoint(current.userId, "opencode", 4096)
      if (!pending()) return stop
      if (q.state === "answered")
        await resumeCronRun(db, current, q, base, headers, pending, hub)
      else if (current.runSessionId) {
        const check = await readPublish(
          base,
          current.runSessionId,
          headers,
          current.createdAt,
          q,
        )
        if (!pending()) return stop
        if (check.received) {
          if (db.transitionQuestion(q.id, "sending", "resumed"))
            await postCronResult(
              base,
              headers,
              q.threadId,
              current.jobName,
              questionRecord(q),
            )
        } else if (!check.busy && Date.now() - (q.sentAt ?? 0) > 120_000)
          db.transitionQuestion(q.id, "sending", "failed")
      }
      return { done: true, busy: false }
    }
    const stopped = q && q.state !== "resumed" ? q : null
    const startedAt = q?.sentAt ?? current.createdAt
    const phase = await desktopPhase(current.userId)
    let desktopUp = phase === "running"
    let missing = !current.runSessionId
    let busy = false
    let summary: string | null = null
    let messageId: string | null = null
    const readRun = async () => {
      if (!desktopUp || !current.runSessionId || stopped) return
      const base = await endpoint(current.userId, "opencode", 4096)
      const read = await readPublish(
        base,
        current.runSessionId,
        headers,
        startedAt,
        q,
      )
      messageId = read.messageId
      missing = read.missing
      busy = read.busy
      summary = read.summary
    }
    await readRun()
    const guardReview = !q ? current.runContext?.guardReview : undefined
    const timeoutMs = guardReview ? GUARD_REVIEW_TIMEOUT_MS : PUBLISH_TIMEOUT_MS
    const timedOut = Boolean(opts.force || Date.now() - startedAt >= timeoutMs)
    const decision =
      opts.force || stopped
        ? "settle"
        : publishDecision({
            now: Date.now(),
            startedAt,
            desktopUp,
            sessionMissing: missing,
            busy,
            seenBusy: Boolean(opts.seenBusy || busy),
            idleSince: opts.idleSince,
            summary,
            timeoutMs,
          })
    if (decision === "wait") return { done: false, busy }
    if (!desktopUp) {
      if (!pending()) return stop
      await wakeDesktop(db, current.userId)
      desktopUp = true
      await readRun()
    }
    // Last-chance re-read before publishing the no-result fallback (#129):
    // a just-finished reply can lag its `completed` stamp by a beat, and a
    // run that went busy again must go back to waiting, not settle empty.
    // For Path A guard reviews that already hit their timeout/force cap,
    // never bounce back to waiting while busy — abort & emit fallback instead.
    if (!(guardReview && timedOut)) {
      if (!stopped && !summary && !missing && current.runSessionId) {
        await Bun.sleep(2_000)
        await readRun()
        if (busy) return { done: false, busy }
      }
      if (busy) return { done: false, busy }
    }

    if (!pending()) return stop

    // Path A read-only Plugin Guard reviewer completion: verify the full
    // read-only transcript, clean up the temporary session & viewDir, and
    // atomically convert the notice into a pending Attention Center question.
    if (guardReview && current.runSessionId) {
      const base = await endpoint(current.userId, "opencode", 4096)
      if (!pending()) return stop
      const issue = {
        id: guardReview.issueId,
        hits: guardReview.hits,
        kind: guardReview.kind,
        title: guardReview.title,
        detail: guardReview.detail,
      }
      let delivery = current.deliverySessionId ?? null
      let proposal: {
        spec: ReturnType<typeof buildGuardQuestionSpec>["spec"]
        messageId: string
      }
      try {
        if (timedOut && busy) {
          // Best-effort abort before deletion; never trust a still-busy transcript.
          await opencodeStatus(
            `${base}/session/${encodeURIComponent(current.runSessionId)}/abort`,
            headers,
            { method: "POST" },
          ).catch(() => {})
          proposal = buildInconclusiveGuardSpec(
            guardReview.pluginId,
            issue,
            "Automated code inspection timed out. Use Review the plan to inspect with Plugin Creator, or Won't fix to dismiss.",
            {
              checkoutPath: guardReview.checkoutPath,
              revision: guardReview.revision,
            },
          )
        } else {
          let messages: unknown = null
          if (!missing) {
            messages = await readOpencodeJson(
              `${base}/session/${encodeURIComponent(current.runSessionId)}/message`,
              headers,
            )
          }
          const verified = verifyReadOnlyTranscript(
            messages,
            guardReview.checkoutPath,
            DEFAULT_AGENT_STEP_CAP,
          )
          const parsed = verified.ok
            ? parseGuardReview(verified.finalText)
            : null
          if (verified.ok && parsed) {
            proposal = buildGuardQuestionSpec({
              pluginId: guardReview.pluginId,
              issue,
              review: parsed,
              codeGrounded: true,
              checkoutPath: guardReview.checkoutPath,
              revision: guardReview.revision,
            })
          } else {
            proposal = buildInconclusiveGuardSpec(
              guardReview.pluginId,
              issue,
              verified.ok
                ? "Automated code review returned an invalid response. Use Review the plan to inspect with Plugin Creator, or Won't fix to dismiss."
                : "Automated code inspection did not complete cleanly. Use Review the plan to inspect with Plugin Creator, or Won't fix to dismiss.",
              {
                checkoutPath: guardReview.checkoutPath,
                revision: guardReview.revision,
              },
            )
          }
        }
        if (!delivery) {
          delivery = await ensureGuardDeliveryThread(
            db,
            current.userId,
            base,
            headers,
            checkPending,
          )
        }
      } finally {
        await deleteRunSession(
          db,
          current.userId,
          base,
          headers,
          current.runSessionId,
        ).catch(() => {})
        if (guardReview.viewDir)
          await discardReviewView(current.userId, guardReview.viewDir).catch(
            () => {},
          )
      }
      const now = Date.now()
      if (!pending()) return stop
      const created = db.finishGuardReview(current.id, current.userId, {
        id: crypto.randomUUID(),
        userId: current.userId,
        source: "cron",
        runId: current.id,
        label: current.jobName,
        threadId: delivery,
        ...proposal,
        createdAt: now,
        expiresAt: now + 7 * 86_400_000,
      })
      if (created)
        hub?.emit(current.userId, {
          type: "questions.changed",
          properties: {
            created: {
              id: created.id,
              title: created.spec.title,
              threadId: created.threadId,
            },
          },
        })
      return { done: true, busy: false }
    }
    let text = stopped
      ? questionRecord(stopped)
      : noticeText({ summary, sessionMissing: missing })
    const base = await endpoint(current.userId, "opencode", 4096)
    if (!pending()) return stop
    const job = db.cronJobById(current.jobId, current.userId)
    let delivery: string
    if (job && GUARD_JOB_RE.test(job.name)) {
      delivery = await ensureGuardDeliveryThread(
        db,
        current.userId,
        base,
        headers,
        checkPending,
      )
    } else {
      delivery = await ensureDeliveryThread(
        base,
        headers,
        job?.sessionId ?? current.deliverySessionId ?? null,
        current.jobName,
        checkPending,
      )
    }
    if (!pending()) return stop
    if (job && delivery !== job.sessionId) db.setCronSession(job.id, delivery)
    if (!stopped && text.startsWith(ASK_MARKER)) {
      const spec = parseQuestion(text)
      if (spec && messageId && !GUARD_JOB_RE.test(current.jobName)) {
        const now = Date.now()
        const pending = db.createAgentQuestion({
          id: crypto.randomUUID(),
          userId: current.userId,
          source: "cron",
          runId: current.id,
          messageId,
          label: current.jobName,
          threadId: delivery,
          spec,
          createdAt: now,
          expiresAt: now + 7 * 86_400_000,
        })
        if (pending) {
          hub?.emit(current.userId, {
            type: "questions.changed",
            properties: {
              created: {
                id: pending.id,
                title: pending.spec.title,
                threadId: pending.threadId,
              },
            },
          })
          await postCronResult(
            base,
            headers,
            delivery,
            current.jobName,
            questionRecord(pending),
          )
        }
        return { done: true, busy: false }
      }
      text = INVALID_DECISION
    }
    await postCronResult(base, headers, delivery, current.jobName, text)
    // An accepted post must be receipted even if the account was disabled
    // in flight. Otherwise the next sweep would deliver it again.
    if (db.cronNoticeById(current.id)?.summary !== null) return stop
    db.settleCronNotice(current.id, text, delivery)
    if (!liveDesktop(db, desktop)) return stop
    // Keep a no-summary run session (#129): deleting it destroys the only
    // evidence of the finished work and any chance to recover the result.
    if (
      current.runSessionId &&
      (summary || (stopped && stopped.state !== "failed"))
    ) {
      await deleteRunSession(
        db,
        current.userId,
        base,
        headers,
        current.runSessionId,
      )
    }
    if (current.jobId)
      deliverPackResult(
        db,
        hub,
        current.userId,
        current.jobId,
        current.jobName,
        text,
      )
    hub?.emit(current.userId, {
      type: "cron.notices",
      properties: {
        id: current.id,
        jobName: current.jobName,
        summary: text,
        deliverySessionId: delivery,
      },
    })
    return { done: true, busy }
  } catch (error) {
    if (error !== deliveryCancelled) throw error
    return { done: true, busy: false }
  } finally {
    settling.delete(notice.id)
  }
}

async function watchCronPublish(
  db: Db,
  noticeId: string,
  hub?: EventHub,
  timeoutMs = PUBLISH_TIMEOUT_MS,
) {
  try {
    const deadline = Date.now() + timeoutMs
    let seenBusy = false
    let idleSince: number | null = null
    while (Date.now() < deadline) {
      const notice = db.cronNoticeById(noticeId)
      if (!notice || notice.summary) return
      try {
        const settled = await settleCronNotice(
          db,
          notice,
          { seenBusy, idleSince },
          hub,
        )
        if (settled.busy) {
          seenBusy = true
          idleSince = null
        } else if (seenBusy && idleSince == null) idleSince = Date.now()
        if (settled.done) return
      } catch {
        await Bun.sleep(2_000)
        continue
      }
      await Bun.sleep(2_000)
    }
    const notice = db.cronNoticeById(noticeId)
    if (!notice || notice.summary) return
    await settleCronNotice(db, notice, { force: true, seenBusy }, hub)
  } catch {
    return
  }
}

/** Kick just the answered run. The sweep also drains answers after a restart
 * or if the watcher was still posting the question when the answer arrived. */
export async function processCronAnswer(
  db: Db,
  q: AgentQuestion,
  hub: EventHub,
) {
  const notice = db.cronNoticeById(q.runId)
  if (q.source !== "cron" || !notice || notice.userId !== q.userId) return
  await settleCronNotice(db, notice, {}, hub)
  const refreshed = db.cronNoticeById(notice.id)
  if (refreshed && !refreshed.summary) {
    void watchCronPublish(db, notice.id, hub)
  }
}

export async function settleCronNotices(db: Db, hub?: EventHub) {
  for (const { userId } of db.expireQuestions())
    hub?.emit(userId, { type: "questions.changed" })
  for (const notice of db.pendingCronNotices()) {
    try {
      await settleCronNotice(db, notice, {}, hub)
    } catch {}
  }
}

function liveDesktop(db: Db, desktop: Desktop) {
  const live = db.desktop(desktop.userId)
  return (
    live?.llmToken === desktop.llmToken &&
    live.opencodePassword === desktop.opencodePassword &&
    db.userById(desktop.userId)?.disabled === false
  )
}

const firingJobs = new Set<string>()

/** Run a due job and publish into its thread. Returns an error message or null. */
export async function fireCronJob(
  db: Db,
  job: CronJob,
  manual = false,
  hub?: EventHub,
): Promise<string | null> {
  const fireKey = `${job.userId}:${job.id}`
  if (firingJobs.has(fireKey))
    return "Automation already running or awaiting a decision"
  const now = Date.now()
  const nextRunAt = manual
    ? job.nextRunAt
    : job.kind === "at"
      ? null
      : nextRunMs(job, now)
  const dispatchId = manual ? null : db.claimCronOccurrence(job, now, nextRunAt)
  if (!manual && !dispatchId) return "Scheduled occurrence is no longer due"
  firingJobs.add(fireKey)
  let interrupted = true
  try {
    const result = db.hasActiveCronRun(job.id, job.userId)
      ? "Automation already running or awaiting a decision"
      : await dispatchCronJob(db, job, dispatchId, nextRunAt, hub)
    interrupted = false
    return result
  } finally {
    firingJobs.delete(fireKey)
    if (dispatchId) db.finishCronDispatch(job, dispatchId, interrupted)
  }
}

async function dispatchCronJob(
  db: Db,
  job: CronJob,
  dispatchId: string | null,
  nextRunAt: number | null,
  hub?: EventHub,
) {
  // A schedule can be replaced while the desktop wakes or a script runs.
  // Only the original dispatch may submit work, publish, retry or spend it.
  const expected = { ...job }
  const desktop = db.desktop(job.userId)
  const current = () =>
    db.ownsCronDispatch(expected, dispatchId, nextRunAt) &&
    !!desktop &&
    liveDesktop(db, desktop)
  const changed = "Automation or desktop changed during dispatch"
  function checkCurrent() {
    if (!current()) throw new Error(changed)
  }
  let postStarted = false
  let error: string | null = null
  try {
    const account = db.userById(job.userId)
    if (!account || account.disabled) throw new Error("account unavailable")
    if (!desktop) throw new Error("desktop record missing")
    checkCurrent()
    const isGuard = GUARD_JOB_RE.test(job.name)
    const guardIssue = isGuard ? await fetchNextGuardIssue(db, job) : undefined
    if (isGuard) checkCurrent()
    if (guardIssue === null) {
      db.recordCronRun(job.id, null)
      hub?.emit(job.userId, { type: "cron.changed" })
      return null
    }
    const auth = resolveDesktopProviders(db, job.userId)
    await startDesktop(
      job.userId,
      desktop,
      auth.viking,
      auth.image,
      auth.system1,
      auth.video,
      auth.model3d,
      auth.chatKeys,
      auth.teamOpencodeAuth,
      resolveDesktopSharedVikingMode(db),
      resolveUserSharedProjectMounts(db, job.userId),
      auth.mode,
      db,
    )
    checkCurrent()
    db.touchDesktop(job.userId)
    const headers = {
      authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
      "content-type": "application/json",
    }
    const base = await endpoint(job.userId, "opencode", 4096)

    checkCurrent()
    // A deferred thread post (#285) delivers into an existing session under
    // its own skip rules; none of the run kinds below apply to it. On a
    // null return the job is spent and its outcome notice outlives the row.
    if (job.runKind === "post") {
      postStarted = true
      error = await fireDeferredPost(db, job, base, headers, checkCurrent, hub)
      if (!error && current())
        db.deleteCronJob(job.id, job.userId, { keepNotices: true })
      hub?.emit(job.userId, { type: "cron.changed" })
      return error
    }

    // Created lazily: a quiet auto run (no sentinel, no error) must not
    // resurrect a thread the user deleted.
    const ensureThread = async () => {
      checkCurrent()
      if (isGuard) {
        try {
          const sid = await ensureGuardDeliveryThread(
            db,
            job.userId,
            base,
            headers,
            checkCurrent,
          )
          expected.sessionId = sid
          return sid
        } catch {
          checkCurrent()
          // Consolidation is best effort; a transient opencode hiccup
          // delivers per-job this run and retries the merge next fire.
        }
      }
      const sid = await ensureDeliveryThread(
        base,
        headers,
        job.sessionId,
        job.name,
        checkCurrent,
      )
      checkCurrent()
      if (sid !== job.sessionId) {
        db.setCronSession(job.id, sid)
        expected.sessionId = sid
      }
      return sid
    }

    if (guardIssue) {
      const thread = await ensureThread()
      checkCurrent()
      const slug = guardSlug(job.name)
      const reviewModel = slug ? nativeReviewModel(db, account) : null
      const source =
        slug && reviewModel
          ? await resolveLocalGuardCheckout(job.userId, slug)
          : null

      if (slug && reviewModel && source) {
        // Path A: strictly read-only OpenCode reviewer inspecting local checkout
        const nonce = crypto.randomUUID()
        let viewDir: string | undefined
        let runSessionId: string | undefined
        try {
          viewDir = await materializeReviewView(job.userId, nonce, source)
          runSessionId = await createSessionFromBody(
            base,
            headers,
            sessionCreateBody(
              `worker: guard-review ${slug}`,
              undefined,
              reviewPermissions(source.path, viewDir),
            ),
            checkCurrent,
          )
          noteCronRunSession(runSessionId)
          if (!current() || db.hasActiveCronRun(job.id, job.userId)) {
            await deleteRunSession(db, job.userId, base, headers, runSessionId)
            if (viewDir) await discardReviewView(job.userId, viewDir)
            return "Automation already running or awaiting a decision"
          }
          const promptRes = await opencodeStatus(
            `${base}/session/${encodeURIComponent(runSessionId)}/prompt_async`,
            headers,
            {
              method: "POST",
              body: JSON.stringify({
                model: reviewModel,
                system: GUARD_REVIEW_SYSTEM,
                parts: [
                  {
                    type: "text",
                    text: guardReviewPrompt(source, guardIssue, viewDir),
                  },
                ],
              }),
            },
          )
          if (!promptRes.ok)
            throw new Error(`guard review prompt failed (${promptRes.status})`)
          if (!current() || db.hasActiveCronRun(job.id, job.userId)) {
            await deleteRunSession(db, job.userId, base, headers, runSessionId)
            if (viewDir) await discardReviewView(job.userId, viewDir)
            return "Automation already running or awaiting a decision"
          }
          const noticeId = crypto.randomUUID()
          db.createCronNotice({
            id: noticeId,
            userId: job.userId,
            jobId: job.id,
            jobName: job.name,
            runSessionId,
            deliverySessionId: thread,
            runContext: {
              providerId: null,
              modelId: null,
              personaId: null,
              guardReview: {
                pluginId: slug,
                issueId: guardIssue.id,
                hits: guardIssue.hits,
                kind: guardIssue.kind,
                title: guardIssue.title,
                detail: guardIssue.detail,
                checkoutPath: source.path,
                revision: source.revision,
                ...(viewDir ? { viewDir } : {}),
              },
            },
            summary: null,
            createdAt: Date.now(),
            viewedAt: null,
          })
          db.recordCronRun(job.id, null)
          hub?.emit(job.userId, { type: "cron.changed" })
          void watchCronPublish(db, noticeId, hub, GUARD_REVIEW_TIMEOUT_MS)
          return null
        } catch {
          if (runSessionId)
            await deleteRunSession(
              db,
              job.userId,
              base,
              headers,
              runSessionId,
            ).catch(() => {})
          if (viewDir)
            await discardReviewView(job.userId, viewDir).catch(() => {})
          // Fall through cleanly to Path B text-only triage on setup failure.
        }
      }

      // Path B: toolless fallback (missing checkout, manifest mismatch, CLI-only provider, or Path A setup error)
      checkCurrent()
      const proposal = await fallbackGuardProposal(
        job,
        guardIssue,
        desktop.llmToken,
      )
      checkCurrent()
      const guardQuestion = queueGuardDecision(db, job, thread, proposal)
      db.recordCronRun(job.id, null)
      hub?.emit(job.userId, {
        type: "questions.changed",
        ...(guardQuestion
          ? {
              properties: {
                created: {
                  id: guardQuestion.id,
                  title: guardQuestion.spec.title,
                  threadId: guardQuestion.threadId,
                },
              },
            }
          : {}),
      })
      hub?.emit(job.userId, { type: "cron.changed" })
      return null
    }
    const approval = lessonApproval(job)
    const runKind = job.runKind
    let runAgent = runKind === "prompt" || runKind === "both"
    let scriptOutput: string | undefined
    let scriptExit: number | null | undefined
    if (runKind !== "prompt") {
      if (!job.script?.trim()) throw new Error("script is empty")
      const ran = interpretScriptRun(
        await opencodeScript(job.userId, job.script, SCRIPT_TIMEOUT_MS),
      )
      checkCurrent()
      if (
        runKind === "script" ||
        scriptBlocksAgent(ran) ||
        (runKind === "auto" && ran.code !== 0)
      ) {
        const text = scriptThreadText(ran)
        const deliverySessionId = await ensureThread()
        checkCurrent()
        await postCronResult(base, headers, deliverySessionId, job.name, text)
        checkCurrent()
        error = scriptJobError(ran)
        // The thread still records a successful empty run, but it has no
        // output to announce to the next visitor.
        if (error || ran.output.trim()) {
          const noticeRowId = crypto.randomUUID()
          db.createCronNotice({
            id: noticeRowId,
            userId: job.userId,
            jobId: job.id,
            jobName: job.name,
            runSessionId: null,
            deliverySessionId,
            summary: text,
            createdAt: Date.now(),
            viewedAt: null,
          })
          hub?.emit(job.userId, {
            type: "cron.notices",
            properties: {
              id: noticeRowId,
              jobName: job.name,
              summary: text,
              deliverySessionId,
            },
          })
          deliverPackResult(db, hub, job.userId, job.id, job.name, text)
        }
      } else if (runKind === "auto") {
        const decision = autoRunDecision(ran.output)
        if (decision.agent) {
          runAgent = true
          if (decision.output) {
            scriptOutput = clipScriptOutput(decision.output)
            scriptExit = ran.code
          }
        }
      } else {
        scriptOutput = clipScriptOutput(ran.output)
        scriptExit = ran.code
      }
    }
    if (!error && runAgent) {
      let personaLine: string | null = null
      let personaRuleset: ScopeRule[] | null = null
      if (job.personaId) {
        const persona = resolvePersona(db, job.userId, job.personaId)
        if (!persona) throw new Error("personality not found")
        personaLine = await personaSystemLine(db, job.userId, persona)
        personaRuleset = await personaScope(db, job.userId, persona)
      }
      // The run session is a child of the delivery thread; children share the
      // parent's screen (same convention as the chat prompt path). Ensuring
      // the parent id — not the per-fire child — reuses one screen across
      // fires instead of allocating a fresh display (and an LRU victim) per
      // run, which could evict a thread the user is actively watching.
      const rootSessionId = await ensureThread()
      checkCurrent()
      const runSessionId = await createSession(
        base,
        headers,
        `${CRON_RUN_TITLE} ${job.name}`,
        rootSessionId,
        personaRuleset,
      )
      noteCronRunSession(runSessionId)
      const cancelBeforeSubmit = async () => {
        if (liveDesktop(db, desktop))
          await deleteRunSession(
            db,
            job.userId,
            base,
            headers,
            runSessionId,
          ).catch(() => {})
        return changed
      }
      const noticeId = crypto.randomUUID()
      let approvalQuestion: ReturnType<typeof db.createAgentQuestion> | null =
        null
      if (!current()) return cancelBeforeSubmit()
      if (approval) {
        if (db.hasActiveCronRun(job.id, job.userId)) {
          await deleteRunSession(db, job.userId, base, headers, runSessionId)
          return "Pending approval"
        }
        const now = Date.now()
        approvalQuestion = db.createAgentQuestion({
          id: crypto.randomUUID(),
          userId: job.userId,
          source: "cron",
          runId: noticeId,
          messageId: `teach:${noticeId}`,
          label: job.name,
          threadId: rootSessionId,
          spec: approval,
          createdAt: now,
          expiresAt: now + 86400000,
        })
      } else {
        const screen = await provisionScreenPrompt(db, job.userId, rootSessionId, undefined, undefined, hub, { cron: true })
        const runBody = cronRunBody({
          name: job.name,
          message: job.message,
          providerId: job.providerId,
          modelId: job.modelId,
          screenSystem: screen,
          personaLine,
          scriptOutput,
          scriptExit,
        })
        await applyThinkingEffort(db, job.userId, runBody)
        if (!current()) return cancelBeforeSubmit()
        const prompt = await opencodeStatus(
          `${base}/session/${runSessionId}/prompt_async`,
          headers,
          {
            method: "POST",
            body: JSON.stringify(runBody),
          },
        )
        if (!prompt.ok) {
          await deleteRunSession(db, job.userId, base, headers, runSessionId)
          throw new Error(`prompt failed (${prompt.status})`)
        }
      }
      checkCurrent()
      db.createCronNotice({
        id: noticeId,
        userId: job.userId,
        jobId: job.id,
        jobName: job.name,
        runSessionId,
        deliverySessionId: rootSessionId,
        runContext: {
          providerId: job.providerId,
          modelId: job.modelId,
          personaId: job.personaId,
        },
        summary: null,
        createdAt: Date.now(),
        viewedAt: null,
      })
      if (approval)
        hub?.emit(job.userId, {
          type: "questions.changed",
          ...(approvalQuestion
            ? {
                properties: {
                  created: {
                    id: approvalQuestion.id,
                    title: approvalQuestion.spec.title,
                    threadId: approvalQuestion.threadId,
                  },
                },
              }
            : {}),
        })
      else void watchCronPublish(db, noticeId, hub)
    }
  } catch (caught) {
    if (!current()) return changed
    error = caught instanceof Error ? caught.message : "cron run failed"
    // Once delivery has started it owns its retry budget. A bookkeeping
    // failure afterwards must not trigger another attempt.
    if (job.runKind === "post" && job.kind === "at") {
      if (postStarted) throw caught
      const failure = deferredPostFailure(db, job, error, hub)
      hub?.emit(job.userId, { type: "cron.changed" })
      return failure
    }
  }
  db.recordCronRun(job.id, error)
  if (!error && job.deleteAfterRun)
    db.deleteCronJob(job.id, job.userId, { keepNotices: true })
  hub?.emit(job.userId, { type: "cron.changed" })
  return error
}

export function startCronScheduler(db: Db, hub?: EventHub) {
  db.recoverCronDispatches()
  let sweeping = false
  return setInterval(() => {
    if (sweeping) return
    sweeping = true
    void (async () => {
      try {
        await settleCronNotices(db, hub)
        for (const job of db.dueCronJobs(Date.now())) {
          await fireCronJob(db, job, false, hub)
        }
      } catch {
        // per-job errors are recorded on the job; keep the loop alive
      } finally {
        sweeping = false
      }
    })()
  }, SWEEP_MS)
}

import { audience as packAudience, catalog as packCatalog } from "./pack-state"

function deliverPackResult(
  db: Db,
  hub: EventHub | undefined,
  owner: string,
  jobId: string,
  name: string,
  text: string,
) {
  const raw = db.getSetting(`pack_delivery:${jobId}`)
  if (!raw) return
  const { pack, recipients } = JSON.parse(raw) as {
    pack: string
    recipients: string[]
  }
  const c = packCatalog(db)
  const assigned = (id: string) =>
    db.userById(id)?.disabled === false &&
    packAudience(db, c, id).packs.some((x) => x.id === pack)
  if (!assigned(owner) || !db.cronJobById(jobId, owner)?.enabled) return
  for (const userId of new Set(recipients))
    if (userId !== owner && assigned(userId)) {
      const noticeRowId = crypto.randomUUID()
      db.createCronNotice({
        id: noticeRowId,
        userId,
        jobId,
        jobName: name,
        runSessionId: null,
        deliverySessionId: null,
        summary: text,
        createdAt: Date.now(),
        viewedAt: null,
      })
      hub?.emit(userId, {
        type: "cron.notices",
        properties: {
          id: noticeRowId,
          jobName: name,
          summary: text,
          deliverySessionId: null,
        },
      })
    }
}
