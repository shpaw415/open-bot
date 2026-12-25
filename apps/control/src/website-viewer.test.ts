import { afterEach, expect, setSystemTime, test } from "bun:test"
import type { Db } from "@open-bot/db"
import type { WebsiteView } from "./website-browser"
import {
  framebuffer,
  WebsiteViewer,
  websiteViewerSocket,
} from "./website-viewer"

const db = {} as Db
const frame = { generation: "field-1", image: "/9j/2Q==" }
const tab = { type: "key", key: "Tab" }
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  setSystemTime()
})

function socket(owner = "owner", session = "session", database = db) {
  const client = websiteViewerSocket(database, owner, session)
  const wire = {
    sent: [] as (string | Buffer)[],
    buffered: 0,
    code: 0,
    send(data: string | Buffer) {
      this.sent.push(data)
      return data.length
    },
    getBufferedAmount: () => wire.buffered,
    close(code = 1000) {
      this.code ||= code
    },
  }
  client.open(wire)
  cleanup.push(client.close)
  return { ...client, wire }
}

function fixture(stage = "credentials", readOnly = false) {
  const state = {
    current: true,
    reply: frame as WebsiteView | Promise<WebsiteView>,
    commands: [] as Record<string, unknown>[],
    blocked: [] as string[],
    disconnected: 0,
  }
  const viewer = new WebsiteViewer({
    db,
    owner: "owner",
    session: "session",
    stage,
    readOnly,
    en: true,
    current: () => state.current,
    blocked: (reason) => state.blocked.push(reason),
    disconnected: () => state.disconnected++,
    chrome: {
      async run(command) {
        state.commands.push(command)
        return state.reply
      },
      close() {
        throw Error("Only the owner request may close Chrome")
      },
    },
  })
  cleanup.push(() => viewer.close())
  const client = socket()
  function display(sequence = 0, generation = frame.generation) {
    client.message(JSON.stringify({ type: "displayed", generation, sequence }))
  }
  function input(
    event: unknown = tab,
    sequence = 1,
    generation = frame.generation,
  ) {
    client.message(
      JSON.stringify({ type: "input", generation, sequence, event }),
    )
  }
  async function attach(paint = true) {
    client.message(viewer.ticket)
    await Bun.sleep(0)
    if (paint) display()
  }
  return { ...client, viewer, state, attach, display, input }
}

test("a Tight JPEG update contains one rectangle and an exact compact length", () => {
  for (const [size, encoded] of [
    [127, [127]],
    [128, [128, 1]],
    [16384, [128, 128, 1]],
  ] as const) {
    const bytes = Buffer.alloc(size)
    bytes.writeUInt16BE(0xffd8)
    const update = framebuffer(480, 216, bytes.toString("base64"))
    expect(update.subarray(0, 17).toString("hex")).toBe(
      "000000010000000001e000d80000000790",
    )
    expect([...update.subarray(17, 17 + encoded.length)]).toEqual([...encoded])
    expect(update.subarray(17 + encoded.length)).toEqual(bytes)
  }
  expect(() => framebuffer(480, 216, "not-an-image")).toThrow()
  expect(() =>
    framebuffer(480, 216, frame.image + "A".repeat(2_000_000)),
  ).toThrow()
})

test("only the matching database, owner and dashboard session can claim a ticket once", async () => {
  const f = fixture()
  for (const other of [
    socket("other"),
    socket("owner", "other"),
    socket("owner", "session", {} as Db),
  ]) {
    other.message(f.viewer.ticket)
    expect(other.wire.code).toBe(1008)
    expect(other.wire.sent).toEqual([])
  }
  for (const data of [
    Buffer.from(f.viewer.ticket),
    JSON.stringify({ ticket: f.viewer.ticket }),
  ]) {
    const other = socket()
    other.message(data)
    expect(other.wire.code).toBe(1008)
  }
  expect(f.state.commands).toEqual([])
  f.message(f.viewer.ticket)
  const replay = socket()
  replay.message(f.viewer.ticket)
  expect(replay.wire.code).toBe(1008)
  await Bun.sleep(0)
  expect(f.state.commands).toEqual([
    { action: "editor", stage: "credentials", en: true, manual: false },
  ])
  expect(f.wire.sent).toHaveLength(2)
  expect(JSON.parse(String(f.wire.sent[0]))).toEqual({
    epoch: f.viewer.epoch,
    generation: frame.generation,
    sequence: 0,
    width: 480,
    height: 216,
    controls: [],
  })
  expect(f.wire.sent[1]).toEqual(framebuffer(480, 216, frame.image))
})

