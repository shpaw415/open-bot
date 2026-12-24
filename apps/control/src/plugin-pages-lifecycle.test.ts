// Page-server lifecycle: the cold start a slow server needs, and the
// always-on servers that never pay it on a request. The desktop is a mock
// (shell execs and /healthz answers are staged); the two scripts that touch
// processes run against the real `sh` and a real process of this host.
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InstalledPlugin, User } from "@open-bot/db"
import * as dockerModule from "./docker"
import { HttpError, httpErrorResponse, RetryableError } from "./http-error"
import {
  basePluginPagePort,
  clearPluginPageState,
  ensurePluginPageServer,
  isPageNavigation,
  killPageServerScript,
  launchPluginPageServer,
  liveRecordedPortsScript,
  mintPageFrameToken,
  pageFilesScript,
  pageServerCommand,
  pageStateFor,
  pluginPageRuntime,
  pluginPageSummaries,
  proxyPluginPage,
  proxyPluginPageFrame,
  restartPluginPageServer,
  rotatePluginPageOwnerToken,
  schedulePluginPageRestart,
  startAlwaysOnPages,
  startPluginPageSupervisor,
  stopPluginPageServer,
  sweepIdlePluginPageServers,
  sweepPageServers,
  withPluginPageUpdate,
} from "./plugin-pages"
import * as shellModule from "./shell"

type ShResult = { code: number; stdout: string; stderr: string }
const shCalls: string[][] = []
// What a real desktop answers when nothing is wrong: the liveness script
// gets its word, a loopback probe gets "connection refused", the rest
// nothing. A test replaces it to stage the desktop's files.
const quietResponder = (args: string[]): ShResult => {
  const command = String(args.at(-1))
  if (command.startsWith("pid=$(cat "))
    return { code: 0, stdout: "alive\n", stderr: "" }
  if (command.includes("curl ")) return { code: 7, stdout: "", stderr: "" }
  return { code: 0, stdout: "", stderr: "" }
}
let shResponder: (args: string[]) => ShResult | Promise<ShResult> =
  quietResponder
let phase = "running"
let wakeDesktopCalls = 0
// How many times a start's wait resolved its server's address (a docker
// inspect on a real desktop) and whether the plugin boot re-apply is
// running for every desktop.
let endpointCalls = 0
let setupInFlight = false
let healthAnswer: () => Response | Promise<Response> = () => new Response("ok")
const pageAnswer: () => Response | Promise<Response> = () =>
  new Response("<!doctype html><html><body>S</body></html>", {
    headers: { "content-type": "text/html; charset=utf-8" },
  })
mock.module("./shell", () => ({
  ...shellModule,
  docker: async () => "ob-oc-u1 running",
  sh: async (args: string[]) => {
    shCalls.push(args)
    return shResponder(args)
  },
}))
mock.module("./docker", () => ({
  ...dockerModule,
  desktopPhase: async () => phase,
  endpoint: async () => {
    endpointCalls += 1
    return "http://opencode:4740"
  },
  pluginSetupInFlight: () => setupInFlight,
}))
mock.module("./desktop-wake", () => ({
  wakeDesktop: async () => {
    wakeDesktopCalls += 1
    phase = "running"
    return true
  },
}))
// The mock replaces the global fetch for this file's tests only: left in
// place it would answer every later test file's real HTTP calls.
const realFetch = globalThis.fetch
const stagedFetch = (async (input: RequestInfo | URL) =>
  String(input).endsWith("/healthz")
    ? healthAnswer()
    : pageAnswer()) as unknown as typeof fetch
beforeEach(() => {
  globalThis.fetch = stagedFetch
})

const PAGES = "/home/agent/.open-bot/pages"
const row = (pages: Record<string, unknown> = {}, pluginId = "stock-pro") =>
  ({
    pluginId,
    enabled: true,
    manifest: {
      name: pluginId === "stock-pro" ? "Stock Pro" : pluginId,
      dashboard: { pages: { entry: "server.ts", ...pages } },
    },
  }) as unknown as InstalledPlugin
const fakeDb = (installed: InstalledPlugin[]) =>
  ({
    installedPlugin: (_userId: string, pluginId: string) =>
      installed.find((plugin) => plugin.pluginId === pluginId) ?? null,
    getSetting: () => null,
  }) as never
const spawns = () => shCalls.filter((args) => args.includes("-d")).length
const termKills = () =>
  shCalls.filter((args) => String(args.at(-1)).includes("pkill -TERM -x -f"))
    .length
type Refusal = {
  status: number
  code: string
  message: string
  retryAfter: number
}
// The error a promise rejected with. A promise that resolved instead yields
// null: the test wanted a refusal, and reading it then fails loudly.
const refused = (promise: Promise<unknown>): Promise<Refusal> =>
  promise.then(
    () => null as unknown as Refusal,
    (error: unknown) => error as Refusal,
  )
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
function reset() {
  clearPluginPageState()
  shCalls.length = 0
  shResponder = quietResponder
  phase = "running"
  wakeDesktopCalls = 0
  endpointCalls = 0
  setupInFlight = false
  healthAnswer = () => new Response("ok")
}

afterEach(() => {
  globalThis.fetch = realFetch
  reset()
  setSystemTime()
})

