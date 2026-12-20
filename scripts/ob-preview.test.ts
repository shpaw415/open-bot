import { afterAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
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

// Every answer the control plane produces on the frame route carries this
// header, and it strips it from whatever the preview answers: a previewed
// app's answer never has it.
const CONTROL = "x-open-bot-frame: error"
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
  server?: ReturnType<typeof Bun.serve>
}

const servers: ReturnType<typeof Bun.serve>[] = []
const children: ReturnType<typeof Bun.spawn>[] = []

// One fake curl: it logs every argument of every call, then answers the
// mint (POST /api/preview/frame) and the frame GET from FAKE_MINT_* /
// FAKE_FRAME_* variables, honoring --output and --write-out like curl.
const FAKE_CURL = `#!/bin/sh
printf '%s\\n' --- "$@" >> "$CURL_LOG"
out=""
hdrs=""
method=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--output" ]; then out=$arg; fi
  if [ "$prev" = "--dump-header" ]; then hdrs=$arg; fi
  if [ "$prev" = "--request" ]; then method=$arg; fi
  prev=$arg
  url=$arg
done
answer() {
  # the status line and whatever headers the case declares
  printf 'HTTP/1.1 %s X\\r\\n%b\\r\\n\\r\\n' "$1" "\${2:-}" > "$hdrs"
}
case "$url" in
  */api/preview/frame*)
    if [ "$method" = "POST" ]; then
      [ "\${FAKE_MINT_EXIT:-0}" -eq 0 ] || exit "\${FAKE_MINT_EXIT:-0}"
      printf '%s' "$FAKE_MINT_BODY" > "$out"
      answer "\${FAKE_MINT_STATUS:-200}" "\${FAKE_MINT_HEADERS:-}"
      printf '%s %s' "\${FAKE_MINT_STATUS:-200}" "\${FAKE_MINT_TIME:-0.0412}"
      exit 0
    fi
    [ "\${FAKE_FRAME_EXIT:-0}" -eq 0 ] || exit "\${FAKE_FRAME_EXIT:-0}"
    printf '%s' "$FAKE_FRAME_BODY" > "$out"
    answer "\${FAKE_FRAME_STATUS:-200}" "\${FAKE_FRAME_HEADERS:-}"
    printf '%s %s' "\${FAKE_FRAME_STATUS:-200}" "\${FAKE_FRAME_TIME:-0.0123}"
    exit 0
    ;;
esac
echo "curl: (6) Could not resolve host" >&2
exit 6
`

// The registry's port must sit in the range the control plane proxies
// (4700-4719): ob-preview reads anything else as no port. The fixture
// takes the first free one, and `cleanup` gives it back.
async function listenInRange(fetch: (req: Request) => Response) {
  for (let port = 4700; port <= 4719; port += 1) {
    try {
      return Bun.serve({ hostname: "127.0.0.1", port, fetch })
    } catch {
      // Taken by an earlier fixture that is still closing: the next one.
    }
  }
  throw new Error("no free preview port in 4700-4719")
}

async function fixture(options: {
  listen: boolean
  alive: boolean
  fetch?: (req: Request) => Response
}) {
  const home = mkdtempSync(join(tmpdir(), "ob-preview-"))
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "curl"), FAKE_CURL)
  chmodSync(join(bin, "curl"), 0o755)
  const regdir = join(home, "reg")
  mkdirSync(regdir)
  let serverPort: number
  let server: ReturnType<typeof Bun.serve> | undefined
  if (options.listen) {
    server = await listenInRange(
      options.fetch ?? (() => new Response("<h1>ok</h1>")),
    )
    servers.push(server)
    serverPort = server.port ?? 0
  } else {
    // A port that was bound a moment ago and is closed again: nothing
    // answers it, so the probe reports a refused connection.
    const probe = await listenInRange(() => new Response("x"))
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
  return { home, regdir, serverPort, pid, server } satisfies Fixture
}

// The five-line registry ob-preview up writes, pointed at the fixture's
// port and pid (inside the 4700-4719 range the CLI trusts).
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
  scriptPath = script,
) {
  const log = join(f.home, "curl.log")
  writeFileSync(log, "")
  const proc = Bun.spawn(["sh", scriptPath, ...args], {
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
  // The port goes back to the range with the test: the next fixture can
  // take it. (`servers` is only the safety net for a test that never got
  // here.)
  void f.server?.stop(true)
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
      FAKE_FRAME_HEADERS: CONTROL,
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
      FAKE_FRAME_HEADERS: CONTROL,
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
      FAKE_FRAME_HEADERS: CONTROL,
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
    // cookie-only 401: named as the skew it is, with its fix, never retried.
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
      error: "control_plane_older",
      detail: "unauthorized",
    })
    expect(unauthorized.stderr).toContain("bun run update")
    expect(unauthorized.calls.length).toBe(1)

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

// --- What the relay calls verified (#182) ---------------------------------

// Both sides answer 404 at `/`: the server's own answer, not the relay's.
test("relay is verified on any status both sides agree on", async () => {
  const f = await fixture({
    listen: true,
    alive: true,
    fetch: () => new Response("missing", { status: 404 }),
  })
  try {
    registry(f)
    const agreed = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "404",
      FAKE_FRAME_BODY: "missing",
    })
    expect(agreed.code).toBe(0)
    const receipt = JSON.parse(agreed.stdout.trim())
    expect(receipt).toMatchObject({
      ok: true,
      local: { up: true, http: { status: 404 } },
      relay: { status: 404 },
    })
    expect(agreed.stderr).toBe("")

    // A relay that answers where this desktop gets a 404 is a divergence,
    // not a success — even when its own status looks fine.
    const diverged = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "200",
      FAKE_FRAME_BODY: "<html>ok</html>",
    })
    expect(diverged.code).toBe(1)
    expect(JSON.parse(diverged.stdout.trim()).relay).toEqual({
      status: 200,
      ms: 12,
      error: "http_200",
      reachable: true,
    })
    expect(diverged.stderr).toContain(
      "answered 200 where this desktop answers 404",
    )
  } finally {
    cleanup(f)
  }
})

test("a relay that answers nothing is not a success", async () => {
  const f = await fixture({ listen: false, alive: true })
  try {
    registry(f)
    const result = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "502",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: JSON.stringify({
        error: "preview upstream unreachable",
        code: "preview_upstream_unreachable",
        port: f.serverPort,
        hop: "upstream_connect",
      }),
    })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout.trim()).relay).toMatchObject({
      status: 502,
      error: "preview_upstream_unreachable",
      hop: "upstream_connect",
    })
  } finally {
    cleanup(f)
  }
})

