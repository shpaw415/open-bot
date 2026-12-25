import { expect, test } from "bun:test"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { emptyAppliedLog, openDatabaseReader } from "@open-bot/db"
import { parsePluginManifest } from "@open-bot/plugin-kit"
import { runtimeDigest } from "../../../../packages/plugin-build/src/runtime"
import { fleetViewer } from "../../../../scripts/fleet-viewer"
import { serveDesktopFleet } from "../../../../scripts/serve-desktop-fleet"
import { snapshotRoot } from "../plugin-revision"
import { account, personalMemory } from "./event-test-support"
import { fixture, fleetFixture } from "./fixture.test-support"
import { installPage, reactPageManifest } from "./page-test-support"
import { pageInstallationActive } from "./pages"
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
    host,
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
  const { db, args, start, approval, bob, save, cleanup } = setup()
  try {
    await expect(
      serveDesktopFleet(args, assets, { monitorHolds: true }),
    ).rejects.toThrow()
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

test("live review needs both the chat operator and explicit per-login approval", async () => {
  const { args, approval, save, cleanup } = setup()
  const review = async () => true
  const chat = { chat: true, review }
  try {
    for (const changes of [{}, { liveReview: false }, { liveReview: 1 }]) {
      save([{ ...approval, turn: reviewed, ...changes }])
      await expect(serveDesktopFleet(args, assets, chat)).rejects.toThrow()
    }
    save([{ ...approval, turn: reviewed, liveReview: true }])
    for (const options of [
      { review },
      { chat: true },
      { ...chat, followups: true },
    ])
      await expect(serveDesktopFleet(args, assets, options)).rejects.toThrow()
    const gateway = await serveDesktopFleet(args, assets, chat)
    await gateway.close()
    await gateway.closed
  } finally {
    cleanup()
  }
})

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

test("attachment approvals require the uploads peer and reveal only a count in the composer", async () => {
  const { args, host, approval, save, cleanup } = setup()
  const chat = () => serveDesktopFleet(args, assets, { chat: true })
  const file = {
    filename: "private.txt",
    mime: "text/plain",
    size: 12,
    sha256: "e".repeat(64),
  }
  const turn = { ...reviewed, attachments: [file] }
  try {
    save([{ ...approval, turn }])
    await expect(chat()).rejects.toThrow()
    Object.assign(host.grants[0].services, { uploads: "/keys/uploads" })
    writeFileSync(args[1], JSON.stringify([host]))
    for (const attachments of [
      null,
      [],
      [null],
      [{ ...file, path: "/extra" }],
      [{ ...file, size: 0 }],
      [{ ...file, sha256: "bad" }],
      [{ ...file, filename: "../private.txt" }],
    ]) {
      save([{ ...approval, turn: { ...turn, attachments } }])
      await expect(chat()).rejects.toThrow()
    }
    save([{ ...approval, turn }])
    await expect(serveDesktopFleet(args, assets)).rejects.toThrow()
    const gateway = await chat()
    try {
      const shell = await (
        await fetch(`http://127.0.0.1:${gateway.port}`, {
          headers: {
            cookie: "ob_session=alice",
            "sec-fetch-site": "none",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        })
      ).text()
      const encoded = shell.match(/name="ob-turn" content="([^"]+)"/)?.[1] ?? ""
      expect(JSON.parse(decodeURIComponent(encoded))).toEqual({
        thread: turn.thread,
        providerID: turn.providerID,
        modelID: turn.modelID,
        fileCount: 1,
      })
      expect(shell).not.toContain(file.sha256)
      expect(shell).not.toContain(file.filename)
    } finally {
      await gateway.close()
    }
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
    expect(shell).not.toContain("turnKey")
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

function writeViewer(root: string) {
  mkdirSync(join(root, "core"), { recursive: true, mode: 0o700 })
  mkdirSync(join(root, "vendor"), { mode: 0o700 })
  writeFileSync(join(root, "vnc.html"), "unused", { mode: 0o600 })
  writeFileSync(join(root, "core/rfb.js"), "trusted", { mode: 0o600 })
}

function workspaceFixture() {
  const dir = mkdtempSync(join(tmpdir(), "ob-workspace-"))
  const args = ["control.sqlite", "fleet.json", "access.json"].map((file) =>
    join(dir, file),
  )
  const { db, store, request, placement, second, close } = fleetFixture(args[0])
  const viewer = join(dir, "viewer")
  const save = (index: number, value: unknown) =>
    writeFileSync(args[index], JSON.stringify(value), { mode: 0o600 })
  const start = () =>
    serveDesktopFleet(args, assets, { workspace: true, viewer })
  function cleanup() {
    close()
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    writeViewer(viewer)
    store.register({
      ...request,
      id: "third",
      kinds: ["desktop"],
      volumeSlots: 3,
    })
    store.quota("desktop", 3, 1)
    const third = store.reserve(
      {
        ...request,
        owner: "carol",
        workload: "carol",
        generation: "wake3",
        pinnedNode: "third",
        volumes: ["home3", "local3", "viking3"],
      },
      ["third"],
    )
    const rows = [placement, second, third.placement]
    save(
      1,
      rows.map(({ node, owner, generation }, index) => ({
        node,
        user: "node",
        address: "127.0.0.1",
        port: 2222 + index,
        knownHosts: `/keys/${node}/known`,
        grants: [
          {
            owner,
            generation,
            digest: binding(rows[index]),
            lifecycle: `/keys/${node}/supervisor`,
            services: {
              chat: `/keys/${node}/chat`,
              memory: `/keys/${node}/memory`,
              screen: `/keys/${node}/screen`,
              uploads: `/keys/${node}/uploads`,
            },
          },
        ],
      })),
    )
    const [alice, bob, reader] = rows.map((row) => {
      const login = account(db, row.owner)
      personalMemory(db, row.owner)
      store.started(row.node, row.generation)
      return {
        digest: binding(row),
        revision: row.revision,
        tokenHash: login.sessionTokenHash,
        expiresAt: login.sessionExpiresAt,
      }
    })
    const screen = { id: "a".repeat(32), thread: "ses_screen", display: 2 }
    const hold = {
      userId: "alice",
      sessionId: screen.thread,
      display: 2,
      rfbPort: 5902,
      lastActiveAt: Date.now(),
    }
    db.upsertThreadScreen(hold)
    const desktop = { ...alice, screen }
    const chat = { ...bob, turn: reviewed }
    return {
      db,
      dir,
      args,
      viewer,
      start,
      save,
      cleanup,
      screen,
      hold,
      desktop,
      chat,
      reader,
      alice,
      bob,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}

test("the CLI refuses a single approved host without publishing a port or reserving a screen", () => {
  const { args, dir, save, cleanup, viewer, desktop, screen } =
    workspaceFixture()
  try {
    save(2, [desktop])
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "../../../../scripts/serve-desktop-fleet.ts"),
        "--separate-hosts",
        "--desktop",
        viewer,
        ...args,
      ],
      { timeout: 5000 },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stdout.toString()).toBe("")
    expect(result.stderr.toString()).toBe("Desktop read gateway unavailable\n")
    expect(existsSync(join(dir, `.fleet-screen-${screen.id}`))).toBeFalse()
  } finally {
    cleanup()
  }
})

test.skipIf(!Bun.which("/usr/bin/ssh") || process.platform === "win32")(
  "review terminal EOF cancels stalled SSH inspections before the connection timeout",
  async () => {
    const { args, dir, save, cleanup, viewer, desktop, chat } =
      workspaceFixture()
    let output = ""
    const terminal = new Bun.Terminal({
      data(_, bytes) {
        output += Buffer.from(bytes).toString()
      },
    })
    // Wait for both SSH client banners before sending EOF. Neither server
    // replies, so normal negotiation would time out after five seconds.
    const listeners = [0, 1].map(() => {
      const banner = Promise.withResolvers<void>()
      const listener = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data() {
            banner.resolve()
          },
        },
      })
      return { listener, banner: banner.promise }
    })
    try {
      const nodes = await Bun.file(args[1]).json()
      for (const [i, { listener }] of listeners.entries())
        nodes[i].port = listener.port
      save(1, nodes)
      save(2, [desktop, { ...chat, liveReview: true }])
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "../../../../scripts/serve-desktop-fleet.ts"),
          "--separate-hosts",
          "--workspace",
          viewer,
          "--review",
          ...args,
        ],
        { terminal, timeout: 8000 },
      )
      try {
        const connected = await Promise.race([
          Promise.all(listeners.map(({ banner }) => banner)).then(() => true),
          child.exited.then(() => false),
        ])
        expect(connected).toBeTrue()
        terminal.write("\x04")
        const start = performance.now()
        expect(await child.exited).toBe(1)
        expect(performance.now() - start).toBeLessThan(4000)
        expect(output).not.toContain('"port"')
        expect(
          readdirSync(dir).filter((name) => name.startsWith(".fleet-")),
        ).toBeEmpty()
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL")
        await child.exited
      }
    } finally {
      terminal.close()
      for (const { listener } of listeners) listener.stop(true)
      cleanup()
    }
  },
  12000,
)

