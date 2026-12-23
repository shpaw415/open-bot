import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createServer } from "../server"
import { desktopCoordinator } from "./coordinator"
import { account } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { desktopHistory } from "./history"
import { submitPrompt } from "./service-http"
import type { Attachment } from "./uploads"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
const model = { providerID: "fixture", modelID: "chat" }
const text = "Bonjour 🌍"
const part = { type: "text", text }
const turn = { parts: [part], model }

function setup() {
  const { db, store, close } = fixture()
  const login = account(db, "alice", "cookie")
  account(db, "alice", "second")
  store.started("node", "wake1")
  const requests: string[] = []
  const state = {
    generation: "wake1",
    approved: true,
    uploads: [] as Buffer[],
    uploadAck: "OK\n",
    onUpload: () => {},
    sessions: [{ id: "ses_demo", title: "Chat" }] as unknown,
    status: {} as unknown,
    ack: 204,
    framing: "",
    before: async (_path: string) => {},
  }
  const coordinator = desktopCoordinator(store, {
    approved: () => state.approved,
    lifecycle: () => {
      throw Error("unexpected wake")
    },
    password: () => "fixture",
    routes: {
      async open({ service }) {
        if (service === "uploads") {
          let ack = state.uploadAck
          return {
            async write(bytes: Uint8Array) {
              state.uploads.push(Buffer.from(bytes))
              state.onUpload()
            },
            async read() {
              if (!ack) return null
              const chunk = Buffer.from(ack[0])
              ack = ack.slice(1)
              return chunk
            },
            close() {},
          }
        }
        const ready = Promise.withResolvers<void>()
        let bytes = Buffer.alloc(0)
        let sent = false
        return {
          async write(data: Uint8Array) {
            bytes = Buffer.concat([bytes, data])
            const end = bytes.indexOf("\r\n\r\n")
            if (end < 0) return
            const length = Number(
              /content-length: (\d+)/i.exec(
                bytes.subarray(0, end).toString(),
              )?.[1] ?? 0,
            )
            if (bytes.length >= end + 4 + length) ready.resolve()
          },
          async read() {
            if (sent) return null
            await ready.promise
            sent = true
            if (!bytes.length) return null
            requests.push(bytes.toString())
            const path = bytes.toString().split(" ")[1]
            await state.before(path)
            if (path.endsWith("/prompt_async")) {
              if (!state.ack) return null
              return Buffer.from(
                `HTTP/1.1 ${state.ack} Result\r\n${state.framing}Connection: close\r\n\r\n`,
              )
            }
            const data = JSON.stringify(
              path === "/session" ? state.sessions : state.status,
            )
            return Buffer.from(
              `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(data)}\r\n\r\n${data}`,
            )
          },
          close() {
            ready.resolve()
          },
        }
      },
      shutdown() {},
    },
  })
  const pilot = desktopHistory(db, coordinator, () => state.generation, {
    prompts: true,
  })
  const server = createServer(db, {} as never, "127.0.0.1", pilot.hub, {
    port: 0,
    historyPilot: pilot,
  })
  const origin = `http://127.0.0.1:${server.port}`
  const approve = (
    selection: typeof model & {
      attachments?: Attachment[]
      text?: string
    } = model,
  ) =>
    pilot.approvePrompt?.({
      owner: "alice",
      generation: "wake1",
      thread: "ses_demo",
      tokenHash: login.sessionTokenHash,
      text,
      ...selection,
    })
  const send = (
    body: unknown = turn,
    headers: Record<string, string> = {},
    thread = "ses_demo",
  ) =>
    fetch(`${origin}/api/opencode/session/${thread}/prompt_async`, {
      method: "POST",
      headers: {
        cookie: "ob_session=cookie",
        origin,
        "content-type": "application/json",
        "x-open-bot-queue-if-busy": "1",
        ...headers,
      },
      body: JSON.stringify(body),
    })
  cleanups.push(async () => {
    await server.stop(true)
    await coordinator.shutdown()
    close()
  })
  return { state, db, requests, approve, send, origin, pilot, login }
}

