// OpenCode sends a base64 envelope. The assigned file reader already has
// verified bytes. Apply the same size and content checks to either source.
export function workspaceBytes(
  payload: unknown,
  limit: number,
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
  if (typeof body.content !== "string" || !body.content) return null
  const content = body.content.replace(/\s/g, "")
  if (content.length > Math.ceil((limit * 4) / 3) + 8) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return null
  const bytes = new Uint8Array(Buffer.from(content, "base64"))
  if (bytes.length === 0 || bytes.length > limit) return null
  return bytes
}