describe("page-server cold start", () => {
  test("a lazy start cannot revive an old payload during installation, even if the install fails", async () => {
    await expect(withPluginPageUpdate("u1", "stock-pro", async () => {
      const blocked = await refused(ensurePluginPageServer("u1", row()))
      expect(blocked).toMatchObject({ status: 503, code: "plugin_page_starting" })
      const forced = await refused(restartPluginPageServer("u1", row()))
      expect(forced).toMatchObject({ status: 503, code: "plugin_page_starting" })
      expect(spawns()).toBe(0)
      throw new Error("install failed")
    })).rejects.toThrow("install failed")
    await ensurePluginPageServer("u1", row())
    expect(spawns()).toBe(1)
  })

  test("a request arriving during a cold start adopts it instead of restarting the server", async () => {
    reset()
    const readyAt = Date.now() + 1_200
    healthAnswer = () =>
      Date.now() >= readyAt
        ? new Response("ok")
        : Promise.reject(new Error("connection refused"))
    // The request that triggers the start loses patience first: it is told
    // the server is starting, which is not a failure.
    const impatient = await refused(
      ensurePluginPageServer("u1", row(), undefined, { waitMs: 300 }),
    )
    expect(impatient).toBeInstanceOf(RetryableError)
    expect(impatient).toMatchObject({
      status: 503,
      code: "plugin_page_starting",
      retryable: true,
    })
    // The next request is served by the same spawn — the one that was
    // killed and replaced on its deterministic port before.
    const port = await ensurePluginPageServer("u1", row(), undefined, {
      waitMs: 5_000,
    })
    expect(port).toBe(basePluginPagePort("stock-pro"))
    expect(spawns()).toBe(1)
    expect(termKills()).toBe(1)
    expect(pageStateFor("u1", "stock-pro")?.port).toBe(port)
  })

  test("a start past its budget fails for good, is stopped, and the next attempts back off", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const slow = row({ startTimeoutSeconds: 1 })
    const started = Date.now()
    const failed = await refused(
      ensurePluginPageServer("u1", slow, undefined, { waitMs: 5_000 }),
    )
    // The server's 1 s budget ended the wait, not the request's 5 s.
    expect(Date.now() - started).toBeLessThan(4_000)
    expect(failed).toBeInstanceOf(HttpError)
    expect(failed).not.toBeInstanceOf(RetryableError)
    expect(failed).toMatchObject({ status: 502, code: "plugin_page" })
    expect(failed.message).toContain("did not come up within 1s")
    expect(failed.message).toContain("dashboard.pages.startTimeoutSeconds")
    expect(spawns()).toBe(1)
    // The server that never answered is not left holding its port.
    const spawnAt = shCalls.findIndex((args) => args.includes("-d"))
    const stopAt = shCalls.findIndex(
      (args, index) =>
        index > spawnAt && String(args.at(-1)).includes("pkill -KILL -x -f"),
    )
    expect(stopAt).toBeGreaterThan(spawnAt)
    // Right after: retryable, and nothing is spawned again.
    const backing = await refused(ensurePluginPageServer("u1", slow))
    expect(backing).toMatchObject({
      status: 503,
      code: "plugin_page_backoff",
      retryable: true,
    })
    expect(backing.retryAfter).toBeGreaterThanOrEqual(1)
    expect(backing.retryAfter).toBeLessThanOrEqual(5)
    expect(spawns()).toBe(1)
    // An explicit restart is a decision: it skips the backoff.
    const forced = await refused(
      restartPluginPageServer("u1", slow, undefined, { waitMs: 2_000 }),
    )
    expect(forced).toMatchObject({ code: "plugin_page" })
    expect(spawns()).toBe(2)
    // The explicit stop started the count over: the failure that followed
    // is a first one, and backs off like one.
    const again = await refused(ensurePluginPageServer("u1", slow))
    expect(again).toMatchObject({ code: "plugin_page_backoff" })
    expect(again.retryAfter).toBeGreaterThanOrEqual(1)
    expect(again.retryAfter).toBeLessThanOrEqual(5)
  })

  test("a server that exits during startup fails fast instead of holding its whole budget", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    shResponder = (args) =>
      String(args.at(-1)).startsWith("pid=$(cat ")
        ? { code: 0, stdout: "dead\n", stderr: "" }
        : quietResponder(args)
    const started = Date.now()
    const failed = await refused(
      ensurePluginPageServer("u1", row(), undefined, { waitMs: 5_000 }),
    )
    expect(Date.now() - started).toBeLessThan(2_500)
    expect(failed).toMatchObject({ status: 502, code: "plugin_page" })
    expect(failed.message).toContain("exited during startup")
    expect(pageStateFor("u1", "stock-pro")).toBeNull()
  })

  test("a server that answers is never reported as exited, whatever its pid file says", async () => {
    reset()
    // Something answers on the port, but the pid file does not name the
    // recorded command: a foreign server holding the port, not an exit.
    shResponder = (args) =>
      String(args.at(-1)).startsWith("pid=$(cat ")
        ? { code: 0, stdout: "dead\n", stderr: "" }
        : quietResponder(args)
    const failed = await refused(
      ensurePluginPageServer("u1", row({ startTimeoutSeconds: 1 })),
    )
    expect(failed).toMatchObject({ status: 502, code: "plugin_page" })
    expect(failed.message).not.toContain("exited during startup")
    expect(failed.message).toContain("did not come up within 1s")
  })

  test("a /healthz that answers 503 keeps the start waiting until the server can serve", async () => {
    reset()
    let warm = true
    healthAnswer = () =>
      warm ? new Response("starting", { status: 503 }) : new Response("ok")
    const starting = await refused(
      ensurePluginPageServer("u1", row(), undefined, { waitMs: 400 }),
    )
    expect(starting).toMatchObject({
      status: 503,
      code: "plugin_page_starting",
    })
    expect(pageStateFor("u1", "stock-pro")).toBeNull()
    warm = false
    expect(await ensurePluginPageServer("u1", row())).toBe(
      basePluginPagePort("stock-pro"),
    )
    expect(spawns()).toBe(1)
    // Once in service the plugin owns what it answers: a 503 from an
    // established server is served through, never a reason to respawn it
    // (past the health cache, so the probe is real).
    setSystemTime(Date.now() + 6_000)
    warm = true
    const served = await proxyPluginPage(
      new Request("http://x/api/pages/stock-pro/"),
      new URL("http://x/api/pages/stock-pro/"),
      fakeDb([row()]),
      { id: "u1" } as unknown as User,
      { emit() {} } as never,
      { upgrade: () => false } as never,
    )
    expect(served?.status).toBe(200)
    expect(spawns()).toBe(1)
  })

  test("a server that only ever answers 503 is reported as warming up, at its budget", async () => {
    reset()
    healthAnswer = () => new Response("starting", { status: 503 })
    const failed = await refused(
      ensurePluginPageServer("u1", row({ startTimeoutSeconds: 1 })),
    )
    expect(failed).toMatchObject({
      status: 502,
      code: "plugin_page_warming",
    })
    expect(failed.message).toContain("/healthz answers 503")
  })

  test("a waiter is told the server is restarting when a stop ends the start under it", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const waiting = refused(
      ensurePluginPageServer("u1", row(), undefined, { waitMs: 8_000 }),
    )
    await sleep(450)
    await stopPluginPageServer("u1", "stock-pro")
    const outcome = await waiting
    expect(outcome).toMatchObject({
      status: 503,
      code: "plugin_page_starting",
    })
    expect(outcome.message).toContain("restarting")
    expect(pageStateFor("u1", "stock-pro")).toBeNull()
  })
})

