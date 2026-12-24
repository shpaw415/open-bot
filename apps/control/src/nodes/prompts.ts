import type { Db } from "@open-bot/db"
import { waitingForAnswer } from "../agent-questions"
import { readBoundedBytes } from "../body-limit"
import { isCliProviderId } from "../cli-bridge/providers"
import { wakeableSessionRow } from "../delegations"
import { DEFAULT_STEPS_AGENT } from "../effort"
import { HttpError } from "../http-error"
import { isInternalPrompt } from "../internal-prompt"
import { JOINED_REPLY } from "../join-file"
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
import {
  type Attachment,
  attachmentApproval,
  joinedTurn,
  maxPromptBytes,
} from "./uploads"

type Model = { providerID: string; modelID: string }
type Target = {
  owner: string
  generation: string
  thread: string
  tokenHash: string
}
type Approval = Target &
  Model & {
    attachments: ReturnType<typeof attachmentApproval>
    revision: number
    digest: string
    expires: number
    used: boolean
  }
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

export function nativePromptModel({ providerID, modelID }: Model) {
  return !(
    typeof providerID !== "string" ||
    typeof modelID !== "string" ||
    !providerID.trim() ||
    providerID.length > 256 ||
    providerID !== providerID.trim() ||
    isCliProviderId(providerID) ||
    providerID.startsWith(pluginPrefix) ||
    !modelID.trim() ||
    modelID.length > 256 ||
    retiredChatModel(providerID, modelID)
  )
}

export function nativePromptTarget({
  thread,
  providerID,
  modelID,
}: Model & { thread: string }) {
  return (
    typeof thread === "string" &&
    /^ses_[\w-]{1,128}$/.test(thread) &&
    nativePromptModel({ providerID, modelID })
  )
}

export function plainPromptText(text: string) {
  return (
    !!text.trim() &&
    !isInternalPrompt(text) &&
    !/(?:^|\s)@[a-z0-9][a-z0-9_-]*\//i.test(text)
  )
}

function approvedTurn(value: unknown, grant: Approval) {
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
  const count = grant.attachments.approved.length
  if (!Array.isArray(value.parts)) return null
  const parts = value.parts
  let text = ""
  if (parts.length === count + 1) {
    const part = parts[count]
    if (
      !record(part) ||
      part.type !== "text" ||
      Object.keys(part).length !== 2 ||
      typeof part.text !== "string" ||
      !plainPromptText(part.text) ||
      (count && part.text.trim() !== part.text)
    )
      return null
    text = part.text
  } else if (!count || parts.length !== count) return null
  if (sha256(JSON.stringify(text)) !== grant.digest) return null
  return joinedTurn(parts, grant.attachments)
}

// Only plain, personal, unbound threads in disposable pilot accounts. Never
// invoke a local Docker helper or silently drop a required review or scope.
export function plainPromptEligible(
  db: Db,
  grant: Model & { owner: string; thread: string },
) {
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
    db.threadQueueHeadId(owner, thread) === null &&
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
    text,
    attachments,
    ...target
  }: Target & Model & { text: string; attachments?: readonly Attachment[] }) {
    return register(
      { ...target, textHash: sha256(JSON.stringify(text)) },
      attachments,
    )
  }

  function register(
    {
      owner,
      generation,
      thread,
      tokenHash,
      providerID,
      modelID,
      textHash,
    }: Target & Model & { textHash: string },
    attachments: readonly Attachment[] = [],
  ) {
    const placement = db.placement.activeByGeneration(generation)
    const login = db.sessionByHash(tokenHash)
    if (
      typeof textHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(textHash) ||
      !placement ||
      placement.owner !== owner ||
      placement.desired !== "running" ||
      !login ||
      login.userId !== owner ||
      login.expiresAt <= Date.now() ||
      generationFor(owner) !== generation ||
      !nativePromptTarget({ thread, providerID, modelID })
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
      attachments: attachmentApproval(attachments),
      digest: textHash,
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
    let turn: ReturnType<typeof approvedTurn>
    try {
      const bytes = await readBoundedBytes(
        req,
        32768 + grant.attachments.encoded,
        undefined,
        undefined,
        signal,
      )
      turn = approvedTurn(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        grant,
      )
    } catch (error) {
      return refuse(
        error instanceof HttpError && error.status === 413 ? 413 : 400,
        "invalid_prompt",
      )
    }
    if (!turn) return refuse(400, "unsupported_prompt")
    const current = () =>
      grants.get(owner) === grant &&
      db.placement.activeByGeneration(generation)?.revision ===
        grant.revision &&
      grant.expires > Date.now() &&
      authorized() &&
      !waitingForAnswer(db.threadQuestion(owner, thread)?.state) &&
      plainPromptEligible(db, grant)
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
      const system = [
        everydayAssistant(db, owner),
        turn.batch.length ? JOINED_REPLY : "",
      ]
        .filter(Boolean)
        .join("\n\n")
      const body = JSON.stringify({
        parts: turn.parts,
        model,
        agent: DEFAULT_STEPS_AGENT,
        ...(system ? { system } : {}),
      })
      if (
        Buffer.byteLength(body) > (turn.batch.length ? maxPromptBytes : 49152)
      )
        return refuse(413, "invalid_prompt")
      if (grant.used || !source.current()) throw unavailable()
      // Spend before the first write, including the upload. A lost response can mean the turn already
      // started. The operator must reconcile it before approving a new turn.
      grant.used = true
      try {
        await controller.prompt(
          target,
          current,
          signal,
          thread,
          body,
          turn.batch,
        )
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
  // Only the operator can register a precomputed text digest. Never expose
  // the digest, login identity or assignment credentials to the page.
  function pending(owner: string) {
    const grant = grants.get(owner)
    if (!grant || grant.used || grant.expires <= Date.now()) return null
    const { thread, providerID, modelID } = grant
    const fileCount = grant.attachments.approved.length
    return { thread, providerID, modelID, ...(fileCount ? { fileCount } : {}) }
  }
  return {
    approve,
    serve,
    pending,
    approveTextHash: (
      input: Target &
        Model & { textHash: string; attachments?: readonly Attachment[] },
    ) => register(input, input.attachments),
  }
}
