import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scriptPath = join(import.meta.dir, "ob-stack.sh")

let server: ReturnType<typeof Bun.serve>
const seen: { method: string; path: string; body: unknown }[] = []

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/api/plugin-stacks/html-502") {
        return new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        })
      }
      const raw =
        req.method === "GET" || req.method === "DELETE" ? "" : await req.text()
      if ((req.method === "POST" || req.method === "PUT") && !raw.trim()) {
        seen.push({ method: req.method, path: `${url.pathname}${url.search}`, body: null })
        return Response.json({ error: "invalid json", code: "invalid_json" }, { status: 400 })
      }
      const body = raw ? JSON.parse(raw) : null
      seen.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        body,
      })

      if (url.pathname === "/api/plugin-stacks" && req.method === "GET") {
        return Response.json({
          authored: [],
          installed: [],
          marketplaceConfigured: true,
        })
      }
      if (url.pathname === "/api/plugin-stacks/market" && req.method === "GET") {
        return Response.json({ stacks: [{ id: "desk", name: "Desk" }], total: 1 })
      }
      if (url.pathname === "/api/plugin-stacks/market/desk") {
        return Response.json({
          stack: { id: "desk", version: "1.0.0" },
          manifest: { workflowGuide: "# Market Desk Guide" },
        })
      }
      if (url.pathname === "/api/plugin-stacks/desk" && req.method === "GET") {
        return Response.json({
          authored: {
            id: "desk",
            manifest: { workflowGuide: "# Local Desk Guide" },
          },
          installed: null,
        })
      }
      if (url.pathname === "/api/plugin-stacks/desk/export") {
        return Response.json({ schemaVersion: 1, id: "desk", plugins: [] })
      }
      if (url.pathname === "/api/plugin-stacks/tour-targets") {
        return Response.json({
          plugins: [{ pluginId: "alpha", appPages: [], targets: [] }],
          errors: [],
        })
      }
      if (url.pathname === "/api/plugin-stacks/preview") {
        return Response.json({
          source: "marketplace",
          preview: { stackReviewDigest: "b".repeat(64) },
        })
      }
      if (url.pathname === "/api/plugin-stacks/install") {
        return Response.json({
          operation: { id: body.operationId, state: "completed" },
        })
      }
      if (url.pathname.startsWith("/api/plugin-stacks/install-status/")) {
        return Response.json({ operation: { id: "op-1", state: "completed" } })
      }
      if (url.pathname === "/api/plugin-stacks/desk/uninstall") {
        return Response.json({
          ok: true,
          removedPlugins: body.removePlugins ? ["alpha"] : [],
        })
      }
      return Response.json({ ok: true })
    },
  })
})

afterAll(() => {
  server?.stop(true)
})

