import type { RoomClientFrame } from "../../../packages/plugin-kit/src/worker-room"

export const target = { plugin: "live-room", revision: "a".repeat(32) }
export const period = crypto.randomUUID()

export function wire() {
  const sockets: MockSocket[] = []
  class MockSocket {
    static OPEN = 1
    readyState = 1
    sent: RoomClientFrame[] = []
    onmessage!: (event: { data: string }) => void
    onclose!: (event: { code: number }) => void
    constructor(
      readonly url: string,
      public protocol: string,
    ) {
      sockets.push(this)
    }
    send(data: string) {
      this.sent.push(JSON.parse(data))
    }
    close() {
      this.readyState = 3
    }
    receive(data: unknown) {
      this.onmessage({ data: JSON.stringify(data) })
    }
    hello(fields: { period?: string; revision?: string } = {}) {
      this.receive({
        type: "hello",
        connection: crypto.randomUUID(),
        revision: target.revision,
        period,
        ...fields,
      })
    }
    ready(sequence: number) {
      this.receive({ type: "ready", sequence })
    }
    connect() {
      this.hello()
      this.receive({ type: "projection", sequence: 2, count: 7, cursor: "two" })
      this.ready(2)
    }
    batch(sequence: number, value: number) {
      this.receive({
        type: "batch",
        sequence,
        events: [{ type: "count", value }],
        cursor: `cursor-${sequence}`,
      })
    }
  }
  return { sockets, Socket: MockSocket as unknown as typeof WebSocket }
}
