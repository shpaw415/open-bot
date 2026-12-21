import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpClient } from "./acp"
import { codexCanContinue, codexThreadConfig } from "./codex-config"
import type { SessionOpenOptions } from "./session"

const opts: SessionOpenOptions = {
  cwd: "/workspace",
  env: { OPENVIKING_URL: "http://viking:1933", OPENVIKING_API_KEY: "fixture" },
  systemPrompt: "",
  effort: undefined,
  model: null,
  config: {
    mcp: {
      "files.local": {
        type: "local",
        command: ["node", "files"],
        environment: { ID: "test" },
      },
      remote: {
        type: "remote",
        url: "https://example.test",
        headers: { "X-A.B": "value" },
      },
      excluded: { type: "local", command: ["excluded"] },
      off: { type: "local", command: ["off"], enabled: false },
    },
  },
  scope: {
    mcp: ["files.local", "remote", "openviking", "off"],
    skills: ["files", "user-off"],
  },
}

function fake(config: unknown, skills?: unknown) {
  return {
    async request<T>(method: string) {
      if (method === "config/read") return { config } as T
      if (method === "skills/list")
        return { data: [{ cwd: opts.cwd, skills }] } as T
      throw new Error("unknown method")
    },
  }
}

test("Codex forwards eligible HTTP and stdio entries with literal names, excluding inherited providers", async () => {
  const client = fake(
    {
      mcp_servers: { native: { command: "native" } },
      plugins: { "native@plugin": { enabled: true } },
      skills: { config: [{ path: "/previous/SKILL.md", enabled: false }] },
    },
    [
      { name: "files", path: "/files/SKILL.md", enabled: true },
      { name: "user-off", path: "/user-off/SKILL.md", enabled: false },
      { name: "extra", path: "/extra/SKILL.md", enabled: true },
    ],
  )
  expect(await codexThreadConfig(client, opts, 1000)).toEqual({
    features: { apps: false },
    plugins: { "native@plugin": { enabled: false } },
    mcp_servers: {
      native: { enabled: false },
      "files.local": { command: "node", args: ["files"], env: { ID: "test" } },
      remote: {
        url: "https://example.test",
        http_headers: { "X-A.B": "value" },
      },
      openviking: {
        url: "http://viking:1933/mcp",
        http_headers: { Authorization: "Bearer fixture" },
      },
    },
    skills: {
      config: [
        { path: "/previous/SKILL.md", enabled: false },
        { path: "/user-off/SKILL.md", enabled: false },
        { path: "/extra/SKILL.md", enabled: false },
      ],
    },
  })
})

test("an empty list blocks everything and invalid scope discovery fails closed", async () => {
  const blocked = { ...opts, scope: { mcp: [], skills: [] } }
  const client = fake({ mcp_servers: { native: {} } }, [
    { name: "files", path: "/files/SKILL.md", enabled: true },
  ])
  expect(await codexThreadConfig(client, blocked, 1000)).toEqual({
    mcp_servers: { native: { enabled: false } },
    features: { apps: false },
    skills: { config: [{ path: "/files/SKILL.md", enabled: false }] },
  })
  for (const broken of [
    fake(null),
    fake({}, []),
    fake({ mcp_servers: {} }),
    fake({ mcp_servers: {} }, [{}]),
  ]) {
    await expect(codexThreadConfig(broken, blocked, 1000)).rejects.toThrow(
      "could not verify",
    )
  }
  await expect(
    codexThreadConfig(fake({ mcp_servers: { remote: {} } }, []), opts, 1000),
  ).rejects.toThrow("conflicts")
})

test("a native collision also refuses an unrestricted desktop override", async () => {
  const servers: Record<string, unknown> = {}
  const client = fake({ mcp_servers: servers })
  const unrestricted = { ...opts, scope: undefined }
  const initial = await codexThreadConfig(client, unrestricted, 1000)
  const canContinue = codexCanContinue(client, unrestricted, 1000, initial)
  expect(await canContinue?.()).toBe(true)
  servers.remote = { http_headers: { Authorization: "private" } }
  expect(await canContinue?.()).toBe(false)
  await expect(
    codexThreadConfig(client, { ...opts, scope: undefined }, 1000),
  ).rejects.toThrow("conflicts")
})