async function run(args: string[], stdin?: string) {
  const proc = Bun.spawn(["bash", scriptPath, ...args], {
    env: {
      ...process.env,
      OPEN_BOT_CONTROL_URL: `http://127.0.0.1:${server.port}`,
      OPEN_BOT_LLM_TOKEN: "test-token",
    },
    stdin: stdin !== undefined ? new Response(stdin) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

describe("ob-stack CLI", () => {
  test("list, search with filters, guide local+market, tour-targets, preview, install, status, and remove", async () => {
    const list = await run(["list"])
    expect(list.code).toBe(0)
    expect(JSON.parse(list.stdout).marketplaceConfigured).toBe(true)

    const search = await run([
      "search",
      "market",
      "desk",
      "--tour",
      "--category",
      "finance",
      "--plugin",
      "alpha",
      "--sort",
      "new",
      "--limit",
      "5",
    ])
    expect(search.code).toBe(0)
    expect(seen.at(-1)?.path).toBe(
      "/api/plugin-stacks/market?q=market%20desk&hasTour=1&category=finance&pluginId=alpha&sort=new&limit=5",
    )

    const localGuide = await run(["guide", "desk"])
    expect(localGuide.code).toBe(0)
    expect(localGuide.stdout.trim()).toBe("# Local Desk Guide")

    const marketGuide = await run(["guide", "desk", "--source", "market"])
    expect(marketGuide.code).toBe(0)
    expect(marketGuide.stdout.trim()).toBe("# Market Desk Guide")

    const mInfo = await run(["market-info", "desk", "--version", "1.0.0"])
    expect(mInfo.code).toBe(0)
    expect(seen.at(-1)?.path).toBe("/api/plugin-stacks/market/desk?version=1.0.0")

    const targets = await run(["tour-targets", "alpha", "beta"])
    expect(targets.code).toBe(0)
    expect(seen.at(-1)?.path).toBe(
      "/api/plugin-stacks/tour-targets?plugins=alpha%2Cbeta",
    )

    // Refuses install without --digest
    const noDigest = await run(["install", "desk", "--yes"])
    expect(noDigest.code).toBe(2)
    expect(noDigest.stderr).toContain("--digest")

    // Typo'd JSON file path and invalid stdin JSON exit 2 locally without making any HTTP request (M1 regression)
    const countBeforeLocalErrors = seen.length
    const missingFile = await run(["preview", "./does-not-exist.stack.json"])
    expect(missingFile.code).toBe(2)
    expect(missingFile.stderr).toContain("file not found")
    const badStdin = await run(["validate", "-"], "not-json")
    expect(badStdin.code).toBe(2)
    expect(badStdin.stderr).toContain("invalid JSON object")
    expect(seen.length).toBe(countBeforeLocalErrors)

    const prev = await run([
      "preview",
      "desk",
      "--source",
      "market",
      "--version",
      "1.0.0",
    ])
    expect(prev.code).toBe(0)
    const digest = JSON.parse(prev.stdout).preview.stackReviewDigest

    const inst = await run([
      "install",
      "desk",
      "--source",
      "market",
      "--version",
      "1.0.0",
      "--digest",
      digest,
      "--exclude",
      "beta",
      "--yes",
    ])
    expect(inst.code).toBe(0)
    expect(inst.stderr).toContain("install receipt")
    const lastInstall = seen.at(-1)?.body as Record<string, unknown>
    expect(lastInstall.confirm).toBe(true)
    expect(lastInstall.version).toBe("1.0.0")
    expect(lastInstall.stackReviewDigest).toBe(digest)
    expect(lastInstall.excludePlugins).toEqual(["beta"])

    const status = await run(["install-status", "op-1"])
    expect(status.code).toBe(0)

    const rm = await run(["remove", "desk", "--with-plugins"])
    expect(rm.code).toBe(0)
    expect(JSON.parse(rm.stdout).removedPlugins).toEqual(["alpha"])
  })

  test("handles large ~115 KiB manifests via stdin/file without E2BIG, CRUD, validate --offline, and HTML 502 errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-stack-test-"))
    try {
      const largeManifest = JSON.stringify({
        schemaVersion: 1,
        id: "big-stack",
        name: "Big Stack",
        version: "1.0.0",
        description: "Large payload test",
        author: "alice",
        category: "tools",
        tags: [],
        workflowGuide: "x".repeat(115_000),
        plugins: [{ pluginId: "alpha" }],
      })
      const file = join(dir, "big.stack.json")
      writeFileSync(file, largeManifest)

      // Both --offline flag positions work without E2BIG
      const val1 = await run(["validate", "--offline", file])
      expect(val1.code).toBe(0)
      expect((seen.at(-1)?.body as { offline: boolean }).offline).toBe(true)

      const val2 = await run(["validate", "-", "--offline"], largeManifest)
      expect(val2.code).toBe(0)

      // create, update, publish, export, import, delete
      expect((await run(["create", file])).code).toBe(0)
      expect((await run(["update", "big-stack", file])).code).toBe(0)
      expect(
        (await run(["publish", "big-stack", "--notes", "First release"])).code,
      ).toBe(0)
      expect((await run(["export", "desk"])).code).toBe(0)
      expect((await run(["import", "-"], largeManifest)).code).toBe(0)
      expect((await run(["delete", "big-stack"])).code).toBe(0)

      // HTML 502 surfaces cleanly without confusing jq parse error
      const err502 = await run(["info", "html-502"])
      expect(err502.code).not.toBe(0)
      expect(err502.stderr).not.toContain("jq: parse error")
      expect(err502.stderr).toContain("502 Bad Gateway")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
