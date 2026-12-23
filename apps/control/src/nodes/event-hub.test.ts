import { expect, test } from "bun:test"
import { createSseParser } from "../events"
import { desktopCoordinator } from "./coordinator"
import { desktopEventHub } from "./event-hub"
import { account } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { connectEvents } from "./service-http"

const head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
const frame = (file: string) =>
  `data: {"type":"file.edited","properties":{"file":"${file}"}}\n\n`
function pipe() {
  const request = Promise.withResolvers<string>()
  const closed = Promise.withResolvers<void>()
  let chunk = Promise.withResolvers<Uint8Array | null>()
  const stream = {
    async read() {
      const next = await chunk.promise
      chunk = Promise.withResolvers()
      return next
    },
    async write(bytes: Uint8Array) {
      request.resolve(Buffer.from(bytes).toString())
    },
    close() {
      chunk.resolve(null)
      closed.resolve()
    },
  }
  return {
    stream,
    request: request.promise,
    closed: closed.promise,
    send(text: string) {
      chunk.resolve(Buffer.from(text))
    },
  }
}

test("only authenticated event responses are consumed and HTTP redirects are never followed", async () => {
  for (const header of [
    "HTTP/1.1 302 Found\r\nLocation: http://example.invalid/\r\n\r\n",
    "HTTP/1.1 401 Unauthorized\r\nContent-Length: 4\r\n\r\ndead",
    "HTTP/1.1 302 Found\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ndead\r\n",
    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n",
    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Encoding: gzip\r\n\r\n",
  ]) {
    const p = pipe()
    const connected = connectEvents(
      p.stream,
      "fixture",
      new AbortController().signal,
    )
    const request = await p.request
    expect(request).toStartWith("GET /event HTTP/1.1")
    expect(request.toLowerCase()).not.toContain("cookie:")
    p.send(header)
    await expect(connected).rejects.toThrow("Desktop supervisor unavailable")
    await p.closed
  }
})

test("aborting a pending event connection releases the SSH stream", async () => {
  const p = pipe()
  const abort = new AbortController()
  const result = connectEvents(p.stream, "fixture", abort.signal)
  await p.request
  abort.abort()
  await expect(result).rejects.toThrow()
  await p.closed
})

test("bounded SSE frames reject complete or unterminated oversized records", () => {
  for (const end of ["", "\r\n\r\n"]) {
    const parser = createSseParser(() => {}, undefined, 64)
    parser.push("a".repeat(63))
    expect(() => parser.push(`bb${end}`)).toThrow()
  }
})

test("a shared event pump checks each dashboard session and discards retired bytes", async () => {
  const { db, store, request, close } = fixture()
  const first = pipe()
  const second = pipe()
  let generation = "wake1"
  let opened = 0
  let commands = 0
  const coordinator = desktopCoordinator(store, {
    approved: () => true,
    lifecycle: () => {
      commands++
      throw Error("passive stream attempted wake")
    },
    password: () => "fixture",
    routes: {
      async open(route) {
        opened++
        expect(route.service).toBe("chat")
        return (opened === 1 ? first : second).stream
      },
      shutdown() {
        first.stream.close()
        second.stream.close()
      },
    },
  })
  const hub = desktopEventHub(db, coordinator, () => generation)
  const got = Promise.withResolvers<void>()
  const reconnected = Promise.withResolvers<void>()
  const lost = Promise.withResolvers<void>()
  const captured: string[] = []
  const revoked: string[] = []
  const closed: number[] = []
  const socket = {
    data: account(db, "alice", "good"),
    send(value: string) {
      captured.push(value)
      if (value.includes("fresh")) got.resolve()
      if (value.includes("replacement")) reconnected.resolve()
      if (
        value.includes("opencode.down") &&
        captured.some((t) => t.includes("fresh"))
      )
        lost.resolve()
    },
  }
  try {
    expect(
      coordinator.events({ owner: "alice", generation }, () => true),
    ).toBeNull()
    store.started("node", generation)
    hub.attach(
      {
        data: account(db, "alice", "expired"),
        send: (v) => revoked.push(v),
        close: (code) => closed.push(code ?? 0),
      },
      "alice",
    )
    hub.attach(socket, "alice")
    hub.attach(
      {
        data: account(db, "bob"),
        send: () => {
          throw Error("wrong owner")
        },
        close: (code) => closed.push(code ?? 0),
      },
      "alice",
    )
    await first.request
    db.deleteSession("expired")
    first.send(head + frame("fresh"))
    await got.promise
    expect(phase(revoked)).toEqual(["opencode.down"])
    expect(closed).toEqual([1008, 1008])
    expect(opened).toBe(1)
    generation = "wake2"
    expect(hub.harnessSteps("alice")).toBeUndefined()
    first.send(frame("stale"))
    await lost.promise
    await first.closed
    expect(captured.join("")).not.toContain("stale")
    store.stop("node", "wake1")
    store.removed("node", "wake1")
    store.reserve({ ...request, generation }, ["node"])
    store.started("node", generation)
    const tab = { data: account(db, "alice", "tab"), send() {} }
    hub.attach(tab, "alice")
    await second.request
    second.send(head + frame("replacement"))
    await reconnected.promise
    expect(opened).toBe(2)
    hub.detach(socket)
    expect(hub.harnessSteps("alice")).toBeDefined()
    hub.detach(tab)
    await second.closed
    expect(hub.harnessSteps("alice")).toBeUndefined()
    expect(commands).toBe(0)
  } finally {
    hub.forget("alice")
    await coordinator.shutdown()
    close()
  }
})

function phase(frames: string[]) {
  return frames.map((value) => JSON.parse(value).type)
}

test("a response revoked before iteration closes without an unhandled body error", async () => {
  const p = pipe()
  const connecting = connectEvents(
    p.stream,
    "fixture",
    new AbortController().signal,
  )
  await p.request
  p.send(head + frame("discarded"))
  const response = await connecting
  response.close()
  await p.closed
  await Bun.sleep(1)
})

test("a record exactly at the cap survives every separator split", () => {
  const raw = frame("limit").trimEnd()
  for (const end of ["\n\n", "\r\n\r\n"]) {
    for (let split = 0; split <= end.length; split++) {
      const types: string[] = []
      const parser = createSseParser(
        (event) => types.push(event.type),
        undefined,
        raw.length,
      )
      parser.push(raw + end.slice(0, split))
      parser.push(end.slice(split))
      expect(types).toEqual(["file.edited"])
    }
  }
})
