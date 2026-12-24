import { afterAll, expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"

const dataDir = mkdtempSync(join(tmpdir(), "ob-snapshots-"))
process.env.DATA_DIR = dataDir

const db: Db = openDatabase(join(dataDir, "bot.sqlite"))
afterAll(() => {
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
})

const {
  ADOPT_MAX,
  DEFAULT_MEDIA_CAP_MB,
  MEDIA_CAP_KEY,
  MAX_MEDIA_CAP_MB,
  MEDIA_DIR,
  adoptSessionMedia,
  adoptTarget,
  adoptTargets,
  adoptable,
  adoptionDone,
  collectTargets,
  deleteSessionMedia,
  deleteUserMedia,
  mediaCapMb,
  mediaManifest,
  pruneWorkspaceMedia,
  snapshotOne,
  snapshotUrlFor,
  thumbnailOf,
} = await import("./workspace-snapshots")

const admin: User = {
  id: "u1",
  email: "admin@localhost",
  passwordHash: "x",
  role: "admin",
  createdAt: 0,
  mustChangePassword: false,
  disabled: false,
}

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

function assistantMessage(options: {
  id: string
  completed: number
  text?: string
  fileUrl?: string
}) {
  return {
    info: {
      id: options.id,
      role: "assistant",
      time: { completed: options.completed },
    },
    parts: [
      ...(options.text ? [{ type: "text", text: options.text }] : []),
      ...(options.fileUrl
        ? [{ type: "file", url: options.fileUrl, mime: "image/png" }]
        : []),
    ],
  }
}

test("media cap defaults, parses, and clamps", () => {
  expect(mediaCapMb(db)).toBe(DEFAULT_MEDIA_CAP_MB)
  db.setSetting(MEDIA_CAP_KEY, "512")
  expect(mediaCapMb(db)).toBe(512)
  db.setSetting(MEDIA_CAP_KEY, "-5")
  expect(mediaCapMb(db)).toBe(DEFAULT_MEDIA_CAP_MB)
  db.setSetting(MEDIA_CAP_KEY, String(MAX_MEDIA_CAP_MB * 10))
  expect(mediaCapMb(db)).toBe(MAX_MEDIA_CAP_MB)
  db.setSetting(MEDIA_CAP_KEY, "512")
})

test("collectTargets scans recent assistant media only", () => {
  const now = Date.now()
  expect(
    collectTargets(
      assistantMessage({
        id: "m1",
        completed: now,
        text: "Here it is\n\n![koi](/home/agent/workspace/koi.png)\n",
      }),
      now,
    ),
  ).toEqual([
    { messageId: "m1", path: "/home/agent/workspace/koi.png", kind: "image" },
  ])
  expect(
    collectTargets(
      assistantMessage({
        id: "m2",
        completed: now,
        text: "plain text only",
        fileUrl: "/home/agent/workspace/part.png",
      }),
      now,
    ),
  ).toEqual([
    { messageId: "m2", path: "/home/agent/workspace/part.png", kind: "image" },
  ])
  expect(
    collectTargets(
      assistantMessage({
        id: "m3",
        completed: now - 20 * 60_000,
        text: "![old](/home/agent/workspace/old.png)",
      }),
      now,
    ),
  ).toEqual([])
  expect(
    collectTargets(
      assistantMessage({
        id: "m4",
        completed: now,
        text: "![nope](/etc/passwd) ![txt](/home/agent/workspace/n.txt)",
      }),
      now,
    ),
  ).toEqual([])
  expect(
    collectTargets(
      {
        info: { id: "m5", role: "user", time: { completed: now } },
        parts: [{ type: "text", text: "![x](/home/agent/workspace/x.png)" }],
      },
      now,
    ),
  ).toEqual([])
})

test("snapshotOne stores bytes once and builds a stable URL", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        JSON.stringify({
          type: "binary",
          encoding: "base64",
          content: png.toString("base64"),
        }),
        { headers: { "content-type": "application/json" } },
      ),
  })
  try {
    const base = `http://localhost:${server.port}`
    const target = {
      messageId: "msg-1",
      path: "/home/agent/workspace/koi.png",
      kind: "image" as const,
    }
    await snapshotOne(db, "u1", "s1", base, {}, target)
    await snapshotOne(db, "u1", "s1", base, {}, target)
    const rows = db.workspaceMediaForSession("u1", "s1")
    expect(rows.length).toBe(1)
    expect(rows[0]?.mime).toBe("image/png")
    expect(rows[0]?.bytes).toBe(png.byteLength)
    expect(rows[0]?.path).toBe("/home/agent/workspace/koi.png")
    const id = rows[0]?.id ?? ""
    expect(id).not.toBe("")
    expect(existsSync(join(MEDIA_DIR, id))).toBe(true)
    expect(snapshotUrlFor({ id, path: "/home/agent/workspace/koi.png" })).toBe(
      `/api/workspace/snapshot/${id}/koi.png`,
    )
    expect(db.workspaceMedia(id, "u1")?.id).toBe(id)
    expect(db.workspaceMedia(id, "other")).toBeNull()
    // Nothing anyone can show came out of a file that is only a header.
    expect(rows[0]).toMatchObject({ width: null, height: null })
    expect(mediaManifest(db, "u1", "s1")[0]?.thumb).toBeNull()
  } finally {
    server.stop(true)
  }
})

