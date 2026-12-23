import { expect } from "bun:test"
import type { Db } from "@open-bot/db"
import { type Assignment, binding } from "./protocol"
import type { Service } from "./route-protocol"
import { desktopRoutes } from "./routes"
import type { Peer } from "./ssh"

type Stream = Awaited<ReturnType<ReturnType<typeof desktopRoutes>["open"]>>

async function receive(stream: Stream, until?: string) {
  const parts: Uint8Array[] = []
  while (true) {
    const bytes = await stream.read()
    if (!bytes) break
    parts.push(bytes)
    if (until && Buffer.concat(parts).includes(until)) break
  }
  return Buffer.concat(parts)
}

export async function verifyRoutes(
  store: Db["placement"],
  row: Assignment,
  peer: (service: Service) => Peer,
) {
  const { owner, generation } = row
  let permitted = true
  const abort = new AbortController()
  const access = {
    owner,
    generation,
    signal: abort.signal,
    authorized: () => permitted,
  }
  const router = desktopRoutes(store, (node, digest, service) => {
    expect(node).toBe(row.node)
    expect(digest).toBe(binding(row))
    return peer(service)
  })
  const open = (service: Service) => router.open({ ...access, service })
  try {
    const wrong = desktopRoutes(store, () => peer("chat"))
    await expect(wrong.open({ ...access, service: "memory" })).rejects.toThrow()
    wrong.shutdown()
    for (const [service, path, auth] of [
      ["chat", "/session/demo/prompt_async", "Authorization: Basic fixture"],
      ["memory", "/api/v1/search/find", "X-API-Key: fixture"],
    ] as const) {
      const stream = await open(service)
      const body = "hello".repeat(20000)
      const head = `POST ${path} HTTP/1.1\r\nHost: localhost\r\n${auth}\r\nContent-Length: ${body.length}\r\n\r\n`
      await stream.write(Buffer.from(head + body.slice(0, 50000)))
      await stream.write(Buffer.from(body.slice(50000)))
      const reply = await receive(stream)
      expect(reply.toString().startsWith("HTTP/1.1 200")).toBe(true)
      expect(reply.toString().endsWith(`${service}:${body}`)).toBe(true)
    }
    const screen = await open("screen")
    await screen.write(
      Buffer.from(
        "GET /websockify?token=raw HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      ),
    )
    expect((await receive(screen, "\r\n\r\n")).toString()).toStartWith(
      "HTTP/1.1 101",
    )
    await screen.write(Buffer.from([130, 131, 1, 2, 3, 4, 1, 253, 131]))
    expect((await receive(screen)).subarray(0, 5)).toEqual(
      Buffer.from([130, 3, 0, 255, 128]),
    )
    async function events() {
      const stream = await open("chat")
      await stream.write(
        Buffer.from(
          "GET /event HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic fixture\r\n\r\n",
        ),
      )
      expect((await receive(stream, "connected\n\n")).toString()).toContain(
        "data: connected",
      )
      return stream
    }
    const first = await events()
    const waiting = first.read()
    permitted = false
    await expect(waiting).rejects.toThrow()
    permitted = true
    const second = await events()
    abort.abort()
    await expect(second.write(Buffer.from("x"))).rejects.toThrow()
  } finally {
    router.shutdown()
  }
}
