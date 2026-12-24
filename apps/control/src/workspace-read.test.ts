import { expect, spyOn, test } from "bun:test"
import {
  WORKSPACE_LIMITS,
  workspaceBytes,
  workspaceEnvelopeLimit,
  workspaceText,
} from "./workspace-bytes"
import { decodeWorkspaceFile } from "./workspace-file"
import { workspaceImagePath } from "./workspace-image"
import { workspaceModel3dPath } from "./workspace-model3d"
import { fetchWorkspaceContent } from "./workspace-read"
import { workspaceVideoPath } from "./workspace-video"

const envelope = (content: string) => ({
  type: "binary",
  encoding: "base64",
  content,
})

test("binary reads accept wrapped bytes, reject malformed data and honor decoded size", () => {
  const bytes = new Uint8Array([1, 2, 3, 4])
  expect(workspaceBytes(envelope("AQID\r\nBA=="), 4)).toEqual(bytes)
  expect(workspaceBytes(envelope("AQIDBA"), 4)).toEqual(bytes)
  expect(workspaceBytes(bytes, 4)).toBe(bytes)
  expect(workspaceBytes(bytes, 3)).toBeNull()
  expect(workspaceBytes(envelope("AQIDBA=="), 3)).toBeNull()
  for (const bad of ["", "  ", "QQ=Q", "%%%=", "AQIDBA==AA", "QQ==!"]) {
    expect(workspaceBytes(envelope(bad), 4)).toBeNull()
  }
  expect(workspaceBytes(envelope(`${" ".repeat(70_000)}AQID`), 4)).toBeNull()
  const tooLong = "é".repeat(WORKSPACE_LIMITS.file / 2 + 1)
  expect(workspaceText({ type: "text", content: tooLong })).toBeNull()
})

test("generic content is read once and classified under the specific format limits", () => {
  const bytes = Buffer.from("%PDF-1.7")
  let reads = 0
  const payload = {
    type: "binary",
    encoding: "base64",
    get content() {
      reads++
      return bytes.toString("base64")
    },
  }
  expect(decodeWorkspaceFile("/home/agent/report.pdf", payload)?.bytes).toEqual(
    new Uint8Array(bytes),
  )
  expect(reads).toBe(1)
  const image = new Uint8Array(WORKSPACE_LIMITS.image + 1)
  image.set([0x89, 0x50, 0x4e, 0x47])
  expect(decodeWorkspaceFile("/home/agent/a.png", image)).toBeNull()
  const archive = new Uint8Array(WORKSPACE_LIMITS.file + 1)
  archive.set([0x50, 0x4b])
  expect(decodeWorkspaceFile("/home/agent/a.zip", archive)).toBeNull()
  archive.set([0x1a, 0x45, 0xdf, 0xa3])
  expect(decodeWorkspaceFile("/home/agent/a.webm", archive)?.bytes).toBe(
    archive,
  )
})

test("all three live media paths apply desktop protections after URL decoding", () => {
  for (const [path, ext] of [
    [workspaceImagePath, "png"],
    [workspaceVideoPath, "mp4"],
    [workspaceModel3dPath, "glb"],
  ] as const) {
    for (const base of [
      "%00a",
      "a%5Cb",
      "a%0Ab",
      ".ssh/a",
      ".env.private",
      ".open-bot/a",
      ".openviking/a",
    ]) {
      expect(path(`/home/agent/workspace/${base}.${ext}`)).toBeNull()
    }
    expect(path(`file://remote/home/agent/workspace/a.${ext}`)).toBeNull()
    expect(path(`file:///home/agent/workspace/a%20b.${ext}`)).toBe(
      `/home/agent/workspace/a b.${ext}`,
    )
  }
})

test("refused, declared oversized and streamed oversized desktop responses release their readers", async () => {
  const get = spyOn(globalThis, "fetch")
  try {
    const limit = workspaceEnvelopeLimit("image")
    for (const reason of ["refusal", "declared", "streamed"]) {
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (reason === "streamed") {
            controller.enqueue(new Uint8Array(limit))
            controller.enqueue(new Uint8Array(1))
          }
        },
        cancel() {
          cancelled = true
        },
      })
      const res = new Response(stream, {
        status: reason === "refusal" ? 404 : 200,
        headers:
          reason === "declared" ? { "content-length": String(limit + 1) } : {},
      })
      get.mockResolvedValueOnce(res)
      const result = await fetchWorkspaceContent(
        "http://desktop/file",
        {},
        "image",
      )
      expect(result?.payload ?? null).toBeNull()
      expect(cancelled).toBe(true)
      expect(stream.locked).toBe(false)
    }
    get.mockResolvedValueOnce(Response.json(envelope("AQID")))
    expect(
      (await fetchWorkspaceContent("http://desktop/file", {}, "image"))
        ?.payload,
    ).toEqual(envelope("AQID"))
    expect(get.mock.calls[0]?.[1]?.redirect).toBe("error")
  } finally {
    get.mockRestore()
  }
})

test("disconnect discards a complete-looking JSON prefix and cancels a stalled desktop stream", async () => {
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(JSON.stringify(envelope("AQID"))),
      )
    },
    cancel() {
      cancelled = true
    },
  })
  const get = spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream))
  try {
    const stop = new AbortController()
    const read = fetchWorkspaceContent(
      "http://desktop/file",
      {},
      "file",
      stop.signal,
    )
    await Bun.sleep(0)
    stop.abort()
    expect((await read)?.payload).toBeNull()
    expect(cancelled).toBe(true)
    expect(stream.locked).toBe(false)
  } finally {
    get.mockRestore()
  }
})
