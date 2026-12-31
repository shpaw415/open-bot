import { afterAll, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  consoleText,
  type DocumentMarker,
  documentMarkerFromEvent,
  eventOrigin,
  mergeNetworkEvent,
  type NetMap,
  nextDocumentMarker,
  readAppliedSignature,
  readConsole,
  readConsoleWindow,
  readDesiredViewport,
  readDocumentMarker,
  readNetwork,
  shapeConsole,
  shapeException,
  shapeLogEntry,
  staleRequests,
  writeDesiredViewport,
  writeDocumentMarker,
} from "./devtools"
import { findPreset, viewportSignature } from "./viewport"

afterAll(() => {
  rmSync(join(tmpdir(), "ob-devtools-test"), { recursive: true, force: true })
})

for (const suffix of ["hold", "login"]) test(`${suffix} detaches the recorder and skips cached CDP messages on resume`, async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-login-recorder-"))
  const root = join(home, ".open-bot")
  const marker = join(root, `vnc/thread.${suffix}`)
  const dir = join(root, "devtools/thread")
  const file = join(dir, "events.jsonl")
  mkdirSync(join(root, "vnc"), { recursive: true })
  mkdirSync(join(root, "cdp"))
  let closed = false
  let loginTime = 0
  let send = (_method: string, _params: unknown) => {}
  const log = (text: string, timestamp = Date.now()) =>
    send("Runtime.consoleAPICalled", { args: [{ value: text }], timestamp })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return
      if (req.url.endsWith("/json/version"))
        return Response.json({
          webSocketDebuggerUrl: "ws://fixture/devtools/browser/epoch",
        })
      return Response.json([
        {
          type: "page",
          id: "fixture",
          url: "https://fixture.test",
          webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/socket`,
        },
      ])
    },
    websocket: {
      open(ws) {
        send = (method, params) => {
          ws.send(JSON.stringify({ method, params }))
        }
      },
      message(ws, message) {
        const { id, method } = JSON.parse(String(message))
        if (method === "Runtime.enable" && loginTime) {
          log("PRIVATE-replay", loginTime)
          send("Runtime.exceptionThrown", {
            timestamp: loginTime,
            exceptionDetails: { text: "PRIVATE-error" },
          })
          send("Log.entryAdded", {
            entry: { timestamp: loginTime, text: "PRIVATE-log" },
          })
          send("Runtime.consoleAPICalled", {
            args: [{ value: "PRIVATE-unknown-time" }],
          })
        }
        ws.send(
          JSON.stringify({
            id,
            result: { frameTree: { frame: { id: "main" } } },
          }),
        )
        if (method === "Target.setAutoAttach")
          log(loginTime ? "resumed" : "ready")
      },
      close() {
        closed = true
      },
    },
  })
  writeFileSync(join(root, "cdp/thread"), String(server.port))
  const recorder = Bun.spawn(
    [process.execPath, join(import.meta.dir, "devtools.ts"), "thread"],
    {
      env: { ...process.env, HOME: home },
    },
  )
  const waitFor = async (check: () => boolean) => {
    const deadline = Date.now() + 4000
    while (!check() && Date.now() < deadline) await Bun.sleep(20)
    expect(check()).toBe(true)
  }
  try {
    await waitFor(() => existsSync(join(dir, "document.json")))
    writeFileSync(marker, "")
    loginTime = Date.now()
    log("PRIVATE-live")
    send("Page.frameNavigated", {
      frame: { id: "main", url: "https://fixture.test/PRIVATE" },
    })
    send("Network.requestWillBeSent", {
      requestId: "x",
      request: { url: "https://fixture.test/PRIVATE" },
    })
    send("Network.loadingFinished", { requestId: "x" })
    await waitFor(() => closed)
    expect(readFileSync(join(dir, "document.json"), "utf8")).not.toContain(
      "PRIVATE",
    )
    writeFileSync(`${marker}-ended`, "")
    unlinkSync(marker)
    await waitFor(() =>
      readConsole(file, "", 10).some((row) => row.text === "resumed"),
    )
    expect(readConsole(file, "", 10).map((row) => row.text)).toEqual([
      "ready",
      "resumed",
    ])
    expect(readFileSync(file, "utf8")).not.toContain("PRIVATE")
  } finally {
    recorder.kill()
    await recorder.exited
    server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}, 12000)

// ---- console shaping ----

test("console text joins primitives and object previews", () => {
  expect(
    consoleText([
      { type: "string", value: "hello" },
      { type: "number", value: 42 },
      { type: "object", description: "Object" },
      { type: "undefined" },
    ]),
  ).toBe("hello 42 Object ?")
  expect(consoleText([])).toBe("")
  expect(consoleText(undefined)).toBe("")
  expect(consoleText([{ value: { a: 1 } }])).toBe('{"a":1}')
  expect(
    consoleText([{ type: "string", value: "x".repeat(600) }]),
  ).toHaveLength(600)
  // The cap carries an explicit marker instead of ending mid-word (#211).
  const clipped = consoleText([{ type: "string", value: "y".repeat(5000) }])
  expect(clipped).toHaveLength(2000 + "…[truncated]".length)
  expect(clipped.endsWith("…[truncated]")).toBe(true)
})

test("console events carry the call site url and level", () => {
  const event = shapeConsole({
    type: "warning",
    args: [{ type: "string", value: "careful" }],
    stackTrace: { callFrames: [{ url: "https://a.test/app.js" }] },
  })
  expect(event).toEqual({
    ts: expect.any(Number),
    kind: "console",
    level: "warning",
    text: "careful",
    url: "https://a.test/app.js",
  })
})

test("exceptions prefer the error description and collapse whitespace", () => {
  const event = shapeException({
    exceptionDetails: {
      text: "Uncaught",
      url: "https://a.test/x.js",
      exception: { description: "TypeError:\n  cannot read\n  x" },
    },
  })
  expect(event.kind).toBe("error")
  if (event.kind !== "error") return
  expect(event.text).toBe("TypeError: cannot read x")
  expect(event.url).toBe("https://a.test/x.js")
})

test("browser log entries keep source and level", () => {
  expect(
    shapeLogEntry({
      entry: {
        level: "error",
        source: "network",
        text: "Failed to load resource",
        url: "https://a.test/missing.js",
      },
    }),
  ).toEqual({
    ts: expect.any(Number),
    kind: "log",
    level: "error",
    source: "network",
    text: "Failed to load resource",
    url: "https://a.test/missing.js",
  })
})

// ---- network merging ----

function request(
  map: NetMap,
  id: string,
  url = "https://a.test/api",
): "queued" {
  expect(
    mergeNetworkEvent(map, "Network.requestWillBeSent", {
      requestId: id,
      type: "XHR",
      request: { method: "GET", url, headers: { "x-a": "1" } },
    }),
  ).toBeNull()
  return "queued"
}

test("a request folds response and finish into one record", () => {
  const map: NetMap = new Map()
  request(map, "r1")
  expect(map.get("r1")?.status).toBeUndefined()
  expect(
    mergeNetworkEvent(map, "Network.responseReceived", {
      requestId: "r1",
      response: {
        status: 200,
        mimeType: "application/json",
        headers: { "content-type": "application/json" },
      },
    }),
  ).toBeNull()
  expect(map.get("r1")?.status).toBe(200)
  const final = mergeNetworkEvent(map, "Network.loadingFinished", {
    requestId: "r1",
    encodedDataLength: 512,
  })
  expect(final?.kind).toBe("request")
  if (final?.kind !== "request") return
  expect(final.bytes).toBe(512)
  expect(final.ms).toBeGreaterThanOrEqual(0)
  // Removed from the map so a second finish cannot double-write.
  expect(map.has("r1")).toBe(false)
  expect(
    mergeNetworkEvent(map, "Network.loadingFinished", { requestId: "r1" }),
  ).toBeNull()
})

test("failures and redirects fold into the record", () => {
  const map: NetMap = new Map()
  request(map, "r2", "https://a.test/404")
  expect(
    mergeNetworkEvent(map, "Network.loadingFailed", {
      requestId: "r2",
      errorText: "net::ERR_FAILED",
    }),
  ).toMatchObject({ fail: "net::ERR_FAILED" })

  const redirects: NetMap = new Map()
  request(redirects, "r3", "https://a.test/final")
  expect(
    mergeNetworkEvent(redirects, "Network.requestWillBeSent", {
      requestId: "r3",
      redirectResponse: { status: 302, mimeType: "text/html" },
      request: { method: "GET", url: "https://a.test/final", headers: {} },
    }),
  ).toBeNull()
  expect(redirects.get("r3")).toMatchObject({
    status: 302,
    redirects: 1,
    url: "https://a.test/final",
  })
})

test("events for unknown request ids are ignored", () => {
  const map: NetMap = new Map()
  expect(
    mergeNetworkEvent(map, "Network.responseReceived", {
      requestId: "ghost",
      response: { status: 200 },
    }),
  ).toBeNull()
  expect(
    mergeNetworkEvent(map, "Network.loadingFinished", { requestId: "ghost" }),
  ).toBeNull()
})

test("network events redact before retention and legacy logs redact again on read (#223/#178)", () => {
  const secret = "SYNTHETIC-SESSION-SECRET"
  const url = `https://user:${secret}@a.test/api?opaque=${secret}#${secret}`
  const map: NetMap = new Map()
  mergeNetworkEvent(map, "Network.requestWillBeSent", {
    requestId: "secret",
    request: { url, method: "GET", headers: { "x-app-session": secret } },
  })
  mergeNetworkEvent(map, "Network.responseReceived", {
    requestId: "secret",
    response: {
      status: 200,
      headers: { "set-cookie": secret, "content-type": "application/json" },
    },
  })
  const final = mergeNetworkEvent(map, "Network.loadingFinished", {
    requestId: "secret",
  })
  expect(JSON.stringify(final)).not.toContain(secret)
  const file = writeEvents("legacy-secrets.jsonl", [
    {
      ts: 1,
      kind: "request",
      id: "legacy",
      method: "GET",
      url,
      type: "XHR",
      requestHeaders: { "x-app-session": secret },
      responseHeaders: { "set-cookie": secret },
    },
  ])
  const rows = readNetwork(file, "a.test", 10)
  expect(rows).toHaveLength(1)
  expect(rows[0].url).toBe("https://a.test/api")
  expect(JSON.stringify(rows)).not.toContain(secret)
  const consoleFile = writeEvents("legacy-console-secrets.jsonl", [
    { ts: 1, kind: "error", text: `Failed ${url}`, url },
  ])
  expect(JSON.stringify(readConsole(consoleFile, "", 10))).not.toContain(secret)
  expect(
    JSON.stringify(
      shapeException({ exceptionDetails: { url, text: `Failed ${url}` } }),
    ),
  ).not.toContain(secret)
})

test("stale requests flush once and stay mergeable", () => {
  const map: NetMap = new Map()
  request(map, "r4")
  const seeded = map.get("r4")
  if (seeded) seeded.ts -= 20_000
  const flushed = staleRequests(map, Date.now())
  expect(flushed).toHaveLength(1)
  expect(flushed[0].flushed).toBe(true)
  expect(staleRequests(map, Date.now())).toHaveLength(0)
  // A late completion still writes the final line; the reader folds by id.
  expect(
    mergeNetworkEvent(map, "Network.loadingFinished", {
      requestId: "r4",
      encodedDataLength: 10,
    }),
  ).toMatchObject({ bytes: 10 })
})

// ---- buffered reads ----

const dir = mkdtempSync(join(tmpdir(), "ob-devtools-test-"))

function writeEvents(name: string, lines: unknown[]) {
  const file = join(dir, name)
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"))
  return file
}

test("console reads fold kinds into level rows with filters", () => {
  const file = writeEvents("console.jsonl", [
    { ts: 1, kind: "console", level: "log", text: "one", url: "a" },
    { ts: 2, kind: "error", text: "boom", url: "b" },
    { ts: 3, kind: "console", level: "error", text: "two", url: "c" },
    { ts: 4, kind: "log", level: "error", text: "net", url: "d" },
    { ts: 5, kind: "request", id: "r", method: "GET", url: "x", type: "" },
    "not json",
  ])
  expect(readConsole(file, "", 10)).toEqual([
    { n: 1, ts: 1, level: "log", text: "one", url: "a" },
    { n: 2, ts: 2, level: "error", text: "boom", url: "b" },
    { n: 3, ts: 3, level: "error", text: "two", url: "c" },
    { n: 4, ts: 4, level: "error", text: "net", url: "d" },
  ])
  expect(readConsole(file, "error", 10)).toEqual([
    { n: 1, ts: 2, level: "error", text: "boom", url: "b" },
    { n: 2, ts: 3, level: "error", text: "two", url: "c" },
    { n: 3, ts: 4, level: "error", text: "net", url: "d" },
  ])
  expect(readConsole(file, "", 2)).toEqual([
    { n: 1, ts: 3, level: "error", text: "two", url: "c" },
    { n: 2, ts: 4, level: "error", text: "net", url: "d" },
  ])
  expect(readConsole(join(dir, "missing.jsonl"), "", 10)).toEqual([])
})

// ---- console scope (#293) ----

test("console scope: since keeps the document's entries and drops stale ones", () => {
  const file = writeEvents("scoped.jsonl", [
    {
      ts: 1000,
      kind: "log",
      level: "error",
      text: "old port refused",
      url: "http://127.0.0.1:36833/app.js",
    },
    {
      ts: 1100,
      kind: "console",
      level: "log",
      text: "old page",
      url: "http://127.0.0.1:36833/app.js",
    },
    {
      ts: 5000,
      kind: "console",
      level: "log",
      text: "new page",
      url: "http://127.0.0.1:33753/app.js",
    },
    {
      ts: 5100,
      kind: "error",
      text: "boom",
      url: "http://127.0.0.1:33753/app.js",
    },
    {
      ts: 5200,
      kind: "request",
      id: "r",
      method: "GET",
      url: "http://127.0.0.1:33753/x",
      type: "XHR",
    },
  ])
  const scoped = readConsoleWindow(file, "", 40, { since: 4000 })
  expect(scoped.total).toBe(2)
  expect(scoped.rows.map((row) => row.text)).toEqual(["new page", "boom"])
  expect(scoped.rows.map((row) => row.ts)).toEqual([5000, 5100])
  // Rows are numbered inside the printed window, so a scope restarts at 1.
  expect(scoped.rows.map((row) => row.n)).toEqual([1, 2])
  // No bound is the whole journal; the limit cuts the tail and `total`
  // still counts what matched.
  const all = readConsoleWindow(file, "", 40)
  expect(all.total).toBe(4)
  const tail = readConsoleWindow(file, "", 2)
  expect(tail.total).toBe(4)
  expect(tail.rows.map((row) => row.text)).toEqual(["new page", "boom"])
})

test("console scope: origin filters by the entry's origin, not a substring", () => {
  const file = writeEvents("origins.jsonl", [
    {
      ts: 1,
      kind: "console",
      level: "log",
      text: "a",
      url: "http://127.0.0.1:33753/app.js?x=1#f",
    },
    {
      ts: 2,
      kind: "console",
      level: "log",
      text: "b",
      url: "https://evil.test/http://127.0.0.1:33753/x",
    },
    { ts: 3, kind: "console", level: "log", text: "c", url: "" },
    {
      ts: 4,
      kind: "log",
      level: "error",
      text: "d",
      url: "http://127.0.0.1:33753",
    },
    {
      ts: 5,
      kind: "console",
      level: "log",
      text: "e",
      url: "data:text/html,<script>1</script>",
    },
  ])
  const rows = readConsoleWindow(file, "", 10, {
    origin: "http://127.0.0.1:33753",
  })
  expect(rows.rows.map((row) => row.text)).toEqual(["a", "d"])
  expect(rows.total).toBe(2)
  expect(eventOrigin("http://127.0.0.1:33753/app.js")).toBe(
    "http://127.0.0.1:33753",
  )
  expect(eventOrigin("")).toBeNull()
  expect(eventOrigin("data:text/html,x")).toBeNull()
})

test("console scope: the rotated previous file is part of the journal", () => {
  const file = join(dir, "rotated.jsonl")
  writeFileSync(
    join(dir, "rotated.1.jsonl"),
    JSON.stringify({
      ts: 10,
      kind: "console",
      level: "log",
      text: "old file",
      url: "a",
    }),
  )
  writeFileSync(
    file,
    JSON.stringify({
      ts: 20,
      kind: "console",
      level: "log",
      text: "new file",
      url: "b",
    }),
  )
  expect(readConsole(file, "", 10).map((row) => row.text)).toEqual([
    "old file",
    "new file",
  ])
})

// ---- per-tab document start ----

test("document markers follow cross-document main-frame navigations only", () => {
  const frame = {
    id: "main",
    loaderId: "L2",
    url: "https://a.test/next?token=SYNTHETIC#x",
  }
  const marker = documentMarkerFromEvent(
    "target",
    {
      method: "Page.frameNavigated",
      params: { frame, type: "Navigation" },
    },
    500,
  )
  expect(marker).toEqual({
    version: 1,
    targetId: "target",
    frameId: "main",
    loaderId: "L2",
    url: "https://a.test/next",
    startedAt: 500,
    source: "navigation",
  })
  expect(JSON.stringify(marker)).not.toContain("SYNTHETIC")
  // Same-document route changes keep the document and its scope. Chrome
  // reports them as `Page.navigatedWithinDocument`, never as a frameNavigated
  // with that type.
  expect(
    documentMarkerFromEvent("target", {
      method: "Page.navigatedWithinDocument",
      params: { frame, type: "navigatedWithinDocument" },
    }),
  ).toBeNull()
  // Sub-frames never move the main document's start.
  expect(
    documentMarkerFromEvent("target", {
      method: "Page.frameNavigated",
      params: { frame: { ...frame, id: "child", parentId: "main" } },
    }),
  ).toBeNull()
  expect(
    documentMarkerFromEvent("target", {
      method: "Page.frameNavigated",
      params: {},
    }),
  ).toBeNull()
  expect(
    documentMarkerFromEvent("target", { method: "Page.loadEventFired" }),
  ).toBeNull()
  expect(documentMarkerFromEvent("target", null)).toBeNull()
})

test("document markers round-trip, bind to the tab, and reject corrupt files", () => {
  expect(readDocumentMarker(dir)).toBeNull()
  writeDocumentMarker(dir, {
    version: 1,
    targetId: "t1",
    frameId: "main",
    loaderId: "L1",
    url: "https://a.test/",
    startedAt: 1234,
    source: "attach",
  })
  expect(readDocumentMarker(dir)).toEqual({
    version: 1,
    targetId: "t1",
    frameId: "main",
    loaderId: "L1",
    url: "https://a.test/",
    startedAt: 1234,
    source: "attach",
  })
  writeFileSync(join(dir, "document.json"), "{not json")
  expect(readDocumentMarker(dir)).toBeNull()
  writeFileSync(
    join(dir, "document.json"),
    JSON.stringify({ version: 1, targetId: "t1", startedAt: "soon" }),
  )
  expect(readDocumentMarker(dir)).toBeNull()
  writeFileSync(
    join(dir, "document.json"),
    JSON.stringify({
      version: 2,
      targetId: "t1",
      frameId: "main",
      loaderId: "",
      startedAt: 1,
      source: "attach",
    }),
  )
  expect(readDocumentMarker(dir)).toBeNull()
  try {
    unlinkSync(join(dir, "document.json"))
  } catch {}
})

test("network reads fold duplicate ids to the last line and filter", () => {
  const file = writeEvents("network.jsonl", [
    {
      ts: 1,
      kind: "request",
      id: "a",
      method: "GET",
      url: "https://a.test/api",
      type: "XHR",
      flushed: true,
    },
    {
      ts: 2,
      kind: "request",
      id: "b",
      method: "GET",
      url: "https://b.test/x",
      type: "Image",
    },
    {
      ts: 3,
      kind: "request",
      id: "a",
      method: "GET",
      url: "https://a.test/api",
      type: "XHR",
      status: 200,
      bytes: 9,
      ms: 40,
    },
    { ts: 4, kind: "console", level: "log", text: "noise", url: "" },
  ])
  const rows = readNetwork(file, "", 10)
  expect(rows).toHaveLength(2)
  expect(rows[0]).toMatchObject({ id: "a", status: 200, bytes: 9, ms: 40 })
  expect(rows[1]).toMatchObject({ id: "b" })
  expect(readNetwork(file, "b.test", 10)).toHaveLength(1)
  expect(readNetwork(file, "", 1)[0].id).toBe("b")
  expect(readNetwork(join(dir, "missing.jsonl"), "", 10)).toEqual([])
})

// ---- viewport emulation state files ----

test("desired viewport round-trips; clearing deletes the file", () => {
  const spec = findPreset("iphone-14")
  if (!spec) throw new Error("preset missing")
  expect(readDesiredViewport(dir)).toBeNull()
  writeDesiredViewport(dir, spec)
  expect(readDesiredViewport(dir)).toEqual(spec)
  writeDesiredViewport(dir, null)
  expect(readDesiredViewport(dir)).toBeNull()
})

test("a corrupt desired file reads as off, never as a crash", () => {
  writeFileSync(join(dir, "viewport.json"), "{not json")
  expect(readDesiredViewport(dir)).toBeNull()
  writeFileSync(join(dir, "viewport.json"), JSON.stringify({ width: 1 }))
  expect(readDesiredViewport(dir)).toBeNull()
  writeDesiredViewport(dir, null)
})

test("applied signature defaults to off without a recorder report", () => {
  expect(readAppliedSignature(dir)).toBe("off")
  const spec = findPreset("pixel-7")
  if (!spec) throw new Error("preset missing")
  writeFileSync(
    join(dir, "viewport-applied.json"),
    JSON.stringify({
      signature: viewportSignature(spec),
      targetId: "t1",
      at: 1,
    }),
  )
  expect(readAppliedSignature(dir)).toBe(viewportSignature(spec))
})

test("a back-forward-cache restore keeps the document's start, a new document replaces it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-devtools-test-"))
  try {
    const first: DocumentMarker = {
      version: 1,
      targetId: "target",
      frameId: "main",
      loaderId: "L1",
      url: "https://a.test/page",
      startedAt: 100,
      source: "navigation",
    }
    writeDocumentMarker(dir, first)
    // The restore replays the navigation of a document that never went away:
    // same loader, a later "now" — the original start must survive.
    const restore = documentMarkerFromEvent(
      "target",
      {
        method: "Page.frameNavigated",
        params: {
          frame: { id: "main", loaderId: "L1", url: "https://a.test/page" },
          type: "BackForwardCacheRestore",
        },
      },
      9_000,
    ) as DocumentMarker
    expect(restore?.startedAt).toBe(9_000)
    expect(nextDocumentMarker(dir, restore as DocumentMarker)).toEqual(first)
    // A real navigation (new loader) and another tab each replace the stamp.
    const next = documentMarkerFromEvent(
      "target",
      {
        method: "Page.frameNavigated",
        params: {
          frame: { id: "main", loaderId: "L2", url: "https://a.test/next" },
        },
      },
      9_500,
    ) as DocumentMarker
    expect(nextDocumentMarker(dir, next as DocumentMarker)).toEqual(next)
    const elsewhere = { ...restore, targetId: "other" }
    expect(nextDocumentMarker(dir, elsewhere)).toEqual(elsewhere)
    // An unreadable loader is never taken as "the same document".
    const blind = { ...restore, loaderId: "" }
    expect(nextDocumentMarker(dir, blind)).toEqual(blind)
    // Nothing on disk yet: the marker stands.
    rmSync(dir, { recursive: true, force: true })
    expect(nextDocumentMarker(dir, restore as DocumentMarker)).toEqual(restore)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