test("a 3xx is reachable: verified when both sides agree, a divergence otherwise", async () => {
  const redirect = () =>
    new Response(null, { status: 302, headers: { location: "/app" } })
  const f = await fixture({ listen: true, alive: true, fetch: redirect })
  try {
    registry(f)
    const agreed = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "302",
    })
    expect(agreed.code).toBe(0)
    expect(JSON.parse(agreed.stdout.trim())).toMatchObject({
      ok: true,
      local: { http: { status: 302 } },
      relay: { status: 302 },
    })
  } finally {
    cleanup(f)
  }
  const plain = await fixture({ listen: true, alive: true })
  try {
    registry(plain)
    const moved = await run(plain, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "302",
    })
    expect(moved.code).toBe(1)
    expect(JSON.parse(moved.stdout.trim()).relay).toEqual({
      status: 302,
      ms: 12,
      error: "http_302",
      reachable: true,
    })
  } finally {
    cleanup(plain)
  }
})

test("--path compares the same route on both sides", async () => {
  const f = await fixture({
    listen: true,
    alive: true,
    fetch: (req) =>
      new URL(req.url).pathname === "/api/health"
        ? new Response("unavailable", { status: 503 })
        : new Response("<h1>ok</h1>"),
  })
  try {
    registry(f)
    const result = await run(
      f,
      ["relay", "--session", "ses_1", "--path", "api/health"],
      {
        FAKE_MINT_BODY: MINT_BODY,
        FAKE_FRAME_STATUS: "503",
        FAKE_FRAME_BODY: "unavailable",
      },
    )
    expect(result.code).toBe(0)
    const receipt = JSON.parse(result.stdout.trim())
    expect(receipt).toMatchObject({
      ok: true,
      local: { up: true, path: "/api/health", http: { status: 503 } },
      relay: { status: 503 },
    })
    // The relay fetched that route behind the capability URL.
    expect(
      result.calls[1].some((arg) => arg === `${FRAME_URL}api/health`),
    ).toBe(true)

    // Without --path the root is compared and reported without a path.
    const root = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_BODY: "<h1>ok</h1>",
    })
    expect(root.code).toBe(0)
    expect(JSON.parse(root.stdout.trim()).local).not.toHaveProperty("path")

    // A traversal is not a route.
    expect(
      (await run(f, ["relay", "--session", "ses_1", "--path", "../etc"])).code,
    ).toBe(2)
  } finally {
    cleanup(f)
  }
})

test("the control plane's asleep and waking answers are named", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const asleep = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "503",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: JSON.stringify({
        error:
          "the desktop is asleep; loading the preview in the dashboard wakes it",
        code: "preview_desktop_asleep",
        retryable: false,
      }),
    })
    expect(asleep.code).toBe(1)
    expect(JSON.parse(asleep.stdout.trim()).relay).toMatchObject({
      status: 503,
      error: "preview_desktop_asleep",
    })
    expect(asleep.stderr).toContain("control-plane/desktop mismatch")

    // Still waking is the one waitable verdict.
    const waking = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "503",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: JSON.stringify({
        error: "the desktop is still starting",
        code: "preview_waking",
        retryable: true,
        retryAfterSeconds: 10,
      }),
    })
    expect(waking.code).toBe(3)
    expect(JSON.parse(waking.stdout.trim()).relay).toMatchObject({
      status: 503,
      error: "preview_waking",
    })
    expect(waking.stderr).toContain("rerun ob-preview relay in ~10 s")
  } finally {
    cleanup(f)
  }
})

test("a registry port outside the proxied range reads as no port", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    // A number the control plane never proxies, and text that would sit
    // in front of the loopback probe if it were trusted as a port.
    for (const port of ["4800", "1/`);process.exit(7);//", "4700x"]) {
      writeFileSync(
        join(f.regdir, "ses_1"),
        `${[port, "/home/agent/workspace/site", String(f.pid), "dir", ""].join("\n")}\n`,
      )
      const result = await run(f, ["status", "--session", "ses_1", "--json"])
      expect(result.code, port).toBe(0)
      expect(JSON.parse(result.stdout.trim()), port).toMatchObject({
        up: true,
        port: null,
        http: null,
        root: "/home/agent/workspace/site",
      })
    }
  } finally {
    cleanup(f)
  }
})

// --- Review round 2: what the relay may call verified, and what a registry may say ---

test("relay says when it is the relay that relaunched a preview that was down", async () => {
  const f = await fixture({ listen: false, alive: true })
  try {
    registry(f)
    const result = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_BODY: "<html>ok</html>",
    })
    expect(result.code).toBe(0)
    const receipt = JSON.parse(result.stdout.trim())
    expect(receipt).toMatchObject({
      ok: true,
      local: { up: true, http: { status: null } },
      relay: { status: 200, revived: true },
    })
    expect(result.stderr).toContain("the relay's own request relaunched it")
  } finally {
    cleanup(f)
  }
})

test("a control-plane answer is never verified, whatever it equals", async () => {
  // The local server answers 503 at `/`, and so would a control plane that
  // is merely saying the desktop is starting: equal, and not the preview.
  const unavailable = await fixture({
    listen: true,
    alive: true,
    fetch: () => new Response("unavailable", { status: 503 }),
  })
  try {
    registry(unavailable)
    const waking = await run(unavailable, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "503",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: JSON.stringify({
        error: "the desktop is still starting",
        code: "preview_waking",
        retryable: true,
      }),
    })
    expect(waking.code).toBe(3)
    expect(JSON.parse(waking.stdout.trim()).relay).toMatchObject({
      status: 503,
      error: "preview_waking",
    })
  } finally {
    cleanup(unavailable)
  }
  const broken = await fixture({
    listen: true,
    alive: true,
    fetch: () => new Response("bad gateway", { status: 502 }),
  })
  try {
    registry(broken)
    const result = await run(broken, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "502",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: JSON.stringify({
        error: "preview upstream unreachable",
        code: "preview_upstream_unreachable",
        hop: "upstream_connect",
      }),
    })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout.trim()).relay).toMatchObject({
      status: 502,
      error: "preview_upstream_unreachable",
      hop: "upstream_connect",
    })
  } finally {
    cleanup(broken)
  }
})

test("--path takes a route: no traversal segment, no space, dots allowed", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const route = await run(
      f,
      ["relay", "--session", "ses_1", "--path", "/v1.2/status..json"],
      { FAKE_MINT_BODY: MINT_BODY },
    )
    expect(route.code).toBe(0)
    expect(JSON.parse(route.stdout.trim())).toMatchObject({
      ok: true,
      local: { path: "/v1.2/status..json" },
    })
    for (const path of ["a/../b", "..", "a b", "a?b#c", "a\tb", "/\\host"]) {
      const refused = await run(f, [
        "relay",
        "--session",
        "ses_1",
        "--path",
        path,
      ])
      expect(refused.code, JSON.stringify(path)).toBe(2)
      expect(refused.calls, JSON.stringify(path)).toEqual([])
    }
  } finally {
    cleanup(f)
  }
})

