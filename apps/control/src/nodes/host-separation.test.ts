import { expect, test } from "bun:test"
import { conflictingHosts, hostStamps, parseHostReply } from "./host-separation"

const nonce = "a".repeat(64)
const first = {
  machine: "1".repeat(32),
  boot: "11111111-1111-4111-8111-111111111111",
  daemon: "aaaabbbb-cccc-dddd-eeee-000000000000",
}
const second = {
  machine: "2".repeat(32),
  boot: "22222222-2222-4222-8222-222222222222",
  daemon: "ffffbbbb-cccc-dddd-eeee-000000000000",
}

test("each named host must be consistent and each identifying value must be distinct across nodes", () => {
  const a = { node: "a", stamps: hostStamps(nonce, first) }
  const b = { node: "b", stamps: hostStamps(nonce, second) }
  expect(conflictingHosts([a, b, a, b]).size).toBe(0)
  for (const key of ["machine", "boot", "daemon"] as const) {
    const stamps = hostStamps(nonce, { ...second, [key]: first[key] })
    expect(conflictingHosts([a, { node: "b", stamps }, a])).toEqual(
      new Set(["a", "b"]),
    )
    expect(conflictingHosts([{ node: "b", stamps }, b])).toEqual(new Set(["b"]))
  }
})

test("incomplete host evidence and replayed or overlong replies fail closed", () => {
  for (const change of [
    { machine: "0".repeat(32) },
    { machine: "uninitialized" },
    { boot: "" },
    { boot: "0".repeat(36) },
    { daemon: "" },
    { daemon: "<no value>" },
    { daemon: "abc\n123" },
  ])
    expect(() => hostStamps(nonce, { ...first, ...change })).toThrow()
  const stamps = hostStamps(nonce, first)
  const next = hostStamps("b".repeat(64), first)
  for (const stamp of stamps) expect(next).not.toContain(stamp)
  const line = "request"
  const valid = `${line} running ${stamps.join(" ")}\n`
  expect(parseHostReply(line, valid)).toEqual(stamps)
  for (const bad of [
    valid.trim(),
    `${valid}\n`,
    `${valid}extra`,
    valid.replace(line, "old"),
    valid.replace("running", "partial"),
    valid.replace(stamps[0], "x"),
  ])
    expect(() => parseHostReply(line, bad)).toThrow()
})
