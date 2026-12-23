import { afterEach, expect, test } from "bun:test"
import { createServer } from "../server"
import { vikingUserKey } from "../viking-user"
import { desktopCoordinator } from "./coordinator"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopHistory } from "./history"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
const root = "viking://user/agent/memories/"
const query = { name: "memory_recall", args: { query: " notes 🌍 " } }
const hit = { uri: `${root}prefs/theme.md`, abstract: "Dark mode" }
const scoped = vikingUserKey("fixture-root")
const success = (rows: unknown[]) => ({
  status: "ok",
  result: { memories: rows },
})

function setup(started = true) {
  const { db, store, close } = fixture()
  for (const user of ["alice", "bob"]) {
    account(db, user)
    personalMemory(db, user)
  }
  if (started) store.started("node", "wake1")
  const requests: string[] = []
  const state = {
    approved: true,
    generation: "wake1",
    status: 200,
    headers: "",
    reply: success([hit]) as unknown,
    before: () => {},
    opens: 0,
    closed: 0,
    wakes: 0,
  }
  const coordinator = desktopCoordinator(store, {
    approved: () => state.approved,
    password: () => {
      throw Error("unexpected chat credential lookup")
    },
    lifecycle: () => {
      state.wakes++
      throw Error("unexpected wake")
    },
    routes: {
      async open(access) {
        expect(access.service).toBe("memory")
        expect(access.owner).toBe("alice")
        state.opens++
        const ready = Promise.withResolvers<void>()
        let bytes = Buffer.alloc(0)
        let sent = false
        return {
          async write(data) {
            bytes = Buffer.concat([bytes, data])
            const end = bytes.indexOf("\r\n\r\n")
            const length = Number(
              /content-length: (\d+)/i.exec(bytes.toString())?.[1],
            )
            if (end >= 0 && bytes.length >= end + 4 + length) ready.resolve()
          },
          async read() {
            if (sent) return null
            await ready.promise
            sent = true
            requests.push(bytes.toString())
            state.before()
            const body = JSON.stringify(state.reply)
            return Buffer.from(
              `HTTP/1.1 ${state.status} Result\r\nContent-Type: application/json\r\nSet-Cookie: private=1\r\n${state.headers}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
            )
          },
          close() {
            ready.resolve()
            state.closed++
          },
        }
      },
      shutdown() {},
    },
  })
  const pilot = desktopHistory(db, coordinator, () => state.generation, {
    memory: true,
  })
  const server = createServer(db, {} as never, "127.0.0.1", pilot.hub, {
    port: 0,
    historyPilot: pilot,
  })
  const origin = `http://127.0.0.1:${server.port}`
  const request = (
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    method = body === undefined ? "GET" : "POST",
  ) =>
    fetch(origin + path, {
      method,
      headers: {
        cookie: "ob_session=alice",
        origin,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    })
  cleanups.push(async () => {
    await server.stop(true)
    await coordinator.shutdown()
    close()
    expect(state.wakes).toBe(0)
  })
  return {
    db,
    store,
    state,
    requests,
    request,
    recall: (body: unknown = query, headers?: Record<string, string>) =>
      request("/api/companion/context", body, headers),
    health: () => request("/api/viking/health"),
  }
}

test("personal recall pins identity, URI and limit and only returns scrubbed excerpts", async () => {
  const { state, requests, recall } = setup()
  state.reply = success([
    {
      ...hit,
      abstract: "Dark   mode sk-1234567890abcdef1234567890abcdef",
      private: "never",
    },
  ])
  const res = await recall(query, {
    "x-api-key": "other",
    "x-openviking-actor-peer": "other",
    "x-openviking-role": "admin",
  })
  expect(res.status).toBe(200)
  expect(res.headers.get("set-cookie")).toBeNull()
  expect(res.headers.get("cache-control")).toBe("no-store")
  const body = await res.json()
  expect(body.ok).toBe(true)
  expect(body.memories[0].text).toStartWith("Dark mode")
  expect(JSON.stringify(body)).not.toMatch(/sk-123|never/)
  const [head, raw] = requests[0].split("\r\n\r\n")
  expect(head).toStartWith("POST /api/v1/search/find HTTP/1.1")
  expect(head).toContain(`Bearer ${scoped}`)
  expect(head.toLowerCase()).toContain("x-openviking-actor-peer: user-alice")
  expect(head).not.toMatch(/other|fixture-root|chat-only|cookie|origin:|admin/i)
  expect(JSON.parse(raw)).toEqual({
    query: "notes 🌍",
    limit: 6,
    target_uri: root,
  })
  state.reply = success([])
  expect(await (await recall()).json()).toEqual({ ok: true, memories: [] })
})

test("OpenViking find results can include hits without summaries", async () => {
  const { state, recall } = setup()
  const note = {
    context_type: "memory",
    uri: `${root}note.md`,
    level: 2,
    score: 0,
    abstract: "Hello",
    tags: [],
  }
  state.reply = {
    status: "ok",
    result: {
      memories: [note, { ...note, uri: `${root}blank.md`, abstract: "" }],
      resources: [],
      skills: [],
      total: 2,
    },
  }
  expect(await (await recall()).json()).toEqual({
    ok: true,
    memories: [{ uri: note.uri, text: "Hello" }],
  })
  state.reply = success([{ ...note, context_type: "resource" }])
  expect((await recall()).status).toBe(502)
})

test("health checks search once without exposing hits or provider diagnostics", async () => {
  const { health, state, requests } = setup()
  const res = await health()
  expect(await res.clone().json()).toMatchObject({
    status: "up",
    semantic: { state: "ok" },
  })
  expect(await res.text()).not.toContain("Dark mode")
  expect(JSON.parse(requests[0].split("\r\n\r\n")[1])).toEqual({
    query: "health probe",
    limit: 1,
    target_uri: root,
  })
  state.status = 401
  state.reply = { error: { message: "private" } }
  expect(await (await health()).json()).toMatchObject({
    semantic: { state: "auth" },
  })
  state.reply = {
    error: {
      details: { upstream_status_code: 401, upstream_message: "private" },
    },
  }
  const failure = await health()
  expect(await failure.clone().json()).toMatchObject({
    semantic: { state: "upstream_credential" },
  })
  expect(await failure.text()).not.toContain("private")
})

test("starting and sleeping assignments remain passive", async () => {
  const { state, store, health, recall } = setup(false)
  expect(await (await health()).json()).toMatchObject({
    status: "starting",
    semantic: null,
  })
  store.stop("node", "wake1")
  expect(await (await health()).json()).toMatchObject({
    status: "asleep",
    semantic: null,
  })
  expect((await recall()).status).toBe(503)
  expect(state.opens).toBe(0)
})

test("unsupported tools, agent credentials, local memory paths and foreign sessions stay closed", async () => {
  const { state, request, recall, db } = setup()
  for (const path of [
    "/viking/mcp",
    "/viking/api/v1/search/find",
    "/api/viking",
    "/api/viking/rebuild",
    "/api/admin/team/viking/status",
    "/api/admin/team/viking/restore",
    "/api/threads/ses_demo/viking-project",
    "/api/experiences",
    "/api/experiences/agent",
    "/api/skills",
    "/api/personas/skill-catalog",
    "/api/viking/health?extra=1",
  ])
    expect(await (await request(path)).json()).toMatchObject({
      error: "unsupported_memory_request",
    })
  expect(
    (await request("/api/setup/profile", { answers: [] }, {}, "PUT")).status,
  ).toBe(403)
  const invalidHeaders: Record<string, string>[] = [
    { cookie: "ob_session=bob" },
    { cookie: "" },
    { origin: "https://foreign.invalid" },
    { authorization: "Bearer token" },
    { "content-type": "text/plain" },
  ]
  for (const headers of invalidHeaders)
    expect((await recall(query, headers)).ok).toBe(false)
  for (const body of [
    { ...query, name: "memory_remember" },
    { ...query, args: { query: "x", target_uri: "viking://" } },
    { ...query, args: { query: "a".repeat(401) } },
    { ...query, args: { query: "  " } },
  ])
    expect((await recall(body)).status).toBe(400)
  expect((await recall({ bad: "a".repeat(9000) })).status).toBe(413)
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect((await recall()).status).toBe(503)
  expect(state.opens).toBe(0)
})

test("partial, malformed, redirected and out-of-scope replies never become memories", async () => {
  const { state, recall } = setup()
  for (const uri of [
    "viking://user/bob/memories/x",
    `${root}../x`,
    `${root}%2e%2e/y`,
    `${root}sk-1234567890abcdef1234567890abcdef.md`,
    root + scoped,
    `${root}fixture-root`,
  ]) {
    state.reply = success([hit, { ...hit, uri }])
    expect((await recall()).status).toBe(502)
  }
  for (const reply of [
    success([{ ...hit, abstract: scoped }]),
    success([{ ...hit, abstract: "fixture-root" }]),
    success(Array(7).fill(hit)),
    success([null]),
    success([{ ...hit, abstract: "a".repeat(1024 * 1024) }]),
    { status: "error", result: { memories: [hit] } },
  ]) {
    state.reply = reply
    expect((await recall()).status).toBe(502)
  }
  state.reply = success([hit])
  state.headers = "Content-Range: bytes 0-42/43\r\n"
  expect((await recall()).status).toBe(502)
  state.headers = "Location: http://example.invalid\r\n"
  state.status = 302
  expect((await recall()).status).toBe(502)
})

test("screening is repeated after the node responds", async () => {
  const { state, recall, db } = setup()
  for (const change of [
    () => {
      state.approved = false
    },
    () => {
      state.generation = "wake2"
    },
    () => db.deleteSession("alice"),
  ]) {
    state.approved = true
    state.generation = "wake1"
    state.before = change
    const res = await recall()
    expect(res.status).toBe(502)
    expect(await res.text()).not.toContain("Dark mode")
  }
})
