import { WORKSPACE_LIMITS, workspaceBytes } from "./workspace-bytes"
import { workspaceMediaPath } from "./workspace-path"

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i

export const IMAGE_REPLY =
  "When you generate or show an image, save a unique PNG under /home/agent/workspace and include ![short description](/home/agent/workspace/name.png) in the final message. The chat renders that image. Never overwrite a file you already showed in chat — when modifying an image, save the result under a NEW filename (e.g. name-v2.png) and embed that. Do not paste base64 or only name the path."

export function workspaceImagePath(raw: string): string | null {
  return workspaceMediaPath(raw, IMAGE_EXT)
}

export function decodeWorkspaceImage(payload: unknown): {
  bytes: Uint8Array
  mime: string
} | null {
  const bytes = workspaceBytes(payload, WORKSPACE_LIMITS.image)
  if (!bytes) return null
  const mime = imageMime(bytes)
  if (!mime) return null
  return { bytes, mime }
}

export function workspaceImageResponse(payload: unknown): Response | null {
  const decoded = decodeWorkspaceImage(payload)
  if (!decoded) return null
  return new Response(decoded.bytes as unknown as BodyInit, {
    headers: {
      "content-type": decoded.mime,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  })
}

function imageMime(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return "image/png"
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return "image/jpeg"
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  )
    return "image/gif"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp"
  return null
}
