import type { Db } from "@open-bot/db"
import type { WebsiteBrowser, WebsiteView } from "./website-browser"

type Wire = {
  send(message: string | Buffer): number
  getBufferedAmount(): number
  close(code?: number, reason?: string): void
}
type Options = {
  db: Db
  owner: string
  session: string
  chrome: WebsiteBrowser
  draft?: string
  stage: string
  en: boolean
  readOnly: boolean
  current: () => boolean
  blocked: (reason: NonNullable<WebsiteView["reason"]>) => void
  disconnected: () => void
}

const tickets = new Map<string, WebsiteViewer>()
const forbidden = new Set([
  "locked",
  "limited",
  "denied",
  "destination",
  "recovery",
])
export function hardStop(reason?: string) {
  return !!reason && forbidden.has(reason)
}

// One fixed RFB FramebufferUpdate with one Tight JPEG rectangle. Auth, geometry,
// focus and display acknowledgements live in the enclosing private WS protocol.
// No desktop RFB handshake, pixel format negotiation, cut text or file channels.
export function framebuffer(width: number, height: number, jpeg: string) {
  if (jpeg.length > 2_000_000) throw Error()
  const data = Buffer.from(jpeg, "base64")
  if (data[0] !== 255 || data[1] !== 216) throw Error()
  const header = Buffer.alloc(20)
  header.writeUInt16BE(1, 2)
  header.writeUInt16BE(width, 8)
  header.writeUInt16BE(height, 10)
  header.writeInt32BE(7, 12)
  header[16] = 0x90
  let size = data.length
  let offset = 17
  for (let i = 0; i < 2 && size >= 128; i++) {
    header[offset++] = 128 | (size & 127)
    size >>>= 7
  }
  header[offset++] = size
  return Buffer.concat([header.subarray(0, offset), data])
}

const keys = new Set([
  "Tab",
  "Shift+Tab",
  "Backspace",
  "Delete",
  "Home",
  "End",
  "ArrowLeft",
  "ArrowRight",
])
function event(value: any, manual: boolean) {
  const pixel = (n: unknown, max: number) =>
    Number.isInteger(n) && Number(n) >= 0 && Number(n) < max
  switch (value?.type) {
    case "key": {
      const key = value.key
      if (
        typeof key === "string" &&
        (keys.has(key) ||
          (manual && key === "Enter") ||
          /^[^\p{C}]$/u.test(key))
      )
        return { type: "key", key }
      break
    }
    case "focus":
      if (typeof value.id === "string" && value.id.length <= 128)
        return { type: "focus", id: value.id }
      break
    case "paste":
      if (
        typeof value.text === "string" &&
        value.text.length <= 1024 &&
        !/[\p{Cc}\p{Bidi_Control}]/u.test(value.text)
      )
        return { type: "paste", text: value.text }
      break
    case "pointer":
      if (
        pixel(value.x, manual ? 960 : 480) &&
        pixel(value.y, manual ? 720 : 216)
      )
        return { type: "pointer", x: value.x, y: value.y }
      break
    case "scroll":
      if (manual && Number.isInteger(value.dy) && Math.abs(value.dy) <= 720)
        return { type: "scroll", dy: value.dy }
  }
  throw Error()
}

