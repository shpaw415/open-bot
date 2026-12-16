import type { Db, User, VikingProvider } from "@open-bot/db"
import { selectedService } from "./plugin-providers"

function validDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65536
}

// Runtime only. Keep the saved endpoint and credentials available to a custom
// VLM, but never copy the service's request closure into desktop config.
export function personalVikingEmbedding(db: Db, uid: string, saved: VikingProvider, select = selectedService) {
  const service = select(db, uid, "embedding")
  if (!service) return saved
  if (!validDimension(service.dimension)) throw Error("Invalid plugin embedding dimension")
  return {
    ...saved,
    ...(saved.vlmSource === "opencode" ? {
      embedProvider: "local" as const, apiKey: "", baseURL: "", embedAccountId: "",
    } : {}),
    pluginEmbeddingId: service.id,
    embedModel: service.model,
    embedDimension: service.dimension,
  }
}

async function boundedJson(stream: ReadableStream<Uint8Array>, limit: number) {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let text = ""
  for await (const chunk of stream) {
    limit -= chunk.byteLength
    if (limit < 0) throw Error("Embedding payload too large")
    text += decoder.decode(chunk, { stream: true })
  }
  return JSON.parse(text + decoder.decode())
}

function failure(status: number, message: string) {
  return Response.json({ error: { message } }, { status })
}

export async function pluginEmbedding(
  req: Request, db: Db, user: User, id: string, select = selectedService,
): Promise<Response> {
  const body = req.body && await boundedJson(req.body, 1_048_576).catch(() => null)
  const inputs = Array.isArray(body?.input) ? body.input : [body?.input]
  if (!inputs.length || inputs.length > 256 ||
    !inputs.every((item: unknown) => typeof item === "string" && item.length > 0) ||
    typeof body.model !== "string" || !body.model ||
    ![undefined, "float", "base64"].includes(body.encoding_format) ||
    Object.keys(body).some(key => !["model", "input", "dimensions", "encoding_format"].includes(key))) {
    return failure(400, "Invalid embedding request")
  }

  // Resolve after reading the body, immediately before dispatch. An old
  // container must not follow a changed selection, even for same-name models.
  let service
  try {
    service = select(db, user.id, "embedding")
  } catch {
    return failure(409, "Check the embedding selection in Config → Providers")
  }
  if (!service || service.id !== id || body.model !== service.model ||
    !validDimension(service.dimension) ||
    (body.dimensions !== undefined && body.dimensions !== service.dimension)) {
    return failure(409, "Embedding selection changed; restart the desktop")
  }

  try {
    const stream = await service.request({
      model: service.model, input: body.input, encoding_format: "float",
    }, req.signal)
    const result = await boundedJson(stream, 16_777_216)
    if (!Array.isArray(result?.data) || result.data.length !== inputs.length || result.error ||
      (result.model !== undefined && result.model !== service.model)) throw Error()
    const data = new Array(inputs.length)
    for (const row of result.data) {
      const { index, embedding } = row
      if (!Number.isInteger(index) || index < 0 || index >= data.length || data[index] ||
        !Array.isArray(embedding) || embedding.length !== service.dimension ||
        !embedding.every((x: unknown) => typeof x === "number" && Number.isFinite(Math.fround(x)))) throw Error()
      // The Python OpenAI SDK requests base64 by default (little-endian float32).
      data[index] = {
        object: "embedding", index,
        embedding: body.encoding_format === "base64"
          ? Buffer.from(new Float32Array(embedding).buffer).toString("base64") : embedding,
      }
    }
    const usage = result.usage
    return Response.json({ object: "list", model: service.model, data,
      ...(Number.isSafeInteger(usage?.prompt_tokens) && usage.prompt_tokens >= 0 &&
        Number.isSafeInteger(usage.total_tokens) && usage.total_tokens >= usage.prompt_tokens
        ? { usage: { prompt_tokens: usage.prompt_tokens, total_tokens: usage.total_tokens } } : {}),
    })
  } catch {
    return failure(502, "Embedding provider failed or returned invalid vectors")
  }
}
