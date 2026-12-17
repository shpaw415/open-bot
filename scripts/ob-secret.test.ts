import { expect, test } from "bun:test"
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

const script = join(import.meta.dir, "ob-secret.sh")

// Capture each invocation and emulate the status suffix only for --write-out.
function fakeCurl(home: string, status = 201) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
 printf '%s\\n' "$@" > "$CURL_ARGS"
 echo call >> "$HOME/calls"
 prev=""
 for arg in "$@"; do
   if [ "$prev" = "--data" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
   prev="$arg"
 done
 case " $* " in
   *' --write-out '*)
     [ ${status} != 0 ] || exit 28
     if [ ${status} = 200 ]; then echo '{"status":200,"data":{"item":{"count":2}}}'
     else echo '{"error":"refused"}'; fi
     printf '%s' '${status}' ;;
   *) echo '{"id":"sr_x"}' ;;
 esac
 exit 0
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

async function run(home: string, args: string[]) {
  const proc = Bun.spawn(["bash", script, ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      OPEN_BOT_LLM_TOKEN: "test",
      OPEN_BOT_CONTROL_URL: "http://control.test",
      PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`,
      CURL_ARGS: join(home, "curl.args"),
      CURL_BODY: join(home, "curl.body"),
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

function body(home: string) {
  return JSON.parse(readFileSync(join(home, "curl.body"), "utf8")) as Record<
    string,
    unknown
  >
}

test("list aliases vault while list SESSION still lists requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    for (const args of [["list"], ["vault"], ["list", "ses_a"]]) {
      expect((await run(home, args)).code).toBe(0)
      const route = args.length === 1 ? "vault" : "requests?sessionId=ses_a"
      expect(readFileSync(join(home, "curl.args"), "utf8")).toContain(
        `http://control.test/api/secrets/${route}\n`,
      )
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("fetch posts public arguments without a session and returns the envelope", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home, 200)
  try {
    const source = "api/inventory/READ_KEY"
    const endpoint = "GET https://example.org/items"
    const query = ["sku=A B&=", "count=2"]
    const result = await run(home, [
      "fetch", source, "--endpoint", endpoint, ...query.flatMap(q => ["--query", q]),
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ status: 200, data: { item: { count: 2 } } })
    expect(body(home)).toEqual({ source, endpoint, query })
    const args = readFileSync(join(home, "curl.args"), "utf8").split("\n")
    expect(args).toContain("Authorization: Bearer test")
    expect(args).toContain("http://control.test/api/secrets/fetch")
    expect(Number(args[args.indexOf("--max-time") + 1])).toBeGreaterThan(17)
    expect(args).not.toContain("--retry")
    const alias = "quick-tool/inventory/READ_KEY"
    const json = '{"count":2, "active":false}'
    expect((await run(home, ["fetch", alias, "--json", json])).code).toBe(0)
    expect(body(home)).toEqual({ source: alias, json })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("fetch never replays a redirect, refusal, failure or timeout", async () => {
  for (const status of [307, 403, 503, 0]) {
    const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
    fakeCurl(home, status)
    try {
      const source = "api/inventory/READ_KEY"
      const result = await run(home, ["fetch", source])
      expect(result.code).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain(status ? `HTTP ${status}` : "do not replay")
      expect(body(home)).toEqual({ source })
      expect(readFileSync(join(home, "calls"), "utf8")).toBe("call\n")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test("fetch refuses ambiguous arguments before dispatch", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const endpoint = "GET https://example.org/items"
    for (const flags of [
      ["--endpoint", endpoint, "--endpoint", endpoint],
      ["--json", "{}", "--query", "a=b"],
      ["--query", "a=b", "--json", "{}"],
      ["--json", "{}", "--json", "{}"],
      ["--query", "missing"],
      ["--session", "ses_a"],
    ]) {
      expect((await run(home, ["fetch", "api/inventory/READ_KEY", ...flags])).code).toBe(2)
    }
    expect(readdirSync(home)).not.toContain("calls")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const REQUEST = [
  "request",
  "--session",
  "ses_a",
  "--operation",
  "plugin.store",
  "--target",
  "plugin/weather-pro",
]

test("plugin.store builds the vault-slug request with optional metadata", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const result = await run(home, [...REQUEST, "--source", "weather-key"])
    expect(result.code).toBe(0)
    const sent = body(home)
    expect(sent).toMatchObject({
      sessionId: "ses_a",
      operation: "plugin.store",
      target: "plugin/weather-pro",
      source: "weather-key",
    })
    expect("account" in sent).toBe(false)
    expect("baseUrl" in sent).toBe(false)
    expect("destination" in sent).toBe(false)
    const withMeta = await run(home, [
      ...REQUEST,
      "--source",
      "weather-key",
      "--account",
      "acct_1",
      "--base-url",
      "https://weather.example.org",
    ])
    expect(withMeta.code).toBe(0)
    expect(body(home)).toMatchObject({
      account: "acct_1",
      baseUrl: "https://weather.example.org",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("plugin.store builds the config-key request without metadata flags", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const result = await run(home, [...REQUEST, "--source", "config/apiKey"])
    expect(result.code).toBe(0)
    expect(body(home)).toMatchObject({
      source: "config/apiKey",
      target: "plugin/weather-pro",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("plugin.store usage errors never reach the control plane", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  const bad: string[][] = [
    [...REQUEST, "--source", ""],
    [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "plugin.store",
      "--target",
      "Weather_Pro",
      "--source",
      "k",
    ],
    [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "plugin.store",
      "--target",
      "weather-pro",
      "--source",
      "k",
    ],
    [...REQUEST, "--source", "config/apiKey", "--account", "acct_1"],
    [
      ...REQUEST,
      "--source",
      "config/apiKey",
      "--base-url",
      "https://x.example.org",
    ],
    [...REQUEST, "--source", "k", "--json", "{}"],
    [...REQUEST, "--source", "k", "--destination", "https://api.example.org/x"],
    [...REQUEST, "--source", "k", "--query", "a=b"],
    [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "plugin.store",
      "--target",
      "plugin/weather-pro",
      "--account",
      "",
    ],
  ]
  try {
    for (const args of bad) {
      const result = await run(home, args)
      expect(result.code).toBe(2)
    }
    // No fake-curl invocation across every usage refusal.
    expect(readdirSync(join(home)).includes("curl.args")).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the protected-vault request body is unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-"))
  fakeCurl(home)
  try {
    const result = await run(home, [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "vault.store",
      "--target",
      "protected/github",
      "--destination",
      "https://api.example.org/items",
      "--method",
      "GET",
      "--expires-in",
      "3600",
    ])
    expect(result.code).toBe(0)
    const sent = body(home)
    expect(sent).toMatchObject({
      operation: "vault.store",
      target: "protected/github",
      destination: "https://api.example.org/items",
      method: "GET",
      expiresIn: 3600,
    })
    expect("account" in sent).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#380 capabilities prints supported flags and unknown flags surface refresh guidance", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-secret-caps-"))
  fakeCurl(home)
  try {
    const caps = await run(home, ["capabilities"])
    expect(caps.code, caps.stderr).toBe(0)
    const parsed = JSON.parse(caps.stdout) as {
      cli: string
      capabilities: string[]
      requestFlags: string[]
      commands: string[]
    }
    expect(parsed.cli).toBe("ob-secret")
    expect(parsed.capabilities).toContain("custom-slots")
    expect(parsed.requestFlags).toEqual(
      expect.arrayContaining(["--destination", "--method", "--expires-in"]),
    )
    expect(parsed.commands).toContain("capabilities")

    const badFlag = await run(home, [
      "request",
      "--session",
      "ses_a",
      "--operation",
      "vault.store",
      "--future-flag",
      "val",
    ])
    expect(badFlag.code).toBe(2)
    expect(badFlag.stderr).toContain("unknown flag")
    expect(badFlag.stderr).toContain("--destination")
    expect(badFlag.stderr).toContain("bun run images && bun run update")

    const badCmd = await run(home, ["unknown-subcmd"])
    expect(badCmd.code).toBe(2)
    expect(badCmd.stderr).toContain("unknown command")
    expect(badCmd.stderr).toContain("bun run images && bun run update")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
