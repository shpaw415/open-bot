import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { strict as assert } from "node:assert"
import { openDatabase } from "@open-bot/db"
import * as docker from "./docker"
import { names, opencodeImage } from "./env"
import { sha256 } from "./passwords"
import * as shell from "./project-shell"
import { projectTerminal } from "./project-terminal"
import { createServer } from "./server"
import { resolveUserProject } from "./shared-projects"
import { saveTeamConfig } from "./team"

const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
})

function fixture() {
  const db = openDatabase(":memory:")
  cleanup.push(() => db.close())
  const user = {
    id: "demo",
    email: "user@example.test",
    passwordHash: "unused",
    role: "user" as const,
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
  }
  db.createUser(user)
  const token = sha256("cookie")
  db.createSession({
    id: "session",
    userId: user.id,
    tokenHash: token,
    expiresAt: Date.now() + 60_000,
  })
  db.ensureDesktop({
    userId: user.id,
    opencodePassword: "password",
    llmToken: "token",
    vikingKey: "key",
    lastActiveAt: Date.now(),
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
  })
  db.createProject({
    id: "project",
    userId: user.id,
    name: "demo",
    path: "/home/agent/workspace/demo",
    createdAt: Date.now(),
  })
  const exit = Promise.withResolvers<number>()
  const proc = {
    write: mock(() => {}),
    resize: mock(() => {}),
    close: mock(() => {}),
    exited: exit.promise,
  }
  const spawn = spyOn(shell, "spawnProjectShell").mockReturnValue(proc)
  cleanup.push(() => spawn.mockRestore())
  const ws = {
    close: mock(() => {}),
    send: mock(() => 1),
    sendBinary: mock(() => 1),
    getBufferedAmount: mock(() => 0),
  }
  function terminal(id = "project") {
    const project = resolveUserProject(db, user, id)
    assert(project)
    const term = projectTerminal(db, user.id, token, "token", project, 80, 24)
    cleanup.push(term.close)
    return term
  }
  function output(bytes: Uint8Array) {
    const opts = spawn.mock.calls[0]?.[1]
    assert(opts)
    opts.onData(bytes)
  }
  return { db, user, ws, proc, spawn, exit, output, terminal }
}

test("rejects stale sessions and foreign browser origins before waking, then checks again after startup", async () => {
  const { db, spawn } = fixture()
  const server = createServer(db, {} as never, "127.0.0.1", {} as never, {
    port: 0,
  })
  cleanup.push(() => server.stop(true))
  const start = spyOn(docker, "startDesktop").mockImplementation(async () => {
    db.deleteSession("session")
  })
  cleanup.push(() => start.mockRestore())
  const request = (origin: string) =>
    server.fetch(
      new Request(new URL("/api/projects/project/terminal", server.url), {
        headers: { origin, cookie: "ob_session=cookie", upgrade: "websocket" },
      }),
    )
  expect((await request("https://other.test")).status).toBe(403)
  expect(start).not.toHaveBeenCalled()
  expect((await request(server.url.origin)).status).toBe(403)
  expect(start).toHaveBeenCalledTimes(1)
  expect((await request(server.url.origin)).status).toBe(401)
  expect(spawn).not.toHaveBeenCalled()
})

test("the live socket closes on sign-out without sending further shell output", async () => {
  const { db, spawn, proc, output } = fixture()
  const server = createServer(db, {} as never, "127.0.0.1", {} as never, {
    port: 0,
  })
  cleanup.push(() => server.stop(true))
  const start = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  cleanup.push(() => start.mockRestore())
  const Socket = WebSocket as typeof WebSocket & {
    new (url: string, options: { headers: Record<string, string> }): WebSocket
  }
  const client = new Socket(
    `${server.url.origin.replace(/^http/, "ws")}/api/projects/project/terminal?cols=112&rows=26`,
    { headers: { origin: server.url.origin, cookie: "ob_session=cookie" } },
  )
  cleanup.push(() => client.close())
  client.binaryType = "arraybuffer"
  const done = Promise.withResolvers<number>()
  const frames: number[][] = []
  client.onclose = (event) => done.resolve(event.code)
  client.onerror = () => done.reject(Error("terminal connection failed"))
  proc.write.mockImplementationOnce(() => output(Buffer.of(3, 4)))
  client.onopen = () => client.send(Uint8Array.of(1, 2))
  client.onmessage = (event) => {
    frames.push([...new Uint8Array(event.data)])
    db.deleteSession("session")
    output(Buffer.of(5, 6))
  }
  expect(await done.promise).toBe(1008)
  expect(spawn.mock.calls[0]?.[1]).toMatchObject({
    cols: 112,
    rows: 26,
    cwd: "/home/agent/workspace/demo",
  })
  expect(frames).toEqual([[3, 4]])
  expect(proc.close).toHaveBeenCalledTimes(1)
})

test("sends raw bytes and valid sizes, followed by exactly one exit", async () => {
  const { terminal, ws, output, proc, exit } = fixture()
  const term = terminal()
  term.open(ws)
  const bytes = Buffer.from([0, 255, 3])
  term.message(bytes)
  term.message('{"op":"resize","cols":520,"rows":24}')
  term.message('{"op":"resize","cols":121,"rows":36}')
  output(bytes)
  expect(proc.write).toHaveBeenCalledWith(bytes)
  expect(proc.resize).toHaveBeenCalledTimes(1)
  expect(proc.resize).toHaveBeenCalledWith(121, 36)
  expect(ws.sendBinary).toHaveBeenCalledWith(bytes)
  exit.resolve(4)
  await exit.promise
  term.close()
  expect(ws.send).toHaveBeenCalledWith('{"op":"exit","code":4}')
  expect(proc.close).toHaveBeenCalledTimes(1)
  expect(ws.close).toHaveBeenCalledTimes(1)
})

