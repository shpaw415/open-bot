import { expect, test } from "bun:test"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabaseReader } from "@open-bot/db"
import { serveDesktopFleet } from "../../../../scripts/serve-desktop-fleet"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { installPage } from "./page-test-support"
import { binding } from "./protocol"
import { desktopReadGateway } from "./read-gateway"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ob-read-"))
  const database = join(dir, "control.sqlite")
  const path = join(dir, "fleet.json")
  const access = join(dir, "access.json")
  const args = [database, path, access]
  const { db, store, placement, close } = fixture(database)
  const { owner, node, generation } = placement
  const login = account(db, owner)
  account(db, owner, "other")
  const bob = account(db, "bob")
  personalMemory(db, owner)
  const row = store.started(node, generation)
  const digest = binding(row)
  const grant = {
    owner,
    generation,
    digest,
    lifecycle: "/keys/supervisor",
    services: {
      chat: "/keys/chat",
      memory: "/keys/memory",
      screen: "/keys/screen",
    },
  }
  const host = {
    node,
    user: "node",
    address: "127.0.0.1",
    port: 2222,
    knownHosts: "/keys/known",
    grants: [grant],
  }
  writeFileSync(path, JSON.stringify([host]), { mode: 0o600 })
  const approval = {
    digest,
    revision: row.revision,
    tokenHash: login.sessionTokenHash,
    expiresAt: login.sessionExpiresAt,
  }
  const save = (value: unknown) =>
    writeFileSync(access, JSON.stringify(value), { mode: 0o600 })
  save([approval])
  return {
    db,
    store,
    row,
    args,
    database,
    approval,
    bob,
    save,
    start: () => serveDesktopFleet(args),
    cleanup() {
      close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("gateway readers cannot write and see logout without migrating or creating a database", () => {
  const { database, db, cleanup } = setup()
  const reader = openDatabaseReader(database)
  try {
    const missing = `${database}.missing`
    expect(() => openDatabaseReader(missing)).toThrow()
    expect(existsSync(missing)).toBe(false)
    expect(() => reader.setDisabled("alice", true)).toThrow()
    expect(db.userById("alice")?.disabled).toBe(false)
    db.setDisabled("alice", true)
    expect(reader.userById("alice")?.disabled).toBe(true)
  } finally {
    reader.close()
    cleanup()
  }
})

test("the operator must approve a particular login, assignment, current revision and bounded window", async () => {
  const { db, start, approval, bob, save, cleanup } = setup()
  try {
    for (const value of [
      [],
      [approval, approval],
      [null],
      [{ ...approval, token: "private" }],
      [{ ...approval, tokenHash: bob.sessionTokenHash }],
      [{ ...approval, digest: "0".repeat(64) }],
      [{ ...approval, revision: 2 }],
      [{ ...approval, expiresAt: Date.now() - 1 }],
      [{ ...approval, expiresAt: Date.now() + 3600000 }],
    ]) {
      save(value)
      await expect(start()).rejects.toThrow()
    }
    save([approval])
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    await expect(start()).rejects.toThrow()
    db.setSetting("team_config", "{}")
    await expect(start()).rejects.toThrow()
    db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
    db.forcePasswordReset("alice")
    await expect(start()).rejects.toThrow()
  } finally {
    cleanup()
  }
})

test("only loopback dashboard reads can reach the gateway", async () => {
  const { start, cleanup, db } = setup()
  const gateway = await start()
  const origin = `http://127.0.0.1:${gateway.port}`
  const headers = { origin, cookie: "ob_session=alice" }
  const url = `${origin}/api/opencode/session`
  try {
    for (const [extra, status] of [
      [{ origin: "https://other.invalid" }, 403],
      [{ host: "example.org" }, 403],
      [{ authorization: "Bearer private" }, 403],
      [{ cookie: "ob_session=other" }, 403],
      [{ cookie: "ob_session=alice; ob_session=other" }, 401],
      [{ cookie: "" }, 401],
    ] as const) {
      expect(
        (await fetch(url, { headers: { ...headers, ...extra } })).status,
      ).toBe(status)
    }
    expect(
      (await fetch(url, { headers: { cookie: headers.cookie } })).status,
    ).toBe(403)
    for (const path of [
      "/",
      "/api/desktop/start",
      "/api/desktop/stop",
      "/api/events",
      "/api/admin",
      "/llm/",
      "/api/skills",
    ]) {
      expect(
        (await fetch(origin + path, { headers, method: "POST" })).status,
      ).toBe(404)
    }
    expect(
      (await fetch(`${url}/ses_demo/prompt_async`, { headers, method: "POST" }))
        .status,
    ).toBe(400)
    db.setDisabled("alice", true)
    expect((await fetch(url, { headers })).status).toBe(403)
    await gateway.closed
  } finally {
    await gateway.close()
    cleanup()
  }
})

test("sleep, expiry and approval replacement retire even an idle gateway", async () => {
  for (const change of ["sleep", "expire", "replace"]) {
    const { start, cleanup, save, approval, store, row } = setup()
    if (change === "expire")
      save([{ ...approval, expiresAt: Date.now() + 350 }])
    const gateway = await start()
    try {
      if (change === "sleep") store.desktopIntent(row, "sleeping")
      if (change === "replace") save([])
      await gateway.closed
    } finally {
      await gateway.close()
      cleanup()
    }
  }
}, 10000)

test("the executable redacts even malformed approval files", () => {
  const { args, save, cleanup } = setup()
  try {
    save([{ token: "do-not-print" }])
    const cli = join(
      import.meta.dir,
      "../../../../scripts/serve-desktop-fleet.ts",
    )
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", cli, ...args],
      { timeout: 5000 },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stdout.toString()).toBe("")
    expect(result.stderr.toString()).toBe("Desktop read gateway unavailable\n")
  } finally {
    cleanup()
  }
})

test("only the approved browser tab can use the dashboard, with no API fallback", async () => {
  const { args, db, cleanup } = setup()
  const gateway = await serveDesktopFleet(args, {
    script: "script",
    style: "style",
  })
  try {
    const origin = `http://127.0.0.1:${gateway.port}`
    const cookie = "ob_session=alice"
    const navigation = {
      cookie,
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
      "sec-fetch-site": "none",
    }
    const page = await fetch(origin, { headers: navigation })
    expect(page.status).toBe(200)
    expect(page.headers.get("cache-control")).toBe("no-store")
    expect(page.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    )
    expect(page.headers.get("content-security-policy")).not.toContain("img-src")
    const key = (await page.text()).match(
      /name="ob-fleet" content="([^"]+)"/,
    )?.[1]
    if (!key) throw new Error("Missing tab key")
    const rejectedNavigation: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-dest": "iframe" },
      { origin: "http://localhost" },
      { cookie: "ob_session=other" },
      { authorization: "Basic aaa" },
    ]
    for (const change of rejectedNavigation) {
      expect(
        (await fetch(origin, { headers: { ...navigation, ...change } })).status,
      ).toBe(403)
    }
    const headers = {
      origin,
      cookie,
      "x-ob-fleet": key,
      "sec-fetch-site": "same-origin",
    }
    const post = (path: string, change: Record<string, string> = {}) =>
      fetch(origin + path, {
        method: "POST",
        headers: { ...headers, ...change },
      })
    expect((await post("/fleet/session")).status).toBe(204)
    for (const path of [
      "/api/opencode/session",
      "/fleet/session?owner=bob",
      "/fleet/messages",
      "/fleet/prompt",
      "/fleet.js",
    ]) {
      expect((await post(path)).status).toBe(403)
    }
    const rejectedSessions: Record<string, string>[] = [
      { origin: "" },
      { origin: "https://example.org" },
      { "x-ob-fleet": "other" },
      { "sec-fetch-site": "same-site" },
      { cookie: "ob_session=other" },
    ]
    for (const change of rejectedSessions)
      expect((await post("/fleet/session", change)).status).toBe(403)
    expect(
      (await post("/fleet/messages", { "x-ob-thread": "ses_1/prompt_async" }))
        .status,
    ).toBe(403)
    expect(
      (
        await post("/fleet/messages", {
          "x-ob-thread": "ses_1",
          "x-ob-before": "%ff",
        })
      ).status,
    ).toBe(403)
    db.deleteSession("alice")
    expect((await post("/fleet/session")).status).toBe(401)
    await gateway.closed
  } finally {
    await gateway.close()
    cleanup()
  }
})

