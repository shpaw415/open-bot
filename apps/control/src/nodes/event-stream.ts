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
export async function connectEvents(
  stream: Stream,
  password: string,
  signal: AbortSignal,
) {
  const socket = new Duplex({
    read() {
      void stream.read().then(
        (bytes) => this.push(bytes),
        () => this.destroy(unavailable()),
      )
    },
    write(bytes, _encoding, done) {
      void stream.write(bytes).then(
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
      path: "/event",
      method: "GET",
      headers: { authorization: `Basic ${auth}`, accept: "text/event-stream" },
      signal,
    })
    // Refusals and revocation can destroy an unread body before its async
    // iterator takes ownership. Keep disposal errors local to the stream.
    response.body.on("error", () => {})
    const mime = response.headers["content-type"]
    if (
      response.statusCode !== 200 ||
      typeof mime !== "string" ||
      mime.split(";")[0].trim().toLowerCase() !== "text/event-stream" ||
      response.headers["content-encoding"]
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
