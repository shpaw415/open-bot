import { describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"

if (!GlobalRegistrator.isRegistered)
  GlobalRegistrator.register({ url: "http://localhost/" })

import type { ChatMessage } from "./chat-view"
import {
  forgetManifest,
  MEDIA_REFS_MAX,
  manifestEntries,
  mediaMapOf,
  mediaRefs,
  mediaSizesOf,
  mediaSourcesOf,
  readManifest,
  writeManifest,
} from "./media-manifest"

const W = "/home/agent/workspace"

function message(id: string, parts: Record<string, unknown>[]): ChatMessage {
  return { info: { id, role: "assistant" }, parts } as ChatMessage
}

const row = (
  messageId: string,
  path: string,
  extra: Record<string, unknown> = {},
) => ({
  messageId,
  path,
  url: `/api/workspace/snapshot/abc/${path.split("/").pop()}`,
  width: 1920,
  height: 1200,
  ...extra,
})

describe("mediaRefs", () => {
  test("lists the workspace media the loaded messages show, once each", () => {
    const refs = mediaRefs([
      message("m1", [
        {
          type: "text",
          text: `![a](${W}/shot.png)\n![b](<${W}/with space.png>)\n\`${W}/clip.mp4\`\n![same](${W}/shot.png)`,
        },
        {
          type: "file",
          url: "file:///home/agent/workspace/upload.webp",
          mime: "image/webp",
        },
      ]),
      message("m2", [
        { type: "text", text: `![c](${W}/scene.glb) ![no](${W}/notes.txt)` },
      ]),
      message("", [{ type: "text", text: `![x](${W}/orphan.png)` }]),
    ])
    expect(refs).toEqual([
      { messageId: "m1", path: `${W}/shot.png` },
      { messageId: "m1", path: `${W}/with space.png` },
      { messageId: "m1", path: `${W}/clip.mp4` },
      { messageId: "m1", path: `${W}/upload.webp` },
      { messageId: "m2", path: `${W}/scene.glb` },
    ])
  })

  test("keeps to workspace paths and to the limit", () => {
    const many = Array.from(
      { length: MEDIA_REFS_MAX + 40 },
      (_, index) => `${W}/${index}.png`,
    )
    const refs = mediaRefs([
      message("m", [
        { type: "text", text: many.map((p) => `![i](${p})`).join("\n") },
      ]),
      message("n", [
        { type: "text", text: `![z](${W}/zzz.png) ![bad](/etc/hosts.png)` },
      ]),
    ])
    expect(refs).toHaveLength(MEDIA_REFS_MAX)
    expect(refs.every((ref) => ref.messageId === "m")).toBe(true)
    expect(mediaRefs([], 5)).toEqual([])
  })
})

describe("manifest", () => {
  test("keeps sound snapshot rows only, thumbnail included", () => {
    const entries = manifestEntries({
      media: [
        row("m1", `${W}/a.png`, {
          thumb: "/api/workspace/snapshot/abc/thumb.webp",
        }),
        row("m1", `${W}/b.png`),
        row("m2", `${W}/c.png`, { url: "https://evil.example/steal.png" }),
        row("m3", `${W}/d.png`, {
          thumb: "/api/workspace/image?path=x",
          width: 0,
        }),
        {
          messageId: 4,
          path: `${W}/e.png`,
          url: "/api/workspace/snapshot/x/e.png",
        },
        null,
      ],
    })
    expect([...entries.keys()]).toEqual([
      `m1\n${W}/a.png`,
      `m1\n${W}/b.png`,
      `m3\n${W}/d.png`,
    ])
    expect(entries.get(`m1\n${W}/a.png`)).toEqual({
      url: "/api/workspace/snapshot/abc/a.png",
      thumb: "/api/workspace/snapshot/abc/thumb.webp",
      width: 1920,
      height: 1200,
    })
    expect(entries.get(`m3\n${W}/d.png`)).toMatchObject({
      thumb: null,
      width: null,
    })
    expect(manifestEntries({ media: "nope" }).size).toBe(0)
    expect(manifestEntries(undefined).size).toBe(0)
  })

  test("derives the pinning map, the sizes by URL and the thumbnail sources", () => {
    const entries = manifestEntries({
      media: [
        row("m1", `${W}/a.png`, {
          thumb: "/api/workspace/snapshot/abc/thumb.webp",
        }),
        row("m2", `${W}/b.png`, { width: null, height: null }),
      ],
    })
    expect([...mediaMapOf(entries)]).toEqual([
      [`m1\n${W}/a.png`, "/api/workspace/snapshot/abc/a.png"],
      [`m2\n${W}/b.png`, "/api/workspace/snapshot/abc/b.png"],
    ])
    const sizes = mediaSizesOf(entries)
    expect(sizes.get("/api/workspace/snapshot/abc/a.png")).toEqual({
      width: 1920,
      height: 1200,
    })
    expect(sizes.get("/api/workspace/snapshot/abc/thumb.webp")).toEqual({
      width: 1920,
      height: 1200,
    })
    expect(sizes.get("/api/workspace/snapshot/abc/b.png")).toEqual({
      width: null,
      height: null,
    })
    expect([...mediaSourcesOf(entries)]).toEqual([
      [
        "/api/workspace/snapshot/abc/thumb.webp",
        "/api/workspace/snapshot/abc/a.png",
      ],
    ])
  })
})

describe("kept manifest", () => {
  test("round-trips a thread's entries and forgets them on request", () => {
    expect(readManifest("ses_keep")).toBeNull()
    const entries = manifestEntries({
      media: [
        row("m1", `${W}/a.png`, {
          thumb: "/api/workspace/snapshot/abc/thumb.webp",
        }),
      ],
    })
    writeManifest("ses_keep", entries)
    expect(readManifest("ses_keep")).toEqual(entries)
    forgetManifest("ses_keep")
    expect(readManifest("ses_keep")).toBeNull()
  })

  test("drops a stored thread whose entries no longer look like snapshots", () => {
    localStorage.setItem(
      "ob-media:ses_bad",
      JSON.stringify({ v: 1, media: [["k", { url: "javascript:alert(1)" }]] }),
    )
    expect(readManifest("ses_bad")?.size).toBe(0)
    localStorage.setItem("ob-media:ses_old", JSON.stringify({ media: [] }))
    expect(readManifest("ses_old")).toBeNull()
    localStorage.setItem("ob-media:ses_broken", "{not json")
    expect(readManifest("ses_broken")).toBeNull()
  })

  test("keeps the newest threads only", () => {
    for (let index = 0; index < 26; index += 1)
      writeManifest(`ses_${String(index).padStart(2, "0")}`, new Map())
    expect(readManifest("ses_00")).toBeNull()
    expect(readManifest("ses_01")).toBeNull()
    expect(readManifest("ses_25")?.size).toBe(0)
    forgetManifest("ses_25")
    expect(readManifest("ses_25")).toBeNull()
  })
})