test("only the exact approved login, text, thread and model can submit a single turn", async () => {
  const { requests, approve, send } = setup()
  expect((await send()).status).toBe(403)
  approve()
  expect((await send(turn, { cookie: "ob_session=second" })).status).toBe(403)
  expect(
    (await send(turn, { origin: "https://unrelated.invalid" })).status,
  ).toBe(403)
  expect((await send(turn, {}, "ses_other")).status).toBe(403)
  expect(
    (await send(turn, { "x-open-bot-message-approval": "other" })).status,
  ).toBe(400)
  expect(
    (await send({ parts: [{ ...part, text: "x".repeat(32768) }] })).status,
  ).toBe(413)
  for (const body of [
    { ...turn, model: { ...model, modelID: "other" } },
    { ...turn, system: "override" },
    { ...turn, agent: "build-unlimited" },
    { parts: [part, part] },
    { parts: [{ ...part, synthetic: true }] },
    { parts: [{ type: "file", url: "file:///x" }] },
    { parts: [{ ...part, text: "different" }] },
  ])
    expect((await send(body)).status).toBe(400)
  expect(requests).toEqual([])
  expect((await send()).status).toBe(204)
  expect((await send()).status).toBe(403)
  expect(requests).toHaveLength(3)
  const [header, body] = requests[2].split("\r\n\r\n")
  expect(header).toStartWith("POST /session/ses_demo/prompt_async HTTP/1.1")
  expect(header).not.toMatch(/cookie|x-open-bot|origin:/i)
  expect(JSON.parse(body)).toEqual({ ...turn, agent: "build" })
})

test("assigned desktops cannot queue local messages or thread deletions", async () => {
  const { origin, db, requests } = setup()
  const queue = `${origin}/api/thread-queue/ses_demo`
  for (const path of [queue, `${queue}/item/send-now`, `${origin}/api/thread-deletions`]) {
    const res = await fetch(path, {
      method: "POST",
      headers: {
        cookie: "ob_session=cookie",
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text, files: [] }),
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "remote_queue_unavailable" })
  }
  expect(db.threadQueue("alice", "ses_demo")).toEqual([])
  expect(db.pendingThreadDeletions()).toEqual([])
  expect(requests).toEqual([])
})

test("approval excludes CLI and plugin models and revocation is grant-specific", async () => {
  const { approve, send, requests } = setup()
  for (const providerID of [
    "codex",
    "claude-code",
    "muse-code",
    "antigravity",
    "obp-private",
  ])
    expect(() => approve({ ...model, providerID })).toThrow()
  const first = approve()
  const second = approve()
  first?.()
  expect((await send()).status).toBe(204)
  second?.()
  const revoke = approve()
  revoke?.()
  expect((await send()).status).toBe(403)
  expect(requests.filter((x) => x.startsWith("POST"))).toHaveLength(1)
})

test("an overlapping submit cannot race the first or trigger a local queue fallback", async () => {
  const { state, requests, approve, send } = setup()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  state.before = async (path) => {
    if (path === "/session/status") {
      entered.resolve()
      await release.promise
    }
  }
  approve()
  const first = send()
  await entered.promise
  try {
    const reply = await send()
    expect(reply.status).toBe(409)
    expect(await reply.json()).toMatchObject({ code: "remote_thread_busy" })
  } finally {
    release.resolve()
  }
  expect((await first).status).toBe(204)
  expect(requests.filter((x) => x.startsWith("POST"))).toHaveLength(1)
})

test("failed or lost acknowledgements never authorize a retry", async () => {
  const { state, requests, approve, send } = setup()
  for (const ack of [0, 302, 500, 200]) {
    state.ack = ack
    approve()
    const res = await send()
    expect(res.status).toBe(502)
    expect(await res.json()).toMatchObject({ code: "prompt_outcome_unknown" })
    expect((await send()).status).toBe(403)
  }
  expect(requests.filter((x) => x.startsWith("POST"))).toHaveLength(4)
})

test("a 204 with contradictory framing cannot acknowledge a turn", async () => {
  const { state, approve, send } = setup()
  for (const framing of [
    "Content-Length: 32\r\n",
    "Transfer-Encoding: chunked\r\n",
  ]) {
    state.framing = framing
    approve()
    const reply = await send()
    expect(reply.status).toBe(502)
    expect(await reply.json()).toMatchObject({ code: "prompt_outcome_unknown" })
    expect((await send()).status).toBe(403)
  }
})

