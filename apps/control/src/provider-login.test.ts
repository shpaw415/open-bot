import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import * as docker from "./docker"
import { names, opencodeImage } from "./env"
import { EventHub } from "./events"
import * as browser from "./login-browser"
import { sha256 } from "./passwords"
import { createServer } from "./server"
import { getTeamOpencodeAuth, saveTeamConfig } from "./team"
import { refreshTeamOpencodeAuth } from "./team-apply"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
})
function fixture() {
  const db = openDatabase(":memory:")
  cleanup.push(() => db.close())
  db.createUser({
    id: "owner",
    email: "test@example.test",
    role: "user",
    createdAt: 1,
    passwordHash: "unused",
    disabled: false,
    mustChangePassword: false,
  })
  for (const id of ["first", "other"])
    db.createSession({
      id,
      userId: "owner",
      tokenHash: sha256(id),
      expiresAt: Date.now() + 60000,
    })
  db.ensureDesktop({
    userId: "owner",
    llmToken: "original",
    opencodePassword: "unused",
    vikingKey: "unused",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new EventHub(async () => null),
    { port: 0 },
  )
  const origin = server.url.origin
  const route = `${origin}/api/providers/login`
  const post = (
    path = "",
    cookie = "first",
    body: unknown = { provider: "claude-code" },
  ) =>
    fetch(route + path, {
      method: "POST",
      headers: {
        origin,
        cookie: `ob_session=${cookie}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    })
  const wake = spyOn(docker, "startDesktop").mockResolvedValue(undefined)
  const write = mock(() => 1),
    close = mock(() => {}),
    resize = mock(() => {})
  const result = Promise.withResolvers<number>()
  const terminal = { close, write, resize }
  const spawn = spyOn(docker, "spawnCliLogin").mockImplementation(
    (_, __, { onData }) => {
      onData(Buffer.from("ready"))
      return { ...terminal, exited: result.promise }
    },
  )
  const sync = spyOn(docker, "syncCliAuth").mockResolvedValue({
    applied: true,
    status: [],
  })
  const restart = spyOn(docker, "restartOpencode").mockResolvedValue(undefined)
  cleanup.push(() => {
    for (const spy of [spawn, sync, restart, wake]) spy.mockRestore()
  })
  cleanup.push(() => server.stop(true))
  function connect(id: string, cookie = "first", path = "tty") {
    const Socket = WebSocket as typeof WebSocket & {
      new (url: string, opts: { headers: Record<string, string> }): WebSocket
    }
    const client = new Socket(`${route.replace(/^http/, "ws")}/${id}/${path}`, {
      headers: { origin, cookie: `ob_session=${cookie}` },
    })
    cleanup.push(() => client.close())
    const frames: string[] = []
    const end = Promise.withResolvers<number>(),
      first = Promise.withResolvers<string>()
    client.onmessage = (e) => {
      const frame =
        typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data)
      frames.push(frame)
      first.resolve(frame)
    }
    client.binaryType = "arraybuffer"
    client.onerror = () => first.resolve("rejected")
    client.onclose = (e) => {
      end.resolve(e.code)
      first.resolve("rejected")
    }
    return { client, frames, first: first.promise, ended: end.promise }
  }
  async function attach() {
    const { id } = await (await post()).json()
    const tab = connect(id)
    expect(await tab.first).toBe("ready")
    return { ...tab, id }
  }
  function output(text: string) {
    spawn.mock.calls[0]?.[2].onData(Buffer.from(text))
  }
  return {
    origin,
    db,
    post,
    wake,
    connect,
    attach,
    result,
    spawn,
    write,
    close,
    resize,
    sync,
    restart,
    output,
  }
}

for (const [providerID, modelID] of [
  ["antigravity", "gemini-4-neon-high"],
  ["codex", "gpt-6.3-astra"],
] as const) {
  test(`first ${providerID} login can set a default during desktop recovery`, async () => {
    const fx = fixture()
    const { id } = await (await fx.post("", "first", { provider: providerID })).json()
    const tab = fx.connect(id)
    expect(await tab.first).toBe("ready")
    fx.result.resolve(0)
    await tab.ended
    expect(fx.sync).toHaveBeenCalledTimes(1)
    expect(fx.restart).toHaveBeenCalledTimes(1)

    const running = spyOn(docker, "isRunning").mockResolvedValue(true)
    const exec = spyOn(docker, "opencodeExec")
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockResolvedValue({ code: 0, stdout: "", stderr: "" })
    cleanup.push(() => {
      exec.mockRestore()
      running.mockRestore()
    })
    fx.wake.mockRejectedValue(new Error("desktop still restarting"))
    const save = () => fetch(`${fx.origin}/api/model`, {
      method: "PUT",
      headers: { cookie: "ob_session=first", "content-type": "application/json" },
      body: JSON.stringify({ providerID, modelID }),
    })
    const response = await save()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(fx.db.desktop("owner")).toMatchObject({
      selectedProvider: providerID,
      selectedModel: modelID,
    })
    expect(exec).toHaveBeenCalledTimes(2)
    expect(exec.mock.calls[1]?.[1].at(-1)).toBe(`${providerID}/${modelID}`)
    expect(fx.restart).toHaveBeenCalledTimes(2)
    expect(fx.wake).toHaveBeenCalledTimes(1)

    running.mockResolvedValue(false)
    expect(await (await save()).json()).toEqual({ ok: true, desktopSyncPending: true })
    expect(fx.restart).toHaveBeenCalledTimes(2)
  })
}

test("a different login for the same user cannot take a pending terminal or submit its callback", async () => {
  const fx = fixture()
  const { id } = await (await fx.post()).json()
  expect(await fx.connect(id, "other").first).toBe("rejected")
  expect(fx.spawn).not.toHaveBeenCalled()
  const tab = fx.connect(id)
  expect(await tab.first).toBe("ready")
  expect((await fx.post(`/${id}/callback`, "other")).status).toBe(404)
  expect((await fx.post(`/${id}/callback`)).status).toBe(400)
})
test("a rejected duplicate attachment cannot cancel the original terminal", async () => {
  const fx = fixture()
  const tab = await fx.attach()
  const duplicate = fx.connect(tab.id)
  await duplicate.ended
  await Bun.sleep(30)
  expect(fx.close).not.toHaveBeenCalled()
  tab.client.send(Buffer.from("go"))
  for (let i = 0; i < 50 && !fx.write.mock.calls.length; ++i)
    await Bun.sleep(10)
  expect(fx.write).toHaveBeenCalledTimes(1)
  fx.result.resolve(0)
  expect(await tab.ended).toBe(1000)
  expect(fx.sync).toHaveBeenCalledTimes(1)
  expect(fx.restart).toHaveBeenCalledTimes(1)
  expect(tab.frames.at(-1)).toBe('{"op":"exit","code":0}')
})
test("a logout during desktop startup stops the login before minting", async () => {
  const fx = fixture()
  fx.wake.mockImplementation(async () => {
    fx.db.deleteSession("first")
  })
  expect((await fx.post()).status).toBe(403)
})
for (const cause of [
  "logout",
  "disabled",
  "reset",
  "team",
  "rotation",
] as const) {
  test(`retire an active terminal on ${cause}`, async () => {
    const fx = fixture()
    const tab = await fx.attach()
    if (cause === "logout") fx.db.deleteSession("first")
    if (cause === "disabled") fx.db.setDisabled("owner", true)
    if (cause === "reset") fx.db.forcePasswordReset("owner")
    if (cause === "team") saveTeamConfig(fx.db, { mode: "team" })
    if (cause === "rotation")
      fx.db.rotateDesktopTokens("owner", {
        llmToken: "other",
        opencodePassword: "fresh",
        vikingKey: "fresh",
      })
    tab.client.send(Buffer.from("later"))
    await Bun.sleep(20)
    fx.output("late output")
    fx.result.resolve(0)
    expect(await tab.ended).toBe(1008)
    expect(fx.write).not.toHaveBeenCalled()
    expect(fx.sync).not.toHaveBeenCalled()
    expect(fx.restart).not.toHaveBeenCalled()
    expect(tab.frames).toEqual(["ready"])
    expect(fx.close).toHaveBeenCalledTimes(1)
  })
}
test("successful process exit cannot sync an expired login without further input", async () => {
  const fx = fixture()
  const tab = await fx.attach()
  fx.db.deleteSession("first")
  fx.result.resolve(0)
  await tab.ended
  expect(fx.sync).not.toHaveBeenCalled()
  expect(fx.restart).not.toHaveBeenCalled()
})
test("provider startup failure is redacted and releases the pending login", async () => {
  const fx = fixture()
  fx.spawn.mockImplementationOnce(() => {
    throw Error("private diagnostic")
  })
  const { id } = await (await fx.post()).json()
  const tab = fx.connect(id)
  await tab.ended
  expect(tab.frames.join("")).not.toContain("private diagnostic")
  expect(await fx.connect(id).first).toBe("rejected")
})

test("reject invalid login options before waking a desktop", async () => {
  const fx = fixture()
  for (const body of [
    null,
    [],
    { provider: ["claude-code"] },
    { method: "bad\0method" },
  ]) {
    expect((await fx.post("", "first", body)).status).toBe(400)
  }
  expect(fx.wake).not.toHaveBeenCalled()
})

test("a quiet login closes after logout without another input or output", async () => {
  const fx = fixture()
  const tab = await fx.attach()
  fx.db.deleteSession("first")
  expect(await tab.ended).toBe(1008)
  expect(fx.close).toHaveBeenCalledTimes(1)
})

test("logout during CLI sync cancels the restart", async () => {
  const fx = fixture()
  const tab = await fx.attach()
  fx.sync.mockImplementationOnce(async () => {
    fx.db.deleteSession("first")
    return { applied: true, status: [] }
  })
  fx.result.resolve(0)
  expect(await tab.ended).toBe(1008)
  expect(fx.restart).not.toHaveBeenCalled()
})

test("logout while the viewer starts releases it before attaching", async () => {
  const fx = fixture()
  const tab = await fx.attach()
  const link =
    "https://example.test/oauth?redirect_uri=http%3A%2F%2Flocalhost%3A1455"
  const closed = mock(async () => {})
  const started = Promise.withResolvers<void>()
  const launch =
    Promise.withResolvers<
      Awaited<ReturnType<typeof browser.startLoginBrowser>>
    >()
  using open = spyOn(browser, "startLoginBrowser").mockImplementation(() => {
    started.resolve()
    return launch.promise
  })
  fx.output(`${link}\n`)
  const viewer = fx.connect(tab.id, "first", `browser/${sha256(link)}`)
  await started.promise
  fx.db.deleteSession("first")
  launch.resolve({ target: "ws://127.0.0.1:1", close: closed })
  expect(await viewer.first).toBe("rejected")
  expect(await tab.ended).toBe(1008)
  expect(open).toHaveBeenCalledTimes(1)
  expect(closed).toHaveBeenCalledTimes(1)
})

for (const phase of ["queue", "capture"]) {
  test(`revoked provider access stops Team credential sharing during ${phase}`, async () => {
    const { db } = fixture()
    saveTeamConfig(db, { mode: "team" })
    let allowed = true
    using capture = spyOn(docker, "captureOpencodeAuth").mockImplementation(
      async () => {
        allowed = false
        return { vendor: { type: "api", key: "fixture" } }
      },
    )
    const pending = refreshTeamOpencodeAuth(db, "owner", undefined, {
      authorized: () => allowed,
    })
    if (phase === "queue") allowed = false
    expect(await pending).toBeNull()
    expect(capture).toHaveBeenCalledTimes(phase === "queue" ? 0 : 1)
    expect(getTeamOpencodeAuth(db)).toBeNull()
  })
}

test.if(process.env.TEST_LOGIN_DOCKER === "1")(
  "desktop login relays preserve arguments, exit status and dimensions and stop CLI helpers",
  async () => {
    const id = crypto.randomUUID()
    const run = (...args: string[]) => {
      const proc = Bun.spawnSync(["docker", ...args], { timeout: 15000 })
      if (!proc.success) throw Error(proc.stderr.toString())
      return proc.stdout.toString().trim()
    }
    const container = run(
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      "--init",
      "-d",
      "--name",
      names(id).opencode,
      "-e",
      "PATH=/tmp/fixtures:/usr/local/bin:/usr/bin:/bin",
      "--entrypoint",
      "/bin/sleep",
      opencodeImage,
      "60",
    )
    cleanup.push(() => {
      run("rm", "-f", container)
    })
    run(
      "exec",
      "-u",
      "root",
      container,
      "sh",
      "-ec",
      `
mkdir -p /tmp/fixtures /home/agent/workspace /home/agent/.config/opencode
touch /opt/open-bot/instance
chown -R agent /home/agent/.config/opencode
cat > /tmp/fixtures/opencode <<'SCRIPT'
#!/bin/sh
stty size
printf '<%s>' "$@"
read -r input
echo "typed=$input"
exit 7
SCRIPT
cat > /tmp/fixtures/claude <<'SCRIPT'
#!/bin/sh
trap '' HUP
sleep 31 &
echo "CLI=$*"
wait
SCRIPT
chmod 755 /tmp/fixtures/*
`,
    )
    let output = ""
    const opts = {
      cols: 97,
      rows: 26,
      onData(data: Uint8Array) {
        output += Buffer.from(data).toString()
      },
    }
    async function waitFor(text: string) {
      const deadline = Date.now() + 8000
      while (!output.includes(text) && Date.now() < deadline)
        await Bun.sleep(20)
      expect(output).toContain(text)
    }
    const login = docker.spawnLogin(id, {
      ...opts,
      provider: "fixture",
      method: "device flow",
    })
    cleanup.push(login.close)
    await waitFor("<auth><login><--provider><fixture><--method><device flow>")
    expect(output).toContain("26 97")
    login.write(Buffer.from("hello\r"))
    expect(await login.exited).toBe(7)
    expect(output).toContain("typed=hello")

    const cli = docker.spawnCliLogin(id, "claude-code", opts)
    cleanup.push(cli.close)
    await waitFor("CLI=auth login")
    cli.close()
    await cli.exited
    const jobs = run("exec", container, "ps", "-eo", "comm=")
    expect(jobs.match(/^sleep$/gm)).toHaveLength(1)
    expect(jobs).not.toMatch(/^(claude|python3)$/m)

    const path = "/home/agent/.config/opencode/opencode.json"
    const original = JSON.stringify({
      disabled_providers: ["fixture"],
      provider: {
        openai: { options: { baseURL: docker.OPENAI_BROKER_BASE_URL } },
      },
    })
    run(
      "exec",
      "-u",
      "agent",
      container,
      "sh",
      "-c",
      'printf %s "$1" > "$2"',
      "setup",
      original,
      path,
    )
    const expired = mock(() => false)
    expect(await docker.enableOpencodeProvider(id, "fixture", expired)).toBe(
      false,
    )
    expect(await docker.syncOpenAiBrokerConfig(id, false, expired)).toBe(false)
    expect(expired).toHaveBeenCalledTimes(2)
    expect(run("exec", container, "cat", path)).toBe(original)
    expect(await docker.enableOpencodeProvider(id, "fixture", () => true)).toBe(
      true,
    )
    expect(await docker.syncOpenAiBrokerConfig(id, false, () => true)).toBe(
      true,
    )
  },
  40000,
)