describe("page-server adoption", () => {
  const token = "a".repeat(64)
  const owner = "b".repeat(64)
  // What a previous control lifetime left on the desktop: a live server's
  // pid, its command line, the tokens, and its port.
  const files =
    (pidWord: string) =>
    (args: string[]): ShResult =>
      String(args.at(-1)).startsWith(
        `printf '%s\\n' "$(cat '${PAGES}/stock-pro.pid'`,
      )
        ? {
            code: 0,
            stdout: `69068\nbun run /usr/local/bin/ob-plugin-stock-pro-server.ts\n${token}\n${owner}\n4740\n${pidWord}\n`,
            stderr: "",
          }
        : quietResponder(args)

  test("the read of the previous run carries the liveness verdict", () => {
    const script = pageFilesScript(`${PAGES}/stock-pro`)
    // Six lines: pid, command line, the two tokens, the port, the verdict —
    // each file as exactly one line whatever it ends with (the pid file
    // ends with a newline; the others do not).
    for (const suffix of ["pid", "cmd", "token", "owner-token", "port"]) {
      expect(script).toContain(
        `printf '%s\\n' "$(cat '${PAGES}/stock-pro.${suffix}' 2>/dev/null || true)"`,
      )
    }
    expect(script).toContain(
      `tr '\\0' '\\n' 2>/dev/null < /proc/$pid/environ | grep -Fxq "OPEN_BOT_PAGE_OWNER_TOKEN=$owner"`,
    )
    expect(script).toContain("else echo unknown; fi")
    expect(script).toContain("/opt/open-bot/plugin-server-tsconfig.json")
    expect(script.trimEnd().endsWith("&& echo 1 || echo 0")).toBe(true)

    // Cold-start regression check: when no .pid file exists, line 6 is
    // "unknown" AND line 7 still runs (never short-circuited by exit 0).
    const cold = Bun.spawnSync(["sh", "-c", pageFilesScript("/nonexistent/ob-cold-test")])
    expect(cold.exitCode).toBe(0)
    const coldLines = cold.stdout.toString().split("\n")
    expect(coldLines[5]).toBe("unknown")
    expect(coldLines[6] === "0" || coldLines[6] === "1").toBe(true)
  })

  test("stale un-recycled desktop fails closed for minApiVersion >= 1.1.0 before adoption", async () => {
    reset()
    shResponder = files("alive")
    const v11Row = {
      ...row(),
      manifest: {
        compatibility: { minApiVersion: "1.1.0" },
        dashboard: { pages: { entry: "server.ts" } },
      },
      applied: { usesPluginServer: true },
    } as unknown as InstalledPlugin
    await expect(ensurePluginPageServer("u1", v11Row)).rejects.toThrow(
      /desktop image update required/,
    )
    expect(spawns()).toBe(0)
  })

  test("a server a previous control lifetime left running is adopted, not restarted", async () => {
    reset()
    shResponder = files("alive")
    expect(await ensurePluginPageServer("u1", row())).toBe(4740)
    expect(spawns()).toBe(0)
    expect(termKills()).toBe(0)
    expect(pageStateFor("u1", "stock-pro")).toMatchObject({
      port: 4740,
      token,
      ownerToken: owner,
    })
  })

  test("a pid that is no longer the recorded server is not adopted", async () => {
    reset()
    shResponder = files("dead")
    const port = await ensurePluginPageServer("u1", row())
    expect(port).toBe(basePluginPagePort("stock-pro"))
    expect(spawns()).toBe(1)
    // The tokens survive the restart, so direct clients keep working.
    const spawn = shCalls.find((args) => args.includes("-d")) ?? []
    expect(spawn).toContain(`OPEN_BOT_PAGE_TOKEN=${token}`)
    expect(spawn).toContain(`OPEN_BOT_PAGE_OWNER_TOKEN=${owner}`)
  })

  test("a server still warming up from a previous lifetime is waited on, not replaced", async () => {
    reset()
    shResponder = files("alive")
    healthAnswer = () => new Response("starting", { status: 503 })
    expect(await launchPluginPageServer("u1", row())).toBe("starting")
    expect(spawns()).toBe(0)
    healthAnswer = () => new Response("ok")
    expect(await ensurePluginPageServer("u1", row())).toBe(4740)
    expect(spawns()).toBe(0)
  })
})

