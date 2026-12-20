import type { AiConfig } from "@open-bot/ai"
import type { Db, User } from "@open-bot/db"
import { services, validProviderModelId } from "@open-bot/plugin-kit"
import {
  connectorEntries,
  inferenceChat,
  selectedService,
} from "./plugin-providers"
import { pluginEmbedding } from "./plugin-embedding"
import { managedChat, managedKey } from "./managed-ai"
import { runExternal } from "./cli-bridge/external"
import {
  resolveBrokeredModel,
  SANDBOX_BROKER_PROVIDERS,
} from "./sandbox-broker"
import { providerRequest } from "./plugin-provider-network"
import { effectiveUserKey, teamMode } from "./team"
import {
  messagesFor,
  nativePayload,
  type Payload,
  translate,
  Unsupported,
} from "./connector-protocol"

const boot = crypto.randomUUID()
export type Connected = { providerID: string; modelID: string }
export type Target = {
  provider: string
  model: string
  kind: string
  mode: string
  destination: string
  revision: string
  wire: string
  plugin?: string
  name?: string
  dimension?: number
  context?: number
  output?: number
  capabilities?: Record<string, boolean | undefined>
}
export function publicModel(t: Target) {
  const {
    provider,
    model,
    kind,
    mode,
    context,
    output,
    dimension,
    capabilities,
  } = t
  return {
    id: provider + "/" + model,
    object: "model",
    owned_by: provider,
    kind,
    execution: mode,
    capabilities: { streaming: kind === "chat", ...capabilities },
    limits: { context, output, dimension },
  }
}

function builtin(
  provider: string,
  model: string,
  destination: string,
  revision: string,
): Target {
  return {
    provider,
    model,
    kind: "chat",
    mode: "inference",
    wire: "chat/completions",
    destination,
    revision,
  }
}

// Local endpoints are configured only by the operator. Plugins cannot
// supply a URL, a header, an alternate path or a redirect.
function localTargets() {
  const rows: Target[] = []
  try {
    const config = JSON.parse(process.env.OPEN_BOT_LOCAL_CONNECTORS || "{}")
    for (const [slug, entry] of Object.entries(
      config as Record<string, Payload>,
    ).slice(0, 32)) {
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(slug) || !Array.isArray(entry?.models))
        continue
      const url = new URL(entry.baseUrl)
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        continue
      for (const model of new Set(entry.models.slice(0, 128))) {
        if (validProviderModelId(model))
          rows.push(
            builtin("local-" + slug, model, url.href.replace(/\/$/, ""), boot),
          )
      }
    }
  } catch {
    /* a broken local configuration must not affect other providers */
  }
  return rows
}

export function targets(
  db: Db,
  user: User,
  ai: AiConfig,
  connected: Connected[],
  only?: Target,
) {
  const result: Target[] =
    only && !only.plugin
      ? []
      : connectorEntries(db, user, only).filter(
          (m) => !["tts", "stt"].includes(m.kind),
        )
  if (only?.plugin) return result
  if (!only || only.provider.startsWith("local-"))
    result.push(...localTargets())
  for (const key of ["chat", "small", "vlm", "embed"] as const) {
    if (only && (only.provider !== "instance" || only.model !== key)) continue
    const spec = ai.models?.[key]
    if (!spec) continue
    result.push({
      ...builtin("instance", key, "Instance · " + spec.name, boot + spec.id),
      ...("dimension" in spec
        ? { kind: "embedding", dimension: spec.dimension }
        : {
            context: spec.context,
            output: spec.output,
            capabilities: {
              tools: true,
              vision: key === "vlm",
              reasoning: true,
            },
          }),
    })
  }
  for (const { providerID: p, modelID: m } of connected) {
    if (only && (only.provider !== p || only.model !== m)) continue
    if (
      !validProviderModelId(m) ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(p) ||
      p.startsWith("obp-") ||
      p.startsWith("local-") ||
      p === "instance" ||
      p === "desktop" ||
      p === "open-bot"
    )
      continue
    if (p === "open-bot-ai") {
      if (m.startsWith("obai-") && managedKey(db, user.id))
        result.push(
          builtin(
            p,
            m,
            "Open Bot AI",
            boot +
              teamMode(db) +
              new Bun.CryptoHasher("sha256")
                .update(managedKey(db, user.id)!)
                .digest("hex"),
          ),
        )
    } else if (
      SANDBOX_BROKER_PROVIDERS.includes(p) &&
      "brokered" in resolveBrokeredModel(db, user.id, p, m)
    ) {
      const ref = resolveBrokeredModel(db, user.id, p, m)
      if (
        "brokered" in ref &&
        !effectiveUserKey(db, user.id, p)?.baseUrl?.trim()
      )
        result.push(
          builtin(
            p,
            m,
            ref.brokered.baseURL,
            String(effectiveUserKey(db, user.id, p)?.updatedAt),
          ),
        )
      else
        result.push({ ...builtin(p, m, "Desktop · " + p, p), mode: "desktop" })
    } else
      result.push({ ...builtin(p, m, "Desktop · " + p, p), mode: "desktop" })
  }
  return result
}

