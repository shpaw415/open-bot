import { expect, test } from "bun:test"
import { RemoteInput, type Rfb, validText } from "./bridge"

function fixture() {
  const keys: [number, boolean | undefined][] = []
  const moves: number[][] = []
  const state = { owner: true }
  const rfb: Rfb = {
    _rfbConnectionState: "connected",
    viewOnly: true,
    scaleViewport: true,
    resizeSession: false,
    focusOnClick: true,
    _sendMouse: (...args) => {
      moves.push(args)
    },
    sendKey: (sym, _, down) => {
      keys.push([sym, down])
    },
  }
  const input = new RemoteInput(rfb, () => state.owner)
  return { input, state, keys, moves, rfb }
}

test("preflight rejects an unsupported suffix, malformed scalar, control or excessive length before any keys", () => {
  const { input, keys } = fixture()
  input.unlock()
  for (const text of [
    "",
    "ok\n",
    "a\r\nb",
    "a\t",
    "a\u2028",
    "a\u0000",
    "a\ud800",
    "a🔥",
    "okŒ",
    "e\u0301",
    "é".repeat(257),
  ]) {
    expect(input.text(text)).toBe("invalid")
  }
  expect(keys).toEqual([])
  expect(validText("É".repeat(256))).toBe(true)
  expect(validText("ÉÈÀœÿ' !@#$%_")).toBe(true)
})

test("one pair per character, no extra Enter or Android padding, followed by explicit chord", () => {
  const { input, keys, rfb } = fixture()
  expect(input.text("a")).toBe("interrupted")
  expect(input.unlock()).toBe(true)
  expect(rfb.focusOnClick).toBe(false)
  expect(input.text("élève_A42œ")).toBe("sent")
  expect(keys).toEqual(
    [233, 108, 232, 118, 101, 95, 65, 52, 50, 0x13bd].flatMap((n) => [
      [n, true],
      [n, false],
    ]),
  )
  expect(input.key("Ctrl+Alt+Delete")).toBe(true)
  expect(keys.slice(-6)).toEqual([
    [65507, true],
    [65513, true],
    [65535, true],
    [65535, false],
    [65513, false],
    [65507, false],
  ])
})

test("interrupted string and chord stop immediately and neutralize only held keys", () => {
  const { input, state, keys, rfb } = fixture()
  input.unlock()
  rfb.sendKey = (sym, _, down) => {
    keys.push([sym, down])
    if (sym === 98 || sym === 0xffe9) state.owner = false
  }
  expect(input.text("abcd")).toBe("interrupted")
  expect(keys).toEqual([
    [97, true],
    [97, false],
    [98, true],
    [98, false],
  ])
  expect(rfb.viewOnly).toBe(true)
  state.owner = true
  input.unlock()
  expect(input.key("Ctrl+Alt+Delete")).toBe(false)
  input.lock()
  expect(keys.slice(4)).toEqual([
    [65507, true],
    [65513, true],
    [65513, false],
    [65507, false],
  ])
})

test("revocation releases once at last delivered location, disconnected transports never replay", () => {
  const { input, state, moves, rfb } = fixture()
  const a = { x: 10, y: 20 },
    b = { x: 30, y: 40 }
  expect(input.pointer(a, 1)).toBe(false)
  input.unlock()
  input.pointer(a, 1)
  input.pointer(b, 1)
  state.owner = false
  expect(input.pointer(a, 1)).toBe(false)
  input.lock()
  expect(moves).toEqual([
    [10, 20, 1],
    [30, 40, 1],
    [30, 40, 0],
  ])
  state.owner = true
  input.unlock()
  input.pointer(a, 1)
  rfb._rfbConnectionState = "disconnected"
  input.lock()
  rfb._rfbConnectionState = "connected"
  input.unlock()
  input.neutral()
  expect(moves.slice(3)).toEqual([[10, 20, 1]])
})
