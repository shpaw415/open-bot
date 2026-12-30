import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { desktopServices } from "../apps/control/src/nav/desktop-login-sites"

// Real-shell coverage for the ob-chrome wrapper (#302/#282/#293): the new
// argv shapes reach chrome.ts untouched, the exit code (0/1/2/3) propagates,
// and the usage names the new verbs. The wrapper is POSIX sh (dash).
const SRC = join(import.meta.dir, "..", "images/opencode/ob-chrome.sh")

type Sandbox = { tmp: string; script: string }

function sandbox(withScreen = true): Sandbox {
  const tmp = mkdtempSync(join(tmpdir(), "ob-chrome-"))
  const home = join(tmp, "home", ".open-bot")
  const nav = join(tmp, "opt", "nav")
  mkdirSync(join(home, "cdp"), { recursive: true })
  mkdirSync(join(home, "vnc"), { recursive: true })
  mkdirSync(nav, { recursive: true })
  if (withScreen) {
    writeFileSync(join(home, "vnc/s1"), "computer::5902")
    writeFileSync(join(home, "cdp/s1"), "9224")
  }
  // The payload is a stub that echoes what the wrapper handed it.
  writeFileSync(
    join(nav, "chrome.ts"),
    `const code = Number(process.env.CHROME_EXIT ?? 0)
console.log(JSON.stringify({ port: process.argv[2], session: process.argv[3], argv: process.argv.slice(4) }))
process.exit(code)
`,
  )
  const ensure = join(tmp, "screen-ensure.sh")
  writeFileSync(
    ensure,
    withScreen
      ? "exit 0\n"
      : 'if [ "$2" = existing ]; then echo existing-only >&2; exit 1; fi\necho ensure-ran >&2\nexit 3\n',
  )
  chmodSync(ensure, 0o755)
  const script = join(tmp, "ob-chrome")
  writeFileSync(
    script,
    readFileSync(SRC, "utf8")
      .replaceAll("/home/agent/.open-bot", home)
      .replaceAll("/opt/open-bot/nav/chrome.ts", join(nav, "chrome.ts"))
      .replaceAll(
        "/opt/open-bot/nav/desktop-login-cli.ts",
        join(import.meta.dir, "../apps/control/src/nav/desktop-login-cli.ts"),
      )
      .replaceAll(". /opt/open-bot/screen-guard.sh", ensure + ' s1 "$mode" || exit $?'),
  )
  chmodSync(script, 0o755)
  return { tmp, script }
}