test("expired and displaced tickets never open Chrome", async () => {
  const expired = fixture()
  const displaced = fixture()
  displaced.state.current = false
  await displaced.attach(false)
  setSystemTime(Date.now() + 30000)
  await expired.attach(false)
  for (const f of [expired, displaced]) {
    expect(f.wire.code).toBe(1008)
    expect(f.wire.sent).toEqual([])
    expect(f.state.commands).toEqual([])
  }
})

test("an editor commit consumes only the displayed final input for this epoch", async () => {
  const f = fixture()
  const { epoch } = f.viewer
  await f.attach(false)
  expect(f.viewer.take(epoch, 0)).toBeUndefined()
  f.display()
  const pending = Promise.withResolvers<WebsiteView>()
  f.state.reply = pending.promise
  f.input({ type: "paste", text: "sample", extra: "ignored" })
  await Bun.sleep(0)
  expect(f.state.commands[1]).toEqual({
    action: "input",
    manual: false,
    generation: frame.generation,
    event: { type: "paste", text: "sample" },
  })
  expect(f.viewer.take(epoch, 0)).toBeUndefined()
  expect(f.viewer.take(epoch, 1)).toBeUndefined()
  pending.resolve({
    ...frame,
    editorValues: { username: "sample" },
    siteError: "private-page-error",
  })
  await Bun.sleep(0)
  expect(f.viewer.take(epoch, 1)).toBeUndefined()
  f.display(1)
  expect(JSON.stringify(f.wire.sent)).not.toMatch(/sample|private-page-error/)
  expect(f.viewer.take("other", 1)).toBeUndefined()
  expect(f.viewer.take(epoch, 0)).toBeUndefined()
  expect(f.viewer.take(epoch, 1)).toBe(frame.generation)
  expect(f.viewer.take(epoch, 1)).toBeUndefined()
  expect(f.state.disconnected).toBe(1)
  expect(f.state.commands).toHaveLength(2)
})

test("late display receipts cannot acknowledge a changed focus or roll back the displayed sequence", async () => {
  const f = fixture()
  await f.attach()
  f.state.reply = { ...frame, generation: "field-2" }
  f.input()
  await Bun.sleep(0)
  const count = f.wire.sent.length
  f.display(0)
  f.display(0, "field-2")
  expect(f.viewer.take(f.viewer.epoch, 1)).toBeUndefined()
  expect(f.wire.sent).toHaveLength(count)
  f.display(1, "field-2")
  f.display(0, "field-2")
  expect(f.wire.code).toBe(0)
  expect(f.wire.sent).toHaveLength(count + 1)
  expect(f.viewer.take(f.viewer.epoch, 1)).toBe("field-2")
})

test("a focus change drops a queued paste and requires a new viewer", async () => {
  const f = fixture()
  await f.attach()
  f.state.reply = { ...frame, generation: "field-2" }
  f.input()
  f.input({ type: "paste", text: "sample" }, 2)
  await Bun.sleep(0)
  expect(f.state.commands.map((c) => c.action)).toEqual([
    "editor",
    "input",
    "discardEditor",
  ])
  expect(f.state.commands[1].event).toEqual(tab)
  expect(f.state.disconnected).toBe(1)
})

test("read-only manual frames permit inspection and reject input", async () => {
  const f = fixture("manual", true)
  await f.attach()
  expect(JSON.parse(String(f.wire.sent[0]))).toMatchObject({
    width: 960,
    height: 720,
  })
  expect(f.wire.sent[1]).toEqual(framebuffer(960, 720, frame.image))
  f.input()
  await Bun.sleep(0)
  expect(f.state.commands).toEqual([
    { action: "frame", stage: "manual", manual: true, en: true },
  ])
  expect(f.state.disconnected).toBe(1)
})

test("manual interaction allows bounded pointer, scroll, focus and Enter", async () => {
  const f = fixture("manual")
  await f.attach()
  const events = [
    { type: "pointer", x: 959, y: 719 },
    { type: "scroll", dy: -720 },
    { type: "focus", id: "field" },
    { type: "key", key: "Enter" },
  ]
  for (const [i, event] of events.entries()) f.input(event, i + 1)
  await Bun.sleep(0)
  expect(f.state.commands.slice(1).map((c) => c.event)).toEqual(events)
  f.display(4)
  expect(f.viewer.take(f.viewer.epoch, 4)).toBe(frame.generation)
})

test("a revoked viewer cannot receive a late frame or dispatch queued input", async () => {
  const f = fixture()
  await f.attach()
  const pending = Promise.withResolvers<WebsiteView>()
  f.state.reply = pending.promise
  f.input()
  f.input(tab, 2)
  await Bun.sleep(0)
  f.state.current = false
  pending.resolve(frame)
  await Bun.sleep(0)
  expect(f.wire.sent).toHaveLength(3)
  expect(f.viewer.take(f.viewer.epoch, 1)).toBeUndefined()
  expect(f.state.commands.map((c) => c.action)).toEqual([
    "editor",
    "input",
    "discardEditor",
  ])
  expect(f.state.disconnected).toBe(1)
})

