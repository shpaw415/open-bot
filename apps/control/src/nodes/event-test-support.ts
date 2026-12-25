import { expect } from "bun:test"
import type { Db } from "@open-bot/db"
import { sha256 } from "../passwords"
import { createServer } from "../server"
import type { desktopCoordinator } from "./coordinator"
import { desktopHistory } from "./history"
import { installPage, pageBody } from "./page-test-support"

export function account(db: Db, id: string, token = id, lifetimeMs = 60_000) {
  if (!db.userById(id))
    db.createUser({
      id,
      email: `${id}@example.com`,
      passwordHash: "unused",
      createdAt: 1,
      mustChangePassword: false,
      role: "user",
      disabled: false,
      marketplaceApiKey: null,
    })
  const session = {
    id: token,
    userId: id,
    tokenHash: sha256(token),
    expiresAt: Date.now() + lifetimeMs,
  }
  db.createSession(session)
  return {
    kind: "events" as const,
    userId: id,
    sessionTokenHash: session.tokenHash,
    sessionExpiresAt: session.expiresAt,
  }
}

export function personalMemory(
  db: Db,
  userId = "alice",
  vikingKey = "fixture-root",
  opencodePassword = "chat-only",
) {
  db.ensureDesktop({
    userId,
    llmToken: `llm-${userId}`,
    opencodePassword,
    vikingKey,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  })
  db.setUserVikingProvider(userId, {
    baseURL: "",
    apiKey: "",
    embedProvider: "local",
    embedAccountId: "",
    embedModel: "fixture",
    embedDimension: 1024,
    vlmModel: "test",
    vlmSource: "opencode",
    vlmProvider: "test",
  })
}

