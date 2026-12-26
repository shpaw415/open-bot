import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { desktopServices } from "../apps/control/src/nav/desktop-login-sites"

const script = join(import.meta.dir, "ob-ask.sh")

/**
 * A fake for a CLI test prints what curl prints (#317): the body, then the
 * status line `--write-out` adds. A fake that printed the body alone kept a
 * status-matching bug green across sixteen tests.
 */
function fakeCurl(
  home: string,
  reply: { status?: number; body?: string; exit?: number },
) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(home, "reply"), reply.body ?? "")
  const answer =
    reply.exit !== undefined
      ? `exit ${reply.exit}`
      : `cat "$REPLY"; printf '\\n%s\\n' '${reply.status}'`
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
 printf '%s\\n' "$@" > "$CURL_ARGS"
 prev=""
 for arg in "$@"; do
   if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
   prev="$arg"
 done
 ${answer}
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

async function run(
  home: string,
  args: string[],
  extra: Record<string, string> = {},
  entry = script,
) {
  const proc = Bun.spawn(["sh", entry, ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      OPEN_BOT_LLM_TOKEN: "test",
      PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`,
      CURL_ARGS: join(home, "curl.args"),
      CURL_BODY: join(home, "curl.body"),
      REPLY: join(home, "reply"),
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
  return { code, stdout, stderr }
}

test("ob-chrome login sends each shortcut as a website v2 root request and preserves other paths", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-login-"))
  try {
    fakeCurl(home, { status: 201, body: '{"waiting":true}' })
    const ask = join(home, "bin", "ob-ask")
    await Bun.write(ask, Bun.file(script))
    chmodSync(ask, 0o755)
    const chrome = join(import.meta.dir, "../images/opencode/ob-chrome.sh")
    const login = (...args: string[]) =>
      run(home, ["--session", "ses_a", "login", ...args], {}, chrome)
    const body = Bun.file(join(home, "curl.body"))
    for (const args of [
      ["facebook", "extra"],
      ["--list", "extra"],
      ["discover", "--list"],
      ["discover", "outlook"],
      ["outlook", "--path", "/mail"],
      ["etsy", "--origin", "https://example.org"],
      ["newegg-ca/"],
      ["ebay-ca#fragment"],
      ["sub.aliexpress.com"],
      ["aliabba?next=example"],
      ["alibaba.com.example.org"],
      ["https://www.amazon.com/login?token=private-test"],
      ["https://github.com/login#fragment"],
      ["https://github.com/oauth/authorize"],
      ["https://outlook.office.com/mail/1/"],
      ["https://login.microsoftonline.com/common/login"],
      ["https://test.github.com/login"],
      ["https://steamcommunity.com/openid/login"],
      ["https://steamcommunity.com/login/home/?goto=openid"],
      ["https://store.steampowered.com/login/?redir=external"],
      ["https://login.steampowered.com/"],
      ["https://auth.openai.com/log-in"],
      ["https://chatgpt.com/auth/login?next=https://example.test"],
      ["https://platform.openai.com/api-keys"],
      ["https://console.anthropic.com/settings/keys"],
      ["https://api.z.ai/"],
      ["https://accounts.x.ai/sign-in"],
      ["https://v2.auth.mistral.ai/login"],
      ["https://partner.steampowered.com/"],
      ["https://help.steampowered.com/en/wizard/HelpWithLogin"],
      ["https://owner:private-test@example.org/login"],
      ["https://example.org/login?token=private-test"],
      ["https://example.org/a/../login"],
      ["https://example.org:443/login"],
      ["amazon-ca/login"],
      ["google?redirect=example"],
      ["google:https://example.org"],
      ["discover", "google"],
      ["unknown"],
    ]) {
      const refused = await login(...args)
      expect(refused.code, args.join(" ")).toBe(1)
      expect(refused.stdout + refused.stderr).not.toContain("private-test")
      expect(await body.exists()).toBe(false)
    }
    const shortcuts = desktopServices.flatMap(
      ({ id, name, aliases = [], origin }) =>
        [id, name, ...aliases].map((target) => [target, origin, "/"]),
    )
    for (const [target, origin, path] of [
      ...shortcuts,
      ["Google", "https://accounts.google.com", "/"],
      ["https://openai.com/", "https://chatgpt.com", "/"],
      ["https://anthropic.com/", "https://claude.ai", "/"],
      ["https://z.ai/", "https://chat.z.ai", "/"],
      ["amazon-us", "https://www.amazon.com", "/"],
      ["Amazon Canada", "https://www.amazon.ca", "/"],
      ["Outlook", "https://outlook.live.com", "/"],
      ["Outlook Work", "https://outlook.office.com", "/"],
      ["AliExpress", "https://www.aliexpress.com", "/"],
      ["Aliabba", "https://login.alibaba.com", "/"],
      ["  Newegg   Canada ", "https://secure.newegg.ca", "/"],
      ["eBay-US", "https://signin.ebay.com", "/"],
      ["https://ebay.ca/signin", "https://signin.ebay.ca", "/"],
      ["https://steampowered.com/", "https://store.steampowered.com", "/"],
      [
        "https://steamcommunity.com/login/home/",
        "https://steamcommunity.com",
        "/",
      ],
      [
        "https://help.steampowered.com/fr/login/",
        "https://help.steampowered.com",
        "/",
      ],
      ["Steam Workshop", "https://steamcommunity.com", "/"],
      ["https://facebook.com/login/", "https://www.facebook.com", "/"],
      ["https://example.org/login", "https://example.org", "/login"],
    ]) {
      const result = await login(target)
      expect(result.code, `${target} ${result.stderr}`).toBe(0)
      const receipt = JSON.parse(result.stdout)
      expect(receipt.waiting).toBe(true)
      expect(receipt.operation).toMatch(/^[0-9a-f-]{36}$/)
      expect(await body.json()).toEqual({
        kind: "website",
        version: 2,
        session: "ses_a",
        mode: "auto",
        operation: receipt.operation,
        origin,
        path,
      })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 20000)

const ASK = [
  "confirm",
  "--session",
  "ses_a",
  "--title",
  "Publish",
  "--message",
  "Publish the report?",
]

test("a choice is filed once, its options verbatim, and the receipt is the answer", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-ask-"))
  try {
    fakeCurl(home, {
      status: 201,
      body: '{"waiting":true,"question":"q1","thread":"ses_a","next":"end your turn"}',
    })
    const filed = await run(home, [
      "choice",
      "--session",
      "ses_a",
      "--title",
      "Which supplier?",
      "--message",
      "Who should I contact?",
      "--context",
      'He said "the cheap one"',
      "--option",
      'A "quoted" — $42',
      "--option",
      "line one\nline two",
      "--recommended",
      "2",
    ])
    expect(filed.code).toBe(0)
    expect(JSON.parse(filed.stdout)).toEqual({
      waiting: true,
      question: "q1",
      thread: "ses_a",
      next: "end your turn",
    })
    // One argument per line, as curl received them: bounded, and never
    // retried — one call is the whole request.
    const args = await Bun.file(join(home, "curl.args")).text()
    expect(args.split("\n")).toEqual([
      "-sS",
      "--connect-timeout",
      "5",
      "--max-time",
      "35",
      "-X",
      "POST",
      "-H",
      "Authorization: Bearer test",
      "-H",
      "content-type: application/json",
      "-d",
      expect.any(String),
      "--write-out",
      "\\n%{http_code}",
      "http://open-bot:8787/api/ask",
      "",
    ])
    expect(JSON.parse(await Bun.file(join(home, "curl.body")).text())).toEqual({
      session: "ses_a",
      kind: "decision",
      title: "Which supplier?",
      question: "Who should I contact?",
      context: 'He said "the cheap one"',
      options: ['A "quoted" — $42', "line one\nline two"],
      recommended: 2,
      ttl: null,
      screen: false,
    })
    // The other two kinds carry no options.
    for (const [kind, expected] of [
      ["question", "information"],
      ["confirm", "approval"],
    ] as const) {
      expect((await run(home, [kind, ...ASK.slice(1)])).code).toBe(0)
      expect(
        JSON.parse(await Bun.file(join(home, "curl.body")).text()),
      ).toMatchObject({ kind: expected, options: [], recommended: null })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("only a 2xx files the request; every other status is a refusal naming the server's reason", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-ask-"))
  try {
    for (const status of [200, 201, 202, 204]) {
      fakeCurl(home, {
        status,
        body: '{"waiting":true,"question":"q","next":"n"}',
      })
      const ok = await run(home, ASK)
      expect(ok.code).toBe(0)
      expect(ok.stderr).toBe("")
    }
    for (const status of [301, 400, 401, 403, 404, 409, 429, 500, 502, 503]) {
      fakeCurl(home, {
        status,
        body: `{"error":"reason ${status}","code":"x"}`,
      })
      const refused = await run(home, ASK)
      expect(refused.code).toBe(1)
      expect(refused.stdout).toBe("")
      expect(refused.stderr).toContain(`reason ${status}`)
    }
    // A page from a proxy is named by its status, never echoed.
    fakeCurl(home, { status: 502, body: "<html>bad gateway</html>" })
    const page = await run(home, ASK)
    expect(page.code).toBe(1)
    expect(page.stderr).toContain("refused the request (HTTP 502)")
    expect(page.stderr).not.toContain("<html>")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a lost transport answer is an unknown outcome (exit 3), not a failure and not retried", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-ask-"))
  try {
    fakeCurl(home, { exit: 28 })
    const timeout = await run(home, ASK)
    expect(timeout.code).toBe(3)
    expect(JSON.parse(timeout.stdout)).toMatchObject({
      code: "transport_unavailable",
      retryable: true,
    })
    expect(timeout.stdout).toContain("do NOT repeat it")
    expect(timeout.stderr).toContain("do not repeat the request")
    // A curl status that will not heal says so.
    fakeCurl(home, { exit: 2 })
    expect(JSON.parse((await run(home, ASK)).stdout).retryable).toBe(false)
    // curl printing no status line at all is the same unknown.
    fakeCurl(home, { status: 0 })
    expect((await run(home, ASK)).code).toBe(3)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("usage errors never reach the control plane, and the token never leaves the process", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-ask-"))
  try {
    fakeCurl(home, {
      status: 201,
      body: '{"waiting":true,"question":"q","next":"n"}',
    })
    const token = "sk-ob-ask-secret-0123456789"
    const bad = [
      [],
      ["decide", ...ASK.slice(1)],
      ["confirm", "--session", "ses_a", "--title", "Publish"],
      ["confirm", ...ASK.slice(1), "--recommended", "second"],
      ["confirm", ...ASK.slice(1), "--option"],
      ["confirm", ...ASK.slice(1), "--whenever", "soon"],
      ["confirm", ...ASK.slice(1), "--ttl", "soon"],
      ["confirm", ...ASK.slice(1), "--ttl"],
    ]
    for (const args of bad) {
      const usage = await run(home, args, { OPEN_BOT_LLM_TOKEN: token })
      expect(usage.code).toBe(2)
      expect(usage.stderr).toContain("Usage:")
    }
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
    const filed = await run(home, ASK, { OPEN_BOT_LLM_TOKEN: token })
    expect(filed.code).toBe(0)
    const args = await Bun.file(join(home, "curl.args")).text()
    expect(args).toContain(`Authorization: Bearer ${token}`)
    for (const text of [filed.stdout, filed.stderr])
      expect(text).not.toContain(token)
    const help = await run(home, ["--help"])
    expect(help.code).toBe(0)
    expect(help.stderr).toContain("ob-chrome --session ID login SERVICE once")
    expect(help.stderr).toContain("ob-chrome --session ID login --list")
    expect(help.stderr).toContain("login status OPERATION_ID")
    expect(help.stderr).toContain("Connect to [site]")
    expect(help.stderr).toContain("connection modal")
    expect(help.stderr).toContain("resumes the task automatically")
    expect(help.stderr).not.toMatch(/returns?\s+control/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("attention asks for the user's hands on the screen, and --ttl is whole minutes", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-ask-"))
  try {
    fakeCurl(home, {
      status: 201,
      body: '{"waiting":true,"question":"q","thread":"ses_a","next":"n"}',
    })
    const attention = await run(home, [
      "attention",
      "--session",
      "ses_a",
      "--title",
      "Login required",
      "--message",
      "The supplier portal needs the account holder to sign in.",
      "--ttl",
      "30m",
    ])
    expect(attention.code).toBe(0)
    const body = async () =>
      JSON.parse(await Bun.file(join(home, "curl.body")).text())
    // A plain question that names the screen: it can approve nothing.
    expect(await body()).toEqual({
      session: "ses_a",
      kind: "information",
      title: "Login required",
      question: "The supplier portal needs the account holder to sign in.",
      context: "",
      options: [],
      recommended: null,
      ttl: 30,
      screen: true,
    })
    for (const [ttl, minutes] of [
      ["2h", 120],
      ["1d", 1440],
      ["45", 45],
    ] as const) {
      expect(
        (await run(home, ["question", ...ASK.slice(1), "--ttl", ttl])).code,
      ).toBe(0)
      expect(await body()).toMatchObject({ ttl: minutes, screen: false })
    }
    // Without --ttl the request keeps the control plane's default.
    expect((await run(home, ASK)).code).toBe(0)
    expect(await body()).toMatchObject({ ttl: null, screen: false })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("help-mode sends only session, title and en|fr lang and rejects extra flags", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-ask-"))
  try {
    fakeCurl(home, {
      status: 201,
      body: '{"waiting":true,"question":"q","thread":"ses_a","next":"n"}',
    })
    for (const lang of ["en", "fr"] as const) {
      const res = await run(home, [
        "help-mode",
        "--session",
        "ses_a",
        "--title",
        "Schedule a weekly reminder",
        "--lang",
        lang,
      ])
      expect(res.code).toBe(0)
      expect(
        JSON.parse(await Bun.file(join(home, "curl.body")).text()),
      ).toEqual({
        kind: "help-mode",
        session: "ses_a",
        title: "Schedule a weekly reminder",
        lang,
      })
    }
    const invalid = [
      ["help-mode", "--session", "ses_a", "--title", "Task"],
      ["help-mode", "--session", "ses_a", "--title", "Task", "--lang", "de"],
      ["help-mode", "--session", "ses_a", "--lang", "en"],
      [
        "help-mode",
        "--session",
        "ses_a",
        "--title",
        "Task",
        "--lang",
        "en",
        "--option",
        "A",
      ],
      [
        "help-mode",
        "--session",
        "ses_a",
        "--title",
        "Task",
        "--lang",
        "en",
        "--message",
        "",
      ],
      [
        "help-mode",
        "--session",
        "ses_a",
        "--title",
        "Task",
        "--lang",
        "en",
        "--ttl",
        "30m",
      ],
      [
        "choice",
        "--session",
        "ses_a",
        "--title",
        "T",
        "--message",
        "M",
        "--lang",
        "en",
      ],
    ]
    for (const args of invalid) {
      const res = await run(home, args)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("Usage:")
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("website operations recover a lost receipt by ID without another submission", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-ask-"))
  const base = ["website", "--session", "ses_a"]
  try {
    for (const reply of [
      { exit: 28 },
      { status: 502, body: "private gateway error" },
      { status: 200, body: "partial reply" },
    ]) {
      fakeCurl(home, reply)
      const lost = await run(home, [
        ...base,
        "--origin",
        "https://shop.example.org",
      ])
      expect(lost.code).toBe(3)
      expect(lost.stdout + lost.stderr).not.toMatch(
        /gateway error|partial reply/,
      )
      const sent = await Bun.file(join(home, "curl.body")).json()
      expect(sent).toMatchObject({ kind: "website", mode: "auto", version: 2 })
      expect(JSON.parse(lost.stdout)).toMatchObject({
        state: "unknown",
        operation: sent.operation,
      })
      fakeCurl(home, { status: 200, body: '{"waiting":true,"question":"q1"}' })
      const recovered = await run(home, [
        ...base,
        "--mode",
        "status",
        "--operation",
        sent.operation,
      ])
      expect(JSON.parse(recovered.stdout).question).toBe("q1")
      expect(await Bun.file(join(home, "curl.body")).json()).toEqual({
        kind: "website",
        version: 2,
        session: "ses_a",
        mode: "status",
        operation: sent.operation,
      })
    }
    const id = crypto.randomUUID()
    expect(
      (
        await run(home, [
          ...base,
          "--mode",
          "request",
          "--discovery",
          id,
          "--revision",
          id,
          "--identifier",
          id,
          "--password",
          "not-a-handle",
          "--submit",
          id,
        ])
      ).code,
    ).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
