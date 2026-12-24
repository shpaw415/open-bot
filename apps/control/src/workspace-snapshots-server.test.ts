import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"

// The media store's folder is read from the environment once, at import:
// set it before anything loads the snapshots module.
const dataDir = mkdtempSync(join(tmpdir(), "ob-snapshots-http-"))
process.env.DATA_DIR = dataDir

const db: Db = openDatabase(join(dataDir, "bot.sqlite"))
const { createServer } = await import("./server")
const { hashPassword, sha256 } = await import("./passwords")
const {
  ADOPT_MAX,
  adoptionDone,
  MEDIA_DIR,
  mediaManifest,
  snapshotOne,
  THUMB_NAME,
} = await import("./workspace-snapshots")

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
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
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
  // Drain both adoptions before another test installs its desktop endpoint.
  await adoptionDone(owner.id)
})

// A real 64x40 PNG, made by the runtime's own pipeline from a 1x1 pixel:
// the thumbnail needs a decodable image.
const PX1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
)
const png = new Uint8Array(
  await new Bun.Image(PX1).resize(64, 40).png().bytes(),
)

test("a snapshot is served immutable, its thumbnail as WebP, and never across users", async () => {
  const upstream = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        type: "binary",
        encoding: "base64",
        content: Buffer.from(png).toString("base64"),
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
  expect(row).toMatchObject({ width: 64, height: 40 })
  expect(row.thumb).toBe(
    `${row.url.slice(0, row.url.lastIndexOf("/"))}/${THUMB_NAME}`,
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

  {
    const thumb = await fetch(`${base}${row.thumb}`, {
      headers: { cookie: ownerCookie },
    })
    expect(thumb.status).toBe(200)
    expect(thumb.headers.get("content-type")).toBe("image/webp")
    expect(thumb.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    )
    // Not upscaled past its own size: a small image keeps its pixels.
    const bytes = new Uint8Array(await thumb.arrayBuffer())
    expect(await new Bun.Image(bytes).metadata()).toEqual({
      width: 64,
      height: 40,
      format: "webp",
    })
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

test("a file named thumb.webp and its thumbnail have distinct immutable URLs and damaged originals do not cache", async () => {
  const id = "original-webp"
  const sessionId = "same-name"
  const original = await new Bun.Image(png).webp().bytes()
  const thumb = await new Bun.Image(png).resize(16).webp().bytes()
  mkdirSync(MEDIA_DIR, { recursive: true })
  writeFileSync(join(MEDIA_DIR, id), original)
  writeFileSync(join(MEDIA_DIR, `${id}.thumb`), thumb)
  db.createWorkspaceMedia({
    id,
    userId: owner.id,
    sessionId,
    messageId: "thumb-collision",
    path: `${W}/thumb.webp`,
    mime: "image/webp",
    bytes: original.byteLength,
    width: 64,
    height: 40,
    createdAt: Date.now(),
  })
  const [row] = mediaManifest(db, owner.id, sessionId)
  expect(row.url).not.toBe(row.thumb)
  const get = (path: string) =>
    fetch(base + path, { headers: { cookie: ownerCookie } })
  expect(await (await get(row.url)).bytes()).toEqual(new Uint8Array(original))
  if (!row.thumb) throw new Error("missing thumbnail")
  expect(await (await get(row.thumb)).bytes()).toEqual(new Uint8Array(thumb))
  writeFileSync(join(MEDIA_DIR, id), original.subarray(0, 4))
  const broken = await get(row.url)
  expect(broken.status).toBe(404)
  expect(broken.headers.get("cache-control")).toContain("no-store")
})

test("live workspace reads check the session and desktop before the fetch and before delivery", async () => {
  const docker = await import("./docker")
  const actor = user("workspace@example.com")
  const glb = Buffer.alloc(12)
  glb.write("glTF")
  glb.writeUInt32LE(2, 4)
  glb.writeUInt32LE(12, 8)
  const fixtures = [
    ["image", `${W}/a.png`, "image/png", png],
    [
      "video",
      `${W}/b.webm`,
      "video/webm",
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
    ],
    ["model3d", `${W}/c.glb`, "model/gltf-binary", glb],
    [
      "file",
      "/home/agent/docs/100%25.pdf",
      "application/pdf",
      Buffer.from("%PDF-test"),
    ],
  ] as const
  let transfer = () => {}
  const seen: URL[] = []
  const daemon = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      seen.push(url)
      const file = fixtures.find(
        ([, path]) => decodeURIComponent(path) === url.searchParams.get("path"),
      )
      if (!file) return new Response(null, { status: 404 })
      transfer()
      return Response.json({
        type: "binary",
        encoding: "base64",
        content: Buffer.from(file[3]).toString("base64"),
      })
    },
  })
  const wake = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  const baseUrl = spyOn(docker, "endpoint").mockImplementation(
    async (userId) => {
      if (userId !== actor.id) throw new Error("no fixture for this desktop")
      return daemon.url.origin
    },
  )
  try {
    for (const [kind, path, mime, bytes] of fixtures) {
      const id = crypto.randomUUID()
      db.createSession({
        id,
        userId: actor.id,
        tokenHash: sha256(id),
        expiresAt: Date.now() + 60_000,
      })
      const get = () =>
        fetch(
          `${base}/api/workspace/${kind}?path=${encodeURIComponent(path)}`,
          { headers: { cookie: `ob_session=${id}` } },
        )
      transfer = () => {}
      const allowed = await get()
      expect(allowed.status).toBe(200)
      expect(allowed.headers.get("content-type")).toBe(mime)
      expect(allowed.headers.get("cache-control")).toBe("private, no-store")
      expect(await allowed.bytes()).toEqual(new Uint8Array(bytes))
      expect(seen.at(-1)?.searchParams.get("directory")).toBe(
        kind === "file" ? "/home/agent/docs" : null,
      )
      for (const invalidate of [
        () =>
          db.rotateDesktopTokens(actor.id, {
            llmToken: crypto.randomUUID(),
            opencodePassword: crypto.randomUUID(),
            vikingKey: crypto.randomUUID(),
          }),
        () => db.deleteSession(id),
      ]) {
        transfer = invalidate
        const refused = await get()
        expect(refused.status).toBe(404)
        expect(refused.headers.get("cache-control")).toContain("no-store")
        expect(await refused.json()).toEqual({ error: "not found" })
      }
      expect((await get()).status).toBe(401)
    }
    const count = seen.length
    expect(count).toBe(fixtures.length * 3)
    const id = crypto.randomUUID()
    db.createSession({
      id,
      userId: actor.id,
      tokenHash: sha256(id),
      expiresAt: Date.now() + 60_000,
    })
    wake.mockImplementationOnce(async () => {
      db.deleteSession(id)
    })
    const refused = await fetch(`${base}/api/workspace/image?path=${W}/a.png`, {
      headers: { cookie: `ob_session=${id}` },
    })
    expect(refused.status).toBe(404)
    expect(seen.length).toBe(count)
  } finally {
    wake.mockRestore()
    baseUrl.mockRestore()
    daemon.stop(true)
  }
})
