import { isDeepStrictEqual } from "node:util"
import type { AiConfig } from "@open-bot/ai"
import type { Db } from "@open-bot/db"
import { resolveQuota } from "../team"
import { readUsage } from "../usage"
import { unavailable } from "./protocol"
import { type SandboxGrant, sandboxSnapshot } from "./sandbox-grant"

export type CompletionApproval = {
  ai: AiConfig
  turn?: true
  model: "chat" | "small"
  prompt: string
}

// This exact HTTP body is all the sandbox can request. No tool arguments,
// streams, history or provider selection from a guest cross the lease.
export function completionBody({
  model,
  prompt,
}: Pick<CompletionApproval, "model" | "prompt">) {
  if (
    (model !== "chat" && model !== "small") ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    Buffer.byteLength(prompt) > 2048
  )
    throw unavailable()
  sandboxSnapshot(prompt)
  return JSON.stringify({
    model,
    messages: [{ role: "user", content: prompt }],
    stream: false,
  })
}

// Bind a reservation to the same in-process provider, even if a different
// service advertises an identical model. A restart requires a fresh grant.
const providers = new WeakMap<
  AiConfig,
  { api: AiConfig["api"]; chat: AiConfig["api"]["chat"]; id: string }
>()
function providerIdentity(ai: AiConfig) {
  const prior = providers.get(ai)
  const { api } = ai
  if (prior && prior.api === api && prior.chat === api.chat) return prior.id
  const id = crypto.randomUUID()
  providers.set(ai, { api, chat: api.chat, id })
  return id
}

export function completionPin(approval: CompletionApproval) {
  if (approval.turn !== undefined && approval.turn !== true) throw unavailable()
  const requestHash = sandboxSnapshot(completionBody(approval)).inputHash
  const model = approval.ai.models[approval.model]
  if (
    !model?.id ||
    typeof model.id !== "string" ||
    typeof approval.ai.api.chat !== "function"
  )
    throw unavailable()
  return {
    ...(approval.turn ? { turn: true as const } : {}),
    requestHash,
    modelHash: sandboxSnapshot(
      JSON.stringify([providerIdentity(approval.ai), model]),
    ).inputHash,
  }
}

// The SSH renewal loop must stay responsive while the provider is busy.
// The first poll consumes the call. Subsequent polls can only await that
// call, and delivery consumes the result even if its acknowledgement is lost.
export function completionBroker(
  db: Db,
  grant: SandboxGrant,
  approval: CompletionApproval,
  signal: AbortSignal,
) {
  const { owner } = grant.assignment
  const { ai, model, prompt } = approval
  const api = ai.api
  const chat = api.chat
  const selected = structuredClone(ai.models[model])
  const current = () =>
    !signal.aborted &&
    approval.ai === ai &&
    ai.api === api &&
    api.chat === chat &&
    isDeepStrictEqual(completionPin(approval), grant.completion)
  if (!current()) throw unavailable()
  let state: "new" | "waiting" | "failed" | "sent" = "new"
  let payload: string | undefined
  let deadline = Infinity
  async function dispatch() {
    const user = db.userById(owner)
    if (!user || user.disabled || user.mustChangePassword) throw unavailable()
    const quota =
      user.role === "admin" ? null : resolveQuota(db, owner, Date.now())
    if (quota?.over && quota.behavior === "block") throw unavailable()
    const result = await chat.call(api, {
      model: selected,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      maxTokens: 512,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    })
    if ("stream" in result) {
      void result.stream.cancel().catch(() => {})
      throw unavailable()
    }
    const usage = readUsage(result.json)
    if (usage)
      db.recordUsage({
        userId: owner,
        kind: model,
        createdAt: Date.now(),
        ...usage,
      })
    const data = result.json as {
      choices?: {
        finish_reason?: unknown
        message?: {
          role?: unknown
          content?: unknown
          tool_calls?: unknown
          function_call?: unknown
        }
      }[]
    }
    const message = data?.choices?.[0]?.message
    if (
      !Array.isArray(data?.choices) ||
      data.choices.length !== 1 ||
      message?.role !== "assistant" ||
      (data.choices[0].finish_reason !== undefined &&
        data.choices[0].finish_reason !== "stop") ||
      message.tool_calls != null ||
      message.function_call != null ||
      typeof message.content !== "string"
    )
      throw unavailable()
    payload = sandboxSnapshot(message.content).payload
  }
  return {
    current,
    poll() {
      if (
        !current() ||
        state === "failed" ||
        state === "sent" ||
        performance.now() >= deadline
      )
        return null
      if (state === "new") {
        state = "waiting"
        deadline = performance.now() + 15000
        void dispatch().catch(() => {
          state = "failed"
        })
      }
      if (!payload) return "wait"
      state = "sent"
      return payload
    },
  }
}
