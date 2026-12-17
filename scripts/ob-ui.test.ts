import { afterAll, beforeAll, describe, expect, test } from "bun:test"

let server: ReturnType<typeof Bun.serve>
let lastReq: { path: string; method: string; body: Record<string, unknown> | null } | null = null
let mode: "ok" | "refuse" | "inconclusive" | "502" | "500" | "blocked200" = "ok"

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url)
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : null
      lastReq = { path: url.pathname + url.search, method: req.method, body }
      if (mode === "502") {
        return Response.json({ code: "tab_disconnected", dispatch: "unknown" }, { status: 502 })
      }
      if (mode === "500") {
        return Response.json({ error: "internal" }, { status: 500 })
      }
      if (mode === "blocked200") {
        return Response.json({
          blocked: true,
          code: "protected_surface",
          dispatch: "not_sent",
          elements: [],
          text: "",
        })
      }
      if (url.pathname === "/api/ui-control/tabs") {
        return Response.json({ tabs: [{ tabId: "tab_1", primaryRoute: "/" }] })
      }
      if (url.pathname === "/api/ui-control/act") {
        if (mode === "refuse") {
          return Response.json({
            action: {
              kind: "click",
              dispatch: "not_sent",
              verification: "not_attempted",
              reason: "held",
              changes: [],
              coverage: "bounded",
              nextAction: "wait",
            },
          })
        }
        if (mode === "inconclusive") {
          return Response.json({
            action: {
              kind: "click",
              dispatch: "acknowledged",
              verification: "inconclusive",
              reason: "no_observed_change",
              changes: [],
              coverage: "bounded",
              nextAction: "inspect",
            },
          })
        }
        return Response.json({
          action: {
            kind: (body?.action as { kind?: string })?.kind ?? "click",
            dispatch: "acknowledged",
            verification: "postcondition_met",
            changes: ["control_state"],
            coverage: "bounded",
            nextAction: "none",
          },
        })
      }
      return Response.json({ ok: true })
    },
  })
})

afterAll(() => {
  server.stop(true)
})

async function runUi(
  args: string[],
  stdin?: string,
  opts: { badUrl?: boolean; env?: Record<string, string> } = {},
) {
  const proc = Bun.spawn(["bash", "scripts/ob-ui.sh", ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      OPEN_BOT_LLM_TOKEN: "test-token",
      OPEN_BOT_CONTROL_URL: opts.badUrl ? "http://127.0.0.1:1" : `http://127.0.0.1:${server.port}`,
      ...(opts.env ?? {}),
    },
    stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, stdout: stdout.trim(), stderr: stderr.trim() }
}

describe("scripts/ob-ui.sh", () => {
  test("preserves empty string, literal --stdin after --, leading dashes, and trailing newlines via --stdin", async () => {
    mode = "ok"
    const empty = await runUi(["type", "--session", "ses_1", "n3", ""])
    expect(empty.code).toBe(0)
    expect((lastReq?.body?.action as { text: string }).text).toBe("")

    const dash = await runUi(["type", "--session", "ses_1", "--", "n3", "--tab"])
    expect(dash.code).toBe(0)
    expect((lastReq?.body?.action as { text: string }).text).toBe("--tab")

    // Literal "--stdin" after `--` must NOT block waiting for stdin!
    const literalStdin = await runUi(["type", "--session", "ses_1", "--", "n3", "--stdin"])
    expect(literalStdin.code).toBe(0)
    expect((lastReq?.body?.action as { text: string }).text).toBe("--stdin")

    // Trailing newlines preserved via jq -Rs
    const viaStdin = await runUi(["type", "--session", "ses_1", "--stdin", "n3"], "line 1\nline 2\n\n")
    expect(viaStdin.code).toBe(0)
    expect((lastReq?.body?.action as { text: string }).text).toBe("line 1\nline 2\n\n")

    // OPEN_BOT_SESSION_ID env fallback
    const envSes = await runUi(["click", "n1"], undefined, {
      env: { OPEN_BOT_SESSION_ID: "ses_from_env" },
    })
    expect(envSes.code).toBe(0)
    expect(lastReq?.body?.session).toBe("ses_from_env")
  })

  test("maps verified=0, refusal/blocked200=1, inconclusive/500/502/transport=2, and validates args", async () => {
    mode = "refuse"
    expect((await runUi(["click", "--session", "ses_1", "n1"])).code).toBe(1)

    mode = "blocked200"
    expect((await runUi(["read", "--session", "ses_1"])).code).toBe(1)

    mode = "inconclusive"
    expect((await runUi(["click", "--session", "ses_1", "n1"])).code).toBe(2)

    mode = "502"
    expect((await runUi(["click", "--session", "ses_1", "n1"])).code).toBe(2)

    mode = "500"
    expect((await runUi(["click", "--session", "ses_1", "n1"])).code).toBe(2)

    // Unreachable control plane on mutating verb -> exit 2 (unknown), NOT curl rc 7!
    const dead = await runUi(["click", "--session", "ses_1", "n1"], undefined, { badUrl: true })
    expect(dead.code).toBe(2)
    expect(JSON.parse(dead.stdout).dispatch).toBe("unknown")

    // Arg validation rejects malformed numeric/pane/extra args with exit 1
    mode = "ok"
    expect((await runUi(["scroll", "--session", "ses_1", "down", "abc"])).code).toBe(1)
    expect((await runUi(["wait", "--session", "ses_1", "--timeout", "1.5"])).code).toBe(1)
    expect((await runUi(["read", "--session", "ses_1", "--pane", "bogus"])).code).toBe(1)
    expect((await runUi(["tabs", "extra"])).code).toBe(1)
  })
})
