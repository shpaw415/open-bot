// Explicit integration verifier for the preview wake gate (#182). Never
// runs against a user's live desktop: the control server runs in this
// process on a throwaway database, every docker function is faked in
// process, and a disposable headless Chrome — this host's own — loads a
// dashboard-like page whose sandboxed iframe points at a real frame URL.
//
//   bun scripts/verify-preview-wake.ts
//
// What it proves, with the browser's real request headers through the real
// route: the frame's first load, a parent-driven reload, the dashboard's
// keep-alive HEAD and the open page's own fetch never start a desktop that
// sleeps; a trusted click in the preview does. (The host page sits on
// another origin than the control plane here: the gate reads the request's
// mode, destination and user activation only.)

import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const results: [boolean, string][] = []
const check = (ok: boolean, label: string, detail?: string) => {
  results.push([ok, label])
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`)
  if (!ok && detail) console.log(`     ${detail.slice(0, 400)}`)
}

const chrome =
  process.env.OB_VERIFY_CHROME ??
  ["google-chrome", "chromium", "chromium-browser"].find((name) =>
    Bun.which(name),
  )
if (!chrome) {
  console.log("no Chrome on this host: set OB_VERIFY_CHROME")
  process.exit(2)
}

// --- a throwaway control plane whose desktop is a few variables ----------
const dir = mkdtempSync(join(tmpdir(), "ob-preview-wake-"))
const { openDatabase } = await import("../packages/db/src/index.ts")
const { hashPassword } = await import("../apps/control/src/passwords")
const db = openDatabase(join(dir, "test.sqlite"))
const docker = await import("../apps/control/src/docker")
const desktop = { up: false, starts: [] as string[], ups: 0 }
const registry = ["4700", "/home/agent/workspace/site", "4242", "dir", ""]
// The model of a desktop. The daemon answers as long as the desktop is up;
// its preview servers stop with it while the registry survives, and only
// `ob-preview up` brings one back — which is what the proxy's revive does.
const daemon = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const id = decodeURIComponent(new URL(req.url).pathname.slice(9))
    return Response.json({ id, parentID: null, title: "" })
  },
})
const upstreamHits: string[] = []
let previewServer: ReturnType<typeof Bun.serve> | null = null
let previewBase = ""
const startPreviewServer = () => {
  previewServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url)
      upstreamHits.push(pathname)
      if (pathname === "/api/ping") return Response.json({ pong: true })
      return new Response(
        `<!doctype html><title>Preview app</title><body style="margin:0;font:14px system-ui">
        <a id="link" href="/app/second" style="display:block;padding:8px 10px;width:fit-content">second page</a>
        <script>setInterval(() => { fetch("api/ping").catch(() => {}) }, 700)</script>`,
        { headers: { "content-type": "text/html" } },
      )
    },
  })
  previewBase = `http://127.0.0.1:${previewServer.port}`
}
// A port that was bound a moment ago and is closed again: nothing answers.
const closedSock = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: { data() {} },
})
const closedPort = closedSock.port ?? 0
closedSock.stop(true)
const deadBase = `http://127.0.0.1:${closedPort}`
previewBase = deadBase
const sleepDesktop = async () => {
  desktop.up = false
  const server = previewServer
  previewServer = null
  previewBase = deadBase
  await server?.stop(true)
}
const daemonBase = `http://127.0.0.1:${daemon.port}`

// Every docker function the control plane can reach is replaced; one that
// is not faked here refuses, so nothing in this run can touch docker.
const fakes: Record<string, unknown> = {
  desktopPhase: async () => (desktop.up ? "running" : "sleeping"),
  desktopDeathInfo: async () => ({
    running: desktop.up,
    oomKilled: false,
    exitCode: 0,
  }),
  startDesktop: async (userId: string) => {
    desktop.starts.push(userId)
    await sleep(700)
    desktop.up = true
  },
  endpoint: async (_userId: string, _role: string, port: number) =>
    port === 4096 ? daemonBase : previewBase,
  opencodeExec: async (_userId: string, args: string[]) => {
    if (!desktop.up) return { code: 1, stdout: "", stderr: "is not running" }
    if (args[0] === "/usr/local/bin/ob-preview") {
      desktop.ups += 1
      if (!previewServer) startPreviewServer()
      return { code: 0, stdout: "![preview](open-bot://preview)", stderr: "" }
    }
    return { code: 0, stdout: registry.join("\n"), stderr: "" }
  },
}
const fakeDocker: Record<string, unknown> = {}
for (const [key, value] of Object.entries(docker))
  fakeDocker[key] =
    key in fakes
      ? fakes[key]
      : typeof value === "function"
        ? () => {
            throw new Error(`verify-preview-wake: docker.${key} is not faked`)
          }
        : value
mock.module("../apps/control/src/docker", () => fakeDocker)
const { createServer } = await import("../apps/control/src/server")

