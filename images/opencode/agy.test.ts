import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The desktop's `agy` launcher (images/opencode/agy.sh): every invocation
// runs the real CLI with file token storage, `agy login` is the CLI's own
// remote-friendly sign-in, and `agy logout` its native sign-out.
const launcher = join(import.meta.dir, "agy.sh")
const logoutHelper = join(
  import.meta.dir,
  "../../apps/control/src/cli-bridge/antigravity.ts",
)
const stubAgent = join(
  import.meta.dir,
  "../../apps/control/src/cli-bridge/agy-stub.ts",
)

let root: string
let home: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ob-agy-"))
  home = join(root, "home")
  mkdirSync(home, { recursive: true })
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const tokenDir = () => join(home, ".gemini", "antigravity-cli")
const token = () => join(tokenDir(), "antigravity-oauth-token")

function stub(name: string, script: string) {
  const path = join(root, name)
  writeFileSync(path, script)
  chmodSync(path, 0o755)
  return path
}

function signIn(content = "token") {
  mkdirSync(tokenDir(), { recursive: true })
  writeFileSync(token(), content)
}

// A stand-in for the real CLI: reports how it was invoked, and plays
// `acp --login` — it prints a link, reads the code, and stores the
// sign-in only for the right one.
function fakeCli(
  opts: { code?: string; stores?: boolean; status?: number } = {},
) {
  const code = opts.code ?? "the-code"
  return stub(
    "agy-real",
    `#!/bin/sh
if [ "$1" = "acp" ] && [ "$2" = "--login" ]; then
  echo "Open this link in a browser to log in with Google:"
  echo "  https://accounts.google.com/o/oauth2/auth?state=s"
  read -r answer
  [ "$answer" = "${code}" ] || exit 1
  ${opts.stores === false ? "" : `mkdir -p '${tokenDir()}' && echo token > '${token()}'`}
  exit ${opts.status ?? 0}
fi
printf '%s\\n' "argv:$*" "storage:$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" "acpstorage:$AGY_ACP_FORCE_FILE_STORAGE" "update:$AGY_CLI_DISABLE_AUTO_UPDATE" "ssh:$SSH_CONNECTION" "home:$HOME"
`,
  )
}

async function run(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["sh", launcher, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

// The launcher runs the models refresh with bun, as it does the bridge's
// apply-config.ts in the image.
function refreshStub(target: string) {
  return stub(
    "refresh.js",
    `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(target)}, "refreshed\\n")
`,
  )
}

test("every other invocation reaches the real CLI with file token storage", async () => {
  const out = await run(["models"], { AGY_REAL_BIN: fakeCli() })
  expect(out.code).toBe(0)
  expect(out.stdout).toBe(
    `argv:models\nstorage:true\nacpstorage:1\nupdate:true\nssh:127.0.0.1 0 127.0.0.1 0\nhome:${home}\n`,
  )
})

test("the bridge's `acp` invocation passes through the same way", async () => {
  const out = await run(["acp", "--dangerously-skip-permissions"], {
    AGY_REAL_BIN: fakeCli(),
  })
  expect(out.code).toBe(0)
  expect(out.stdout).toContain("argv:acp --dangerously-skip-permissions")
})

test("a desktop whose download failed reports the CLI missing", async () => {
  const out = await run(["models"], { AGY_REAL_BIN: join(root, "nope") })
  expect(out.code).toBe(1)
  expect(out.stderr).toContain("not installed in this desktop")
})

test("logout is the agent's own sign-out, and falls back to the file", async () => {
  const out = await run(["logout"])
  expect(out.code).toBe(0)
  expect(out.stdout).toContain("was not signed in")

  // The real CLI's ACP server clears what it stored; the token file is
  // removed with it, whatever it left behind.
  signIn()
  writeFileSync(`${token()}.slot-b`, "token")
  const calls = join(root, "calls")
  const native = stub(
    "helper.js",
    `import { appendFileSync } from "node:fs"
appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n")
`,
  )
  const done = await run(["logout"], {
    AGY_REAL_BIN: fakeCli(),
    AGY_LOGOUT_HELPER: native,
  })
  expect(done.code).toBe(0)
  expect(done.stdout).toContain("Signed out of Antigravity")
  expect(readFileSync(calls, "utf8")).toBe("logout\n")
  expect(existsSync(token())).toBe(false)
  expect(existsSync(`${token()}.slot-b`)).toBe(false)

  // An agent version with no native sign-out (the helper's exit 3), or
  // no CLI at all: the sign-in file goes instead.
  signIn()
  const fallback = await run(["logout"], {
    AGY_REAL_BIN: fakeCli(),
    AGY_LOGOUT_HELPER: stub("helper3.js", "process.exit(3)\n"),
  })
  expect(fallback.code).toBe(0)
  expect(fallback.stdout).toContain("Signed out of Antigravity")
  expect(existsSync(token())).toBe(false)
  signIn()
  await run(["logout"], { AGY_REAL_BIN: join(root, "nope") })
  expect(existsSync(token())).toBe(false)
})

test("the native sign-out talks to the real CLI over the Agent Client Protocol", async () => {
  // antigravity.ts logout drives `agy acp`: initialize, then logout.
  const log = join(root, "protocol.jsonl")
  const wrapper = stub("agy", `#!/bin/sh\nexec bun '${stubAgent}' "$@"\n`)
  const proc = Bun.spawn(["bun", logoutHelper, "logout"], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      OPEN_BOT_AGY_BIN: wrapper,
      OPEN_BOT_WORKSPACE: root,
      STUB_LOG: log,
    },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  })
  const [, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(code).toBe(0)
  expect(stderr).toBe("")
  expect(
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { method: string }).method),
  ).toEqual(["initialize", "logout"])
})