test("separate host startup checks approved logins before reserving a chat ID", async () => {
  const { args, dir, save, cleanup, chat } = workspaceFixture()
  try {
    save(2, [chat])
    await expect(
      serveDesktopFleet(args, assets, { chat: true, separateHosts: true }),
    ).rejects.toThrow()
    expect(existsSync(join(dir, `.fleet-turn-${chat.turn.id}`))).toBeFalse()
    const gateway = await serveDesktopFleet(args, assets, { chat: true })
    await gateway.close()
    expect(existsSync(join(dir, `.fleet-turn-${chat.turn.id}`))).toBeTrue()
  } finally {
    cleanup()
  }
})

test("workspace keeps grants exclusive and spends both kinds of receipt only after validation", async () => {
  const {
    db,
    dir,
    args,
    viewer,
    start,
    save,
    cleanup,
    screen,
    hold,
    desktop,
    chat,
    alice,
    bob,
  } = workspaceFixture()
  try {
    for (const approvals of [
      [desktop, bob],
      [alice, chat],
      [{ ...desktop, turn: reviewed }, bob],
      [desktop, { ...alice, turn: reviewed }],
      [desktop, { ...chat, turn: { ...reviewed, modelID: "" } }],
    ]) {
      save(2, approvals)
      await expect(start()).rejects.toThrow()
    }
    // Simulate loss of the exclusive hold during the final durable write.
    let claimed = false
    await expect(
      desktopReadGateway(
        db,
        await Bun.file(args[1]).json(),
        [desktop, chat],
        () => true,
        assets,
        {
          workspace: true,
          viewer: { files: fleetViewer(viewer), claim() {} },
          claimTurns() {
            claimed = true
            db.upsertThreadScreen({ ...hold, display: 3, rfbPort: 5903 })
          },
        },
      ),
    ).rejects.toThrow()
    expect(claimed).toBeTrue()
    db.upsertThreadScreen(hold)
    save(2, [desktop, chat])
    await expect(
      serveDesktopFleet(args, assets, { chat: true, viewer }),
    ).rejects.toThrow()
    await expect(
      serveDesktopFleet(args, undefined, { workspace: true, viewer }),
    ).rejects.toThrow()
    expect(existsSync(join(dir, `.fleet-screen-${screen.id}`))).toBeFalse()
    expect(existsSync(join(dir, `.fleet-turn-${reviewed.id}`))).toBeFalse()
    const gateway = await start()
    await gateway.close()
    expect(existsSync(join(dir, `.fleet-screen-${screen.id}`))).toBeTrue()
    expect(existsSync(join(dir, `.fleet-turn-${reviewed.id}`))).toBeTrue()
    save(2, [desktop])
    await expect(serveDesktopFleet(args, assets, { viewer })).rejects.toThrow()
    save(2, [chat])
    await expect(
      serveDesktopFleet(args, assets, { chat: true }),
    ).rejects.toThrow()
    // A spent turn can interrupt startup after the independent screen claim.
    // The new screen receipt must survive that failure too.
    const fresh = { ...alice, screen: { ...screen, id: "b".repeat(32) } }
    save(2, [fresh, chat])
    await expect(start()).rejects.toThrow()
    expect(existsSync(join(dir, `.fleet-screen-${fresh.screen.id}`))).toBeTrue()
    save(2, [fresh])
    await expect(serveDesktopFleet(args, assets, { viewer })).rejects.toThrow()
  } finally {
    cleanup()
  }
})

