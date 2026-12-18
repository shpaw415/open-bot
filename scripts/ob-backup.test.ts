import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { resolve } from "node:path"

const SCRIPT = resolve(import.meta.dir, "ob-backup.sh")

let server: ReturnType<typeof Bun.serve>
let baseUrl = ""
let nextCreateLabel: string | null = null
let backupPollMode: "done" | "manifest-only" | "failed" = "done"
let restorePollMode: "approved" | "denied" | "expired" | "401" | "404" =
  "approved"
let failWith502 = false

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (failWith502) {
        return new Response("<html>Bad Gateway</html>", { status: 502 })
      }
      if (url.pathname === "/api/backup/run" && req.method === "POST") {
        const body = (await req.json()) as { label?: string | null }
        nextCreateLabel = body.label ?? null
        return Response.json(
          { id: "20261218T000000Z-ab12", state: "running" },
          { status: 202 },
        )
      }
      if (
        url.pathname === "/api/backup/20261218T000000Z-ab12" &&
        req.method === "GET"
      ) {
        const manifest = {
          id: "20261218T000000Z-ab12",
          totalBytes: 4096,
          users: [],
        }
        if (backupPollMode === "manifest-only") {
          return Response.json({ manifest })
        }
        if (backupPollMode === "failed") {
          return Response.json({
            run: {
              id: manifest.id,
              state: "failed",
              error: "disk full",
              manifest: null,
            },
          })
        }
        return Response.json({
          run: { id: manifest.id, state: "done", error: null, manifest },
        })
      }
      if (url.pathname === "/api/backup" && req.method === "GET") {
        return Response.json({
          backups: [
            {
              id: "20261218T000000Z-ab12",
              totalBytes: 4096,
              trigger: "manual",
              label: "pre-edit",
              encrypted: true,
              hasControlDb: false,
            },
          ],
        })
      }
      if (url.pathname === "/api/reset-requests" && req.method === "POST") {
        return Response.json(
          { id: "req-1", status: "pending" },
          { status: 201 },
        )
      }
      if (
        url.pathname === "/api/reset-requests/req-1" &&
        req.method === "GET"
      ) {
        if (restorePollMode === "401") {
          return Response.json({ error: "unauthorized" }, { status: 401 })
        }
        if (restorePollMode === "404") {
          return Response.json({ error: "not found" }, { status: 404 })
        }
        return Response.json({ id: "req-1", status: restorePollMode })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

async function run(args: string[]) {
  const proc = Bun.spawn(["sh", SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      OPEN_BOT_CONTROL_URL: baseUrl,
      OPEN_BOT_LLM_TOKEN: "test-token",
    },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe("ob-backup.sh CLI", () => {
  test("create supports --label, --label=VALUE, --no-wait, and manifest-only fallback", async () => {
    failWith502 = false
    backupPollMode = "done"
    const res1 = await run(["create", "--label", "before migration"])
    expect(res1.exitCode).toBe(0)
    expect(nextCreateLabel).toBe("before migration")
    expect(res1.stdout).toContain(
      "backup finished: 20261218T000000Z-ab12 (4096 bytes)",
    )

    const res2 = await run(["create", "--label=inline-tag", "--no-wait"])
    expect(res2.exitCode).toBe(0)
    expect(nextCreateLabel).toBe("inline-tag")
    expect(res2.stdout).toContain("backup 20261218T000000Z-ab12 started")

    // If control plane restarted and GET /api/backup/:id returns { manifest } without .run
    backupPollMode = "manifest-only"
    const res3 = await run(["create"])
    expect(res3.exitCode).toBe(0)
    expect(res3.stdout).toContain(
      "backup finished: 20261218T000000Z-ab12 (4096 bytes)",
    )

    backupPollMode = "failed"
    const res4 = await run(["create"])
    expect(res4.exitCode).toBe(1)
    expect(res4.stderr).toContain("disk full")
  })

  test("list and show format output cleanly", async () => {
    failWith502 = false
    backupPollMode = "manifest-only"
    const list = await run(["list"])
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("20261218T000000Z-ab12")
    expect(list.stdout).toContain("[encrypted]")

    const show = await run(["show", "20261218T000000Z-ab12"])
    expect(show.exitCode).toBe(0)
    expect(JSON.parse(show.stdout)).toMatchObject({
      id: "20261218T000000Z-ab12",
      totalBytes: 4096,
    })
  })

  test("restore distinguishes 401 (exit 0) from 404 (exit 1) and supports --no-wait", async () => {
    failWith502 = false
    const nowait = await run(["restore", "20261218T000000Z-ab12", "--no-wait"])
    expect(nowait.exitCode).toBe(0)
    expect(nowait.stdout).toContain("Request req-1 is waiting")

    restorePollMode = "approved"
    expect((await run(["restore", "20261218T000000Z-ab12"])).exitCode).toBe(0)

    restorePollMode = "denied"
    expect((await run(["restore", "20261218T000000Z-ab12"])).exitCode).toBe(1)

    restorePollMode = "401"
    expect((await run(["restore", "20261218T000000Z-ab12"])).exitCode).toBe(0)

    // Control restart wiping approval store returns 404 -> must exit 1 (not false success!)
    restorePollMode = "404"
    const notFound = await run(["restore", "20261218T000000Z-ab12"])
    expect(notFound.exitCode).toBe(1)
    expect(notFound.stderr).toContain("disappeared")
  })

  test("fails cleanly on non-JSON 502 HTTP errors", async () => {
    failWith502 = true
    const res = await run(["list"])
    expect(res.exitCode).toBe(1)
    expect(res.stderr).toContain("HTTP 502")
    failWith502 = false
  })
})
