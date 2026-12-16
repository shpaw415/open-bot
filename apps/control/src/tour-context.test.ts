import { expect, test } from "bun:test"
import { acceptTourContext, requestTourContext } from "./tour-context"

const names = ["page", "chat.write"]
const pages = ["/chat", "/automations", "/automations?job=new"]
const snapshot = { page: "/chat", language: "fr", layout: "desktop", targets: [] }

function probe(user: string) {
  let nonce = ""
  const result = requestTourContext(user, (id) => { nonce = id })
  const body = { op: "context", nonce, ...snapshot }
  return { result, body, accept: (data: unknown = body) => acceptTourContext(user, data, names, pages) }
}

test("only the first reply matching both account and current nonce wins", async () => {
  const a = probe("a"), b = probe("b")
  expect(a.body.nonce).not.toBe(b.body.nonce)
  expect(a.accept(b.body)).toBe(false)
  expect(b.accept(a.body)).toBe(false)
  expect(a.accept()).toBe(true)
  expect(a.accept()).toBe(false)
  expect(await a.result).toEqual({ available: true, ...snapshot })
  const next = probe("a")
  expect(next.accept(a.body)).toBe(false)
  expect(next.accept({ ...next.body, page: null })).toBe(true)
  expect(await next.result).toEqual({ available: false, reason: "unsupported_page" })
  expect(b.accept()).toBe(true)
})

test("reject malformed replies without consuming the probe; rebuild only permitted facts", async () => {
  const { body, accept, result } = probe("filter")
  for (const invalid of [null, [], { ...body, op: "progress" }, { ...body, layout: "private" },
    { ...body, language: ["en"] }, { ...body, page: "/admin" }, { ...body, page: "https://example.com/chat" },
    { ...body, targets: Array(129).fill(null) }]) expect(accept(invalid)).toBe(false)
  expect(accept({ ...body, page: "/chat?thread=secret&job=new#secret", text: "secret", targets: [
    null, { name: "secret", disabled: false }, { name: "page", disabled: "false" },
    { name: "chat.write", disabled: true, value: "secret" }, { name: "chat.write", disabled: false },
  ] })).toBe(true)
  expect(await result).toEqual({ available: true, ...snapshot, targets: [{ name: "chat.write", disabled: true }] })
})

test("only the new-job route retains a query", async () => {
  for (const [raw, page] of [["/automations?job=private#job=new", "/automations"],
    ["/automations?x=private&job=new&other=private", "/automations?job=new"]]) {
    const p = probe("route")
    expect(p.accept({ ...p.body, page: raw })).toBe(true)
    expect(await p.result).toEqual({ available: true, ...snapshot, page })
  }
})

test("excess probes emit nothing; timeout and emission failure both free capacity", async () => {
  const waiting = Array.from({ length: 64 }, (_, i) => probe(`cap-${i}`))
  for (const user of ["cap-0", "overflow"]) {
    const p = probe(user)
    expect(p.body.nonce).toBe("")
    expect(await p.result).toEqual({ available: false, reason: "busy" })
  }
  const first = waiting.shift()!
  for (const p of waiting) expect(p.accept()).toBe(true)
  expect(await probe("cap-0").result).toEqual({ available: false, reason: "busy" })
  expect(await first.result).toEqual({ available: false, reason: "timeout" })
  expect(first.accept()).toBe(false)
  expect(await requestTourContext("cap-0", () => { throw Error("secret") }))
    .toEqual({ available: false, reason: "emit_failed" })
  expect(probe("cap-0").accept()).toBe(true)
})