test("workspace live review stays with the chat login when another owner's screen is withdrawn", async () => {
  const {
    db,
    args,
    viewer,
    save,
    dir,
    screen,
    cleanup,
    desktop,
    chat,
    reader,
    hold,
  } = workspaceFixture()
  const { id, thread, providerID, modelID } = reviewed
  const draft = {
    ...chat,
    liveReview: true,
    turn: { id, thread, providerID, modelID, reviewFirst: true },
  }
  const authors: string[] = []
  const options = {
    workspace: true,
    viewer,
    review: async ({ owner }: { owner: string }) => {
      authors.push(owner)
      db.upsertThreadScreen({ ...hold, display: 3, rfbPort: 5903 })
      return true
    },
  }
  try {
    for (const approvals of [
      [desktop, chat],
      [{ ...desktop, liveReview: true }, draft],
      [desktop, draft, { ...reader, liveReview: true }],
      [{ ...desktop, liveReview: true, turn: draft.turn }, reader],
    ]) {
      save(2, approvals)
      await expect(serveDesktopFleet(args, assets, options)).rejects.toThrow()
    }
    save(2, [desktop, draft, reader])
    await expect(
      serveDesktopFleet(args, assets, { ...options, followups: true }),
    ).rejects.toThrow()
    await expect(
      serveDesktopFleet(args, assets, { workspace: true, viewer }),
    ).rejects.toThrow()
    expect(existsSync(join(dir, `.fleet-turn-${id}`))).toBeFalse()
    expect(existsSync(join(dir, `.fleet-screen-${screen.id}`))).toBeFalse()
    const gateway = await serveDesktopFleet(args, assets, options)
    try {
      const { post, first } = await draftBrowser(gateway.port, "bob")
      const [alice, carol] = await Promise.all(
        ["alice", "carol"].map((owner) => browserLogin(gateway.port, owner)),
      )
      for (const login of [alice, carol]) {
        expect(login.html).not.toContain('name="ob-turn"')
        expect((await post("review", first, login.headers)).status).toBe(403)
      }
      expect(authors).toBeEmpty()
      const result = await post("review")
      expect(result.status).toBe(204)
      expect(authors).toEqual(["bob"])
      const key = result.headers.get("x-ob-turn")
      if (!key) throw new Error("Missing send key")
      expect((await post("session", key, alice.headers)).status).toBe(403)
      expect((await post("session", key, carol.headers)).status).toBe(204)
      expect((await post("send", key, carol.headers)).status).toBe(403)
      expect((await post("send", key)).status).toBe(400)
    } finally {
      await gateway.close()
    }
  } finally {
    cleanup()
  }
})