test("a registered number that is no port, or no pid, reads as none", async () => {
  const f = await fixture({ listen: false, alive: false })
  try {
    // Digit strings the shell could not compare, a port outside the range,
    // and pids that are no process to signal.
    for (const [port, pid, field] of [
      ["99999999999999999999999", "4242", "port"],
      ["65536", "4242", "port"],
      ["004700", "4242", "port"],
      ["4700", "0", "pid"],
      ["4700", "1", "pid"],
      ["4700", "init", "pid"],
      ["4700", "99999999999999999999", "pid"],
    ] as const) {
      writeFileSync(
        join(f.regdir, "ses_1"),
        `${[port, "/home/agent/workspace/site", pid, "dir", ""].join("\n")}\n`,
      )
      const result = await run(f, ["status", "--session", "ses_1", "--json"])
      expect(result.code, `${port}/${pid}`).toBe(0)
      // No "Illegal number" from the shell either.
      expect(result.stderr, `${port}/${pid}`).toBe("")
      const status = JSON.parse(result.stdout.trim())
      if (field === "port") expect(status.port, `${port}`).toBeNull()
      else {
        expect(status.pid, `${pid}`).toBeNull()
        expect(status.up, `${pid}`).toBe(false)
      }
    }
  } finally {
    cleanup(f)
  }
})

// A process standing in for a preview server, with the mark `up` gives the
// real one (the registered pid is the server the spawn starts: its command
// line is the dev tool's own, so the mark is in its environment).
function marked(env: Record<string, string>, argv0?: string) {
  const child = Bun.spawn(
    argv0 ? ["bash", "-c", `exec -a '${argv0}' sleep 60`] : ["sleep", "60"],
    { stdout: "ignore", stderr: "ignore", env: { ...process.env, ...env } },
  )
  children.push(child)
  return child.pid
}

// Stopped, as far as the parent can tell: gone, or a corpse awaiting reap.
function stopped(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return /\) Z /.test(stat)
  } catch {
    return true
  }
}

function registerPid(f: Fixture, session: string, pid: number) {
  writeFileSync(
    join(f.regdir, session),
    `${["4700", "/home/agent/workspace/site", String(pid), "dir", ""].join("\n")}\n`,
  )
}

test("down stops that session's own server — and nothing else", async () => {
  const f = await fixture({ listen: false, alive: true })
  try {
    // The fixture's "server" is a plain `sleep`: after a desktop restart the
    // registered number would be somebody else's process just the same.
    registry(f)
    const reused = await run(f, ["down", "--session", "ses_1"])
    expect(reused.code).toBe(0)
    expect(reused.stdout.trim()).toBe("preview down")
    // Said on stderr: the row is gone, and that process is not ours.
    expect(reused.stderr).toContain(
      `registered pid ${f.pid} is alive but carries no mark of ses_1`,
    )
    expect(existsSync(join(f.regdir, "ses_1"))).toBe(false)
    // Not signalled: the process the number belongs to is still there.
    expect(stopped(f.pid)).toBe(false)

    // A server marked for this session is stopped (it used to be left
    // running: the mark was looked for on a command line the server
    // does not have, so every restart leaked a server and a port).
    const own = marked({ OB_PREVIEW_SESSION: "ses_own" })
    registerPid(f, "ses_own", own)
    const ownDown = await run(f, ["down", "--session", "ses_own"])
    expect(ownDown.code).toBe(0)
    // Its own server: nothing to report.
    expect(ownDown.stderr).toBe("")
    expect(stopped(own)).toBe(true)
    expect(existsSync(join(f.regdir, "ses_own"))).toBe(false)

    // A server marked for another session is never signalled, whatever
    // registry names its number.
    const theirs = marked({ OB_PREVIEW_SESSION: "ses_other" })
    registerPid(f, "ses_theirs", theirs)
    expect((await run(f, ["down", "--session", "ses_theirs"])).code).toBe(0)
    expect(stopped(theirs)).toBe(false)
    expect(markOf(theirs)).toBe("ses_other")
    expect(existsSync(join(f.regdir, "ses_theirs"))).toBe(false)

    // A process without the mark is never signalled, whatever its command
    // line says: no command line is ours alone (a static server's path in
    // an argument is a `tail -f` away), and after a desktop restart the
    // registered number can be anybody's.
    const unmarked = marked({}, "/opt/open-bot/preview-server.ts")
    registerPid(f, "ses_unmarked", unmarked)
    expect((await run(f, ["down", "--session", "ses_unmarked"])).code).toBe(0)
    expect(stopped(unmarked)).toBe(false)
    expect(existsSync(join(f.regdir, "ses_unmarked"))).toBe(false)

    // A pid of 0 would have signalled the caller's own process group.
    registerPid(f, "ses_zero", 0)
    const zero = await run(f, ["down", "--session", "ses_zero"])
    expect(zero.code).toBe(0)
    expect(zero.stdout.trim()).toBe("preview down")
  } finally {
    cleanup(f)
  }
}, 30_000)

test("a flag with no value — or another flag, or nothing, as its value — is a usage error on every verb", async () => {
  const f = await fixture({ listen: false, alive: false })
  try {
    for (const args of [
      ["status", "--session"],
      ["relay", "--session"],
      ["down", "--session"],
      ["up", "--session", "ses_1", "--entry"],
      ["relay", "--session", "ses_1", "--path"],
      // The next word is another flag, or the value is empty: neither
      // names a session, a route or a file.
      ["status", "--session", "--json"],
      ["relay", "--session", "ses_1", "--path", ""],
      ["up", "--session", "ses_1", "--entry", "", "/home/agent/workspace/site"],
    ]) {
      const label = JSON.stringify(args)
      const result = await run(f, args)
      expect(result.code, label).toBe(2)
      // Said in the script's own words — not as a shell fault, a `shift`
      // with nothing left to shift.
      expect(result.stderr, label).toContain("usage: ob-preview up")
      expect(result.calls, label).toEqual([])
    }
  } finally {
    cleanup(f)
  }
})

// A preview server as the spawn starts it: detached, so it leads its own
// process group, marked with its session — and with a child in that group,
// like a dev tool's.
async function detachedServer(session: string, childFile: string) {
  const child = Bun.spawn({
    cmd: ["sh", "-c", 'sleep 60 & echo $! >"$OB_TEST_CHILD_FILE"; wait'],
    env: {
      ...process.env,
      OB_PREVIEW_SESSION: session,
      OB_TEST_CHILD_FILE: childFile,
    },
    detached: true,
    stdout: "ignore",
    stderr: "ignore",
  })
  children.push(child)
  for (let i = 0; i < 100 && !existsSync(childFile); i += 1) await Bun.sleep(20)
  const grandChild = Number(readFileSync(childFile, "utf8").trim())
  return { pid: child.pid, grandChild }
}

