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

export function connectionFields(stage?: string) {
  if (stage === "credentials") return ["username", "password"]
  if (stage === "username" || stage === "password" || stage === "code")
    return [stage]
  return []
}

// The surrounding screenshot can contain buttons or links that aren't
// actionable here. Draw only whole pixels inside each verified site field.
export function fieldCrops(frame: ViewerFrame, stage?: string) {
  const fields = connectionFields(stage)
  const { controls } = frame
  if (
    frame.width !== 480 ||
    frame.height !== 216 ||
    controls.length !== fields.length ||
    controls.filter((c) => c?.focused === true).length !== 1 ||
    controls.some(
      (c, i) =>
        c?.role !== fields[i] ||
        typeof c.id !== "string" ||
        !c.id ||
        c.id.length > 128 ||
        (c.focused !== undefined && typeof c.focused !== "boolean") ||
        ![c.x, c.y, c.width, c.height].every(Number.isFinite) ||
        c.x < 0 ||
        c.y < 0 ||
        c.x + c.width > frame.width ||
        c.y + c.height > frame.height,
    ) ||
    new Set(controls.map((c) => c.id)).size !== fields.length
  )
    return
  const crops = controls.map((c) => {
    const x = Math.ceil(c.x)
    const y = Math.ceil(c.y)
    return {
      x,
      y,
      width: Math.floor(c.x + c.width) - x,
      height: Math.floor(c.y + c.height) - y,
    }
  })
  if (crops.some((c) => c.width < 1 || c.height < 1)) return
  const [a, b] = crops
  if (
    b &&
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  )
    return
  return crops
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
  ended: (reason: "changed" | "disconnected", retryable: boolean) => void,
) {
  const url = new URL("/api/questions/website-viewer", window.location.href)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(url)
  ws.binaryType = "arraybuffer"
  let closed = false,
    invalid = false,
    frozen = false,
    epoch = "",
    displayed = "",
    generation = "",
    sent = 0,
    lastEdit = 0,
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
      ended(
        e.code === 4001 ? "changed" : "disconnected",
        !invalid && [1000, 1001, 1005, 1006, 1011, 1012, 1013].includes(e.code),
      )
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
      invalid = true
      ws.close(4000)
    }
  }
  return {
    close() {
      closed = true
      wake?.()
      ws.close()
    },
    unsettled() {
      return lastEdit > 0 && painted < lastEdit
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
      if (
        event.type === "paste" ||
        (event.type === "key" &&
          (event.key === "Delete" ||
            event.key === "Backspace" ||
            [...event.key].length === 1))
      )
        lastEdit = sent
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