test("pruneWorkspaceMedia deletes oldest rows over the cap", () => {
  db.setSetting(MEDIA_CAP_KEY, "1")
  deleteSessionMedia(db, "u1", "s1")
  db.createWorkspaceMedia({
    id: "w-old",
    userId: "u1",
    sessionId: "s2",
    messageId: "mo",
    path: "/home/agent/workspace/a.png",
    mime: "image/png",
    width: null,
    height: null,
    bytes: 600_000,
    createdAt: 1,
  })
  db.createWorkspaceMedia({
    id: "w-mid",
    userId: "u1",
    sessionId: "s2",
    messageId: "mm",
    path: "/home/agent/workspace/b.png",
    mime: "image/png",
    width: null,
    height: null,
    bytes: 600_000,
    createdAt: 2,
  })
  db.createWorkspaceMedia({
    id: "w-new",
    userId: "u1",
    sessionId: "s2",
    messageId: "mn",
    path: "/home/agent/workspace/c.png",
    mime: "image/png",
    width: null,
    height: null,
    bytes: 600_000,
    createdAt: 3,
  })
  pruneWorkspaceMedia(db)
  const left = db
    .workspaceMediaForSession("u1", "s2")
    .map((row) => row.id)
    .sort()
  expect(left).toEqual(["w-new"])
  expect(db.workspaceMediaUsedBytes()).toBe(600_000)
})

test("zero cap clears the whole store", () => {
  db.setSetting(MEDIA_CAP_KEY, "0")
  pruneWorkspaceMedia(db)
  expect(db.workspaceMediaUsedBytes()).toBe(0)
  db.setSetting(MEDIA_CAP_KEY, "512")
})

test("deleteSessionMedia removes a thread's snapshots", () => {
  db.createWorkspaceMedia({
    id: "w-s3",
    userId: "u1",
    sessionId: "s3",
    messageId: "m9",
    path: "/home/agent/workspace/d.png",
    mime: "image/png",
    width: null,
    height: null,
    bytes: 10,
    createdAt: Date.now(),
  })
  expect(db.workspaceMediaForSession("u1", "s3").length).toBe(1)
  deleteSessionMedia(db, "u1", "s3")
  expect(db.workspaceMediaForSession("u1", "s3").length).toBe(0)
})

