import { isConfiguredToken } from "./auth"
export type AiModelInfo = {
  id: string
  execution: "inference" | "sandbox" | "desktop"
  kind: string
  capabilities: Record<string, boolean>
  limits: { context?: number; output?: number; dimension?: number }
}
export type AiSelection = {
  kind?: string
  requires?: string[]
  execution?: AiModelInfo["execution"]
}
export type AiRequest = { model: string; [key: string]: unknown }
export interface PluginAi {
  models(): Promise<AiModelInfo[]>
  select(filter: AiSelection): Promise<AiModelInfo>
  chat(
    input: AiRequest,
  ): Promise<{
    choices: { message: { content: string | null; tool_calls?: unknown } }[]
  }>
  responses(input: AiRequest): Promise<{ output: unknown[] }>
  embed(input: AiRequest): Promise<{ data: { embedding: number[] | string }[] }>
  media(
    kind: "image" | "video" | "model3d",
    input: AiRequest,
  ): Promise<{ data: { b64_json: string }[] }>
  usage(): Promise<{ model: string; calls: number; tokens: number }[]>
}

export function aiClient(
  control: string | undefined,
  token: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): PluginAi {
  async function request(path: string, input?: AiRequest) {
    if (!control || !isConfiguredToken(token))
      throw Error("AI requires an owner route on an installed plugin")
    if (input?.stream) throw Error("Use the OpenAI endpoint for streaming")
    const res = await send(new URL("/api/ai/v1/" + path, control), {
      method: input ? "POST" : "GET",
      signal,
      redirect: "error",
      headers: {
        "x-open-bot-page-token": token,
        "content-type": "application/json",
      },
      body: input ? JSON.stringify(input) : undefined,
    })
    if (!res.ok)
      throw Error(
        "AI request failed (" + res.status + "). Check Config → Providers.",
      )
    return res.json()
  }
  const models = async (): Promise<AiModelInfo[]> =>
    (await request("models")).data
  return {
    models,
    async select(f) {
      const model = (await models()).find(
        (m) =>
          m.kind === (f.kind ?? "chat") &&
          (!f.execution || m.execution === f.execution) &&
          (f.requires ?? []).every((k) => m.capabilities[k] === true),
      )
      if (!model) throw Error("No compatible AI grant")
      return model
    },
    chat: (input) => request("chat/completions", input),
    responses: (input) => request("responses", input),
    embed: (input) => request("embeddings", input),
    media: (kind, input) =>
      request(
        { image: "images", video: "videos", model3d: "models3d" }[kind] +
          "/generations",
        input,
      ),
    usage: async () => (await request("usage")).data,
  }
}
