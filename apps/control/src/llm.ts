import { serviceBroker } from "./managed-services"
import { createHash } from "node:crypto"
import { type AiConfig, AiError, resolvePublicModel } from "@open-bot/ai"
import type { Db, UsageKind } from "@open-bot/db"
import {
  handleOpenAiBroker,
  type OpenAiBrokerOptions,
} from "./openai-oauth-broker"
import { sandboxBrokerCall } from "./sandbox-broker"
import { resolveQuota } from "./team"
import { managedChat } from "./managed-ai"
import { inferenceChat } from "./plugin-providers"
import { pluginEmbedding } from "./plugin-embedding"
import { pluginMedia, meshTasks } from "./plugin-media"
import { readUsage, type TokenUsage, teeUsage } from "./usage"

/** Sandbox broker token → the live sandbox row, or null. A sandbox token
 * is a credential for this broker ONLY (chat completions + model list);
 * it must never resolve anywhere else in the control plane, and it dies
 * the moment the sandbox leaves starting/running (destroy = revoked). */
export function sandboxFromBrokerToken(db: Db, token: string) {
  if (!token) return null
  const hash = createHash("sha256").update(token).digest("hex")
  const row = db.sandboxByTokenHash?.(hash) ?? null
  if (!row) return null
  if (row.state !== "running" && row.state !== "starting") return null
  return row
}