export function operation(t: Target) {
  return t.kind === "chat"
    ? "chat"
    : t.kind === "embedding"
      ? "embeddings"
      : "media"
}

// Fixed program. The user approves the specific connected desktop model for
// one turn. No command line or session ID comes from the client.
const desktopTurn = `
import json, os, sys
request = json.load(sys.stdin)
prompt = "\\n\\n".join(m["role"] + ": " + m["content"] for m in request["messages"])
import tempfile
with tempfile.TemporaryFile() as f:
    f.write(prompt.encode())
    f.seek(0)
    os.dup2(f.fileno(),0)
    os.execv("/usr/local/bin/opencode",["opencode","run","--model",request["model"]])
`

export function prepareChat(t: Target, path: string, input: Payload) {
  const { model } = t
  const stream = input.stream === true
  if (input.stream !== undefined && typeof input.stream !== "boolean")
    throw new Unsupported()
  const responses = path === "/responses"
  if (!responses && path !== "/chat/completions") throw new Unsupported()
  const messages = messagesFor(input, responses)
  const caps = t.capabilities
  if (
    !Array.isArray(messages) ||
    !messages.length ||
    messages.some(
      (m) =>
        !["system", "developer", "assistant", "tool", "user"].includes(
          m?.role,
        ) ||
        (typeof m.content !== "string" &&
          !(caps?.vision && Array.isArray(m.content)) &&
          !(caps?.tools && m.tool_calls)),
    ) ||
    ((input.tools ||
      input.tool_choice ||
      messages.some((m) => m.tool_calls || m.role === "tool")) &&
      (!caps?.tools || responses)) ||
    (input.response_format && !caps?.structuredOutput) ||
    (input.reasoning_effort && !caps?.reasoning) ||
    (input.n !== undefined && input.n !== 1)
  )
    throw new Unsupported()
  const chat: Payload = { model, messages, stream }
  for (const key of [
    "tools",
    "tool_choice",
    "temperature",
    "top_p",
    "reasoning_effort",
    "response_format",
    "stop",
  ])
    if (input[key] !== undefined) chat[key] = input[key]
  if (stream) chat.stream_options = { include_usage: true }
  const limit =
    input.max_output_tokens ?? input.max_completion_tokens ?? input.max_tokens
  if (limit !== undefined) {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > (t.output ?? 10000000)
    )
      throw new Unsupported()
    chat.max_tokens = limit
  }
  if (
    t.mode !== "inference" &&
    [limit, input.temperature, input.top_p, input.stop].some(
      (v) => v !== undefined,
    )
  )
    throw new Unsupported()
  if (t.mode !== "inference" && !messages.some((m) => m.content.trim()))
    throw new Unsupported()
  return { responses, chat, messages, limit }
}

