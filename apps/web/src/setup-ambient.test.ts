import { expect, spyOn, test } from "bun:test"
import { AmbientBed } from "./setup-ambient"

test("setup sends the full speech request and aborts generation on stop", async () => {
  const text = `${"a".repeat(4000)} z`
  const errors: string[] = []
  const bed = new AmbientBed(() => {})
  const upstream = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("audio"),
  )
  try {
    const reading = bed.say(text, "laya", "en", () => errors.push("failed"))
    const [url, options] = upstream.mock.calls[0]
    expect(url).toBe("/api/tts")
    expect(JSON.parse(String(options?.body))).toEqual({ text })
    bed.stopVoice()
    expect(options?.signal?.aborted).toBe(true)
    await reading
    expect(errors).toEqual([])
  } finally {
    bed.dispose()
    upstream.mockRestore()
  }
})