export async function handleLlm(
  req: Request,
  url: URL,
  ai: AiConfig,
  db: Db,
  brokerOptions?: OpenAiBrokerOptions,
) {
  if (url.pathname.startsWith("/llm/managed/")) return serviceBroker(req, db, url)
  const plugin = /^\/llm\/v1\/plugins\/(obp-[a-z0-9-]+)\/(chat\/completions|messages|responses)$/.exec(url.pathname)
  const apiKey = plugin?.[2] === "messages" ? req.headers.get("x-api-key") : null
  const token = apiKey ?? (req.headers.get("authorization") ?? "").replace(
    /^Bearer\s+/i,
    "",
  )
  if (!token) return Response.json({ error: "unauthorized" }, { status: 401 })
  let userId = db.userIdByLlmToken(token)
  let sandbox = null as ReturnType<typeof sandboxFromBrokerToken>
  if (!userId) {
    sandbox = sandboxFromBrokerToken(db, token)
    if (sandbox) userId = sandbox.userId
  }
  if (!userId) return Response.json({ error: "unauthorized" }, { status: 401 })
  if (sandbox) {
    const allowedPath =
      (req.method === "GET" && url.pathname === "/llm/v1/models") ||
      (req.method === "POST" && url.pathname === "/llm/v1/chat/completions")
    if (!allowedPath)
      return Response.json({ error: "sandbox_forbidden" }, { status: 403 })
    if (Date.now() >= sandbox.expiresAt)
      return Response.json({ error: "sandbox_expired" }, { status: 403 })
  }
  const account = db.userById(userId)
  if (!account || account.disabled) {
    return Response.json({ error: "account disabled" }, { status: 403 })
  }
  if (sandbox) db.updateSandboxThread(sandbox.id, { lastActiveAt: Date.now() })
  else db.touchDesktop(userId)
  const quota =
    account.role !== "admin" ? resolveQuota(db, userId, Date.now()) : null
  if (quota?.over && quota.behavior === "block") {
    return Response.json(
      { error: "weekly quota reached", quota },
      { status: 429 },
    )
  }
  const quotaWarn = quota?.over === true
  const record = (kind: UsageKind, usage: TokenUsage | null) => {
    try {
      db.recordUsage({
        userId,
        createdAt: Date.now(),
        kind,
        promptTokens: usage?.promptTokens ?? 0,
        completionTokens: usage?.completionTokens ?? 0,
        totalTokens:
          usage?.totalTokens ??
          (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
      })
    } catch {
      // the ledger must not fail the proxy
    }
  }

  if (req.method === "GET" && url.pathname === "/llm/v1/models") {
    return Response.json({
      object: "list",
      data: (["chat", "small", "embed", "vlm"] as const).map((id) => ({
        id,
        object: "model",
        owned_by: "open-bot",
      })),
    })
  }

  if (req.method !== "POST")
    return Response.json({ error: "not found" }, { status: 404 })
  if (!sandbox) {
    if (url.pathname === "/llm/v1/meshy") return meshTasks(req, db, account)
    const media = /^\/llm\/v1\/plugin-media\/([^/]+)$/.exec(url.pathname)?.[1]
    if (media === "image" || media === "video" || media === "model3d")
      return pluginMedia(req, db, account, media)
    const embedding = /^\/llm\/v1\/plugins\/(obp-[a-z0-9-]+)\/embeddings$/.exec(url.pathname)
    if (embedding) {
      const result = await pluginEmbedding(req, db, account, embedding[1])
      if (result.ok) record("embed", readUsage(await result.clone().json()))
      return result
    }
  }
  if (url.pathname === "/llm/openai/v1/responses") {
    return handleOpenAiBroker(
      req,
      db,
      quotaWarn,
      (usage) => record("chat", usage),
      brokerOptions,
    )
  }
  const body = (await req.json()) as Record<string, unknown>
  if (!sandbox && (plugin || (url.pathname === "/llm/v1/chat/completions" && typeof body.model === "string" && body.model.startsWith("obai-")))) {
    const response = plugin ? await inferenceChat(db, account, plugin[1], body, req.signal, undefined, plugin[2])
      : await managedChat(db, account, body).catch(() => null)
    if (!response) return Response.json({ error: "Open-bot AI unavailable" }, { status: 502 })
    if (!response.ok) return response
    const headers = new Headers(response.headers)
    if (quotaWarn) headers.set("x-open-bot-quota", "warn")
    if (body.stream && response.body) {
      const teed = teeUsage(response.body)
      void teed.usage.then(usage => record("chat", usage))
      return new Response(teed.stream, { headers })
    }
    const data = await response.json()
    record("chat", readUsage(data))
    return Response.json(data, { headers: quotaWarn ? { "x-open-bot-quota": "warn" } : {} })
  }
  const which = resolvePublicModel(
    typeof body.model === "string" ? body.model : undefined,
    ai,
  )

  try {
    if (url.pathname === "/llm/v1/embeddings") {
      const embed = await ai.api.embed({
        model: ai.models.embed,
        input: body.input as string | string[],
      })
      record("embed", {
        promptTokens: embed.usage?.promptTokens ?? 0,
        completionTokens: 0,
        totalTokens: embed.usage?.promptTokens ?? 0,
      })
      return Response.json({
        object: "list",
        model: "embed",
        data: embed.vectors.map((embedding, index) => ({
          object: "embedding",
          index,
          embedding,
        })),
        usage: {
          prompt_tokens: embed.usage?.promptTokens ?? 0,
          total_tokens: embed.usage?.promptTokens ?? 0,
        },
      })
    }
    if (url.pathname !== "/llm/v1/chat/completions") {
      return Response.json({ error: "not found" }, { status: 404 })
    }
    // A brokered sandbox never touches the instance api: the control
    // plane calls the profile's provider with the vault key itself.
    const brokered = sandbox ? sandboxBrokerCall(db, sandbox) : null
    if (brokered && "error" in brokered)
      return Response.json({ error: brokered.error }, { status: 502 })
    const selected =
      brokered?.model ??
      (which === "vlm"
        ? ai.models.vlm
        : which === "small"
          ? ai.models.small
          : ai.models.chat)
    const call = brokered
      ? brokered.api.chat.bind(brokered.api)
      : which === "vlm" && ai.api.vlm
        ? ai.api.vlm.bind(ai.api)
        : ai.api.chat.bind(ai.api)
    const result = await call({
      model: selected,
      messages: (body.messages as []) ?? [],
      stream: Boolean(body.stream),
      tools: body.tools,
      toolChoice: body.tool_choice,
      reasoningEffort:
        typeof body.reasoning_effort === "string"
          ? body.reasoning_effort
          : undefined,
    })
    if ("stream" in result) {
      const teed = teeUsage(result.stream)
      void teed.usage.then((usage) => record(which, usage))
      return new Response(teed.stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          ...(quotaWarn ? { "x-open-bot-quota": "warn" } : {}),
        },
      })
    }
    record(which, readUsage(result.json))
    return quotaWarn
      ? Response.json(result.json, {
          headers: { "x-open-bot-quota": "warn" },
        })
      : Response.json(result.json)
  } catch (error) {
    const status = error instanceof AiError ? error.status : 502
    const message = error instanceof Error ? error.message : "upstream failed"
    return Response.json({ error: message }, { status })
  }
}