describe("page-server stop and port scripts", () => {
  test.skipIf(process.platform !== "linux")(
    "the stop script signals the pidfile pid only while it carries the server's mark",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "ob-page-stop-"))
      const base = join(dir, "stock-pro")
      const owner = "f".repeat(64)
      // The control plane's spawn env: the owner token is the server's mark.
      const spawn = () =>
        Bun.spawn(["sleep", "9871"], {
          stdout: "ignore",
          stderr: "ignore",
          env: { ...process.env, OPEN_BOT_PAGE_OWNER_TOKEN: owner },
        })
      const cmdline = (pid: number) => readFileSync(`/proc/${pid}/cmdline`)
      try {
        let child = spawn()
        while (!cmdline(child.pid as number).length) await sleep(20)
        // A pid file that outlived its server (a desktop restart keeps the
        // home volume and starts pids over): the number now belongs to a
        // process that is not the server, and it must survive the stop —
        // whatever the token file beside it says.
        writeFileSync(`${base}.pid`, String(child.pid))
        writeFileSync(`${base}.owner-token`, "e".repeat(64))
        writeFileSync(
          `${base}.cmd`,
          "bun run /usr/local/bin/ob-plugin-stock-pro-server.ts",
        )
        writeFileSync(`${base}.port`, "4740")
        const began = Date.now()
        const stranger = Bun.spawnSync([
          "sh",
          "-c",
          killPageServerScript(base, true),
        ])
        expect(stranger.exitCode).toBe(0)
        // A stranger is not waited on for the 3 s a stopping server is.
        expect(Date.now() - began).toBeLessThan(1_500)
        expect(alive(child.pid as number)).toBe(true)
        // The same process, now named by a token it does carry: the stop
        // removes it — and that is the stop, not the token file being read.
        child.kill()
        await child.exited
        child = spawn()
        while (!cmdline(child.pid as number).length) await sleep(20)
        // The stop removed the files; the record is written again.
        writeFileSync(`${base}.pid`, String(child.pid))
        writeFileSync(`${base}.owner-token`, owner)
        writeFileSync(`${base}.port`, "4740")
        Bun.spawnSync(["sh", "-c", killPageServerScript(base, true)])
        const gone = await Promise.race([
          child.exited.then(() => true),
          sleep(2_000).then(() => false),
        ])
        expect(gone).toBe(true)
        expect(alive(child.pid as number)).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  test.skipIf(process.platform !== "linux")(
    "a recorded port is taken only by a live process that carries its server's mark",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "ob-page-ports-"))
      const owner = "a".repeat(64)
      // The control plane's spawn env: the owner token is the server's mark.
      const spawn = (marked: boolean) =>
        Bun.spawn(["sleep", "9872"], {
          stdout: "ignore",
          stderr: "ignore",
          env: marked
            ? { ...process.env, OPEN_BOT_PAGE_OWNER_TOKEN: owner }
            : process.env,
        })
      const ready = async (pid: number) => {
        while (!readFileSync(`/proc/${pid}/cmdline`).length) await sleep(20)
      }
      const taken = () => {
        const out = Bun.spawnSync(["sh", "-c", liveRecordedPortsScript(dir)])
        return out.exitCode === 0 ? out.stdout.toString().trim() : "exit!"
      }
      const children: ReturnType<typeof spawn>[] = []
      try {
        // Nothing recorded: the glob stays literal and nothing is claimed.
        expect(taken()).toBe("")
        const marked = spawn(true)
        children.push(marked)
        await ready(marked.pid as number)
        writeFileSync(join(dir, "live.port"), "4741")
        writeFileSync(join(dir, "live.pid"), String(marked.pid))
        writeFileSync(join(dir, "live.owner-token"), owner)
        // A recording whose server is gone is not a claim.
        writeFileSync(join(dir, "gone.port"), "4742")
        writeFileSync(join(dir, "gone.pid"), "99999999")
        writeFileSync(join(dir, "gone.owner-token"), owner)
        writeFileSync(join(dir, "loose.port"), "4743")
        // A desktop restart keeps the pid files and starts the numbers
        // over: a live process that does not carry the mark is not the
        // server, however alive it is — counting it moved the real server
        // off its deterministic port.
        const stranger = spawn(false)
        children.push(stranger)
        await ready(stranger.pid as number)
        writeFileSync(join(dir, "reused.port"), "4744")
        writeFileSync(join(dir, "reused.pid"), String(stranger.pid))
        writeFileSync(join(dir, "reused.owner-token"), owner)
        // The mark is read from the process, never inferred: no token file,
        // no claim.
        const unrecorded = spawn(true)
        children.push(unrecorded)
        await ready(unrecorded.pid as number)
        writeFileSync(join(dir, "unrecorded.port"), "4745")
        writeFileSync(join(dir, "unrecorded.pid"), String(unrecorded.pid))
        expect(taken()).toBe("4741")
      } finally {
        for (const child of children) child.kill()
        await Promise.all(children.map((child) => child.exited))
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

describe("page-server files on a real process", () => {
  test.skipIf(process.platform !== "linux")(
    "what the spawn writes reads back as one record, with a live verdict for the real command line",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "ob-page-files-"))
      const base = join(dir, "stock-pro")
      const entry = join(dir, "server.ts")
      // A fresh port per run: a server an earlier run leaked would answer
      // the readiness probe in this one's place.
      const port = 20_000 + Math.floor(Math.random() * 20_000)
      const token = "c".repeat(64)
      const owner = "d".repeat(64)
      writeFileSync(
        entry,
        "Bun.serve({ port: Number(process.env.OPEN_BOT_PAGE_PORT), fetch() { return new Response('ok') } })\n",
      )
      try {
        // The control plane's exact spawn: a detached `sh -c <wrapper>` whose
        // shell is replaced by bun, so the recorded pid is the server's.
        const child = Bun.spawn(
          [
            "sh",
            "-c",
            pageServerCommand({
              pidFile: base,
              token,
              ownerToken: owner,
              port,
              bin: entry,
            }),
          ],
          {
            stdout: "ignore",
            stderr: "ignore",
            env: {
              ...process.env,
              OPEN_BOT_PAGE_PORT: String(port),
              OPEN_BOT_PAGE_OWNER_TOKEN: owner,
            },
          },
        )
        let up = false
        for (let i = 0; i < 100 && !up; i++) {
          await sleep(50)
          // The real network, not the staged fetch of the other tests.
          up = await realFetch(`http://127.0.0.1:${port}/healthz`)
            .then((res) => res.ok)
            .catch(() => false)
        }
        expect(up).toBe(true)
        const read = Bun.spawnSync(["sh", "-c", pageFilesScript(base)])
        expect(read.exitCode).toBe(0)
        const lines = read.stdout.toString().split("\n")
        expect(lines.slice(0, 6)).toEqual([
          String(child.pid),
          `bun --install=disable run ${entry}`,
          token,
          owner,
          String(port),
          "alive",
        ])
        expect(lines[6] === "0" || lines[6] === "1").toBe(true)
        Bun.spawnSync(["sh", "-c", killPageServerScript(base, true)])
        const gone = await Promise.race([
          child.exited.then(() => true),
          sleep(2_000).then(() => false),
        ])
        expect(gone).toBe(true)
      } finally {
        // Also on a failed assertion: a server left running would hold its
        // port and answer for the next run's.
        Bun.spawnSync(["sh", "-c", killPageServerScript(base, true)])
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

describe("page-server answers while starting", () => {
  const hub = { emit() {} } as never
  const server = { upgrade: () => false } as never
  const navigation = (path: string) =>
    new Request(path, {
      headers: {
        accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        origin: "null",
        "sec-fetch-dest": "iframe",
        "sec-fetch-mode": "navigate",
      },
    })
  const pageFetch = (path: string) =>
    new Request(path, {
      headers: {
        accept: "application/json",
        origin: "null",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
      },
    })

  test("only a document being loaded is answered with a page", () => {
    expect(isPageNavigation(navigation("http://x/"))).toBe(true)
    expect(isPageNavigation(pageFetch("http://x/"))).toBe(false)
    // Without Fetch Metadata the accepted type decides.
    expect(
      isPageNavigation(
        new Request("http://x/", { headers: { accept: "text/html,*/*" } }),
      ),
    ).toBe(true)
    expect(isPageNavigation(new Request("http://x/"))).toBe(false)
    // A form POST is not turned into a page: its body would be lost.
    expect(
      isPageNavigation(
        new Request("http://x/", {
          method: "POST",
          headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
        }),
      ),
    ).toBe(false)
  })

  test("passive documents, subrequests and all keepalives leave a sleeping desktop alone", async () => {
    reset()
    phase = "sleeping"
    const db = fakeDb([row()])
    for (const passive of [true, false]) {
      const { token } = mintPageFrameToken("u1", "stock-pro", "/", Date.now(), undefined, passive)
      const url = `http://x/api/pages/_frame/${token}/?passive=false`
      const requests = [new Request(url, { method: "HEAD" })]
      if (passive) requests.push(navigation(url), new Request(url, { method: "POST" }))
      for (const req of requests) {
        const res = await proxyPluginPageFrame(req, new URL(url), db, hub, server)
        expect(res?.status).toBe(503)
      }
    }
    expect(wakeDesktopCalls).toBe(0)
  })

  test("a navigation waiting on a cold start gets a notice that reloads itself; fetches get JSON", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const token = mintPageFrameToken("u1", "stock-pro").token
    const db = fakeDb([row()])
    const document = `http://x/api/pages/_frame/${token}/`
    const first = await proxyPluginPageFrame(
      navigation(document),
      new URL(document),
      db,
      hub,
      server,
      { navHoldMs: 0 },
    )
    expect(first?.status).toBe(503)
    expect(first?.headers.get("content-type")).toContain("text/html")
    expect(first?.headers.get("retry-after")).toBe("2")
    expect(first?.headers.get("cache-control")).toBe("no-store")
    // The frame's own headers still ride on the control plane's answer.
    expect(first?.headers.get("access-control-allow-origin")).toBe("null")
    expect(first?.headers.get("x-open-bot-build")).toBeTruthy()
    const body = (await first?.text()) ?? ""
    expect(body).toContain("Starting Stock Pro…")
    expect(body).toContain('<meta http-equiv="refresh" content="2">')
    expect(body).not.toContain("<script")

    const api = `http://x/api/pages/_frame/${token}/api/items`
    const fetched = await proxyPluginPageFrame(
      pageFetch(api),
      new URL(api),
      db,
      hub,
      server,
      { navHoldMs: 0, requestWaitMs: 300 },
    )
    expect(fetched?.status).toBe(503)
    expect(fetched?.headers.get("content-type")).toContain("application/json")
    expect(fetched?.headers.get("retry-after")).toBe("2")
    // A cold start's answer is this request's, not a resource: a proxy in
    // front of the instance must not store it and replay it (#403).
    expect(fetched?.headers.get("cache-control")).toBe("no-store")
    expect(await fetched?.json()).toMatchObject({
      code: "plugin_page_starting",
      retryable: true,
      retryAfter: 2,
    })
    // Both asked while one start was under way: one spawn.
    expect(spawns()).toBe(1)
  })

  test("a start that failed is shown once with its reason and a Retry link, never reloaded", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const failed = await refused(
      ensurePluginPageServer("u1", row({ startTimeoutSeconds: 1 })),
    )
    expect(failed).toMatchObject({ code: "plugin_page" })
    const token = mintPageFrameToken("u1", "stock-pro").token
    const document = `http://x/api/pages/_frame/${token}/?lang=fr`
    const db = fakeDb([row({ startTimeoutSeconds: 1 })])
    const shown = await proxyPluginPageFrame(
      navigation(document),
      new URL(document),
      db,
      hub,
      server,
      { navHoldMs: 0 },
    )
    expect(shown?.status).toBe(503)
    expect(shown?.headers.get("retry-after")).toBeTruthy()
    const body = (await shown?.text()) ?? ""
    expect(body).toContain("Stock Pro did not start")
    expect(body).toContain("did not come up")
    expect(body).not.toContain('http-equiv="refresh"')
    // Retry is the frame's own address.
    expect(body).toContain(`href="/api/pages/_frame/${token}/?lang=fr"`)
    const api = `http://x/api/pages/_frame/${token}/api/items`
    const fetched = await proxyPluginPageFrame(
      pageFetch(api),
      new URL(api),
      db,
      hub,
      server,
      { navHoldMs: 0, requestWaitMs: 300 },
    )
    expect(await fetched?.json()).toMatchObject({
      code: "plugin_page_backoff",
      retryable: true,
    })
    // Nothing was spawned again by asking.
    expect(spawns()).toBe(1)
  })

  test("the direct proxy answers a failed start as JSON, without a hang", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const db = fakeDb([row({ startTimeoutSeconds: 1 })])
    const fetched = await proxyPluginPage(
      new Request("http://x/api/pages/stock-pro/api/items"),
      new URL("http://x/api/pages/stock-pro/api/items"),
      db,
      { id: "u1" } as unknown as User,
      hub,
      server,
    )
    expect(fetched?.status).toBe(502)
    expect(await fetched?.json()).toMatchObject({ code: "plugin_page" })
    // A document opened straight at the proxy gets the notice instead.
    const document = "http://x/api/pages/stock-pro/"
    const shown = await proxyPluginPage(
      navigation(document),
      new URL(document),
      db,
      { id: "u1" } as unknown as User,
      hub,
      server,
    )
    expect(shown?.headers.get("content-type")).toContain("text/html")
    expect(await shown?.text()).toContain("Stock Pro did not start")
  })

  test("a retryable refusal carries its retry hint in body and header", async () => {
    const retryable = httpErrorResponse(
      new RetryableError(503, "starting", "plugin_page_starting", 7),
    )
    expect(retryable.headers.get("retry-after")).toBe("7")
    expect(await retryable.json()).toMatchObject({
      retryable: true,
      retryAfter: 7,
    })
    const plain = httpErrorResponse(
      new HttpError(502, "did not come up", "plugin_page"),
    )
    expect(plain.headers.get("retry-after")).toBeNull()
  })

  // A cold start answers through httpErrorResponse on every surface, the
  // public /hooks included, where a proxy may sit in front of the instance
  // and replay whatever carries no policy (#403). Every answer of a start
  // that did not finish is uncacheable; a retryable one keeps its hint.
  test("every cold-start answer is no-store, and a retryable one keeps retry-after", () => {
    const answers: [unknown, string | null][] = [
      [new RetryableError(503, "starting", "plugin_page_starting", 2), "2"],
      [new RetryableError(503, "backing off", "plugin_page_backoff", 9), "9"],
      [new HttpError(502, "desktop is asleep", "plugin_page_desktop"), null],
      [new HttpError(502, "did not come up", "plugin_page"), null],
      [new HttpError(502, "warming", "plugin_page_warming"), null],
      [new HttpError(502, "loopback", "plugin_page_loopback"), null],
    ]
    for (const [error, retryAfter] of answers) {
      const res = httpErrorResponse(error)
      expect(res.headers.get("cache-control"), String(error)).toBe("no-store")
      expect(res.headers.get("retry-after"), String(error)).toBe(retryAfter)
    }
  })
})

describe("always-on page servers", () => {
  test("the idle sweep never stops an always-on server", async () => {
    reset()
    const now = Date.now()
    await ensurePluginPageServer("u1", row({ alwaysOn: true }, "portal-pro"))
    await ensurePluginPageServer("u1", row({}, "lazy-pro"))
    setSystemTime(now + 14 * 60 * 1000)
    await sweepIdlePluginPageServers()
    expect(pageStateFor("u1", "portal-pro")).not.toBeNull()
    expect(pageStateFor("u1", "lazy-pro")).toBeNull()
  })

  test("the supervisor only loads plugin manifests for running desktops", async () => {
    reset()
    const loaded: string[] = []
    const db = {
      enabledPluginUsers: () => [
        ...Array.from({ length: 1000 }, (_, i) => ({ userId: `sleeping${i}` })),
        { userId: "u1" },
      ],
      installedPlugins: (id: string) => {
        loaded.push(id)
        return []
      },
    } as never
    const hub = { emit() {} } as never
    startPluginPageSupervisor(db, hub)
    await sweepPageServers(hub)
    expect(loaded).toEqual(["u1"])
  })

  test("the supervisor keeps always-on servers up and never wakes a desktop for them", async () => {
    reset()
    const db = {
      enabledPluginUsers: () => [{ userId: "u1" }],
      installedPlugins: (userId: string) =>
        userId === "u1"
          ? [row({ alwaysOn: true }, "portal-pro"), row({}, "lazy-pro")]
          : [],
    } as never
    const hub = { emit() {} } as never
    startPluginPageSupervisor(db, hub)
    await sweepPageServers(hub)
    expect(pageStateFor("u1", "portal-pro")).not.toBeNull()
    expect(pageStateFor("u1", "lazy-pro")).toBeNull()
    expect(spawns()).toBe(1)

    // The server dies: the next tick brings it back.
    setSystemTime(Date.now() + 6_000)
    let dead = true
    healthAnswer = () => {
      if (dead) {
        dead = false
        return Promise.reject(new Error("connection refused"))
      }
      return new Response("ok")
    }
    await sweepPageServers(hub)
    expect(spawns()).toBe(2)
    expect(pageStateFor("u1", "portal-pro")).not.toBeNull()

    // A sleeping desktop is left alone: nothing is started, nothing woken.
    setSystemTime(Date.now() + 6_000)
    await stopPluginPageServer("u1", "portal-pro")
    phase = "sleeping"
    await sweepPageServers(hub)
    expect(spawns()).toBe(2)
    expect(wakeDesktopCalls).toBe(0)
  })

  test("a server that cannot boot is retried at backoff pace, never on every tick", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const portal = row({ alwaysOn: true, startTimeoutSeconds: 1 })
    const db = {
      enabledPluginUsers: () => [{ userId: "u1" }],
      installedPlugins: () => [portal],
    } as never
    const hub = { emit() {} } as never
    startPluginPageSupervisor(db, hub)
    // The tick waits past the 1 s budget, ends the start, and records why.
    await sweepPageServers(hub)
    expect(spawns()).toBe(1)
    // Right after, inside the backoff: the tick spawns nothing.
    await sweepPageServers(hub)
    expect(spawns()).toBe(1)
    // Past the backoff the next launch is allowed again. (The clock is
    // frozen from here, so this is the launch alone — the tick would then
    // wait on a deadline the frozen clock never reaches.)
    setSystemTime(Date.now() + 6_000)
    expect(await launchPluginPageServer("u1", portal)).toBe("starting")
    expect(spawns()).toBe(2)
    // Jumped past this attempt's budget: the tick ends it, and the second
    // failure in a row backs off for twice as long.
    setSystemTime(Date.now() + 2_000)
    await sweepPageServers(hub)
    expect(spawns()).toBe(2)
    const doubled = await refused(launchPluginPageServer("u1", portal))
    expect(doubled).toMatchObject({ code: "plugin_page_backoff" })
    expect(doubled.retryAfter).toBeGreaterThanOrEqual(6)
    expect(doubled.retryAfter).toBeLessThanOrEqual(10)
  })

  test("desktop start brings up the always-on servers without waiting for them", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const db = {
      installedPlugins: () => [
        row({ alwaysOn: true }, "portal-pro"),
        row({}, "lazy-pro"),
      ],
    } as never
    await startAlwaysOnPages(db, "u1")
    expect(spawns()).toBe(1)
    const spawn = shCalls.find((args) => args.includes("-d")) ?? []
    expect(String(spawn.join(" "))).toContain("ob-plugin-portal-pro-server.ts")
    expect(pageStateFor("u1", "portal-pro")).toBeNull()
  })

  test("a settings save restarts an always-on server that is still starting", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const portal = row({ alwaysOn: true, startTimeoutSeconds: 1 }, "portal-pro")
    const starting = await refused(
      ensurePluginPageServer("u1", portal, undefined, { waitMs: 300 }),
    )
    expect(starting).toMatchObject({ code: "plugin_page_starting" })
    schedulePluginPageRestart(
      { installedPlugin: () => portal } as never,
      "u1",
      portal,
    )
    await sleep(3_600)
    // The start that booted from the config as it was before the save was
    // replaced by one that reads the saved file.
    expect(spawns()).toBe(2)
  })

  test("status says whether a server is always on and whether it is starting", async () => {
    reset()
    const lazy = row({}, "lazy-pro")
    const portal = row({ alwaysOn: true }, "portal-pro")
    const summaries = await pluginPageSummaries(
      {
        installedPlugins: () => [lazy, portal],
      } as never,
      { id: "u1" } as unknown as User,
    )
    expect(summaries.pages.map((page) => page.pluginId)).toEqual([
      "lazy-pro",
      "portal-pro",
    ])
    expect(summaries.pages[0]).toMatchObject({
      alwaysOn: false,
      starting: false,
      running: false,
    })
    expect(summaries.pages[1]).toMatchObject({ alwaysOn: true, running: false })

    const plain = await pluginPageRuntime("u1", "lazy-pro")
    expect(plain).not.toHaveProperty("alwaysOn")
    const pages = (plugin: InstalledPlugin) =>
      (plugin.manifest as never as { dashboard: { pages: never } }).dashboard
        .pages
    const idle = await pluginPageRuntime("u1", "portal-pro", pages(portal))
    expect(idle).toMatchObject({
      alwaysOn: true,
      starting: false,
      running: false,
    })
    expect(idle.note).toContain("always-on page server is not running")

    healthAnswer = () => Promise.reject(new Error("connection refused"))
    await refused(
      ensurePluginPageServer("u1", portal, undefined, { waitMs: 0 }),
    )
    const starting = await pluginPageRuntime("u1", "portal-pro", pages(portal))
    expect(starting).toMatchObject({ starting: true, port: expect.any(Number) })
    expect(starting.note).toContain("always-on page server is starting")
    phase = "sleeping"
    const asleep = await pluginPageRuntime("u1", "portal-pro", pages(portal))
    expect(asleep.note).toContain(
      "starts by itself when the desktop is next up",
    )
  })
})

