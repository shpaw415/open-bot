import {
  answerReplyText,
  hasScreenHandoff,
} from "../../../packages/message-sync/chat-text"
import {
  DIAGNOSTICS,
  EXPORT_HEADER,
  TRANSCRIPT,
} from "../../../packages/message-sync/export"
import { pluginDeliveryId } from "../../../packages/message-sync/plugin-delivery"
import {
  isKeyReply,
  keyApprovalIds,
} from "../../../packages/message-sync/plugin-key"
import { stepTitles, toolKind } from "./cli-bridge/activity"
import {
  cliProviders,
  looksAuthFailure,
  PROVIDER_LIMIT,
  reviewReplayErrors,
} from "./cli-bridge/providers"
import { type HarnessSteps, projectHarnessParts } from "./harness-steps"
import { isInternalPrompt, withoutBanners } from "./internal-prompt"

type Row = Record<string, unknown>
function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function label(value: unknown) {
  return typeof value === "string" && /^[\w.:/@+-]{1,160}$/.test(value)
    ? value
    : undefined
}

// Older histories can have recall inside an ordinary text part. A recall
// may quote a previous recall. Discard any unfinished block through EOF.
function withoutRecall(text: string) {
  let depth = 0
  let start = 0
  let result = ""
  for (const tag of text.matchAll(
    /<openviking-context\b|<\/openviking-context\s*>/gi,
  )) {
    if (tag[0][1] === "/") {
      if (depth > 0 && --depth === 0) start = tag.index + tag[0].length
    } else if (depth++ === 0) {
      result += text.slice(start, tag.index)
    }
  }
  return depth ? result : result + text.slice(start)
}

function userText(text: string) {
  const { text: body } = withoutBanners(text)
  // Keep the same validated human answer as Chat, including multiline
  // plan edits. A submitted form exposes only its confirmation.
  const answer = answerReplyText(body, "en")
  if (answer !== null) return withoutRecall(answer)
  if (body.startsWith("[secret request]")) {
    const status =
      /^\[secret request\] sr_[a-f0-9-]+: (accepted|browser-approved|refused|declined|expired|cancelled|unknown)\./.exec(
        body,
      )
    return status ? `[secret request] ${status[1]}` : ""
  }
  return isInternalPrompt(text) || pluginDeliveryId(text) ? "" : text
}

function attachment(value: unknown) {
  if (
    !record(value) ||
    typeof value.url !== "string" ||
    value.synthetic ||
    value.ignored
  )
    return []
  return [
    {
      url: withoutRecall(value.url),
      mime: label(value.mime),
      filename:
        typeof value.filename === "string"
          ? withoutRecall(value.filename)
          : undefined,
    },
  ]
}

function toolResult(part: Row, diagnostics: boolean) {
  const state = record(part.state) ? part.state : {}
  return {
    type: "tool",
    tool: diagnostics ? label(part.tool) : toolKind(part.tool),
    state: {
      status: label(state.status),
      output:
        diagnostics && typeof state.output === "string"
          ? withoutRecall(state.output)
          : undefined,
      error:
        diagnostics && typeof state.error === "string"
          ? withoutRecall(state.error)
          : undefined,
      attachments:
        diagnostics && Array.isArray(state.attachments)
          ? state.attachments.flatMap(attachment)
          : undefined,
    },
  }
}

// A daemon can return raw bridge events or already-projected dashboard
// activity. Apply the same limits to both and never copy command previews.
function activity(value: unknown) {
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    !/^(?:legacy-)?(?:[1-9]\d{0,2}|1000)$/.test(value.id) ||
    typeof value.tool !== "string" ||
    !Object.hasOwn(stepTitles, value.tool) ||
    !["running", "completed", "error", ""].some((s) => s === value.status)
  )
    return []
  const tool = value.tool as keyof typeof stepTitles
  return [{ id: value.id, tool, status: value.status, title: stepTitles[tool] }]
}

