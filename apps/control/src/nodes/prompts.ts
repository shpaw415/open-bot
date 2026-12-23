import type { Db } from "@open-bot/db"
import { waitingForAnswer } from "../agent-questions"
import { readBoundedBytes } from "../body-limit"
import { isCliProviderId } from "../cli-bridge/providers"
import { wakeableSessionRow } from "../delegations"
import { DEFAULT_STEPS_AGENT } from "../effort"
import { HttpError } from "../http-error"
import { isInternalPrompt } from "../internal-prompt"
import { middlewareEnabled } from "../message-middleware"
import { retiredChatModel } from "../model-lifecycle"
import { sha256 } from "../passwords"
import { pluginPrefix } from "../plugin-providers"
import { isSessionSendLocked, withSessionSendLock } from "../session-send-lock"
import { everydayAssistant } from "../setup-profile"
import { teamMode } from "../team"
import type { desktopCoordinator } from "./coordinator"
import { unavailable } from "./protocol"
import { sessionRows, sessionStatus } from "./session-snapshot"

type Model = { providerID: string; modelID: string }
type Target = {
  owner: string
  generation: string
  thread: string
  tokenHash: string
}
type Approval = Target &
  Model & { revision: number; digest: string; expires: number; used: boolean }
type Controller = Pick<
  ReturnType<typeof desktopCoordinator>,
  "history" | "prompt"
>

