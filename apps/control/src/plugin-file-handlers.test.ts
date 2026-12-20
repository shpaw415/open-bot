import { afterAll, describe, expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { sha256 } from "./passwords"
import {
  fileHandlersFor,
  handlePluginFileHandlers,
  isPluginFileHandlersPath,
} from "./plugin-file-handlers"
import { clearPluginPageState, registerPageTokenForTests } from "./plugin-pages"
import { createServer } from "./server"

const dashboard = (handlers: unknown[], commands: unknown[]) => ({
  dashboard: {
    pages: { entry: "server.ts" },
    commands,
    fileHandlers: handlers,
  },
})
const sheets = {
  pluginId: "sheets",
  enabled: true,
  manifest: dashboard(
    [
      { command: "edit", extensions: [".csv", ".tsv"], mode: "open" },
      { command: "import", extensions: [".csv"], mode: "send" },
    ],
    [
      { id: "edit", title: "Tableur", tab: "main" },
      { id: "import", title: "Importer", tab: "main" },
    ],
  ),
}
const viewer = {
  pluginId: "viewer",
  enabled: true,
  manifest: dashboard(
    [{ command: "view", extensions: [".png"], mode: "open" }],
    [{ id: "view", title: "Visionneuse", tab: "main" }],
  ),
}
const disabled = {
  pluginId: "old-sheets",
  enabled: false,
  manifest: dashboard(
    [{ command: "edit", extensions: [".csv"], mode: "open" }],
    [{ id: "edit", title: "Ancien tableur", tab: "main" }],
  ),
}
const plain = {
  pluginId: "plain",
  enabled: true,
  manifest: { dashboard: { pages: { entry: "server.ts" } } },
}
const others = {
  pluginId: "secret-app",
  enabled: true,
  manifest: dashboard(
    [{ command: "go", extensions: [".csv"], mode: "open" }],
    [{ id: "go", title: "Autre utilisateur", tab: "main" }],
  ),
}
const rows: Record<string, unknown[]> = {
  "user-1": [sheets, viewer, disabled, plain],
  "user-2": [others],
}
const session = { userId: "user-1", expiresAt: Date.now() + 60_000 }
const db = {
  installedPlugins: (userId: string) => rows[userId] ?? [],
  sessionByHash: (hash: string) => (hash === sha256("tok") ? session : null),
  userById: (id: string) =>
    id === "user-1" ? { id, disabled: false, mustChangePassword: false } : null,
  getSetting: () => null,
} as unknown as Db

describe("plugin file handlers", () => {
  process.env.PORT = "0"
  const server = createServer(db, {} as never, "127.0.0.1", {
    emit() {},
  } as never)
  const base = `http://127.0.0.1:${server.port}`
  const token1 = "a".repeat(64)
  const token2 = "b".repeat(64)
  registerPageTokenForTests("user-1", "sheets", token1)
  registerPageTokenForTests("user-2", "secret-app", token2)
  afterAll(() => {
    server.stop(true)
    clearPluginPageState()
  })
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/plugins/file-handlers${path}`, { headers })
  const page = (token: string) => ({ "x-open-bot-page-token": token })

  test("a page token lists its user's enabled handlers, named by the command", async () => {
    const response = await get("", page(token1))
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const { handlers } = (await response.json()) as { handlers: unknown[] }
    expect(handlers).toEqual([
      {
        pluginId: "sheets",
        id: "sheets:edit",
        label: "Tableur",
        command: "edit",
        mode: "open",
        extensions: [".csv", ".tsv"],
      },
      {
        pluginId: "sheets",
        id: "sheets:import",
        label: "Importer",
        command: "import",
        mode: "send",
        extensions: [".csv"],
      },
      {
        pluginId: "viewer",
        id: "viewer:view",
        label: "Visionneuse",
        command: "view",
        mode: "open",
        extensions: [".png"],
      },
    ])
    // A disabled install, a plugin with no handler and another user's app
    // are never in it.
    expect(JSON.stringify(handlers)).not.toContain("old-sheets")
    expect(JSON.stringify(handlers)).not.toContain("secret-app")
  })

  test("ext filters with or without the dot, in any case; an unknown one is empty", async () => {
    const ids = async (query: string) =>
      (
        (await (await get(query, page(token1))).json()) as {
          handlers: { id: string }[]
        }
      ).handlers.map((item) => item.id)
    expect(await ids("?ext=csv")).toEqual(["sheets:edit", "sheets:import"])
    expect(await ids("?ext=.CSV")).toEqual(["sheets:edit", "sheets:import"])
    expect(await ids("?ext=PNG")).toEqual(["viewer:view"])
    expect(await ids("?ext=.xyz")).toEqual([])
    expect(await ids("?ext=")).toEqual([])
  })

  test("another user's token sees only that user's handlers", async () => {
    const { handlers } = (await (await get("", page(token2))).json()) as {
      handlers: { pluginId: string }[]
    }
    expect(handlers.map((item) => item.pluginId)).toEqual(["secret-app"])
  })

  test("neither a session cookie, the agent token nor a made-up page token reads it", async () => {
    expect((await get("")).status).toBe(401)
    expect((await get("", { cookie: "ob_session=tok" })).status).toBe(401)
    expect((await get("", { authorization: "Bearer anything" })).status).toBe(
      401,
    )
    expect((await get("", page("c".repeat(64)))).status).toBe(401)
    const post = await fetch(`${base}/api/plugins/file-handlers`, {
      method: "POST",
      headers: page(token1),
    })
    expect(post.status).toBe(405)
  })

  test("conflicts and overrides stay closed to a page token", async () => {
    for (const [path, method] of [
      ["/api/plugins/conflicts", "GET"],
      ["/api/plugins/overrides", "POST"],
    ] as const) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...page(token1), "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      })
      expect(response.status).toBe(401)
    }
  })

  test("the helpers: the path, the answer without the server", () => {
    expect(isPluginFileHandlersPath("/api/plugins/file-handlers")).toBe(true)
    expect(isPluginFileHandlersPath("/api/plugins/file-handlers/x")).toBe(false)
    expect(fileHandlersFor(db, "nobody")).toEqual([])
    expect(
      handlePluginFileHandlers(
        new Request("http://x/api/plugins/file-handlers"),
        new URL("http://x/api/plugins/file-handlers"),
        db,
      ).status,
    ).toBe(401)
  })
})
