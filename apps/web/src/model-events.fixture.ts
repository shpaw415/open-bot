export function modelEvents() {
  const original = globalThis.WebSocket
  let socket: Socket | undefined
  class Socket {
    onmessage?: (event: { data: string }) => void
    constructor() { socket = this }
    close() {}
  }
  Object.assign(globalThis, { WebSocket: Socket })
  return {
    changed() { socket?.onmessage?.({ data: JSON.stringify({ type: "models.changed" }) }) },
    restore() { globalThis.WebSocket = original },
  }
}
