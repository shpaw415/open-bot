export class HttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, message: string, code = "http_error") {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.code = code
  }
}

export type ThreadFolderContext = {
  id: string
  name: string
}

export type ThreadProjectContext = {
  id: string
  slug: string
  name: string
  inherited: boolean
}

export type ThreadContext = {
  id: string
  title: string
  persona: string | null
  folder: ThreadFolderContext | null
  project: ThreadProjectContext | null
}

function safeDecode(raw: string | null): string {
  if (!raw) return ""
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * Parses thread context headers injected by plugin-frame-bridge.
 * Only title, persona, folder, and project-name are percent-encoded.
 */
export function parseThreadHeaders(headers: Headers): ThreadContext | null {
  const id = headers.get("x-open-bot-thread")?.trim() ?? ""
  if (!id) return null
  const title = safeDecode(headers.get("x-open-bot-thread-title"))
  const personaRaw = safeDecode(headers.get("x-open-bot-thread-persona"))
  const persona = personaRaw || null

  const folderId = headers.get("x-open-bot-thread-folder-id")?.trim() ?? ""
  const folderName = safeDecode(headers.get("x-open-bot-thread-folder"))
  const folder =
    folderId || folderName ? { id: folderId, name: folderName } : null

  const projectSlug = headers.get("x-open-bot-thread-project")?.trim() ?? ""
  const projectId = headers.get("x-open-bot-thread-project-id")?.trim() ?? ""
  const projectName = safeDecode(headers.get("x-open-bot-thread-project-name"))
  const inherited =
    headers.get("x-open-bot-thread-project-inherited") === "1" ||
    headers.get("x-open-bot-thread-project-inherited") === "true"
  const project = projectSlug
    ? {
        id: projectId,
        slug: projectSlug,
        name: projectName,
        inherited,
      }
    : null

  return { id, title, persona, folder, project }
}

export async function readBoundedText(
  req: Request,
  maxBytes: number,
): Promise<string> {
  const contentLength = req.headers.get("content-length")
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, "request body too large", "payload_too_large")
    }
  }
  const reader = req.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new HttpError(413, "request body too large", "payload_too_large")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged)
}

export async function readBoundedJson<T = unknown>(
  req: Request,
  maxBytes = 1_048_576,
): Promise<T> {
  const raw = await readBoundedText(req, maxBytes)
  if (!raw.trim()) {
    throw new HttpError(400, "invalid JSON body", "invalid_json")
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new HttpError(400, "invalid JSON body", "invalid_json")
  }
}

export type SseWriter = {
  send(data: unknown, event?: string, id?: string): void
  comment(text: string): void
  close(): void
  readonly signal: AbortSignal
}

export type SseOptions = {
  heartbeatMs?: number
}

export type SseCleanup = (() => void) | undefined

export type SseProducer = (
  writer: SseWriter,
) => SseCleanup | void | Promise<SseCleanup | void>

export function createSseResponse(
  producer: SseProducer,
  parentSignal: AbortSignal,
  opts: SseOptions = {},
): Response {
  const encoder = new TextEncoder()
  const ac = new AbortController()
  const onParentAbort = () => ac.abort(parentSignal.reason)
  if (parentSignal.aborted) {
    ac.abort(parentSignal.reason)
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true })
  }

  let closed = false
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let cleanup: SseCleanup
  let streamController: ReadableStreamDefaultController<Uint8Array> | null =
    null

  const teardown = () => {
    if (closed) return
    closed = true
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    parentSignal.removeEventListener("abort", onParentAbort)
    if (!ac.signal.aborted) ac.abort()
    const fn = cleanup
    cleanup = undefined
    if (typeof fn === "function") {
      try {
        fn()
      } catch {
        // Ignore cleanup errors during stream teardown.
      }
    }
    try {
      streamController?.close()
    } catch {
      // Stream may already be closed/cancelled.
    }
  }

  const enqueue = (text: string) => {
    if (closed || !streamController) return
    try {
      streamController.enqueue(encoder.encode(text))
    } catch {
      teardown()
    }
  }

  const writer: SseWriter = {
    send(data: unknown, event?: string, id?: string) {
      let frame = ""
      if (id !== undefined)
        frame += `id: ${String(id).replace(/[\r\n]/g, "")}\n`
      if (event !== undefined)
        frame += `event: ${String(event).replace(/[\r\n]/g, "")}\n`
      const serialized =
        typeof data === "string" ? data : (JSON.stringify(data) ?? "null")
      for (const line of serialized.split(/\r?\n/)) {
        frame += `data: ${line}\n`
      }
      frame += "\n"
      enqueue(frame)
    },
    comment(text: string) {
      enqueue(`: ${text.replace(/[\r\n]/g, " ")}\n\n`)
    },
    close() {
      teardown()
    },
    signal: ac.signal,
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      if (ac.signal.aborted) {
        teardown()
        return
      }
      ac.signal.addEventListener("abort", teardown, { once: true })
      const heartbeatMs = opts.heartbeatMs ?? 25_000
      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          writer.comment("ping")
        }, heartbeatMs)
        heartbeatTimer.unref?.()
      }
      Promise.resolve()
        .then(() => producer(writer))
        .then((fn) => {
          if (closed) {
            if (typeof fn === "function") fn()
          } else if (typeof fn === "function") {
            cleanup = fn
          }
        })
        .catch(() => {
          teardown()
        })
    },
    cancel() {
      teardown()
    },
  })

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  })
}