test("revoking chat during workspace review leaves the screen login active", async () => {
  const { db, args, dir, viewer, save, cleanup, desktop, chat } =
    workspaceFixture()
  const { id, thread, providerID, modelID } = reviewed
  let reviews = 0
  try {
    save(2, [
      desktop,
      {
        ...chat,
        liveReview: true,
        turn: { id, thread, providerID, modelID, reviewFirst: true },
      },
    ])
    const gateway = await serveDesktopFleet(args, assets, {
      workspace: true,
      viewer,
      review: async () => {
        reviews++
        db.deleteSession("bob")
        return true
      },
    })
    try {
      const { post } = await draftBrowser(gateway.port, "bob")
      const alice = await browserLogin(gateway.port, "alice")
      const result = await post("review")
      expect(reviews).toBe(1)
      expect(result.status).toBe(409)
      expect(result.headers.has("x-ob-turn")).toBeFalse()
      expect(
        readdirSync(dir).filter((name) => name.startsWith(".fleet-turn-")),
      ).toEqual([`.fleet-turn-${id}`])
      expect((await post("session")).status).toBe(401)
      expect((await post("session", undefined, alice.headers)).status).toBe(204)
    } finally {
      await gateway.close()
    }
  } finally {
    cleanup()
  }
})

test("workspace follow-up keys reach only the chat login", async () => {
  const { args, viewer, save, cleanup, desktop, chat, reader } =
    workspaceFixture()
  try {
    const attachments = [
      {
        filename: "notes.txt",
        mime: "text/plain",
        size: 10,
        sha256: "c".repeat(64),
      },
    ]
    save(2, [desktop, { ...chat, turn: { ...chat.turn, attachments } }, reader])
    const gateway = await serveDesktopFleet(args, assets, {
      workspace: true,
      viewer,
      followups: true,
    })
    try {
      const origin = `http://127.0.0.1:${gateway.port}`
      for (const owner of ["alice", "bob", "carol"]) {
        const cookie = `ob_session=${owner}`
        const html = await (
          await fetch(origin, {
            headers: {
              cookie,
              "sec-fetch-site": "none",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          })
        ).text()
        const key = html.match(/name="ob-fleet" content="([^"]+)"/)?.[1]
        if (!key) throw new Error("Missing login key")
        const session = await fetch(`${origin}/fleet/session`, {
          method: "POST",
          headers: {
            cookie,
            origin,
            "sec-fetch-site": "same-origin",
            "x-ob-fleet": key,
          },
        })
        expect(session.status).toBe(204)
        expect(session.headers.get("x-ob-files")).toBe(
          owner === "bob" ? "1" : null,
        )
        expect(html.includes("fileCount")).toBe(owner === "bob")
        const sendKey = session.headers.get("x-ob-turn")
        if (owner === "bob") {
          expect(sendKey).toBeTruthy()
          expect(html).toContain(String(sendKey))
          expect(html).not.toContain(reviewed.id)
          expect(html).not.toContain(reviewed.textHash)
        } else {
          expect(html).not.toContain("turnKey")
          expect(sendKey).toBeNull()
        }
      }
    } finally {
      await gateway.close()
    }
  } finally {
    cleanup()
  }
})

