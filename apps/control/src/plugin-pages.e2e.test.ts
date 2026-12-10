// A real page-server process behind the real proxy and the real scripts.
// The "desktop" is this host: every `docker exec` the control plane issues
// is run here as the command it carries, so the spawn wrapper, the pid and
// file reads, the port and stop scripts, and /healthz all meet a live `bun`
// process and a live /proc — what a staged mock cannot prove (the exact
// six-line record, the command-line identity, the notice that reloads into
// the app once the server is up).
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InstalledPlugin, User } from "@open-bot/db"
import * as dockerModule from "./docker"
import {
  basePluginPagePort,
  clearPluginPageState,
  mintPageFrameToken,
  pageStateFor,
  proxyPluginPage,
  proxyPluginPageFrame,
  stopPluginPageServer,
} from "./plugin-pages"
import * as shellModule from "./shell"

const PAGES_DIR = "/home/agent/.open-bot/pages"
const BIN = "/usr/local/bin/ob-plugin-e2e-pro-server.ts"
type ShResult = { code: number; stdout: string; stderr: string }

let home = ""
let serverFile = ""
let bootMs = 0
let crash = false
let spawns = 0
const realFetch = globalThis.fetch

// The page server a "plugin" ships: binds the staged port after `bootMs`,
// answers /healthz, serves one page and one JSON route (and says whether the
// page token rode in). `crash` makes it die on boot instead.
function writeServer() {
  writeFileSync(
    serverFile,
    `const bootMs = Number(process.env.OB_TEST_BOOT_MS ?? 0)
if (process.env.OB_TEST_CRASH === "1") throw new Error("boot failure (staged)")
await Bun.sleep(bootMs)
Bun.serve({
  port: Number(process.env.OPEN_BOT_PAGE_PORT),
  fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/healthz") return new Response("ok")
    if (url.pathname === "/api/ping")
      return Response.json({ pong: true, token: Boolean(req.headers.get("x-open-bot-page-token")) })
    if (url.pathname === "/api/echo")
      return Response.json({
        thread: req.headers.get("x-open-bot-thread"),
        title: req.headers.get("x-open-bot-thread-title"),
        persona: req.headers.get("x-open-bot-thread-persona"),
      })
    if (url.pathname === "/")
      return new Response(
        "<!doctype html><html><body><h1 id=app>REAL PAGE</h1><script type=\\"module\\" src=\\"./app.js\\"></script></body></html>",
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    return new Response("not found", { status: 404 })
  },
})
`,
  )
}

// Runs what the control plane would have run inside the desktop, here, with
// the pages directory and the installed payload standing in for the real
// ones. The spawn itself is detached exactly like `docker exec -d`.
function runExec(args: string[]): ShResult {
  if (args[0] !== "docker" || args[1] !== "exec")
    return { code: 1, stdout: "", stderr: "not a docker exec" }
  let index = 2
  let detach = false
  const env: Record<string, string> = {
    OB_TEST_BOOT_MS: String(bootMs),
    OB_TEST_CRASH: crash ? "1" : "0",
  }
  for (; index < args.length; ) {
    const flag = args[index]
    if (flag === "-d") {
      detach = true
      index += 1
    } else if (flag === "-u" || flag === "-e") {
      const value = args[index + 1] ?? ""
      if (flag === "-e") {
        const at = value.indexOf("=")
        env[value.slice(0, at)] = value.slice(at + 1)
      }
      index += 2
    } else break
  }
  // args[index] is the container; what follows is the command.
  const [program, ...rest] = args.slice(index + 1)
  const local = (text: string) =>
    text.replaceAll(PAGES_DIR, home).replaceAll(BIN, serverFile)
  if (program === "mkdir") {
    mkdirSync(home, { recursive: true })
    return { code: 0, stdout: "", stderr: "" }
  }
  if (program === "test") {
    let exists = true
    try {
      readFileSync(local(rest.at(-1) ?? ""))
    } catch {
      exists = false
    }
    return { code: exists ? 0 : 1, stdout: "", stderr: "" }
  }
  if (program === "sh" && rest[0] === "-c") {
    const script = local(rest[1] ?? "")
    if (detach) {
      spawns += 1
      Bun.spawn(["sh", "-c", script], {
        cwd: home,
        env: { ...process.env, ...env },
        stdout: "ignore",
        stderr: "ignore",
      })
      return { code: 0, stdout: "", stderr: "" }
    }
    const out = Bun.spawnSync(["sh", "-c", script], {
      cwd: home,
      env: { ...process.env, ...env },
    })
    return {
      code: out.exitCode ?? 1,
      stdout: out.stdout.toString(),
      stderr: out.stderr.toString(),
    }
  }
  return { code: 1, stdout: "", stderr: `unsupported: ${program}` }
}

