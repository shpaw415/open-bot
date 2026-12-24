import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ACP_METHOD_NOT_FOUND,
  type AcpAgentRequest,
  AcpClient,
  AcpClosedError,
  AcpError,
  acpAllowOption,
  acpInitialize,
  isAcpAuthError,
} from "./acp"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ob-acp-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// A stub agent. `echo` answers with its params, `ping` sends a
// notification first, `asked` sends a request of its own and reports the
// answer it gets, `fail` refuses, `die` exits, `hang` never answers.
const AGENT = `
import { appendFileSync } from "node:fs"
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
const note = (row) => appendFileSync(LOG, JSON.stringify(row) + "\\n")
for await (const chunk of process.stdin) {
  for (const line of new TextDecoder().decode(chunk).split("\\n")) {
    if (!line.trim()) continue
    const message = JSON.parse(line)
    if (message.id !== undefined && message.method === undefined) {
      note({ answered: message.id, result: message.result, error: message.error })
      continue
    }
    note({ asked: message.method, params: message.params })
    if (message.method === "initialize")
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } })
    else if (message.method === "echo") send({ jsonrpc: "2.0", id: message.id, result: message.params })
    else if (message.method === "ping") {
      send({ jsonrpc: "2.0", method: "notice", params: { n: 1 } })
      send({ jsonrpc: "2.0", id: message.id, result: {} })
    } else if (message.method === "asked") {
      send({ jsonrpc: "2.0", id: "r1", method: "ask permission", params: { options: [
        { optionId: "no", kind: "reject_once" }, { optionId: "yes", kind: "allow_once" }] } })
      send({ jsonrpc: "2.0", id: message.id, result: {} })
    } else if (message.method === "fail")
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Authentication required" } })
    else if (message.method === "die") process.exit(3)
  }
}
`

function agent() {
  const script = join(dir, "agent.ts")
  writeFileSync(
    script,
    `const LOG = ${JSON.stringify(join(dir, "agent.log"))}\n${AGENT}`,
  )
  return ["bun", script]
}

type Options = NonNullable<Parameters<typeof AcpClient.spawn>[0]>

async function open(extra: Partial<Options> = {}) {
  return AcpClient.spawn({
    argv: agent(),
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir },
    ...extra,
  })
}

const asked = () =>
  readFileSync(join(dir, "agent.log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

test("requests correlate by id and notifications reach the listener", async () => {
  const notices: string[] = []
  const client = await open({
    onNotification: (method) => notices.push(method),
  })
  try {
    expect(await client.request("echo", { a: 1 })).toEqual({ a: 1 })
    await client.request("ping", {})
    expect(notices).toEqual(["notice"])
    // Notifications of ours carry no id and expect no answer.
    client.notify("notice", { ours: true })
    await Bun.sleep(150)
    expect(asked().map((row) => row.asked)).toEqual(["echo", "ping", "notice"])
  } finally {
    await client.close()
  }
})

test("an agent's own request is answered by the handler", async () => {
  const handled: AcpAgentRequest[] = []
  const client = await open({
    onAgentRequest: (request, respond) => {
      handled.push(request)
      respond({
        outcome: {
          outcome: "selected",
          optionId: acpAllowOption(request.params) ?? "",
        },
      })
    },
  })
  try {
    // `asked` is answered once the agent has our answer to its request.
    await client.request("asked", {})
    await Bun.sleep(200)
    expect(handled.map((request) => [request.id, request.method])).toEqual([
      ["r1", "ask permission"],
    ])
    expect(asked().find((row) => row.answered === "r1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "yes" },
    })
  } finally {
    await client.close()
  }
})

test("an agent request nobody handles is refused with method-not-found", async () => {
  const client = await open()
  try {
    await client.request("asked", {})
    await Bun.sleep(200)
  } finally {
    await client.close()
  }
  expect(asked().find((row) => row.answered === "r1")?.error).toEqual({
    code: ACP_METHOD_NOT_FOUND,
    message: "method not found",
  })
})

test("the allow-all answer picks allow_once, else allow_always, else nothing", () => {
  const options = (list: unknown) => ({ options: list })
  expect(
    acpAllowOption(
      options([
        { optionId: "always", kind: "allow_always" },
        { optionId: "once", kind: "allow_once" },
      ]),
    ),
  ).toBe("once")
  expect(
    acpAllowOption(options([{ optionId: "always", kind: "allow_always" }])),
  ).toBe("always")
  expect(acpAllowOption(options([{ optionId: "no" }]))).toBeNull()
  expect(acpAllowOption(null)).toBeNull()
})

test("a refusal is an AcpError that names the agent's sign-in answer", async () => {
  const client = await open()
  try {
    const error = (await client
      .request("fail", {})
      .catch((e: unknown) => e)) as AcpError
    expect(error).toBeInstanceOf(AcpError)
    expect(error.code).toBe(-32000)
    expect(error.message).toBe("Authentication required")
    expect(isAcpAuthError(error)).toBe(true)
    expect(
      isAcpAuthError(new AcpError(-32603, "No browser is available here (…)")),
    ).toBe(true)
    expect(isAcpAuthError(new AcpError(-32603, "something else"))).toBe(false)
  } finally {
    await client.close()
  }
})

test("a request times out, and a dying agent fails what is pending", async () => {
  const client = await open()
  const slow = (await client
    .request("hang", {}, { timeoutMs: 300 })
    .catch((e: unknown) => e)) as AcpError
  expect(slow.message).toContain("timed out")
  const pending = client.request("hang", {}).catch((e: unknown) => e)
  await Bun.sleep(150)
  client.notify("die", {})
  const gone = (await pending) as AcpClosedError
  expect(gone).toBeInstanceOf(AcpClosedError)
  expect(gone.message).toContain("exited with code 3 during hang")
  expect(client.isClosed()).toBe(true)
  // A closed client answers at once instead of writing to a dead pipe.
  expect(
    (await client.request("echo", {}).catch((e: unknown) => e)) instanceof
      AcpClosedError,
  ).toBe(true)
})

test("closing the client ends the agent: its stdio ends with ours", async () => {
  const client = await open()
  const pid = (client as unknown as { proc: { pid: number } }).proc.pid
  await client.close()
  await Bun.sleep(200)
  let alive = true
  try {
    process.kill(pid, 0)
  } catch {
    alive = false
  }
  expect(alive).toBe(false)
})

test("a short-lived catalog helper can exit as soon as its agent closes", async () => {
  // Bun test keeps its own event loop alive. Check a standalone caller,
  // just like apply-config at desktop boot. The unref'd timer only fires
  // if something else keeps that process alive after close() returns.
  const helper = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { AcpClient } from ${JSON.stringify(join(import.meta.dir, "acp.ts"))}
       const client = await AcpClient.spawn({
         argv: ${JSON.stringify(agent())},
         cwd: process.cwd(),
         env: { PATH: process.env.PATH },
       })
       await client.close()
       if (await client.exited !== 0) throw Error("Agent failed")
       setTimeout(() => { process.exitCode = 1 }, 500).unref()`,
    ],
    { cwd: dir, stderr: "inherit" },
  )
  expect(await helper.exited).toBe(0)
})

test("initialize is the first message and asks for nothing the bridge cannot answer", async () => {
  const client = await open()
  try {
    expect(
      await acpInitialize(client, { name: "open-bot", version: "1" }, 5000),
    ).toEqual({
      protocolVersion: 1,
    })
  } finally {
    await client.close()
  }
  expect(asked()[0]).toEqual({
    asked: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "open-bot", version: "1" },
    },
  })
})