test("admin settings route validates and applies the cap", async () => {
  const { handleAdmin } = await import("./admin")
  const url = "http://x/api/admin/settings"
  const put = async (body: unknown) =>
    handleAdmin(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      new URL(url),
      db,
      admin,
    )
  expect((await put({ mediaSnapshotCapMb: -1 })).status).toBe(400)
  expect((await put({ mediaSnapshotCapMb: 1.5 })).status).toBe(400)
  expect(
    (await put({ mediaSnapshotCapMb: MAX_MEDIA_CAP_MB * 100 })).status,
  ).toBe(400)
  const saved = (await put({ mediaSnapshotCapMb: 2048 })) as Response
  expect(saved.status).toBe(200)
  expect(
    ((await saved.json()) as { mediaSnapshotCapMb: number }).mediaSnapshotCapMb,
  ).toBe(2048)
  const got = (await handleAdmin(
    new Request(url),
    new URL(url),
    db,
    admin,
  )) as Response
  const body = (await got.json()) as {
    mediaSnapshotCapMb: number
    mediaSnapshotUsedBytes: number
  }
  expect(body.mediaSnapshotCapMb).toBe(2048)
  expect(typeof body.mediaSnapshotUsedBytes).toBe("number")
  expect(mediaCapMb(db)).toBe(2048)
  expect(
    (await handleAdmin(new Request(url), new URL(url), db, {
      ...admin,
      role: "user",
    })) as Response,
  ).toMatchObject({ status: 403 })
})

/** A 1x1 pixel: the smallest real PNG. */
const PX1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
)
/** A real 64x40 PNG, made by the runtime's own pipeline: a thumbnail needs decodable bytes. */
const photo = new Uint8Array(
  await new Bun.Image(PX1).resize(64, 40).png().bytes(),
)

/** A 32x16 JPEG whose EXIF says "turn me 90°": it is shown 16x32. */
const turned = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAQACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDla+kKKK5qFD2V9b3PZzXNf7Q5Pc5eW/W+9vJdgooorpPGP//Z",
  "base64",
)
/** A PNG signature and header, and nothing else: not an image anyone can show. */
const stub = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 7, 0x80, 0, 0, 4, 0xb0, 8, 2, 0, 0, 0,
])

const sizeOf = async (bytes: Uint8Array) => {
  const { width, height, format } = await new Bun.Image(bytes).metadata()
  return { width, height, format }
}

function contentServer(payload: Uint8Array, hits: { count: number }) {
  return Bun.serve({
    port: 0,
    fetch() {
      hits.count += 1
      return new Response(
        JSON.stringify({
          type: "binary",
          encoding: "base64",
          content: Buffer.from(payload).toString("base64"),
        }),
        { headers: { "content-type": "application/json" } },
      )
    },
  })
}

test("adoptTarget keeps workspace media only", () => {
  expect(adoptTarget("m1", "/home/agent/workspace/a.png")).toEqual({
    messageId: "m1",
    path: "/home/agent/workspace/a.png",
    kind: "image",
  })
  expect(adoptTarget("m1", "file:///home/agent/workspace/v/a.mp4")?.kind).toBe(
    "video",
  )
  expect(adoptTarget("m1", "/home/agent/workspace/scene.glb")?.kind).toBe(
    "model3d",
  )
  expect(adoptTarget("m1", "/etc/passwd")).toBeNull()
  expect(adoptTarget("m1", "/home/agent/.ssh/id_rsa")).toBeNull()
  expect(adoptTarget("", "/home/agent/workspace/a.png")).toBeNull()
  expect(adoptTarget(null, "/home/agent/workspace/a.png")).toBeNull()
  expect(adoptTarget("m1", 42)).toBeNull()
})

test("adoptable queues nothing while the store is off and caps a request", () => {
  const targets = Array.from({ length: ADOPT_MAX + 5 }, (_, index) => ({
    messageId: `m${index}`,
    path: `/home/agent/workspace/${index}.png`,
    kind: "image" as const,
  }))
  expect(adoptable(db, targets)).toHaveLength(ADOPT_MAX)
  db.setSetting(MEDIA_CAP_KEY, "0")
  expect(adoptable(db, targets)).toEqual([])
  expect(adoptSessionMedia(db, "u1", "s-adopt", targets)).toBe(0)
  db.setSetting(MEDIA_CAP_KEY, "512")
})

