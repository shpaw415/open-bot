import { describe, expect, test } from "bun:test"
import type { HubEvent, HubSocket } from "./events"
import { createSseParser, EventHub, forwardable } from "./events"
import { SessionBusyTracker } from "./session-busy"

function captureSocket(): { socket: HubSocket; frames: string[] } {
  const frames: string[] = []
  return {
    socket: {
      send(data: string) {
        frames.push(data)
      },
    },
    frames,
  }
}

function parsed(frames: string[]): { type: string; properties?: unknown }[] {
  return frames.map((frame) => JSON.parse(frame))
}

describe("sse parser", () => {
  test("parses multiple frames in one chunk", () => {
    const out: HubEvent[] = []
    const parser = createSseParser((event) => out.push(event))
    parser.push(
      'data: {"type":"session.idle","properties":{"sessionID":"s1"}}\n\ndata: {"type":"message.updated"}\n\n',
    )
    expect(out.map((event) => event.type)).toEqual([
      "session.idle",
      "message.updated",
    ])
  })

  test("reassembles frames split across chunks", () => {
    const out: HubEvent[] = []
    const parser = createSseParser((event) => out.push(event))
    parser.push('data: {"type":"session.st')
    parser.push(
      'atus","properties":{"sessionID":"s2","status":{"type":"busy"}}',
    )
    parser.push("}\n\n")
    expect(out).toEqual([
      {
        type: "session.status",
        properties: { sessionID: "s2", status: { type: "busy" } },
      },
    ])
  })

  test("supports crlf separators and multi-line data", () => {
    const out: HubEvent[] = []
    const parser = createSseParser((event) => out.push(event))
    parser.push('data: {"type":"message.updated",\r\ndata: "x":1}\r\n\r\n')
    // SSE joins data lines with \n, which stays valid JSON whitespace
    expect(out).toEqual([{ type: "message.updated", x: 1 } as HubEvent])
  })

  test("drops non-forwarded and malformed events", () => {
    const out: HubEvent[] = []
    const parser = createSseParser((event) => out.push(event))
    parser.push(
      [
        'data: {"type":"server.connected","properties":{}}',
        "",
        'data: {"type":"file.changed","properties":{}}',
        "",
        "data: not-json",
        "",
        'data: {"type":"message.part.updated","properties":{}}',
        "",
        "",
      ].join("\n"),
    )
    expect(out.map((event) => event.type)).toEqual(["message.part.updated"])
  })

  test("mixed separators, multiline data and deltas survive arbitrary chunk boundaries", () => {
    const stream = [
      'data: {"type":"session.idle"}\n\n',
      'data: {"type":"message.part.delta",\r\ndata: "properties":"é😀"}\r\n\r\n',
      'data: {"type":"file.edited"}\n\n',
    ].join("")
    for (let size = 1; size <= stream.length; size++) {
      const out: HubEvent[] = []
      const add = (event: HubEvent) => out.push(event)
      const parser = createSseParser(add, add, 64)
      for (let at = 0; at < stream.length; at += size)
        parser.push(stream.slice(at, at + size))
      expect(out).toEqual([
        { type: "session.idle" },
        { type: "message.part.delta", properties: "é😀" },
        { type: "file.edited" },
      ])
    }
  })

  test("a partial separator counts toward the limit as soon as it turns into data", () => {
    for (const suffix of ["\r", "\n", "\r\n", "\r\n\r"]) {
      const parser = createSseParser(() => {}, undefined, 4)
      parser.push(`abcd${suffix}`)
      expect(() => parser.push("e")).toThrow("Event frame too large")
    }
  })

  test("forwardable whitelist", () => {
    expect(forwardable("message.updated")).toBe(true)
    expect(forwardable("server.connected")).toBe(false)
    expect(forwardable(undefined)).toBe(false)
    expect(forwardable("file.watcher.updated")).toBe(true)
    expect(forwardable("file.edited")).toBe(true)
    // feeds the permission-asks observer (auto-reject on headless desktops)
    expect(forwardable("permission.asked")).toBe(true)
    expect(forwardable("permission.replied")).toBe(false)
  })
})

