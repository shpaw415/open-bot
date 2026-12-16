import { expect, test } from "bun:test"
import type { Db, User } from "@open-bot/db"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handlePluginMedia } from "./plugin-media-handler"

const db = {} as Db
const user = { id: "owner" } as User
const post = (body: unknown = { prompt: "sky" }) => new Request("http://control/", { method: "POST", body: JSON.stringify(body) })
const service = (entry: unknown) => ({ model: "chosen", request: async () => Response.json({ data: [entry] }).body! })
const encoded = (bytes: Buffer) => ({ b64_json: bytes.toString("base64") })

function glb(uri?: string) {
  const json = JSON.stringify({ asset: { version: "2.0" }, images: uri ? [{ uri }] : [] })
  const bytes = Buffer.alloc(20 + Math.ceil(json.length / 4) * 4, 32)
  bytes.write("glTF")
  bytes.writeUInt32LE(2, 4)
  bytes.writeUInt32LE(bytes.length, 8)
  bytes.writeUInt32LE(bytes.length - 20, 12)
  bytes.write("JSON" + json, 16)
  return bytes
}

test("invalid requests, external resources and stale selections never authorize fallback", async () => {
  for (const body of [{ prompt: " " }, { prompt: "a".repeat(65536) }, { prompt: "x", url: "https://other" }]) {
    expect((await handlePluginMedia(post(body), db, user, "image", () => null)).status).toBe(400)
  }
  for (const [kind, entry] of [
    ["image", { url: "http://localhost/secret" }], ["image", { b64_json: "/9j/!!!!" }],
    ["image", encoded(Buffer.from("GIF89a"))], ["video", encoded(Buffer.from("0000ftypavif0000"))],
    ["model3d", encoded(glb("https://other/texture"))], ["video", encoded(glb())],
  ] as const) {
    const res = await handlePluginMedia(post(), db, user, kind, () => service(entry))
    expect(res.status).toBe(502)
    expect(res.headers.has("x-open-bot-media")).toBeFalse()
  }
  const stale = await handlePluginMedia(post(), db, user, "video", () => { throw Error("private") })
  expect(stale.status).toBe(502)
  expect(await stale.text()).not.toContain("private")
})

test("desktop commands through control: selected bytes, explicit fallback, refusal and redirect", async () => {
  const home = mkdtempSync(join(tmpdir(), "plugin-media-"))
  const samples = {
    image: Buffer.from("89504e470d0a1a0a", "hex"),
    video: Buffer.from("000000106674797069736f6d00000000", "hex"),
    model3d: glb(),
  }
  let mode = "selected"
  const calls: unknown[] = []
  let hits = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    hits++
    const path = new URL(req.url).pathname
    if (req.headers.get("authorization") !== "Bearer desktop") return new Response(null, { status: 401 })
    if (mode === "redirect") return Response.redirect(new URL("/other", req.url), 307)
    if (mode === "bare") return new Response(null, { status: 204 })
    const kind = path.slice("/llm/v1/plugin-media/".length) as keyof typeof samples
    return handlePluginMedia(req, db, user, kind, (_, uid, selected) => {
      if (mode === "fallback") return null
      if (mode === "stale") throw Error("private")
      return { model: "chosen", async request(body) {
        calls.push([uid, path, body])
        return service(encoded(samples[selected])).request()
      } }
    })
  } })
  async function run(script: string) {
    const base = server.url.origin
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, `../../../images/opencode/gen-${script}.ts`), "sky"], {
      env: { HOME: home, OPEN_BOT_CONTROL_URL: base, OPEN_BOT_LLM_URL: `${base}/llm/v1`, OPEN_BOT_LLM_TOKEN: "desktop" },
      stderr: "pipe", stdout: "pipe",
    })
    return { code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() }
  }
  try {
    for (const [script, kind, ext] of [["image", "image", "png"], ["video", "video", "mp4"], ["3d", "model3d", "glb"]] as const) {
      const result = await run(script)
      expect(result.code).toBe(0)
      expect(calls.pop()).toEqual(["owner", `/llm/v1/plugin-media/${kind}`, { model: "chosen", prompt: "sky" }])
      const file = result.out.trim().replace(/^saved /, "")
      expect(file.endsWith(`.${ext}`)).toBeTrue()
      expect(Buffer.from(await Bun.file(file).arrayBuffer())).toEqual(samples[kind])
    }
    mode = "fallback"
    expect((await run("image")).err).toContain("no image provider configured")
    for (mode of ["bare", "stale", "redirect"]) {
      const result = await run("image")
      expect(result.code).toBe(1)
      expect(result.err).toContain("plugin image generation failed")
      expect(result.err).not.toContain("private")
    }
    expect(hits).toBe(7)
  } finally {
    server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
})
