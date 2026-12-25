export type ViewerEvent =
  | { type: "key"; key: string }
  | { type: "paste"; text: string }
  | { type: "focus"; id: string }
  | { type: "pointer"; x: number; y: number }
  | { type: "scroll"; dy: number }
export type ViewerFrame = {
  sequence: number
  image: string
  width: number
  height: number
  generation: string
  controls: {
    id: string
    label: string
    role: "button" | "username" | "password" | "code"
    focused?: boolean
    x: number
    y: number
    width: number
    height: number
  }[]
}

// Only accept one full-sized Tight JPEG rectangle from the approved target.
function jpeg(data: ArrayBuffer, width: number, height: number) {
  const view = new DataView(data)
  if (
    data.byteLength > 2_000_000 ||
    view.getUint32(0) !== 1 ||
    view.getUint32(4) !== 0 ||
    view.getUint16(8) !== width ||
    view.getUint16(10) !== height ||
    view.getInt32(12) !== 7 ||
    view.getUint8(16) !== 0x90
  )
    throw Error()
  let i = 17,
    size = 0
  for (let shift = 0; shift <= 14; shift += 7) {
    const b = view.getUint8(i++)
    size |= (shift === 14 ? b : b & 127) << shift
    if (b < 128) break
  }
  if (size !== data.byteLength - i || view.getUint16(i) !== 0xffd8)
    throw Error()
  const bytes = new Uint8Array(data, i)
  let s = ""
  for (let n = 0; n < size; n += 8192)
    s += String.fromCharCode(...bytes.subarray(n, n + 8192))
  return btoa(s)
}
export function connectWebsiteViewer(
  ticket: string,
  render: (frame: ViewerFrame) => void,
  ended: (reason: "changed" | "disconnected") => void,
) {
  const url = new URL("/api/questions/website-viewer", window.location.href)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(url)
  ws.binaryType = "arraybuffer"
  let closed = false,
    frozen = false,
    epoch = "",
    displayed = "",
    generation = "",
    sent = 0,
    ack = -1,
    painted = -1
  let pending:
    | (Omit<ViewerFrame, "image"> & { epoch: string; sequence: number })
    | undefined
  let wake: (() => void) | undefined
  const send = (msg: unknown) => ws.send(JSON.stringify(msg))
  ws.onopen = () => {
    if (!closed) ws.send(ticket)
  }
  ws.onclose = (e) => {
    if (!closed) {
      closed = true
      wake?.()
      ended(e.code === 4001 ? "changed" : "disconnected")
    }
  }
  ws.onmessage = ({ data }) => {
    if (closed) return
    try {
      if (typeof data === "string") {
        if (pending || data.length > 65536) throw Error()
        const meta = JSON.parse(data)
        if (Number.isInteger(meta.displayed)) {
          if (meta.generation === generation) {
            painted = meta.displayed
            wake?.()
          }
          return
        }
        pending = meta
        return
      }
      if (!pending || !(data instanceof ArrayBuffer)) throw Error()
      const frame = pending
      pending = undefined
      if (
        (epoch && epoch !== frame.epoch) ||
        !frame.generation ||
        !Array.isArray(frame.controls) ||
        frame.sequence < ack ||
        frame.sequence > sent
      )
        throw Error()
      epoch = frame.epoch
      generation = frame.generation
      ack = frame.sequence
      render({ ...frame, image: jpeg(data, frame.width, frame.height) })
    } catch {
      ws.close(4000)
    }
  }
  return {
    close() {
      closed = true
      wake?.()
      ws.close()
    },
    displayed(value: string, sequence: number) {
      if (closed || value !== generation || ws.readyState !== 1) return
      displayed = value
      send({ type: "displayed", generation, sequence })
      wake?.()
    },
    input(event: ViewerEvent) {
      if (
        closed ||
        frozen ||
        !displayed ||
        generation !== displayed ||
        ws.readyState !== 1 ||
        sent - ack >= 40
      )
        return false
      send({ type: "input", generation, event, sequence: ++sent })
      return sent
    },
    async commit() {
      if (closed || frozen || !displayed) throw Error()
      frozen = true
      if (painted !== sent || ack !== sent || displayed !== generation)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(Error()), 6000)
          wake = () => {
            if (
              !closed &&
              (painted !== sent || ack !== sent || displayed !== generation)
            )
              return
            clearTimeout(timer)
            wake = undefined
            if (closed) reject(Error())
            else resolve()
          }
        })
      if (closed) throw Error()
      return { epoch, sequence: sent }
    },
  }
}