// Each test here is a finding of the independent review of the first
// version, reproduced by its failure before the fix.
describe("page-server review findings", () => {
  const hub = { emit() {} } as never

  test("one wrong dead reading does not end a start the next reading finds alive", async () => {
    reset()
    let readings = 0
    // Nothing answers for longer than the exit verdict's confirm window:
    // whether the start survives it is decided by the liveness readings
    // alone.
    const readyAt = Date.now() + 1_200
    healthAnswer = () =>
      Date.now() >= readyAt
        ? new Response("ok")
        : Promise.reject(new Error("connection refused"))
    shResponder = (args) => {
      const command = String(args.at(-1))
      // Only the liveness read counts (the kill script starts like it).
      if (
        command.startsWith("pid=$(cat ") &&
        !command.includes("pkill -TERM")
      ) {
        readings += 1
        // A reading that lands between `echo $$ > pid` and the owner-token
        // write, or a shell fork that failed under memory pressure.
        return {
          code: 0,
          stdout: readings === 1 ? "dead\n" : "alive\n",
          stderr: "",
        }
      }
      return quietResponder(args)
    }
    const port = await ensurePluginPageServer("u1", row(), undefined, {
      waitMs: 5_000,
    })
    expect(port).toBe(basePluginPagePort("stock-pro"))
    // The verdict needed a second reading, and the second was a new exec:
    // a cached "dead" used to answer for both, 500 ms apart, and ended the
    // start at its first poll.
    expect(readings).toBeGreaterThanOrEqual(2)
    expect(pageStateFor("u1", "stock-pro")).not.toBeNull()
  })

  test("a reading taken before a stop cannot resurrect the stopped server", async () => {
    reset()
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    shResponder = (args) => {
      const command = String(args.at(-1))
      // Only the liveness read waits (the kill script starts like it).
      if (command.startsWith("pid=$(cat ") && !command.includes("pkill -TERM"))
        return gate.then(() => ({ code: 0, stdout: "alive\n", stderr: "" }))
      return quietResponder(args)
    }
    healthAnswer = () => gate.then(() => new Response("ok"))
    const waiting = refused(
      ensurePluginPageServer("u1", row(), hub, { waitMs: 10_000 }),
    )
    // The reading is in flight when the stop lands and finishes first.
    await sleep(150)
    await stopPluginPageServer("u1", "stock-pro", hub)
    release()
    const outcome = await waiting
    expect(outcome).toMatchObject({
      status: 503,
      code: "plugin_page_starting",
    })
    expect(pageStateFor("u1", "stock-pro")).toBeNull()
  })

  test("a stop whose kill did not run is not undone by the next launch", async () => {
    const priorToken = "c".repeat(64)
    const priorOwner = "d".repeat(64)
    let kills = 0
    // The previous run's files describe a live server with the old tokens;
    // the first kill exec fails and leaves exactly that in place.
    const stage = () => {
      kills = 0
      shResponder = (args) => {
        const command = String(args.at(-1))
        if (command.includes("pkill -TERM -x -f")) {
          kills += 1
          return kills === 1
            ? { code: 1, stdout: "", stderr: "" }
            : quietResponder(args)
        }
        if (command.startsWith("printf '%s"))
          return {
            code: 0,
            stdout: [
              "4242",
              "bun run /usr/local/bin/ob-plugin-stock-pro-server.ts",
              priorToken,
              priorOwner,
              String(basePluginPagePort("stock-pro")),
              "alive",
              "",
            ].join("\n"),
            stderr: "",
          }
        return quietResponder(args)
      }
    }

    // A rotation: the old owner token must be gone, so the new server is
    // spawned with new tokens instead of the old process being adopted.
    reset()
    stage()
    const rotated = await rotatePluginPageOwnerToken("u1", row(), hub)
    expect(rotated).not.toBeNull()
    expect(rotated?.ownerToken).not.toBe(priorOwner)
    expect(spawns()).toBe(1)
    expect(kills).toBe(2)
    const spawn = shCalls.find((args) => args.includes("-d")) ?? []
    expect(spawn.join(" ")).not.toContain(`OPEN_BOT_PAGE_TOKEN=${priorToken}`)

    // A restart: same stop, same server still there — a new one is spawned.
    reset()
    stage()
    const port = await restartPluginPageServer("u1", row(), hub)
    expect(port).toBe(basePluginPagePort("stock-pro"))
    expect(spawns()).toBe(1)
    expect(kills).toBe(2)
  })

  test("waiters on one cold start share one reading per poll interval", async () => {
    reset()
    const readyAt = Date.now() + 1_500
    healthAnswer = () =>
      Date.now() >= readyAt
        ? new Response("ok")
        : Promise.reject(new Error("connection refused"))
    const ports = await Promise.all(
      Array.from({ length: 5 }, () =>
        ensurePluginPageServer("u1", row(), hub, { waitMs: 10_000 }),
      ),
    )
    expect(new Set(ports).size).toBe(1)
    expect(spawns()).toBe(1)
    // About four probes a second and one liveness exec a second for the
    // start, not five of each: each waiter polling alone was 25+ probes
    // and 10+ execs on the desktop that is busy booting the server.
    expect(endpointCalls).toBeLessThan(14)
    const livenessExecs = shCalls.filter((args) =>
      String(args.at(-1)).startsWith("pid=$(cat "),
    ).length
    expect(livenessExecs).toBeLessThan(6)
  })

  test("a spawn exec that hits its deadline is a refusal with a backoff", async () => {
    reset()
    shResponder = (args) => {
      if (args.includes("-d")) throw new Error("command timed out")
      return quietResponder(args)
    }
    const failed = await refused(
      ensurePluginPageServer("u1", row(), hub, { waitMs: 5_000 }),
    )
    expect(failed).toBeInstanceOf(HttpError)
    expect(failed).not.toBeInstanceOf(RetryableError)
    expect(failed).toMatchObject({ status: 502, code: "plugin_page" })
    expect(failed?.message).toContain("did not answer the spawn")
    // The next request waits out the backoff instead of asking a hung
    // desktop again.
    const next = await refused(
      ensurePluginPageServer("u1", row(), hub, { waitMs: 5_000 }),
    )
    expect(next).toMatchObject({ code: "plugin_page_backoff" })
    expect(spawns()).toBe(1)
  })

  test("a second waiter of a start that failed gets the failure, not a restart", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const slow = row({ startTimeoutSeconds: 1 })
    const outcomes = await Promise.all([
      refused(ensurePluginPageServer("u1", slow, hub, { waitMs: 10_000 })),
      refused(ensurePluginPageServer("u1", slow, hub, { waitMs: 10_000 })),
    ])
    for (const outcome of outcomes) {
      expect(outcome).toBeInstanceOf(HttpError)
      expect(outcome).not.toBeInstanceOf(RetryableError)
      expect(outcome?.message).toContain("did not come up within 1s")
    }
    expect(spawns()).toBe(1)
  })

  test("the desktop's own start launches always-on servers while its start job still owns it", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    phase = "starting"
    const db = {
      installedPlugins: () => [
        row({ alwaysOn: true }, "portal-pro"),
        row({}, "lazy-pro"),
      ],
    } as never
    // The hook runs inside the start job: the phase reads "starting" until
    // the job returns, which is after the hook. The launch used to wait out
    // a grace period and refuse with "desktop is asleep".
    const began = Date.now()
    await startAlwaysOnPages(db, "u1", hub)
    expect(Date.now() - began).toBeLessThan(1_500)
    expect(spawns()).toBe(1)

    // Only the desktop's own start is trusted that way: a request on a
    // desktop whose start is in flight still gets the grace, then a refusal.
    const request = await refused(
      ensurePluginPageServer("u1", row({}, "lazy-pro"), hub, { waitMs: 100 }),
    )
    expect(request).toMatchObject({ code: "plugin_page_desktop" })
    expect(spawns()).toBe(1)
  })

  test("the supervisor leaves a desktop's always-on servers to its boot re-apply", async () => {
    reset()
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    const db = {
      enabledPluginUsers: () => [{ userId: "u1" }],
      installedPlugins: () => [row({ alwaysOn: true }, "portal-pro")],
    } as never
    startPluginPageSupervisor(db, hub)
    // The payload files are still being put back: a start now could run
    // before they are there and fail into a backoff.
    setupInFlight = true
    await sweepPageServers(hub)
    expect(spawns()).toBe(0)
    setupInFlight = false
    await sweepPageServers(hub)
    expect(spawns()).toBe(1)
  })

  test("a sleeping desktop costs its supervisor ticks one phase probe each, and no health probe", async () => {
    reset()
    await ensurePluginPageServer("u1", row({ alwaysOn: true }, "portal-pro"))
    const db = {
      enabledPluginUsers: () => [{ userId: "u1" }],
      installedPlugins: () => [row({ alwaysOn: true }, "portal-pro")],
    } as never
    // Asleep: nothing answers on the desktop any more.
    healthAnswer = () => Promise.reject(new Error("connection refused"))
    phase = "sleeping"
    const before = endpointCalls
    startPluginPageSupervisor(db, hub)
    for (let tick = 0; tick < 3; tick++) {
      // Each tick a full interval after the last, past the health cache.
      setSystemTime(Date.now() + 31_000)
      await sweepPageServers(hub)
      // Probing the stale state's address is a docker inspect for a server
      // that no longer runs: the phase is asked first, and once a desktop
      // said "asleep" its servers are not probed again.
      expect(endpointCalls).toBe(before)
      expect(spawns()).toBe(1)
    }
    expect(wakeDesktopCalls).toBe(0)
  })

  test("reviewed local install refuses adoption when checkout path is null or outside allowed roots", async () => {
    reset()
    // Simulate a live server on disk while the reviewed install row has an invalid snapshot path
    shResponder = (args: string[]) => {
      const command = String(args.at(-1))
      if (command.includes(".pid") && command.includes(".cmdline")) {
        return {
          code: 0,
          stdout: [
            "4242",
            "bun --install=disable run /home/agent/.open-bot/reviewed-plugins/r1/server.ts",
            "a".repeat(64),
            "b".repeat(64),
            "4745",
            "alive",
            "1",
          ].join("\n"),
          stderr: "",
        }
      }
      return quietResponder(args)
    }
    const reviewedRow = {
      ...row({}, "rev-pro"),
      source: "local",
      localPath: null,
      applied: {
        review: {
          revision: "rev1",
          snapshot: "/etc/evil-outside-root",
          reviewedAt: 1,
        },
      },
    } as unknown as InstalledPlugin
    await expect(ensurePluginPageServer("u1", reviewedRow)).rejects.toThrow(
      /Reviewed snapshot missing/,
    )
    // Must refuse adoption AND refuse spawning when reviewedCheckout is outside allowed roots
    expect(spawns()).toBe(0)
  })
})
