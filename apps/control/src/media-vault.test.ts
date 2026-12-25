import { afterAll, expect, mock, spyOn, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"

const dataDir = mkdtempSync(join(tmpdir(), "ob-vault-"))
process.env.DATA_DIR = dataDir

const agentHome = mkdtempSync(join(tmpdir(), "ob-agent-home-"))
let desktopUp = true
const wake = mock(async () => false)
mock.module("./desktop-wake", () => ({ wakeDesktop: wake }))

mock.module("./docker", () => ({
  endpoint: async () => "http://opencode:4096",
  desktopPhase: async () => (desktopUp ? "running" : "sleeping"),
  opencodeExec: async (_userId: string, args: string[]) => {
    const toLocal = (arg: string) => {
      if (arg === "/home/agent") return agentHome
      if (arg.startsWith("/home/agent/"))
        return join(agentHome, arg.slice("/home/agent/".length))
      return arg
    }
    const proc = Bun.spawn(args.map(toLocal), {
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, stdout: stdout.split(agentHome).join("/home/agent"), stderr }
  },
}))

const db: Db = openDatabase(join(dataDir, "bot.sqlite"))
afterAll(() => {
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(agentHome, { recursive: true, force: true })
})

const {
  VAULT_CAP_KEY,
  VAULT_DIR,
  classifyVaultPayload,
  createNamedAlbum,
  ensureThreadAlbum,
  pluginThreadImages,
  fileCapturedBytes,
  handleMedia,
  isMediaRequest,
  pruneMediaVault,
  storeVaultBytes,
  vaultCaptureFor,
  vaultSourcePath,
} = await import("./media-vault")
const { captureSessionMedia, deleteSessionMedia, queueCapture } = await import(
  "./workspace-snapshots"
)

const user: User = {
  id: "u1",
  email: "a@localhost",
  passwordHash: "x",
  role: "user",
  createdAt: 0,
  mustChangePassword: false,
  disabled: false,
}

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

function binary(bytes: Buffer) {
  return {
    type: "binary",
    encoding: "base64",
    content: bytes.toString("base64"),
  }
}

test("vault paths stay under home and reject secrets", () => {
  expect(vaultSourcePath("/home/agent/workspace/logo.png")).toBe(
    "/home/agent/workspace/logo.png",
  )
  expect(vaultSourcePath("/home/agent/workspace/../etc/passwd")).toBeNull()
  expect(vaultSourcePath("/tmp/logo.png")).toBeNull()
  expect(vaultSourcePath("/home/agent/.ssh/id_rsa")).toBeNull()
  expect(vaultSourcePath("/home/agent/.config/open-bot/image.json")).toBeNull()
  expect(vaultSourcePath("/home/agent/.config/cf-ai/auth.json")).toBeNull()
  expect(vaultSourcePath("/home/agent/workspace/image-auth.json")).toBeNull()
})

test("classify accepts pictures and other files, rejects a fake png", () => {
  expect(
    classifyVaultPayload("/home/agent/workspace/koi.png", binary(png))?.kind,
  ).toBe("image")
  expect(
    classifyVaultPayload(
      "/home/agent/workspace/koi.png",
      binary(Buffer.from("not a png")),
    ),
  ).toBeNull()
  const pdf = classifyVaultPayload(
    "/home/agent/workspace/note.pdf",
    binary(Buffer.from("%PDF-1.4")),
  )
  expect(pdf?.kind).toBe("file")
  expect(pdf?.mime).toBe("application/pdf")
  expect(
    classifyVaultPayload("/home/agent/workspace/note.txt", {
      type: "text",
      content: "hello",
    })?.kind,
  ).toBe("file")
  expect(
    classifyVaultPayload("/home/agent/workspace/secret.env", binary(png))?.kind,
  ).toBe("image")
  expect(
    classifyVaultPayload(
      "/home/agent/workspace/secret.env",
      binary(Buffer.from("TOKEN=1")),
    ),
  ).toBeNull()
})

test("hidden sessions are not filed and thread albums keep their name", () => {
  expect(vaultCaptureFor("Chat", "worker:helper")).toBeNull()
  expect(vaultCaptureFor("cron-run:nightly", "Nightly")).toBeNull()
  expect(vaultCaptureFor("Cabin", "New session - 1")).toEqual({
    albumTitle: "Cabin",
  })
  expect(vaultCaptureFor("", "New session")).toEqual({ albumTitle: "Chat" })
  const first = ensureThreadAlbum(db, "u1", "s1", "Cabin")
  const again = ensureThreadAlbum(db, "u1", "s1", "Renamed")
  expect(again.id).toBe(first.id)
  expect(again.name).toBe("Cabin")
  const clash = ensureThreadAlbum(db, "u1", "s2", "Cabin")
  expect(clash.name).toBe("Cabin 2")
  expect(clash.id).not.toBe(first.id)
  const logos = createNamedAlbum(db, "u1", "Logos")
  const marks = createNamedAlbum(db, "u1", "Marks")
  expect("album" in logos && logos.created).toBe(true)
  expect("album" in marks && marks.created).toBe(true)
  const reused = createNamedAlbum(db, "u1", "Logos")
  expect("created" in reused && reused.created).toBe(false)
})

test("thread image permissions bind the action, user and album on every read", async () => {
  const album = ensureThreadAlbum(db, "u1", "photos", "Photos")
  const stored = storeVaultBytes(db, {
    userId:"u1", albumId:album.id, kind:"image", name:"test.png", title:"test",
    mime:"image/png", sourcePath:"/private/test.png", sessionId:"photos", messageId:"photo", bytes:png,
  })
  if ("error" in stored) throw new Error(stored.error)
  const { item } = stored
  db.createInstalledPlugin({id:"viewer",userId:"u1",pluginId:"viewer",enabled:true,version:"1.0.0",createdAt:1,updatedAt:1,readme:null,
    manifest:JSON.stringify({dashboard:{actions:[{id:"show",tab:"app",context:["thread"],threadImages:true},{id:"other",tab:"app",context:["thread"]}]}})})
  const q = new URLSearchParams("plugin=viewer&tab=app&thread=photos&action=show")
  const list = await pluginThreadImages(db,"u1",q).json()
  expect(list).toMatchObject([{id:item.id,name:"test.png"}])
  expect(JSON.stringify(list)).not.toContain("private")
  q.set("item", item.id)
  expect(await pluginThreadImages(db,"u1",q).bytes()).toEqual(new Uint8Array(png))
  expect(pluginThreadImages(db,"u2",q).status).toBe(403)
  q.set("thread","s1")
  expect(pluginThreadImages(db,"u1",q).status).toBe(404)
  q.set("action","other")
  expect(pluginThreadImages(db,"u1",q).status).toBe(403)
})

test("the same bytes in an album are skipped and thread delete keeps the copy", () => {
  const album = ensureThreadAlbum(db, "u1", "s3", "Shots")
  const first = storeVaultBytes(db, {
    userId: "u1",
    albumId: album.id,
    kind: "image",
    name: "koi.png",
    title: "koi",
    mime: "image/png",
    sourcePath: "/home/agent/workspace/koi.png",
    sessionId: "s3",
    messageId: "m1",
    bytes: png,
  })
  expect("skipped" in first && first.skipped).toBe(false)
  const second = storeVaultBytes(db, {
    userId: "u1",
    albumId: album.id,
    kind: "image",
    name: "koi.png",
    title: "koi",
    mime: "image/png",
    sourcePath: "/home/agent/workspace/koi-v2.png",
    sessionId: "s3",
    messageId: "m2",
    bytes: png,
  })
  expect("skipped" in second && second.skipped).toBe(true)
  if (!("item" in first) || !("item" in second)) throw new Error("missing item")
  expect(second.item.id).toBe(first.item.id)
  expect(existsSync(join(VAULT_DIR, first.item.id))).toBe(true)
  deleteSessionMedia(db, "u1", "s3")
  expect(db.mediaItem(first.item.id, "u1")?.id).toBe(first.item.id)
  const filed = fileCapturedBytes(db, {
    userId: "u1",
    sessionId: "s3",
    messageId: "m1",
    path: "/home/agent/workspace/koi.png",
    bytes: png,
    mime: "image/png",
    kind: "image",
    albumTitle: "Shots",
  })
  expect(filed).toBe(false)
})

test("serve is immutable and other files download", async () => {
  expect(isMediaRequest("/api/media/items/abc/note.pdf", "GET")).toBe(true)
  expect(isMediaRequest("/api/media/items", "POST")).toBe(true)
  expect(isMediaRequest("/api/media/albums", "DELETE")).toBe(false)
  const album = ensureThreadAlbum(db, "u1", "s4", "Docs")
  const stored = storeVaultBytes(db, {
    userId: "u1",
    albumId: album.id,
    kind: "file",
    name: "note.pdf",
    title: "note",
    mime: "application/pdf",
    sourcePath: "/home/agent/workspace/note.pdf",
    sessionId: null,
    messageId: null,
    bytes: Buffer.from("%PDF-1.4"),
  })
  if (!("item" in stored)) throw new Error("store failed")
  const res = await handleMedia(
    new Request("http://local/api/media/items/x/note.pdf"),
    new URL(`http://local/api/media/items/${stored.item.id}/note.pdf`),
    db,
    user,
    { emit() {} },
  )
  expect(res?.status).toBe(200)
  expect(res?.headers.get("cache-control")).toBe(
    "private, max-age=31536000, immutable",
  )
  expect(res?.headers.get("x-content-type-options")).toBe("nosniff")
  expect(res?.headers.get("content-disposition")).toContain("attachment")
  db.setSetting(VAULT_CAP_KEY, "0")
  const blocked = storeVaultBytes(db, {
    userId: "u1",
    albumId: album.id,
    kind: "file",
    name: "other.pdf",
    title: "other",
    mime: "application/pdf",
    sourcePath: "/home/agent/workspace/other.pdf",
    sessionId: null,
    messageId: null,
    bytes: Buffer.from("%PDF-other"),
  })
  expect("error" in blocked && blocked.error).toBe("media vault is off")
  pruneMediaVault(db)
  expect(db.mediaVaultUsedBytes()).toBe(0)
  db.setSetting(VAULT_CAP_KEY, "3072")
})

async function deleteViaApi(path: string) {
  const url = new URL(`http://local${path}`)
  return handleMedia(
    new Request(`http://local${path}`, { method: "DELETE" }),
    url,
    db,
    user,
    { emit() {} },
  )
}

function storeFixture(
  albumId: string,
  opts: {
    messageId: string
    sourcePath: string
    bytes?: Buffer
  },
) {
  const stored = storeVaultBytes(db, {
    userId: "u1",
    albumId,
    kind: "image",
    name: opts.sourcePath.slice(opts.sourcePath.lastIndexOf("/") + 1),
    title: "fixture",
    mime: "image/png",
    sourcePath: opts.sourcePath,
    sessionId: null,
    messageId: opts.messageId,
    bytes: opts.bytes ?? png,
  })
  if (!("item" in stored)) throw new Error("store failed")
  return stored.item
}

function desktopFile(rel: string) {
  const path = join(agentHome, rel)
  mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true })
  writeFileSync(path, "desktop bytes")
  return path
}