test("down takes the whole tree of the server it started, and only that tree", async () => {
  const f = await fixture({ listen: false, alive: false })
  try {
    const tree = await detachedServer("ses_tree", join(f.home, "tree.pid"))
    expect(Number.isInteger(tree.grandChild)).toBe(true)
    expect(tree.grandChild).toBeGreaterThan(1)
    registerPid(f, "ses_tree", tree.pid)
    expect((await run(f, ["down", "--session", "ses_tree"])).code).toBe(0)
    expect(stopped(tree.pid)).toBe(true)
    // The child went with it: it carries the mark too, and used to outlive
    // a `down` that signalled its parent alone.
    expect(stopped(tree.grandChild)).toBe(true)

    // Another session's tree, named by a registry row of its own: neither
    // the server nor its child is signalled.
    const theirs = await detachedServer("ses_other", join(f.home, "other.pid"))
    registerPid(f, "ses_theirs", theirs.pid)
    expect((await run(f, ["down", "--session", "ses_theirs"])).code).toBe(0)
    expect(stopped(theirs.pid)).toBe(false)
    expect(stopped(theirs.grandChild)).toBe(false)
  } finally {
    takeMarked(["ses_tree", "ses_other"])
    cleanup(f)
  }
}, 30_000)

test("what the relay verifies is told by the control plane's stamp, not by a body", async () => {
  // A JSON route of the previewed app answers its own `code` on both
  // sides: verified — it used to read as a divergence.
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    const app = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_BODY: '{"code":0}',
    })
    expect(app.code).toBe(0)
    expect(JSON.parse(app.stdout.trim())).toMatchObject({
      ok: true,
      relay: { status: 200 },
    })
  } finally {
    cleanup(f)
  }
  // The control plane's plain "not running" next to a local 404: equal
  // statuses, and not the server's answer — it used to verify.
  const missing = await fixture({
    listen: true,
    alive: true,
    fetch: () => new Response("missing", { status: 404 }),
  })
  try {
    registry(missing)
    const result = await run(missing, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "404",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: "preview is not running",
    })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout.trim()).relay).toMatchObject({
      status: 404,
      error: "preview_not_running",
    })
  } finally {
    cleanup(missing)
  }
  // Its "still starting" beside a local 503: waitable, never verified.
  const unavailable = await fixture({
    listen: true,
    alive: true,
    fetch: () => new Response("unavailable", { status: 503 }),
  })
  try {
    registry(unavailable)
    const result = await run(unavailable, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "503",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: JSON.stringify({
        error: "the desktop is still starting",
        code: "preview_waking",
        retryable: true,
      }),
    })
    expect(result.code).toBe(3)
    expect(JSON.parse(result.stdout.trim()).relay).toMatchObject({
      error: "preview_waking",
    })
  } finally {
    cleanup(unavailable)
  }
})

test("a transport failure that will not heal is final, not waitable", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    registry(f)
    // curl 3: the URL itself is malformed — asking again changes nothing.
    const result = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_EXIT: "3",
    })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      code: "transport_unavailable",
      curlExit: 3,
      retryable: false,
    })
    expect(result.stdout).not.toContain("curl:")
  } finally {
    cleanup(f)
  }
})

// A preview server for the fixture: `bun --hot` runs it like the real one,
// on the port `up` hands over its environment. Loopback only — the
// script's `port_free` still reads the port as taken.
const FAKE_SERVER = `
const port = Number(process.env.PORT)
Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch() {
    return new Response(
      "<h1>preview " + (process.env.OB_PREVIEW_SESSION ?? "") + "</h1>",
      { headers: { "content-type": "text/html" } },
    )
  },
})
`

// The same, deaf to SIGTERM: only the escalation stops it.
const FAKE_SERVER_TERM_TRAP = `
process.on("SIGTERM", () => {})
${FAKE_SERVER}
`

// `up` needs what only the desktop image has: the spawn script at its
// installed path, and a root under /home/agent/workspace. It runs here
// against a copy of the script with those paths pointed at the fixture —
// the real spawn script starting a real `bun --hot` entry on a loopback
// port inside the proxied range (the directory mode serves the image's
// static server, which only the image has) — so `up`, `restart` and the
// eviction of the oldest registration are exercised end to end, as they
// are on a desktop.
async function runningScript(f: Fixture) {
  const workspace = join(realpathSync(f.home), "workspace")
  const root = join(workspace, "site")
  mkdirSync(root, { recursive: true })
  const entry = join(root, "server.ts")
  writeFileSync(entry, FAKE_SERVER)
  const entry2 = join(root, "server-2.ts")
  writeFileSync(entry2, FAKE_SERVER)
  const entry3 = join(root, "server-3.ts")
  writeFileSync(entry3, FAKE_SERVER)
  const trapEntry = join(root, "server-trap.ts")
  writeFileSync(trapEntry, FAKE_SERVER_TERM_TRAP)
  const spawn = join(
    import.meta.dir,
    "..",
    "images",
    "opencode",
    "preview-spawn.ts",
  )
  let text = readFileSync(script, "utf8")
  for (const [from, to] of [
    ["SPAWN=/opt/open-bot/preview-spawn.ts", `SPAWN=${spawn}`],
    ["/home/agent/workspace", workspace],
    [
      "/home/agent/plugins-create",
      join(realpathSync(f.home), "plugins-create"),
    ],
  ]) {
    expect(text, from).toContain(from)
    text = text.split(from).join(to)
  }
  const copy = join(f.home, "ob-preview.sh")
  writeFileSync(copy, text)
  return { copy, root, entry, entry2, entry3, trapEntry, workspace }
}

function registration(f: Fixture, session: string) {
  const lines = readFileSync(join(f.regdir, session), "utf8").trim().split("\n")
  return {
    port: Number(lines[0]),
    root: lines[1],
    pid: Number(lines[2]),
    kind: lines[3],
    entry: lines[4],
    proxy: lines[7] ?? "",
    spa: lines[8] ?? "",
  }
}

// The row `ob-process` holds for a preview: its deterministic id
// (`process_row_id` in the script), under the fixture's HOME.
function processRow(f: Fixture, session: string) {
  const id = createHash("sha256").update(`preview:${session}`).digest("hex")
  return join(f.home, ".open-bot", "processes", `p-${id.slice(0, 8)}.json`)
}

// The session a server's mark names — what `up` launched it for.
function markOf(pid: number) {
  try {
    return (
      readFileSync(`/proc/${pid}/environ`, "utf8").match(
        /OB_PREVIEW_SESSION=([^\0]*)/,
      )?.[1] ?? null
    )
  } catch {
    return null
  }
}

// Every process carrying a test session's mark — the server the spawn
// started and whatever it started — is the test's to take back, whatever
// the assertions found: read from /proc, never from a list a failed
// assertion could have left short.
function takeMarked(sessions: string[]) {
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue
    try {
      const mark = readFileSync(`/proc/${name}/environ`, "utf8")
        .split("\0")
        .find((value) => value.startsWith("OB_PREVIEW_SESSION="))
      if (mark && sessions.includes(mark.slice("OB_PREVIEW_SESSION=".length)))
        process.kill(Number(name), "SIGKILL")
    } catch {
      // gone, or not ours to read
    }
  }
}