test("the idle heartbeat closes a revoked viewer before polling for another frame", async () => {
  const f = fixture("manual")
  await f.attach()
  f.state.current = false
  await Bun.sleep(500)
  expect(f.state.commands).toHaveLength(1)
  expect(f.state.disconnected).toBe(1)
})

test("driver loss blocks only a still-current request and never exposes the error", async () => {
  for (const current of [true, false]) {
    const f = fixture("manual")
    const pending = Promise.withResolvers<WebsiteView>()
    f.state.reply = pending.promise
    await f.attach(false)
    f.state.current = current
    pending.reject(Error("private driver detail"))
    await Bun.sleep(0)
    expect(f.state.blocked).toEqual(current ? ["closed"] : [])
    expect(f.state.disconnected).toBe(1)
    expect(f.wire.sent).toEqual([])
  }
})

test("disconnect discards the editor once and drops late pixels", async () => {
  const f = fixture()
  const pending = Promise.withResolvers<WebsiteView>()
  f.state.reply = pending.promise
  await f.attach(false)
  f.close()
  f.close()
  pending.resolve(frame)
  await Bun.sleep(0)
  expect(f.wire.sent).toEqual([])
  expect(f.state.commands.map((c) => c.action)).toEqual([
    "editor",
    "discardEditor",
  ])
  expect(f.state.disconnected).toBe(1)
})

test("a refused input, unsafe navigation or provider stop cuts off queued commands and pixels", async () => {
  const cases: [WebsiteView, string][] = [
    [{ refused: true }, "changed"],
    [{ unavailable: true }, "unavailable"],
    [{ external: true }, "destination"],
    [{ reason: "locked" }, "locked"],
    [{ reason: "limited" }, "limited"],
    [{ reason: "denied" }, "denied"],
    [{ reason: "recovery" }, "recovery"],
  ]
  for (const [view, reason] of cases) {
    const f = fixture("manual")
    await f.attach()
    f.state.reply = { ...frame, ...view }
    f.input()
    f.input(tab, 2)
    await Bun.sleep(0)
    expect(f.state.blocked).toEqual([reason])
    expect(f.wire.sent).toHaveLength(3)
    expect(f.wire.code).toBe(4001)
    expect(f.state.commands.map((c) => c.action)).toEqual(["frame", "input"])
  }
})

test("malformed, stale, premature and out-of-order messages close without input", async () => {
  const invalid: ((f: ReturnType<typeof fixture>) => void)[] = [
    (f) => f.input(),
    (f) => f.display(1),
    (f) => f.display(-1),
    (f) => {
      f.display()
      f.input(tab, 1, "old")
    },
    (f) => {
      f.display()
      f.input(tab, 2)
    },
    (f) => f.message("{"),
    (f) => f.message(Buffer.from("binary")),
    (f) => f.message(`${" ".repeat(8192)}{}`),
  ]
  for (const send of invalid) {
    const f = fixture()
    await f.attach(false)
    send(f)
    await Bun.sleep(0)
    expect(f.state.commands.map((c) => c.action)).toEqual([
      "editor",
      "discardEditor",
    ])
  }
})

test("restricted editor events disconnect before reaching Chrome", async () => {
  for (const event of [
    { type: "key", key: "Enter" },
    { type: "key", key: "Ctrl+L" },
    { type: "scroll", dy: 1 },
    { type: "pointer", x: 480, y: 0 },
    { type: "pointer", x: 0, y: 216 },
    { type: "pointer", x: 0.5, y: 0 },
    { type: "paste", text: "line\nbreak" },
    { type: "paste", text: "x".repeat(1025) },
    { type: "focus", id: "x".repeat(129) },
    { type: "clipboard" },
  ]) {
    const f = fixture()
    await f.attach()
    f.input(event)
    await Bun.sleep(0)
    expect(f.state.commands.map((c) => c.action)).toEqual([
      "editor",
      "discardEditor",
    ])
  }
})

test("overflowing queues, rapid messages and slow clients disconnect", async () => {
  const queue = fixture()
  await queue.attach()
  for (let i = 1; i <= 49; i++) queue.input(tab, i)
  await Bun.sleep(0)
  expect(queue.state.commands.map((c) => c.action)).toEqual([
    "editor",
    "discardEditor",
  ])
  const rate = fixture()
  await rate.attach(false)
  for (let i = 0; i < 120; i++) rate.display()
  expect(rate.wire.code).toBe(0)
  rate.display()
  expect(rate.state.disconnected).toBe(1)
  const slow = fixture()
  slow.wire.buffered = 2_000_001
  await slow.attach(false)
  expect(slow.wire.sent).toEqual([])
  expect(slow.state.disconnected).toBe(1)
})
