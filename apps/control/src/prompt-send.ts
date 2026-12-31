import type { Db, User } from "@open-bot/db"
import { RESUME_PROMPT, SCREEN_DONE_PROMPT } from "../../../packages/message-sync"
import { askLine } from "./agent-questions"
import { writeAgentUpload } from "./docker"
import { applyThreadModelChoice, basicOpencodeAuth } from "./effort"
import { isInternalPrompt } from "./internal-prompt"
import { JOINED_REPLY, prepareJoinedPrompt } from "./join-file"
import {
  applyPersonaScope,
  mergeSystem,
  PLUGIN_CREATOR_ID,
  personaSystemLine,
  resolvePersona,
  teamSystemLine,
} from "./personas"
import { PREVIEW_REPLY } from "./preview"
import { resolveReferenceLine } from "./references"
import {
  holdSystemLine,
  provisionScreenPrompt,
  resolveRootSession,
  screenHeld,
} from "./screens"
import { everydayAssistant } from "./setup-profile"
import { staleWakeLineFor } from "./stale-wake"
import { forkHandoverLine, forkIdentityLine } from "./thread-handover"
import { claimThreadTitle, promptText, refineThreadTitle } from "./thread-title"
import {
  sharedVikingSystemLine,
  threadProjectSystemLine,
} from "./viking-projects"
import { FILE_REPLY } from "./workspace-file"
import { IMAGE_REPLY } from "./workspace-image"
import { MODEL3D_REPLY } from "./workspace-model3d"
import { VIDEO_REPLY } from "./workspace-video"

const TOUR_CONTINUATION = /^\[tour: [^\]\n]+\] (?:completed|ended early)$/

function isForegroundUserThread(
  db: Db,
  userId: string,
  sessionId: string,
  root: string,
): boolean {
  if (sessionId !== root) return false
  if (
    typeof db.councilMemberBySession === "function" &&
    db.councilMemberBySession(userId, root)
  )
    return false
  return true
}

function isInteractivePrompt(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (isInternalPrompt(text)) return false
  if (trimmed.startsWith("[ob-answer:")) return false
  if (TOUR_CONTINUATION.test(trimmed)) return false
  return true
}

/**
 * Turns a dashboard prompt body ({parts, model?}) into the exact body
 * opencode receives: joined-file uploads written to the desktop, the
 * persona + screen + reply-hint + reference system line merged in, the
 * thread title claimed, and the per-thread model/effort pick stamped.
 * Shared by the dashboard prompt proxy (server.ts) and the persisted
 * queue flush (thread-queue.ts) so a queued send is indistinguishable
 * from a direct one.
 */
export async function prepareDashboardPrompt(
  db: Db,
  user: User,
  opencodePassword: string,
  base: string,
  auth: HeadersInit,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const prepared = prepareJoinedPrompt(body)
  for (const upload of prepared.uploads)
    await writeAgentUpload(user.id, upload.path, upload.bytes)
  const outbound = prepared.body
  const text = promptText(body)
  const root = await resolveRootSession(base, auth, sessionId)
  // The persona is resolved here for the system line anyway; the same
  // binding re-applies the skill ruleset (PATCH, fire-and-forget) so
  // persona edits, opencode restarts, and binding moves stay scoped
  // without a config write. One local ms-level call on persona-bound
  // threads only. Only an explicit binding scopes the thread — an
  // unbound thread has no persona at all and stays unrestricted.
  const binding = db.threadPersona(user.id, sessionId)
  const boundPersona = binding
    ? resolvePersona(db, user.id, binding.personaId)
    : null
  if (boundPersona)
    void applyPersonaScope(
      db,
      user.id,
      base,
      basicOpencodeAuth(opencodePassword),
      sessionId,
      boundPersona,
    )
  // Started before the slower steps below, so the tail read overlaps them
  // instead of adding to the prompt's latency.
  const staleWake = staleWakeLineFor(base, auth, root)
  const screenLine = await provisionScreenPrompt(db, user.id, root)
  const foreground = isForegroundUserThread(db, user.id, sessionId, root)
  const interactive = foreground && isInteractivePrompt(text)
  // Both dashboard continuations can follow an uncertain login. Preserve
  // ordinary foreground help without suggesting another credential request.
  const continuation = text === SCREEN_DONE_PROMPT || text === RESUME_PROMPT
  const line = [
    !binding || binding.personaId === "assistant"
      ? everydayAssistant(db, user.id)
      : null,
    boundPersona ? await personaSystemLine(db, user.id, boundPersona) : null,
    teamSystemLine(db, user.id, root, boundPersona?.id),
    threadProjectSystemLine(db, user, root),
    sharedVikingSystemLine(db, user, root),
    screenLine,
    // How this conversation's agent asks its user and stops for the answer.
    askLine(sessionId, {
      foreground,
      passwords: interactive && !continuation,
      helpMode: interactive && boundPersona?.id !== PLUGIN_CREATOR_ID,
    }),
    forkIdentityLine(db, user.id, root),
    // A split conversation: a branch holding inherited delegations, or the
    // thread a branch took them from, is told where the wakes go.
    forkHandoverLine(db, user.id, root),
    // The previous prompt was an automatic wake that was never answered —
    // a turn cut under it, or the thread split at that message: history,
    // not pending work (#341). Nothing when the tail cannot be read.
    await staleWake,
    (await Promise.race([
      screenHeld(user.id, root),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]))
      ? holdSystemLine()
      : "",
    prepared.uploads.length ? JOINED_REPLY : "",
    IMAGE_REPLY,
    VIDEO_REPLY,
    MODEL3D_REPLY,
    FILE_REPLY,
    PREVIEW_REPLY,
    await resolveReferenceLine(db, user, text),
  ]
    .filter((item): item is string => Boolean(item))
    .join("\n\n")
  if (text) {
    const claimed = await claimThreadTitle(base, auth, db, user.id, root, text)
    if (claimed) void refineThreadTitle(base, auth, db, user.id, root, text)
  }
  await applyThreadModelChoice(db, user.id, root, outbound)
  return { ...outbound, system: mergeSystem(outbound.system, line) }
}

/** Prepares and fires a dashboard prompt as a new turn. True when opencode accepted it. */
export async function sendDashboardPrompt(
  db: Db,
  user: User,
  opencodePassword: string,
  base: string,
  sessionId: string,
  body: Record<string, unknown>,
  permit?: () => boolean,
  opts?: {
    privateReport?: boolean
    onStatus?: (status: number | null, sentText?: string) => void
  },
): Promise<boolean> {
  const privateReport = opts?.privateReport ?? Boolean(permit)
  const auth = basicOpencodeAuth(opencodePassword)
  const prepared = await prepareDashboardPrompt(
    db,
    user,
    opencodePassword,
    base,
    auth,
    sessionId,
    privateReport ? { parts: [] } : body,
  ).catch((err) => {
    console.warn(`[prompt-send] prepareDashboardPrompt failed for ${sessionId}:`, err)
    return null
  })
  if (!prepared || (permit && !permit())) return false
  // A private report must not reach title generation or reference resolution.
  if (privateReport) prepared.parts = body.parts
  const res = await fetch(
    `${base}/session/${encodeURIComponent(sessionId)}/prompt_async`,
    {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(prepared),
      signal: AbortSignal.timeout(30_000),
    },
  ).catch(() => null)
  // After a lost response the queue needs the exact joined upload paths
  // to distinguish this attempt from another message with the same caption.
  opts?.onStatus?.(
    res?.status ?? null,
    !res && !privateReport ? promptText(prepared) : undefined,
  )
  return Boolean(res?.ok)
}