test("a standby hold stops both gateway modes and blocks reopening", async () => {
  const { args, start, cleanup } = setup()
  const gateway = await start()
  try {
    writeFileSync(join(args[0], "..", ".standby-hold"), "held")
    await gateway.closed
    await expect(start()).rejects.toThrow()
    await expect(
      serveDesktopFleet(args, { script: "", style: "" }),
    ).rejects.toThrow()
  } finally {
    await gateway.close()
    cleanup()
  }
})

const reviewed = {
  id: "7".repeat(32),
  thread: "ses_demo",
  providerID: "fixture",
  modelID: "chat",
  textHash: "f".repeat(64),
}
const assets = { script: "", style: "" }

test("chat needs a distinct reviewed text grant and never broadens a read gateway", async () => {
  const { args, approval, save, cleanup } = setup()
  const chat = () => serveDesktopFleet(args, assets, { chat: true })
  try {
    await expect(chat()).rejects.toThrow()
    for (const turn of [
      null,
      { ...reviewed, id: "../bad" },
      { ...reviewed, text: "plaintext" },
      { ...reviewed, textHash: "unknown" },
      { ...reviewed, thread: "ses_demo/message" },
      { ...reviewed, modelID: "" },
      { ...reviewed, providerID: "" },
      { ...reviewed, attachments: [] },
    ]) {
      save([{ ...approval, turn }])
      await expect(chat()).rejects.toThrow()
    }
    save([{ ...approval, turn: reviewed, expiresAt: Date.now() + 400000 }])
    await expect(chat()).rejects.toThrow()
    save([{ ...approval, turn: reviewed }])
    await expect(serveDesktopFleet(args)).rejects.toThrow()
    await expect(serveDesktopFleet(args, assets)).rejects.toThrow()
    await expect(
      serveDesktopFleet(args, undefined, { chat: true }),
    ).rejects.toThrow()
    expect(existsSync(join(args[0], "..", `.fleet-turn-${reviewed.id}`))).toBe(
      false,
    )
  } finally {
    cleanup()
  }
})

