import { afterAll, describe, expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { sha256 } from "./passwords"
import {
  resetPageEmbedStateForTest,
  revokeUserPluginPageAccess,
  setDesktopPhaseResolverForTest,
  touchPageFrameToken,
} from "./plugin-pages"
import { createServer } from "./server"

const user = { id: "user-1", disabled: false, mustChangePassword: false }
const session = { userId: "user-1", expiresAt: Date.now() + 60_000 }
const plugin = {
  pluginId: "stock-pro",
  enabled: true,
  manifest: { dashboard: { pages: {} } },
}

const db = {
  sessionByHash: (hash: string) => (hash === sha256("tok") ? session : null),
  userById: (id: string) => (id === "user-1" ? user : null),
  installedPlugin: (userId: string, pluginId: string) =>
    userId === "user-1" && pluginId === "stock-pro" ? plugin : null,
  getSetting: () => null,
} as unknown as Db

process.env.PORT = "0"
const server = createServer(db, {} as never, "127.0.0.1", {
  emit() {},
} as never)

afterAll(() => {
  setDesktopPhaseResolverForTest(null)
  server.stop(true)
})

const sameOriginHeaders = () => ({
  "content-type": "application/json",
  cookie: "ob_session=tok",
  origin: `http://127.0.0.1:${server.port}`,
})

describe("POST /api/pages/frame dispatch", () => {
  test("passive mode is bound to the grant and malformed flags never mint", async () => {
    const mint = (passive: unknown) => fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: sameOriginHeaders(),
      body: JSON.stringify({ pluginId: "stock-pro", passive }),
    })
    expect((await mint("true")).status).toBe(400)
    const body = await (await mint(true)).json() as { frameUrl: string; passive: boolean }
    expect(body.passive).toBe(true)
    expect(touchPageFrameToken(body.frameUrl.split("/")[4] ?? "")?.passive).toBe(true)
  })

  test("enforces CSRF, auth restrictions, mutual-exclusion, and hostSurface passive wake rules", async () => {
    // Missing Origin / Sec-Fetch-Site rejected by CSRF check
    const noOrigin = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "ob_session=tok" },
      body: JSON.stringify({ pluginId: "stock-pro" }),
    })
    expect(noOrigin.status).toBe(403)

    // Cross-origin rejected
    const crossOrigin = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "ob_session=tok",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ pluginId: "stock-pro" }),
    })
    expect(crossOrigin.status).toBe(403)

    // Authorization header rejected
    const withAuth = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: { ...sameOriginHeaders(), authorization: "Bearer agent-tok" },
      body: JSON.stringify({ pluginId: "stock-pro" }),
    })
    expect(withAuth.status).toBe(403)

    // Invalid enums and mutual exclusions rejected before desktop/embed dispatch
    for (const bad of [
      { pluginId: "stock-pro", hostSurface: "bogus" },
      { pluginId: "stock-pro", frameSurface: "bogus" },
      { pluginId: "stock-pro", hostSurface: "embed", frameSurface: "modal" },
      { pluginId: "stock-pro", hostSurface: "dashboard-modal", embedSlot: "home" },
      { pluginId: "stock-pro", hostSurface: "embed", embedSlot: "invalid" },
      { pluginId: "stock-pro", hostSurface: "embed", desktop: { version: 1 } },
      { pluginId: "stock-pro", hostSurface: "embed", embed: true },
    ]) {
      const res = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
        method: "POST",
        headers: sameOriginHeaders(),
        body: JSON.stringify(bad),
      })
      expect(res.status).toBe(400)
    }

    // hostSurface: "embed" returns 503 desktop_asleep when desktop is not running
    setDesktopPhaseResolverForTest(() => "stopped")
    const asleep = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: sameOriginHeaders(),
      body: JSON.stringify({
        pluginId: "stock-pro",
        hostSurface: "embed",
        embedSlot: "home",
        path: "/view?obthread=ses_leak&x=1",
      }),
    })
    expect(asleep.status).toBe(503)
    expect(await asleep.json()).toMatchObject({ error: "desktop_asleep" })

    // When desktop is running, hostSurface: "embed" mints an opaque passive grant and strips RESERVED_OB_PARAMS
    setDesktopPhaseResolverForTest(() => "running")
    const awake = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: sameOriginHeaders(),
      body: JSON.stringify({
        pluginId: "stock-pro",
        hostSurface: "embed",
        embedSlot: "home",
        passive: false,
        path: "/view?obthread=ses_leak&obsurface=tab&x=1",
      }),
    })
    expect(awake.status).toBe(200)
    const awakeBody = (await awake.json()) as {
      frameUrl: string
      passive: boolean
      isolated: boolean
    }
    expect(awakeBody.passive).toBe(true)
    expect(awakeBody.isolated).toBe(false)
    expect(awakeBody.frameUrl).not.toContain("obthread")
    expect(awakeBody.frameUrl).not.toContain("obsurface")
    expect(awakeBody.frameUrl).toContain("x=1")
    const embedToken = awakeBody.frameUrl.split("/")[4] ?? ""
    const grant = touchPageFrameToken(embedToken)
    expect(grant?.hostSurface).toBe("embed")
    expect(grant?.embedSlot).toBe("home")
    expect(grant?.passive).toBe(true)

    // Revocation invalidates hostSurface grants immediately
    revokeUserPluginPageAccess("user-1")
    expect(touchPageFrameToken(embedToken)).toBeNull()
    setDesktopPhaseResolverForTest(null)
  })

  test("mints an app-tab frame token instead of falling into the page proxy", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
      method: "POST",
      headers: sameOriginHeaders(),
      body: JSON.stringify({ pluginId: "stock-pro" }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { frameUrl: string }
    expect(body.frameUrl).toMatch(/^\/api\/pages\/_frame\/[A-Za-z0-9_-]{43,}\//)
  })

  test("mints and redeems single-use iframe embed tickets with params and Sec-Fetch-Dest guard", async () => {
    const mint = (payload: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
        method: "POST",
        headers: sameOriginHeaders(),
        body: JSON.stringify({ pluginId: "stock-pro", ...payload }),
      })

    // Rejects invalid embed flags, passive+embed, and invalid/oversized params
    expect((await mint({ embed: "yes" })).status).toBe(400)
    expect((await mint({ embed: true, passive: true })).status).toBe(400)
    expect((await mint({ embed: true, params: ["not-an-object"] })).status).toBe(400)
    expect((await mint({ embed: true, params: { big: "x".repeat(5000) } })).status).toBe(400)

    // Valid embed mint returns a one-time /api/pages/_embed/<ticket> URL
    const mintedRes = await mint({
      embed: true,
      path: "/viewer",
      params: { file: "/home/agent/workspace/report.pdf", page: 3 },
      theme: "dark",
    })
    expect(mintedRes.status).toBe(200)
    const minted = (await mintedRes.json()) as {
      embedUrl: string
      expiresAt: number
    }
    expect(minted.embedUrl).toMatch(/^\/api\/pages\/_embed\/[A-Za-z0-9_-]{43,}$/)

    // Direct fetch() without Sec-Fetch-Dest: iframe is forbidden (no CORS headers, ticket preserved)
    const blocked = await fetch(`http://127.0.0.1:${server.port}${minted.embedUrl}`, {
      redirect: "manual",
      headers: { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" },
    })
    expect(blocked.status).toBe(403)
    expect(blocked.headers.get("access-control-allow-origin")).toBeNull()

    // Non-GET is rejected
    const postBlocked = await fetch(
      `http://127.0.0.1:${server.port}${minted.embedUrl}`,
      {
        method: "POST",
        redirect: "manual",
        headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
      },
    )
    expect(postBlocked.status).toBe(405)

    // Genuine iframe navigation redeems the ticket into a 302 frame URL with params + embedded grant
    const redeemed = await fetch(
      `http://127.0.0.1:${server.port}${minted.embedUrl}`,
      {
        redirect: "manual",
        headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
      },
    )
    expect(redeemed.status).toBe(302)
    expect(redeemed.headers.get("access-control-allow-origin")).toBeNull()
    expect(redeemed.headers.get("cache-control")).toBe("no-store")
    const loc = redeemed.headers.get("location") ?? ""
    const locUrl = new URL(loc, "http://frame.local")
    expect(locUrl.pathname).toMatch(/^\/api\/pages\/_frame\/[A-Za-z0-9_-]{43,}\/viewer$/)
    expect(locUrl.searchParams.get("obplugin")).toBe("stock-pro")
    expect(locUrl.searchParams.get("obembed")).toBe("1")
    expect(locUrl.searchParams.get("obtheme")).toBe("dark")
    expect(JSON.parse(locUrl.searchParams.get("obparams") ?? "null")).toEqual({
      file: "/home/agent/workspace/report.pdf",
      page: 3,
    })
    const grantToken = locUrl.pathname.split("/")[4] ?? ""
    expect(touchPageFrameToken(grantToken)?.embedded).toBe(true)

    // Replay of the single-use ticket fails with 401
    const replay = await fetch(
      `http://127.0.0.1:${server.port}${minted.embedUrl}`,
      {
        redirect: "manual",
        headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
      },
    )
    expect(replay.status).toBe(401)

    // Revoking user access invalidates unredeemed embed tickets
    const secondRes = await mint({ embed: true, path: "/viewer" })
    const second = (await secondRes.json()) as { embedUrl: string }
    revokeUserPluginPageAccess("user-1")
    const afterRevoke = await fetch(
      `http://127.0.0.1:${server.port}${second.embedUrl}`,
      {
        redirect: "manual",
        headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" },
      },
    )
    expect(afterRevoke.status).toBe(401)
    expect(afterRevoke.headers.get("content-security-policy")).toContain(
      "sandbox allow-scripts allow-forms allow-popups",
    )

    // Exceeding per-user embed rate limit returns 429 rate_limited
    resetPageEmbedStateForTest()
    for (let i = 0; i < 60; i++) {
      const ok = await mint({ embed: true, path: `/r/${i}` })
      expect(ok.status).toBe(200)
    }
    const limited = await mint({ embed: true, path: "/r/60" })
    expect(limited.status).toBe(429)
    expect(await limited.json()).toMatchObject({ code: "rate_limited" })
    resetPageEmbedStateForTest()
  })

  test("POST /api/pages/frame accepts hostSurface: embed with embedSlot: modal-embed under unconditional opaque isolation", async () => {
    setDesktopPhaseResolverForTest(() => "running")
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/api/pages/frame`, {
        method: "POST",
        headers: sameOriginHeaders(),
        body: JSON.stringify({
          pluginId: "stock-pro",
          path: "/board?view=1&obthread=evil",
          hostSurface: "embed",
          embedSlot: "modal-embed",
          passive: true,
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        frameUrl: string
        isolated?: boolean
      }
      expect(body.isolated).toBe(false)
      expect(body.frameUrl).toContain("view=1")
      expect(body.frameUrl).not.toContain("obthread")
      const token =
        new URL(body.frameUrl, "http://127.0.0.1").pathname.split("/")[4] ?? ""
      const grant = touchPageFrameToken(token)
      expect(grant?.hostSurface).toBe("embed")
      expect(grant?.embedSlot).toBe("modal-embed")
    } finally {
      setDesktopPhaseResolverForTest(null)
    }
  })
})
