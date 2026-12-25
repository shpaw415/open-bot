import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { teamFiles } from "./team-files"
import { teamFileRenewal } from "./team-session"

function fixture(bytes = Buffer.from("A shared note 🌍")) {
  const controller = new AbortController()
  const signal = new AbortController()
  const file = {
    projectId: "p",
    name: "README.md",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }
  const files = teamFiles([file], controller.signal)
  const state = { allowed: true }
  const read = () =>
    files.read("p", file.name, signal.signal, () => {
      if (!state.allowed) throw Error("revoked")
    })
  return {
    controller,
    signal,
    files,
    state,
    read,
    report: bytes.toString("base64"),
  }
}

test("a canceled request cannot redirect its reply or donate it to another read", async () => {
  const { read, signal, files, report } = fixture()
  expect(() => files.exchange(report)).toThrow()
  const pending = read()
  expect(files.exchange()).toBe("0")
  signal.abort()
  await expect(pending).rejects.toThrow()
  const next = () =>
    files.read("p", "README.md", new AbortController().signal, () => {})
  await expect(next()).rejects.toThrow()
  expect(files.exchange(report)).toBe("-")
  const result = next()
  expect(files.exchange()).toBe("0")
  expect(files.exchange(report)).toBe("-")
  expect(await result).toBe("A shared note 🌍")
})

test("withdrawal before dispatch or delivery and lease termination always fence access", async () => {
  for (const phase of ["queued", "sent", "delivery", "stop"]) {
    const { files, state, read, controller, report } = fixture()
    const result = read()
    if (phase !== "queued") expect(files.exchange()).toBe("0")
    if (phase === "delivery") files.exchange(report)
    state.allowed = false
    if (phase === "stop") controller.abort()
    else if (phase === "queued") expect(files.exchange()).toBe("-")
    else if (phase === "sent") files.exchange(report)
    await expect(result).rejects.toThrow()
  }
})

test("the controller independently verifies size, exact digest, canonical encoding and UTF-8 text", async () => {
  for (const bytes of [
    Buffer.of(0xff),
    Buffer.of(0),
    Buffer.from("a\u0001"),
    Buffer.alloc(8193, 97),
    Buffer.from("valid"),
  ]) {
    const { files, read, report } = fixture(bytes)
    const result = read()
    expect(files.exchange()).toBe("0")
    files.exchange(bytes.toString() === "valid" ? "eA==" : report)
    await expect(result).rejects.toThrow()
  }
  const { files, read, report } = fixture(Buffer.alloc(8192, 97))
  const invalid = read()
  files.exchange()
  files.exchange(`${report}=`)
  await expect(invalid).rejects.toThrow()
  const result = read()
  files.exchange()
  files.exchange(report)
  expect(await result).toHaveLength(8192)
})

test("a stalled frame retires pending reads while a late challenge can still receive a stop", async () => {
  const { controller, read, files } = fixture()
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const result = read()
  expect(files.exchange()).toBe("0")
  const frame = teamFileRenewal(reader, performance.now() + 50, controller)
  await writer.write(Buffer.from("running "))
  await expect(result).rejects.toThrow()
  expect(controller.signal.aborted).toBeTrue()
  const nonce = crypto.randomUUID()
  await writer.write(Buffer.from(`${nonce} AA==\n`))
  expect(await frame).toBe(`running ${nonce} AA==`)
  await writer.close()
})

test("a silent peer loses access before the stalled lease stream is cancelled", async () => {
  const { controller, read, files } = fixture()
  let cancelled = false
  const reader = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true
    },
  }).getReader()
  const result = read()
  expect(files.exchange()).toBe("0")
  const frame = teamFileRenewal(reader, performance.now() + 50, controller)
  await expect(result).rejects.toThrow()
  expect(controller.signal.aborted).toBeTrue()
  expect(cancelled).toBeFalse()
  await expect(frame).rejects.toThrow("unavailable")
  expect(cancelled).toBeTrue()
}, 10000)