export async function verifyDashboardEvents(
  db: Db,
  coordinator: ReturnType<typeof desktopCoordinator>,
  raceRecovery: () => Promise<void>,
  assets = new Map([["vnc.html", Buffer.from("viewer")]]),
) {
  const login = account(db, "alice", "pilot")
  personalMemory(db)
  let selected = true
  const report = "Rapport 🌍".repeat(8000)
  const root = "/home/agent/workspace/exports/"
  const paths = [
    "reports/résumé.txt",
    "link.txt",
    "linked/outside.txt",
    "hard.txt",
    "pipe.txt",
  ]
  const digest = sha256(report)
  const historyPilot = desktopHistory(
    db,
    coordinator,
    () => (selected ? "wake1" : null),
    {
      files: ({ owner, generation, tokenHash, revision, path, kind }) =>
        owner === "alice" &&
        generation === "wake1" &&
        tokenHash === login.sessionTokenHash &&
        revision === 0 &&
        kind === "file" &&
        paths.some((name) => root + name === path)
          ? digest
          : null,
      power: ({ owner, generation, tokenHash, action, revision }) =>
        owner === "alice" &&
        generation === "wake1" &&
        tokenHash === login.sessionTokenHash &&
        (action === "sleep" ? revision === 0 : revision === 1),
      wake: ({ owner, generation, tokenHash }) =>
        owner === "alice" &&
        generation === "wake1" &&
        tokenHash === login.sessionTokenHash,
      prompts: true,
      previews: true,
      pages: true,
      memory: true,
      viewer: assets,
    },
  )
  const { hub } = historyPilot
  const server = createServer(db, {} as never, "127.0.0.1", hub, {
    port: 0,
    historyPilot,
  })
  const WS = WebSocket as unknown as {
    new (url: string, opts: { headers: Record<string, string> }): WebSocket
  }
  const origin = `http://127.0.0.1:${server.port}`
  const session = `${origin}/api/opencode/session`
  const headers = {
    origin,
    cookie: "ob_session=pilot",
    "content-type": "application/json",
  }
  const messages = `${session}/ses_demo/message`
  const sync = (body: unknown) =>
    fetch(`${messages}/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    })
  try {
    const desktop = `${origin}/api/desktop`
    const phase = async () =>
      (await (await fetch(desktop, { headers })).json()).phase
    expect(await phase()).toBe("sleeping")
    const start = await fetch(`${desktop}/start`, { method: "POST", headers })
    expect(await start.json()).toEqual({ phase: "starting" })
    expect(await phase()).toBe("starting")
    await raceRecovery()
    expect(await phase()).toBe("running")
    const html = `<!doctype html><p>${"Test 🌍".repeat(12000)}</p>`
    historyPilot.preview?.approve({
      owner: "alice",
      generation: "wake1",
      tokenHash: login.sessionTokenHash,
      thread: "ses_demo",
      sha256: sha256(html),
    })
    const minted = await fetch(`${origin}/api/preview/frame`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "ses_demo" }),
    })
    expect(minted.status).toBe(200)
    const { frameUrl } = await minted.json()
    const readFrame = () => fetch(origin + frameUrl, { headers })
    const documentResponse = await readFrame()
    expect(documentResponse.headers.get("set-cookie")).toBeNull()
    expect(await documentResponse.text()).toBe(html)
    const pageHtml = `<!doctype html><p>${"Plugin 🌍".repeat(12000)}</p>`
    const installation = installPage(db)
    historyPilot.pages?.approve({
      ...installation,
      owner: "alice",
      tokenHash: login.sessionTokenHash,
      generation: "wake1",
      sha256: sha256(pageHtml),
    })
    const pageMint = await fetch(`${origin}/api/pages/frame`, {
      method: "POST",
      headers,
      body: JSON.stringify(pageBody(installation)),
    })
    expect(pageMint.status).toBe(200)
    const pageUrl = (await pageMint.json()).frameUrl
    const readPage = () => fetch(origin + pageUrl, { headers })
    const reportFrame = await readPage()
    expect(reportFrame.headers.get("set-cookie")).toBeNull()
    expect(await reportFrame.text()).toBe(pageHtml)
    expect((await readFrame()).status).toBe(200)
    const download = (name: string) =>
      fetch(
        `${origin}/api/workspace/file?path=${encodeURIComponent(root + name)}`,
        { headers },
      )
    const file = await download(paths[0])
    expect(file.status).toBe(200)
    expect(await file.text()).toBe(report)
    for (const name of paths.slice(1))
      expect((await download(name)).status).toBe(502)
    const health = await fetch(`${origin}/api/viking/health`, { headers })
    expect(await health.json()).toMatchObject({
      status: "up",
      semantic: { state: "ok" },
    })
    const recall = await fetch(`${origin}/api/companion/context`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "memory_recall",
        args: { query: "salut 🌍" },
      }),
    })
    expect(recall.headers.get("set-cookie")).toBeNull()
    expect(await recall.json()).toEqual({
      ok: true,
      memories: [
        { uri: "viking://user/agent/memories/greeting.md", text: "Bonjour 🌍" },
      ],
    })
    const list = await fetch(`${session}?passive=1`, { headers })
    expect(list.headers.get("set-cookie")).toBeNull()
    expect(list.headers.get("cache-control")).toBe("no-store")
    expect(await list.json()).toEqual([
      { id: "ses_demo", title: "Remote history" },
    ])
    expect(
      await (await fetch(`${session}/status`, { headers })).json(),
    ).toEqual({ ses_demo: { type: "idle" } })
    const page = await (await fetch(`${messages}?limit=1`, { headers })).json()
    expect(page).toMatchObject({ total: 2, hasMore: true, nextBefore: "m2" })
    expect(page.messages[0].parts[0].state.output).toContain("truncated")
    const cold = await (await sync({ known: [] })).json()
    expect(cold.order).toEqual([
      ["m1", true],
      ["m2", false],
    ])
    expect(await (await sync({ digest: cold.digest })).json()).toMatchObject({
      unchanged: true,
    })
    const text = "Bonjour 🌍"
    const model = { providerID: "fixture", modelID: "chat" }
    const document = "test upload 🌍\n".repeat(6000)
    const attachment = { filename: "notes.txt", mime: "text/plain" }
    historyPilot.approvePrompt?.({
      attachments: [
        {
          ...attachment,
          size: Buffer.byteLength(document),
          sha256: sha256(document),
        },
      ],
      owner: "alice",
      generation: "wake1",
      thread: "ses_demo",
      tokenHash: login.sessionTokenHash,
      ...model,
      text,
    })
    const send = () =>
      fetch(`${session}/ses_demo/prompt_async`, {
        method: "POST",
        headers: { ...headers, "x-open-bot-queue-if-busy": "1" },
        body: JSON.stringify({
          model,
          parts: [
            {
              type: "file",
              ...attachment,
              url:
                "data:text/plain;base64," +
                Buffer.from(document).toString("base64"),
            },
            { type: "text", text },
          ],
        }),
      })
    const accepted = await send()
    expect(accepted.status).toBe(204)
    expect(accepted.headers.get("set-cookie")).toBeNull()
    expect((await send()).status).toBe(403)
    const latest = await (
      await fetch(`${messages}?limit=1`, { headers })
    ).json()
    expect(latest.messages[0].parts).toEqual([
      {
        type: "text",
        text: expect.stringMatching(
          /^Bonjour 🌍\n\nJoined file: \/home\/agent\/workspace\/uploads\/[a-f0-9]{16}-notes\.txt$/,
        ),
      },
    ])
    db.upsertThreadScreen({
      userId: "alice",
      sessionId: "ses_demo",
      display: 2,
      rfbPort: 5902,
      lastActiveAt: Date.now(),
    })
    const revoke = historyPilot.screen?.approve({
      owner: "alice",
      generation: "wake1",
      tokenHash: login.sessionTokenHash,
      thread: "ses_demo",
      display: 2,
      holdId: () => "first",
    })
    if (!revoke) throw Error("Missing screen pilot")
    const access = await fetch(`${origin}/api/desktop/screen`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "ses_demo" }),
    })
    expect(access.status).toBe(200)
    const { path } = await access.json()
    const params = new URLSearchParams({
      path,
      autoconnect: "1",
      resize: "scale",
      view_only: "0",
    })
    const frame = await fetch(`${origin}/desktop/view/vnc.html?${params}`, {
      headers,
    })
    expect(assets.get("vnc.html")).toEqual(
      Buffer.from(await frame.arrayBuffer()),
    )
    for (const file of ["app/ui.js", "core/rfb.js"]) {
      if (!assets.has(file)) continue
      const script = await fetch(
        `${origin}/desktop/view/${file}?v=android-keys-focus`,
        { headers },
      )
      expect(script.headers.get("content-type")).toBe("text/javascript")
      expect(assets.get(file)).toEqual(Buffer.from(await script.arrayBuffer()))
    }
    const viewer = new WS(`ws://127.0.0.1:${server.port}/${path}`, {
      headers: { origin, cookie: "ob_session=pilot" },
    })
    viewer.binaryType = "arraybuffer"
    try {
      const frames: Buffer[] = []
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("Screen timeout")), 8000)
        viewer.onmessage = (event) => {
          frames.push(Buffer.from(event.data))
          if (frames.length === 1) viewer.send(new Uint8Array([0, 255, 128]))
          else revoke()
        }
        viewer.onclose = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      expect(frames).toEqual([
        Buffer.from("RFB 003.008\n"),
        Buffer.from([0, 255, 128]),
      ])
    } finally {
      revoke()
      viewer.close()
      db.clearThreadScreen("alice", "ses_demo")
    }
    const ws = new WS(`ws://127.0.0.1:${server.port}/api/events`, {
      headers: { origin, cookie: "ob_session=pilot" },
    })
    const received: string[] = []
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error(`Event timeout: ${received.join(",")}`)),
          8000,
        )
        ws.onmessage = (event) => {
          const frame = JSON.parse(event.data)
          received.push(frame.type)
          if (
            frame.type === "file.edited" &&
            frame.properties.file === "remote"
          )
            selected = false
          if (!selected && frame.type === "opencode.down") {
            clearTimeout(timer)
            resolve()
          }
        }
        ws.onerror = () => {
          clearTimeout(timer)
          reject(Error("Dashboard connection failed"))
        }
      })
      expect(
        received
          .filter(
            (t) =>
              t === "opencode.up" ||
              t === "file.edited" ||
              t === "opencode.down",
          )
          .slice(-3),
      ).toEqual(["opencode.up", "file.edited", "opencode.down"])
    } finally {
      ws.close()
    }
    selected = true
    const sleep = await fetch(`${desktop}/stop`, { method: "POST", headers })
    expect(await sleep.json()).toEqual({ phase: "sleeping" })
    expect(await phase()).toBe("sleeping")
    expect((await fetch(session, { headers })).status).toBe(503)
    const resume = await fetch(`${desktop}/start`, { method: "POST", headers })
    expect(await resume.json()).toEqual({ phase: "starting" })
    for (let i = 0; i < 200 && (await phase()) === "starting"; i++)
      await Bun.sleep(50)
    expect(await phase()).toBe("running")
    expect((await fetch(session, { headers })).status).toBe(200)
    expect((await download(paths[0])).status).toBe(403)
    expect((await readFrame()).status).toBe(401)
    expect((await readPage()).status).toBe(401)
  } finally {
    hub.forget("alice")
    await server.stop(true)
  }
}
