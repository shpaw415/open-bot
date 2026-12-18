import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { resolve } from "node:path"

const SCRIPT = resolve(import.meta.dir, "ob-reset.sh")

let server: ReturnType<typeof Bun.serve>
let baseUrl = ""
let pollMode: "approved" | "denied" | "expired" | "401" | "404" = "approved"
let failWith503 = false

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (failWith503) {
        return new Response("Service Unavailable", { status: 503 })
      }
      if (url.pathname === "/api/reset-requests" && req.method === "POST") {
        return Response.json(
          { id: "rst-1", status: "pending" },
          { status: 201 },
        )
      }
      if (
        url.pathname === "/api/reset-requests/rst-1" &&
        req.method === "GET"
      ) {
        if (pollMode === "401") {
          return Response.json({ error: "unauthorized" }, { status: 401 })
        }
        if (pollMode === "404") {
          return Response.json({ error: "not found" }, { status: 404 })
        }
        return Response.json({ id: "rst-1", status: pollMode })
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

describe("ob-reset.sh CLI", () => {
  test("desktop --no-wait returns immediately after creating request", async () => {
    failWith503 = false
    const res = await run(["desktop", "--no-wait"])
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain("Request rst-1 is waiting")
  })

  test("desktop distinguishes 401 (rotated token -> exit 0) from 404 (lost request -> exit 1)", async () => {
    failWith503 = false
    pollMode = "approved"
    expect((await run(["desktop"])).exitCode).toBe(0)

    pollMode = "denied"
    expect((await run(["desktop"])).exitCode).toBe(1)

    pollMode = "401"
    expect((await run(["desktop"])).exitCode).toBe(0)

    pollMode = "404"
    const res404 = await run(["desktop"])
    expect(res404.exitCode).toBe(1)
    expect(res404.stderr).toContain("disappeared")
  })

  test("desktop fails cleanly on non-JSON 503 error", async () => {
    failWith503 = true
    const res = await run(["desktop"])
    expect(res.exitCode).toBe(1)
    expect(res.stderr).toContain("HTTP 503")
    failWith503 = false
  })
})