const row = {
  id: crypto.randomUUID(),
  email: "verifier@example.com",
  passwordHash: hashPassword("correct horse battery"),
  role: "user",
  createdAt: Date.now(),
  mustChangePassword: false,
  disabled: false,
  marketplaceApiKey: null,
}
db.createUser(row)
db.ensureDesktop({
  userId: row.id,
  llmToken: "token-verifier@example.com",
  opencodePassword: "pw",
  vikingKey: "vk",
  selectedProvider: null,
  selectedModel: null,
  thinkingEffort: null,
  lastActiveAt: Date.now(),
} as never)

const control = createServer(
  db,
  {} as never,
  "127.0.0.1",
  { emit() {} } as never,
  { port: 0 },
)
const controlBase = `http://127.0.0.1:${control.port}`

// A dashboard-like host page: the same sandboxed iframe the pane mounts.
let hostPage = ""
const host = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname === "/host") {
      if (!hostPage) return new Response("no frame yet", { status: 404 })
      return new Response(hostPage, {
        headers: { "content-type": "text/html" },
      })
    }
    return new Response("not found", { status: 404 })
  },
})
const hostBase = `http://127.0.0.1:${host.port}`

// --- the disposable browser ----------------------------------------------
const sock = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: { data() {} },
})
const debugPort = sock.port ?? 0
sock.stop(true)
const profile = mkdtempSync(join(tmpdir(), "ob-preview-wake-chrome-"))
const browser = Bun.spawn(
  [
    chrome,
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
    "--window-size=900,600",
    "about:blank",
  ],
  { stdout: "ignore", stderr: "ignore" },
)

type Cdp = {
  send: (method: string, params?: object) => Promise<Record<string, any>>
  frameState: () => Promise<Record<string, unknown>>
  clickLink: () => Promise<void>
}

async function attach(): Promise<Cdp> {
  let ws: WebSocket | undefined
  for (let i = 0; i < 80 && !ws; i += 1) {
    await sleep(250)
    try {
      const targets = (await (
        await fetch(`http://127.0.0.1:${debugPort}/json/list`)
      ).json()) as { type: string; webSocketDebuggerUrl: string }[]
      const page = targets.find((target) => target.type === "page")
      if (page) ws = new WebSocket(page.webSocketDebuggerUrl)
    } catch {
      // the browser is still starting
    }
  }
  if (!ws) throw new Error("the browser exposed no page target")
  const socket = ws
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
    socket.onerror = () => reject(new Error("DevTools socket failed"))
  })
  let next = 0
  const pending = new Map<number, (value: Record<string, any>) => void>()
  // A sandboxed iframe is an isolated origin, which Chrome may host in its
  // own target: the flattened session below reaches it either way.
  let frameSession: string | undefined
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)?.(message)
      pending.delete(message.id)
      return
    }
    if (
      message.method === "Target.attachedToTarget" &&
      message.params?.targetInfo?.type === "iframe"
    )
      frameSession = message.params.sessionId
  }
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<Record<string, any>>((resolve) => {
      next += 1
      pending.set(next, resolve)
      socket.send(
        JSON.stringify({
          id: next,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      )
    })
  await send("Target.setAutoAttach", {
    autoAttach: true,
    flatten: true,
    waitForDebuggerOnStart: false,
  })
  // Reads the frame's document: the frame is cross-origin for the host
  // page, exactly like the dashboard's embed.
  const inFrame = async (expression: string) => {
    for (let i = 0; i < 20 && !frameSession; i += 1) await sleep(250)
    let out: Record<string, any> | undefined
    if (frameSession)
      out = await send(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        frameSession,
      )
    else {
      // The frame stayed in the page's process: an isolated world reads it.
      const tree = await send("Page.getFrameTree")
      const frameId = tree.result?.frameTree?.childFrames?.[0]?.frame?.id
      if (!frameId) throw new Error("the host page shows no frame")
      const world = await send("Page.createIsolatedWorld", {
        frameId,
        worldName: "ob-verify",
      })
      out = await send("Runtime.evaluate", {
        contextId: world.result?.executionContextId,
        expression,
        returnByValue: true,
      })
    }
    if (out.error) throw new Error(JSON.stringify(out.error).slice(0, 300))
    return out.result?.result?.value as string
  }
  const frameState = async () =>
    JSON.parse(
      await inFrame(
        `JSON.stringify({
          title: document.title,
          text: document.body?.innerText?.slice(0, 160) ?? "",
          link: document.querySelector("a")?.textContent ?? null,
          linkRect: (() => { const r = document.querySelector("a")?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null })(),
          refresh: !!document.querySelector('meta[http-equiv="refresh"]'),
        })`,
      ),
    ) as Record<string, unknown>
  // A trusted click on the frame's link: the frame sits at the host page's
  // top-left corner.
  const clickLink = async () => {
    const state = await frameState()
    const rect = state.linkRect as {
      x: number
      y: number
      w: number
      h: number
    } | null
    if (!rect)
      throw new Error(
        `the frame shows no link to click: ${JSON.stringify(state).slice(0, 400)}`,
      )
    const x = rect.x + rect.w / 2
    const y = rect.y + rect.h / 2
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    })
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    })
  }
  await send("Page.enable")
  return { send, frameState, clickLink }
}

