import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { COMPAT_RECEIPT_PREFIX } from "./plugin-compat-test"

const repoRoot = resolve(import.meta.dir, "..")
const runnerPath = resolve(import.meta.dir, "plugin-compat-test.ts")

function parseReceipt(stdout: string) {
  const line = stdout
    .split(/\r?\n/)
    .find((l) => l.startsWith(COMPAT_RECEIPT_PREFIX))
  if (!line) throw new Error(`Missing compat receipt in stdout: ${stdout}`)
  return JSON.parse(line.slice(COMPAT_RECEIPT_PREFIX.length)) as {
    ok: boolean
    frameworkVersion: string
    checks: { name: string; ok: boolean; error?: string }[]
    error?: string
  }
}

describe("scripts/plugin-compat-test.ts", () => {
  test("verifies exported definePluginServer + selfTest, ignores console.log and dangling intervals", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-compat-t1-"))
    try {
      const entry = join(dir, "entry.ts")
      writeFileSync(
        entry,
        `import { definePluginServer, servePlugin } from "@open-bot/plugin-server"
console.log("noisy plugin log that must not corrupt stdout")
setInterval(() => {}, 60_000)
export const app = definePluginServer({
  ui: {
    routes: ["/"],
    html: () => { throw new Error("should use synthetic UI") },
  },
  routes: {
    "GET /api/ping": () => Response.json({ pong: true }),
  },
  async selfTest(t) {
    await t.check("ping works", async () => {
      const r = await t.fetch("/api/ping", { auth: "owner" })
      t.assertEqual(r.status, 200)
      t.assertEqual((await r.json()).pong, true)
    })
  },
})
if (import.meta.main) await servePlugin(app)
`,
      )
      const res = Bun.spawnSync(
        ["bun", "--install=disable", "run", runnerPath, entry, "demo-plugin"],
        {
          cwd: repoRoot,
          env: { ...process.env, NODE_PATH: join(repoRoot, "node_modules") },
          timeout: 5000,
        },
      )
      expect(res.exitCode).toBe(0)
      const receipt = parseReceipt(res.stdout.toString())
      expect(receipt.ok).toBe(true)
      expect(receipt.frameworkVersion).toBe("1.1.0")
      expect(receipt.checks.some((c) => c.name === "ping works" && c.ok)).toBe(
        true,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("captures top-level servePlugin() without export and reports failing selfTest cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-compat-t2-"))
    try {
      const entry = join(dir, "entry.ts")
      writeFileSync(
        entry,
        `import { servePlugin } from "@open-bot/plugin-server"
await servePlugin({
  routes: {
    "GET /api/fail": () => Response.json({ ok: false }),
  },
  async selfTest(t) {
    await t.check("intentional failure", () => {
      t.assertEqual(1, 2, "expected mismatch")
    })
  },
})
`,
      )
      const res = Bun.spawnSync(
        ["bun", "--install=disable", "run", runnerPath, entry, "fail-plugin"],
        {
          cwd: repoRoot,
          env: { ...process.env, NODE_PATH: join(repoRoot, "node_modules") },
          timeout: 5000,
        },
      )
      expect(res.exitCode).toBe(1)
      const receipt = parseReceipt(res.stdout.toString())
      expect(receipt.ok).toBe(false)
      expect(
        receipt.checks.some(
          (c) =>
            c.name === "intentional failure" &&
            !c.ok &&
            c.error === "expected mismatch",
        ),
      ).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("verifies real example plugins (stock-dashboard and floating-voice) end-to-end", () => {
    for (const [entryRel, pluginId] of [
      ["examples/stock-dashboard/server/server.ts", "stock-dashboard"],
      ["examples/floating-voice/server.ts", "floating-voice"],
    ] as const) {
      const res = Bun.spawnSync(
        [
          "bun",
          "--install=disable",
          "run",
          runnerPath,
          join(repoRoot, entryRel),
          pluginId,
        ],
        {
          cwd: repoRoot,
          env: { ...process.env, NODE_PATH: join(repoRoot, "node_modules") },
          timeout: 10_000,
        },
      )
      expect(res.exitCode, res.stderr.toString()).toBe(0)
      const receipt = parseReceipt(res.stdout.toString())
      expect(receipt.ok).toBe(true)
      expect(
        receipt.checks.some((c) => c.name === "framework.healthz" && c.ok),
      ).toBe(true)
      expect(
        receipt.checks.some((c) => c.name === "framework.cors" && c.ok),
      ).toBe(true)
    }
  })
})