export class WebsiteViewer {
  readonly ticket = crypto.randomUUID()
  readonly epoch = crypto.randomUUID()
  private socket?: Wire
  private ended = false
  private manual: boolean
  private expires = Date.now() + 30000
  private timer: ReturnType<typeof setTimeout>
  private poll?: ReturnType<typeof setInterval>
  private generation = ""
  private displayed = ""
  private painted = -1
  private sequence = 0
  private accepted = 0
  private active = false
  private queued = 0
  private queue = Promise.resolve()
  private since = Date.now()
  private messages = 0
  private lastAck = Date.now()
  constructor(private options: Options) {
    this.manual = options.stage === "manual"
    tickets.set(this.ticket, this)
    this.timer = setTimeout(() => this.close(), 30000)
    this.timer.unref()
  }
  claim(db: Db, owner: string, session: string, ws: Wire) {
    const o = this.options
    if (
      this.ended ||
      this.socket ||
      Date.now() >= this.expires ||
      db !== o.db ||
      owner !== o.owner ||
      session !== o.session ||
      !o.current()
    )
      return false
    tickets.delete(this.ticket)
    clearTimeout(this.timer)
    this.socket = ws
    this.lastAck = Date.now()
    this.enqueue({
      action: this.manual ? "frame" : "editor",
      stage: o.stage,
      en: o.en,
      ...(o.draft ? { username: o.draft, focus: "password" } : {}),
    })
    o.draft = undefined
    this.poll = setInterval(
      () => {
        try {
          if (!this.live() || Date.now() - this.lastAck > 15000)
            return this.close()
          if (
            !this.queued &&
            !this.active &&
            this.displayed &&
            this.generation === this.displayed
          )
            this.enqueue({ action: "frame" })
        } catch {
          this.close()
        }
      },
      this.manual ? 450 : 2500,
    )
    this.poll.unref()
    return true
  }
  get connected() {
    return !this.ended && !!this.socket
  }
  private live() {
    return this.connected && this.options.current()
  }
  private send(payload: string | Buffer) {
    if (
      !this.live() ||
      !this.socket ||
      this.socket.getBufferedAmount() > 2_000_000 ||
      this.socket.send(payload) === 0
    )
      throw Error()
  }
  receive(msg: any) {
    if (!this.live() || !this.generation) throw Error()
    if (Date.now() - this.since >= 1000) {
      this.since = Date.now()
      this.messages = 0
    }
    if (++this.messages > 120) throw Error()
    if (msg.type === "displayed") {
      if (
        !Number.isInteger(msg.sequence) ||
        msg.sequence < 0 ||
        msg.sequence > this.sequence
      )
        throw Error()
      // Decoding a previous JPEG can finish after a focus or document change.
      // It cannot enable input on the new target.
      if (msg.generation !== this.generation || msg.sequence < this.sequence)
        return
      this.painted = msg.sequence
      this.displayed = msg.generation
      this.lastAck = Date.now()
      this.send(
        JSON.stringify({
          displayed: msg.sequence,
          generation: this.generation,
        }),
      )
      return
    }
    if (
      msg.generation !== this.generation ||
      this.options.readOnly ||
      msg.type !== "input" ||
      this.displayed !== this.generation ||
      msg.sequence !== this.accepted + 1 ||
      this.queued >= 48
    )
      throw Error()
    const input = event(msg.event, this.manual)
    this.enqueue(
      { action: "input", generation: this.generation, event: input },
      ++this.accepted,
    )
  }
  private enqueue(command: Record<string, unknown>, sequence?: number) {
    this.queued++
    this.queue = this.queue
      .then(async () => {
        this.queued--
        if (
          !this.live() ||
          (sequence && this.generation !== command.generation)
        )
          throw Error()
        this.active = true
        const view = await this.options.chrome
          .run({
            ...command,
            manual: this.manual,
          })
          .catch(() => {
            if (this.live()) this.options.blocked("closed")
            throw Error()
          })
        this.active = false
        if (!this.live()) return
        if (
          view.external ||
          hardStop(view.reason) ||
          view.refused ||
          view.unavailable
        ) {
          this.options.blocked(
            view.external
              ? "destination"
              : (view.reason ?? (view.unavailable ? "unavailable" : "changed")),
          )
          return this.close(true)
        }
        if (!view.image || !view.generation || view.unavailable || view.refused)
          throw Error()
        if (sequence) this.sequence = sequence
        if (this.generation !== view.generation) this.displayed = ""
        this.generation = view.generation
        const width = this.manual ? 960 : 480,
          height = this.manual ? 720 : 216
        const frame = framebuffer(width, height, view.image)
        this.send(
          JSON.stringify({
            epoch: this.epoch,
            generation: this.generation,
            sequence: this.sequence,
            controls: view.controls ?? [],
            width,
            height,
          }),
        )
        this.send(frame)
      })
      .catch(() => this.close())
  }
  take(epoch: unknown, sequence: unknown) {
    if (
      !this.live() ||
      this.queued ||
      !this.displayed ||
      this.displayed !== this.generation ||
      this.epoch !== epoch ||
      this.accepted !== sequence ||
      this.sequence !== sequence ||
      this.painted !== sequence
    )
      return
    this.close(true, true)
    return this.generation
  }
  close(changed = false, commit = false) {
    if (this.ended) return
    this.ended = true
    tickets.delete(this.ticket)
    clearTimeout(this.timer)
    clearInterval(this.poll)
    if (this.socket && !this.manual && !commit)
      void this.options.chrome.run({ action: "discardEditor" }).catch(() => {})
    this.socket?.close(changed ? 4001 : 1000)
    this.options.disconnected()
  }
}

export function websiteViewerSocket(db: Db, owner: string, session: string) {
  let viewer: WebsiteViewer | undefined
  let socket: Wire
  let timeout: ReturnType<typeof setTimeout>
  return {
    kind: "website-viewer" as const,
    open(ws: Wire) {
      socket = ws
      timeout = setTimeout(() => ws.close(1008), 5000)
      timeout.unref()
    },
    message(data: string | Buffer) {
      try {
        if (typeof data !== "string" || data.length > 8192) throw Error()
        if (!viewer) {
          const next = tickets.get(data)
          if (!next?.claim(db, owner, session, socket)) throw Error()
          viewer = next
          clearTimeout(timeout)
        } else viewer.receive(JSON.parse(data))
      } catch {
        viewer?.close()
        socket.close(1008)
      }
    },
    close() {
      clearTimeout(timeout)
      viewer?.close()
    },
  }
}