test("nonordinary, busy and unreadable remote sessions refuse before dispatch", async () => {
  const { state, requests, approve, send } = setup()
  approve()
  const ordinary = state.sessions
  for (const sessions of [
    [],
    [{ id: "ses_demo", title: "worker: hidden" }],
    [{ id: "ses_demo", title: "x", parentID: false }],
    [{ id: "ses_demo", title: "" }],
    [
      { id: "ses_demo", title: "x" },
      { id: "ses_demo", title: "duplicate" },
    ],
    [{ id: "ses_demo", title: "child", parentID: "ses_parent" }],
    null,
  ]) {
    state.sessions = sessions
    expect((await send()).ok).toBe(false)
  }
  state.sessions = ordinary
  for (const status of [
    null,
    { ses_demo: { type: "busy" } },
    { ses_demo: { type: "retry" } },
    { ses_demo: {} },
    { "wrong key": { type: "busy" } },
  ]) {
    state.status = status
    const res = await send()
    expect(res.ok).toBe(false)
    expect((await res.json()).code).not.toBe("thread_busy")
  }
  expect(requests.some((x) => x.startsWith("POST"))).toBe(false)
})

test("a project inherited from a folder also requires remote preparation", async () => {
  const { db, approve, send, requests } = setup()
  db.createThreadDir({
    id: "folder",
    userId: "alice",
    name: "Billing",
    projectId: "project",
    createdAt: 1,
  })
  db.setThreadDir("alice", "ses_demo", "folder")
  approve()
  expect((await send()).status).toBe(409)
  expect(requests).toEqual([])
  db.setThreadDirProject("folder", "alice", null)
  expect((await send()).status).toBe(204)
})

test("local persona, question, middleware and queued messages block the pilot", async () => {
  const { db, approve, send, requests } = setup()
  approve()
  db.setThreadPersona("alice", "ses_demo", "assistant")
  expect((await send()).status).toBe(409)
  db.clearThreadPersona("alice", "ses_demo")
  db.createAgentQuestion({
    id: "q",
    userId: "alice",
    threadId: "ses_demo",
    source: "thread",
    runId: "r",
    messageId: "m",
    label: "ask",
    spec: {
      kind: "approval",
      title: "ask",
      question: "?",
      context: "",
      options: [],
      recommended: null,
    },
    createdAt: 1,
    expiresAt: Date.now() + 60000,
  })
  expect((await send()).status).toBe(409)
  db.clearThreadQuestions("alice", "ses_demo")
  db.setSetting(
    "message_middleware:alice",
    JSON.stringify([
      {
        pluginId: "test",
        installId: "i",
        digest: "d",
        revision: "r",
        settings: {
          enabled: true,
          priority: 1,
          failure: "block",
          scope: "all",
          target: "",
        },
      },
    ]),
  )
  expect((await send()).status).toBe(409)
  db.setSetting("message_middleware:alice", "[]")
  db.enqueueThreadMessage({
    id: "q",
    userId: "alice",
    sessionId: "ses_demo",
    text: "waiting",
    files: "[]",
    createdAt: 1,
  })
  expect((await send()).status).toBe(409)
  expect(requests).toEqual([])
})

test("revocation and assignment changes during preflight fence the POST", async () => {
  const { db, state, approve, send, requests } = setup()
  for (const change of [
    () => {
      state.approved = false
    },
    () => {
      state.generation = "wake2"
    },
    () => db.deleteSession("cookie"),
  ]) {
    state.generation = "wake1"
    state.approved = true
    approve()
    state.before = async (path) => {
      if (path === "/session/status") change()
    }
    expect((await send()).ok).toBe(false)
  }
  expect(requests.some((x) => x.startsWith("POST"))).toBe(false)
})

test("a premature 204 cannot acknowledge an unsent body", async () => {
  const started = Promise.withResolvers<void>()
  let writes = 0
  const post = submitPrompt(
    {
      async write() {
        writes++
        started.resolve()
        await Bun.sleep(25)
        throw Error("header failed")
      },
      async read() {
        await started.promise
        return Buffer.from(
          "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n",
        )
      },
      close() {},
    },
    "fixture",
    AbortSignal.timeout(1000),
    "ses_demo",
    JSON.stringify(turn),
    () => true,
  )
  await expect(post).rejects.toThrow()
  expect(writes).toBe(1)
})

