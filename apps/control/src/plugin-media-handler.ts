import type { Db, User } from "@open-bot/db"
import { decodeWorkspaceImage } from "./workspace-image"
import { decodeWorkspaceVideo } from "./workspace-video"
import { decodeWorkspaceModel3d } from "./workspace-model3d"

type Kind = "image" | "video" | "model3d"

async function boundedJson(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let text = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      limit -= value.byteLength
      if (limit < 0) throw Error("oversized JSON")
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// The viewer must not be handed a model that loads external buffers or textures.
function embeddedGlb(bytes: Buffer) {
  if (bytes.length < 20 || bytes.readUInt32LE(8) !== bytes.length ||
      bytes.toString("latin1", 16, 20) !== "JSON") return false
  const end = 20 + bytes.readUInt32LE(12)
  if (end > bytes.length || end % 4) return false
  const gltf = JSON.parse(bytes.toString("utf8", 20, end), (key, value) => {
    if (key === "uri" && !(typeof value === "string" && value.startsWith("data:"))) {
      throw Error("external resource")
    }
    return value
  })
  return gltf?.asset?.version === "2.0"
}

function media(kind: Kind, content: unknown) {
  if (typeof content !== "string" || content.length % 4) return null
  const payload = { type: "binary", encoding: "base64", content }
  const decoded = kind === "image" ? decodeWorkspaceImage(payload)
    : kind === "video" ? decodeWorkspaceVideo(payload) : decodeWorkspaceModel3d(payload)
  if (!decoded) return null
  const bytes = Buffer.from(decoded.bytes.buffer, decoded.bytes.byteOffset, decoded.bytes.byteLength)
  if (bytes.toString("base64") !== content) return null
  switch (decoded.mime) {
    case "image/png":
      if (bytes.readUInt32BE(4) !== 0x0d0a1a0a) return null
      break
    case "image/jpeg":
    case "image/webp":
      break
    case "video/mp4": {
      const size = bytes.readUInt32BE(0)
      if (size < 16 || size > bytes.length || !/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(bytes.toString("latin1", 8, 12))) return null
      break
    }
    case "model/gltf-binary":
      if (!embeddedGlb(bytes)) return null
      break
    default: return null
  }
  return new Response(new Uint8Array(bytes), { headers: {
    "content-type": decoded.mime, "cache-control": "no-store", "x-content-type-options": "nosniff",
  } })
}

type Service = {
  model: string
  request(body: Record<string, unknown> | FormData, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>
}

export async function handlePluginMedia(req: Request, db: Db, user: User, kind: Kind,
  select: (db: Db, uid: string, kind: Kind, edit: boolean) => Service | null | Promise<Service | null>,
): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405 })
  if (user.disabled) return new Response(null, { status: 403 })
  const body = req.body && await boundedJson(req.body, kind === "image" ? 9 * 1024 * 1024 : 65536).catch(() => null)
  const edit = kind === "image" && typeof body?.image === "string"
  const valid = edit ? Object.keys(body).every(k => ["image", "mask", "prompt"].includes(k)) &&
    (body.mask === undefined || typeof body.mask === "string") : Object.keys(body ?? {}).length === 1
  if (typeof body?.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 65500 || !valid) {
    return Response.json({ error: "invalid_media_prompt" }, { status: 400 })
  }
  try {
    const service = await select(db, user.id, kind, edit)
    if (edit && !service) return Response.json({ error: "image_edit_unavailable" }, { status: 409 })
    if (service === null) return new Response(null, {
      status: 204, headers: { "x-open-bot-media": "fallback", "cache-control": "no-store" },
    })
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(540_000)])
    signal.throwIfAborted()
    const stream = await service.request({ model: service.model, ...body }, signal)
    const result = await boundedJson(stream, 16_000_000)
    signal.throwIfAborted()
    const response = Array.isArray(result?.data) && media(kind, result.data[0]?.b64_json)
    if (response) return response
  } catch {
    // Stale selection, provider errors and malformed media are terminal. Never echo upstream text.
  }
  return Response.json({ error: "plugin_media_unavailable" }, { status: 502 })
}
