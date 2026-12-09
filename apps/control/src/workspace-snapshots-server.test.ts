import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"

// The media store's folder is read from the environment once, at import:
// set it before anything loads the snapshots module.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "ob-snapshots-http-"))

const db: Db = openDatabase(join(process.env.DATA_DIR, "bot.sqlite"))
const { createServer } = await import("./server")
const { hashPassword } = await import("./passwords")
const { ADOPT_MAX, MEDIA_DIR, loadSharp, snapshotOne, THUMB_NAME } =
  await import("./workspace-snapshots")

/**
 * The dashboard's media routes through the real listener: the manifest
 * that also queues adoption, and the snapshot and thumbnail files with
 * their yearly caching.
 */

const PASSWORD = "correct horse battery"
function user(email: string): User {
  const row: User = {
    id: crypto.randomUUID(),
    email,
    passwordHash: hashPassword(PASSWORD),
    role: "user",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
  }
  db.createUser(row)
  db.ensureDesktop({
    userId: row.id,
    llmToken: `token-${email}`,
    opencodePassword: "pw",
    vikingKey: `root-${email}`,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  } as never)
  return row
}
const owner = user("owner@example.com")
const other = user("other@example.com")

const server = createServer(
  db,
  {} as never,
  "127.0.0.1",
  { emit() {} } as never,
  { port: 0 },
)
const base = `http://127.0.0.1:${server.port}`

async function signIn(who: User): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: who.email, password: PASSWORD }),
  })
  expect(res.status).toBe(200)
  return (res.headers.getSetCookie?.()[0] ?? "").split(";")[0]
}
let ownerCookie = ""
let otherCookie = ""

const SESSION = "ses_media_http"
const W = "/home/agent/workspace"
const post = (cookie: string, body: string, raw = false) =>
  fetch(`${base}/api/workspace/snapshots`, {
    method: "POST",
    headers: {
      cookie,
      "content-type": raw ? "text/plain" : "application/json",
    },
    body,
  })

beforeAll(async () => {
  ownerCookie = await signIn(owner)
  otherCookie = await signIn(other)
})

afterAll(() => {
  server.stop(true)
  rmSync(process.env.DATA_DIR as string, { recursive: true, force: true })
})

test("the manifest routes need a session", async () => {
  expect(
    (await fetch(`${base}/api/workspace/snapshots?sessionId=${SESSION}`))
      .status,
  ).toBe(401)
  expect((await post("", "{}")).status).toBe(401)
})

test("the manifest answers for the signed-in user only, and names what may be adopted", async () => {
  const empty = await post(ownerCookie, JSON.stringify({ sessionId: SESSION }))
  expect(empty.status).toBe(200)
  expect(await empty.json()).toEqual({ media: [], queued: 0 })

  expect((await post(ownerCookie, JSON.stringify({}))).status).toBe(400)
  expect((await post(ownerCookie, "{not json", true)).status).toBe(400)

  const asked = await post(
    ownerCookie,
    JSON.stringify({
      sessionId: SESSION,
      media: [
        { messageId: "m1", path: `${W}/a.png` },
        { messageId: "m2", path: "file:///home/agent/workspace/v/clip.mp4" },
        { messageId: "m3", path: "/etc/passwd" },
        { messageId: "m4", path: "/home/agent/.ssh/id_rsa" },
        { messageId: "", path: `${W}/b.png` },
        { path: `${W}/c.png` },
        null,
        "junk",
      ],
    }),
  )
  expect(asked.status).toBe(200)
  // The two workspace media are queued (the desktop is not there to
  // answer, which the queue tolerates); everything else named nothing.
  expect(await asked.json()).toEqual({ media: [], queued: 2 })

  const many = Array.from({ length: ADOPT_MAX + 20 }, (_, index) => ({
    messageId: `m${index}`,
    path: `${W}/${index}.png`,
  }))
  expect(
    (
      (await (
        await post(
          ownerCookie,
          JSON.stringify({ sessionId: SESSION, media: many }),
        )
      ).json()) as {
        queued: number
      }
    ).queued,
  ).toBe(ADOPT_MAX)
})

test("a snapshot is served immutable, its thumbnail as WebP, and never across users", async () => {
  const sharp = await loadSharp()
  // A real 64x40 PNG: the thumbnail pipeline needs a decodable image.
  const png = sharp
    ? await sharp({
        create: { width: 64, height: 40, channels: 3, background: "#3a6ea5" },
      })
        .png()
        .toBuffer()
    : Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
  const upstream = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        type: "binary",
        encoding: "base64",
        content: png.toString("base64"),
      }),
  })
  try {
    await snapshotOne(
      db,
      owner.id,
      SESSION,
      `http://127.0.0.1:${upstream.port}`,
      {},
      {
        messageId: "m1",
        path: `${W}/shot.png`,
        kind: "image",
      },
    )
  } finally {
    upstream.stop(true)
  }
  const manifest = (await (
    await fetch(`${base}/api/workspace/snapshots?sessionId=${SESSION}`, {
      headers: { cookie: ownerCookie },
    })
  ).json()) as {
    media: {
      url: string
      thumb: string | null
      width: number | null
      height: number | null
    }[]
  }
  expect(manifest.media).toHaveLength(1)
  const [row] = manifest.media
  expect(row).toMatchObject({
    width: sharp ? 64 : null,
    height: sharp ? 40 : null,
  })
  expect(row.thumb).toBe(
    sharp
      ? `${row.url.slice(0, row.url.lastIndexOf("/"))}/${THUMB_NAME}`
      : null,
  )

  const file = await fetch(`${base}${row.url}`, {
    headers: { cookie: ownerCookie },
  })
  expect(file.status).toBe(200)
  expect(file.headers.get("content-type")).toBe("image/png")
  expect(file.headers.get("cache-control")).toBe(
    "private, max-age=31536000, immutable",
  )
  expect(new Uint8Array(await file.arrayBuffer()).byteLength).toBe(
    png.byteLength,
  )
  expect((await fetch(`${base}${row.url}`)).status).toBe(401)
  expect(
    (await fetch(`${base}${row.url}`, { headers: { cookie: otherCookie } }))
      .status,
  ).toBe(404)

  if (sharp && row.thumb) {
    const thumb = await fetch(`${base}${row.thumb}`, {
      headers: { cookie: ownerCookie },
    })
    expect(thumb.status).toBe(200)
    expect(thumb.headers.get("content-type")).toBe("image/webp")
    expect(thumb.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    )
    // Not upscaled past its own size: a small image keeps its pixels.
    expect(
      await sharp(new Uint8Array(await thumb.arrayBuffer())).metadata(),
    ).toMatchObject({ width: 64, height: 40, format: "webp" })
  }
  expect(
    (
      await (
        await fetch(`${base}/api/workspace/snapshots?sessionId=${SESSION}`, {
          headers: { cookie: otherCookie },
        })
      ).json()
    ).media,
  ).toEqual([])

  // A thumbnail nobody generated is a plain not-found, never the original.
  writeFileSync(join(MEDIA_DIR, "orphan"), png)
  db.createWorkspaceMedia({
    id: "orphan",
    userId: owner.id,
    sessionId: SESSION,
    messageId: "m2",
    path: `${W}/gone.png`,
    mime: "image/png",
    bytes: png.byteLength,
    width: null,
    height: null,
    createdAt: Date.now(),
  })
  expect(
    (
      await fetch(`${base}/api/workspace/snapshot/orphan/${THUMB_NAME}`, {
        headers: { cookie: ownerCookie },
      })
    ).status,
  ).toBe(404)
})
