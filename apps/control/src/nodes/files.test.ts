import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createServer } from "../server"
import { desktopCoordinator } from "./coordinator"
import { account } from "./event-test-support"
import { exportLimit, exportRoot } from "./export-reader"
import { readExport } from "./files"
import { fixture } from "./fixture.test-support"
import { desktopHistory } from "./history"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex")
}

async function setup(ready = true) {
  const { db, store, placement, close } = fixture()
  const login = account(db, "alice", "one")
  account(db, "alice", "two")
  account(db, "bob")
  const bytes = Buffer.from("A private note 🌍")
  const state = {
    bytes,
    digest: digest(bytes) as string | null,
    allowed: true,
    selected: "wake1" as string | null,
    approved: true,
    kind: "file",
    path: `${exportRoot}notes/été.md`,
    beforeEnd: async () => {},
    closed: 0,
  }
  const writes: string[] = []
  const actions: string[] = []
  const coordinator = desktopCoordinator(store, {
    approved: () => state.approved,
    lifecycle: () => async (line) => {
      actions.push(line)
      return `${line} running\n`
    },
    password: () => "chat-only",
    routes: {
      async open({ service }) {
        const file = service === "files"
        const header = Buffer.alloc(4)
        header.writeUInt32BE(state.bytes.length)
        const chunks = file
          ? [
              header.subarray(0, 2),
              Buffer.concat([header.subarray(2), state.bytes.subarray(0, 3)]),
              state.bytes.subarray(3),
            ]
          : [Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")]
        let closed = false
        return {
          async write(data: Uint8Array) {
            if (file) writes.push(Buffer.from(data).toString())
          },
          async read() {
            if (file && !chunks.length) await state.beforeEnd()
            return chunks.shift() ?? null
          },
          close() {
            if (file && !closed) state.closed++
            closed = true
          },
        }
      },
      shutdown() {},
    },
  })
  if (ready) await coordinator.ensure(placement)
  actions.length = 0
  const pilot = desktopHistory(db, coordinator, () => state.selected, {
    files: ({ owner, tokenHash, generation, revision, path, kind }) =>
      state.allowed &&
      owner === "alice" &&
      generation === "wake1" &&
      revision === 0 &&
      tokenHash === login.sessionTokenHash &&
      path === state.path &&
      kind === state.kind
        ? state.digest
        : null,
  })
  const server = createServer(db, {} as never, "127.0.0.1", pilot.hub, {
    port: 0,
    historyPilot: pilot,
  })
  cleanups.push(async () => {
    await server.stop(true)
    await coordinator.shutdown()
    close()
    expect(actions).toEqual([])
  })
  const origin = `http://127.0.0.1:${server.port}`
  const endpoint = () =>
    `/api/workspace/${state.kind}?path=${encodeURIComponent(state.path)}`
  const request = (
    path = endpoint(),
    headers: Record<string, string> = {},
    method = "GET",
  ) =>
    fetch(origin + path, {
      headers: { cookie: "ob_session=one", ...headers },
      method,
    })
  return { state, request, db, store, writes, endpoint, placement, coordinator }
}

test("only the approved relative path crosses the file channel and HTML stays inert", async () => {
  const { state, request, writes } = await setup()
  for (const ext of ["md", "html", "svg", "pdf", "zip"]) {
    state.path = `${exportRoot}notes/été.${ext}`
    state.bytes = Buffer.from(
      (
        { svg: "<svg></svg>", pdf: "%PDF-1.7", zip: "PK\x03\x04" } as Record<
          string,
          string
        >
      )[ext] ?? "<script>private</script>",
    )
    state.digest = digest(state.bytes)
    const response = await request()
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(state.bytes)
    expect(response.headers.get("cache-control")).toContain("no-store")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin",
    )
    if (ext !== "pdf")
      expect(response.headers.get("content-security-policy")).toContain(
        "sandbox",
      )
    if (ext === "html")
      expect(response.headers.get("content-type")).toStartWith("text/plain")
    if (ext === "zip")
      expect(response.headers.get("content-disposition")).toStartWith(
        "attachment",
      )
    expect(writes.at(-1)).toBe(`notes/été.${ext}\n`)
  }
  expect(state.closed).toBe(5)
})

test("specialized workspace routes check file content and route kind", async () => {
  const { state, request } = await setup()
  for (const [kind, name, hex, mime] of [
    ["image", "test.png", "89504e470d0a1a0a", "image/png"],
    ["video", "test.mp4", "000000186674797069736f6d", "video/mp4"],
    ["model3d", "test.glb", "676c5446020000000c000000", "model/gltf-binary"],
  ]) {
    state.kind = kind
    state.path = exportRoot + name
    expect((await request()).status).toBe(404)
    state.bytes = Buffer.from(hex, "hex")
    state.digest = digest(state.bytes)
    const response = await request()
    expect(response.headers.get("content-type")).toBe(mime)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(state.bytes)
    expect(
      (
        await request(
          `/api/workspace/file?path=${encodeURIComponent(state.path)}`,
        )
      ).status,
    ).toBe(403)
  }
})

