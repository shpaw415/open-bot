import type { Db } from "@open-bot/db"
import { waitingQuestion } from "./agent-questions"
import { desktopPhase, endpoint } from "./docker"
import { applyThinkingEffort, threadNudgeAgent } from "./effort"
import type { EventHub } from "./events"
import { withSessionSendLock } from "./session-send-lock"

export const STUCK_TOOL_MS = 1_200_000
export const STUCK_MESSAGE = "stopped a stuck command; the agent will wrap up."
const WRAP_UP_PROMPT =
  "Your running command was stopped automatically by the stuck-command watchdog after its time budget. Do not restart that same command. Reply with one short message: what is already done, the paths of the deliverables produced so far, and the single command that would finish the job."
const SWEEP_MS = 15_000
const COOL_MS = 60_000
const NUDGE_MS = 3_600_000

const cooled = new Map<string, number>()
const nudged = new Map<string, number>()

type ToolState = {
  status?: unknown
  time?: { start?: unknown }
  input?: { command?: unknown }
}

export function newestTool(messages: unknown): {
  status: string
  start: number
  command: string
} | null {
  if (!Array.isArray(messages)) return null
  let best: { status: string; start: number; command: string } | null = null
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const parts = (message as { parts?: unknown }).parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (!part || typeof part !== "object") continue
      const row = part as { type?: unknown; state?: ToolState }
      if (row.type !== "tool") continue
      const status = row.state?.status
      const start = row.state?.time?.start
      if (typeof status !== "string" || typeof start !== "number") continue
      if (!best || start >= best.start) {
        best = {
          status,
          start,
          command:
            typeof row.state?.input?.command === "string"
              ? row.state.input.command
              : "",
        }
      }
    }
  }
  return best
}

export function toolStuck(
  messages: unknown,
  now: number,
  limit = STUCK_TOOL_MS,
): boolean {
  const tool = newestTool(messages)
  return Boolean(tool && tool.status === "running" && now - tool.start >= limit)
}

const STALE_TOLERANCE_MS = 1_000

export function newestMessageTime(messages: unknown): number {
  if (!Array.isArray(messages)) return 0
  let best = 0
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const info = (message as { info?: unknown }).info
    const created =
      info && typeof info === "object"
        ? (info as { time?: { created?: unknown } }).time?.created
        : undefined
    if (typeof created === "number" && created > best) best = created
  }
  return best
}

// A tool frozen "running" by a killed turn (opencode restart, desktop
// recycle) stays in history forever. It is a corpse, not a live hang: when
// it predates the newest message, the session has been re-prompted since the
// kill, and aborting would murder every fresh turn seconds in.
export function toolStale(messages: unknown): boolean {
  const tool = newestTool(messages)
  if (!tool) return false
  const newest = newestMessageTime(messages)
  return newest > 0 && tool.start < newest - STALE_TOLERANCE_MS
}

/**
 * Long-running commands are normal on this bot (renders, installs, polls,
 * pipelines), so the default budget is generous; true hangs (daemonized
 * xclip, dead sockets) produce no output and only need to outlive it.
 */
export function toolLimit(messages: unknown): number {
  const tool = newestTool(messages)
  const command = tool?.command.trim() ?? ""
  if (/^ob-thread wait\b/.test(command)) {
    // documented blocking wait on a teammate or council member; the CLI
    // caps --timeout below this budget, so a real hang still gets caught
    return 6 * STUCK_TOOL_MS
  }
  if (/^ob-backup\s+create\b/.test(command)) {
    // ob-backup create polls up to 30 min while large volumes archive/upload
    return 2 * STUCK_TOOL_MS
  }
  if (/^blender-team\b/.test(command)) {
    // blender-team pipelines run LLM worker stages (~30 min each) back to back
    return 6 * STUCK_TOOL_MS
  }
  if (/^blender\s/.test(command)) {
    // headless bpy one-offs with Cycles renders can run for many minutes
    return 3 * STUCK_TOOL_MS
  }
  if (/^ob-(nav|vnc|cron)\b/.test(command)) {
    return 0.75 * STUCK_TOOL_MS
  }
  return STUCK_TOOL_MS
}

function busyIds(status: unknown): string[] {
  if (!status || typeof status !== "object") return []
  return Object.entries(status as Record<string, { type?: string }>).flatMap(
    ([id, row]) => (row?.type && row.type !== "idle" ? [id] : []),
  )
}

async function sweepUser(
  db: Db,
  hub: EventHub | undefined,
  userId: string,
  now: number,
) {
  if ((await desktopPhase(userId)) !== "running") return
  const desktop = db.desktop(userId)
  if (!desktop) return
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${desktop.opencodePassword}`).toString("base64")}`,
    "content-type": "application/json",
  }
  const base = await endpoint(userId, "opencode", 4096)
  const statusRes = await fetch(`${base}/session/status`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  })
  if (!statusRes.ok) return
  for (const sessionId of busyIds(await statusRes.json())) {
    const key = `${userId}:${sessionId}`
    if (now - (cooled.get(key) ?? 0) < COOL_MS) continue
    const messageRes = await fetch(`${base}/session/${sessionId}/message`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (!messageRes.ok) continue
    const messages: unknown = await messageRes.json()
    if (!toolStuck(messages, now, toolLimit(messages))) continue
    if (toolStale(messages)) continue
    cooled.set(key, now)
    await withSessionSendLock(userId, sessionId, async () => {
      const aborted = await fetch(`${base}/session/${sessionId}/abort`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(15_000),
      })
      if (!aborted.ok) return
      hub?.emit(userId, {
        type: "session.stuck",
        properties: { sessionID: sessionId, message: STUCK_MESSAGE },
      })
      // Skip wrap-up nudge on sessions waiting for a user question or
      // read-only plugin-review council members (whose transcripts require
      // a single user prompt).
      const member = db.councilMemberBySession?.(userId, sessionId)
      if (
        waitingQuestion(db, userId, sessionId) ||
        member?.councilId?.startsWith("plugin-review:")
      )
        return
      // a dead-silent turn is worse than a late one: ask the agent to wrap up.
      // The nudge runs on the thread's own agent: a hard-coded `build` would
      // put an unlimited member's wrap-up on the capped one (#168).
      const nudgeKey = key
      if (now - (nudged.get(nudgeKey) ?? 0) >= NUDGE_MS) {
        nudged.set(nudgeKey, now)
        const nudgeBody: Record<string, unknown> = {
          agent: threadNudgeAgent(db, userId, sessionId),
          parts: [{ type: "text", text: WRAP_UP_PROMPT }],
        }
        await applyThinkingEffort(db, userId, nudgeBody)
        await fetch(`${base}/session/${sessionId}/prompt_async`, {
          method: "POST",
          headers,
          body: JSON.stringify(nudgeBody),
          signal: AbortSignal.timeout(15_000),
        }).catch(() => undefined)
      }
    })
  }
}

export async function sweepStuck(db: Db, hub?: EventHub, now = Date.now()) {
  for (const user of db.listUsers()) {
    if (user.disabled) continue
    try {
      await sweepUser(db, hub, user.id, now)
    } catch {
      // desktop may be restarting
    }
  }
}

export function startStuckWatch(db: Db, hub?: EventHub) {
  return setInterval(() => {
    void sweepStuck(db, hub)
  }, SWEEP_MS)
}