test("read-only workspace access survives retirement of the screen and chat logins", async () => {
  const { db, start, save, cleanup, desktop, chat, reader, hold } =
    workspaceFixture()
  try {
    save(2, [desktop, chat, reader])
    const gateway = await start()
    try {
      const origin = `http://127.0.0.1:${gateway.port}`
      const get = (owner: string) =>
        fetch(origin, {
          headers: {
            cookie: `ob_session=${owner}`,
            "sec-fetch-site": "none",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        })
      const html = await (await get("carol")).text()
      expect(html).not.toMatch(/name="ob-(turn|screen)"/)
      const key = html.match(/name="ob-fleet" content="([^"]+)"/)?.[1]
      if (!key) throw new Error("Missing reader key")
      const post = (path: string) =>
        fetch(origin + path, {
          method: "POST",
          headers: {
            cookie: "ob_session=carol",
            origin,
            "sec-fetch-site": "same-origin",
            "x-ob-fleet": key,
            "x-ob-thread": reviewed.thread,
            "content-type": "application/json",
          },
        })
      expect((await post("/fleet/session")).status).toBe(204)
      expect((await post("/fleet/send")).status).toBe(403)
      expect((await post("/fleet/screen")).status).toBe(403)
      expect((await get("alice")).status).toBe(200)
      db.upsertThreadScreen({ ...hold, display: 3, rfbPort: 5903 })
      expect((await get("alice")).status).toBe(403)
      db.upsertThreadScreen(hold)
      expect((await get("alice")).status).toBe(403)
      expect(await (await get("bob")).text()).toContain('name="ob-turn"')
      db.setDisabled("bob", true)
      expect((await get("bob")).status).toBe(403)
      db.setDisabled("bob", false)
      expect((await get("bob")).status).toBe(403)
      expect((await post("/fleet/session")).status).toBe(204)
    } finally {
      await gateway.close()
    }
  } finally {
    cleanup()
  }
})