async function run(box: Sandbox, args: string[], exit = "0") {
  const proc = Bun.spawn(["sh", box.script, ...args], {
    env: { ...process.env, CHROME_EXIT: exit },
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

test("ob-chrome.sh is valid POSIX sh under dash, sh and bash", () => {
  for (const shell of ["dash", "sh", "bash"]) {
    const proc = Bun.spawnSync([shell, "-n", SRC])
    expect(proc.exitCode, shell).toBe(0)
  }
})

test("login --list reads only local service names, aliases and destinations without a screen", async () => {
  const box = sandbox(false)
  try {
    const args = ["--session", "s1", "login", "--list"]
    const result = await run(box, args)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout.trim().split("\n")).toHaveLength(1)
    expect(JSON.parse(result.stdout)).toEqual({
      services: desktopServices.map(({ id, name, aliases = [], origin }) => ({
        id,
        name,
        aliases,
        origin,
      })),
    })
    for (const id of [
      "outlook",
      "outlook-work",
      "etsy",
      "aliexpress",
      "alibaba",
      "newegg",
      "newegg-ca",
      "github",
      "gitlab",
      "linkedin",
      "ebay",
      "ebay-ca",
      "wordpress",
      "discord",
      "steam",
      "steam-community",
      "steam-support",
      "openai",
      "openai-platform",
      "anthropic",
      "claude-console",
      "zai",
      "grok",
      "xai",
      "mistral",
      "mistral-console",
      "openrouter",
      "groq",
      "poe",
      "perplexity",
      "deepseek",
      "deepseek-platform",
      "kimi",
      "minimax",
    ]) {
      expect(result.stdout).toContain(`"id":"${id}"`)
    }
    expect(result.stdout).toContain('"aliabba"')
    expect((await run(box, [...args, "extra"])).code).toBe(1)
  } finally {
    rmSync(box.tmp, { recursive: true, force: true })
  }
})

test("a pending connection blocks Chrome commands until Open-Bot resumes the task", async () => {
  for (const withScreen of [false, true]) {
    const box = sandbox(withScreen)
    try {
      const marker = join(box.tmp, "home/.open-bot/vnc/s1.login")
      const args = ["--session", "s1", "url"]
      writeFileSync(marker, "")
      const result = await run(box, args)
      expect(result.code).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("Wait for Open-Bot to resume the task")
      expect(result.stderr).not.toContain("until they say")
      expect(result.stderr).not.toContain("ensure-ran")
      rmSync(marker)

      const hold = join(box.tmp, "home/.open-bot/vnc/s1.hold")
      writeFileSync(hold, "")
      const held = await run(box, args)
      expect(held.code).toBe(1)
      expect(held.stderr).toContain("The user has this screen")
      expect(held.stderr).not.toContain("resume the task")
      rmSync(hold)
      expect((await run(box, args)).code).toBe(withScreen ? 0 : 3)
    } finally {
      rmSync(box.tmp, { recursive: true, force: true })
    }
  }
})

test("the wrapper passes the dialog, tab-close and console argv through untouched", async () => {
  const box = sandbox()
  try {
    const cases: string[][] = [
      ["--session", "s1", "dialog", "stay"],
      ["--session", "s1", "dialog", "leave", "--text", "an answer"],
      ["--session", "s1", "tab", "close", "--last"],
      ["--session", "s1", "tab", "close", "2", "--last"],
      ["--session", "s1", "closetab", "--last"],
      ["--session", "s1", "console"],
      [
        "--session",
        "s1",
        "console",
        "--all",
        "--origin",
        "http://127.0.0.1:33753",
      ],
      ["--session", "s1", "console", "--since", "+5m", "--level", "error"],
      ["--session", "s1", "tab", "new", "data:text/html,<title>t</title>"],
    ]
    for (const args of cases) {
      const result = await run(box, args)
      expect(result.stderr, args.join(" ")).toBe("")
      expect(JSON.parse(result.stdout), args.join(" ")).toEqual({
        port: "9224",
        session: "s1",
        argv: args.slice(2),
      })
      expect(result.code).toBe(0)
    }
  } finally {
    rmSync(box.tmp, { recursive: true, force: true })
  }
})

test("exit codes 0/1/2/3 propagate so refusals, unverified answers and waits stay distinguishable", async () => {
  const box = sandbox()
  try {
    for (const code of ["0", "1", "2", "3"]) {
      const result = await run(
        box,
        ["--session", "s1", "dialog", "leave"],
        code,
      )
      expect(result.code, code).toBe(Number(code))
      expect(JSON.parse(result.stdout).argv).toEqual(["dialog", "leave"])
    }
  } finally {
    rmSync(box.tmp, { recursive: true, force: true })
  }
})

test("a provisioning screen surfaces as exit 3 and usage names the new verbs", async () => {
  const missing = sandbox(false)
  try {
    const result = await run(missing, ["--session", "s1", "dialog", "stay"])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain("ensure-ran")
    expect(result.stdout).toBe("")
  } finally {
    rmSync(missing.tmp, { recursive: true, force: true })
  }
  const usage = await run({ tmp: "", script: SRC }, [])
  expect(usage.code).toBe(1)
  expect(usage.stdout).toBe("")
  for (const fragment of [
    "dialog stay|leave [--text TEXT]",
    "close [N] [--last]",
    "--since ISO|+5m] [--origin URL]",
    "login SERVICE",
    "login --list",
    "Google Account only, never third-party OAuth",
    "Connect to [site]",
    "owner submits each step",
    "connection modal",
    "Never give browser instructions",
    "resumes the task automatically",
    "login HTTPS_LOGIN_URL",
  ])
    expect(usage.stderr).toContain(fragment)
  expect(usage.stderr).not.toMatch(/returns? control|desktop VNC/)
})

test("screenless inspection and cleanup never request allocation", async () => {
  const box = sandbox(false)
  try {
    for (const command of [
      "tabs",
      "tab",
      "tab list",
      "tab ls",
      "tab close",
      "tab rm",
      "tab remove",
      "closetab",
      "viewport",
      "viewport status",
      "viewport off",
    ]) {
      const r = await run(box, ["--session", "s1", ...command.split(" ")])
      expect(r.code, command).toBe(1)
      expect(r.stderr.trim(), command).toBe("existing-only")
    }
    const devices = await run(box, ["--session", "s1", "viewport", "list"])
    expect(devices.code).toBe(0)
    expect(devices.stderr).toBe("")
  } finally {
    rmSync(box.tmp, { recursive: true, force: true })
  }
})
