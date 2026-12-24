import type { Db } from "@open-bot/db"
import { waitingQuestion } from "./agent-questions"
import { desktopPhase, endpoint } from "./docker"
import { applyThinkingEffort, threadNudgeAgent } from "./effort"
import type { EventHub } from "./events"
import { backgroundInventory, monitorInterval } from "./maintenance"
import { isSessionSendLocked, withSessionSendLock } from "./session-send-lock"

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
      if (
        typeof status !== "string" ||
        typeof start !== "number" ||
        !Number.isFinite(start)
      )
        continue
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
export function stalledToolStart(
  messages: unknown,
  now: number,
): number | null {
  const tool = newestTool(messages)
  if (!tool || tool.status !== "running") return null
  if (now - tool.start < toolLimit(tool.command.trim())) return null
  const newest = newestMessageTime(messages)
  if (newest > 0 && tool.start < newest - STALE_TOLERANCE_MS) return null
  return tool.start
}

/**
 * Long-running commands are normal on this bot (renders, installs, polls,
 * pipelines), so the default budget is generous; true hangs (daemonized
 * xclip, dead sockets) produce no output and only need to outlive it.
 */
export function toolLimit(command: string): number {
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
  async function busySessions() {
    const response = await fetch(`${base}/session/status`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    return response.ok ? busyIds(await response.json()) : []
  }
  async function stalledSince(sessionId: string) {
    const response = await fetch(`${base}/session/${sessionId}/message`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return null
    return stalledToolStart(await response.json(), now)
  }
  for (const sessionId of await busySessions()) {
    const key = `${userId}:${sessionId}`
    if (now - (cooled.get(key) ?? 0) < COOL_MS) continue
    if (isSessionSendLocked(userId, sessionId)) continue
    const start = await stalledSince(sessionId)
    // Never queue an abort behind a new send. Only a potential hang needs
    // a second read under the lock, where the turn could have changed.
    if (start === null || isSessionSendLocked(userId, sessionId)) continue
    await withSessionSendLock(userId, sessionId, async () => {
      if (!(await busySessions()).includes(sessionId)) return
      if ((await stalledSince(sessionId)) !== start) return
      cooled.set(key, now)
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
      if (now - (nudged.get(key) ?? 0) >= NUDGE_MS) {
        nudged.set(key, now)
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

export async function sweepStuck(
  db: Db,
  hub?: EventHub,
  now = Date.now(),
  state?: Awaited<ReturnType<typeof backgroundInventory>>,
) {
  for (const [key, at] of cooled) if (now - at >= COOL_MS) cooled.delete(key)
  for (const [key, at] of nudged) if (now - at >= NUDGE_MS) nudged.delete(key)
  for (const user of db.listUsers()) {
    if (user.disabled || (state && state(user.id) !== "running")) continue
    try {
      await sweepUser(db, hub, user.id, now)
    } catch {
      // desktop may be restarting
    }
  }
}

export function startStuckWatch(db: Db, hub?: EventHub) {
  return monitorInterval(async () => {
    const state = await backgroundInventory()
    await sweepStuck(db, hub, Date.now(), state)
  }, SWEEP_MS)
}