test("item delete with source=1 wakes and deletes the desktop file", async () => {
  desktopUp = false
  wake.mockResolvedValueOnce(true)
  const file = desktopFile("workspace/shot.png")
  const album = ensureThreadAlbum(db, "u1", "s-src-item", "SrcItem")
  const item = storeFixture(album.id, {
    messageId: "m-src-item",
    sourcePath: "/home/agent/workspace/shot.png",
  })
  const res = await deleteViaApi(`/api/media/items/${item.id}?source=1`)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(res?.status).toBe(200)
  const body = (await res?.json()) as {
    sourceDeleted: number
    warnings: string[]
  }
  expect(body.sourceDeleted).toBe(1)
  expect(body.warnings).toEqual([])
  expect(existsSync(file)).toBe(false)
  expect(existsSync(join(VAULT_DIR, item.id))).toBe(false)
})

test("item delete without source keeps the desktop file", async () => {
  desktopUp = false
  wake.mockClear()
  const file = desktopFile("workspace/kept.png")
  const album = ensureThreadAlbum(db, "u1", "s-src-keep", "SrcKeep")
  const item = storeFixture(album.id, {
    messageId: "m-src-keep",
    sourcePath: "/home/agent/workspace/kept.png",
  })
  const res = await deleteViaApi(`/api/media/items/${item.id}`)
  expect(wake).not.toHaveBeenCalled()
  expect(res?.status).toBe(200)
  const body = (await res?.json()) as {
    sourceDeleted: number
    warnings: string[]
  }
  expect(body.sourceDeleted).toBe(0)
  expect(body.warnings).toEqual([])
  expect(existsSync(file)).toBe(true)
  expect(existsSync(join(VAULT_DIR, item.id))).toBe(false)
})