test("interactive access requires a trusted viewer and a fresh, matching exclusive hold", async () => {
  const { db, args, host, approval, save, cleanup } = setup()
  const root = join(args[0], "..", "viewer")
  const script = join(root, "core/rfb.js")
  const screen = { id: "a".repeat(32), thread: "ses_demo", display: 2 }
  const start = () => serveDesktopFleet(args, assets, { viewer: root })
  try {
    writeViewer(root)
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
    await expect(
      serveDesktopFleet(args, assets, { viewer: root, monitorHolds: true }),
    ).rejects.toThrow()
    const services = host.grants[0].services
    writeFileSync(
      args[1],
      JSON.stringify([
        {
          ...host,
          grants: [
            {
              ...host.grants[0],
              services: { ...services, hold: "/keys/hold" },
            },
          ],
        },
      ]),
    )
    await expect(start()).rejects.toThrow()
    writeFileSync(args[1], JSON.stringify([host]))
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
    const start = (
      entries: unknown[],
      enabled: boolean | "interactive" = true,
      browser = true,
    ) =>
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
    const interactive = [
      { ...approval, app: { ...app, scriptSha256: "a".repeat(64) } },
    ]
    await expect(start(interactive)).rejects.toThrow()
    const pins = {
      runtimeDigest,
      revision: "c".repeat(64),
      server: "d".repeat(64),
    }
    const reactApp = { ...interactive[0].app, react: pins }
    await expect(
      start([{ ...approval, app: { ...app, react: pins } }]),
    ).rejects.toThrow()
    for (const react of [
      null,
      {},
      { ...pins, revision: [] },
      { ...pins, server: "short" },
      { ...pins, runtimeDigest: "C".repeat(64) },
      { ...pins, html: app.sha256 },
    ]) {
      await expect(
        start([{ ...approval, app: { ...reactApp, react } }], "interactive"),
      ).rejects.toThrow()
    }
    await expect(start(interactive, "interactive", false)).rejects.toThrow()
    await expect(start(valid, "interactive")).rejects.toThrow()
    for (const scriptSha256 of [
      null,
      "bad",
      "a".repeat(63),
      "A".repeat(64),
      true,
    ]) {
      await expect(
        start([{ ...approval, app: { ...app, scriptSha256 } }], "interactive"),
      ).rejects.toThrow()
    }
    for (const option of [
      { claimTurns: () => {} },
      { viewer: { files: new Map(), claim: () => {} } },
    ]) {
      await expect(
        desktopReadGateway(db, inventory, interactive, current, assets, {
          apps: "interactive",
          ...option,
        }),
      ).rejects.toThrow()
    }
    expect(checks).toBe(0)
    await expect(
      start([{ ...approval, app: reactApp }], "interactive"),
    ).rejects.toThrow()
    expect(checks).toBe(1)
    checks = 0
    await expect(start(interactive, "interactive")).rejects.toThrow()
    expect(checks).toBe(1)
    checks = 0
    await expect(start(valid)).rejects.toThrow()
    expect(checks).toBe(1)
  } finally {
    cleanup()
  }
})

