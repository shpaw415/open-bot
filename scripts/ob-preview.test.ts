import { afterAll, expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// `ob-preview status` is the LOCAL server's health and `ob-preview relay`
// is what the dashboard's embed gets back (#182). The control plane is a
// fake curl that answers scripted receipts, so these pin the CLI's own
// facts: the loopback HTTP probe, the two bounded calls, the labelled
// JSON, and typed errors instead of raw curl lines.
const script = join(
  import.meta.dir,
  "..",
  "images",
  "opencode",
  "ob-preview.sh",
)

const MINT_BODY = JSON.stringify({
  frameUrl:
    "/api/preview/frame/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/",
  expiresAt: 1_700_000_000_000,
})
const FRAME_URL =
  "http://open-bot:8787/api/preview/frame/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/"

type Fixture = {
  home: string
  regdir: string
  serverPort: number
  pid: number
}

const servers: ReturnType<typeof Bun.serve>[] = []
const children: ReturnType<typeof Bun.spawn>[] = []

// One fake curl: it logs every argument of every call, then answers the
// mint (POST /api/preview/frame) and the frame GET from FAKE_MINT_* /
// FAKE_FRAME_* variables, honoring --output and --write-out like curl.
const FAKE_CURL = `#!/bin/sh
printf '%s\\n' --- "$@" >> "$CURL_LOG"
out=""
method=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--output" ]; then out=$arg; fi
  if [ "$prev" = "--request" ]; then method=$arg; fi
  prev=$arg
  url=$arg
done
case "$url" in
  */api/preview/frame*)
    if [ "$method" = "POST" ]; then
      [ "\${FAKE_MINT_EXIT:-0}" -eq 0 ] || exit "\${FAKE_MINT_EXIT:-0}"
      printf '%s' "$FAKE_MINT_BODY" > "$out"
      printf '%s %s' "\${FAKE_MINT_STATUS:-200}" "\${FAKE_MINT_TIME:-0.0412}"
      exit 0
    fi
    [ "\${FAKE_FRAME_EXIT:-0}" -eq 0 ] || exit "\${FAKE_FRAME_EXIT:-0}"
    printf '%s' "$FAKE_FRAME_BODY" > "$out"
    printf '%s %s' "\${FAKE_FRAME_STATUS:-200}" "\${FAKE_FRAME_TIME:-0.0123}"
    exit 0
    ;;
esac
echo "curl: (6) Could not resolve host" >&2
exit 6
`

async function fixture(options: { listen: boolean; alive: boolean }) {
  const home = mkdtempSync(join(tmpdir(), "ob-preview-"))
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "curl"), FAKE_CURL)
  chmodSync(join(bin, "curl"), 0o755)
  const regdir = join(home, "reg")
  mkdirSync(regdir)
  let serverPort: number
  if (options.listen) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("<h1>ok</h1>"),
    })
    servers.push(server)
    serverPort = server.port ?? 0
  } else {
    // A port that was bound a moment ago and is closed again: nothing
    // answers it, so the probe reports a refused connection.
    const probe = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("x"),
    })
    serverPort = probe.port ?? 0
    await probe.stop(true)
  }
  let pid = 999_999_999
  if (options.alive) {
    const child = Bun.spawn(["sleep", "60"], {
      stdout: "ignore",
      stderr: "ignore",
    })
    children.push(child)
    pid = child.pid
  }
  return { home, regdir, serverPort, pid } satisfies Fixture
}

// The five-line registry ob-preview up writes, pointed at the fixture's
// port and pid (the control plane's 4700-4719 range is a proxy rule, not
// something the CLI re-validates on status).
function registry(f: Fixture, entry = "") {
  const root = "/home/agent/workspace/site"
  writeFileSync(
    join(f.regdir, "ses_1"),
    `${[
      String(f.serverPort),
      root,
      String(f.pid),
      entry ? "entry" : "dir",
      entry,
    ].join("\n")}\n`,
  )
}

