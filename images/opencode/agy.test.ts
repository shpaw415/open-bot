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
// runs the real CLI with file token storage, and `login` / `logout` give
// the control plane the pair the other CLI providers have.
const launcher = join(import.meta.dir, "agy.sh")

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

function signIn() {
  mkdirSync(tokenDir(), { recursive: true })
  writeFileSync(token(), "token")
}

// A stand-in for the real CLI: reports how it was invoked.
const echoCli = () =>
  stub(
    "agy-real",
    `#!/bin/sh
printf '%s\\n' "argv:$*" "storage:$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" "update:$AGY_CLI_DISABLE_AUTO_UPDATE" "home:$HOME"
`,
  )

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

test("every other invocation reaches the real CLI with file token storage", async () => {
  const out = await run(["models"], { AGY_REAL_BIN: echoCli() })
  expect(out.code).toBe(0)
  expect(out.stdout).toBe(
    `argv:models\nstorage:true\nupdate:true\nhome:${home}\n`,
  )
})

test("a desktop whose download failed reports the CLI missing", async () => {
  const out = await run(["models"], { AGY_REAL_BIN: join(root, "nope") })
  expect(out.code).toBe(1)
  expect(out.stderr).toContain("not installed in this desktop")
})

test("logout removes the sign-in and is idempotent", async () => {
  const out = await run(["logout"])
  expect(out.code).toBe(0)
  expect(out.stdout).toContain("was not signed in")
  signIn()
  // The CLI may slot the token: every variant goes.
  writeFileSync(`${token()}.slot-b`, "token")
  const done = await run(["logout"])
  expect(done.code).toBe(0)
  expect(done.stdout).toContain("Signed out of Antigravity")
  expect(existsSync(token())).toBe(false)
  expect(existsSync(`${token()}.slot-b`)).toBe(false)
})

test("login refuses a terminal-less caller instead of hanging", async () => {
  const out = await run(["login"], { AGY_REAL_BIN: echoCli() })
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

const hasScript = Bun.spawnSync(["script", "--version"]).exitCode === 0

// Run the launcher inside a pseudo-terminal, the way the Providers page
// does (`docker exec -it … agy login`).
async function loginInPty(env: Record<string, string>) {
  const proc = Bun.spawn(
    ["script", "-qec", `sh '${launcher}' login`, "/dev/null"],
    {
      cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, output: `${stdout}${stderr}` }
}

test.skipIf(!hasScript)(
  "login ends on its own once the CLI has signed in",
  async () => {
    const refresh = join(root, "refreshed")
    const stopped = join(root, "stopped")
    // The CLI's interactive screen: shows the sign-in, the user signs in
    // (the token appears), and the screen stays up until it is closed.
    const ui = stub(
      "ui",
      `#!/bin/sh
echo "Select login method"
sleep 0.3
mkdir -p '${tokenDir()}'
echo token > '${token()}'
trap 'echo stopped > "${stopped}"; exit 0' TERM
while :; do sleep 0.2; done
`,
    )
    const started = Date.now()
    const out = await loginInPty({
      AGY_REAL_BIN: ui,
      AGY_LOGIN_SETTLE_SECONDS: "0",
      AGY_LOGIN_STOP_SECONDS: "2",
      AGY_LOGIN_REFRESH: refreshStub(refresh),
    })
    expect(out.code).toBe(0)
    expect(out.output).toContain("Select login method")
    expect(out.output).toContain("Antigravity: signed in")
    expect(readFileSync(token(), "utf8").trim()).toBe("token")
    // Its screen was closed and the models refresh ran before the exit
    // the control plane acts on.
    expect(existsSync(stopped)).toBe(true)
    expect(readFileSync(refresh, "utf8")).toBe("refreshed\n")
    expect(Date.now() - started).toBeLessThan(30_000)
  },
)

test.skipIf(!hasScript)(
  "login fails when the CLI's screen closes without a sign-in",
  async () => {
    const refresh = join(root, "refreshed")
    const out = await loginInPty({
      AGY_REAL_BIN: stub("ui", "#!/bin/sh\necho 'Welcome'\nexit 2\n"),
      AGY_LOGIN_SETTLE_SECONDS: "0",
      AGY_LOGIN_REFRESH: refreshStub(refresh),
    })
    expect(out.code).toBe(1)
    expect(out.output).toContain("sign-in was not completed")
    expect(existsSync(refresh)).toBe(false)
  },
)

test.skipIf(!hasScript)(
  "login still finishes when the CLI's screen ignores TERM",
  async () => {
    const ui = stub(
      "ui",
      `#!/bin/sh
trap '' TERM
sleep 0.3
mkdir -p '${tokenDir()}'
echo token > '${token()}'
while :; do sleep 0.2; done
`,
    )
    const started = Date.now()
    const out = await loginInPty({
      AGY_REAL_BIN: ui,
      AGY_LOGIN_SETTLE_SECONDS: "0",
      AGY_LOGIN_STOP_SECONDS: "1",
      AGY_LOGIN_REFRESH: join(root, "no-such-refresh"),
    })
    expect(out.code).toBe(0)
    expect(out.output).toContain("Antigravity: signed in")
    expect(Date.now() - started).toBeLessThan(30_000)
  },
)

test("the image installs the CLI behind the launcher and ships its module", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")
  expect(dockerfile).toContain("--dir /opt/antigravity")
  expect(dockerfile).toContain("COPY images/opencode/agy.sh /usr/local/bin/agy")
  // Readable in the image by the agent user, with the bridge module that
  // knows its sign-in and catalog.
  for (const path of [
    "/opt/open-bot/cli-bridge/antigravity.ts",
    "/usr/local/bin/agy",
  ]) {
    expect(dockerfile).toContain(path)
  }
})