mock.module("./shell", () => ({
  ...shellModule,
  sh: async (args: string[]) => runExec(args),
}))
mock.module("./docker", () => ({
  ...dockerModule,
  desktopPhase: async () => "running",
  // The desktop's container address, from here.
  endpoint: async (_userId: string, _role: string, port: number) =>
    `http://127.0.0.1:${port}`,
}))
mock.module("./desktop-wake", () => ({
  wakeDesktop: async () => {
    throw new Error("a running desktop is never woken")
  },
}))

const row = (pages: Record<string, unknown> = {}) =>
  ({
    pluginId: "e2e-pro",
    enabled: true,
    manifest: {
      name: "E2E Pro",
      dashboard: { pages: { entry: "server.ts", ...pages } },
    },
  }) as unknown as InstalledPlugin
const db = {
  installedPlugin: () => row(),
  getSetting: () => null,
} as never
const hub = { emit() {} } as never
const server = { upgrade: () => false } as never
const user = { id: "u1" } as unknown as User
const navigation = (path: string) =>
  new Request(path, {
    headers: {
      accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      origin: "null",
      "sec-fetch-dest": "iframe",
      "sec-fetch-mode": "navigate",
    },
  })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ob-page-e2e-"))
  serverFile = join(home, "payload.ts")
  writeServer()
  bootMs = 0
  crash = false
  spawns = 0
  clearPluginPageState()
})

afterEach(async () => {
  await stopPluginPageServer("u1", "e2e-pro")
  clearPluginPageState()
  // The port must be free again before the next test claims it.
  const port = basePluginPagePort("e2e-pro")
  for (let i = 0; i < 40; i++) {
    const busy = await realFetch(`http://127.0.0.1:${port}/healthz`)
      .then(() => true)
      .catch(() => false)
    if (!busy) break
    await sleep(50)
  }
  rmSync(home, { recursive: true, force: true })
})