// The first port of the range nothing holds, held for the test.
function holdLowest() {
  for (let port = 4700; port <= 4719; port += 1) {
    try {
      return Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } })
    } catch {
      // someone's already: the next one is the lowest free
    }
  }
  throw new Error("no free preview port in 4700-4719")
}

test("up starts this session's marked server, is a no-op the second time, and a restart or another entry replaces it", async () => {
  const f = await fixture({ listen: false, alive: false })
  const held: ReturnType<typeof holdLowest>[] = []
  try {
    const { copy, entry, entry2, root } = await runningScript(f)
    // The lowest port of the range is taken, so the preview takes the
    // next one: a replace that prefers its own port is then told from one
    // that would take the first free.
    held.push(holdLowest())
    const first = await run(
      f,
      ["up", "--session", "ses_e2e", "--entry", entry],
      {},
      copy,
    )
    expect(first.stderr).toBe("")
    expect(first.stdout.trim()).toBe("![preview](open-bot://preview)")
    const one = registration(f, "ses_e2e")
    expect(one.port).toBeGreaterThanOrEqual(4700)
    expect(one.port).toBeLessThanOrEqual(4719)
    expect(one.port).toBeGreaterThan(held[0].port ?? 0)
    expect(one.root).toBe(root)
    expect(one.kind).toBe("entry")
    expect(one.entry).toBe(entry)
    expect(markOf(one.pid)).toBe("ses_e2e")
    const page = await fetch(`http://127.0.0.1:${one.port}/`)
    expect(await page.text()).toContain("preview ses_e2e")
    // Known to `ob-process` under its row.
    expect(existsSync(processRow(f, "ses_e2e"))).toBe(true)

    // The second `up` is a no-op: the same server stays.
    const again = await run(
      f,
      ["up", "--session", "ses_e2e", "--entry", entry],
      {},
      copy,
    )
    expect(again.code).toBe(0)
    expect(registration(f, "ses_e2e").pid).toBe(one.pid)
    expect(markOf(one.pid)).toBe("ses_e2e")

    // The lowest port of the range is free again.
    for (const server of held.splice(0)) void server.stop(true)
    // Another entry in the same folder is another preview (#249):
    // replaced — it used to leave the old server on its port and move to
    // another — and the new one prefers the port it had, though a lower
    // one is free.
    const other = await run(
      f,
      ["up", "--session", "ses_e2e", "--entry", entry2],
      {},
      copy,
    )
    expect(other.stderr).toBe("")
    const two = registration(f, "ses_e2e")
    expect(two.pid).not.toBe(one.pid)
    expect(stopped(one.pid)).toBe(true)
    expect(two.port).toBe(one.port)
    expect(two.entry).toBe(entry2)
    expect(markOf(two.pid)).toBe("ses_e2e")

    // `restart` keeps the port it had, the same way.
    const restarted = await run(
      f,
      ["restart", "--session", "ses_e2e"],
      {},
      copy,
    )
    expect(restarted.stderr).toBe("")
    expect(restarted.code).toBe(0)
    const three = registration(f, "ses_e2e")
    expect(three.pid).not.toBe(two.pid)
    expect(stopped(two.pid)).toBe(true)
    expect(three.port).toBe(two.port)
    expect(three.entry).toBe(entry2)
    expect(markOf(three.pid)).toBe("ses_e2e")
    const again2 = await fetch(`http://127.0.0.1:${three.port}/`)
    expect(await again2.text()).toContain("preview ses_e2e")

    // `down` takes it and forgets it.
    const down = await run(f, ["down", "--session", "ses_e2e"], {}, copy)
    expect(down.code).toBe(0)
    expect(down.stderr).toBe("")
    expect(stopped(three.pid)).toBe(true)
    expect(existsSync(join(f.regdir, "ses_e2e"))).toBe(false)
    expect(existsSync(processRow(f, "ses_e2e"))).toBe(false)
  } finally {
    for (const server of held) void server.stop(true)
    takeMarked(["ses_e2e"])
    cleanup(f)
  }
}, 60_000)

test("a server that ignores SIGTERM is stopped by the escalation", async () => {
  const f = await fixture({ listen: false, alive: false })
  try {
    const { copy, trapEntry } = await runningScript(f)
    const up = await run(
      f,
      ["up", "--session", "ses_trap", "--entry", trapEntry],
      {},
      copy,
    )
    expect(up.stderr).toBe("")
    const server = registration(f, "ses_trap")
    expect(markOf(server.pid)).toBe("ses_trap")
    const startedAt = Date.now()
    const down = await run(f, ["down", "--session", "ses_trap"], {}, copy)
    expect(down.code).toBe(0)
    expect(down.stderr).toBe("")
    // It waited the full grace, then escalated.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_500)
    expect(stopped(server.pid)).toBe(true)
  } finally {
    takeMarked(["ses_trap"])
    cleanup(f)
  }
}, 60_000)

test("down takes what the server left behind, once the server itself is gone", async () => {
  const f = await fixture({ listen: false, alive: false })
  try {
    const tree = await detachedServer("ses_orphan", join(f.home, "orphan.pid"))
    // The server is killed outright; its child — marked like it — stays.
    process.kill(tree.pid, "SIGKILL")
    for (let i = 0; i < 100 && !stopped(tree.pid); i += 1) await Bun.sleep(20)
    expect(stopped(tree.pid)).toBe(true)
    expect(stopped(tree.grandChild)).toBe(false)
    expect(markOf(tree.grandChild)).toBe("ses_orphan")
    registerPid(f, "ses_orphan", tree.pid)
    const down = await run(f, ["down", "--session", "ses_orphan"])
    expect(down.code).toBe(0)
    // The registered pid is gone: there is nothing to report as left.
    expect(down.stderr).toBe("")
    expect(stopped(tree.grandChild)).toBe(true)
  } finally {
    takeMarked(["ses_orphan"])
    cleanup(f)
  }
}, 30_000)

test("a registration whose pid is somebody else's is replaced, said on stderr, and that process is left alone", async () => {
  const f = await fixture({ listen: true, alive: true })
  try {
    const { copy, entry, root } = await runningScript(f)
    // A live pid, a port that answers, the same entry — after a desktop
    // restart the registered number can be anybody's. Not trusted as
    // "already up".
    writeFileSync(
      join(f.regdir, "ses_reused"),
      `${[String(f.serverPort), root, String(f.pid), "entry", entry].join("\n")}\n`,
    )
    const replaced = await run(
      f,
      ["up", "--session", "ses_reused", "--entry", entry],
      {},
      copy,
    )
    expect(replaced.code).toBe(0)
    expect(replaced.stderr).toContain(
      `registered pid ${f.pid} is alive but carries no mark of ses_reused`,
    )
    const three = registration(f, "ses_reused")
    expect(three.pid).not.toBe(f.pid)
    expect(three.port).not.toBe(f.serverPort)
    expect(markOf(three.pid)).toBe("ses_reused")
    expect(stopped(f.pid)).toBe(false)
    expect((await fetch(`http://127.0.0.1:${f.serverPort}/`)).status).toBe(200)
  } finally {
    takeMarked(["ses_reused"])
    cleanup(f)
  }
}, 60_000)

