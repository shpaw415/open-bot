import { expect, test } from "bun:test"
import { dispatch, parseAction } from "./live-assist"

test("rejects invalid coordinates, control characters and arbitrary key names", () => {
  for (const action of [
    { kind: "click", x: 1001, y: 200 },
    { kind: "click", x: null, y: 0 },
    { kind: "type", value: "abc\n" },
    { kind: "key", value: "constructor" },
  ])
    expect(() => parseAction(JSON.stringify(action))).toThrow()
})
test("a guide is inert, click is released and view-only blocks input", () => {
  const events: number[][] = []
  const remote = {
    viewOnly: false,
    _rfbConnectionState: "connected",
    sendKey: (n: number) => events.push([n]),
    _sendMouse: (...args: number[]) => events.push(args),
  }
  const rect = { width: 401, height: 301 }
  dispatch(remote, { kind: "point", x: 0, y: 0 }, rect)
  dispatch(remote, { kind: "click", x: 500, y: 1000 }, rect)
  remote.viewOnly = true
  expect(() =>
    dispatch(remote, { kind: "key", value: "Enter" }, rect),
  ).toThrow()
  expect(events).toEqual([
    [200, 300, 1],
    [200, 300, 0],
  ])
})

test("Apply rechecks the owner after encoding and between keys, and releases the same pointer on error", () => {
  const keys: number[] = []
  const masks: number[] = []
  const remote = {
    viewOnly: false,
    _rfbConnectionState: "connected",
    sendKey: (key: number) => keys.push(key),
    _sendMouse: (_x: number, _y: number, mask: number) => {
      masks.push(mask)
      if (mask) throw new Error("interrupted")
    },
  }
  const rect = { width: 300, height: 200 }
  const click = { kind: "click", x: 500, y: 500 } as const
  expect(() => dispatch(remote, click, rect, () => false)).toThrow()
  expect(masks).toEqual([])
  expect(() => dispatch(remote, click, rect, () => true)).toThrow()
  expect(masks).toEqual([1, 0])
  expect(() =>
    dispatch(
      remote,
      { kind: "type", value: "ab" },
      rect,
      () => keys.length === 0,
    ),
  ).toThrow()
  expect(keys).toEqual([97])
})

test("touch Assist validates the complete draft and uses the keyboard's verified X11 keysyms", () => {
  const sent: number[] = []
  const rfb = {
    viewOnly: false,
    _rfbConnectionState: "connected",
    sendKey: (code: number) => sent.push(code),
    _sendMouse: () => {},
  }
  const type = (value: string, touch = true) =>
    dispatch(
      rfb,
      { kind: "type", value },
      { width: 300, height: 200 },
      () => true,
      touch,
    )
  expect(() => type("okŒ")).toThrow("Unsupported desktop text")
  expect(sent).toEqual([])
  type("éœ")
  expect(sent).toEqual([0xe9, 0x13bd])
  type("Œ", false)
  expect(sent.at(-1)).toBe(0x1000152)
})
