import { type Assignment, unavailable } from "./protocol"
import type { ReadinessService } from "./route-protocol"
import type { desktopRoutes, Route } from "./routes"

const paths = {
  chat: "/global/health",
  screen: "/vnc.html",
  memory: "/health",
} as const

export function readinessServices(row: Assignment): ReadinessService[] {
  return row.volumes.length === 3
    ? ["chat", "screen", "memory"]
    : ["chat", "screen"]
}

// A single fixed GET per fresh connection. Only the bounded response head
// matters. Never follow redirects, reuse the socket or forward the response.
export async function probeDesktop(
  routes: Pick<ReturnType<typeof desktopRoutes>, "open">,
  access: Pick<Route, "owner" | "generation" | "authorized">,
  service: ReadinessService,
  password: () => string,
) {
  const signal = AbortSignal.timeout(10000)
  const stream = await routes.open({ ...access, service, signal })
  try {
    const headers = [
      `GET ${paths[service]} HTTP/1.1`,
      "Host: localhost",
      "Connection: close",
    ]
    if (service === "chat") {
      const secret = password()
      if (!secret || typeof secret !== "string") throw unavailable()
      const auth = Buffer.from(`opencode:${secret}`).toString("base64")
      headers.push(`Authorization: Basic ${auth}`)
    }
    await stream.write(Buffer.from(`${headers.join("\r\n")}\r\n\r\n`))
    const head = Buffer.alloc(16384)
    let length = 0
    while (length < head.length) {
      const bytes = await stream.read()
      if (!bytes?.length) break
      const start = Math.max(0, length - 3)
      length += Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).copy(head, length)
      const end = head.subarray(0, length).indexOf("\r\n\r\n", start)
      if (end < 0) continue
      const [status, ...fields] = head.toString("latin1", 0, end).split("\r\n")
      if (
        /^HTTP\/1\.[01] 200 [\x20-\x7e]*$/.test(status) &&
        fields.every((field) =>
          /^[!#$%&'*+.^_`|~0-9a-zA-Z-]+:[\t\x20-\x7e\x80-\xff]*$/.test(field),
        )
      )
        return
      break
    }
    throw unavailable()
  } finally {
    stream.close()
  }
}
