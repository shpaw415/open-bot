import { type Db, DEFAULT_AGENT_STEP_CAP, type Desktop } from "@open-bot/db"
import { retiredChatModel } from "./model-lifecycle"
import { HttpError } from "./http-error"
import { endpoint } from "./docker"
import { requireSelection, selectionError } from "./inference-selection"
import {
  codexCatalog,
  modelEfforts,
  openaiOauthBrokerActive,
  type ProviderModel,
} from "./openai-oauth-broker"

export type VariantsByModel = Map<string, string[]>

// The two desktop agents a managed thread runs on (#168). `build` carries the
// step cap; `build-unlimited` is the same agent without it, derived by the
// image entrypoint. opencode picks a turn's agent from the PROMPT body alone
// — `agent` absent means its default agent, never the one the session was
// created with (measured on 1.19.6: an unlimited-created session, prompted
// without the field, stopped at the cap and its stored agent flipped to
// `build`). So the binding lives in the control plane and rides every prompt.
export const DEFAULT_STEPS_AGENT = "build"
export const UNLIMITED_STEPS_AGENT = "build-unlimited"

// Prompt-time lookups reuse a short-lived cache so chat messages never pay an
// extra /provider round-trip. Saves clear it to re-validate immediately.
const VARIANTS_TTL_MS = 5 * 60 * 1000
const variantsCache = new Map<
  string,
  {
    at: number
    map: VariantsByModel
    openai: Map<string, ProviderModel>
  }
>()

export function clearModelVariants(userId: string) {
  variantsCache.delete(userId)
}

export function basicOpencodeAuth(password: string) {
  return {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
  }
}