test("up with no free port evicts the oldest registration — and only that session's server", async () => {
  const f = await fixture({ listen: false, alive: false })
  const held: ReturnType<typeof holdLowest>[] = []
  const sessions = ["ses_old", "ses_mid", "ses_new"]
  try {
    const { copy, entry, entry2, entry3 } = await runningScript(f)
    // Two live previews; the older row is dated back, behind decoys the
    // eviction must not count.
    for (const [session, file] of [
      ["ses_old", entry],
      ["ses_mid", entry2],
    ] as const) {
      const up = await run(
        f,
        ["up", "--session", session, "--entry", file],
        {},
        copy,
      )
      expect(up.stderr).toBe("")
    }
    const old = registration(f, "ses_old")
    const mid = registration(f, "ses_mid")
    expect(mid.port).not.toBe(old.port)
    const hour = 3_600_000
    const back = new Date(Date.now() - hour)
    utimesSync(join(f.regdir, "ses_old"), back, back)
    for (const decoy of ["zz_decoy.log", "zz_decoy.tmp"]) {
      writeFileSync(join(f.regdir, decoy), "")
      const older = new Date(Date.now() - 2 * hour)
      utimesSync(join(f.regdir, decoy), older, older)
    }
    // Every other port of the range is taken.
    for (let port = 4700; port <= 4719; port += 1) {
      if (port === old.port || port === mid.port) continue
      try {
        held.push(
          Bun.listen({ hostname: "0.0.0.0", port, socket: { data() {} } }),
        )
      } catch {
        // already someone's: taken all the same
      }
    }
    const next = await run(
      f,
      ["up", "--session", "ses_new", "--entry", entry3],
      {},
      copy,
    )
    expect(next.stderr).toBe("")
    expect(next.code).toBe(0)
    // The oldest registration lost its place — its server stopped, its
    // row gone (the evicted session is the file's own, never the
    // caller's)…
    expect(existsSync(join(f.regdir, "ses_old"))).toBe(false)
    expect(stopped(old.pid)).toBe(true)
    // …the other kept hers, and the decoys are still there.
    expect(stopped(mid.pid)).toBe(false)
    expect(registration(f, "ses_mid").pid).toBe(mid.pid)
    expect(existsSync(join(f.regdir, "zz_decoy.log"))).toBe(true)
    expect(existsSync(join(f.regdir, "zz_decoy.tmp"))).toBe(true)
    expect(existsSync(processRow(f, "ses_old"))).toBe(false)
    expect(existsSync(processRow(f, "ses_mid"))).toBe(true)
    // The new preview took the freed port.
    const fresh = registration(f, "ses_new")
    expect(fresh.port).toBe(old.port)
    expect(stopped(fresh.pid)).toBe(false)
    expect(markOf(fresh.pid)).toBe("ses_new")
  } finally {
    for (const server of held) void server.stop(true)
    takeMarked(sessions)
    cleanup(f)
  }
}, 90_000)

afterAll(() => {
  for (const server of servers) void server.stop(true)
  for (const child of children) child.kill()
})

// A dev server on the loopback, outside the preview range: what `--proxy`
// points at (#399). Its own answer says where it was reached.
function devServer(port = 0) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/") return new Response("dev home")
      if (url.pathname === "/api/echo")
        return new Response(`${req.method} ${url.pathname}`)
      return new Response("dev 404", { status: 404 })
    },
  })
  servers.push(server)
  return server
}

// A registry with the proxy and spa lines, the way `up --proxy` writes it.
function proxyRegistry(f: Fixture, proxy: string, spa = "") {
  writeFileSync(
    join(f.regdir, "ses_1"),
    `${[
      String(f.serverPort),
      "/home/agent/workspace/site",
      String(f.pid),
      "dir",
      "",
      "",
      "",
      proxy,
      spa,
    ].join("\n")}\n`,
  )
}

test("status names the proxy target and probes the dev server beside the preview", async () => {
  const f = await fixture({ listen: true, alive: true })
  const dev = devServer()
  try {
    const url = `http://127.0.0.1:${dev.port}`
    proxyRegistry(f, url, "1")
    const json = await run(f, ["status", "--session", "ses_1", "--json"])
    expect(json.code).toBe(0)
    expect(JSON.parse(json.stdout.trim())).toMatchObject({
      up: true,
      http: { status: 200 },
      proxy: { url, spa: true, upstream: { status: 200 } },
    })
    const plain = await run(f, ["status", "--session", "ses_1"])
    expect(plain.stdout.trim()).toBe(
      `up ${f.serverPort} /home/agent/workspace/site http=200 proxy=${url} upstream=200 spa (local)`,
    )

    // The dev server goes away: the preview still answers, the upstream
    // probe says what it sees.
    await dev.stop(true)
    const down = await run(f, ["status", "--session", "ses_1", "--json"])
    expect(JSON.parse(down.stdout.trim())).toMatchObject({
      http: { status: 200 },
      proxy: {
        url,
        spa: true,
        upstream: { status: null, error: "connection_refused" },
      },
    })
    const note = await run(f, ["status", "--session", "ses_1"])
    expect(note.stdout.trim()).toContain(
      `proxy=${url} upstream=unreachable(connection_refused) spa (local)`,
    )

    // A preview with no proxy keeps its line and its JSON as they were.
    registry(f)
    const none = await run(f, ["status", "--session", "ses_1", "--json"])
    expect(JSON.parse(none.stdout.trim())).not.toHaveProperty("proxy")
    const line = await run(f, ["status", "--session", "ses_1"])
    expect(line.stdout.trim()).not.toContain("proxy=")
  } finally {
    cleanup(f)
  }
})

test("a registered proxy that is not the one accepted shape reads as no proxy and is never probed", async () => {
  const f = await fixture({ listen: true, alive: true })
  const dev = devServer()
  try {
    for (const bad of [
      `https://127.0.0.1:${dev.port}`,
      `http://example.com:${dev.port}`,
      `http://127.0.0.1:${dev.port}/app`,
      `http://127.0.0.1:${f.serverPort}`,
      "http://127.0.0.1:4700",
      "http://127.0.0.1:3000;touch pwned",
      "http://127.0.0.1:03000",
    ]) {
      proxyRegistry(f, bad, "1")
      const result = await run(f, ["status", "--session", "ses_1", "--json"])
      const status = JSON.parse(result.stdout.trim())
      expect(status, bad).not.toHaveProperty("proxy")
      expect(status.up, bad).toBe(true)
    }
    expect(existsSync(join(f.home, "pwned"))).toBe(false)
  } finally {
    cleanup(f)
  }
})