test("React frames require the exact known builder, installed receipt and current checkout review", () => {
  const { db, cleanup } = setup()
  try {
    const receipt = {
      runtime: "react-v1" as const,
      runtimeDigest,
      html: "a".repeat(64),
      server: "b".repeat(64),
      revision: "c".repeat(64),
    }
    expect(parsePluginManifest(JSON.stringify(reactPageManifest)).ok).toBe(true)
    const app = installPage(db, reactPageManifest)
    const active = () =>
      pageInstallationActive(db, "alice", { ...app, reactUi: receipt })
    expect(active()).toBe(false)
    db.setInstalledPluginApplied("alice", "report", {
      ...emptyAppliedLog(),
      reactUi: receipt,
    })
    expect(active()).toBe(true)
    expect(pageInstallationActive(db, "alice", app)).toBe(false)
    for (const field of ["runtimeDigest", "html", "server", "revision"]) {
      db.setInstalledPluginApplied("alice", "report", {
        ...emptyAppliedLog(),
        reactUi: { ...receipt, [field]: "f".repeat(64) },
      })
      expect(active()).toBe(false)
    }
    const unknown = { ...receipt, runtimeDigest: "e".repeat(64) }
    db.setInstalledPluginApplied("alice", "report", {
      ...emptyAppliedLog(),
      reactUi: unknown,
    })
    expect(
      pageInstallationActive(db, "alice", { ...app, reactUi: unknown }),
    ).toBe(false)
    const local = installPage(db, reactPageManifest, "report", "alice", "local")
    const localActive = () =>
      pageInstallationActive(db, "alice", { ...local, reactUi: receipt })
    db.setInstalledPluginApplied("alice", "report", {
      ...emptyAppliedLog(),
      reactUi: receipt,
    })
    expect(localActive()).toBe(false)
    const reviewed = {
      snapshot: `${snapshotRoot}/tmp123`,
      revision: receipt.revision,
    }
    // A damaged persisted review may be missing a required field.
    const incomplete = { ...reviewed }
    Reflect.deleteProperty(incomplete, "snapshot")
    for (const review of [
      incomplete,
      { ...reviewed, revision: "old" },
      { ...reviewed, ownerSelected: true },
      { ...reviewed, snapshot: "" },
      { ...reviewed, snapshot: `${snapshotRoot}/tmp123/other` },
    ]) {
      db.setInstalledPluginApplied("alice", "report", {
        ...emptyAppliedLog(),
        reactUi: receipt,
        review,
      })
      expect(localActive()).toBe(false)
    }
    db.setInstalledPluginApplied("alice", "report", {
      ...emptyAppliedLog(),
      reactUi: receipt,
      review: reviewed,
    })
    expect(localActive()).toBe(true)
    const plain = installPage(db)
    expect(
      pageInstallationActive(db, "alice", { ...plain, reactUi: receipt }),
    ).toBe(false)
    expect(pageInstallationActive(db, "alice", plain)).toBe(false)
  } finally {
    cleanup()
  }
})

async function browserLogin(port: number | undefined, owner: string) {
  if (!port) throw new Error("Missing gateway port")
  const origin = `http://127.0.0.1:${port}`
  const cookie = `ob_session=${owner}`
  const html = await (
    await fetch(origin, {
      headers: {
        cookie,
        "sec-fetch-site": "none",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    })
  ).text()
  const key = html.match(/name="ob-fleet" content="([^"]+)"/)?.[1] ?? ""
  if (!key) throw new Error("Missing fleet key")
  return { origin, headers: { cookie, "x-ob-fleet": key }, html }
}

async function draftBrowser(port: number | undefined, owner = "alice") {
  const { thread, providerID, modelID, id } = reviewed
  const { origin, headers, html } = await browserLogin(port, owner)
  const meta = JSON.parse(
    decodeURIComponent(
      html.match(/name="ob-turn" content="([^"]+)"/)?.[1] ?? "",
    ),
  )
  const first = meta.turnKey
  expect(meta).toEqual({
    turnKey: first,
    thread,
    providerID,
    modelID,
    liveReview: true,
    reviewFirst: true,
  })
  expect(html).not.toContain(id)
  const post = (
    path: string,
    turnKey = first,
    extra: Record<string, string> = {},
  ) =>
    fetch(`${origin}/fleet/${path}`, {
      method: "POST",
      headers: {
        origin,
        ...headers,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "x-ob-thread": thread,
        "x-ob-turn": turnKey,
        ...extra,
      },
      body: JSON.stringify(
        path === "review"
          ? { text: "Hello" }
          : { parts: [{ type: "text", text: "Different" }] },
      ),
    })
  return { post, first }
}

