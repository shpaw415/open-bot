import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { plan, run } from "./generate-narration"

test("all clips have distinct destinations; invalid filters fail closed", () => {
  const { jobs } = plan([])
  expect(jobs).toHaveLength(4 * 2 * 2 * 37)
  expect(new Set(jobs.map(j => j.name)).size).toBe(jobs.length)
  expect(() => plan(["--lang", "invalid", "--generate"])).toThrow("No matching")
})

test("dry run, interrupted batch, resume and changed voice", async () => {
  const root = mkdtempSync(join(tmpdir(), "narration-"))
  const env = { XAI_API_KEY: "fixture" }
  const args = ["--guide", "laya", "--cue", "welcome", "--lang", "en"]
  const ids: string[] = []
  const mock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    expect(req.url).toBe("https://api.x.ai/v1/tts")
    expect(req.headers.get("authorization")).toBe("Bearer fixture")
    const payload = await req.json()
    expect(payload.text).toContain("<soft>")
    ids.push(payload.voice_id)
    if (ids.length === 2) return new Response(null, { status: 429 })
    return Response.json({ audio: Buffer.from("ID3".padEnd(200)).toString("base64"),
      duration: 1, audio_timestamps: {graph_chars:["a"], graph_times:[[0,1]]} })
  }) as typeof fetch
  try {
    await run(args, root, env, mock)
    expect(ids).toEqual([])
    args.push("--generate")
    await expect(run(args, root, env, mock)).rejects.toThrow("429")
    await run(args, root, env, mock)
    await run(args, root, {...env, XAI_VOICE_LAYA_MALE:"custom"}, mock)
    expect(ids).toEqual(["ara", "leo", "leo", "custom"])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