test("unsupported workspace actions, credentials and ambiguous paths never open a stream", async () => {
  const { state, request, writes, endpoint, db } = await setup()
  for (const [key, value] of [
    ["authorization", "Bearer other"],
    ["x-open-bot-plugin-id", "test"],
    ["x-open-bot-desktop-handle", "handle"],
    ["cookie", "ob_session=two"],
    ["cookie", "ob_session=bob"],
    ["origin", "http://other.test"],
    ["sec-fetch-site", "cross-site"],
  ])
    expect((await request(undefined, { [key]: value })).ok).toBeFalse()
  expect((await request(undefined, { cookie: "" })).status).toBe(401)
  for (const path of [
    `${endpoint()}&path=second`,
    `${endpoint()}&directory=/`,
    "/api/workspace/snapshots",
    "/api/workspace/files/exists",
    "/api/workspace/snapshot/id",
  ]) {
    expect((await request(path)).status).toBe(403)
    expect((await request(path, {}, "POST")).status).toBe(403)
  }
  const valid = state.path
  for (const path of [
    "../file.md",
    "a//b.md",
    "x/.ssh/id.txt",
    ".hidden.txt",
    "auth.json",
    "foo.pem",
    "note%2emd",
    "x\nfile.md",
    "x.constructor",
    "foo.unknown",
    "x\\f.md",
  ]) {
    state.path = exportRoot + path
    expect((await request()).status).toBe(403)
  }
  state.path = "/home/agent/workspace/foo.md"
  expect((await request()).status).toBe(403)
  state.path = valid
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect((await request()).status).toBe(403)
  expect(writes).toEqual([])
})

test("a sleeping or unprepared assignment never wakes on a file read", async () => {
  const { request, store, writes, placement, coordinator } = await setup(false)
  store.started("node", "wake1")
  expect((await request()).status).toBe(503)
  await expect(
    coordinator.open({
      ...placement,
      service: "files",
      authorized: () => true,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow()
  store.desktopIntent(placement, "sleeping")
  expect((await request()).status).toBe(503)
  expect(writes).toEqual([])
})

test("hash mismatch, truncation, transfer failure and oversized files fail without disclosing bytes", async () => {
  const { request, state, writes } = await setup()
  const original = state.digest
  state.digest = "invalid"
  expect((await request()).status).toBe(403)
  expect(writes).toEqual([])
  state.digest = "a".repeat(64)
  expect((await request()).status).toBe(404)
  state.digest = original
  state.beforeEnd = async () => {
    throw Error("private node data")
  }
  const failed = await request()
  expect(failed.status).toBe(502)
  expect(await failed.text()).not.toContain("private")
  state.beforeEnd = async () => {}
  state.bytes = state.bytes.subarray(0, 8)
  expect((await request()).status).toBe(404)
  state.bytes = Buffer.alloc(exportLimit + 1)
  state.digest = digest(state.bytes)
  expect((await request()).status).toBe(502)
  expect(state.closed).toBe(4)
})

test("revocation at EOF or a complete sleep cycle discards all buffered data", async () => {
  for (const change of [
    "approval",
    "login",
    "assignment",
    "digest",
    "node",
    "cycle",
  ]) {
    const { request, state, db, store, placement } = await setup()
    state.beforeEnd = async () => {
      if (change === "approval") state.allowed = false
      if (change === "login") db.deleteSession("one")
      if (change === "assignment") state.selected = null
      if (change === "digest") state.digest = "b".repeat(64)
      if (change === "node") state.approved = false
      if (change === "cycle") {
        const asleep = store.desktopIntent(placement, "sleeping")
        store.observe("node", "wake1", "sleeping", "sleeping", 1)
        store.desktopIntent(asleep, "running")
        store.observe("node", "wake1", "running", "running", 2)
      }
    }
    const response = await request()
    expect(response.status).toBe(502)
    expect(await response.text()).not.toContain("private")
    expect(state.closed).toBe(1)
  }
})

test("two active reads exhaust the pilot limit until they finish", async () => {
  const { request, state, writes } = await setup()
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let count = 0
  state.beforeEnd = () => {
    if (++count === 2) started.resolve()
    return release.promise
  }
  const pending = Promise.all([request(), request()])
  try {
    await started.promise
    expect((await request()).status).toBe(503)
    expect(writes.length).toBe(2)
  } finally {
    release.resolve()
  }
  expect((await pending).every((r) => r.ok)).toBeTrue()
  expect((await request()).status).toBe(200)
})

test("the file size limit is independent of SSH fragmentation", async () => {
  async function read(bytes: Buffer, step: number, expectedBytes?: number) {
    let offset = 0
    return readExport(
      {
        async write() {},
        async read() {
          if (offset >= bytes.length) return null
          const slice = bytes.subarray(offset, offset + step)
          offset += step
          return slice
        },
        close() {},
      },
      "report.md",
      new AbortController().signal,
      () => true,
      expectedBytes,
    )
  }
  const marker = Buffer.alloc(40, 65)
  marker.writeUInt32BE(36)
  expect(await read(marker, 2, 36)).toEqual(marker.subarray(4))
  await expect(read(marker, 2, 37)).rejects.toThrow()
  await expect(read(marker, 2, 35)).rejects.toThrow()
  for (const [length, step] of [
    [8193, 1],
    [exportLimit, 2048],
  ]) {
    const frame = Buffer.alloc(4 + length, 65)
    frame.writeUInt32BE(length)
    expect((await read(frame, step)).equals(frame.subarray(4))).toBeTrue()
  }
  for (const hex of [
    "",
    "000000",
    "00000000",
    "00000001ff00",
    "00000002ff",
    "ffffffff",
  ]) {
    await expect(read(Buffer.from(hex, "hex"), 2)).rejects.toThrow()
  }
})

test("raw bytes preserve UTF-8, reject malformed text-only files and keep SVG inert", async () => {
  const { state, request } = await setup()
  state.path = `${exportRoot}README`
  expect(await (await request()).text()).toBe("A private note 🌍")
  state.bytes = Buffer.from([0xff, 0x00])
  state.digest = digest(state.bytes)
  expect((await request()).status).toBe(404)
})