test("a snapshot gets a chat-size thumbnail and the size it shows at", async () => {
  const made = await thumbnailOf({ bytes: photo, mime: "image/png" })
  expect(made).not.toBeNull()
  expect(made && (await sizeOf(made.webp))).toEqual({
    width: 64,
    height: 40,
    format: "webp",
  })
  // Never enlarged past its own width, and a turned photo reports the
  // size it is shown at, not the one it is stored with.
  expect(made).toMatchObject({ width: 64, height: 40 })
  const rotated = await thumbnailOf({ bytes: turned, mime: "image/jpeg" })
  expect(rotated).toMatchObject({ width: 16, height: 32 })
  expect(rotated && (await sizeOf(rotated.webp))).toMatchObject({
    width: 16,
    height: 32,
    format: "webp",
  })
  // What nobody can show stays whole: an undecodable file, and a format
  // whose animation a still would lose.
  expect(await thumbnailOf({ bytes: stub, mime: "image/png" })).toBeNull()
  expect(
    await thumbnailOf({ bytes: new Uint8Array(64), mime: "image/jpeg" }),
  ).toBeNull()
  expect(await thumbnailOf({ bytes: photo, mime: "image/gif" })).toBeNull()
})

test("adoptTargets reads each target once, with its pixel size and thumbnail in the manifest", async () => {
  const hits = { count: 0 }
  const server = contentServer(photo, hits)
  try {
    const base = `http://127.0.0.1:${server.port}`
    const targets = [
      {
        messageId: "ma",
        path: "/home/agent/workspace/old-a.png",
        kind: "image" as const,
      },
      {
        messageId: "mb",
        path: "/home/agent/workspace/old-b.png",
        kind: "image" as const,
      },
    ]
    await adoptTargets(db, "u1", "s-adopt", base, {}, targets)
    await adoptTargets(db, "u1", "s-adopt", base, {}, targets)
    expect(hits.count).toBe(2)
    const manifest = mediaManifest(db, "u1", "s-adopt")
    expect(manifest.map((row) => row.path.split("/").pop())).toEqual([
      "old-a.png",
      "old-b.png",
    ])
    expect(manifest[0]).toMatchObject({
      messageId: "ma",
      width: 64,
      height: 40,
    })
    expect(manifest[0]?.url).toMatch(
      /^\/api\/workspace\/snapshot\/[^/]+\/old-a\.png$/,
    )
    expect(manifest[0]?.thumb).toMatch(
      /^\/api\/workspace\/snapshot\/[^/]+\/thumb\.webp$/,
    )
    const stored = db.workspaceMediaForSession("u1", "s-adopt")[0]
    expect(
      stored &&
        (await sizeOf(
          new Uint8Array(readFileSync(`${join(MEDIA_DIR, stored.id)}.thumb`)),
        )),
    ).toEqual({ width: 64, height: 40, format: "webp" })
    expect(mediaManifest(db, "u1", "s-other")).toEqual([])
    expect(mediaManifest(db, "someone-else", "s-adopt")).toEqual([])
  } finally {
    server.stop(true)
  }
})

test("adoptSessionMedia queues per user and reads a target once", async () => {
  const hits = { count: 0 }
  const server = contentServer(photo, hits)
  try {
    const source = async () => ({
      base: `http://127.0.0.1:${server.port}`,
      auth: {},
    })
    const target = {
      messageId: "mq",
      path: "/home/agent/workspace/queued.png",
      kind: "image" as const,
    }
    expect(adoptSessionMedia(db, "u1", "s-queue", [target], source)).toBe(1)
    expect(adoptSessionMedia(db, "u1", "s-queue", [target], source)).toBe(1)
    expect(adoptSessionMedia(db, "u1", "s-queue", [], source)).toBe(0)
    await adoptionDone("u1")
    expect(hits.count).toBe(1)
    expect(mediaManifest(db, "u1", "s-queue")).toHaveLength(1)
    const failing = async () => {
      throw new Error("desktop stopped")
    }
    expect(adoptSessionMedia(db, "u1", "s-queue", [target], failing)).toBe(1)
    await adoptionDone("u1")
    expect(mediaManifest(db, "u1", "s-queue")).toHaveLength(1)
  } finally {
    server.stop(true)
  }
})