test("source deletion refuses protected desktop paths", async () => {
  desktopUp = true
  const file = desktopFile(".ssh/id_ed25519")
  const album = ensureThreadAlbum(db, "u1", "s-src-ssh", "SrcSsh")
  const item = storeFixture(album.id, {
    messageId: "m-src-ssh",
    sourcePath: "/home/agent/.ssh/id_ed25519",
  })
  const res = await deleteViaApi(`/api/media/items/${item.id}?source=1`)
  expect(res?.status).toBe(200)
  const body = (await res?.json()) as {
    sourceDeleted: number
    warnings: string[]
  }
  expect(body.sourceDeleted).toBe(0)
  expect(body.warnings.join(" ")).toContain("protected")
  expect(existsSync(file)).toBe(true)
  expect(existsSync(join(VAULT_DIR, item.id))).toBe(false)
})

test("source deletion warns and keeps files when the desktop is stopped", async () => {
  desktopUp = false
  try {
    const file = desktopFile("workspace/stopped.png")
    const album = ensureThreadAlbum(db, "u1", "s-src-down", "SrcDown")
    const item = storeFixture(album.id, {
      messageId: "m-src-down",
      sourcePath: "/home/agent/workspace/stopped.png",
    })
    const res = await deleteViaApi(`/api/media/items/${item.id}?source=1`)
    expect(res?.status).toBe(200)
    const body = (await res?.json()) as {
      sourceDeleted: number
      warnings: string[]
    }
    expect(body.sourceDeleted).toBe(0)
    expect(body.warnings.join(" ")).toContain("not running")
    expect(existsSync(file)).toBe(true)
  } finally {
    desktopUp = true
  }
})