const MAX_ERROR_INSPECT_CHARS = 4096
const CONTEXT_WINDOW_PATTERN =
  /context[ _-]?(?:window|length)|contextWindowExceeded|maximum context|prompt is too long|input is too long/i
const BRIDGE_ABORT_PATTERN =
  /\brequest aborted\b|\bisolated review request aborted\b/i
const LEGACY_REVIEW_BRIDGE_MESSAGES = new Set(
  cliProviders
    .filter((p) => p.id === "codex" || p.id === "claude-code")
    .map(
      (p) =>
        `${p.label} isolated review failed. Check sign-in and update the desktop image before resuming.`,
    ),
)

// Classify assistant errors into a finite static allowlist for diagnostics
// exports only. Never copy raw provider messages or excerpts into exports.
function diagnosticErrorCode(error: Row): string | undefined {
  const data = record(error.data) ? error.data : undefined
  const messages: string[] = []
  const types: string[] = []
  const inspectPayload = (raw: unknown) => {
    if (typeof raw !== "string" || !raw) return
    const bounded = raw.slice(0, MAX_ERROR_INSPECT_CHARS)
    messages.push(bounded)
    if (raw.length <= MAX_ERROR_INSPECT_CHARS) {
      try {
        const parsed = JSON.parse(bounded) as unknown
        if (record(parsed)) {
          if (typeof parsed.message === "string" && parsed.message)
            messages.push(parsed.message)
          if (typeof parsed.type === "string" && parsed.type)
            types.push(parsed.type)
          if (record(parsed.error)) {
            if (typeof parsed.error.message === "string" && parsed.error.message)
              messages.push(parsed.error.message)
            if (typeof parsed.error.type === "string" && parsed.error.type)
              types.push(parsed.error.type)
          }
        }
      } catch {
        // non-JSON error text
      }
    }
  }
  inspectPayload(data?.message)
  inspectPayload(data?.responseBody)

  for (const [reason, message] of Object.entries(reviewReplayErrors)) {
    if (messages.includes(message)) return reason
  }
  if (messages.some((m) => LEGACY_REVIEW_BRIDGE_MESSAGES.has(m)))
    return "review_bridge_failed"
  if (types.includes("account_switch_in_progress"))
    return "account_switch_in_progress"

  const name = typeof error.name === "string" ? error.name.slice(0, 160) : ""
  if (name === "MessageAbortedError" || /abort/i.test(name)) return "aborted"
  if (name === "ContextOverflowError") return "context_window_exceeded"
  if (name === "ProviderAuthError") return "auth_required"

  if (data?.statusCode === 429) return "rate_limit"
  if (data?.statusCode === 401) return "auth_required"

  if (messages.some((m) => CONTEXT_WINDOW_PATTERN.test(m)))
    return "context_window_exceeded"
  if (messages.some((m) => PROVIDER_LIMIT.test(m))) return "rate_limit"
  if (messages.some((m) => looksAuthFailure(m))) return "auth_required"
  if (messages.some((m) => BRIDGE_ABORT_PATTERN.test(m))) return "aborted"
  if (types.includes("cli_bridge_error")) return "cli_bridge_error"
  return undefined
}