async function run(
  f: Fixture,
  args: string[],
  extra: Record<string, string> = {},
) {
  const log = join(f.home, "curl.log")
  writeFileSync(log, "")
  const proc = Bun.spawn(["sh", script, ...args], {
    cwd: f.home,
    env: {
      ...process.env,
      HOME: f.home,
      PATH: `${join(f.home, "bin")}:${process.env.PATH ?? ""}`,
      OB_PREVIEW_REGDIR: f.regdir,
      OPEN_BOT_LLM_TOKEN: "test-token",
      CURL_LOG: log,
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const calls: string[][] = []
  let current: string[] | null = null
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (line === "---") {
      if (current) calls.push(current)
      current = []
    } else if (current && line !== "") current.push(line)
  }
  if (current) calls.push(current)
  return { code, stdout, stderr, calls }
}

function cleanup(f: Fixture) {
  rmSync(f.home, { recursive: true, force: true })
}

test("status --json reports the local process and its loopback HTTP probe", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const result = await run(f, ["status", "--session", "ses_1", "--json"])
    expect(result.code).toBe(0)
    const lines = result.stdout.trim().split("\n")
    expect(lines.length).toBe(1)
    const status = JSON.parse(lines[0])
    expect(status).toMatchObject({
      scope: "local",
      up: true,
      port: f.serverPort,
      pid: f.pid,
      root: "/home/agent/workspace/site",
      entry: null,
      http: { status: 200 },
    })
    expect(status.http.ms).toBeNumber()
    expect(result.stderr).toBe("")
    expect(result.calls).toEqual([])

    // The plain spelling keeps its line and names the probe as local.
    const plain = await run(f, ["status", "--session", "ses_1"])
    expect(plain.code).toBe(0)
    expect(plain.stdout.trim()).toBe(
      `up ${f.serverPort} /home/agent/workspace/site http=200 (local)`,
    )
  } finally {
    cleanup(f)
  }
})

test("status separates a dead process, a refused port, and no preview", async () => {
  const dead = await fixture({ listen: false, alive: false })
  try {
    registry(dead)
    const result = await run(dead, ["status", "--session", "ses_1", "--json"])
    expect(result.code).toBe(0)
    const status = JSON.parse(result.stdout.trim())
    expect(status).toMatchObject({
      scope: "local",
      up: false,
      port: dead.serverPort,
      http: { status: null, error: "connection_refused" },
    })
    expect(status.http.ms).toBeNumber()
    const plain = await run(dead, ["status", "--session", "ses_1"])
    expect(plain.stdout.trim()).toBe("down")

    // No registry at all: nothing to probe.
    const none = await run(dead, ["status", "--session", "ses_other", "--json"])
    expect(none.code).toBe(0)
    expect(JSON.parse(none.stdout.trim())).toEqual({
      scope: "local",
      up: false,
      port: null,
      pid: null,
      root: null,
      entry: null,
      http: null,
    })
  } finally {
    cleanup(dead)
  }
})

test("status --json names an entry preview's entry", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f, "/home/agent/workspace/site/server.ts")
    const result = await run(f, ["status", "--session", "ses_1", "--json"])
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      up: true,
      entry: "/home/agent/workspace/site/server.ts",
    })
  } finally {
    cleanup(f)
  }
})

test("relay mints a frame with the token, fetches it without, and labels both hops", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const result = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_BODY: "<html>ok</html>",
    })
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    const lines = result.stdout.trim().split("\n")
    expect(lines.length).toBe(1)
    const receipt = JSON.parse(lines[0])
    expect(receipt).toMatchObject({
      ok: true,
      session: "ses_1",
      local: { up: true, port: f.serverPort, http: { status: 200 } },
      relay: { status: 200, ms: 12 },
      frame: { expiresAt: 1_700_000_000_000 },
    })
    // The capability token is fetched, never printed.
    expect(result.stdout).not.toContain("AAAAAAAA")
    expect(result.calls.length).toBe(2)

    const [mint, frame] = result.calls
    const mintText = mint.join(" ")
    expect(mintText).toContain("--request POST")
    expect(mintText).toContain("Authorization: Bearer test-token")
    expect(mintText).toContain("http://open-bot:8787/api/preview/frame")
    expect(mintText).toContain("--connect-timeout 5")
    expect(mintText).toContain("--max-time 45")
    expect(mintText).toContain("--data-binary @")
    const frameText = frame.join(" ")
    expect(frameText).toContain("--request GET")
    expect(frameText).not.toContain("Authorization")
    expect(frameText).toContain(FRAME_URL)
    expect(frameText).toContain("--max-time 60")
    // The token rides the frame URL only — never a header or a second
    // argument.
    expect(frame.filter((arg) => arg.includes("AAAAAAAA"))).toEqual([FRAME_URL])
  } finally {
    cleanup(f)
  }
})

test("relay reports the control plane's structured 502 with its port and hop", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const result = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "502",
      FAKE_FRAME_BODY: JSON.stringify({
        error: "preview upstream unreachable",
        code: "preview_upstream_unreachable",
        port: 4703,
        hop: "upstream_connect",
      }),
    })
    expect(result.code).toBe(1)
    const receipt = JSON.parse(result.stdout.trim())
    expect(receipt.ok).toBe(false)
    expect(receipt.local.up).toBe(true)
    expect(receipt.relay).toEqual({
      status: 502,
      ms: 12,
      error: "preview_upstream_unreachable",
      code: "preview_upstream_unreachable",
      detail: "preview upstream unreachable",
      port: 4703,
      hop: "upstream_connect",
    })
    expect(result.stderr).toContain("ob-preview restart --session ses_1")
  } finally {
    cleanup(f)
  }
})