test("withdrawal between headers and body stays inside the request", async () => {
  const closed = Promise.withResolvers<null>()
  const writes: string[] = []
  const post = submitPrompt(
    {
      async write(bytes) {
        writes.push(Buffer.from(bytes).toString())
      },
      read: () => closed.promise,
      close() {
        closed.resolve(null)
      },
    },
    "fixture",
    AbortSignal.timeout(1000),
    "ses_demo",
    JSON.stringify(turn),
    () => {
      if (writes.length) throw Error("revoked")
      return true
    },
  )
  await expect(post).rejects.toThrow()
  expect(writes).toHaveLength(1)
  expect(writes[0]).not.toContain(text)
})

test("a sleep cycle invalidates both pending bodies and unused turn approvals", async () => {
  const { db, approve, send, requests, origin, pilot, login } = setup()
  const store = db.placement
  approve()
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  const url = new URL("/api/opencode/session/ses_demo/prompt_async", origin)
  const req = new Request(url, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: stream.readable,
  })
  const pending = pilot.serve(
    req,
    url,
    login.sessionTokenHash,
    origin,
    () => {},
  )
  expect(stream.readable.locked).toBeTrue()
  const asleep = store.desktopIntent(store.active()[0], "sleeping")
  store.observe("node", "wake1", "sleeping", "sleeping", 1)
  store.desktopIntent(asleep, "running")
  store.observe("node", "wake1", "running", "running", 2)
  const writer = stream.writable.getWriter()
  await writer.write(new TextEncoder().encode(JSON.stringify(turn)))
  await writer.close()
  expect((await pending).status).toBe(409)
  expect((await send()).status).toBe(403)
  expect(requests).toEqual([])
  approve()
  expect((await send()).status).toBe(204)
})

function joined(filename: string, bytes: Buffer, mime = "text/plain") {
  const descriptor = {
    filename,
    mime,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }
  const file = {
    type: "file",
    filename,
    mime,
    url: `data:${mime};base64,${bytes.toString("base64")}`,
  }
  return { descriptor, file, bytes }
}

test("ordered approvals bind every attachment, including non-inline files, before any node work", async () => {
  const { send, approve, requests, state } = setup()
  const note = joined("draft.txt", Buffer.from("a"))
  const pdf = joined("copy.pdf", Buffer.from("%PDF-1.7\n"), "application/pdf")
  const { file } = note
  const parts = [file, pdf.file, part]
  approve()
  expect((await send({ parts })).status).toBe(400)
  const attachments = [{ ...note.descriptor }, pdf.descriptor]
  approve({ ...model, attachments })
  attachments[0].filename = "other.txt"
  attachments.reverse()
  for (const changed of [
    [part],
    [file, part],
    [pdf.file, file, part],
    [part, file, pdf.file],
    [file, pdf.file],
    [file, pdf.file, { ...part, text: "different" }],
    ...[
      { filename: "other.txt" },
      { filename: "../draft.txt" },
      { mime: "image/png" },
      { url: "data:text/plain;base64,Yg==" },
      { url: "data:text/plain;base64,YR==" },
      { url: "data:text/plain;base64,YQ= " },
      { url: "file:///etc/hosts" },
      { url: "https://example.test" },
      { source: {} },
      { type: "text" },
    ].map((patch) => [{ ...file, ...patch }, pdf.file, part]),
  ])
    expect((await send({ parts: changed })).status).toBe(400)
  expect(requests).toHaveLength(0)
  expect(state.uploads).toHaveLength(0)
  expect((await send({ model, parts })).status).toBe(204)
  expect((await send({ model, parts })).status).toBe(403)
  const [manifest, first, second, commit] = state.uploads
  const [[name, size, digest], [copy]] = JSON.parse(manifest.toString())
  expect(name).toMatch(/^[a-f0-9]{16}-draft\.txt$/)
  expect([size, digest]).toEqual([1, note.descriptor.sha256])
  expect(copy).toMatch(/^[a-f0-9]{16}-copy\.pdf$/)
  expect([first, second, commit.toString()]).toEqual([
    note.bytes,
    pdf.bytes,
    "!",
  ])
  const outbound = JSON.parse(requests[2].split("\r\n\r\n")[1])
  expect(outbound.parts).toEqual([
    pdf.file,
    {
      type: "text",
      text: `${text}\n\nJoined file: /home/agent/workspace/uploads/${name}\nJoined file: /home/agent/workspace/uploads/${copy}`,
    },
  ])
  expect(outbound.system).toContain("Joined file")
})