test("a turn is reserved before listening and stays spent across restart and approval replacement", async () => {
  const { args, approval, save, cleanup } = setup()
  save([{ ...approval, turn: reviewed }])
  const start = () => serveDesktopFleet(args, assets, { chat: true })
  const gateway = await start()
  try {
    await expect(start()).rejects.toThrow()
    const origin = `http://127.0.0.1:${gateway.port}`
    const cookie = "ob_session=alice"
    const shell = await (
      await fetch(origin, {
        headers: {
          cookie,
          "sec-fetch-site": "none",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      })
    ).text()
    expect(shell).toContain('name="ob-turn"')
    expect(shell).not.toContain(reviewed.textHash)
    expect(shell).not.toContain(reviewed.id)
    expect(shell).not.toContain(approval.tokenHash)
    const key = shell.match(/name="ob-fleet" content="([^"]+)"/)?.[1]
    if (!key) throw new Error("Missing login key")
    const send = (extra: Record<string, string> = {}) =>
      fetch(`${origin}/fleet/send`, {
        method: "POST",
        headers: {
          origin,
          cookie,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-ob-thread": reviewed.thread,
          "x-ob-fleet": key,
          ...extra,
        },
        body: JSON.stringify({ parts: [{ type: "text", text: "wrong" }] }),
      })
    expect((await send({ origin: "https://example.org" })).status).toBe(403)
    expect((await send({ cookie: "ob_session=other" })).status).toBe(403)
    expect((await send({ "x-ob-fleet": "other" })).status).toBe(403)
    expect((await send({ "x-ob-thread": "ses_other" })).status).toBe(409)
    expect((await send()).status).toBe(400)
    save([{ ...approval, turn: reviewed }])
    await gateway.closed
    await expect(start()).rejects.toThrow()
  } finally {
    await gateway.close()
    cleanup()
  }
})