test("an over-cap snapshot keeps previous entries and can still be filed in the independent vault", async () => {
  const hits = { count: 0 }
  const large = new Uint8Array(1024 * 1024 + 1)
  large.set(png)
  const server = contentServer(large, hits)
  const target = {
    messageId: "oversized-message",
    path: "/home/agent/workspace/large.png",
    kind: "image" as const,
  }
  const cap = db.getSetting(MEDIA_CAP_KEY)
  try {
    const base = `http://127.0.0.1:${server.port}`
    db.setSetting(MEDIA_CAP_KEY, "0")
    await snapshotOne(db, "u1", "large", base, {}, target)
    expect(hits.count).toBe(0)
    db.setSetting(MEDIA_CAP_KEY, "1")
    db.createWorkspaceMedia({
      id: "prior",
      userId: "u1",
      sessionId: "large",
      messageId: "prior",
      path: "/home/agent/workspace/prior.png",
      mime: "image/png",
      bytes: 100,
      width: null,
      height: null,
      createdAt: 1,
    })
    await snapshotOne(db, "u1", "large", base, {}, target, {
      albumTitle: "Large",
    })
    pruneWorkspaceMedia(db)
    expect(
      db.workspaceMediaForSession("u1", "large").map((row) => row.id),
    ).toEqual(["prior"])
    expect(
      db.mediaItemByMessagePath(target.messageId, target.path)?.bytes,
    ).toBe(large.length)
    expect(hits.count).toBe(1)
  } finally {
    db.setSetting(MEDIA_CAP_KEY, cap ?? "512")
    server.stop(true)
  }
})

test("deleting one thread cancels its pending source and queued adoption without affecting other threads or databases", async () => {
  const hits = { count: 0 }
  const server = contentServer(png, hits)
  const uid = "queued-delete"
  const another = openDatabase(":memory:")
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const target = {
    messageId: "deleted-message",
    path: "/home/agent/workspace/late.png",
    kind: "image" as const,
  }
  const source = async () => ({ base: server.url.origin, auth: {} })
  let queuedStarted = false
  try {
    adoptSessionMedia(db, uid, "deleted", [target], async () => {
      entered.resolve()
      await resume.promise
      return source()
    })
    await entered.promise
    adoptSessionMedia(db, uid, "deleted", [target], async () => {
      queuedStarted = true
      return source()
    })
    adoptSessionMedia(
      db,
      uid,
      "kept",
      [{ ...target, messageId: "kept-message" }],
      source,
    )
    adoptSessionMedia(another, uid, "deleted", [target], source)
    deleteSessionMedia(db, uid, "deleted")
    resume.resolve()
    await adoptionDone(uid)
    expect(queuedStarted).toBe(false)
    expect(hits.count).toBe(2)
    expect(mediaManifest(db, uid, "deleted")).toHaveLength(0)
    expect(mediaManifest(db, uid, "kept")).toHaveLength(1)
    expect(mediaManifest(another, uid, "deleted")).toHaveLength(1)
  } finally {
    resume.resolve()
    deleteUserMedia(db, uid)
    deleteUserMedia(another, uid)
    another.close()
    server.stop(true)
  }
})

test("user cleanup cancels an active snapshot stream before either store can be repopulated", async () => {
  const uid = "active-delete"
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          JSON.stringify({
            type: "binary",
            encoding: "base64",
            content: png.toString("base64"),
          }),
        ),
      )
    },
    cancel() {
      cancelled = true
    },
  })
  const get = spyOn(globalThis, "fetch").mockResolvedValue(new Response(body))
  try {
    const target = {
      messageId: "active-message",
      path: "/home/agent/workspace/active.png",
      kind: "image" as const,
    }
    const read = snapshotOne(db, uid, "active", "http://desktop", {}, target, {
      albumTitle: "Active",
    })
    await Bun.sleep(0)
    expect(body.locked).toBe(true)
    deleteUserMedia(db, "unrelated")
    expect(cancelled).toBe(false)
    deleteUserMedia(db, uid)
    await read
    expect(cancelled).toBe(true)
    expect(body.locked).toBe(false)
    expect(mediaManifest(db, uid, "active")).toHaveLength(0)
    expect(db.mediaAlbumBySession(uid, "active")).toBeNull()
  } finally {
    get.mockRestore()
  }
})