describe("page server end to end, with a real process", () => {
  test("a cold start ends in the app's own page through the frame proxy", async () => {
    const minted = mintPageFrameToken("u1", "e2e-pro")
    const document = `http://x${minted.frameUrl}`
    const first = await proxyPluginPageFrame(
      navigation(document),
      new URL(document),
      db,
      hub,
      server,
    )
    expect(first?.status).toBe(200)
    const body = (await first?.text()) ?? ""
    expect(body).toContain("REAL PAGE")
    // Rewritten into the frame's prefix, with the storage shim on top.
    expect(body).toContain(`<base href="/api/pages/_frame/${minted.token}/">`)
    expect(body.indexOf("<script")).toBeLessThan(body.indexOf("REAL PAGE"))
    expect(spawns).toBe(1)
    // The running state came from the real record the wrapper wrote.
    expect(pageStateFor("u1", "e2e-pro")?.port).toBe(
      basePluginPagePort("e2e-pro"),
    )
    // The page's own fetch rides the same server with the page token.
    const api = `http://x/api/pages/_frame/${minted.token}/api/ping`
    const ping = await proxyPluginPageFrame(
      new Request(api, { headers: { origin: "null" } }),
      new URL(api),
      db,
      hub,
      server,
    )
    expect(await ping?.json()).toEqual({ pong: true, token: true })
    expect(spawns).toBe(1)
  })

  test("a slow cold start is a notice that reloads into the app, on one spawn", async () => {
    bootMs = 2_500
    const minted = mintPageFrameToken("u1", "e2e-pro")
    const document = `http://x${minted.frameUrl}`
    // The first load does not hold the navigation for the whole boot.
    const began = Date.now()
    const notice = await proxyPluginPageFrame(
      navigation(document),
      new URL(document),
      db,
      hub,
      server,
      { navHoldMs: 300 },
    )
    expect(Date.now() - began).toBeLessThan(2_000)
    expect(notice?.status).toBe(503)
    const shown = (await notice?.text()) ?? ""
    expect(shown).toContain("Starting E2E Pro…")
    expect(shown).toContain('<meta http-equiv="refresh" content="2">')
    // The page's fetch meanwhile is told to come back.
    const api = `http://x/api/pages/_frame/${minted.token}/api/ping`
    const early = await proxyPluginPageFrame(
      new Request(api, { headers: { origin: "null" } }),
      new URL(api),
      db,
      hub,
      server,
      { requestWaitMs: 100 },
    )
    expect(early?.status).toBe(503)
    // The reload the notice performs: the same start, now finished.
    await sleep(2_600)
    const loaded = await proxyPluginPageFrame(
      navigation(document),
      new URL(document),
      db,
      hub,
      server,
    )
    expect(loaded?.status).toBe(200)
    expect((await loaded?.text()) ?? "").toContain("REAL PAGE")
    // Never killed and respawned for having been slow.
    expect(spawns).toBe(1)
  })

  test("a server that dies on boot is reported at once, with the reason in its log", async () => {
    crash = true
    const began = Date.now()
    const failed = await proxyPluginPage(
      new Request("http://x/api/pages/e2e-pro/"),
      new URL("http://x/api/pages/e2e-pro/"),
      db,
      user,
      hub,
      server,
    )
    expect(Date.now() - began).toBeLessThan(3_000)
    expect(failed?.status).toBe(502)
    expect(await failed?.json()).toMatchObject({
      code: "plugin_page",
      error: expect.stringContaining("exited during startup"),
    })
    expect(spawns).toBe(1)
    // The log the error points at holds the boot failure.
    expect(readFileSync(join(home, "e2e-pro.log"), "utf8")).toContain(
      "boot failure (staged)",
    )
    // And asking again right away does not spawn again.
    const again = await proxyPluginPage(
      new Request("http://x/api/pages/e2e-pro/"),
      new URL("http://x/api/pages/e2e-pro/"),
      db,
      user,
      hub,
      server,
    )
    expect(again?.status).toBe(503)
    expect(await again?.json()).toMatchObject({
      code: "plugin_page_backoff",
      retryable: true,
    })
    expect(spawns).toBe(1)
  })

  test("the framed page gets window.openbot; its requests carry the conversation the frame names", async () => {
    const minted = mintPageFrameToken("u1", "e2e-pro")
    const document = `http://x${minted.frameUrl}?obthread=ses_1`
    const loaded = await proxyPluginPageFrame(
      navigation(document),
      new URL(document),
      db,
      hub,
      server,
    )
    const body = (await loaded?.text()) ?? ""
    // The bridge follows the storage shim and precedes the page's script;
    // this plugin declares no database, so there is none to reach.
    expect(body).toContain('window.__openBotBoot={"db":false}')
    const shimAt = body.indexOf('"open-bot-frame"')
    const bootAt = body.indexOf("window.__openBotBoot")
    const bridgeAt = body.indexOf('Object.defineProperty(window, "openbot"')
    expect(shimAt).toBeGreaterThan(0)
    expect(bootAt).toBeGreaterThan(shimAt)
    expect(bridgeAt).toBeGreaterThan(bootAt)
    expect(bridgeAt).toBeLessThan(body.indexOf("REAL PAGE"))
    // With a database declared, the bridge offers it.
    const withDatabase = {
      installedPlugin: () =>
        ({
          pluginId: "e2e-pro",
          enabled: true,
          manifest: {
            name: "E2E Pro",
            dashboard: {
              pages: { entry: "server.ts" },
              database: { tables: [{ name: "notes", columns: [] }] },
            },
          },
        }) as unknown as InstalledPlugin,
      getSetting: () => null,
    } as never
    const again = await proxyPluginPageFrame(
      navigation(document),
      new URL(document),
      withDatabase,
      hub,
      server,
    )
    expect(await again?.text()).toContain('window.__openBotBoot={"db":true}')

    // What the frame says it is for reaches its own page server — shaped.
    const echo = (headers: Record<string, string>) => {
      const api = `http://x/api/pages/_frame/${minted.token}/api/echo`
      return proxyPluginPageFrame(
        new Request(api, { headers: { origin: "null", ...headers } }),
        new URL(api),
        db,
        hub,
        server,
      ).then((response) => response?.json())
    }
    expect(
      await echo({
        "x-open-bot-thread": "ses_1",
        "x-open-bot-thread-title": "Notes%20de%20r%C3%A9union",
        "x-open-bot-thread-persona": "Assistant",
      }),
    ).toEqual({
      thread: "ses_1",
      title: "Notes%20de%20r%C3%A9union",
      persona: "Assistant",
    })
    // Not a thread id, not an id at all: nothing is said.
    expect(await echo({ "x-open-bot-thread": "two words" })).toEqual({
      thread: null,
      title: null,
      persona: null,
    })
    expect(await echo({})).toEqual({
      thread: null,
      title: null,
      persona: null,
    })
    // A title with no thread is not a conversation.
    expect(await echo({ "x-open-bot-thread-title": "alone" })).toEqual({
      thread: null,
      title: null,
      persona: null,
    })
    expect(spawns).toBe(1)
  })
})