// Build new records from known fields, never spread daemon data into a file.
// Diagnostic mode adds tool results, not inputs, system prompts or reasoning.
export function exportMessages(
  messages: unknown[],
  sessionId: string,
  diagnostics: boolean,
  live?: HarnessSteps,
) {
  const approvals = keyApprovalIds(messages)
  const output: unknown[] = []
  for (const message of messages) {
    if (
      !record(message) ||
      !record(message.info) ||
      !Array.isArray(message.parts)
    )
      throw new Error("Invalid message")
    const info = message.info
    if (
      !label(info.id) ||
      (info.sessionID !== undefined && info.sessionID !== sessionId)
    )
      throw new Error("Invalid message identity")
    if (
      info.role === "system" ||
      info.summary === true ||
      info.synthetic ||
      info.ignored
    )
      continue
    if (info.role !== "user" && info.role !== "assistant")
      throw new Error("Invalid role")

    const parts = message.parts.filter(
      (p): p is Row => record(p) && !p.synthetic && !p.ignored,
    )
    projectHarnessParts({ info, parts }, live)
    const visible: unknown[] = []
    const texts = parts.filter(
      (p) => p.type === "text" && typeof p.text === "string",
    )
    // Reassemble before filtering so a multi-part recall or continuation
    // cannot leave its body behind in a later part.
    const strings = texts.map((p) => p.text as string)
    const combined = strings.join("")
    const clean = withoutRecall(combined)
    const text =
      info.role === "user"
        ? userText(clean)
        : isKeyReply({ info }, approvals) &&
            (hasScreenHandoff(strings) ||
              (clean !== combined && hasScreenHandoff([clean])))
          ? "[Plugin key verification requires private entry]"
          : clean
    for (const part of parts) {
      if (part.type === "text" && typeof part.text === "string") {
        const value =
          text === combined ? part.text : part === texts[0] ? text : ""
        if (value) visible.push({ type: "text", text: value })
      } else if (part.type === "tool" && info.role === "assistant") {
        visible.push(toolResult(part, diagnostics))
      } else if (
        info.role === "assistant" &&
        part.type === "harness-steps" &&
        Array.isArray(part.steps)
      ) {
        const steps = part.steps.slice(0, 1000).flatMap(activity)
        if (steps.length) visible.push({ type: "harness-steps", steps })
      }
    }
    const time = record(info.time) ? info.time : {}
    const model = record(info.model) ? info.model : {}
    const error = record(info.error) ? info.error : undefined
    const errorCode =
      diagnostics && error ? diagnosticErrorCode(error) : undefined
    output.push({
      info: {
        id: info.id,
        role: info.role,
        parentID: label(info.parentID),
        time: {
          created: typeof time.created === "number" ? time.created : undefined,
          completed:
            typeof time.completed === "number" ? time.completed : undefined,
        },
        providerID: label(info.providerID ?? model.providerID),
        modelID: label(info.modelID ?? model.modelID),
        finish: label(info.finish),
        error: error
          ? {
              name: label(error.name) ?? "Error",
              ...(errorCode ? { code: errorCode } : {}),
            }
          : undefined,
      },
      parts: visible,
    })
  }
  return output
}

/** One unpaged snapshot for the authenticated desktop or sandbox. */
export async function serveConversationExport(
  req: Request,
  base: string,
  headers: HeadersInit,
  sessionId: string,
  live?: HarnessSteps,
) {
  const error = (status: number) =>
    Response.json(
      { error: "conversation export failed" },
      {
        status,
        headers: { "cache-control": "no-store" },
      },
    )
  const mode = req.headers.get(EXPORT_HEADER) ?? TRANSCRIPT
  if (
    !/^ses_[\w-]{1,128}$/.test(sessionId) ||
    (mode !== TRANSCRIPT && mode !== DIAGNOSTICS)
  )
    return error(400)
  try {
    const upstream = await fetch(
      new URL(`/session/${sessionId}/message`, base),
      {
        headers,
        redirect: "error",
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(60_000)]),
      },
    )
    if (!upstream.ok) return error(upstream.status === 404 ? 404 : 502)
    const messages: unknown = await upstream.json()
    if (!Array.isArray(messages)) return error(502)
    const snapshot = {
      sessionId,
      exportedAt: new Date().toISOString(),
      messages: exportMessages(messages, sessionId, mode === DIAGNOSTICS, live),
    }
    return new Response(JSON.stringify(snapshot, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="conversation-${sessionId}${mode === DIAGNOSTICS ? "-diagnostics" : ""}.json"`,
        "cache-control": "no-store",
        [EXPORT_HEADER]: mode,
      },
    })
  } catch {
    return error(502)
  }
}