test("a scoped continuation requires a current, readable inventory", async () => {
  const native: Record<string, unknown> = {}
  const client = fake({ mcp_servers: native }, [])
  const initial = await codexThreadConfig(client, opts, 1000)
  const canContinue = codexCanContinue(client, opts, 1000, initial)
  expect(await canContinue?.()).toBe(true)
  native.added = { command: "local" }
  expect(await canContinue?.()).toBe(false)
  const broken = {
    async request<T>(): Promise<T> {
      throw new Error("private TOML")
    },
  }
  expect(await codexCanContinue(broken, opts, 1000, initial)?.()).toBe(false)
  await expect(codexThreadConfig(broken, opts, 1000)).rejects.toThrow(
    /^Codex could not verify this persona's configuration$/,
  )
  expect(
    codexCanContinue(broken, { ...opts, scope: undefined }, 1000, {}),
  ).toBeUndefined()
})

// No account or external model. Capture the actual app-server's model input
// and MCP handshake on loopback with a disposable HOME.
test.skipIf(process.env.TEST_CODEX_OFFLINE !== "1")(
  "Codex filters real skill discovery and only starts the allowed MCP server",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "codex-scope-"))
    const codexHome = join(cwd, ".codex")
    const marker = join(cwd, "disallowed")
    const calls: string[] = []
    let modelInput = ""
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 })
        if (new URL(req.url).pathname !== "/mcp") {
          modelInput = await req.text()
          return Response.json(
            { error: { message: "offline fixture" } },
            { status: 400 },
          )
        }
        const { id, method, params } = await req.json()
        calls.push(`${method} ${req.headers.get("authorization")}`)
        if (id == null) return new Response(null, { status: 202 })
        const result =
          method === "initialize"
            ? {
                protocolVersion: params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1" },
              }
            : { tools: [] }
        return Response.json({ jsonrpc: "2.0", id, result })
      },
    })
    let client: AcpClient | undefined
    try {
      mkdirSync(codexHome)
      writeFileSync(
        join(codexHome, "config.toml"),
        `model_provider = "offline"
[model_providers.offline]
name = "Local"
base_url = "${server.url.origin}"
wire_api = "responses"
[mcp_servers.native]
command = "/usr/bin/touch"
args = ["${marker}"]
`,
      )
      for (const [base, name] of [
        [".agents", "keep"],
        [".agents", "omit"],
        [".codex", "native-denied"],
      ]) {
        const dir = join(cwd, base, "skills", name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: fixture ${name}\n---\nhello\n`,
        )
      }
      client = await AcpClient.spawn({
        argv: ["codex", "app-server"],
        cwd,
        env: {
          HOME: cwd,
          CODEX_HOME: codexHome,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HTTP_PROXY: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1",
          NO_PROXY: "127.0.0.1",
        },
      })
      await client.request("initialize", {
        clientInfo: { name: "test", version: "1" },
      })
      client.notify("initialized", {})
      const options = {
        ...opts,
        cwd,
        env: {},
        config: {
          mcp: {
            "remote.test": {
              type: "remote",
              url: `${server.url.origin}/mcp`,
              headers: { Authorization: "Bearer fixture" },
            },
          },
        },
        scope: { mcp: ["remote.test"], skills: ["keep"] },
      }
      const config = await codexThreadConfig(client, options, 5000)
      const canContinue = codexCanContinue(client, options, 5000, config)
      const started = await client.request<{ thread: { id: string } }>(
        "thread/start",
        {
          cwd,
          approvalPolicy: "never",
          sandbox: "danger-full-access",
          ephemeral: true,
          config,
        },
      )
      await client.request("turn/start", {
        threadId: started.thread.id,
        input: [{ type: "text", text: "hello" }],
      })
      for (let i = 0; i < 100 && (!modelInput || !calls.length); i++)
        await Bun.sleep(50)
      expect(calls).toContain("initialize Bearer fixture")
      expect(modelInput).toContain("/keep/SKILL.md")
      expect(modelInput).not.toContain("/omit/SKILL.md")
      expect(modelInput).not.toContain("/native-denied/SKILL.md")
      expect(existsSync(marker)).toBe(false)
      expect(await canContinue?.()).toBe(true)
      const added = join(cwd, ".agents", "skills", "later", "SKILL.md")
      mkdirSync(join(cwd, ".agents", "skills", "later"), { recursive: true })
      writeFileSync(
        added,
        "---\nname: later\ndescription: installed between turns\n---\nhello\n",
      )
      expect(await canContinue?.()).toBe(false)
      const refreshed = await codexThreadConfig(client, options, 5000)
      expect(refreshed.skills).toMatchObject({
        config: expect.arrayContaining([{ path: added, enabled: false }]),
      })
    } finally {
      await client?.close()
      server.stop(true)
      rmSync(cwd, { recursive: true, force: true })
    }
  },
  15000,
)
