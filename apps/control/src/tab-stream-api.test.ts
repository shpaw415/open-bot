import { expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { sha256 } from "./passwords"
import { clearPluginPageState, parsePageFramePath } from "./plugin-pages"
import { createServer } from "./server"
import { tabStreams } from "./tab-stream"
import { publishTab } from "./tab-stream-api"

test("signed-in Classic and Desktop frames can receive only their authorized stream", async () => {
  const db = openDatabase(":memory:")
  const user = "owner",
    plugin = "test-app",
    thread = "ses_1",
    install = "test-installed"
  const previous = process.env.OPEN_BOT_DESKTOP_MODE
  const oldPort = process.env.PORT
  process.env.PORT = "0"
  process.env.OPEN_BOT_DESKTOP_MODE = "1"
  const server = createServer(
    db,
    {} as never,
    "127.0.0.1",
    new Proxy({}, { get: () => () => {} }) as never,
  )
  const base = `http://127.0.0.1:${server.port}`
  const post = (path: string, body: unknown, extra = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        origin: base,
        cookie: "ob_session=first",
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        ...extra,
      },
      body: JSON.stringify(body),
    })
  try {
    db.createUser({
      id: user,
      email: "owner@example.org",
      passwordHash: "_",
      role: "user",
      createdAt: Date.now(),
      mustChangePassword: false,
      disabled: false,
      marketplaceApiKey: null,
    })
    for (const id of ["first", "other"])
      db.createSession({
        id,
        userId: user,
        tokenHash: sha256(id),
        expiresAt: Date.now() + 3600000,
      })
    db.upsertThreadScreen({
      userId: user,
      sessionId: thread,
      display: 2,
      rfbPort: 5902,
      lastActiveAt: Date.now(),
    })
    for (const id of [plugin, "forbidden"])
      db.createInstalledPlugin({
        id: id === plugin ? install : id,
        userId: user,
        pluginId: id,
        version: "1.0.0",
        readme: null,
        enabled: true,
        manifest: JSON.stringify({
          id,
          name: id,
          compatibility: { minApiVersion: "1.12.0" },
          permissions: id === plugin ? { desktopShare: true } : {},
          dashboard: {
            pages: { entry: "server.ts" },
            tabs: [{ id: "watch", kind: "app", title: "Watch" }],
          },
        }),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
    const publishing = {
      op: "begin",
      plugin,
      thread,
      tabId: "B".repeat(32),
      audio: false,
    }
    const path = "/api/tab-stream/view"
    expect((await post("/api/tab-stream/publish", publishing)).ok).toBe(false)
    expect(
      (
        await publishTab(
          db,
          user,
          { ...publishing, plugin: "forbidden" },
          async () => true,
        )
      ).ok,
    ).toBe(false)
    expect((await publishTab(db, user, publishing, async () => false)).ok).toBe(
      false,
    )
    for (const desktop of [false, true]) {
      const revision = db.installedPlugin(user, plugin)?.frameRevision
      if (!revision) throw Error("Expected a live revision")
      const mint = async (extra = {}) => {
        const res = await post("/api/pages/frame", {
          pluginId: plugin,
          path: "/",
          ...extra,
        })
        expect(res.status).toBe(200)
        return parsePageFramePath(
          new URL((await res.json()).frameUrl, base).pathname,
        )?.token
      }
      const frame = await mint(
        desktop
          ? {
              desktop: {
                version: 1,
                installId: install,
                frameRevision: revision,
                tabId: "watch",
              },
            }
          : {},
      )
      const binding = { plugin, thread, frame, install, revision }
      const join = { ...binding, op: "join", source: "tab", audio: false }
      const grant = await publishTab(db, user, publishing, async () => true)
      expect(grant.status).toBe(200)
      for (const other of [
        { frame: await mint({ passive: true }) },
        { frame: await mint({ frameSurface: "modal" }) },
        { revision: "stale" },
        { install: "wrong" },
        { thread: "other" },
        { plugin: "forbidden" },
        { audio: true },
      ])
        expect((await post(path, { ...join, ...other })).ok).toBe(false)
      for (const headers of [
        { cookie: "ob_session=other" },
        { origin: "https://wrong.example" },
        { authorization: "Bearer other" },
        { cookie: "" },
      ])
        expect((await post(path, join, headers)).ok).toBe(false)
      const joined = await post(path, join)
      expect(joined.status).toBe(200)
      const viewer = await joined.json()
      const pub = await grant.json()
      expect(
        tabStreams.publish(user, { ...pub, op: "chunk", seq: 0, chunk: "YWJj" })
          .ok,
      ).toBe(true)
      const pull = { ...binding, ...viewer, op: "pull", seq: 0 }
      expect((await post(path, { ...pull, frame: await mint() })).ok).toBe(
        false,
      )
      expect(await (await post(path, pull)).text()).toBe("abc")
      if (desktop) db.deleteSession("first")
      else {
        db.setInstalledPluginEnabled(user, plugin, false)
        db.setInstalledPluginEnabled(user, plugin, true)
      }
      expect((await post(path, pull)).ok).toBe(false)
      expect(tabStreams.publish(user, { ...pub, op: "poll" }).ok).toBe(false)
    }
  } finally {
    tabStreams.end(user)
    clearPluginPageState()
    server.stop(true)
    db.close()
    if (previous === undefined) delete process.env.OPEN_BOT_DESKTOP_MODE
    else process.env.OPEN_BOT_DESKTOP_MODE = previous
    if (oldPort === undefined) delete process.env.PORT
    else process.env.PORT = oldPort
  }
})
