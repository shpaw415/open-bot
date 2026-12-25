import { readBoundedBytes } from "./body-limit"
import { HttpError } from "./http-error"
import {
  type WORKSPACE_LIMITS,
  workspaceEnvelopeLimit,
} from "./workspace-bytes"

export function liveWorkspaceKind(pathname: string) {
  switch (pathname) {
    case "/api/workspace/image":
      return "image"
    case "/api/workspace/video":
      return "video"
    case "/api/workspace/model3d":
      return "model3d"
    case "/api/workspace/file":
      return "file"
    default:
      return null
  }
}

// A size check on the decoded file alone would let an unbounded desktop
// response reach the JSON parser. Cancel refused bodies even when a status
// or Content-Length check rejected them before the reader took the stream.
export function fetchWorkspaceContent(
  url: string,
  headers: HeadersInit,
  kind: keyof typeof WORKSPACE_LIMITS,
  requestSignal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(30_000)
  const signal = requestSignal
    ? AbortSignal.any([requestSignal, timeout])
    : timeout
  return fetchWorkspaceJson(url, headers, workspaceEnvelopeLimit(kind), signal)
}

export async function fetchWorkspaceJson(
  url: string,
  headers: HeadersInit,
  maxBytes: number,
  signal: AbortSignal,
) {
  const upstream = await fetch(url, {
    headers,
    signal,
    redirect: "error",
  }).catch(() => {
    if (signal.aborted) return null
    throw new HttpError(502, "could not read the file", "workspace_read_failed")
  })
  if (!upstream) return null
  try {
    if (!upstream.ok) return null
    const bytes = await readBoundedBytes(
      upstream,
      maxBytes,
      undefined,
      undefined,
      signal,
    )
    return { payload: JSON.parse(new TextDecoder().decode(bytes)) as unknown }
  } catch {
    return { payload: null }
  } finally {
    if (!upstream.bodyUsed) void upstream.body?.cancel().catch(() => {})
  }
}

export function missingWorkspaceFile() {
  return Response.json(
    { error: "not found" },
    {
      status: 404,
      headers: { "cache-control": "private, no-store" },
    },
  )
}