export async function invoke(
  t: Target,
  path: string,
  input: Payload,
  db: Db,
  user: User,
  ai: AiConfig,
  signal: AbortSignal,
  current: () => boolean,
) {
  const { provider, model, wire } = t
  const stream = input.stream === true
  const publicId = publicModel(t).id
  if (input.stream !== undefined && typeof input.stream !== "boolean")
    throw new Unsupported()
  if (t.kind !== "chat") {
    const route = services[t.kind as keyof typeof services]?.path
    if (path !== route || stream) throw new Unsupported()
    if (t.kind === "embedding") {
      if (t.plugin)
        return pluginEmbedding(
          new Request("http://internal/embeddings", {
            method: "POST",
            signal,
            body: JSON.stringify({ ...input, model }),
          }),
          db,
          user,
          provider,
          (database, uid, kind) =>
            selectedService(database, uid, kind, current),
        )
      const values = Array.isArray(input.input) ? input.input : [input.input]
      if (
        !values.length ||
        values.length > 256 ||
        values.some((x: unknown) => typeof x !== "string" || !x) ||
        (input.dimensions !== undefined && input.dimensions !== t.dimension) ||
        ![undefined, "float", "base64"].includes(input.encoding_format)
      )
        throw new Unsupported()
      const r = await ai.api.embed({
        model: ai.models.embed,
        input: input.input,
        signal,
      })
      const tokens = r.usage?.promptTokens ?? 0
      return Response.json({
        object: "list",
        model: publicId,
        usage: { prompt_tokens: tokens, total_tokens: tokens },
        data: r.vectors.map((v, index) => ({
          index,
          object: "embedding",
          embedding:
            input.encoding_format === "base64"
              ? Buffer.from(new Float32Array(v).buffer).toString("base64")
              : v,
        })),
      })
    }
    const service = selectedService(
      db,
      user.id,
      t.kind as keyof typeof services,
      current,
    )
    if (
      service?.id !== provider ||
      service.model !== model ||
      typeof input.prompt !== "string" ||
      !input.prompt.trim()
    )
      throw new Unsupported()
    const data = await new Response(
      await service.request({ model, prompt: input.prompt }, signal),
    ).json()
    if (typeof data?.data?.[0]?.b64_json !== "string") throw Error()
    return Response.json({
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: data.data[0].b64_json }],
    })
  }
  const { responses, chat, messages, limit } = prepareChat(t, path, input)
  if (!current()) throw Error()
  let response: Response
  if (t.plugin) {
    response = await inferenceChat(
      db,
      user,
      provider,
      nativePayload(chat, wire),
      signal,
      undefined,
      wire,
      current,
    )
  } else if (provider === "instance") {
    const key = model as "chat" | "small" | "vlm"
    const call = key === "vlm" && ai.api.vlm ? ai.api.vlm : ai.api.chat
    const result = await call.call(ai.api, {
      model: ai.models[key],
      messages,
      stream,
      tools: chat.tools,
      signal,
      maxTokens: limit,
      temperature: chat.temperature,
      topP: chat.top_p,
      stop: chat.stop,
      toolChoice: chat.tool_choice,
      reasoningEffort: chat.reasoning_effort,
    })
    response =
      "stream" in result
        ? new Response(result.stream)
        : Response.json(result.json)
  } else if (provider.startsWith("local-")) {
    response = await fetch(t.destination + "/chat/completions", {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chat),
    })
  } else if (provider === "open-bot-ai") {
    response = await managedChat(db, user, chat, signal)
  } else if (t.mode === "desktop") {
    response = new Response(
      await runExternal(
        user.id,
        {
          protocol: "cli",
          argv: ["/usr/bin/python3", "-I", "-c", desktopTurn],
        },
        { ...chat, model: publicId },
        signal,
        false,
        current,
      ),
    )
  } else {
    const ref = resolveBrokeredModel(db, user.id, provider, model)
    if (!("brokered" in ref) || ref.brokered.baseURL !== t.destination)
      throw Error()
    response = new Response(
      await providerRequest(
        t.destination.replace(/\/$/, ""),
        ref.brokered.apiKey,
        chat,
        false,
        current,
        signal,
      ),
    )
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw Error()
  }
  let budget = 16_000_000
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        budget -= chunk.byteLength
        if (budget < 0 || signal.aborted)
          throw Error("Connector interrupted")
        c.enqueue(chunk)
      },
    }),
    { signal },
  )
  return translate(new Response(bounded), wire, responses, stream, publicId)
}
