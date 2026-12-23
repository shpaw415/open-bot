import { expect } from "bun:test"
import type { Db } from "@open-bot/db"
import { sha256 } from "../passwords"
import { createServer } from "../server"
import type { desktopCoordinator } from "./coordinator"
import { desktopHistory } from "./history"

export function account(db: Db, id: string, token = id) {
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
    expiresAt: Date.now() + 60000,
  }
  db.createSession(session)
  return {
    kind: "events" as const,
    userId: id,
    sessionTokenHash: session.tokenHash,
    sessionExpiresAt: session.expiresAt,
  }
}

export function personalMemory(db: Db, userId = "alice") {
  db.ensureDesktop({
    userId,
    llmToken: `llm-${userId}`,
    opencodePassword: "chat-only",
    vikingKey: "fixture-root",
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
) {
  const login = account(db, "alice", "pilot")
  personalMemory(db)
  let selected = true
  const historyPilot = desktopHistory(
    db,
    coordinator,
    () => (selected ? "wake1" : null),
    { prompts: true, memory: true },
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
    historyPilot.approvePrompt?.({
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
        body: JSON.stringify({ model, parts: [{ type: "text", text }] }),
      })
    const accepted = await send()
    expect(accepted.status).toBe(204)
    expect(accepted.headers.get("set-cookie")).toBeNull()
    expect((await send()).status).toBe(403)
    const latest = await (
      await fetch(`${messages}?limit=1`, { headers })
    ).json()
    expect(latest.messages[0].parts).toEqual([{ type: "text", text }])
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
  } finally {
    hub.forget("alice")
    await server.stop(true)
  }
}