// Cache the desktop's capabilities separately from the short-lived account
// catalog so switching auth never reuses another account's eligibility.
async function desktopVariants(userId: string, desktop: Desktop) {
  const cached = variantsCache.get(userId)
  if (cached && Date.now() - cached.at < VARIANTS_TTL_MS) return cached
  const base = await endpoint(userId, "opencode", 4096)
  const response = await fetch(`${base}/provider`, {
    headers: basicOpencodeAuth(desktop.opencodePassword),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`provider list failed (${response.status})`)
  const body = (await response.json()) as {
    all?: {
      id?: string
      models?: Record<string, ProviderModel | undefined>
    }[]
    connected?: unknown
  }
  // Models of providers that are not connected cannot run a prompt, so they
  // are neither effort-stampable nor valid explicit picks. A missing/empty
  // connected list (older opencode) keeps every provider, as before.
  const connected = Array.isArray(body.connected)
    ? new Set(
        body.connected.filter(
          (id): id is string => typeof id === "string" && id !== "",
        ),
      )
    : null
  const map: VariantsByModel = new Map()
  const openai = new Map<string, ProviderModel>()
  for (const provider of body.all ?? []) {
    if (!provider.id) continue
    if (connected && connected.size > 0 && !connected.has(provider.id)) continue
    for (const [modelID, info] of Object.entries(provider.models ?? {})) {
      if (provider.id === "openai") {
        // Keep only the alias mapping and effort names, not provider options.
        openai.set(modelID, {
          api: { id: info?.api?.id },
          options: { reasoningMode: info?.options?.reasoningMode },
          variants: info?.variants,
        })
      }
      map.set(`${provider.id}/${modelID}`, modelEfforts(modelID, info) ?? [])
    }
  }
  const entry = { at: Date.now(), map, openai }
  variantsCache.set(userId, entry)
  return entry
}

export async function fetchModelVariants(
  userId: string,
  desktop: Desktop,
): Promise<VariantsByModel> {
  return (await desktopVariants(userId, desktop)).map
}

async function codexVariants(db: Db, userId: string, desktop: Desktop) {
  const [catalog, { openai }] = await Promise.all([
    codexCatalog(db),
    desktopVariants(userId, desktop),
  ])
  if (!catalog) return null
  const map: VariantsByModel = new Map()
  for (const [id, info] of openai) {
    const levels = modelEfforts(id, info, catalog)
    if (levels) map.set(`openai/${id}`, levels)
  }
  return map
}

/** True when the effort is a known variant of that model. */
export function supportsEffort(
  map: VariantsByModel,
  providerID: string,
  modelID: string,
  effort: string,
) {
  return map.get(`${providerID}/${modelID}`)?.includes(effort) ?? false
}

function bodyModel(
  body: Record<string, unknown>,
): { providerID: string; modelID: string } | null {
  const model = body.model
  if (!model || typeof model !== "object" || Array.isArray(model)) return null
  const record = model as Record<string, unknown>
  const providerID = record.providerID
  const modelID = record.modelID
  if (typeof providerID !== "string" || typeof modelID !== "string") return null
  if (!providerID || !modelID) return null
  return { providerID, modelID }
}

/**
 * Stamps the desktop's saved thinking effort onto an opencode prompt body as
 * `variant`, but only when that variant exists for the turn's model (the body
 * model, else the desktop default). A confirmed retirement stops dispatch.
 * An unresolvable effort alone lets the prompt go out without one.
 */
/** One thread's explicit model + reasoning-effort pick (either half may be
 * null = desktop default). Made per council member at `ob-thread start`. */
export type ThreadModelChoice = {
  providerID: string | null
  modelID: string | null
  effort: string | null
  /** The agent the thread's prompts run on; absent = never bound (#168). */
  agent?: string | null
}

/** `--steps unlimited` (the no-cap agent) or `--steps default` (the capped one). */
export type ThreadStepsChoice = "unlimited" | "default"

/** The desktop agent a steps choice binds the thread to. */
export function stepsAgent(steps: ThreadStepsChoice): string {
  return steps === "unlimited" ? UNLIMITED_STEPS_AGENT : DEFAULT_STEPS_AGENT
}

/**
 * Checks an explicit pick against the desktop's connected models. Returns an
 * agent-facing error string, or null when usable. Brokered OpenAI needs a
 * verified account catalog. Other providers keep the boot-time fail-open
 * behavior when the desktop cannot serve its list yet.
 */
export async function validateModelChoice(
  db: Db,
  userId: string,
  choice: ThreadModelChoice | null,
): Promise<string | null> {
  if (!choice || (!choice.providerID && !choice.effort)) return null
  if (retiredChatModel(choice.providerID, choice.modelID))
    return "This chat model has retired. Choose another model."
  const unavailable = selectionError(db, userId, choice)
  if (unavailable) return unavailable
  const desktop = db.desktop(userId)
  if (!desktop) return null
  const picked =
    choice.providerID && choice.modelID
      ? { providerID: choice.providerID, modelID: choice.modelID }
      : null
  const effective =
    picked ??
    (desktop.selectedProvider && desktop.selectedModel
      ? { providerID: desktop.selectedProvider, modelID: desktop.selectedModel }
      : null)
  let map: VariantsByModel
  if (effective?.providerID === "openai" && openaiOauthBrokerActive(db)) {
    const available = await codexVariants(db, userId, desktop).catch(() => null)
    if (!available)
      return "Could not verify the ChatGPT account's Codex models. Retry `ob-thread models` or choose another provider."
    map = available
    const ref = `openai/${effective.modelID}`
    if (!map.has(ref)) {
      const alternatives = [...map]
        .filter(
          ([, levels]) => !choice.effort || levels.includes(choice.effort),
        )
        .slice(0, 3)
        .map(([name]) => name)
      return `${ref} is unavailable for Codex on this ChatGPT account. ${alternatives.length ? `Try ${alternatives.join(", ")} or run` : "Run"} \`ob-thread models\` for available choices.`
    }
  } else {
    try {
      map = await fetchModelVariants(userId, desktop)
    } catch {
      return null
    }
    if (map.size === 0) return null
  }
  if (picked && !map.has(`${picked.providerID}/${picked.modelID}`))
    return `unknown model "${picked.providerID}/${picked.modelID}" — run \`ob-thread models\` to list connected models`
  if (choice.effort && effective) {
    const variants =
      map.get(`${effective.providerID}/${effective.modelID}`) ?? null
    if (variants && !variants.includes(choice.effort)) {
      const ref = `${effective.providerID}/${effective.modelID}`
      return variants.length > 0
        ? `effort "${choice.effort}" is not available on ${ref} — levels: ${variants.join(", ")}`
        : `effort "${choice.effort}" is not available on ${ref} — that model has no reasoning effort levels`
    }
  }
  return null
}

/**
 * Stamps an explicit pick onto a prompt body. The model goes on first so the
 * saved desktop effort is still applied (and checked) against the picked
 * model; an explicit effort then wins over the saved one.
 */
export async function applyModelChoice(
  db: Db,
  userId: string,
  body: Record<string, unknown>,
  choice: ThreadModelChoice | null,
): Promise<void> {
  requireSelection(db, userId, choice)
  if (choice?.providerID && choice.modelID)
    body.model = { providerID: choice.providerID, modelID: choice.modelID }
  // The binding rides the prompt itself (see UNLIMITED_STEPS_AGENT); an agent
  // the caller already set wins.
  if (choice?.agent && !body.agent) body.agent = choice.agent
  await applyThinkingEffort(db, userId, body)
  if (choice?.effort) body.variant = choice.effort
}

/** A stored per-thread pick (`thread_models` row), halves nullable. */
export type ThreadModelRow = {
  providerId: string | null
  modelId: string | null
  effort: string | null
  agent?: string | null
}

/**
 * The agent a stored binding names, or null. Only the two desktop agents are
 * ever handed back: an unknown value is never sent upstream, where opencode
 * would refuse the whole prompt ("Agent not found").
 */
export function storedThreadAgent(row: ThreadModelRow | null): string | null {
  const agent = row?.agent
  return agent === UNLIMITED_STEPS_AGENT || agent === DEFAULT_STEPS_AGENT
    ? agent
    : null
}

/** The row as a choice; a half-written model pair is no model pick. */
export function threadModelChoice(
  row: ThreadModelRow | null,
): ThreadModelChoice | null {
  if (!row) return null
  const picked = Boolean(row.providerId && row.modelId)
  const agent = storedThreadAgent(row)
  return {
    providerID: picked ? row.providerId : null,
    modelID: picked ? row.modelId : null,
    effort: row.effort,
    ...(agent ? { agent } : {}),
  }
}

/**
 * The step cap a thread's prompts run under: `"unlimited"` when it is bound
 * to the no-cap agent, else the user's configured cap (512 by default).
 */
export function threadStepCap(
  row: ThreadModelRow | null,
  agentStepCap: number | null | undefined,
): number | "unlimited" {
  if (storedThreadAgent(row) === UNLIMITED_STEPS_AGENT) return "unlimited"
  return agentStepCap ?? DEFAULT_AGENT_STEP_CAP
}

/** The pinned binding as the model view echoes it: null = never chosen. */
export function threadStepsView(
  row: ThreadModelRow | null,
): ThreadStepsChoice | null {
  const agent = storedThreadAgent(row)
  if (agent === UNLIMITED_STEPS_AGENT) return "unlimited"
  return agent === DEFAULT_STEPS_AGENT ? "default" : null
}

/**
 * The agent a control-plane-authored prompt into `sessionId` runs on: the
 * thread's own binding, else the default capped agent. The stuck sweep's
 * wrap-up nudge uses it, so an unlimited member's wrap-up is not nudged
 * onto the capped agent (#168). The watchdog's own wrap-up deliberately
 * does not: a security stop always runs capped. Never throws on a stub db.
 */
export function threadNudgeAgent(
  db: Db,
  userId: string,
  sessionId: string,
): string {
  const row =
    typeof db.threadModel === "function"
      ? db.threadModel(userId, sessionId)
      : null
  return storedThreadAgent(row) ?? DEFAULT_STEPS_AGENT
}

/**
 * Effective model + effort for one thread: each stored half wins, the
 * other falls back to the desktop default (or team overlay — the caller
 * resolves that into `fallback`). `thread` echoes the explicit pick so
 * the UI knows which halves are pinned to this thread.
 */
export function resolveThreadModel(
  row: ThreadModelRow | null,
  fallback: {
    providerID: string | null
    modelID: string | null
    thinkingEffort: string | null
  },
): {
  providerID: string | null
  modelID: string | null
  thinkingEffort: string | null
  thread: ThreadModelChoice | null
} {
  const thread = threadModelChoice(row)
  return {
    providerID: thread?.providerID ?? fallback.providerID,
    modelID: thread?.modelID ?? fallback.modelID,
    thinkingEffort: thread?.effort ?? fallback.thinkingEffort,
    thread,
  }
}

/**
 * Dashboard prompt stamp, per thread. The stored pick fills only what
 * the body leaves open — an explicit body model (the composer's current
 * pick, possibly newer than the stored row while its save is in flight)
 * always wins. The desktop effort applies first; the thread effort then
 * overrides it, but only on a model that provably supports it (an
 * unreadable provider list fails open like validateModelChoice, since
 * the pick was validated when it was stored). Unavailable plugin pins
 * require an explicit replacement save, even for prompts carrying a model.
 */
export async function applyThreadModelChoice(
  db: Db,
  userId: string,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const row =
    sessionId && typeof db.threadModel === "function"
      ? db.threadModel(userId, sessionId)
      : null
  const choice = threadModelChoice(row)
  requireSelection(db, userId, choice)
  requireSelection(db, userId, bodyModel(body))
  // The stored agent rides this prompt too (#168): opencode reads it off the
  // body alone, and an explicit agent from the caller wins.
  if (choice?.agent && !body.agent) body.agent = choice.agent
  if (!choice) {
    await applyThinkingEffort(db, userId, body)
    return
  }
  if (choice.providerID && choice.modelID && !bodyModel(body))
    body.model = { providerID: choice.providerID, modelID: choice.modelID }
  await applyThinkingEffort(db, userId, body)
  if (!choice.effort) return
  try {
    const desktop = db.desktop(userId)
    const effective =
      bodyModel(body) ??
      (desktop?.selectedProvider && desktop.selectedModel
        ? {
            providerID: desktop.selectedProvider,
            modelID: desktop.selectedModel,
          }
        : null)
    if (desktop && effective) {
      const map = await fetchModelVariants(userId, desktop)
      const key = `${effective.providerID}/${effective.modelID}`
      if (
        map.has(key) &&
        !supportsEffort(
          map,
          effective.providerID,
          effective.modelID,
          choice.effort,
        )
      )
        return
    }
  } catch {
    // Provider list unreadable — the pick was validated at save time.
  }
  body.variant = choice.effort
}

export async function applyThinkingEffort(
  db: Db,
  userId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const desktop = db.desktop(userId)
  const model = bodyModel(body) ?? (desktop?.selectedProvider && desktop.selectedModel
    ? { providerID: desktop.selectedProvider, modelID: desktop.selectedModel }
    : null)
  if (!model) return
  if (retiredChatModel(model.providerID, model.modelID))
    throw new HttpError(409, "This chat model has retired. Choose another model.", "model_retired")
  const effort = desktop?.thinkingEffort
  if (!desktop || !effort) return
  try {
    const map =
      model.providerID === "openai" && openaiOauthBrokerActive(db)
        ? await codexVariants(db, userId, desktop)
        : await fetchModelVariants(userId, desktop)
    if (!map) return
    if (!supportsEffort(map, model.providerID, model.modelID, effort)) return
    body.variant = effort
  } catch {
    // Desktop down or provider list unavailable — send the prompt as-is.
  }
}

type MessageInfo = {
  role?: unknown
  summary?: unknown
  agent?: unknown
}

function infoAt(messages: unknown[], index: number): MessageInfo | undefined {
  const message = messages[index] as { info?: MessageInfo } | null
  return message && typeof message === "object" ? message.info : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/**
 * A user-role message opencode itself wrote mid-turn, never a person's
 * prompt: the compaction request (a `compaction` part) or the
 * auto-compaction "Continue if you have next steps…" follow-up (a
 * `synthetic` text part carrying `metadata.compaction_continue`). Both are
 * read off the 1.19.6 source (`session/compaction.ts`); the marker is
 * documented there as unstable, so its disappearance only brings back the
 * under-count below, never a false boundary. A user message that merely
 * follows a summary is NOT treated as one — after a manual /compact that is
 * the person's next real prompt.
 */
export function isCompactionUserMessage(
  messages: unknown[],
  index: number,
): boolean {
  const message = messages[index]
  if (!isRecord(message) || !Array.isArray(message.parts)) return false
  return message.parts.some((part) => {
    if (!isRecord(part)) return false
    if (part.type === "compaction") return true
    return Boolean(isRecord(part.metadata) && part.metadata.compaction_continue)
  })
}

function isTurnBoundary(messages: unknown[], index: number): boolean {
  return (
    infoAt(messages, index)?.role === "user" &&
    !isCompactionUserMessage(messages, index)
  )
}

/**
 * Steps the newest turn took: every assistant message from the user prompt
 * that started them, a mid-turn compaction's summary included. opencode
 * spends one step of the cap on that compaction and records it as a
 * summary where a main message would be (measured on 1.19.6: a 6-step cap
 * with one compaction is cut at five main messages, a 9-step cap at
 * eight; with none, exactly at the cap) — so main messages plus summaries
 * is the count that reads the cap, and skipping the summaries left a cut
 * turn one short of it, passing for a clean one. The walk keeps counting
 * across opencode's compaction messages: its counter is not reset by them.
 * Null when the list is unreadable or holds no turn. Still a lower bound:
 * pruned messages hide steps, which only keeps the check below from firing.
 */
export function turnSteps(messages: unknown): number | null {
  if (!Array.isArray(messages)) return null
  let start = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isTurnBoundary(messages, i)) {
      start = i
      break
    }
  }
  if (start === -1) return null
  let steps = 0
  for (let i = start + 1; i < messages.length; i++) {
    const info = infoAt(messages, i)
    if (info?.role !== "assistant") continue
    // The compaction's summary counts like any other assistant message:
    // it is where the step it spent was recorded.
    steps++
  }
  return steps
}