test("attachment-only turns accept up to 4 MiB total with a bounded envelope and chunked writes", async () => {
  const { send, approve, state, requests } = setup()
  const max = joined(
    "max.bin",
    Buffer.alloc(4194304, 255),
    "application/octet-stream",
  )
  const { descriptor } = max
  for (const patch of [
    { filename: "../file" },
    { filename: ".secret" },
    { filename: "a\nb" },
    { mime: "text/plain;foo" },
    { sha256: "bad" },
    { size: 0 },
    { size: 0.5 },
    { size: 4194305 },
  ])
    expect(() =>
      approve({ ...model, attachments: [{ ...descriptor, ...patch }] }),
    ).toThrow()
  expect(() =>
    approve({ ...model, attachments: [descriptor, descriptor] }),
  ).toThrow()
  expect(() =>
    approve({
      ...model,
      attachments: Array(6).fill({ ...descriptor, size: 1 }),
    }),
  ).toThrow()
  approve({ ...model, text: "", attachments: [descriptor] })
  expect(
    (await send({ parts: [max.file], extra: "a".repeat(32768) })).status,
  ).toBe(413)
  expect((await send({ parts: [max.file] })).status).toBe(204)
  expect(state.uploads).toHaveLength(66)
  expect(state.uploads.every((chunk) => chunk.length <= 65536)).toBe(true)
  expect(
    JSON.parse(requests[2].split("\r\n\r\n")[1]).parts[0].text,
  ).toStartWith("Joined file: ")
  expect(requests[2].length).toBeLessThan(2048)
})

test("busy preflight, withdrawal during upload and uncertain acknowledgements never send the prompt", async () => {
  const { descriptor, file } = joined("demo.txt", Buffer.alloc(70000))
  const body = { parts: [file, part] }
  for (const outcome of ["busy", "revoked", "lost", "extra", "stale"]) {
    const { send, approve, requests, state } = setup()
    const revoke = approve({ ...model, attachments: [descriptor] })
    if (outcome === "busy") state.status = { ses_demo: { type: "busy" } }
    if (outcome === "revoked")
      state.onUpload = () => {
        if (state.uploads.length === 2) revoke?.()
      }
    if (outcome === "stale")
      state.onUpload = () => {
        if (state.uploads.length === 4) state.generation = "new"
      }
    if (outcome === "lost") state.uploadAck = ""
    if (outcome === "extra") state.uploadAck = "OK\nextra"
    expect((await send(body)).status).toBe(outcome === "busy" ? 409 : 502)
    expect(state.uploads).toHaveLength(
      outcome === "busy" ? 0 : outcome === "revoked" ? 2 : 4,
    )
    if (outcome !== "busy") expect((await send(body)).status).toBe(403)
    expect(requests).toHaveLength(2)
  }
})

test("inline image and PDF bytes stay within the assigned event envelope", async () => {
  const { approve, send, requests } = setup()
  const pdf = joined("large.pdf", Buffer.alloc(640 * 1024), "application/pdf")
  const extra = joined("extra.png", Buffer.from("x"), "image/png")
  expect(() =>
    approve({ ...model, attachments: [pdf.descriptor, extra.descriptor] }),
  ).toThrow()
  approve({ ...model, attachments: [pdf.descriptor] })
  expect((await send({ parts: [pdf.file, part] })).status).toBe(204)
  expect(Buffer.byteLength(requests[2])).toBeLessThan(1024 * 1024)
  expect(JSON.parse(requests[2].split("\r\n\r\n")[1]).parts[0]).toEqual(
    pdf.file,
  )
})