describe("event hub", () => {
  test("inventory discovers live accounts once and retires only disconnected idle pumps", async () => {
    const calls: string[] = []
    const pending = Promise.withResolvers<null>()
    const busy = new SessionBusyTracker()
    const hub = new EventHub(
      async (id) => {
        calls.push(id)
        return pending.promise
      },
      undefined,
      undefined,
      busy,
    )
    try {
      for (let i = 0; i < 1000; i++) hub.reconcileBackground(`idle${i}`, false)
      expect(hub.reconcileBackground("awake", true)).toBe(true)
      expect(hub.reconcileBackground("awake", true)).toBe(false)
      expect(calls).toEqual(["awake"])
      busy.markBusy("awake", "turn", 1)
      hub.reconcileBackground("awake", false)
      expect(hub.harnessSteps("awake")).toBeDefined()
      expect(busy.getSince("awake", "turn")).toBe(1)
      pending.resolve(null)
      await Bun.sleep(0)
      hub.reconcileBackground("awake", false)
      expect(hub.harnessSteps("awake")).toBeUndefined()
      expect(busy.getSince("awake", "turn")).toBeUndefined()
      const { socket, frames } = captureSocket()
      hub.attach(socket, "awake")
      busy.markBusy("awake", "turn", 2019)
      await Bun.sleep(0)
      hub.reconcileBackground("awake", false)
      expect(busy.getSince("awake", "turn")).toBe(2019)
      hub.emit("awake", { type: "cron.changed" })
      expect(parsed(frames)).toContainEqual({ type: "cron.changed" })
      expect(hub.reconcileBackground("awake", true)).toBe(true)
      expect(hub.reconcileBackground("awake", true)).toBe(false)
    } finally {
      pending.resolve(null)
      hub.forget("awake")
    }
  })

  test("a background observer sees emitted objects without serializing them for absent sockets", () => {
    const observed: HubEvent[] = []
    let serialized = 0
    const hub = new EventHub(
      async () => null,
      undefined,
      undefined,
      undefined,
      (_, event) => observed.push(event),
    )
    try {
      hub.ensurePump("user")
      const event = {
        type: "cron.changed",
        properties: {
          toJSON() {
            serialized++
            return {}
          },
        },
      }
      hub.emit("user", event)
      expect(observed[0]).toBe(event)
      expect(serialized).toBe(0)
      const client = captureSocket()
      hub.attach(client.socket, "user")
      hub.emit("user", event)
      hub.detach(client.socket)
      hub.emit("user", event)
      expect(serialized).toBe(1)
      expect(observed).toHaveLength(3)
    } finally {
      hub.forget("user")
    }
  })

  test("streams forwarded events and lifecycle frames to attached sockets", async () => {
    const upstream = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder()
              controller.enqueue(
                encoder.encode(
                  'data: {"type":"server.connected","properties":{}}\n\n',
                ),
              )
              setTimeout(() => {
                try {
                  controller.enqueue(
                    encoder.encode(
                      'data: {"type":"message.updated","properties":{"sessionID":"s1"}}\n\n',
                    ),
                  )
                } catch {
                  // hub already detached and cancelled the stream
                }
              }, 20)
            },
          }),
          {
            headers: { "content-type": "text/event-stream" },
          },
        ),
    })
    try {
      const hub = new EventHub(async () => ({
        base: upstream.url.origin,
        auth: "Basic dGVzdDp0ZXN0",
      }))
      const first = captureSocket()
      hub.attach(first.socket, "user-1")
      const second = captureSocket()
      hub.attach(second.socket, "user-1")
      await Bun.sleep(120)
      const types = parsed(second.frames).map((event) => event.type)
      expect(types).toContain("message.updated")
      expect(types).not.toContain("server.connected")
      // second attach sees current state; first saw the transition to up
      expect(types).toContain("opencode.up")
      expect(parsed(first.frames).map((event) => event.type)).toContain(
        "opencode.up",
      )
      // per-user isolation
      const other = captureSocket()
      hub.attach(other.socket, "user-2")
      hub.emit("user-2", { type: "cron.changed" })
      await Bun.sleep(20)
      expect(parsed(other.frames)).toContainEqual({ type: "cron.changed" })
      expect(
        parsed(second.frames).some(
          (event) => (event as { type: string }).type === "cron.changed",
        ),
      ).toBe(false)
      hub.detach(first.socket)
      hub.detach(second.socket)
      hub.detach(other.socket)
    } finally {
      upstream.stop(true)
    }
  })

  test("reports down when the desktop is not running", async () => {
    const hub = new EventHub(async () => null)
    const client = captureSocket()
    hub.attach(client.socket, "user-1")
    await Bun.sleep(10)
    expect(parsed(client.frames)).toContainEqual({ type: "opencode.down" })
    hub.detach(client.socket)
  })

  test("trims message payloads on sockets, observers keep raw events", async () => {
    const bigUrl = `data:image/png;base64,${"y".repeat(4096)}`
    const frame = `data: ${JSON.stringify({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_1",
          messageID: "msg_1",
          type: "tool",
          state: { attachments: [{ url: bigUrl }] },
        },
      },
    })}\n\n`
    const upstream = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frame))
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    try {
      const seen: { type?: unknown; properties?: unknown }[] = []
      const hub = new EventHub(
        async () => ({ base: upstream.url.origin, auth: "Basic dGVzdDp0ZXN0" }),
        (_userId, event) => {
          seen.push(event)
        },
      )
      const client = captureSocket()
      hub.attach(client.socket, "user-1")
      await Bun.sleep(120)
      const event = parsed(client.frames).find(
        (row) => row.type === "message.part.updated",
      ) as
        | {
            properties?: {
              part?: { state?: { attachments?: { url: string }[] } }
            }
          }
        | undefined
      expect(event).toBeTruthy()
      expect(event?.properties?.part?.state?.attachments?.[0].url).toBe(
        "data:truncated",
      )
      const raw = seen[0] as {
        properties?: { part?: { state?: { attachments?: { url: string }[] } } }
      }
      expect(
        raw.properties?.part?.state?.attachments?.[0].url.startsWith(
          "data:image/png;base64,",
        ),
      ).toBe(true)
      hub.detach(client.socket)
    } finally {
      upstream.stop(true)
    }
  })

  test("attach wakes a sleeping background pump immediately without waiting 60s", async () => {
    let up = false
    const upstream = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"session.idle","properties":{"sessionID":"s1"}}\n\n',
                ),
              )
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    try {
      const hub = new EventHub(async () =>
        up ? { base: upstream.url.origin, auth: "Basic dGVzdDp0ZXN0" } : null,
      )
      hub.ensurePump("user-bg")
      await Bun.sleep(40)
      up = true
      const client = captureSocket()
      hub.attach(client.socket, "user-bg")
      await Bun.sleep(150)
      const events = parsed(client.frames)
      expect(events.some((e) => e.type === "opencode.up")).toBe(true)
      expect(events.some((e) => e.type === "session.idle")).toBe(true)
      hub.forget("user-bg")
    } finally {
      upstream.stop(true)
    }
  })
})

test("the local stream releases non-success bodies without waiting for retry", async () => {
  const cancelled = Promise.withResolvers<void>()
  const remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      req.signal.addEventListener("abort", () => cancelled.resolve(), {
        once: true,
      })
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("unavailable"))
          },
        }),
        { status: 503 },
      )
    },
  })
  const hub = new EventHub(async () => ({
    base: remote.url.origin,
    auth: "fixture",
  }))
  const client = captureSocket()
  try {
    hub.attach(client.socket, "demo")
    await cancelled.promise
    expect(parsed(client.frames)).toEqual([{ type: "opencode.down" }])
  } finally {
    hub.forget("demo")
    remote.stop(true)
  }
})