export function turnAgent(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null
  const agent = newestTurnAssistant(messages)?.agent
  return typeof agent === "string" && agent ? agent : null
}

export type StepLimitReached = { steps: number; cap: number }

/**
 * The newest assistant message of the newest turn, or null when the turn
 * holds none. Its shape decides whether the turn is over at all.
 */
function newestTurnAssistant(messages: unknown[]):
  | (MessageInfo & {
      time?: { completed?: unknown }
    })
  | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = infoAt(messages, i)
    // Any user-role message before an assistant one — a person's prompt or
    // opencode's "Continue…" right after a compaction — means nothing has
    // been answered yet: the turn is in flight, not over.
    if (info?.role === "user") return null
    if (info?.role !== "assistant" || info.summary === true) continue
    return info
  }
  return null
}

/**
 * Whether the newest turn ran to the step cap — a count, never prose. On a
 * capped agent opencode forces one last text-only step once `step >=
 * agent.steps` and records nothing else (measured on 1.19.6: finish "stop",
 * no error), so a cut turn reads as a clean `done`. What can be measured is
 * structural: a turn cannot take `cap` assistant messages without the
 * limit being in force on its last step. Not complete — an under-count
 * (pruned messages) simply does not fire, and this says nothing about a
 * turn that ended before the cap — and not perfectly sound either: the
 * comparison uses the user's cap as it stands NOW, so a turn that ended
 * cleanly under a higher cap reads as cut once the cap is lowered beneath
 * its step count (verify the deliverables either way). Only a finished
 * turn is read: in flight the count is merely partial, and a hung one may
 * never reach the step it was driving at.
 */
export function stepLimitReached(input: {
  messages: unknown
  /** What the turn ran on (`turnAgent`), when its messages record it. */
  ranAgent: string | null
  /** The thread's stored binding. */
  storedAgent: string | null
  /** The capped agent's step cap. */
  cap: number
}): StepLimitReached | null {
  if (!Number.isInteger(input.cap) || input.cap <= 0) return null
  // What ran beats what was stored: a turn on any other agent (the no-cap
  // one, a plugin agent with its own limit) has no cap of ours to reach.
  const agent = input.ranAgent ?? input.storedAgent ?? DEFAULT_STEPS_AGENT
  if (agent !== DEFAULT_STEPS_AGENT) return null
  if (!Array.isArray(input.messages)) return null
  const newest = newestTurnAssistant(input.messages)
  if (!newest || typeof newest.time?.completed !== "number") return null
  const steps = turnSteps(input.messages)
  if (steps === null || steps < input.cap) return null
  return { steps, cap: input.cap }
}
