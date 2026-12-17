import { afterAll, describe, expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FRAME_STORAGE_SHIM } from "../apps/control/src/plugin-frame-proxy"
import {
  sanitizePreviewPath,
  startPreviewFrameSimulator,
} from "./preview-frame"

const cleanupServers: { stop: (closeActive?: boolean) => void }[] = []
const cleanupHandles: { stop: () => void }[] = []
const cleanupProcs: ReturnType<typeof Bun.spawn>[] = []
const cleanupDirs: string[] = []

afterAll(() => {
  for (const p of cleanupProcs) {
    try {
      p.kill("SIGKILL")
    } catch {}
  }
  for (const h of cleanupHandles) {
    try {
      h.stop()
    } catch {}
  }
  for (const s of cleanupServers) {
    try {
      s.stop(true)
    } catch {}
  }
  for (const d of cleanupDirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

describe("preview-frame framed E2E simulator", () => {
  test("sanitizePreviewPath rejects traversal, protocol-relative, and C0 control chars", () => {
    expect(sanitizePreviewPath("/")).toBe("/")
    expect(sanitizePreviewPath("about?x=1#top")).toBe("/about?x=1#top")
    expect(sanitizePreviewPath("//evil.com")).toBeNull()
    expect(sanitizePreviewPath("/%2e%2e/secret")).toBeNull()
    expect(sanitizePreviewPath("/%09/evil.com")).toBeNull()
    expect(sanitizePreviewPath("/bad\\path")).toBeNull()
  })

  test("enforces exact PreviewFrame sandbox, HTML/CSS rewrite, CORS, header stripping, WS, SSE, power modes, and diagnostics", async () => {
    let lastHeaders: Record<string, string> = {}
    let lastWsHeaders: Record<string, string> = {}
    const upstream = Bun.serve<{ auth?: Record<string, string> }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url)
        lastHeaders = Object.fromEntries(req.headers.entries())
        if (url.pathname === "/ws") {
          const auth: Record<string, string> = {}
          const pt = req.headers.get("x-open-bot-page-token")
          const ot = req.headers.get("x-open-bot-owner-token")
          if (pt) auth.page = pt
          if (ot) auth.owner = ot
          lastWsHeaders = auth
          if (server.upgrade(req, { data: { auth } })) return undefined
          return new Response("upgrade failed", { status: 400 })
        }
        if (url.pathname === "/") {
          return new Response(
            '<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><script src="/app.js"></script><h1>Quick Tool</h1></body></html>',
            {
              headers: {
                "content-type": "text/html",
                "x-frame-options": "DENY",
                "x-open-bot-frame": "spoof",
                "x-open-bot-preview-state": "asleep",
              },
            },
          )
        }
        if (url.pathname === "/app.css") {
          return new Response(
            '@import "/tokens.css"; body { background: url(/bg.png); }',
            { headers: { "content-type": "text/css" } },
          )
        }
        if (url.pathname === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: "/escaped-target" },
          })
        }
        if (url.pathname === "/sse") {
          const enc = new TextEncoder()
          const stream = new ReadableStream<Uint8Array>({
            async start(ctrl) {
              ctrl.enqueue(enc.encode("data: first\n\n"))
              await Bun.sleep(160)
              ctrl.enqueue(enc.encode("data: second\n\n"))
              ctrl.close()
            },
          })
          return new Response(stream, {
            headers: { "content-type": "text/event-stream" },
          })
        }
        if (url.pathname === "/fail") {
          return new Response("boom", { status: 500 })
        }
        return Response.json({
          path: url.pathname,
          query: url.search,
          cookie: req.headers.get("cookie"),
          auth: req.headers.get("authorization"),
          pageToken: req.headers.get("x-open-bot-page-token"),
          ownerToken: req.headers.get("x-open-bot-owner-token"),
        })
      },
      websocket: {
        message(ws, msg) {
          ws.send(`echo:${String(msg)}`)
        },
      },
    })
    cleanupServers.push(upstream)

    const pageTok = "11111111-1111-4111-8111-111111111111"
    const ownerTok = "22222222-2222-4222-8222-222222222222"
    const sim = startPreviewFrameSimulator({
      upstreamPort: upstream.port!,
      session: "sess-quick",
      auth: { page: pageTok, owner: ownerTok },
      // Small header timeout to prove SSE stream outlives it once headers arrive.
      upstreamTimeoutMs: 120,
    })
    cleanupHandles.push(sim)

    // 1. Host shell enforces exact PreviewFrame sandbox + ?stage=1 chromeless mode.
    const shellRes = await fetch(sim.url)
    expect(shellRes.status).toBe(200)
    const shellHtml = await shellRes.text()
    expect(shellHtml).toContain(
      'sandbox="allow-scripts allow-forms allow-popups allow-modals"',
    )
    expect(shellHtml).not.toContain("allow-same-origin")
    expect(shellHtml).toContain('referrerpolicy="no-referrer"')
    expect(shellHtml).not.toContain("window.openbot")

    const stageRes = await fetch(sim.stageUrl)
    expect(await stageRes.text()).toContain('<body data-stage="1">')

    // 2. Host/Origin/Content-Type security gates.
    const badHost = await fetch(sim.url, { headers: { host: "evil.test:80" } })
    expect(badHost.status).toBe(403)
    const badOrigin = await fetch(sim.diagnosticsUrl, {
      headers: { origin: "https://evil.example" },
    })
    expect(badOrigin.status).toBe(403)
    const badCt = await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    })
    expect(badCt.status).toBe(415)
    const badCtrlPath = await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/%2e%2e/etc/passwd" }),
    })
    expect(badCtrlPath.status).toBe(400)

    // 3. Frame HTML & CSS rewrite match preview.ts (base tag, root-absolute rewrite, NO storageShim, stripped headers).
    const framePrefix = new URL(sim.frameUrl).pathname
    const docRes = await fetch(sim.frameUrl, {
      headers: {
        origin: "null",
        cookie: "session=secret",
        authorization: "Bearer leaked",
        "x-open-bot-page-token": "forged",
        "x-open-bot-owner-token": "forged",
      },
    })
    expect(docRes.status).toBe(200)
    expect(docRes.headers.get("access-control-allow-origin")).toBe("null")
    expect(docRes.headers.get("access-control-allow-credentials")).toBe("true")
    expect(docRes.headers.get("x-frame-options")).toBeNull()
    expect(docRes.headers.get("x-open-bot-frame")).toBeNull()
    expect(docRes.headers.get("x-open-bot-preview-state")).toBeNull()
    const docHtml = await docRes.text()
    expect(docHtml).toContain(`<base href="${framePrefix}">`)
    expect(docHtml).toContain(`href="${framePrefix}app.css"`)
    expect(docHtml).toContain(`src="${framePrefix}app.js"`)
    expect(docHtml).toContain('<script data-cfasync="false"')
    expect(docHtml).not.toContain(FRAME_STORAGE_SHIM)
    expect(lastHeaders.cookie).toBeUndefined()
    expect(lastHeaders.authorization).toBeUndefined()
    expect(lastHeaders["x-open-bot-page-token"]).toBe(pageTok)
    expect(lastHeaders["x-open-bot-owner-token"]).toBe(ownerTok)

    const cssRes = await fetch(`${sim.frameUrl}app.css`)
    const cssText = await cssRes.text()
    expect(cssText).toContain(`@import "${framePrefix}tokens.css"`)
    expect(cssText).toContain(`url(${framePrefix}bg.png)`)

    // 4. OPTIONS CORS preflight echoes opaque origin + requested headers.
    const optRes = await fetch(`${sim.frameUrl}api/ping`, {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-headers": "content-type, x-custom",
      },
    })
    expect(optRes.status).toBe(204)
    expect(optRes.headers.get("access-control-allow-origin")).toBe("null")
    expect(optRes.headers.get("access-control-allow-credentials")).toBe("true")
    expect(optRes.headers.get("access-control-allow-headers")).toBe(
      "content-type, x-custom",
    )

    // 5. SSE body outlives header-only timeout (160ms > 120ms) and HEAD succeeds cleanly.
    const sseRes = await fetch(`${sim.frameUrl}sse`)
    expect(sseRes.status).toBe(200)
    expect(await sseRes.text()).toBe("data: first\n\ndata: second\n\n")
    const headRes = await fetch(sim.frameUrl, { method: "HEAD" })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("x-frame-options")).toBeNull()

    // 6. Diagnostics clean before injecting faults.
    const okDiag = (await (await fetch(sim.diagnosticsUrl)).json()) as {
      summary: { ok: boolean; upstreamReachable: boolean }
    }
    expect(okDiag.summary.ok).toBe(true)
    expect(okDiag.summary.upstreamReachable).toBe(true)

    // 7. WebSocket relay forwards auth headers, echoes messages, and revokes with 1008 on expired powerMode.
    const wsUrl = sim.frameUrl.replace(/^http/, "ws") + "ws"
    const wsClosed = new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl)
      ws.addEventListener("open", () => ws.send("hello"))
      ws.addEventListener("message", async (ev) => {
        expect(ev.data).toBe("echo:hello")
        expect(lastWsHeaders).toEqual({ page: pageTok, owner: ownerTok })
        await fetch(sim.controlUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ powerMode: "expired" }),
        })
      })
      ws.addEventListener("close", (ev) => resolve(ev.code))
    })
    expect(await wsClosed).toBe(1008)

    // Expired power mode answers 401 with x-open-bot-frame: error.
    const expiredRes = await fetch(sim.frameUrl)
    expect(expiredRes.status).toBe(401)
    expect(expiredRes.headers.get("x-open-bot-frame")).toBe("error")

    // Asleep power mode answers 503 + x-open-bot-preview-state: asleep (HTML vs JSON).
    await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ powerMode: "asleep" }),
    })
    const asleepHtmlRes = await fetch(sim.frameUrl, {
      headers: { accept: "text/html" },
    })
    expect(asleepHtmlRes.status).toBe(503)
    expect(asleepHtmlRes.headers.get("x-open-bot-preview-state")).toBe("asleep")
    expect(await asleepHtmlRes.text()).toContain("Desktop asleep")

    const asleepJsonRes = await fetch(sim.frameUrl, {
      headers: { accept: "application/json" },
    })
    expect(asleepJsonRes.status).toBe(503)
    expect((await asleepJsonRes.json()) as { code: string }).toMatchObject({
      code: "preview_desktop_asleep",
    })

    // Back to awake and clear diagnostics.
    await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ powerMode: "awake" }),
    })
    await fetch(`${sim.diagnosticsUrl}/clear`, { method: "POST" })

    // 8. Escaped request + unrewritten root-absolute redirect + loop warnings.
    const escapedRes = await fetch(`http://127.0.0.1:${sim.port}/api/escaped`, {
      headers: { referer: sim.frameUrl },
    })
    expect(escapedRes.status).toBe(404)

    const redirRes = await fetch(`${sim.frameUrl}redirect`, {
      redirect: "manual",
    })
    expect(redirRes.status).toBe(302)
    expect(redirRes.headers.get("location")).toBe("/escaped-target")

    for (let i = 0; i < 20; i++) {
      await fetch(`${sim.frameUrl}api/poll`)
    }
    for (let i = 0; i < 8; i++) {
      await fetch(`${sim.frameUrl}fail`)
    }

    const faultDiag = (await (await fetch(sim.diagnosticsUrl)).json()) as {
      summary: {
        ok: boolean
        escapedCount: number
        unrewrittenRedirectCount: number
        loopWarningCount: number
      }
      escapedRequests: { path: string; referer: string | null }[]
      unrewrittenRedirects: { location: string }[]
      loopWarnings: { kind: string }[]
    }
    expect(faultDiag.summary.ok).toBe(false)
    expect(faultDiag.summary.escapedCount).toBe(1)
    expect(faultDiag.escapedRequests[0]?.path).toBe("/api/escaped")
    // Frame token in referer must be scrubbed.
    expect(faultDiag.escapedRequests[0]?.referer).toContain("[redacted]")
    expect(faultDiag.summary.unrewrittenRedirectCount).toBe(1)
    expect(faultDiag.unrewrittenRedirects[0]?.location).toBe("/escaped-target")
    const kinds = faultDiag.loopWarnings.map((w) => w.kind)
    expect(kinds).toContain("http-poll-storm")
    expect(kinds).toContain("error-retry-loop")
  })

  test("refreshes upstream port from reg-file after restart and works through ob-preview frame + standalone bundle", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "preview-frame-cli-"))
    cleanupDirs.push(tmp)

    // Bundle preview-frame.ts identically to Dockerfile's plugin-dev-build stage.
    const bundled = join(tmp, "preview-frame.js")
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--target=bun",
        join(import.meta.dir, "preview-frame.ts"),
        "--outfile",
        bundled,
      ],
      { timeout: 30_000 },
    )
    expect(build.success, build.stderr.toString()).toBe(true)

    // Listen on an allowlisted preview port (4700..4719).
    let srv1: ReturnType<typeof Bun.serve> | null = null
    for (let p = 4700; p <= 4719; p++) {
      try {
        srv1 = Bun.serve({
          hostname: "127.0.0.1",
          port: p,
          fetch: () => new Response("<h1>v1</h1>", { headers: { "content-type": "text/html" } }),
        })
        break
      } catch {}
    }
    expect(srv1).not.toBeNull()
    cleanupServers.push(srv1!)

    const regDir = join(tmp, "reg")
    mkdirSync(regDir, { recursive: true })
    const obPreview = join(import.meta.dir, "..", "images", "opencode", "ob-preview.sh")

    // Without a running registration, `ob-preview frame` fails cleanly.
    const noReg = Bun.spawnSync(
      ["sh", obPreview, "frame", "--session", "s-missing"],
      {
        env: {
          ...process.env,
          OB_PREVIEW_REGDIR: regDir,
          OB_PREVIEW_FRAME_SCRIPT: bundled,
        },
      },
    )
    expect(noReg.exitCode).toBe(1)
    expect(noReg.stderr.toString()).toContain("no preview is running")

    // Invalid port rejected with exit 2.
    const badPort = Bun.spawnSync(
      ["sh", obPreview, "frame", "--session", "s1", "--port", "80"],
      {
        env: {
          ...process.env,
          OB_PREVIEW_REGDIR: regDir,
          OB_PREVIEW_FRAME_SCRIPT: bundled,
        },
      },
    )
    expect(badPort.exitCode).toBe(2)

    // Write live registration pointing at srv1 + current live pid.
    const regFile = join(regDir, "s1")
    writeFileSync(
      regFile,
      `${srv1!.port}\n/home/agent/workspace/demo\n${process.pid}\ndir\n\n\n\n`,
    )
    chmodSync(regFile, 0o600)

    const proc = Bun.spawn(
      ["sh", obPreview, "frame", "--session", "s1", "--path", "/"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          OB_PREVIEW_REGDIR: regDir,
          OB_PREVIEW_FRAME_SCRIPT: bundled,
        },
      },
    )
    cleanupProcs.push(proc)

    const reader = proc.stdout.getReader()
    const dec = new TextDecoder()
    let line = ""
    while (!line.includes("\n")) {
      const { value, done } = await reader.read()
      if (done) break
      line += dec.decode(value, { stream: true })
    }
    reader.releaseLock()
    const ready = JSON.parse(line.trim()) as {
      url: string
      stageUrl: string
      frameUrl: string
      diagnosticsUrl: string
      upstreamPort: number
    }
    expect(ready.upstreamPort).toBe(srv1!.port!)
    expect(await (await fetch(ready.frameUrl)).text()).toContain("<h1>v1</h1>")

    // Simulate `ob-preview restart` moving to a new port in 4700..4719.
    srv1!.stop(true)
    let srv2: ReturnType<typeof Bun.serve> | null = null
    for (let p = 4700; p <= 4719; p++) {
      if (p === srv1!.port) continue
      try {
        srv2 = Bun.serve({
          hostname: "127.0.0.1",
          port: p,
          fetch: () => new Response("<h1>v2</h1>", { headers: { "content-type": "text/html" } }),
        })
        break
      } catch {}
    }
    expect(srv2).not.toBeNull()
    cleanupServers.push(srv2!)
    writeFileSync(
      regFile,
      `${srv2!.port}\n/home/agent/workspace/demo\n${process.pid}\ndir\n\n\n\n`,
    )

    // Next frame request transparently refreshes from regFile and serves v2!
    const v2Res = await fetch(ready.frameUrl)
    expect(v2Res.status).toBe(200)
    expect(await v2Res.text()).toContain("<h1>v2</h1>")
    proc.kill("SIGTERM")

    // Rejects --port on non-frame subcommands (status/up).
    const statusPort = Bun.spawnSync(
      ["sh", obPreview, "status", "--session", "s1", "--port", "4800"],
      {
        env: {
          ...process.env,
          OB_PREVIEW_REGDIR: regDir,
          OB_PREVIEW_FRAME_SCRIPT: bundled,
        },
      },
    )
    expect(statusPort.exitCode).toBe(2)

    // Passes plugin auth tokens via env ONLY for plugins-create entries (not workspace dirs).
    const pageTok = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    const ownerTok = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    let seenAuth: { page: string | null; owner: string | null } = {
      page: null,
      owner: null,
    }
    let srvAuth: ReturnType<typeof Bun.serve> | null = null
    for (let p = 4700; p <= 4719; p++) {
      try {
        srvAuth = Bun.serve({
          hostname: "127.0.0.1",
          port: p,
          fetch(req) {
            seenAuth = {
              page: req.headers.get("x-open-bot-page-token"),
              owner: req.headers.get("x-open-bot-owner-token"),
            }
            return new Response("ok")
          },
        })
        break
      } catch {}
    }
    expect(srvAuth).not.toBeNull()
    cleanupServers.push(srvAuth!)
    const regAuthFile = join(regDir, "s-plugin")
    writeFileSync(
      regAuthFile,
      `${srvAuth!.port}\n/home/agent/plugins-create/demo/server\n${process.pid}\nentry\n/home/agent/plugins-create/demo/server/server.ts\n${pageTok}\n${ownerTok}\n`,
    )
    chmodSync(regAuthFile, 0o600)
    const procAuth = Bun.spawn(
      ["sh", obPreview, "frame", "--session", "s-plugin"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          OB_PREVIEW_REGDIR: regDir,
          OB_PREVIEW_FRAME_SCRIPT: bundled,
        },
      },
    )
    cleanupProcs.push(procAuth)
    const r2 = procAuth.stdout.getReader()
    let line2 = ""
    while (!line2.includes("\n")) {
      const { value, done } = await r2.read()
      if (done) break
      line2 += dec.decode(value, { stream: true })
    }
    r2.releaseLock()
    const readyAuth = JSON.parse(line2.trim()) as {
      frameUrl: string
      hasPluginAuth: boolean
    }
    expect(readyAuth.hasPluginAuth).toBe(true)
    expect((await fetch(readyAuth.frameUrl)).status).toBe(200)
    expect(seenAuth).toEqual({ page: pageTok, owner: ownerTok })
    procAuth.kill("SIGTERM")
  })

  test("hardens CSRF/opaque-origin gates, POST /control validation, WS lifecycle/caps/storm, 204/304 & >2MB HTML, and SSE clientEventId echo", async () => {
    const bigHtml = `<!doctype html><html><body>${"x".repeat(2_050_000)}</body></html>`
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === "/ws") {
          if (server.upgrade(req)) return undefined
          return new Response("upgrade failed", { status: 400 })
        }
        if (url.pathname === "/no-content") {
          return new Response(null, {
            status: 204,
            headers: { "content-type": "text/html" },
          })
        }
        if (url.pathname === "/not-modified") {
          return new Response(null, {
            status: 304,
            headers: { "content-type": "text/html" },
          })
        }
        if (url.pathname === "/big") {
          return new Response(bigHtml, {
            headers: { "content-type": "text/html" },
          })
        }
        return new Response("ok")
      },
      websocket: {
        message(ws, msg) {
          ws.send(msg)
        },
      },
    })
    cleanupServers.push(upstream)

    const sim = startPreviewFrameSimulator({
      upstreamPort: upstream.port!,
      session: "sess-hardening",
    })
    cleanupHandles.push(sim)

    // 1. Opaque origin (Origin: null) is rejected on shell, diagnostics, clear, and control.
    expect((await fetch(sim.url, { headers: { origin: "null" } })).status).toBe(403)
    expect(
      (await fetch(sim.diagnosticsUrl, { headers: { origin: "null" } })).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${sim.diagnosticsUrl}/clear`, {
          method: "POST",
          headers: { origin: "null" },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${sim.diagnosticsUrl}/clear`, {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(sim.controlUrl, {
          method: "POST",
          headers: {
            "content-type": "text/plain; application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(415)

    // 2. POST /control rejects null JSON, arrays, invalid powerMode, invalid viewport with 400.
    for (const badBody of [
      "null",
      "[]",
      JSON.stringify({ powerMode: "sleep" }),
      JSON.stringify({ viewport: "100%; background:red" }),
      JSON.stringify({ path: 123 }),
    ]) {
      const r = await fetch(sim.controlUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: badBody,
      })
      expect(r.status).toBe(400)
    }

    // 3. Shell CSP includes object-src/base-uri/frame-ancestors 'none'.
    const shellRes = await fetch(sim.url)
    const csp = shellRes.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("base-uri 'none'")
    expect(csp).toContain("frame-ancestors 'none'")

    // 4. 204/304 text/html and >2MB HTML pass through cleanly.
    expect((await fetch(`${sim.frameUrl}no-content`)).status).toBe(204)
    expect((await fetch(`${sim.frameUrl}not-modified`)).status).toBe(304)
    const bigRes = await fetch(`${sim.frameUrl}big`)
    expect(bigRes.status).toBe(200)
    expect((await bigRes.text()).length).toBe(bigHtml.length)

    // 5. SSE /events echoes clientEventId from POST /control.
    const sseAbort = new AbortController()
    const sseRes = await fetch(sim.eventsUrl, { signal: sseAbort.signal })
    expect(sseRes.status).toBe(200)
    const sseReader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    // Read initial ": connected\n\n"
    await sseReader.read()
    await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ viewport: "480px", clientEventId: "ev-echo-1" }),
    })
    const { value: evChunk } = await sseReader.read()
    sseAbort.abort()
    const evLine = dec.decode(evChunk)
    expect(evLine).toContain('"clientEventId":"ev-echo-1"')
    expect(evLine).toContain('"viewport":"480px"')

    // 6. WS expiry & asleep close cleanly with ws.active === 0 and ws.failed === 0.
    const wsUrl = sim.frameUrl.replace(/^http/, "ws") + "ws"
    const openWs = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(wsUrl)
        s.addEventListener("open", () => resolve(s), { once: true })
        s.addEventListener("error", () => reject(new Error("ws error")), {
          once: true,
        })
      })

    const ws1 = await openWs()
    const closed1 = new Promise<number>((resolve) =>
      ws1.addEventListener("close", (e) => resolve(e.code), { once: true }),
    )
    await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ powerMode: "expired" }),
    })
    expect(await closed1).toBe(1008)
    let diag = (await (await fetch(sim.diagnosticsUrl)).json()) as {
      ws: { active: number; failed: number; lastCloseCode: number | null }
      loopWarnings: { kind: string }[]
    }
    expect(diag.ws.active).toBe(0)
    expect(diag.ws.failed).toBe(0)
    expect(diag.ws.lastCloseCode).toBe(1008)

    await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ powerMode: "awake" }),
    })
    const ws2 = await openWs()
    const closed2 = new Promise<number>((resolve) =>
      ws2.addEventListener("close", (e) => resolve(e.code), { once: true }),
    )
    await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ powerMode: "asleep" }),
    })
    expect(await closed2).toBe(1001)
    diag = (await (await fetch(sim.diagnosticsUrl)).json()) as typeof diag
    expect(diag.ws.active).toBe(0)
    expect(diag.ws.failed).toBe(0)

    // 7. ws-reconnect-storm (8 opens) + active cap (16 -> 429).
    await fetch(sim.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ powerMode: "awake" }),
    })
    await fetch(`${sim.diagnosticsUrl}/clear`, { method: "POST" })
    const held: WebSocket[] = []
    for (let i = 0; i < 16; i++) {
      held.push(await openWs())
    }
    const overCapRes = await fetch(`${sim.frameUrl}ws`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    })
    expect(overCapRes.status).toBe(429)
    diag = (await (await fetch(sim.diagnosticsUrl)).json()) as typeof diag
    expect(diag.loopWarnings.some((w) => w.kind === "ws-reconnect-storm")).toBe(
      true,
    )
    for (const s of held) {
      try {
        s.close()
      } catch {}
    }
  })
})
