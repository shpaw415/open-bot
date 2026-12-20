import { expect, mock, spyOn, test } from "bun:test"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { validatePluginManifest } from "@open-bot/plugin-kit"
import * as docker from "./docker"
import { catalog } from "./pack-state"
import { refreshPacks } from "./pack-sync"
import * as plugins from "./plugins"
import { createServer } from "./server"
import { handlePacks } from "./team-packs"
import { saveTeamConfig } from "./team"

/**
 * The administrator's agent updates a plugin a pack manages with the real
 * `ob-pack` against the real listener: it reads the releases, previews the
 * move, is applied only on the user's approval, and every recipient's sync
 * follows. A member's agent is refused. Only the marketplace and the desktop
 * are stand-ins.
 */

const script = join(import.meta.dir, "../../../scripts/ob-pack.sh")

test("the administrator's agent moves a pack plugin with ob-pack on the user's approval; a member's agent is refused", async () => {
  const db = openDatabase(":memory:")
  saveTeamConfig(db, { mode: "team" })
  for (const id of ["admin", "member"]) {
    db.createUser({
      id,
      email: `${id}@example.org`,
      passwordHash: "unused",
      role: id === "admin" ? "admin" : "user",
      createdAt: 1,
      disabled: false,
      mustChangePassword: false,
      marketplaceApiKey: null,
    })
    db.ensureDesktop({
      userId: id,
      opencodePassword: "pw",
      llmToken: `token-${id}`,
      vikingKey: "unused",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
  }
  // The marketplace: the listing answers with every release, a pinned one
  // with its own manifest.
  const parsed = validatePluginManifest({
    id: "weather",
    version: "1.0.0",
    name: "Weather",
    description: "Demo",
    author: "open-bot",
    repo: "shpaw415/weather",
    category: "utilities",
    tags: [],
  })
  if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
  const market = spyOn(plugins, "fetchDetail").mockImplementation(
    async (_db, _id, version) => {
      const current = version ?? "2.0.0"
      return {
        plugin: {
          ...parsed.manifest,
          version: current,
          status: "approved",
          downloads: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        manifest: { ...parsed.manifest, version: current },
        readme: null,
        versions: ["2.0.0", "1.0.0"].map((v) => ({
          version: v,
          securityStatus: "pass",
          createdAt: 1,
          notes: null,
        })),
      }
    },
  )
  const mocks = [
    spyOn(docker, "desktopPhase").mockResolvedValue("sleeping"),
    spyOn(docker, "syncPluginAuth").mockResolvedValue(true),
  ]
  const control = createServer(
    db,
    {} as never,
    "127.0.0.1",
    { emit: mock(() => {}) } as never,
    {
      port: 0,
    },
  )
  const port = control.port
  if (port === undefined) throw Error("control plane did not bind")
  // An agent on a desktop: the real CLI with that desktop's token.
  const agent = async (who: "admin" | "member", args: string[]) => {
    const proc = Bun.spawn(["bash", script, ...args], {
      env: {
        ...process.env,
        OPEN_BOT_CONTROL_URL: `http://127.0.0.1:${port}`,
        OPEN_BOT_LLM_TOKEN: `token-${who}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, stdout, stderr }
  }
  // The administrator at the dashboard.
  const dashboard = async (body: object) => {
    const res = await handlePacks(
      new Request("http://localhost/api/team-packs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: catalog(db).version, ...body }),
      }),
      db,
      db.userById("admin")!,
    )
    expect(res.status, await res.clone().text()).toBe(200)
    return (await res.json()) as { changed: string }
  }
  const everyone = async () => {
    for (const uid of ["admin", "member"])
      await refreshPacks(db, undefined, uid)
    return ["admin", "member"].map(
      (uid) => db.installedPlugin(uid, "weather")?.version,
    )
  }
  try {
    const { changed: id } = await dashboard({
      op: "create",
      draft: { name: "Ops", plugins: [{ id: "weather", version: "1.0.0" }] },
    })
    await dashboard({ op: "assign", id, targets: ["*"] })
    await dashboard({ op: "publish", id })
    expect(await everyone()).toEqual(["1.0.0", "1.0.0"])

    // What the marketplace offers the pack's plugin.
    const listed = await agent("admin", ["releases", id])
    expect(listed.code, listed.stderr).toBe(0)
    expect(JSON.parse(listed.stdout)).toEqual({
      id,
      plugins: [
        {
          id: "weather",
          current: "1.0.0",
          latest: "2.0.0",
          error: null,
          frozen: null,
          releases: [
            { version: "2.0.0", eligible: true },
            { version: "1.0.0", eligible: true },
          ],
        },
      ],
    })

    // The move is previewed, not applied: the agent is told what to confirm.
    const preview = await agent("admin", ["update", id, "weather"])
    expect(preview.code, preview.stderr).toBe(0)
    const { context, update } = JSON.parse(preview.stdout) as {
      context: string
      update: unknown
    }
    expect(update).toEqual({
      plugin: "weather",
      from: "1.0.0",
      to: "2.0.0",
      publish: true,
    })
    expect(context).toContain("weather: 1.0.0 → 2.0.0 · publish")
    expect(preview.stderr).toContain("ob-ask confirm --session SESSION")
    expect(preview.stderr).toContain(
      `ob-pack update ${id} weather --to latest QUESTION_ID`,
    )
    expect(catalog(db).packs[0]).toMatchObject({
      live: 1,
      draft: { plugins: [{ version: "1.0.0" }] },
    })

    // Without the user's approval nothing is applied.
    const unconfirmed = await agent("admin", ["update", id, "weather", "nope"])
    expect(unconfirmed.code).toBe(1)
    expect(JSON.parse(unconfirmed.stdout)).toMatchObject({
      code: "team_pack",
    })
    expect(catalog(db).packs[0]?.live).toBe(1)

    // The user approves the exact change in the dashboard.
    db.createAgentQuestion({
      id: "q",
      userId: "admin",
      source: "thread",
      runId: "run",
      messageId: "step",
      label: "Pack",
      threadId: "ses_1",
      state: "pending",
      spec: {
        kind: "approval",
        title: "Team Packs",
        question: "Move weather to 2.0.0 for everyone?",
        context,
        options: [],
        recommended: null,
      },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60000,
    })
    db.answerQuestion("q", "admin", "Approved once")

    // Applied: a published revision, and every recipient follows.
    const applied = await agent("admin", ["update", id, "weather", "q"])
    expect(applied.code, applied.stderr).toBe(0)
    expect(JSON.parse(applied.stdout)).toMatchObject({ changed: id })
    expect(applied.stderr).not.toContain("ob-ask confirm")
    expect(catalog(db).packs[0]).toMatchObject({
      live: 2,
      draft: { plugins: [{ id: "weather", version: "2.0.0" }] },
    })
    expect(JSON.parse(db.getSetting("pack_audit") ?? "[]")[0]).toMatchObject({
      op: "update",
      origin: "agent",
      detail: "weather 1.0.0 → 2.0.0",
    })
    expect(await everyone()).toEqual(["2.0.0", "2.0.0"])
    expect(market).toHaveBeenCalled()

    // A member's desktop is read-only, even for its agent: no listing of the
    // pack's releases, no move.
    const outsider = await agent("member", ["releases", id])
    expect(outsider.code).not.toBe(0)
    expect(JSON.parse(outsider.stdout)).toMatchObject({ code: "team_pack" })
    const refused = await agent("member", ["update", id, "weather"])
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.stdout)).toMatchObject({
      error: "Not authorized",
    })
    expect(catalog(db).packs[0]).toMatchObject({ live: 2 })
  } finally {
    for (const mock of mocks) mock.mockRestore()
    market.mockRestore()
    control.stop(true)
    db.close()
  }
})
