export const WORKSPACE_LIMITS = {
  image: 8 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  model3d: 50 * 1024 * 1024,
  file: 25 * 1024 * 1024,
} as const

// Generic files and vault items are identified by their bytes. Decode the
// envelope once, then give the same bytes to each per-format size/magic check.
const MAX_BINARY_BYTES = Math.max(...Object.values(WORKSPACE_LIMITS))

// Allow MIME line wrapping (including escaped CRLF in JSON) and metadata.
// Bound even whitespace before handing the string to the native decoder.
function encodedLimit(limit: number) {
  const base64 = Math.ceil(limit / 3) * 4
  return base64 + Math.ceil(base64 / 16) + 64 * 1024
}

export function workspaceEnvelopeLimit(kind: keyof typeof WORKSPACE_LIMITS) {
  // A text file can have one six-byte JSON escape per UTF-8 byte.
  return kind === "file"
    ? Math.max(
        encodedLimit(MAX_BINARY_BYTES),
        6 * WORKSPACE_LIMITS.file + 64 * 1024,
      )
    : encodedLimit(WORKSPACE_LIMITS[kind])
}

// OpenCode sends a base64 envelope. The assigned file reader already has
// verified bytes. Apply the same size and content checks to either source.
export function workspaceBytes(
  payload: unknown,
  limit = MAX_BINARY_BYTES,
): Uint8Array | null {
  if (payload instanceof Uint8Array)
    return payload.byteLength && payload.byteLength <= limit ? payload : null
  if (!payload || typeof payload !== "object") return null
  const body = payload as {
    type?: unknown
    content?: unknown
    encoding?: unknown
  }
  if (body.type !== "binary" || body.encoding !== "base64") return null
  const content = body.content
  if (
    typeof content !== "string" ||
    !content ||
    content.length > encodedLimit(limit)
  )
    return null
  try {
    const bytes = Uint8Array.fromBase64(content)
    return bytes.length && bytes.length <= limit ? bytes : null
  } catch {
    return null
  }
}

export function workspaceText(payload: unknown): Uint8Array | null {
  if (!payload || typeof payload !== "object") return null
  const body = payload as { type?: unknown; content?: unknown }
  if (body.type !== "text") return null
  const content = body.content
  if (
    typeof content !== "string" ||
    !content ||
    content.length > WORKSPACE_LIMITS.file ||
    Buffer.byteLength(content) > WORKSPACE_LIMITS.file
  )
    return null
  return new TextEncoder().encode(content)
}