test("up refuses a proxy target that is not loopback http with a port, before it starts anything", async () => {
  const f = await fixture({ listen: false, alive: false })
  try {
    const { copy, root } = await runningScript(f)
    for (const bad of [
      "http://127.0.0.1",
      "http://127.0.0.1:3000/",
      "http://127.0.0.1:3000/app",
      "https://127.0.0.1:3000",
      "http://example.com:3000",
      "http://127.0.0.1.evil.com:3000",
      "http://10.0.0.5:3000",
      "http://0.0.0.0:3000",
      "http://127.0.0.1:0",
      "http://127.0.0.1:65536",
      "http://127.0.0.1:123456",
      "http://127.0.0.1:03000",
      "http://127.0.0.1:abc",
      // a preview's own ports: a loop, or another session's server
      "http://127.0.0.1:4700",
      "http://localhost:4719",
    ]) {
      const result = await run(
        f,
        ["up", "--session", "ses_bad", root, "--proxy", bad],
        {},
        copy,
      )
      expect(result.code, bad).toBe(2)
      expect(result.stderr, bad).toContain(
        "--proxy takes http://127.0.0.1:PORT",
      )
      expect(existsSync(join(f.regdir, "ses_bad")), bad).toBe(false)
    }
    // A proxy is a folder's: not an entry's, and not another verb's.
    const entry = await run(
      f,
      [
        "up",
        "--session",
        "ses_bad",
        "--entry",
        join(root, "server.ts"),
        "--proxy",
        "http://127.0.0.1:3000",
      ],
      {},
      copy,
    )
    expect(entry.code).toBe(2)
    expect(entry.stderr).toContain("give a DIR, not --entry")
    for (const args of [
      ["status", "--session", "ses_bad", "--proxy", "http://127.0.0.1:3000"],
      ["down", "--session", "ses_bad", "--spa"],
      ["restart", "--session", "ses_bad", "--spa"],
      ["up", "--session", "ses_bad", root, "--proxy"],
      ["up", "--session", "ses_bad", root, "--proxy", "--spa"],
    ]) {
      const result = await run(f, args, {}, copy)
      expect(result.code, JSON.stringify(args)).toBe(2)
      expect(result.stderr, JSON.stringify(args)).toContain(
        "usage: ob-preview up",
      )
    }
  } finally {
    takeMarked(["ses_bad"])
    cleanup(f)
  }
}, 60_000)

// `up DIR` serves the image's own preview-server.ts, which only the image
// has: here the spawn script is a copy that starts a copy of the real
// server, its allowlist pointed at the fixture's workspace — so the proxy
// flags are exercised end to end, the shell and the server together.
async function proxyScript(f: Fixture) {
  const running = await runningScript(f)
  const images = join(import.meta.dir, "..", "images", "opencode")
  const server = join(f.home, "preview-server.ts")
  writeFileSync(
    server,
    readFileSync(join(images, "preview-server.ts"), "utf8")
      .split("/home/agent/workspace")
      .join(running.workspace),
  )
  const spawnCopy = join(f.home, "preview-spawn.ts")
  writeFileSync(
    spawnCopy,
    readFileSync(join(images, "preview-spawn.ts"), "utf8")
      .split("/opt/open-bot/preview-server.ts")
      .join(server),
  )
  const spawnReal = join(images, "preview-spawn.ts")
  const text = readFileSync(running.copy, "utf8")
  expect(text).toContain(`SPAWN=${spawnReal}`)
  writeFileSync(
    running.copy,
    text.replace(`SPAWN=${spawnReal}`, `SPAWN=${spawnCopy}`),
  )
  mkdirSync(join(running.root, "public"))
  writeFileSync(join(running.root, "public/logo.txt"), "from disk")
  writeFileSync(
    join(running.root, "public/index.html"),
    "<html><body>shell</body></html>",
  )
  return running
}

test("up --proxy serves the dev server through the preview port: no-op, replace, restart and down", async () => {
  const f = await fixture({ listen: false, alive: false })
  const dev = devServer()
  const other = devServer()
  try {
    const { copy, root } = await proxyScript(f)
    const url = `http://127.0.0.1:${dev.port}`
    const first = await run(
      f,
      ["up", "--session", "ses_px", root, "--proxy", url, "--spa"],
      {},
      copy,
    )
    expect(first.stderr).toBe("")
    expect(first.stdout.trim()).toBe("![preview](open-bot://preview)")
    const one = registration(f, "ses_px")
    expect(one.kind).toBe("dir")
    expect(one.proxy).toBe(url)
    expect(one.spa).toBe("1")
    expect(markOf(one.pid)).toBe("ses_px")
    const base = `http://127.0.0.1:${one.port}`
    // The preview keeps its proxied port and relays the dev server.
    expect(await (await fetch(`${base}/`)).text()).toBe("dev home")
    const posted = await fetch(`${base}/api/echo`, {
      method: "POST",
      body: "x",
    })
    expect(await posted.text()).toBe("POST /api/echo")
    // A file of the folder answers where the dev server has none; --spa
    // answers a client route with the app shell.
    expect(await (await fetch(`${base}/logo.txt`)).text()).toBe("from disk")
    expect(await (await fetch(`${base}/settings/profile`)).text()).toContain(
      "shell",
    )
    expect((await fetch(`${base}/nope.js`)).status).toBe(404)

    // The same `up` is a no-op: the same server stays.
    const again = await run(
      f,
      ["up", "--session", "ses_px", root, "--proxy", url, "--spa"],
      {},
      copy,
    )
    expect(again.code).toBe(0)
    expect(registration(f, "ses_px").pid).toBe(one.pid)

    // Another proxy target is another preview — on the port it had.
    const otherUrl = `http://localhost:${other.port}`
    const moved = await run(
      f,
      ["up", "--session", "ses_px", root, "--proxy", otherUrl, "--spa"],
      {},
      copy,
    )
    expect(moved.stderr).toBe("")
    const two = registration(f, "ses_px")
    expect(two.pid).not.toBe(one.pid)
    expect(stopped(one.pid)).toBe(true)
    expect(two.port).toBe(one.port)
    expect(two.proxy).toBe(otherUrl)
    expect(await (await fetch(`${base}/`)).text()).toBe("dev home")

    // `--spa` alone is a difference too.
    const noSpa = await run(
      f,
      ["up", "--session", "ses_px", root, "--proxy", otherUrl],
      {},
      copy,
    )
    expect(noSpa.code).toBe(0)
    const three = registration(f, "ses_px")
    expect(three.pid).not.toBe(two.pid)
    expect(three.spa).toBe("")
    expect((await fetch(`${base}/settings/profile`)).status).toBe(404)

    // `restart` replays the target, and --spa when it had one.
    const spaAgain = await run(
      f,
      ["up", "--session", "ses_px", root, "--proxy", otherUrl, "--spa"],
      {},
      copy,
    )
    expect(spaAgain.code).toBe(0)
    const four = registration(f, "ses_px")
    const restarted = await run(f, ["restart", "--session", "ses_px"], {}, copy)
    expect(restarted.stderr).toBe("")
    expect(restarted.code).toBe(0)
    const five = registration(f, "ses_px")
    expect(five.pid).not.toBe(four.pid)
    expect(stopped(four.pid)).toBe(true)
    expect(five.port).toBe(four.port)
    expect(five.proxy).toBe(otherUrl)
    expect(five.spa).toBe("1")
    expect(await (await fetch(`${base}/`)).text()).toBe("dev home")
    expect(await (await fetch(`${base}/settings/profile`)).text()).toContain(
      "shell",
    )

    // The status line shows it, and `down` stops it — the dev server is
    // not the preview's and is never touched.
    const status = await run(f, ["status", "--session", "ses_px"], {}, copy)
    expect(status.stdout.trim()).toBe(
      `up ${five.port} ${root} http=200 proxy=${otherUrl} upstream=200 spa (local)`,
    )
    const down = await run(f, ["down", "--session", "ses_px"], {}, copy)
    expect(down.code).toBe(0)
    expect(stopped(five.pid)).toBe(true)
    expect(existsSync(join(f.regdir, "ses_px"))).toBe(false)
    expect((await fetch(`${url}/`)).status).toBe(200)
  } finally {
    takeMarked(["ses_px"])
    cleanup(f)
  }
}, 90_000)