test("database aliases cannot reopen a reserved turn or bypass a hold", async () => {
  const { args, database, start, approval, save, cleanup } = setup()
  save([{ ...approval, turn: reviewed }])
  const gateway = await serveDesktopFleet(args, assets, { chat: true })
  try {
    const dir = join(database, "..")
    const other = join(dir, "other")
    mkdirSync(other)
    const alias = join(dir, "alias")
    symlinkSync(dir, alias)
    const reopen = (path: string) =>
      serveDesktopFleet([path, ...args.slice(1)], assets, { chat: true })
    await expect(reopen(join(alias, "control.sqlite"))).rejects.toThrow(
      "Invalid controller database path",
    )
    const copy = join(other, "control.sqlite")
    linkSync(database, copy)
    await gateway.closed
    await expect(reopen(copy)).rejects.toThrow(
      "Invalid controller database path",
    )
    await expect(reopen(database)).rejects.toThrow(
      "Invalid controller database path",
    )
    save([approval])
    await expect(start()).rejects.toThrow("Invalid controller database path")
  } finally {
    await gateway.close()
    cleanup()
  }
})

test("interactive access requires a trusted viewer and a fresh, matching exclusive hold", async () => {
  const { db, args, approval, save, cleanup } = setup()
  const root = join(args[0], "..", "viewer")
  const script = join(root, "core/rfb.js")
  const screen = { id: "a".repeat(32), thread: "ses_demo", display: 2 }
  const start = () => serveDesktopFleet(args, assets, { viewer: root })
  try {
    mkdirSync(join(root, "core"), { recursive: true, mode: 0o700 })
    mkdirSync(join(root, "vendor"), { mode: 0o700 })
    writeFileSync(join(root, "vnc.html"), "unused", { mode: 0o600 })
    writeFileSync(script, "trusted", { mode: 0o600 })
    await expect(start()).rejects.toThrow()
    save([{ ...approval, screen }])
    await expect(start()).rejects.toThrow()
    const row = {
      userId: "alice",
      sessionId: screen.thread,
      display: 2,
      rfbPort: 5902,
      lastActiveAt: Date.now(),
    }
    db.upsertThreadScreen(row)
    for (const change of [
      { screen: null },
      { screen: { ...screen, id: "../path" } },
      { screen: { ...screen, thread: "ses_other" } },
      { screen: { ...screen, display: 3 } },
      { screen: { ...screen, owner: "bob" } },
      { expiresAt: Date.now() + 310000 },
      { turn: reviewed },
    ]) {
      save([{ ...approval, screen, ...change }])
      await expect(start()).rejects.toThrow()
    }
    save([{ ...approval, screen }])
    await expect(serveDesktopFleet(args)).rejects.toThrow()
    await expect(serveDesktopFleet(args, assets)).rejects.toThrow()
    await expect(
      serveDesktopFleet(args, assets, { chat: true }),
    ).rejects.toThrow()
    await expect(
      serveDesktopFleet(args, assets, { chat: true, viewer: root }),
    ).rejects.toThrow()
    symlinkSync(script, join(root, "vendor/alias.js"))
    await expect(start()).rejects.toThrow()
    rmSync(join(root, "vendor/alias.js"))
    const gateway = await start()
    try {
      const origin = `http://127.0.0.1:${gateway.port}`
      const cookie = "ob_session=alice"
      const page = await fetch(origin, {
        headers: {
          cookie,
          "sec-fetch-site": "none",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      })
      expect(page.headers.get("content-security-policy")).toContain(
        "img-src data:;",
      )
      const html = await page.text()
      expect(html).toContain('name="ob-screen" content="ses_demo"')
      const key = html.match(/name="ob-fleet" content="([^"]+)"/)?.[1] ?? ""
      const headers = {
        cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "x-ob-fleet": key,
        "content-type": "application/json",
      }
      const post = (sessionId: string, change: Record<string, string> = {}) =>
        fetch(`${origin}/fleet/screen`, {
          method: "POST",
          headers: { ...headers, ...change },
          body: JSON.stringify({ sessionId }),
        })
      expect((await post("ses_other")).status).toBe(403)
      expect(
        (await post(screen.thread, { "x-ob-fleet": "wrong" })).status,
      ).toBe(403)
      expect(
        (await post(screen.thread, { origin: "https://example.com" })).status,
      ).toBe(403)
      expect(
        (await post(screen.thread, { cookie: "ob_session=other" })).status,
      ).toBe(403)
      expect((await post(screen.thread)).status).toBe(200)
      const get = (path: string) => fetch(origin + path, { headers })
      for (const path of [
        "/api/desktop",
        "/api/desktop/screen",
        "/desktop/view/vnc.html",
        "/desktop/view/websockify",
      ])
        expect((await get(path)).status).toBe(403)
      writeFileSync(script, "changed")
      expect(await (await get("/desktop/view/core/rfb.js")).text()).toBe(
        "trusted",
      )
      const pulse = () =>
        fetch(`${origin}/fleet/session`, { method: "POST", headers })
      expect((await pulse()).status).toBe(204)
      db.upsertThreadScreen({ ...row, display: 3, rfbPort: 5903 })
      expect((await pulse()).status).toBe(403)
      expect((await post(screen.thread)).status).toBe(403)
      db.upsertThreadScreen(row)
      expect((await post(screen.thread)).status).toBe(403)
    } finally {
      await gateway.close()
    }
    await expect(start()).rejects.toThrow()
  } finally {
    cleanup()
  }
})

