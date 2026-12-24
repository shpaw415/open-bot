import { expect, test } from "bun:test"
import { monitorHold } from "./screen-holds"

const screen = { thread: "ses_demo", display: 2 }

function fixture() {
  const abort = new AbortController()
  let time = 0
  let closed = 0
  const writes: Buffer[] = []
  const replies: Uint8Array[] = []
  const stream = {
    async write(bytes: Uint8Array) {
      writes.push(Buffer.from(bytes))
      if (writes.length > 1)
        replies.push(bytes.subarray(0, 3), bytes.subarray(3))
    },
    async read(): Promise<Uint8Array | null> {
      return replies.shift() ?? null
    },
    close() {
      closed++
    },
  }
  return {
    abort,
    stream,
    writes,
    closed: () => closed,
    advance: () => {
      time += 3000
    },
    start: () => monitorHold(stream, screen, abort.signal, () => time),
  }
}

test("only a fresh matching hold reply renews access, even across fragments", async () => {
  const f = fixture()
  const current = await f.start()
  try {
    expect(f.writes[0].toString()).toBe("ses_demo 2\n")
    expect(f.writes[1].length).toBe(16)
    expect(current()).toBeTrue()
    await expect.poll(() => f.writes[2]).toHaveLength(16)
    expect(f.writes[2]).not.toEqual(f.writes[1])
    expect(current()).toBeTrue()
    f.advance()
    expect(current()).toBeFalse()
  } finally {
    f.abort.abort()
  }
  expect(f.closed()).toBe(1)
})

test("lost, late, malformed or surplus replies fail startup and close the stream", async () => {
  for (const mode of ["late", "extra", "wrong", "eof", "abort"]) {
    const f = fixture()
    f.stream.read = async () => {
      const expected = f.writes[1]
      if (mode === "extra") return Buffer.concat([expected, Buffer.of(0)])
      if (mode === "wrong") return Buffer.of(expected[0] ^ 1)
      if (mode === "eof") return null
      if (mode === "abort") f.abort.abort()
      else f.advance()
      return expected
    }
    await expect(f.start()).rejects.toThrow()
    expect(f.closed()).toBe(1)
  }
})

test("an old response cannot keep a disconnected monitor alive", async () => {
  const f = fixture()
  const current = await f.start()
  try {
    f.stream.read = async () => f.writes[1]
    await expect.poll(current).toBeFalse()
    expect(f.closed()).toBe(1)
  } finally {
    f.abort.abort()
  }
})

test("a stalled initial read is cancelled without waiting for a dashboard request", async () => {
  const f = fixture()
  const pending = Promise.withResolvers<null>()
  f.stream.read = () => pending.promise
  const close = f.stream.close
  f.stream.close = () => {
    close()
    pending.resolve(null)
  }
  try {
    await expect(f.start()).rejects.toThrow()
    expect(f.closed()).toBe(1)
  } finally {
    f.abort.abort()
  }
}, 10000)
