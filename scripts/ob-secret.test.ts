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

/**
 * The fake captures curl's argv and --data body, then prints a 201 status so
 * --fail-with-body passes; ob-secret itself never adds a --write-out line.
 */
function fakeCurl(home: string, status = 201) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
 printf '%s\\n' "$@" > "$CURL_ARGS"
 prev=""
 for arg in "$@"; do
   if [ "$prev" = "--data" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
   prev="$arg"
 done
 echo '{"id":"sr_x"}'
 exit 0
`,
  )
  writeFileSync(join(bin, "status"), String(status))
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