test("album delete with source=1 cascades desktop files once each", async () => {
  desktopUp = true
  const first = desktopFile("workspace/album-a.png")
  const second = desktopFile("workspace/album-b.png")
  const album = ensureThreadAlbum(db, "u1", "s-src-album", "SrcAlbum")
  storeFixture(album.id, {
    messageId: "m-src-album-a",
    sourcePath: "/home/agent/workspace/album-a.png",
    bytes: Buffer.from("album-a"),
  })
  storeFixture(album.id, {
    messageId: "m-src-album-b",
    sourcePath: "/home/agent/workspace/album-b.png",
    bytes: Buffer.from("album-b"),
  })
  const res = await deleteViaApi(`/api/media/albums/${album.id}?source=1`)
  expect(res?.status).toBe(200)
  const body = (await res?.json()) as {
    sourceDeleted: number
    warnings: string[]
  }
  expect(body.sourceDeleted).toBe(2)
  expect(body.warnings).toEqual([])
  expect(existsSync(first)).toBe(false)
  expect(existsSync(second)).toBe(false)
  expect(db.mediaAlbum(album.id, "u1")).toBeNull()
})

test("vault reads validate decoded paths, read each envelope once and reject a truncated immutable copy", async () => {
  for (const name of [
    ".env.notes.txt",
    "a%00.txt",
    "a%5Cb.txt",
    "a%0Ab.txt",
    "auth.JSON",
  ])
    expect(vaultSourcePath(`/home/agent/workspace/${name}`)).toBeNull()
  let reads = 0
  const payload = {
    type: "binary",
    encoding: "base64",
    get content() {
      reads++
      return Buffer.from("%PDF-1.4").toString("base64")
    },
  }
  expect(classifyVaultPayload("/home/agent/a.pdf", payload)?.mime).toBe(
    "application/pdf",
  )
  expect(reads).toBe(1)

  const album = ensureThreadAlbum(db, "u1", "s-copy", "Copy")
  const item = storeFixture(album.id, {
    messageId: "m-copy",
    sourcePath: "/home/agent/workspace/copy.png",
  })
  const url = new URL(`http://local/api/media/items/${item.id}/copy.png`)
  const serve = (as: User) =>
    handleMedia(new Request(url), url, db, as, { emit() {} })
  expect(await (await serve(user))?.bytes()).toEqual(new Uint8Array(png))
  expect((await serve({ ...user, id: "u2" }))?.status).toBe(404)
  writeFileSync(join(VAULT_DIR, item.id), png.subarray(0, 4))
  const broken = await serve(user)
  expect(broken?.status).toBe(404)
  expect(broken?.headers.get("cache-control")).toContain("no-store")
})

