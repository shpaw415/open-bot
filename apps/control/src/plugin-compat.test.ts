import { describe, expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import {
  buildCompatTestScript,
  clearCompatSweepState,
  parseCompatReceipt,
  runPluginCompatTest,
  schedulePluginCompatSweep,
} from "./plugin-compat"

function makeDb() {
  const db = openDatabase(":memory:")
  db.createUser({
    id: "u1",
    email: "u1@example.com",
    passwordHash: "hash",
    role: "admin",
    mustChangePassword: false,
    disabled: false,
    createdAt: Date.now(),
  })
  return db
}

function installRow(
  db: ReturnType<typeof makeDb>,
  overrides?: Partial<{
    version: string
    localPath: string | null
    source: "marketplace" | "local"
  }>,
) {
  const now = Date.now()
  db.createInstalledPlugin({
    id: "inst-1",
    userId: "u1",
    pluginId: "demo-srv",
    version: overrides?.version ?? "1.0.0",
    manifest: JSON.stringify({
      id: "demo-srv",
      name: "Demo",
      version: overrides?.version ?? "1.0.0",
      compatibility: { minApiVersion: "1.1.0" },
      files: [
        { name: "server.ts", source: "server/server.ts", exec: true },
        { name: "helper.ts", source: "server/helper.ts", exec: false },
      ],
      dashboard: { pages: { entry: "server.ts" } },
    }),
    readme: null,
    enabled: true,
    source: overrides?.source ?? "marketplace",
    localPath: overrides?.localPath ?? null,
    applied: JSON.stringify({
      personaIds: [],
      cronJobIds: [],
      skills: [],
      keys: [],
      tools: ["server.ts"],
      opencode: false,
      usesPluginServer: true,
    }),
    createdAt: now,
    updatedAt: now,
  })
  const installed = db.installedPlugin("u1", "demo-srv")
  if (!installed) throw new Error("expected installed plugin")
  return installed
}

describe("plugin-compat", () => {
  test("buildCompatTestScript stages frozen entry as entry.js and pack snapshots as frozen", () => {
    const frozen = buildCompatTestScript({
      pluginId: "demo-srv",
      entryName: "server",
      entrySource: "server/server.ts",
      localRoot: null,
      declaredSources: ["server/server.ts"],
    })
    expect(frozen).toContain("/usr/local/bin/ob-plugin-demo-srv-server")
    expect(frozen).toContain('"$stage/entry.js"')
    expect(frozen).toContain("--install=disable")
    expect(frozen).not.toContain("--loopback")

    const local = buildCompatTestScript({
      pluginId: "demo-srv",
      entryName: "server.ts",
      entrySource: "server/server.ts",
      localRoot: "/home/agent/.open-bot/reviewed-plugins/snap1",
      declaredSources: ["server/server.ts", "server/helper.ts"],
    })
    expect(local).toContain("server/helper.ts")
    expect(local).toContain("'./server/server.ts'")
  })

  test("parseCompatReceipt redacts secrets and caps length", () => {
    const receipt = parseCompatReceipt(
      `__OB_COMPAT_RECEIPT__:${JSON.stringify({
        ok: false,
        frameworkVersion: "1.1.0",
        checks: [
          {
            name: "secret-check",
            ok: false,
            error: "bad key sk-1234567890abcdef1234567890",
          },
        ],
      })}\n`,
      "",
      1,
      "1.1.0",
      "1.0.0",
    )
    expect(receipt.ok).toBe(false)
    expect(receipt.summary).not.toContain("sk-1234567890abcdef1234567890")
    expect(receipt.failedChecks?.[0]).not.toContain(
      "sk-1234567890abcdef1234567890",
    )
  })

  test("atomic setInstalledPluginCompatTest preserves concurrent applied fields and aborts on version bump", async () => {
    clearCompatSweepState()
    const db = makeDb()
    const row = installRow(db)
    const events: string[] = []
    const hub = {
      emit: (_u: string, ev: { type: string }) => events.push(ev.type),
    }

    const receipt = await runPluginCompatTest(db, "u1", row, hub, {
      desktopPhase: async () => "running",
      execUser: async (_c, args) => {
        if (args[2]?.includes("jq -r"))
          return { code: 0, stdout: "1.1.0\n", stderr: "" }
        // Simulate concurrent applied mutation while sandbox is running
        const current = db.installedPlugin("u1", "demo-srv")
        if (!current) throw new Error("expected current installed plugin")
        db.setInstalledPluginApplied("u1", "demo-srv", {
          ...current.applied,
          skills: ["added-concurrently"],
        })
        return {
          code: 0,
          stdout: `__OB_COMPAT_RECEIPT__:${JSON.stringify({
            ok: true,
            frameworkVersion: "1.1.0",
            checks: [{ name: "framework.healthz", ok: true }],
          })}\n`,
          stderr: "",
        }
      },
    })
    expect(receipt.ok).toBe(true)
    const after = db.installedPlugin("u1", "demo-srv")
    expect(after?.applied.skills).toEqual(["added-concurrently"])
    expect(after?.applied.compatTest?.ok).toBe(true)
    expect(events).toEqual(["plugins.changed"])

    // If version changed mid-run, stale receipt is dropped
    const staleSaved = db.setInstalledPluginCompatTest(
      "u1",
      "demo-srv",
      { rowId: row.id, version: "0.9.0", reviewRevision: null },
      { ...receipt, ok: false, summary: "stale" },
    )
    expect(staleSaved).toBe(false)
    expect(db.installedPlugin("u1", "demo-srv")?.applied.compatTest?.ok).toBe(
      true,
    )
  })

  test("schedulePluginCompatSweep skips un-updated desktop silently without false failure", async () => {
    clearCompatSweepState()
    const db = makeDb()
    installRow(db)
    let calls = 0
    await schedulePluginCompatSweep(db, "u1", undefined, {
      desktopPhase: async () => "running",
      execUser: async () => {
        calls++
        return { code: 0, stdout: "", stderr: "" }
      },
    })
    expect(calls).toBe(1)
    expect(
      db.installedPlugin("u1", "demo-srv")?.applied.compatTest,
    ).toBeUndefined()
    // Second call within cooldown is skipped immediately
    await schedulePluginCompatSweep(db, "u1", undefined, {
      desktopPhase: async () => "running",
      execUser: async () => {
        calls++
        return { code: 0, stdout: "", stderr: "" }
      },
    })
    expect(calls).toBe(1)
  })

  test("buildCompatTestScript refuses shell injection, symlinks, forbidden configs, and never uses exec over EXIT trap", () => {
    const script = buildCompatTestScript({
      pluginId: "demo-srv",
      entryName: "server.ts",
      entrySource: "server/server.ts",
      localRoot: "/home/agent/plugins-create/demo",
      declaredSources: [
        "server/server.ts",
        "server/$(touch /tmp/pwned).ts",
        "tsconfig.json",
        ".bunfig.toml",
        "node_modules/@open-bot/plugin-server/index.js",
        "../outside.ts",
      ],
    })
    expect(script).not.toContain("$(touch /tmp/pwned)")
    expect(script).not.toContain("/tsconfig.json")
    expect(script).not.toContain(".bunfig.toml")
    expect(script).not.toContain("node_modules")
    expect(script).not.toContain("outside.ts")
    expect(script).toContain("[ ! -L ")
    expect(script).toContain("realpath --")
    expect(script).not.toContain("exec /usr/bin/ob-sandbox")
  })
})
