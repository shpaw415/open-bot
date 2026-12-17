import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const scriptPath = join(import.meta.dir, "ob-viking.sh")

function runObViking(
  args: string[],
  responses: Record<
    string,
    { status: number; body?: unknown; raw?: string; curlExit?: number }
  >,
) {
  const dir = mkdtempSync(join(tmpdir(), "ob-viking-test-"))
  const fakeCurl = join(dir, "curl")
  writeFileSync(
    fakeCurl,
    `#!/usr/bin/env bun
const args = process.argv.slice(2)
let method = "GET"
let url = ""
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-X") method = args[++i] ?? "GET"
  else if (args[i] === "-d") i++
  else if (args[i]?.startsWith("http")) url = args[i]!
}
const path = new URL(url).pathname
const table = ${JSON.stringify(responses)}
const hit = table[method + " " + path] ?? { status: 404, body: { error: "not found" } }
if (hit.curlExit) process.exit(hit.curlExit)
if (typeof hit.raw === "string") {
  process.stdout.write(hit.raw + "\\n" + String(hit.status))
} else {
  process.stdout.write(JSON.stringify(hit.body) + "\\n" + String(hit.status))
}
`,
  )
  chmodSync(fakeCurl, 0o755)
  try {
    const proc = Bun.spawnSync(["sh", scriptPath, ...args], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        OPEN_BOT_CONTROL_URL: "http://open-bot:8787",
        OPEN_BOT_LLM_TOKEN: "test-token",
      },
    })
    return {
      code: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("ob-viking CLI", () => {
  test("lists accessible company projects and reports status", () => {
    const responses = {
      "GET /api/viking/projects": {
        status: 200,
        body: {
          shared: true,
          deployment: "managed",
          companyWrite: false,
          projects: [
            {
              id: "p1",
              slug: "acme-api",
              name: "Acme API",
              description: "Backend services",
              role: "editor",
              canWrite: true,
              archived: false,
              uri: "viking://resources/projects/acme-api",
            },
          ],
        },
      },
      "GET /api/threads/ses-1/viking-project": {
        status: 200,
        body: {
          shared: true,
          project: {
            id: "p1",
            slug: "acme-api",
            name: "Acme API",
            role: "editor",
            canWrite: true,
            uri: "viking://resources/projects/acme-api",
          },
        },
      },
    }
    const list = runObViking(["projects"], responses)
    expect(list.code).toBe(0)
    expect(list.stdout).toContain(
      "acme-api (Acme API) [editor]  viking://resources/projects/acme-api/ — Backend services",
    )

    const status = runObViking(["status", "--session", "ses-1"], responses)
    expect(status.code).toBe(0)
    expect(status.stdout).toContain("mode: shared (managed)")
    expect(status.stdout).toContain(
      "company space: viking://resources/company/ (read-only)",
    )
    expect(status.stdout).toContain("active thread project: acme-api")

    const jsonStatus = runObViking(
      ["status", "--session", "ses-1", "--json"],
      responses,
    )
    expect(jsonStatus.code).toBe(0)
    const parsed = JSON.parse(jsonStatus.stdout) as {
      shared: boolean
      activeProject: { slug: string }
    }
    expect(parsed.shared).toBe(true)
    expect(parsed.activeProject.slug).toBe("acme-api")
  })

  test("binds and clears active project on a thread", () => {
    const responses = {
      "PUT /api/threads/ses-2/viking-project": {
        status: 200,
        body: {
          ok: true,
          project: {
            id: "p1",
            slug: "acme-api",
            name: "Acme API",
            role: "editor",
            canWrite: true,
            uri: "viking://resources/projects/acme-api",
          },
        },
      },
    }
    const setRes = runObViking(
      ["use", "acme-api", "--session", "ses-2"],
      responses,
    )
    expect(setRes.code).toBe(0)
    expect(setRes.stdout).toContain("active project set to acme-api")

    const clearRes = runObViking(["use", "none", "--session", "ses-2"], {
      "PUT /api/threads/ses-2/viking-project": {
        status: 200,
        body: { ok: true, project: null, inherited: false },
      },
    })
    expect(clearRes.code).toBe(0)
    expect(clearRes.stdout).toContain("cleared active project for thread ses-2")

    const clearInheritedRes = runObViking(
      ["use", "none", "--session", "ses-2"],
      {
        "PUT /api/threads/ses-2/viking-project": {
          status: 200,
          body: {
            ok: true,
            inherited: true,
            project: {
              id: "p1",
              slug: "acme-api",
              name: "Acme API",
              role: "editor",
              canWrite: true,
              uri: "viking://resources/projects/acme-api",
            },
          },
        },
      },
    )
    expect(clearInheritedRes.code).toBe(0)
    expect(clearInheritedRes.stdout).toContain("inherited from its folder")
    expect(clearInheritedRes.stdout).toContain("acme-api")
  })

  test("handles personal mode, errors with --json, non-JSON bodies, transport errors, and bad flags", () => {
    const personal = runObViking(["projects"], {
      "GET /api/viking/projects": {
        status: 200,
        body: { shared: false, projects: [] },
      },
    })
    expect(personal.code).toBe(0)
    expect(personal.stdout).toContain("shared OpenViking is not active")

    const missingSess = runObViking(["use", "acme-api"], {})
    expect(missingSess.code).toBe(2)

    const flagSess = runObViking(["status", "--session", "--json"], {})
    expect(flagSess.code).toBe(2)

    const extraPos = runObViking(["projects", "stray"], {})
    expect(extraPos.code).toBe(2)

    const jsonErr = runObViking(["use", "nope", "--session", "s1", "--json"], {
      "PUT /api/threads/s1/viking-project": {
        status: 404,
        body: { error: "project not found: nope" },
      },
    })
    expect(jsonErr.code).toBe(1)
    expect(JSON.parse(jsonErr.stdout)).toMatchObject({
      error: "project not found: nope",
      httpStatus: 404,
    })

    const htmlErr = runObViking(["projects", "--json"], {
      "GET /api/viking/projects": { status: 200, raw: "<html>proxy</html>" },
    })
    expect(htmlErr.code).toBe(1)
    expect(JSON.parse(htmlErr.stdout)).toMatchObject({
      code: "invalid_response",
    })

    const netErr = runObViking(["projects", "--json"], {
      "GET /api/viking/projects": { status: 0, curlExit: 28 },
    })
    expect(netErr.code).toBe(1)
    expect(JSON.parse(netErr.stdout)).toMatchObject({
      code: "transport_unavailable",
      retryable: true,
    })
  })
})