test("oversized files and late desktop responses cannot evict or recreate existing vault data", () => {
  const album = ensureThreadAlbum(db, "u1", "s-bounded", "Bounded")
  const first = storeFixture(album.id, {
    messageId: "m-first",
    sourcePath: "/home/agent/workspace/first.png",
  })
  const cap = db.getSetting(VAULT_CAP_KEY)
  db.setSetting(VAULT_CAP_KEY, "1")
  try {
    const input = {
      userId: "u1",
      albumId: album.id,
      kind: "image" as const,
      name: "photo.png",
      title: "Photo",
      mime: "image/png",
      sourcePath: "/home/agent/photo.png",
      sessionId: null,
      messageId: null,
      bytes: new Uint8Array(1024 * 1024 + 1),
    }
    const before = db.mediaVaultUsedBytes()
    expect(storeVaultBytes(db, input)).toHaveProperty("error")
    expect(db.mediaVaultUsedBytes()).toBe(before)
    expect(existsSync(join(VAULT_DIR, first.id))).toBe(true)
    expect(
      storeVaultBytes(db, { ...input, userId: "u2", bytes: png }),
    ).toHaveProperty("error")
    const gone = ensureThreadAlbum(db, "u1", "s-gone", "Gone")
    db.deleteMediaAlbum(gone.id, "u1")
    expect(
      storeVaultBytes(db, { ...input, albumId: gone.id, bytes: png }),
    ).toHaveProperty("error")
    const other = ensureThreadAlbum(db, "u2", "s-other-owner", "Other")
    expect(
      storeVaultBytes(db, {
        ...input,
        userId: "u2",
        albumId: other.id,
        messageId: first.messageId,
        sourcePath: first.sourcePath,
        bytes: png,
      }),
    ).toHaveProperty("error")
    expect(db.mediaVaultUsedBytes()).toBe(before)
  } finally {
    db.setSetting(VAULT_CAP_KEY, cap ?? "3072")
  }
})

test("idle capture reads a bounded tail and files only recent, visible assistant media", async () => {
  const uid = "u-idle"
  db.ensureDesktop({
    userId: uid,
    llmToken: "test",
    opencodePassword: "test",
    vikingKey: "test",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const get = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("unexpected read"),
  )
  const activity = (id: string, role: string, age: number) => ({
    info: { id, role, time: { completed: Date.now() - age } },
    parts: [{ text: `/home/agent/workspace/${id}.png` }],
  })
  try {
    queueCapture(db, uid, "just-deleted")
    deleteSessionMedia(db, uid, "just-deleted")
    await Bun.sleep(0)
    expect(get).not.toHaveBeenCalled()
    for (const [sessionId, metadata] of [
      ["visible", Response.json({ title: "Visible" })],
      ["worker", Response.json({ title: "worker:internal" })],
      [
        "unknown",
        new Response("{}", { headers: { "content-length": "2000000" } }),
      ],
    ] as const) {
      get.mockClear()
      get
        .mockResolvedValueOnce(
          Response.json([
            activity("old", "assistant", 20 * 60_000),
            activity("prompt", "user", 0),
            activity(sessionId, "assistant", 0),
          ]),
        )
        .mockResolvedValueOnce(metadata)
        .mockResolvedValueOnce(Response.json(binary(png)))
      await captureSessionMedia(db, uid, sessionId)
      expect(get).toHaveBeenCalledTimes(3)
      expect(String(get.mock.calls[0]?.[0])).toEndWith(
        `/session/${sessionId}/message?limit=40`,
      )
      expect(
        new URL(String(get.mock.calls[2]?.[0])).searchParams.get("path"),
      ).toBe(`/home/agent/workspace/${sessionId}.png`)
      expect(
        db.workspaceMediaForSession(uid, sessionId).map((row) => row.messageId),
      ).toEqual([sessionId])
      expect(Boolean(db.mediaAlbumBySession(uid, sessionId))).toBe(
        sessionId === "visible",
      )
    }
    get.mockClear()
    get.mockResolvedValueOnce(
      new Response("[]", { headers: { "content-length": "40000000" } }),
    )
    await captureSessionMedia(db, uid, "oversized")
    expect(get).toHaveBeenCalledTimes(1)
  } finally {
    get.mockRestore()
  }
})