for (const reason of [
  "logout",
  "disable",
  "reset",
  "project removed",
  "password required",
] as const) {
  test(`no input, output or late exit after ${reason}`, async () => {
    const { db, user, terminal, ws, proc, exit, output } = fixture()
    const term = terminal()
    term.open(ws)
    if (reason === "logout") db.deleteSession("session")
    if (reason === "disable") db.setDisabled(user.id, true)
    if (reason === "reset")
      db.rotateDesktopTokens(user.id, {
        opencodePassword: "p2",
        llmToken: "new",
        vikingKey: "k2",
      })
    if (reason === "project removed") db.deleteProject("project", user.id)
    if (reason === "password required") db.forcePasswordReset(user.id)
    if (reason === "logout") output(Buffer.of(42))
    term.message(Buffer.of(42))
    output(Buffer.of(1))
    term.close()
    exit.resolve(0)
    await exit.promise
    expect(ws.close).toHaveBeenCalledWith(1008)
    expect(ws.sendBinary).not.toHaveBeenCalled()
    expect(ws.send).not.toHaveBeenCalled()
    expect(proc.close).toHaveBeenCalledTimes(1)
    expect(proc.write).not.toHaveBeenCalled()
  })
}

test("a changed Team Pack role closes the old shell even while idle", async () => {
  const { db, user, terminal, ws, proc } = fixture()
  saveTeamConfig(db, { mode: "team" })
  db.createVikingProject({
    id: "group",
    name: "Group",
    slug: "group",
    description: "",
    visibility: "restricted",
    accountId: "group",
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    createdBy: null,
  })
  const key = `pack_grants:${user.id}`
  db.setSetting(key, JSON.stringify([["group", "editor"]]))
  const term = terminal("shared-group")
  term.open(ws)
  expect(term.current()).toBe(true)
  db.setSetting(key, JSON.stringify([["group", "viewer"]]))
  await Bun.sleep(2100)
  expect(ws.close).toHaveBeenCalledWith(1008)
  expect(proc.close).toHaveBeenCalledTimes(1)
  expect(terminal("shared-group").current()).toBe(true)
})

test("a slow browser is disconnected before queuing more terminal output", () => {
  const { terminal, ws, output, proc } = fixture()
  ws.getBufferedAmount.mockReturnValue(2 * 1024 * 1024)
  terminal().open(ws)
  output(Buffer.of(1))
  expect(ws.sendBinary).not.toHaveBeenCalled()
  expect(ws.close).toHaveBeenCalledWith(1013)
  expect(proc.close).toHaveBeenCalledTimes(1)
})

test("a launch error never sends internal diagnostics to the emulator", () => {
  const { terminal, ws, spawn } = fixture()
  spawn.mockImplementationOnce(() => {
    throw new Error("private desktop metadata")
  })
  terminal().open(ws)
  expect(ws.send).toHaveBeenCalledWith(
    '{"op":"exit","code":1,"note":"shell unavailable"}',
  )
  expect(ws.close).toHaveBeenCalledWith(1011)
})

test.if(process.env.TEST_TERMINAL_DOCKER === "1")(
  "closing a real desktop PTY stops its foreground job and preserves a second terminal",
  async () => {
    const id = crypto.randomUUID()
    const name = names(id).opencode
    const run = (...args: string[]) => {
      const child = Bun.spawnSync(["docker", ...args], { timeout: 15_000 })
      if (!child.success) throw Error(child.stderr.toString())
      return child.stdout.toString().trim()
    }
    const container = run(
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      "--init",
      "-d",
      "--name",
      name,
      "--entrypoint",
      "sleep",
      opencodeImage,
      "60",
    )
    cleanup.push(() => {
      run("rm", "-f", container)
    })
    const open = () => {
      let text = ""
      const proc = shell.spawnProjectShell(id, {
        cwd: "/home/agent",
        cols: 82,
        rows: 25,
        onData(chunk) {
          text += Buffer.from(chunk).toString()
        },
      })
      cleanup.push(proc.close)
      return {
        ...proc,
        send(command: string) {
          proc.write(Buffer.from(`${command}\r`))
        },
        async waitFor(pattern: RegExp) {
          const deadline = Date.now() + 8000
          while (!pattern.test(text) && Date.now() < deadline)
            await Bun.sleep(20)
          expect(text).toMatch(pattern)
        },
      }
    }
    const first = open()
    const second = open()
    first.send("stty size")
    await first.waitFor(/25 82/)
    first.resize(141, 53)
    first.send("stty size; trap '' HUP; sleep 29")
    await first.waitFor(/53 141/)
    const jobs = () => run("exec", container, "ps", "-eo", "comm=")
    const deadline = Date.now() + 5000
    while (!jobs().match(/sleep[\s\S]*sleep/) && Date.now() < deadline)
      await Bun.sleep(50)
    expect(jobs().match(/^sleep$/gm)).toHaveLength(2)
    first.close()
    await first.exited
    expect(jobs().match(/^sleep$/gm)).toHaveLength(1)
    second.send("echo $((21*2)); exit 7")
    await second.waitFor(/\r\n?42\r\n/)
    expect(await second.exited).toBe(7)
    expect(jobs()).not.toMatch(/^(bash|python3)$/m)
  },
  40_000,
)