const pageFetch = (frameUrl: string, path: string, headers: object) =>
  fetch(`${controlBase}${frameUrl}${path}`, { headers })

try {
  // The dashboard's own open: its mint brings the desktop up first.
  const login = await fetch(`${controlBase}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: row.email,
      password: "correct horse battery",
    }),
  })
  const cookie = (login.headers.get("set-cookie") ?? "").match(
    /ob_session=[^;]+/,
  )?.[0]
  const minted = await fetch(`${controlBase}/api/preview/frame`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ sessionId: "ses_a" }),
  })
  const { frameUrl } = (await minted.json()) as { frameUrl: string }
  check(minted.status === 200 && !!frameUrl, "the dashboard mints a frame")
  check(desktop.starts.length === 1, "that mint is what started the desktop")

  const cdp = await attach()
  hostPage = `<!doctype html><title>host</title><body style="margin:0">
    <iframe id="f" sandbox="allow-scripts allow-forms allow-popups allow-modals"
      src="${controlBase}${frameUrl}" referrerpolicy="no-referrer"
      style="width:420px;height:260px;border:0"></iframe>`
  await cdp.send("Page.navigate", { url: `${hostBase}/host` })
  await sleep(2000)
  const loaded = await cdp.frameState()
  check(
    loaded.title === "Preview app",
    "the embed's first load proxies the page while the desktop is up",
  )

  // The desktop goes to sleep under the open page. The proxy remembers a
  // registration's port five seconds: that window over, every answer is
  // the desktop's own.
  await sleepDesktop()
  await sleep(6200)
  const head = await pageFetch(frameUrl, "", {
    method: "HEAD",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "empty",
  })
  check(
    head.status === 503 &&
      head.headers.get("x-open-bot-preview-state") === "asleep",
    "the keep-alive HEAD is answered 'asleep' in a header",
  )
  const poll = await pageFetch(frameUrl, "api/ping", {
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "sec-fetch-site": "cross-site",
  })
  check(
    poll.status === 503 &&
      ((await poll.json()) as { code?: string }).code ===
        "preview_desktop_asleep",
    "the open page's own fetch is answered 'asleep' as JSON",
  )
  check(
    desktop.starts.length === 1,
    "the open page polling a sleeping desktop starts nothing",
  )

  // The frame is reloaded by its parent, the way a remount does: nobody
  // clicked, so the page on the frame is the notice, with no reload loop.
  await cdp.send("Runtime.evaluate", {
    expression: `const f = document.getElementById("f"); f.src = f.src`,
  })
  await sleep(1500)
  const notice = await cdp.frameState()
  check(
    notice.title === "Desktop asleep" &&
      notice.link === "Wake the desktop" &&
      notice.refresh === false,
    "an unattended reload shows 'Desktop asleep' once, without a reload loop",
  )
  check(desktop.starts.length === 1, "that reload started nothing")

  // A trusted click on the notice's own link.
  const before = upstreamHits.length
  await cdp.clickLink()
  await sleep(3500)
  const woken = await cdp.frameState()
  check(
    desktop.starts.length === 2 && woken.title === "Preview app",
    "a click in the embed wakes the desktop and loads the page",
    `after the click: ${JSON.stringify(woken)}`,
  )
  check(upstreamHits.length > before, "the page came through the proxy")

  // Asleep again, under the loaded page: its link is a click too. This
  // run compresses two sleeps into seconds; a relaunch that served keeps
  // its window ten seconds (so a server dying after one answer is not
  // relaunched per request), hence the longer wait than the first time.
  await sleepDesktop()
  await sleep(10_700)
  const asleepPolls = desktop.starts.length
  await cdp.clickLink()
  await sleep(3500)
  const second = await cdp.frameState()
  check(
    asleepPolls === 2 &&
      desktop.starts.length === 3 &&
      second.title === "Preview app",
    "a click on the loaded page wakes it again; its polling alone did not",
    `starts before the click: ${asleepPolls}, after: ${desktop.starts.length}, relaunches: ${desktop.ups}; frame: ${JSON.stringify(second)}`,
  )
  const live = await pageFetch(frameUrl, "", {
    method: "HEAD",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-dest": "empty",
  })
  check(live.status === 200, "the keep-alive is 200 again on a desktop up")
} catch (error) {
  check(false, `the run stopped: ${String(error).slice(0, 300)}`)
} finally {
  browser.kill()
  await browser.exited
  control.stop(true)
  await daemon.stop(true)
  await previewServer?.stop(true)
  await host.stop(true)
  rmSync(dir, { recursive: true, force: true })
  rmSync(profile, { recursive: true, force: true })
}
const failed = results.filter(([ok]) => !ok).length
console.log(
  `\n${results.length - failed}/${results.length} checks passed (${desktop.starts.length} desktop starts, ${desktop.ups} preview relaunches)`,
)
process.exit(failed ? 1 : 0)
