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