test("the control wake command restores a dead directory preview only for the same root", async () => {
  const f = await fixture({ listen: false, alive: false })
  const dev = devServer()
  const session = "ses_wake_proxy"
  try {
    const { copy, root, workspace } = await proxyScript(f)
    const url = `http://127.0.0.1:${dev.port}`
    const wake = (dir: string) =>
      run(f, ["up", "--session", session, dir], {}, copy)
    const dead = (target: string, spa: string) =>
      writeFileSync(
        join(f.regdir, session),
        [f.serverPort, root, f.pid, "dir", "", "", "", target, spa, ""].join(
          "\n",
        ),
      )
    dead("https://example.com", "1")
    expect((await wake(root)).stderr).toContain("invalid saved proxy")
    const restart = await run(f, ["restart", "--session", session], {}, copy)
    expect(restart.stderr).toContain("invalid saved proxy")
    dead(url, "1")
    expect((await wake(root)).code).toBe(0)
    const reg = registration(f, session)
    expect(reg).toMatchObject({ proxy: url, spa: "1" })
    const base = `http://127.0.0.1:${reg.port}`
    expect(await (await fetch(base)).text()).toBe("dev home")
    expect(await (await fetch(`${base}/account/settings`)).text()).toContain(
      "shell",
    )
    // A live preview can still be deliberately switched back to static.
    expect((await wake(root)).code).toBe(0)
    expect(registration(f, session)).toMatchObject({ proxy: "", spa: "" })
    await run(f, ["down", "--session", session], {}, copy)
    dead("", "1")
    expect((await wake(root)).code).toBe(0)
    expect(registration(f, session)).toMatchObject({ proxy: "", spa: "1" })
    await run(f, ["down", "--session", session], {}, copy)
    dead(url, "1")
    expect((await wake(workspace)).code).toBe(0)
    expect(registration(f, session)).toMatchObject({ proxy: "", spa: "" })
  } finally {
    takeMarked([session])
    cleanup(f)
  }
}, 60_000)

test("proxy startup and reuse are independent of a slow backend render", async () => {
  const f = await fixture({ listen: false, alive: false })
  let requests = 0
  const dev = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      requests++
      await Bun.sleep(650)
      return new Response("rendered")
    },
  })
  servers.push(dev)
  const session = "ses_slow_proxy"
  try {
    const { copy, root } = await proxyScript(f)
    const args = [
      "up",
      "--session",
      session,
      root,
      "--proxy",
      `http://127.0.0.1:${dev.port}`,
    ]
    expect((await run(f, args, {}, copy)).code).toBe(0)
    const reg = registration(f, session)
    expect((await run(f, args, {}, copy)).code).toBe(0)
    expect(registration(f, session).pid).toBe(reg.pid)
    expect(requests).toBe(0)
    expect(await (await fetch(`http://127.0.0.1:${reg.port}/`)).text()).toBe(
      "rendered",
    )
  } finally {
    takeMarked([session])
    cleanup(f)
  }
}, 60_000)

test("up --proxy starts when the dev server is not up yet, says so, and answers 502 as its own", async () => {
  const f = await fixture({ listen: false, alive: false })
  const dead = devServer()
  const port = dead.port ?? 0
  await dead.stop(true)
  try {
    const { copy, root } = await proxyScript(f)
    const url = `http://127.0.0.1:${port}`
    const result = await run(
      f,
      ["up", "--session", "ses_px2", root, "--proxy", url],
      {},
      copy,
    )
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("![preview](open-bot://preview)")
    expect(result.stderr).toContain(`nothing answers on ${url} yet`)
    expect(result.stderr).toContain("ob-process start -- bun run dev")
    const reg = registration(f, "ses_px2")
    const res = await fetch(`http://127.0.0.1:${reg.port}/`)
    expect(res.status).toBe(502)
    // The control plane's stamp is the control plane's alone.
    expect(res.headers.get("x-open-bot-frame")).toBeNull()
    expect(((await res.json()) as { code: string }).code).toBe(
      "proxy_upstream_unreachable",
    )
    // Once the dev server is there the same preview relays it.
    devServer(port)
    expect(await (await fetch(`http://127.0.0.1:${reg.port}/`)).text()).toBe(
      "dev home",
    )
  } finally {
    takeMarked(["ses_px2"])
    cleanup(f)
  }
}, 60_000)

test("relay verifies a proxy's own 502 — and still never a control-plane one", async () => {
  // The preview answers 502 for a dev server that is not up; the relay
  // returns that same answer without the control plane's stamp.
  const body = JSON.stringify({
    error: "preview proxy upstream unreachable",
    code: "proxy_upstream_unreachable",
  })
  const f = await fixture({
    listen: true,
    alive: true,
    fetch: () => new Response(body, { status: 502 }),
  })
  try {
    proxyRegistry(f, "http://127.0.0.1:1", "")
    const result = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "502",
      FAKE_FRAME_BODY: body,
    })
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      ok: true,
      relay: { status: 502 },
      local: { proxy: { url: "http://127.0.0.1:1" } },
    })
    // The same status carrying the stamp is the control plane's.
    const stamped = await run(f, ["relay", "--session", "ses_1"], {
      FAKE_MINT_BODY: MINT_BODY,
      FAKE_FRAME_STATUS: "502",
      FAKE_FRAME_HEADERS: CONTROL,
      FAKE_FRAME_BODY: JSON.stringify({
        error: "preview upstream unreachable",
        code: "preview_upstream_unreachable",
      }),
    })
    expect(stamped.code).toBe(1)
    expect(JSON.parse(stamped.stdout.trim()).ok).toBe(false)
  } finally {
    cleanup(f)
  }
})
