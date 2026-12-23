import type { Socket } from "node:net"
import { Duplex } from "node:stream"
// Bun substitutes its own client for the bare specifier. Use the installed
// HTTP parser and its custom connector explicitly.
import { Client } from "undici/index.js"
import { unavailable } from "./protocol"
import type { desktopRoutes } from "./routes"

type Stream = Awaited<ReturnType<ReturnType<typeof desktopRoutes>["open"]>>

// Undici handles chunked transfer encoding and response framing on the
// approved SSH channel. No DNS, TCP listener, redirects or connection reuse.
async function request(
  stream: Stream,
  password: string,
  signal: AbortSignal,
  path: string,
  accept: "text/event-stream" | "application/json",
  prompt?: { body: string; current: () => boolean },
) {
  let wrote = false
  async function writeChunk(bytes: Uint8Array) {
    wrote = false
    if (prompt && (!prompt.current() || signal.aborted)) throw unavailable()
    await stream.write(bytes)
    wrote = true
  }
  const socket = new Duplex({
    read() {
      void stream.read().then(
        (bytes) => this.push(bytes),
        () => this.destroy(unavailable()),
      )
    },
    write(bytes, _encoding, done) {
      void writeChunk(bytes).then(
        () => done(),
        () => done(unavailable()),
      )
    },
    destroy(error, done) {
      stream.close()
      done(error)
    },
  })
  let used = false
  const client = new Client("http://localhost", {
    pipelining: 0,
    headersTimeout: 10000,
    bodyTimeout: 60000,
    maxHeaderSize: 16384,
    maxResponseSize: accept === "application/json" ? maxHistoryBytes : -1,
    connect(_options, done) {
      // The connector expects a net.Socket, but HTTP/1.1 consumes only
      // the Duplex interface. Complete asynchronously like a real connect.
      queueMicrotask(() => {
        if (used || signal.aborted || socket.destroyed)
          return done(unavailable(), null)
        used = true
        done(null, socket as Socket)
      })
    },
  })
  const close = () => {
    socket.destroy()
    void client.destroy().catch(() => {})
  }
  try {
    if (!password || signal.aborted) throw unavailable()
    const auth = Buffer.from(`opencode:${password}`).toString("base64")
    const response = await client.request({
      path,
      method: prompt ? "POST" : "GET",
      idempotent: false,
      ...(prompt ? { body: prompt.body } : {}),
      headers: {
        authorization: `Basic ${auth}`,
        accept,
        ...(prompt ? { "content-type": "application/json" } : {}),
      },
      signal,
    })
    // Refusals and revocation can destroy an unread body before its async
    // iterator takes ownership. Keep disposal errors local to the stream.
    response.body.on("error", () => {})
    if (prompt) {
      // A peer can answer while the headers are still being written. A 204
      // only acknowledges a turn after the entire queued body was flushed.
      if (
        !wrote ||
        socket.writableLength !== 0 ||
        response.statusCode !== 204 ||
        response.headers["transfer-encoding"] !== undefined ||
        (response.headers["content-length"] !== undefined &&
          response.headers["content-length"] !== "0") ||
        signal.aborted ||
        !prompt.current()
      )
        throw unavailable()
      return { body: response.body, close }
    }
    const mime = response.headers["content-type"]
    if (
      response.statusCode !== 200 ||
      typeof mime !== "string" ||
      mime.split(";")[0].trim().toLowerCase() !== accept ||
      response.headers["content-encoding"] !== undefined ||
      (accept === "application/json" &&
        (response.headers["content-range"] !== undefined ||
          (response.headers["content-length"] === undefined &&
            response.headers["transfer-encoding"]?.toString().toLowerCase() !==
              "chunked")))
    ) {
      response.body.destroy()
      throw unavailable()
    }
    return { body: response.body, close }
  } catch {
    close()
    throw unavailable()
  }
}

export function connectEvents(
  stream: Stream,
  password: string,
  signal: AbortSignal,
) {
  return request(stream, password, signal, "/event", "text/event-stream")
}

export type HistoryQuery =
  | { kind: "sessions" }
  | { kind: "status" }
  | { kind: "messages"; session: string }

const maxHistoryBytes = 16 * 1024 * 1024

export async function readHistory(
  stream: Stream,
  password: string,
  signal: AbortSignal,
  query: HistoryQuery,
) {
  const path =
    query.kind === "messages" && /^ses_[\w-]{1,128}$/.test(query.session)
      ? `/session/${query.session}/message`
      : query.kind === "sessions"
        ? "/session"
        : query.kind === "status"
          ? "/session/status"
          : null
  if (!path) throw unavailable()
  const { body, close } = await request(
    stream,
    password,
    signal,
    path,
    "application/json",
  )
  try {
    let size = 0
    const chunks: Buffer[] = []
    for await (const chunk of body) {
      size += chunk.length
      if (size > maxHistoryBytes || signal.aborted) throw unavailable()
      chunks.push(chunk)
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, size),
    )
    return JSON.parse(text) as unknown
  } finally {
    close()
  }
}

// Only accept the daemon's async acknowledgement. Never retry a POST or
// propagate response headers, body or diagnostic text to the dashboard.
export async function submitPrompt(
  stream: Stream,
  password: string,
  signal: AbortSignal,
  thread: string,
  body: string,
  current: () => boolean,
) {
  if (!/^ses_[\w-]{1,128}$/.test(thread) || Buffer.byteLength(body) > 49152)
    throw unavailable()
  const response = await request(
    stream,
    password,
    signal,
    `/session/${thread}/prompt_async`,
    "application/json",
    { body, current },
  )
  response.close()
}
