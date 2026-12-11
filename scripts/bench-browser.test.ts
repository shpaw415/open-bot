import { describe, expect, test } from "bun:test"
import {
  devtoolsSession,
  networkRecorder,
  SEND_TIMEOUT_MS,
} from "./bench-browser"

type Event = { method: string; params: Record<string, any> }

function harness() {
  const queue: Event[] = []
  let clock = 1000
  const browser = {
    takeEvents: () => {
      const copy = queue.slice()
      queue.length = 0
      return copy
    },
  }
  const network = networkRecorder(browser, () => clock)
  return {
    queue,
    network,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

const started = (requestId: string, url: string, type: string): Event => ({
  method: "Network.requestWillBeSent",
  params: {
    requestId,
    type,
    timestamp: 1,
    request: { url },
    initiator: { type: "other" },
  },
})
const finished = (requestId: string): Event => ({
  method: "Network.loadingFinished",
  params: { requestId, timestamp: 2, encodedDataLength: 500 },
})
const data = (requestId: string): Event => ({
  method: "Network.dataReceived",
  params: { requestId, dataLength: 100 },
})

describe("networkRecorder", () => {
  test("a dedicated worker's silent script stops blocking quiet and is reported", () => {
    const { queue, network, advance } = harness()
    queue.push(
      started("doc", "https://x.test/chat", "Document"),
      finished("doc"),
      started("api", "https://x.test/api/me", "Fetch"),
      finished("api"),
      started("worker", "https://x.test/message-db/v1/worker.js", "Script"),
    )
    network.drain()
    expect(network.blocking(1_000)).toEqual(["worker"])
    advance(4_000)
    expect(network.blocking(4_000)).toEqual([])
    expect(network.unreported().map((req) => req.url)).toEqual([
      "/message-db/v1/worker.js",
    ])
    expect(network.list().map((req) => req.type)).toEqual([
      "Document",
      "Fetch",
      "Script",
    ])
  })

  test("a non-script request blocks however long it has been silent", () => {
    const { queue, network, advance } = harness()
    queue.push(
      started("doc", "https://x.test/chat", "Document"),
      finished("doc"),
      started("models", "https://x.test/api/models", "Fetch"),
    )
    network.drain()
    advance(60_000)
    expect(network.blocking(4_000)).toEqual(["models"])
    expect(network.unreported()).toEqual([])
  })

  test("a script still receiving bytes keeps blocking", () => {
    const { queue, network, advance } = harness()
    queue.push(
      started("worker", "https://x.test/message-db/v1/worker.js", "Script"),
    )
    network.drain()
    advance(3_000)
    queue.push(data("worker"))
    network.drain()
    advance(3_000)
    expect(network.blocking(4_000)).toEqual(["worker"])
    advance(4_000)
    expect(network.blocking(4_000)).toEqual([])
  })

  test("a script that reported completion blocks nothing", () => {
    const { queue, network } = harness()
    queue.push(
      started("app", "https://x.test/index-abc.js", "Script"),
      finished("app"),
    )
    network.drain()
    expect(network.inflight.size).toBe(0)
    expect(network.blocking(4_000)).toEqual([])
    expect(network.unreported()).toEqual([])
  })

  test("live streams never block and never count as activity", () => {
    const { queue, network } = harness()
    queue.push(started("events", "https://x.test/api/events?since=1", "Fetch"))
    network.drain()
    queue.push(data("events"))
    network.drain()
    expect(network.inflight.size).toBe(0)
    expect(network.blocking(4_000)).toEqual([])
    expect(network.lastActivity()).toBe(0)
    expect(network.list()).toEqual([])
  })

  test("activity follows the latest non-live network event", () => {
    const { queue, network, advance } = harness()
    expect(network.lastActivity()).toBe(0)
    queue.push(started("doc", "https://x.test/chat", "Document"))
    network.drain()
    expect(network.lastActivity()).toBe(1_000)
    advance(250)
    queue.push(data("doc"))
    network.drain()
    expect(network.lastActivity()).toBe(1_250)
  })
})

type FakeSocket = {
  onmessage: null | ((event: { data: string }) => void)
  onclose: null | (() => void)
  closed: boolean
  sent: string[]
  send(data: string): void
  close(): void
}

function socketHarness(timeoutMs = 40) {
  const socket: FakeSocket = {
    onmessage: null,
    onclose: null,
    closed: false,
    sent: [],
    send(data) {
      socket.sent.push(data)
    },
    close() {
      socket.closed = true
    },
  }
  const session = devtoolsSession(socket as unknown as WebSocket, timeoutMs)
  return { socket, session }
}

const answer = (socket: FakeSocket, id: number, result: unknown) =>
  socket.onmessage?.({ data: JSON.stringify({ id, result }) })

describe("devtoolsSession", () => {
  test("an answer resolves its call and other messages queue as events", async () => {
    const { socket, session } = socketHarness()
    const call = session.send("Page.navigate", { url: "https://x.test/" })
    const id = JSON.parse(socket.sent[0]).id
    socket.onmessage?.({
      data: JSON.stringify({ method: "Page.loadEventFired", params: {} }),
    })
    answer(socket, id, { frameId: "f" })
    expect(await call).toEqual({ id, result: { frameId: "f" } })
    expect(session.takeEvents().map((event) => event.method)).toEqual([
      "Page.loadEventFired",
    ])
    expect(session.takeEvents()).toEqual([])
  })

  test("a closed socket fails the calls still waiting", async () => {
    const { socket, session } = socketHarness()
    const call = session.send("Runtime.evaluate", { expression: "1" })
    socket.onclose?.()
    await expect(call).rejects.toThrow("DevTools socket closed")
  })

  test("an answer that never comes times out", async () => {
    const { session } = socketHarness()
    await expect(
      session.send("Runtime.evaluate", { expression: "1" }),
    ).rejects.toThrow("Runtime.evaluate: DevTools did not answer within 0.04s")
  })

  test("the default wait is thirty seconds and close closes the socket", () => {
    expect(SEND_TIMEOUT_MS).toBe(30_000)
    const { socket, session } = socketHarness()
    session.close()
    expect(socket.closed).toBe(true)
  })
})
