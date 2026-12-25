import type { Socket } from "node:net"
import { Duplex } from "node:stream"
// Bun substitutes its own client for the bare specifier. Use the installed
// HTTP parser and its custom connector explicitly.
import { Client } from "undici/index.js"
import { unavailable } from "./protocol"
import type { desktopRoutes } from "./routes"
import { maxPromptBytes } from "./uploads"

type Stream = Awaited<ReturnType<ReturnType<typeof desktopRoutes>["open"]>>

// Undici handles chunked transfer encoding and response framing on the
// approved SSH channel. No DNS, TCP listener, redirects or connection reuse.
export function serviceClient(
  stream: Stream,
  signal: AbortSignal,
  maxResponseSize: number,
  current?: () => boolean,
) {
  let wrote = false
  async function writeChunk(bytes: Uint8Array) {
    wrote = false
    for (let offset = 0; offset < bytes.length; offset += 65536) {
      if (signal.aborted || (current && !current())) throw unavailable()
      await stream.write(bytes.subarray(offset, offset + 65536))
    }
    wrote = true
  }
  const socket = new Duplex({
    allowHalfOpen: false,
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
    maxResponseSize,
    webSocket: { maxPayloadSize: 2 * 1024 * 1024, maxFragments: 128 },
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
  return { client, close, flushed: () => wrote && socket.writableLength === 0 }
}

async function request(
  stream: Stream,
  credential: string | { key: string; peer: string },
  signal: AbortSignal,
  path: string,
  accept: "text/event-stream" | "application/json",
  post?: { body: string; current: () => boolean },
) {
  const memory = typeof credential !== "string"
  const { client, close, flushed } = serviceClient(
    stream,
    signal,
    memory
      ? maxMemoryBytes
      : accept === "application/json"
        ? maxHistoryBytes
        : -1,
    post?.current,
  )
  try {
    if (signal.aborted || !(memory ? credential.key : credential))
      throw unavailable()
    const headers: Record<string, string> = { accept }
    if (memory) {
      headers.authorization = `Bearer ${credential.key}`
      headers["x-api-key"] = credential.key
      headers["x-openviking-actor-peer"] = credential.peer
    } else {
      headers.authorization = `Basic ${Buffer.from(`opencode:${credential}`).toString("base64")}`
    }
    if (post) headers["content-type"] = "application/json"
    const response = await client.request({
      path,
      method: post ? "POST" : "GET",
      idempotent: false,
      ...(post ? { body: post.body } : {}),
      headers,
      signal,
    })
    // Refusals and revocation can destroy an unread body before its async
    // iterator takes ownership. Keep disposal errors local to the stream.
    response.body.on("error", () => {})
    if (post) {
      // A peer can answer while the headers are still being written. A 204
      // only acknowledges a turn after the entire queued body was flushed.
      if (!flushed() || signal.aborted || !post.current()) throw unavailable()
    }
    if (post && !memory) {
      if (
        response.statusCode !== 204 ||
        response.headers["transfer-encoding"] !== undefined ||
        (response.headers["content-length"] !== undefined &&
          response.headers["content-length"] !== "0")
      )
        throw unavailable()
      return { status: response.statusCode, body: response.body, close }
    }
    const mime = response.headers["content-type"]
    if (
      (response.statusCode !== 200 &&
        !(memory && response.statusCode >= 400 && response.statusCode < 600)) ||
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
    return { status: response.statusCode, body: response.body, close }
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

const maxMemoryBytes = 1024 * 1024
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
  return readJson(
    await request(stream, password, signal, path, "application/json"),
    signal,
    maxHistoryBytes,
  )
}

export async function findMemory(
  stream: Stream,
  credential: { key: string; peer: string },
  signal: AbortSignal,
  body: string,
  current: () => boolean,
) {
  const reply = await request(
    stream,
    credential,
    signal,
    "/api/v1/search/find",
    "application/json",
    { body, current },
  )
  return {
    status: reply.status,
    body: await readJson(reply, signal, maxMemoryBytes),
  }
}

async function readJson(
  { body, close }: Awaited<ReturnType<typeof request>>,
  signal: AbortSignal,
  limit: number,
) {
  try {
    let size = 0
    const chunks: Buffer[] = []
    for await (const chunk of body) {
      size += chunk.length
      if (size > limit || signal.aborted) throw unavailable()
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
  if (
    !/^ses_[\w-]{1,128}$/.test(thread) ||
    Buffer.byteLength(body) > maxPromptBytes
  )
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

// A dedicated unauthenticated loopback service. Never forward a browser
// path, credentials, headers, redirects or any part of a failed response.
const maxFrameBytes = 2 * 1024 * 1024
export async function readStaticFrame(
  stream: Stream,
  signal: AbortSignal,
  current: () => boolean,
) {
  const { client, close } = serviceClient(
    stream,
    signal,
    maxFrameBytes,
    current,
  )
  try {
    const { statusCode, headers, body } = await client.request({
      method: "GET",
      path: "/",
      headers: { accept: "text/html" },
      signal,
      idempotent: false,
    })
    body.on("error", () => {})
    const mime = headers["content-type"]
    if (
      statusCode !== 200 ||
      typeof mime !== "string" ||
      !/^text\/html(?:\s*;\s*charset=utf-8)?$/i.test(mime) ||
      headers["content-encoding"] !== undefined ||
      headers["content-range"] !== undefined ||
      (headers["content-length"] === undefined &&
        headers["transfer-encoding"]?.toString().toLowerCase() !== "chunked")
    )
      throw unavailable()
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of body) {
      size += chunk.length
      if (size > maxFrameBytes || signal.aborted || !current())
        throw unavailable()
      chunks.push(chunk)
    }
    if (!size || signal.aborted || !current()) throw unavailable()
    const bytes = Buffer.concat(chunks, size)
    new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return bytes
  } finally {
    close()
  }
}

// Only a private page server on the dedicated page route. A hook never
// inherits a browser header, a daemon credential or a redirect target.
export type PageServer = { token: string; ownerToken: string }
export type PageHook = PageServer & { path: string; body: string }

export function hookPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= 200 &&
    /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path)
  )
}

export function hookCredentials(server: PageServer) {
  return (
    typeof server.token === "string" &&
    /^[0-9a-f]{64}$/.test(server.token) &&
    typeof server.ownerToken === "string" &&
    /^[0-9a-f]{64}$/.test(server.ownerToken) &&
    server.ownerToken !== server.token
  )
}

export async function submitPageHook(
  stream: Stream,
  signal: AbortSignal,
  current: () => boolean,
  delivery: PageHook,
) {
  const { client, close, flushed } = serviceClient(
    stream,
    signal,
    1024,
    current,
  )
  try {
    if (
      !hookCredentials(delivery) ||
      !hookPath(delivery.path) ||
      !delivery.body ||
      Buffer.byteLength(delivery.body) > 1024 ||
      signal.aborted ||
      !current()
    )
      throw unavailable()
    const { statusCode, headers, body } = await client.request({
      method: "POST",
      path: delivery.path,
      headers: {
        "content-type": "application/json",
        "x-open-bot-page-token": delivery.token,
        "x-open-bot-owner-token": delivery.ownerToken,
      },
      body: delivery.body,
      signal,
      idempotent: false,
    })
    body.on("error", () => {})
    if (
      !flushed() ||
      signal.aborted ||
      !current() ||
      statusCode !== 204 ||
      headers["transfer-encoding"] !== undefined ||
      (headers["content-length"] !== undefined &&
        headers["content-length"] !== "0")
    )
      throw unavailable()
  } finally {
    close()
  }
}
