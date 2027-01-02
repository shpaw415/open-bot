import { expect, spyOn, test } from "bun:test"
import { openDatabase, type User } from "@open-bot/db"
import services from "../../../examples/inference-services/open-bot.plugin.json"
import type { Inspection } from "../../../packages/plugin-kit/src/creator-capabilities"
import { names } from "./env"
import { EventHub } from "./events"
import { sha256 } from "./passwords"
import {
  forgetCreatorThread,
  handleCreatorCapabilities,
} from "./plugin-creator"
import { inferenceSettings } from "./plugin-providers"
import { createServer } from "./server"
import * as threads from "./threads"

const session = "ses_author"
const origin = "http://test/api/plugins/creator-capabilities"
function fixture() {
  const db = openDatabase(":memory:")
  const user: User = {
    id: crypto.randomUUID(),
    email: "creator@example.com",
    passwordHash: "",
    role: "user",
    disabled: false,
    mustChangePassword: false,
    createdAt: 1,
  }
  db.createUser(user)
  const events: string[] = []
  const data: Inspection = {
    generation: "a".repeat(64),
    facts: {
      plugin: services.id,
      access: { voice: 1 },
      effects: {},
      features: {},
      revisions: {},
      partial: false,
      incoming: [],
      outgoing: [],
    },
  }
  let calls = 0
  const hub = new EventHub(async () => null)
  hub.emit = (id, e) => {
    expect(id).toBe(user.id)
    events.push(e.type)
  }
  const ctx = {
    db,
    user,
    hub,
    current: () => true,
    live: async (s: string): Promise<number> => (s === session ? 200 : 400),
    inspect: async (
      _u: string,
      _slug: string,
      link: boolean,
    ): Promise<Inspection | null> => {
      calls++
      return link ? { ...data, facts: null } : data
    },
  }
  const link = (slug = "price", s = session) =>
    handleCreatorCapabilities(
      new Request(origin, {
        method: "POST",
        headers: {
          authorization: "Bearer test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ session: s, slug }),
      }),
      ctx,
    )
  const get = (suffix = "", extra: Record<string, string> = {}) =>
    handleCreatorCapabilities(
      new Request(`${origin}?session=${session}${suffix}`, {
        headers: { "x-open-bot-creator": "1", ...extra },
      }),
      ctx,
    )
  const list = async () => (await (await get()).json()).drafts
  return { db, user, ctx, events, link, get, list, data, calls: () => calls }
}
test("session links are bounded to the owner, survive reopens, and reject a replaced directory", async () => {
  const { db, user, ctx, events, link, get, list, data, calls } = fixture()
  expect(await list()).toEqual([])
  expect((await link("../other")).status).toBe(400)
  expect((await link("a", "ses_background")).status).toBe(403)
  expect(calls()).toBe(0)
  expect((await link()).ok).toBe(true)
  const [draft] = await list()
  expect(Object.keys(draft).sort()).toEqual(["expires", "id", "slug"])
  expect(events).toEqual(["plugin.creator.changed"])
  await link()
  await link("second")
  expect((await list()).map((d: { slug: string }) => d.slug)).toEqual([
    "second",
    "price",
  ])
  expect((await list())[1].id).toBe(draft.id)
  const query = `&draft=${draft.id}`
  const res = await get(query)
  expect(res.headers.get("cache-control")).toContain("no-store")
  expect((await res.json()).facts.plugin).toBe(services.id)
  expect((await get(query, { authorization: "Bearer test" })).status).toBe(403)
  expect(
    (
      await handleCreatorCapabilities(
        new Request(origin, { method: "POST" }),
        ctx,
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await handleCreatorCapabilities(
        new Request(`${origin}?session=ses_other${query}`, {
          headers: { "x-open-bot-creator": "1" },
        }),
        ctx,
      )
    ).status,
  ).toBe(404)
  ctx.user = { ...user, id: "another" }
  expect((await get(query)).status).toBe(404)
  ctx.user = user
  data.generation = "b".repeat(64)
  expect((await get(query)).status).toBe(410)
  await link()
  expect((await get(query)).status).toBe(404)
  forgetCreatorThread(db, user.id, session)
  expect(await list()).toEqual([])
  await link()
  db.resetDesktopState(user.id)
  expect(await list()).toEqual([])
})
test("reject late reads after access loss or deletion, distinguish missing desktop and incomplete edits", async () => {
  const { ctx, link, list, data, get, calls } = fixture()
  await link()
  const query = `&draft=${(await list())[0].id}`
  ctx.live = async () => 409
  expect((await get(query)).status).toBe(503)
  expect(calls()).toBe(1)
  ctx.live = async () => 200
  ctx.inspect = async () => ({ ...data, facts: null })
  expect((await get(query)).status).toBe(422)
  let signedIn = true
  ctx.current = () => signedIn
  ctx.inspect = async () => {
    signedIn = false
    return data
  }
  expect((await get(query)).status).toBe(403)
  signedIn = true
  ctx.inspect = async () => {
    forgetCreatorThread(ctx.db, ctx.user.id, session)
    return data
  }
  expect((await get(query)).status).toBe(403)
})
test("a second dashboard revoking a non-chat provider invalidates status without returning credentials or scanning again", async () => {
  const { ctx, db, user, events, link, get, list, calls } = fixture()
  db.createInstalledPlugin({
    id: "install",
    userId: user.id,
    pluginId: services.id,
    version: services.version,
    frameRevision: "rev",
    manifest: JSON.stringify(services),
    readme: null,
    enabled: true,
    applied: "{}",
    createdAt: 1,
    updatedAt: 1,
  })
  await link()
  const query = `&draft=${(await list())[0].id}`
  const { proof } = await (await get(query)).json()
  const status = async () => {
    const result = await get(`${query}&installed=${services.id}`, {
      "x-open-bot-draft": proof,
    })
    const raw = await result.text()
    expect(raw).not.toContain("test-key")
    expect(raw).not.toContain("https://")
    return JSON.parse(raw).installed
  }
  expect(
    (await get(`${query}&installed=wrong`, { "x-open-bot-draft": proof }))
      .status,
  ).toBe(403)
  const url = "http://test/api/providers/plugins"
  const { providers } = await (
    await inferenceSettings(new Request(url), db, user)
  ).json()
  const { id, baseUrl } = providers[0]
  const post = (action: string) =>
    inferenceSettings(
      new Request(url, {
        method: "POST",
        headers: { "x-open-bot-provider": "1" },
        body: JSON.stringify({ id, baseUrl, key: "test-key", action }),
      }),
      db,
      user,
      ctx.hub,
    )
  expect((await post("authorize")).ok).toBe(true)
  expect((await status()).providers[0].active).toBe(true)
  expect((await post("revoke")).ok).toBe(true)
  expect((await status()).providers[0].active).toBe(false)
  expect(events.slice(1)).toEqual([
    "plugin.grants.changed",
    "plugin.grants.changed",
  ])
  expect(calls()).toBe(2)
})

const image = process.env.TEST_CREATOR_IMAGE
test.skipIf(!image)(
  "offline desktop inspects a fresh React scaffold and follows edits before review",
  async () => {
    const { db, ctx } = fixture()
    const user = ctx.user.id
    db.ensureDesktop({
      userId: user,
      llmToken: "test-agent",
      opencodePassword: "fixture",
      vikingKey: "fixture",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    db.createSession({
      id: "test-browser",
      userId: user,
      tokenHash: sha256("fixture"),
      expiresAt: Date.now() + 60000,
    })
    const name = names(user).opencode
    const docker = (...args: string[]) => {
      const result = Bun.spawnSync(["docker", ...args])
      if (result.exitCode) throw Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    const container = docker(
      "run",
      "--rm",
      "-d",
      "--network",
      "none",
      "--name",
      name,
      "--entrypoint",
      "sleep",
      image ?? "",
      "120",
    )
    // Stand in for the OpenCode session lookup. Use a real control listener,
    // cookie, agent token, database, isolated CLI and bundled inspector.
    const ordinary = spyOn(threads, "relayTargetError").mockResolvedValue({
      base: "unused",
      headers: {},
    })
    const server = createServer(db, {} as never, "127.0.0.1", ctx.hub, {
      port: 0,
    })
    const api = `${server.url.origin}/api/plugins/creator-capabilities`
    const get = (suffix = "", account = user) =>
      fetch(`${api}?session=${session}${suffix}`, {
        headers: {
          cookie: "ob_session=fixture",
          "x-open-bot-account": account,
          "x-open-bot-creator": "1",
        },
      })
    try {
      const edit = (cmd: string) =>
        docker(
          "exec",
          "-u",
          "agent",
          "-e",
          "HOME=/home/agent",
          "-e",
          "OPEN_BOT_LLM_TOKEN=fake",
          container,
          "sh",
          "-ec",
          cmd,
        )
      edit("ob-plugin new stock")
      expect((await get("", "other")).status).toBe(403)
      expect(await (await get()).json()).toEqual({ drafts: [] })
      expect(ordinary).not.toHaveBeenCalled()
      const bind = await fetch(api, {
        method: "POST",
        headers: {
          authorization: "Bearer test-agent",
          "content-type": "application/json",
        },
        body: JSON.stringify({ session, slug: "stock" }),
      })
      expect(bind.status).toBe(200)
      const [draft] = (await (await get()).json()).drafts
      const query = `&draft=${draft.id}`
      const initial = await (await get(query)).json()
      expect(initial.facts.plugin).toBe("stock")
      expect(initial.facts.incoming).toEqual([])
      const file = edit(
        "cd ~/plugins-create/stock; find . -name main.tsx -print -quit",
      )
      expect(file).toEndWith("main.tsx")
      edit(
        `cd ~/plugins-create/stock; printf '\\n%s\\n' 'ob.apps.handle("data.import",{accepts:["text/csv"]},fn)' >> "${file}"`,
      )
      const start = Date.now()
      const updated = await (await get(query)).json()
      expect(updated.snapshot).not.toBe(initial.snapshot)
      expect(updated.facts.incoming[0]?.intent).toBe("data.import")
      expect(Date.now() - start).toBeLessThan(2000)
      edit("echo '{' > ~/plugins-create/stock/open-bot.plugin.json")
      expect((await get(query)).status).toBe(422)
      edit("mv ~/plugins-create/stock ~/plugins-create/moved")
      expect((await get(query)).status).toBe(410)
      edit("mkdir ~/plugins-create/stock")
      expect((await get(query)).status).toBe(410)
    } finally {
      server.stop(true)
      ordinary.mockRestore()
      docker("stop", "-t", "1", container)
    }
  },
  35000,
)