test("a live first draft is text-only, cannot send and rotates its key only after review", async () => {
  const { args, approval, save, cleanup } = setup()
  const { id, thread, providerID, modelID } = reviewed
  const turn = { id, thread, providerID, modelID, reviewFirst: true }
  const login = { ...approval, liveReview: true, turn }
  const decisions: string[] = []
  const review = async (input: { text: string }) => {
    decisions.push(input.text)
    return decisions.length > 1
  }
  const start = () => serveDesktopFleet(args, assets, { chat: true, review })
  try {
    for (const change of [
      { reviewFirst: false },
      { reviewFirst: 1 },
      { textHash: reviewed.textHash },
      { attachments: [] },
      { thread: "ses_a/message" },
      { modelID: null },
      { providerID: "" },
      { id: "bad" },
    ]) {
      save([{ ...login, turn: { ...turn, ...change } }])
      await expect(start()).rejects.toThrow()
    }
    save([{ ...approval, turn }])
    await expect(start()).rejects.toThrow()
    await expect(
      serveDesktopFleet(args, assets, { chat: true }),
    ).rejects.toThrow()
    save([login])
    const gateway = await start()
    try {
      const { post, first } = await draftBrowser(gateway.port)
      expect((await post("send")).status).toBe(409)
      expect(
        (await post("review", first, { "x-ob-receipt": "fake" })).status,
      ).toBe(409)
      expect(
        (await post("review", first, { cookie: "ob_session=other" })).status,
      ).toBe(403)
      expect((await post("review", "wrong")).status).toBe(409)
      expect(decisions).toBeEmpty()
      expect((await post("review")).status).toBe(409)
      expect((await post("send")).status).toBe(409)
      const accepted = await post("review")
      expect(accepted.status).toBe(204)
      const next = accepted.headers.get("x-ob-turn") ?? ""
      expect(next).toBeTruthy()
      expect(next).not.toBe(first)
      expect((await post("send")).status).toBe(409)
      expect((await post("review")).status).toBe(409)
      expect((await post("review", next)).status).toBe(409)
      expect((await post("send", next)).status).toBe(400)
      expect(decisions).toEqual(["Hello", "Hello"])
    } finally {
      await gateway.close()
    }
    await expect(start()).rejects.toThrow()
  } finally {
    cleanup()
  }
})

test("changing the thread persona during first review retires the login without a send grant", async () => {
  const { db, args, approval, save, cleanup } = setup()
  const { id, thread, providerID, modelID } = reviewed
  const turn = { id, thread, providerID, modelID, reviewFirst: true }
  save([{ ...approval, liveReview: true, turn }])
  let reviewedOnce = false
  const options = {
    chat: true,
    review: async () => {
      db.setThreadPersona("alice", thread, "assistant")
      reviewedOnce = true
      return true
    },
  }
  try {
    const gateway = await serveDesktopFleet(args, assets, options)
    try {
      const { post } = await draftBrowser(gateway.port)
      const result = await post("review")
      expect(reviewedOnce).toBeTrue()
      expect(result.status).toBe(409)
      expect(result.headers.has("x-ob-turn")).toBeFalse()
      db.clearThreadPersona("alice", thread)
      await gateway.closed
      expect(
        readdirSync(join(args[0], "..")).filter((name) =>
          name.startsWith(".fleet-turn-"),
        ),
      ).toEqual([`.fleet-turn-${id}`])
    } finally {
      await gateway.close()
    }
    await expect(serveDesktopFleet(args, assets, options)).rejects.toThrow()
  } finally {
    cleanup()
  }
})