test("login refuses a terminal-less caller instead of hanging", async () => {
  const out = await run(["login"], { AGY_REAL_BIN: fakeCli() })
  expect(out.code).toBe(1)
  expect(out.stderr).toContain("needs the Providers page terminal")
})

test("login on a signed-in desktop succeeds without starting the CLI", async () => {
  signIn()
  const marker = join(root, "started")
  const out = await run(["login"], {
    AGY_REAL_BIN: stub("ui", `#!/bin/sh\ntouch "${marker}"\n`),
  })
  expect(out.code).toBe(0)
  expect(out.stdout).toContain("already signed in")
  expect(existsSync(marker)).toBe(false)
})

// The launcher in a pseudo-terminal, the way the Providers page runs it
// (`docker exec -it … agy login`): the code is typed after the link.
async function loginInPty(
  env: Record<string, string>,
  typed: string | null,
  afterMs = 1200,
) {
  let output = ""
  const proc = Bun.spawn(["sh", launcher, "login"], {
    cwd: root,
    terminal: {
      cols: 100,
      rows: 30,
      data(_terminal: unknown, data: Uint8Array) {
        output += new TextDecoder().decode(data, { stream: true })
      },
    },
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
  } as Parameters<typeof Bun.spawn>[1])
  const terminal = (proc as { terminal?: { write(data: Uint8Array): void } })
    .terminal
  await Bun.sleep(afterMs)
  if (typed !== null) terminal?.write(new TextEncoder().encode(`${typed}\r`))
  const code = await Promise.race([
    proc.exited,
    Bun.sleep(20_000).then(() => "stuck" as const),
  ])
  if (code === "stuck") {
    proc.kill()
    throw new Error("the launcher did not end")
  }
  return { code, output }
}

test("login is the CLI's own sign-in: link, code, done", async () => {
  const refresh = join(root, "refreshed")
  const out = await loginInPty(
    {
      AGY_REAL_BIN: fakeCli(),
      AGY_LOGIN_REFRESH: refreshStub(refresh),
    },
    "the-code",
  )
  expect(out.code).toBe(0)
  expect(out.output).toContain("Open this link in a browser to log in")
  expect(out.output).toContain(
    "https://accounts.google.com/o/oauth2/auth?state=s",
  )
  expect(out.output).toContain("Antigravity: signed in")
  expect(readFileSync(token(), "utf8").trim()).toBe("token")
  // The models refresh ran before the exit the control plane acts on.
  expect(readFileSync(refresh, "utf8")).toBe("refreshed\n")
})

test("a wrong code fails the sign-in, and a sign-out is idempotent", async () => {
  const refresh = join(root, "refreshed")
  const out = await loginInPty(
    {
      AGY_REAL_BIN: fakeCli({ code: "other" }),
      AGY_LOGIN_REFRESH: refreshStub(refresh),
    },
    "the-code",
  )
  expect(out.code).toBe(1)
  expect(out.output).toContain("sign-in was not completed")
  expect(existsSync(token())).toBe(false)
  expect(existsSync(refresh)).toBe(false)
})

test("a CLI that reports success without the sign-in file is not trusted", async () => {
  const out = await loginInPty(
    { AGY_REAL_BIN: fakeCli({ stores: false }) },
    "the-code",
  )
  expect(out.code).toBe(1)
  expect(out.output).toContain("where the desktop reads it")
})

test("the image installs the CLI behind the launcher and ships its modules", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")
  expect(dockerfile).toContain("--dir /opt/antigravity")
  expect(dockerfile).toContain("COPY images/opencode/agy.sh /usr/local/bin/agy")
  for (const path of [
    "/opt/open-bot/cli-bridge/antigravity.ts",
    "/usr/local/bin/agy",
  ])
    expect(dockerfile).toContain(path)
})