test("app grants require an explicit browser option, dedicated page key and exact bounded fields", async () => {
  const { db, args, approval, cleanup } = setup()
  const app = { ...installPage(db), sha256: "f".repeat(64) }
  try {
    const inventory = await Bun.file(args[1]).json()
    // Stop a well-formed grant at the first live authority check, before
    // any network operation. Malformed grants must fail before that point.
    let checks = 0
    const current = () => {
      checks++
      return false
    }
    const start = (entries: unknown[], enabled = true, browser = true) =>
      desktopReadGateway(
        db,
        inventory,
        entries,
        current,
        browser ? assets : undefined,
        { apps: enabled },
      )
    const valid = [{ ...approval, app }]
    await expect(start(valid)).rejects.toThrow()
    inventory[0].grants[0].services.page = "/keys/page"
    await expect(start(valid, false)).rejects.toThrow()
    await expect(start(valid, true, false)).rejects.toThrow()
    for (const change of [
      { app: null },
      { app: { ...app, port: 4740 } },
      { app: { ...app, sha256: "invalid" } },
      { app: { ...app, installId: 42 } },
      { app: { ...app, tabId: "" } },
      { expiresAt: Date.now() + 310000 },
    ]) {
      await expect(start([{ ...approval, app, ...change }])).rejects.toThrow()
    }
    expect(checks).toBe(0)
    await expect(start(valid)).rejects.toThrow()
    expect(checks).toBe(1)
  } finally {
    cleanup()
  }
})
