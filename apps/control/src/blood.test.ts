import { expect, test } from "bun:test"
import { bloodJob, checkPng, confirmedRemoval, parseDraft, runnerArgs } from "./blood"

const request = {
  operation: "text",
  html: "<p>hello</p>",
  sessionId: "ses_sample",
}
test("only offline, bounded draft inputs are accepted", () => {
  const d = parseDraft(request)
  expect(d.width).toBe(1280)
  const args = runnerArgs("fixture", d)
  expect(args.join(" ")).toContain("--network none --read-only")
  expect(args.join(" ")).toContain(
    "--cap-drop ALL --security-opt no-new-privileges",
  )
  expect(args).not.toContain(request.html)
  expect(args).not.toContain(request.sessionId)
  for (const invalid of [
    { operation: "eval" },
    { sessionId: "../bad" },
    { width: 0 },
    { height: 1.5 },
    { width: 2200, height: 2200 },
    { html: "😀".repeat(32000) },
    { html: " " },
    { url: "https://example.com" },
    { cookie: "secret" },
    { html: "<input type=password>" },
    { html: '<img src="/x.png">' },
    { html: '<script src="x"></script>' },
    { html: '<link rel="stylesheet" href="x">' },
  ])
    expect(() => parseDraft({ ...request, ...invalid })).toThrow()
  expect(() => checkPng(Buffer.from("invalid"), 1280, 800)).toThrow(
    "bad_output",
  )
})
test("a disabled runner cannot dispatch or echo an input", async () => {
  const r = await bloodJob("a", request, new AbortController().signal, () => {
    throw new Error("should never run")
  })
  expect(r.status).toBe("unavailable")
  expect(JSON.stringify(r)).not.toContain("hello")
})

test("a late Docker create cannot release capacity on an empty removal receipt", () => {
  const name = "ob-blood-" + crypto.randomUUID()
  const receipt = (value: string, code = 0) => ({ code, data: Buffer.from(value) })
  expect(confirmedRemoval(name, receipt(""))).toBe(false)
  expect(confirmedRemoval(name, receipt(name + "-other"))).toBe(false)
  expect(confirmedRemoval(name, receipt(name, 1))).toBe(false)
  expect(confirmedRemoval(name, null)).toBe(false)
  expect(confirmedRemoval(name, receipt(name + "\n"))).toBe(true)
})