test("relay maps the expiry and not-running answers and stops at a refused mint", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const expired = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "401",
      FAKE_FRAME_BODY: "preview expired",
    })
    expect(expired.code).toBe(1)
    expect(JSON.parse(expired.stdout.trim()).relay).toEqual({
      status: 401,
      ms: 12,
      error: "preview_expired",
      detail: "preview expired",
    })
    expect(expired.stderr).toContain("open-bot://preview")

    const running = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "404",
      FAKE_FRAME_BODY: "preview is not running",
    })
    expect(running.code).toBe(1)
    expect(JSON.parse(running.stdout.trim()).relay).toEqual({
      status: 404,
      ms: 12,
      error: "preview_not_running",
      detail: "preview is not running",
    })

    // A non-JSON body (an edge error page) never becomes a raw line.
    const edge = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "502",
      FAKE_FRAME_BODY: "<html><h1>502 Bad Gateway</h1></html>",
    })
    expect(edge.code).toBe(1)
    expect(edge.stdout).not.toContain("Bad Gateway")
    expect(JSON.parse(edge.stdout.trim()).relay).toEqual({
      status: 502,
      ms: 12,
      error: "http_502",
    })

    // An older control plane knows no LLM-token mint and answers the
    // cookie-only 401: named, and never retried.
    const unauthorized = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_STATUS: "401",
      FAKE_MINT_BODY: JSON.stringify({
        error: "unauthorized",
        reason: "no_cookie",
      }),
    })
    expect(unauthorized.code).toBe(1)
    expect(JSON.parse(unauthorized.stdout.trim()).relay).toMatchObject({
      status: 401,
      error: "unauthorized",
    })

    const refused = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_STATUS: "404",
      FAKE_MINT_BODY: JSON.stringify({ error: "preview is not running" }),
    })
    expect(refused.code).toBe(1)
    const refusedReceipt = JSON.parse(refused.stdout.trim())
    expect(refusedReceipt).toMatchObject({
      ok: false,
      local: { up: true },
      relay: { status: 404, error: "preview_not_running" },
      frame: { expiresAt: null },
    })
    // A refused mint is never followed by a frame fetch.
    expect(refused.calls.length).toBe(1)
  } finally {
    cleanup(f)
  }
})

test("relay answers a typed envelope and exit 3 when the control plane does not answer", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const mintLost = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_EXIT: "28",
    })
    expect(mintLost.code).toBe(3)
    const lost = JSON.parse(mintLost.stdout.trim())
    expect(lost).toMatchObject({
      code: "transport_unavailable",
      step: "mint",
      curlExit: 28,
      retryable: true,
      local: { up: true, port: f.serverPort },
    })
    expect(mintLost.stdout).not.toContain("curl:")

    const frameLost = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_EXIT: "52",
    })
    expect(frameLost.code).toBe(3)
    expect(JSON.parse(frameLost.stdout.trim())).toMatchObject({
      code: "transport_unavailable",
      step: "frame",
      curlExit: 52,
      retryable: true,
    })
    expect(frameLost.stdout).not.toContain("curl:")
    // The per-run scratch dir is removed; only the registry remains.
    expect(readdirSync(f.regdir)).toEqual(["ses_1"])
  } finally {
    cleanup(f)
  }
})

test("relay refuses without the desktop token and reports a mint without a frame URL", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const noToken = await run(f, ["relay", "--session", "ses_1"], {
      OPEN_BOT_LLM_TOKEN: "",
    })
    expect(noToken.code).toBe(1)
    expect(JSON.parse(noToken.stdout.trim())).toMatchObject({
      code: "token_missing",
      local: { up: true },
    })
    expect(noToken.calls).toEqual([])

    const badReceipt = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: JSON.stringify({ frameUrl: "https://evil.example/x" }),
    })
    expect(badReceipt.code).toBe(1)
    expect(JSON.parse(badReceipt.stdout.trim())).toMatchObject({
      code: "bad_mint_receipt",
    })
    // A foreign URL from the mint receipt is never fetched.
    expect(badReceipt.calls.length).toBe(1)

    // --json belongs to status and relay; another verb is a usage error.
    const misuse = await run(f, ["down", "--session", "ses_1", "--json"])
    expect(misuse.code).toBe(2)
  } finally {
    cleanup(f)
  }
})

afterAll(() => {
  for (const server of servers) void server.stop(true)
  for (const child of children) child.kill()
})
