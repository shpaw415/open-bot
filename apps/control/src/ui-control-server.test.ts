import { afterEach, describe, expect, test } from "bun:test"
import type { Db, User } from "@open-bot/db"
import { createServer } from "./server"
import { resetUiControlRateLimits } from "./ui-control"
import { UiControlHub } from "./ui-control-hub"
import { classifyVoiceConfirmation } from "./ui-control-voice"

const WS = WebSocket as unknown as {
  new (url: string, opts?: { headers?: Record<string, string> }): WebSocket
}

function makeFixture(overrides: {
  mustChangePassword?: boolean
  system1?: Record<string, string> | null
} = {}) {
  const user: User = {
    id: "u1",
    email: "u1@example.com",
    role: "admin",
    disabled: false,
    mustChangePassword: overrides.mustChangePassword ?? false,
  } as unknown as User

  let activeSession: { id: string; userId: string; expiresAt: number } | null = {
    id: "sess-1",
    userId: user.id,
    expiresAt: Date.now() + 60_000,
  }

  const db = {
    userIdByLlmToken: (token: string) => (token === "agent-tok" ? user.id : null),
    userById: (id: string) => (id === user.id ? user : null),
    sessionByHash: () => activeSession,
    dashboardSessionActive: (id: string, _hash: string, now: number) =>
      activeSession?.userId === id && activeSession.expiresAt > now &&
      !user.disabled && !user.mustChangePassword,
    deleteSession: (id: string) => {
      if (activeSession?.id === id) activeSession = null
    },
    getSetting: () => null,
    sandboxThread: () => null,
    cronJobs: () => [],
    getSystem1: () => overrides.system1 ?? null,
    getUserKey: () => null,
    listUserKeys: () => [],
  } as unknown as Db

  const hub = {
    attach() { return true },
    detach() {},
    emit() {},
  } as never

  const uiControl = new UiControlHub()
  const server = createServer(db, {} as never, "127.0.0.1", hub, {
    port: 0,
    idleTimeout: 2,
    uiControl,
    uiControlSessionLookup: async (_userId, sessionId) => {
      if (sessionId === "ses_cron_1") {
        return { id: sessionId, title: "cron-run: nightly", running: true }
      }
      if (sessionId === "ses_worker_1") {
        return { id: sessionId, title: "worker: bg", running: true }
      }
      if (sessionId === "ses_active_1") {
        return { id: sessionId, title: "Weekly Digest", running: true }
      }
      return null
    },
  })

  return {
    user,
    db,
    server,
    uiControl,
    base: `http://127.0.0.1:${server.port}`,
    wsUrl: `ws://127.0.0.1:${server.port}/api/events`,
  }
}

async function openSocket(
  wsUrl: string,
  origin: string,
  cookie = "ob_session=test-sess",
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WS(wsUrl, {
      headers: { origin, cookie },
    })
    ws.addEventListener("open", () => resolve(ws), { once: true })
    ws.addEventListener("error", () => reject(new Error("ws_error")), { once: true })
    ws.addEventListener("close", (e) => reject(new Error(`ws_closed_${e.code}`)), { once: true })
  })
}

async function nextMessage(ws: WebSocket, predicate?: (msg: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws_timeout")), 3_000)
    const handler = (ev: MessageEvent) => {
      const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>
      if (!predicate || predicate(parsed)) {
        clearTimeout(timer)
        ws.removeEventListener("message", handler)
        resolve(parsed)
      }
    }
    ws.addEventListener("message", handler)
  })
}

afterEach(() => {
  resetUiControlRateLimits()
})

