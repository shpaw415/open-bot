import { WORKSPACE_LIMITS, workspaceBytes } from "./workspace-bytes"
import { workspaceMediaPath } from "./workspace-path"

const VIDEO_EXT = /\.(mp4|webm)$/i

export const VIDEO_REPLY =
  "When you generate a video, save it under /home/agent/workspace and include ![short description](/home/agent/workspace/name.mp4) in the final message. The chat embeds that video. Never overwrite a file you already showed in chat — when regenerating, save the result under a NEW filename (e.g. name-v2.mp4) and embed that. Do not paste base64 or only name the path."

export function workspaceVideoPath(raw: string): string | null {
  return workspaceMediaPath(raw, VIDEO_EXT)
}

export function decodeWorkspaceVideo(payload: unknown): {
  bytes: Uint8Array
  mime: string
} | null {
  const bytes = workspaceBytes(payload, WORKSPACE_LIMITS.video)
  if (!bytes) return null
  const mime = videoMime(bytes)
  if (!mime) return null
  return { bytes, mime }
}

export function workspaceVideoResponse(payload: unknown): Response | null {
  const decoded = decodeWorkspaceVideo(payload)
  if (!decoded) return null
  return new Response(decoded.bytes as unknown as BodyInit, {
    headers: {
      "content-type": decoded.mime,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "accept-ranges": "none",
    },
  })
}

function videoMime(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  )
    return "video/mp4"
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  )
    return "video/webm"
  return null
}