function refuse(status: number, code: string) {
  // Never return thread_busy. The normal composer would then post the
  // message to the local queue, which cannot deliver to this assignment.
  return Response.json(
    { error: code, code },
    { status, headers: { "cache-control": "no-store" } },
  )
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function textOnly(value: unknown, grant: Approval) {
  if (
    !record(value) ||
    Object.keys(value).some((k) => k !== "parts" && k !== "model")
  )
    return null
  if (
    value.model !== undefined &&
    (!record(value.model) ||
      Object.keys(value.model).length !== 2 ||
      value.model.providerID !== grant.providerID ||
      value.model.modelID !== grant.modelID)
  )
    return null
  if (!Array.isArray(value.parts) || value.parts.length !== 1) return null
  const part = value.parts[0]
  if (
    !record(part) ||
    part.type !== "text" ||
    Object.keys(part).length !== 2 ||
    typeof part.text !== "string" ||
    !part.text.trim() ||
    isInternalPrompt(part.text) ||
    /(?:^|\s)@[a-z0-9][a-z0-9_-]*\//i.test(part.text)
  )
    return null
  return sha256(JSON.stringify(part.text)) === grant.digest ? part.text : null
}

// Only plain, personal, unbound threads in disposable pilot accounts. Never
// invoke a local Docker helper or silently drop a required review or scope.
function eligible(db: Db, grant: Approval) {
  const { owner, thread, providerID, modelID } = grant
  const desktop = db.desktop(owner)
  const choice = db.threadModel(owner, thread)
  const folder = db.threadDirAssignment(owner, thread)
  return (
    teamMode(db) === "personal" &&
    !db.sandboxBySession(thread) &&
    !db.councilMemberBySession(owner, thread) &&
    !db.threadPersona(owner, thread) &&
    !db.threadScreen(owner, thread) &&
    !db.threadVikingProject(owner, thread) &&
    (!folder || db.threadDirById(folder.dirId, owner)?.projectId === null) &&
    !middlewareEnabled(db, owner) &&
    !waitingForAnswer(db.threadQuestion(owner, thread)?.state) &&
    !db.threadQueue(owner, thread).length &&
    !desktop?.thinkingEffort &&
    !choice?.effort &&
    (!choice?.agent || choice.agent === DEFAULT_STEPS_AGENT) &&
    (!(choice?.providerId || choice?.modelId) ||
      (choice.providerId === providerID && choice.modelId === modelID))
  )
}

// Trusted in-process approvals only. No browser or agent route can mint one.
// Replace or revoke a grant by identity, including while preflight is pending.
export function promptPilot(
  db: Db,
  controller: Controller,
  generationFor: (owner: string) => string | null,
) {
  const grants = new Map<string, Approval>()
  function approve({
    owner,
    generation,
    thread,
    tokenHash,
    providerID,
    modelID,
    text,
  }: Target & Model & { text: string }) {
    const placement = db.placement.activeByGeneration(generation)
    const login = db.sessionByHash(tokenHash)
    if (
      !placement ||
      placement.owner !== owner ||
      placement.desired !== "running" ||
      !login ||
      login.userId !== owner ||
      login.expiresAt <= Date.now() ||
      generationFor(owner) !== generation ||
      !/^ses_[\w-]{1,128}$/.test(thread) ||
      !providerID.trim() ||
      providerID.length > 256 ||
      providerID !== providerID.trim() ||
      isCliProviderId(providerID) ||
      providerID.startsWith(pluginPrefix) ||
      !modelID.trim() ||
      modelID.length > 256 ||
      retiredChatModel(providerID, modelID)
    )
      throw unavailable()
    const grant: Approval = {
      revision: placement.revision,
      owner,
      generation,
      thread,
      tokenHash,
      providerID,
      modelID,
      digest: sha256(JSON.stringify(text)),
      expires: Math.min(login.expiresAt, Date.now() + 300000),
      used: false,
    }
    for (const [id, pending] of grants)
      if (pending.expires <= Date.now()) grants.delete(id)
    grants.set(owner, grant)
    return () => {
      if (grants.get(owner) === grant) grants.delete(owner)
    }
  }

  async function serve(
    req: Request,
    target: Target,
    signal: AbortSignal,
    authorized: () => boolean,
  ) {
    const { owner, thread, generation, tokenHash } = target
    const grant = grants.get(owner)
    if (
      !grant ||
      grant.used ||
      grant.thread !== thread ||
      grant.generation !== generation ||
      db.placement.activeByGeneration(generation)?.revision !==
        grant.revision ||
      grant.tokenHash !== tokenHash ||
      grant.expires <= Date.now()
    )
      return refuse(403, "prompt_not_approved")
    if (
      req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/json" ||
      req.headers.has("x-open-bot-message-approval")
    )
      return refuse(400, "unsupported_prompt")
    let text: string | null
    try {
      const bytes = await readBoundedBytes(
        req,
        32768,
        undefined,
        undefined,
        signal,
      )
      text = textOnly(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        grant,
      )
    } catch (error) {
      return refuse(
        error instanceof HttpError && error.status === 413 ? 413 : 400,
        "invalid_prompt",
      )
    }
    if (!text) return refuse(400, "unsupported_prompt")
    const current = () =>
      grants.get(owner) === grant &&
      db.placement.activeByGeneration(generation)?.revision ===
        grant.revision &&
      grant.expires > Date.now() &&
      authorized() &&
      eligible(db, grant)
    if (isSessionSendLocked(owner, thread))
      return refuse(409, "remote_thread_busy")
    return withSessionSendLock(owner, thread, async () => {
      if (grant.used || !current()) return refuse(409, "prompt_blocked")
      const source = controller.history(target, current)
      if (!source) return refuse(503, "desktop_asleep")
      const sessions = sessionRows(
        db,
        await source.read({ kind: "sessions" }, signal),
      )
      if (!source.current()) throw unavailable()
      const row = sessions.find((row) => row.id === thread)
      if (!row?.title?.trim() || !wakeableSessionRow(row))
        return refuse(409, "unsupported_thread")
      const status = sessionStatus(
        db,
        await source.read({ kind: "status" }, signal),
      )
      if (!source.current()) throw unavailable()
      if (Object.hasOwn(status, thread) && status[thread].type !== "idle")
        return refuse(409, "remote_thread_busy")
      const model = { providerID: grant.providerID, modelID: grant.modelID }
      const system = everydayAssistant(db, owner)
      const body = JSON.stringify({
        parts: [{ type: "text", text }],
        model,
        agent: DEFAULT_STEPS_AGENT,
        ...(system ? { system } : {}),
      })
      if (grant.used || !source.current()) throw unavailable()
      // Spend before the POST. A lost response can mean the turn already
      // started. The operator must reconcile it before approving a new turn.
      grant.used = true
      try {
        await controller.prompt(target, current, signal, thread, body)
        if (!source.current()) throw unavailable()
        return new Response(null, {
          status: 204,
          headers: { "cache-control": "no-store" },
        })
      } catch {
        return refuse(502, "prompt_outcome_unknown")
      } finally {
        if (grants.get(owner) === grant) grants.delete(owner)
      }
    })
  }
  return { approve, serve }
}