describe("UI Control control-plane & real WS listener", () => {
  test("rejects CSWSH Origin mismatch and mustChangePassword on /api/events", async () => {
    const fx = makeFixture()
    try {
      await expect(
        openSocket(fx.wsUrl, "https://evil.example"),
      ).rejects.toThrow()
    } finally {
      fx.server.stop(true)
    }

    const fxPw = makeFixture({ mustChangePassword: true })
    try {
      await expect(openSocket(fxPw.wsUrl, fxPw.base)).rejects.toThrow()
    } finally {
      fxPw.server.stop(true)
    }
  })

  test("gates tab registration on ui.hello v1, reassigns duplicate tabInstanceId, and revokes on logout", async () => {
    const fx = makeFixture()
    try {
      const ws1 = await openSocket(fx.wsUrl, fx.base)
      // Connected WS before ui.hello -> no_compatible_tab
      const beforeTabs = await (
        await fetch(`${fx.base}/api/ui-control/tabs`, {
          headers: { authorization: "Bearer agent-tok" },
        })
      ).json()
      expect(beforeTabs.tabs).toEqual([])
      expect(beforeTabs.code).toBe("no_compatible_tab")

      const instanceId = `ob-tab:${crypto.randomUUID()}`
      const welcome1P = nextMessage(ws1, (m) => m.type === "ui.welcome")
      ws1.send(
        JSON.stringify({
          type: "ui.hello",
          properties: {
            v: 1,
            tabInstanceId: instanceId,
            primaryRoute: "/automations",
            secondaryRoute: null,
            focusedPane: 1,
            title: "Automations",
            focused: true,
            visible: true,
          },
        }),
      )
      const welcome1 = await welcome1P
      const tab1 = (welcome1.properties as { tabId: string; reassignTabInstanceId?: string }).tabId
      expect(tab1).toMatch(/^tab_/)
      expect((welcome1.properties as { reassignTabInstanceId?: string }).reassignTabInstanceId).toBeUndefined()

      // Duplicate tab presenting same tabInstanceId gets reassigned
      const ws2 = await openSocket(fx.wsUrl, fx.base)
      const welcome2P = nextMessage(ws2, (m) => m.type === "ui.welcome")
      ws2.send(
        JSON.stringify({
          type: "ui.hello",
          properties: {
            v: 1,
            tabInstanceId: instanceId,
            primaryRoute: "/chat",
            focused: false,
            visible: true,
          },
        }),
      )
      const welcome2 = await welcome2P
      expect((welcome2.properties as { reassignTabInstanceId?: string }).reassignTabInstanceId).toMatch(/^ob-tab:/)

      // Logout tears down sockets bound to that session
      const closed1 = new Promise<number>((res) =>
        ws1.addEventListener("close", (e) => res(e.code), { once: true }),
      )
      const logoutRes = await fetch(`${fx.base}/api/auth/logout`, {
        method: "POST",
        headers: { cookie: "ob_session=test-sess", origin: fx.base },
      })
      expect(logoutRes.status).toBe(200)
      expect(await closed1).toBe(1008)
      ws2.close()
    } finally {
      fx.server.stop(true)
    }
  })

  test("enforces required --session, cron_forbidden, default-deny routes, redaction, and reload correlation", async () => {
    const fx = makeFixture()
    try {
      const ws = await openSocket(fx.wsUrl, fx.base)
      const inst = `ob-tab:${crypto.randomUUID()}`
      const wP = nextMessage(ws, (m) => m.type === "ui.welcome")
      ws.send(
        JSON.stringify({
          type: "ui.hello",
          properties: {
            v: 1,
            tabInstanceId: inst,
            primaryRoute: "/automations",
            secondaryRoute: "/config/account",
            focusedPane: 1,
            title: "Automations",
            focused: true,
            visible: true,
          },
        }),
      )
      await wP

      // Missing --session on mutation AND on read -> 400
      const noSes = await fetch(`${fx.base}/api/ui-control/navigate`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ path: "/chat" }),
      })
      expect(noSes.status).toBe(400)

      const noSesRead = await fetch(`${fx.base}/api/ui-control/read`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ pane: "primary" }),
      })
      expect(noSesRead.status).toBe(400)

      // Cron session -> 403 cron_forbidden
      const cronRes = await fetch(`${fx.base}/api/ui-control/navigate`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ session: "ses_cron_1", path: "/chat" }),
      })
      expect(cronRes.status).toBe(403)
      expect((await cronRes.json()).code).toBe("cron_forbidden")

      // Blocked route, dot-segment, backslash, setup=1 & ?split= bypass -> refused server-side
      for (const bad of [
        "/config/account",
        "/config/keys",
        "/admin",
        "/providers",
        "/?setup=1",
        "/chat/../admin",
        "/chat/%2e%2e/admin",
        "/\\admin",
        "/chat?split=%2Fconfig%2Fkeys",
        "/chat?%73plit=%2Fadmin",
      ]) {
        const res = await fetch(`${fx.base}/api/ui-control/navigate`, {
          method: "POST",
          headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
          body: JSON.stringify({ session: "ses_active_1", path: bad }),
        })
        expect(res.status === 400 || res.status === 403).toBe(true)
      }

      // Blocked secondary pane read -> 403 blocked_route with empty elements/text
      const secRead = await fetch(`${fx.base}/api/ui-control/read`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ session: "ses_active_1", pane: "secondary" }),
      })
      expect(secRead.status).toBe(403)
      expect((await secRead.json()).elements).toEqual([])

      // Valid read on primary pane: verify server redacts secrets in reply
      const cmdP = nextMessage(ws, (m) => m.type === "ui.cmd")
      const readP = fetch(`${fx.base}/api/ui-control/read`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ session: "ses_active_1", pane: "primary" }),
      })
      const cmd = await cmdP
      const props = cmd.properties as { requestId: string; actor: { label: string } }
      expect(props.actor.label).toContain("Weekly Digest")
      ws.send(
        JSON.stringify({
          type: "ui.reply",
          properties: {
            requestId: props.requestId,
            receipt: {
              url: "https://bot.example/automations?secret=xyz",
              title: "Automations",
              text: "Token sk-proj_1234567890abcdef",
              elements: [],
            },
          },
        }),
      )
      const readBody = await (await readP).json()
      expect(readBody.url).toBe("https://bot.example/automations")
      expect(readBody.text).not.toContain("sk-proj_1234567890abcdef")

      // Deeply nested secret beyond depth 8 is truncated, never returned raw
      let deep: Record<string, unknown> = { leak: "sk-proj_deepsecret9999999" }
      for (let i = 0; i < 10; i += 1) deep = { nested: deep }
      const deepCmdP = nextMessage(ws, (m) => m.type === "ui.cmd")
      const deepReadP = fetch(`${fx.base}/api/ui-control/read`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ session: "ses_active_1", pane: "primary" }),
      })
      const deepCmd = await deepCmdP
      ws.send(
        JSON.stringify({
          type: "ui.reply",
          properties: {
            requestId: (deepCmd.properties as { requestId: string }).requestId,
            receipt: { elements: [], extra: deep },
          },
        }),
      )
      const deepText = await (await deepReadP).text()
      expect(deepText).not.toContain("sk-proj_deepsecret9999999")
      expect(deepText).toContain("[truncated]")

      // Mid-flight WS disconnect after ui.cmd dispatch MUST report dispatch: "unknown" (never not_sent)
      const discCmdP = nextMessage(ws, (m) => m.type === "ui.cmd")
      const discActP = fetch(`${fx.base}/api/ui-control/act`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({
          session: "ses_active_1",
          action: { kind: "click", targetId: "n1" },
        }),
      })
      await discCmdP
      ws.close()
      const discRes = await discActP
      expect(discRes.status).toBe(502)
      const discBody = await discRes.json()
      expect(discBody.dispatch).toBe("unknown")

      // Reconnect for reload correlation test
      const wsNext = await openSocket(fx.wsUrl, fx.base)
      const wNextP = nextMessage(wsNext, (m) => m.type === "ui.welcome")
      wsNext.send(
        JSON.stringify({
          type: "ui.hello",
          properties: {
            v: 1,
            tabInstanceId: inst,
            primaryRoute: "/automations",
            focused: true,
            visible: true,
          },
        }),
      )
      await wNextP

      // Reload correlation returns new tabId even if new tab says ui.hello BEFORE old socket closes!
      const reloadCmdP = nextMessage(wsNext, (m) => m.type === "ui.cmd")
      const reloadReqP = fetch(`${fx.base}/api/ui-control/history`, {
        method: "POST",
        headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
        body: JSON.stringify({ session: "ses_active_1", action: "reload" }),
      })
      const reloadCmd = await reloadCmdP
      wsNext.send(
        JSON.stringify({
          type: "ui.reply",
          properties: {
            requestId: (reloadCmd.properties as { requestId: string }).requestId,
            receipt: {
              navigation: { outcome: "reloading", dispatch: "acknowledged", documentChanged: false, nextAction: "wait" },
            },
          },
        }),
      )
      await Bun.sleep(20)
      const wsReloaded = await openSocket(fx.wsUrl, fx.base)
      const w2P = nextMessage(wsReloaded, (m) => m.type === "ui.welcome")
      wsReloaded.send(
        JSON.stringify({
          type: "ui.hello",
          properties: {
            v: 1,
            tabInstanceId: inst,
            primaryRoute: "/automations",
            focused: true,
            visible: true,
          },
        }),
      )
      const w2 = await w2P
      expect((w2.properties as { reassignTabInstanceId?: string }).reassignTabInstanceId).toBeUndefined()
      const reloadRes = await (await reloadReqP).json()
      expect(reloadRes.reloaded).toBe(true)
      expect(reloadRes.tabId).toBe((w2.properties as { tabId: string }).tabId)
      expect(reloadRes.navigation.outcome).toBe("ready")
      wsNext.close()
      wsReloaded.close()
    } finally {
      fx.server.stop(true)
    }
  })

  test("System 1 voice confirmation applies asymmetric thresholds and keeps destructive click-only", async () => {
    const fx = makeFixture({
      system1: {
        provider: "cloudflare-clef",
        endpoint: "https://clef.test/run",
        model: "clef-omni",
        apiKey: "tok",
        gatewayToken: "",
      },
    })
    try {
      const mockFetch = (decision: string, confidence: number): typeof fetch =>
        (async () =>
          Response.json({
            result: { answers: { decision: { value: decision, confidence } } },
          })) as unknown as typeof fetch

      // High-confidence APPROVE on reversible -> APPROVE
      const ok = await classifyVoiceConfirmation(
        fx.db,
        fx.user,
        { actionSummary: 'Click "Save" on /automations', risk: "reversible", transcript: "Oui vas-y" },
        mockFetch("APPROVE", 0.92),
      )
      expect(ok.decision).toBe("APPROVE")

      // Low-confidence APPROVE -> UNCLEAR
      const low = await classifyVoiceConfirmation(
        fx.db,
        fx.user,
        { actionSummary: 'Click "Save"', risk: "reversible", transcript: "uh maybe" },
        mockFetch("APPROVE", 0.65),
      )
      expect(low.decision).toBe("UNCLEAR")

      // Destructive without challenge stays click-only even at 0.99
      const dest = await classifyVoiceConfirmation(
        fx.db,
        fx.user,
        { actionSummary: 'Click "Delete"', risk: "destructive", transcript: "Yes delete it" },
        mockFetch("APPROVE", 0.99),
      )
      expect(dest.decision).toBe("UNCLEAR")
      expect(dest.reason).toBe("destructive_click_only")

      // Low-threshold DENY (0.50 >= 0.45) -> DENY immediately even on destructive!
      const deny = await classifyVoiceConfirmation(
        fx.db,
        fx.user,
        { actionSummary: 'Click "Delete"', risk: "destructive", transcript: "attends non" },
        mockFetch("DENY", 0.5),
      )
      expect(deny.decision).toBe("DENY")

      // Unscored plain-string "APPROVE" MUST fail closed to UNCLEAR (no fabricated 0.9 confidence)
      const unscoredApprove = await classifyVoiceConfirmation(
        fx.db,
        fx.user,
        { actionSummary: 'Click "Save"', risk: "reversible", transcript: "yes" },
        (async () => Response.json({ result: { answers: { decision: "APPROVE" } } })) as unknown as typeof fetch,
      )
      expect(unscoredApprove.decision).toBe("UNCLEAR")

      // Invalid audio MIME on /api/ui-control/voice-confirm -> 400
      const badAudio = await fetch(`${fx.base}/api/ui-control/voice-confirm`, {
        method: "POST",
        headers: {
          cookie: "ob_session=test-sess",
          origin: fx.base,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          actionSummary: "Click",
          risk: "reversible",
          audio: { content_type: "text/html", base64: "AAAA" },
        }),
      })
      expect(badAudio.status).toBe(400)
    } finally {
      fx.server.stop(true)
    }
  })
})
