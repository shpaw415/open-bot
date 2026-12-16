import { afterAll, beforeEach, expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { createOpenbot } from "../../../scripts/openbot-server"
import { sha256 } from "./passwords"
import { clearPluginPageState, registerPageTokenForTests } from "./plugin-pages"
import { createServer } from "./server"

const settings = new Map<string, string>()
const events: unknown[] = []
const pluginId = "notes"
const row = {
  id: "",
  enabled: true,
  pluginId,
  manifest: {
    permissions: { modals: true, presence: true },
    dashboard: {
      modals: [{ id: "review" }],
      floating: [{ id: "inbox" }],
      contributions: [{ slot: "floating.action", command: "compose" }],
    },
  },
}
const db = {
  sessionByHash: (hash: string) =>
    hash === sha256("tok")
      ? { userId: "a", expiresAt: Date.now() + 60000 }
      : null,
  userIdByLlmToken: (key: string) => (key === "desktop" ? "a" : null),
  userById: (id: string) => ({
    id,
    disabled: false,
    mustChangePassword: false,
  }),
  installedPlugin: (_: string, id: string) =>
    id === pluginId ? row : id === "other" ? { ...row, id: "other" } : null,
  getSetting: (k: string) => settings.get(k),
  setSetting: (k: string, v: string) => settings.set(k, v),
  atomic: (fn: () => unknown) => fn(),
} as unknown as Db
const oldPort = process.env.PORT
process.env.PORT = "0"
const server = createServer(db, {} as never, "127.0.0.1", {
  emit: (user: string, event: unknown) => events.push([user, event]),
} as never)
if (oldPort === undefined) delete process.env.PORT
else process.env.PORT = oldPort
const base = `http://127.0.0.1:${server.port}`
const url = `${base}/api/plugins/interactions`
const cookie = { cookie: "ob_session=tok" }
const agent = { authorization: "Bearer desktop" }
const token = "c".repeat(64)
const page = { "x-open-bot-page-token": token }
const sdk = createOpenbot({
  OPEN_BOT_PAGE_TOKEN: token,
  OPEN_BOT_PAGE_OWNER_TOKEN: "owner",
  OPEN_BOT_PLUGIN_ID: pluginId,
  OPEN_BOT_CONTROL_URL: base,
})
beforeEach(() => {
  settings.clear()
  events.length = 0
  row.id = crypto.randomUUID()
  row.enabled = true
  row.manifest.permissions = { modals: true, presence: true }
  registerPageTokenForTests("a", pluginId, token)
})
afterAll(() => {
  server.stop(true)
  clearPluginPageState()
})
const post = (body: unknown, headers: HeadersInit = cookie) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
const list = async () =>
  (await fetch(url, { headers: cookie })).json() as Promise<{
    requests: unknown[]
    widgets: unknown[]
  }>

test("page request, opaque hub event, cookie-only settlement and isolated result", async () => {
  const { requestId } = await sdk.modal.request("review", {
    data: 42,
    deferred: true,
  })
  expect(events).toEqual([
    ["a", { type: "plugin.interactions", properties: {} }],
  ])
  expect((await list()).requests).toEqual([
    {
      requestId,
      id: "review",
      pluginId,
      data: 42,
      deferred: true,
      expiresAt: expect.any(Number),
    },
  ])
  const answer = { op: "settle", requestId, status: "submitted", data: false }
  for (const headers of [page, agent]) {
    expect((await fetch(url, { headers })).status).toBe(403)
    expect((await post(answer, { ...cookie, ...headers })).status).toBe(403)
  }
  expect(await sdk.modal.result(requestId)).toEqual({ status: "pending" })
  expect((await post(answer)).status).toBe(200)
  expect((await post({ ...answer, status: "dismissed" })).status).toBe(409)
  expect(await sdk.modal.result(requestId)).toEqual({
    status: "submitted",
    data: false,
  })
  expect((await list()).requests).toEqual([])
  const wrong = { op: "result", pluginId: "other", requestId }
  expect((await post(wrong, page)).status).toBe(403)
  expect((await post(wrong, agent)).status).toBe(404)
  row.id = "replacement"
  expect((await post({ ...wrong, pluginId }, agent)).status).toBe(404)
})

test("live grants, deadlines, queue and payload limits", async () => {
  const open = { op: "open", pluginId, id: "review" }
  expect((await post(open, {})).status).toBe(401)
  expect((await post({ ...open, data: "x".repeat(17000) })).status).toBe(413)
  expect((await post({ ...open, timeout: -5 })).status).toBe(400)
  expect((await post({ ...open, id: "other" })).status).toBe(403)
  row.manifest.permissions = { modals: false, presence: false }
  expect((await post(open)).status).toBe(403)
  expect((await post({ op: "presence", pluginId }, page)).status).toBe(403)
  row.manifest.permissions.modals = true
  const { requestId } = await sdk.modal.request("review", { timeout: 2 })
  await Bun.sleep(10)
  expect(await sdk.modal.result(requestId)).toEqual({ status: "expired" })
  expect(
    (await post({ op: "settle", requestId, status: "submitted" })).status,
  ).toBe(409)
  for (let i = 0; i < 4; i++) expect((await post(open)).status).toBe(200)
  expect((await post(open)).status).toBe(429)
  row.enabled = false
  expect((await list()).requests).toEqual([])
  expect((await post(open)).status).toBe(409)
})

test("SDK merges and resets both widget kinds; invalid changes fail", async () => {
  await sdk.fab.update("inbox", { badge: 3 })
  await sdk.fab.hide("inbox")
  expect((await list()).widgets).toEqual([
    { pluginId, id: "inbox", patch: { badge: 3, visible: false } },
  ])
  await sdk.fab.reset("inbox")
  await sdk.fab.show("compose")
  expect((await list()).widgets).toEqual([
    { pluginId, id: "compose", patch: { visible: true } },
  ])
  expect(
    (
      await post({
        op: "update",
        pluginId,
        id: "compose",
        patch: { progress: 101 },
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await post({
        op: "update",
        pluginId,
        id: "review",
        patch: { active: true },
      })
    ).status,
  ).toBe(403)
})

test("login endpoint rejects public webhook credentials", async () => {
  let calls = 0
  const off = sdk.onUserLogin(() => calls++)
  const hook = (headers: HeadersInit) =>
    sdk.handleHook(
      new Request(base, {
        method: "POST",
        headers,
        body: JSON.stringify({ event: "user.login", at: Date.now(), pluginId }),
      }),
    )
  expect((await hook(page)).status).toBe(401)
  expect(
    (await hook({ ...page, "x-open-bot-owner-token": "owner" })).status,
  ).toBe(204)
  off()
  expect(calls).toBe(1)
})

test("CLI through listener: presence, fab, receipt, status wait and open wait", async () => {
  async function cli(...args: string[]) {
    const p = Bun.spawn(
      ["sh", `${import.meta.dir}/../../../scripts/ob-plugin.sh`, ...args],
      {
        env: {
          ...process.env,
          OPEN_BOT_LLM_TOKEN: "desktop",
          OPEN_BOT_CONTROL_URL: base,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    if (await p.exited) throw new Error(await new Response(p.stderr).text())
    return JSON.parse(await new Response(p.stdout).text())
  }
  expect(await cli("presence", pluginId)).toEqual(await sdk.user.presence())
  expect(await cli("fab", "update", pluginId, "inbox", '{"badge":2}')).toEqual({
    ok: true,
  })
  const { requestId } = await cli(
    "modal",
    "open",
    pluginId,
    "review",
    "--data",
    "42",
  )
  await post({ op: "settle", requestId, status: "dismissed" })
  expect(await cli("modal", "status", pluginId, requestId, "--wait")).toEqual({
    status: "dismissed",
  })
  expect(
    await cli("modal", "open", pluginId, "review", "--wait", "--timeout", "10"),
  ).toEqual({ status: "expired" })
})
