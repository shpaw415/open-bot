import type { KeyAction } from "./types"
import type { Point } from "./viewport"

// Keep noVNC 1.3 internals at this boundary. The startup query and UI setting
// always stay view-only. Unlock only the particular RFB we observed.
export type Rfb = {
  _rfbConnectionState: string
  _sendMouse: (x: number, y: number, buttons: number) => void
  sendKey: (keysym: number, code?: string, down?: boolean) => void
  viewOnly: boolean
  focusOnClick: boolean
  scaleViewport: boolean
  resizeSession: boolean
  _canvas?: HTMLCanvasElement
  addEventListener?: EventTarget["addEventListener"]
  removeEventListener?: EventTarget["removeEventListener"]
}

const chords: Record<KeyAction, number[]> = {
  Backspace: [0xff08],
  Tab: [0xff09],
  Enter: [0xff0d],
  Escape: [0xff1b],
  ArrowLeft: [0xff51],
  ArrowUp: [0xff52],
  ArrowRight: [0xff53],
  ArrowDown: [0xff54],
  "Ctrl+A": [0xffe3, 97],
  "Ctrl+C": [0xffe3, 99],
  "Ctrl+V": [0xffe3, 118],
  "Ctrl+Alt+Delete": [0xffe3, 0xffe9, 0xffff],
}

// The stock Xvfb display has limited spare keycodes. Exercise the full
// repertoire together on one fresh connection in verify-mobile-vnc.cjs.
export function validText(text: string) {
  // All allowed characters are in the BMP. Reject non-scalar code units too.
  return (
    text.length >= 1 &&
    text.length <= 256 &&
    !/[^\x20-\x7eéèêëàâçîïôùûüÿœÉÈÀ]/u.test(text)
  )
}

// Match noVNC's core/input/keysymdef.js for the non-Latin-1 key.
export function textKeysym(ch: string) {
  if (ch === "œ") return 0x13bd
  return ch.charCodeAt(0)
}

export class RemoteInput {
  private keys = new Set<number>()
  private down?: Point
  constructor(
    private rfb: Rfb,
    private allowed: () => boolean,
  ) {}

  get writable() {
    return (
      this.rfb._rfbConnectionState === "connected" &&
      this.rfb.viewOnly === false
    )
  }

  unlock() {
    try {
      if (this.allowed() && this.rfb._rfbConnectionState === "connected") {
        this.rfb.focusOnClick = false
        if (!this.writable) this.rfb.viewOnly = false
        if (this.writable) return true
      }
    } catch {
      /* incompatible adapter */
    }
    this.lock()
    return false
  }

  // Releases are the only writes permitted during revocation. Never look up a
  // new RFB to deliver them. Remove local state even if the transport failed.
  neutral() {
    const point = this.down
    this.down = undefined
    if (point && this.writable) {
      try {
        this.rfb._sendMouse(point.x, point.y, 0)
      } catch {
        /* disconnected */
      }
    }
    for (const key of [...this.keys].reverse()) {
      this.keys.delete(key)
      if (this.writable) {
        try {
          this.rfb.sendKey(key, undefined, false)
        } catch {
          /* disconnected */
        }
      }
    }
  }

  lock() {
    this.neutral()
    try {
      if (!this.rfb.viewOnly) this.rfb.viewOnly = true
    } catch {
      /* inaccessible frame */
    }
  }

  private send(write: () => void) {
    try {
      if (this.writable && this.allowed()) {
        write()
        return true
      }
    } catch {
      /* failed send */
    }
    this.lock()
    return false
  }

  pointer(point: Point, mask: number) {
    return this.send(() => {
      if (mask) this.down = point
      this.rfb._sendMouse(point.x, point.y, mask)
      if (!mask) this.down = undefined
    })
  }

  private chord(keys: number[]) {
    for (const key of keys) {
      if (
        !this.send(() => {
          this.keys.add(key)
          this.rfb.sendKey(key, undefined, true)
        })
      )
        return false
    }
    for (const key of [...keys].reverse()) {
      if (
        !this.send(() => {
          this.rfb.sendKey(key, undefined, false)
          this.keys.delete(key)
        })
      )
        return false
    }
    return true
  }

  key(action: KeyAction) {
    return Object.hasOwn(chords, action) && this.chord(chords[action])
  }

  text(text: string) {
    if (!validText(text)) return "invalid"
    for (const ch of text) {
      if (!this.chord([textKeysym(ch)])) return "interrupted"
    }
    return "sent"
  }
}

type ViewerWindow = Window & { UI?: { rfb?: Rfb } }

function readRfb(frame: HTMLIFrameElement) {
  return (frame.contentWindow as ViewerWindow | null)?.UI?.rfb
}

// The UI appears asynchronously. The iframe can reload, noVNC can reconnect
// inside the document, and a canvas can be replaced independently of either.
export function observeFrame(
  frame: HTMLIFrameElement,
  ready: (canvas: HTMLCanvasElement, rfb: Rfb, current: () => boolean) => void,
  failure: () => void,
) {
  const src = frame.src
  let stopped = false
  let attached = false
  let bound: Rfb | undefined
  let current: (() => boolean) | undefined
  const poll = setInterval(check, 250)
  const observer = new MutationObserver(check)
  function dispose() {
    stopped = true
    clearInterval(poll)
    observer.disconnect()
    frame.removeEventListener("load", check)
    bound?.removeEventListener?.("connect", check)
    bound?.removeEventListener?.("disconnect", fail)
  }
  function fail() {
    if (stopped) return
    dispose()
    failure()
  }
  function check() {
    if (stopped) return
    try {
      if (attached) {
        if (!current?.()) fail()
        return
      }
      const doc = frame.contentDocument
      if (!doc || !doc.body || doc.URL === "about:blank") return
      if (frame.src !== src || doc.URL !== src) return fail()
      doc.body.inert = true
      const bar = doc.getElementById("noVNC_control_bar_anchor")
      if (bar) bar.style.display = "none"
      const rfb = readRfb(frame)
      if (!rfb) return
      if (bound !== rfb) {
        if (bound) return fail()
        bound = rfb
        rfb.focusOnClick = false
        if (!rfb.viewOnly) rfb.viewOnly = true
        rfb.addEventListener?.("connect", check)
        rfb.addEventListener?.("disconnect", fail)
      }
      if (rfb._rfbConnectionState !== "connected") return
      const canvas = doc.querySelector<HTMLCanvasElement>(
        "#noVNC_container canvas, #noVNC_screen canvas",
      )
      if (!canvas?.width || !canvas.height) return
      current = () => {
        try {
          return (
            !stopped &&
            frame.isConnected &&
            frame.src === src &&
            frame.contentDocument === doc &&
            doc.URL === src &&
            readRfb(frame) === rfb &&
            rfb._rfbConnectionState === "connected" &&
            rfb.scaleViewport === true &&
            rfb.resizeSession === false &&
            canvas.isConnected &&
            (!rfb._canvas || rfb._canvas === canvas) &&
            typeof rfb._sendMouse === "function" &&
            typeof rfb.sendKey === "function"
          )
        } catch {
          return false
        }
      }
      if (!current() || !rfb.viewOnly) return fail()
      attached = true
      observer.observe(doc.body, { childList: true, subtree: true })
      ready(canvas, rfb, current)
    } catch {
      fail()
    }
  }
  frame.addEventListener("load", check)
  check()
  return dispose
}
