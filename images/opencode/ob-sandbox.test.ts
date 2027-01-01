import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = join(import.meta.dir, "ob-sandbox.sh")

function run(
  args: string[],
  cwd: string,
  dry = true,
  extraEnv: Record<string, string> = {},
) {
  const proc = Bun.spawnSync(["sh", script, ...args], {
    cwd,
    env: {
      ...process.env,
      OB_SANDBOX_DRYRUN: dry ? "1" : "0",
      ...extraEnv,
    },
  })
  if (proc.exitCode === null) throw new Error("ob-sandbox exited by signal")
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  }
}

const source = await Bun.file(script).text()

describe("ob-sandbox", () => {
  test("run builds the namespace command with network isolation (#12)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-sandbox-"))
    try {
      const result = run(["run", "--", "node", "check.mjs"], dir)
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("unshare --net --ipc --mount --pid")
      expect(result.stdout).toContain("timeout 120")
      expect(result.stdout).toContain("node check.mjs")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the box gets a private /proc and the command a child user namespace (#286)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-sandbox-"))
    try {
      expect(run(["run", "--", "true"], dir).stdout).toContain(
        "--fork --mount-proc --kill-child",
      )
      // The mounts exist before the user namespace is created, which is what
      // locks the read-only source for the command.
      const inner = source.slice(source.indexOf("inner='\n") + 8)
      expect(inner.indexOf("remount,ro,bind")).toBeLessThan(
        inner.indexOf("unshare --user --map-root-user"),
      )
      expect(inner).toContain('touch "$base/.started"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the inner setup script parses on its own", () => {
    const inner = source.slice(source.indexOf("inner='\n") + 8)
    const body = inner.slice(0, inner.indexOf("\n'\n"))
    const proc = Bun.spawnSync(["sh", "-n", "-c", body], {})
    expect(proc.exitCode).toBe(0)
  })

  test("run validates bounds and requires a command", () => {
    expect(run(["check", "--loopback"], tmpdir()).stdout).toContain(
      "private loopback",
    )
    expect(run(["check", "--network"], tmpdir()).code).toBe(2)
    expect(run(["run", "--", "true"], tmpdir()).stdout).not.toContain(
      "private loopback",
    )
    const dir = mkdtempSync(join(tmpdir(), "ob-sandbox-"))
    try {
      expect(run(["run"], dir).code).toBe(2)
      expect(run(["run", "--timeout", "0", "--", "true"], dir).code).toBe(2)
      expect(run(["run", "--mem", "10", "--", "true"], dir).code).toBe(2)
      expect(run(["run", "--timeout", "x", "--", "true"], dir).code).toBe(2)
      expect(run(["nope"], dir).code).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("without a privilege path nothing runs and the refusal is typed (#286)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-sandbox-"))
    try {
      for (const args of [["check"], ["run", "--", "echo", "ran"]]) {
        const result = run(args, dir, false, { OB_SANDBOX_NO_ELEVATE: "1" })
        // Root on the test host can build the box; the refusal is the
        // unprivileged path, which is the one the desktop agent is on.
        if (process.getuid?.() === 0) {
          expect([0, 1, 3]).toContain(result.code)
          continue
        }
        expect(result.code).toBe(3)
        expect(result.stdout).not.toContain("ran")
        const receipt = JSON.parse(result.stdout)
        expect(receipt).toMatchObject({
          ok: false,
          state: "confinement_unverified",
          reason: "namespaces_refused",
        })
        expect(receipt.diagnostics).toHaveProperty("uid")
        expect(receipt.diagnostics).toHaveProperty("capEff")
        expect(receipt.next).toContain("unconfined")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("check probes egress, DNS, both write directions, and the locks", async () => {
    expect(source).toContain("1.1.1.1")
    expect(source).toContain("getaddrinfo")
    expect(source).toContain("sandbox-ok")
    expect(source).toContain('tempfile.TemporaryDirectory(dir="/tmp/opencode")')
    expect(source).toContain("remount,ro,bind")
    expect(source).toContain("remount,rw,bind")
    expect(source).toContain("/home/agent/.ob-sandbox-probe")
    expect(source).toContain("/opt/open-bot/.ob-sandbox-probe")
    expect(source).toContain("/proc")
  })

  test("preserves NODE_PATH, mounts /opt/open-bot read-only, and hides /home/agent for external dirs", () => {
    expect(source).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell parameter expansion
      'NODE_PATH="${NODE_PATH:-/opt/open-bot/node_modules}"',
    )
    expect(source).toContain("if [ -d /opt/open-bot ]; then")
    expect(source).toContain("mount --bind /opt/open-bot /opt/open-bot")
    expect(source).toContain("mount -o remount,ro,bind /opt/open-bot")
    expect(source).toContain("mount -t tmpfs -o size=1m,ro tmpfs /home/agent")
  })
})

// Set TEST_SANDBOX_IMAGE to a local desktop image. Only the network calls to
// control and GitHub are stubbed. Exercise the checkout's CLI and launcher.
const image = process.env.TEST_SANDBOX_IMAGE ?? ""
test.skipIf(!image)(
  "doctor gives each run private capped scratch under /tmp/opencode (#438)",
  () => {
    const result = Bun.spawnSync(
      [
        "docker",
        "run",
        "--rm",
        "-i",
        "--pull=never",
        "--network=none",
        "--cap-add=SYS_ADMIN",
        "--security-opt=apparmor=unconfined",
        "-v",
        `${script}:/sandbox.sh:ro`,
        "-v",
        `${join(import.meta.dir, "../../scripts/ob-plugin.sh")}:/plugin.sh:ro`,
        "--entrypoint",
        "sh",
        image,
        "-eu",
      ],
      {
        stdin: Buffer.from(`install -m 0555 /sandbox.sh /usr/bin/ob-sandbox
install -m 0555 /plugin.sh /usr/local/bin/ob-plugin
install -d -o agent -g agent -m 0755 /tmp/opencode
cat > /usr/local/bin/curl <<'CURL'
#!/bin/sh
echo '{"ok":true,"approved":true,"revision":"${"a".repeat(64)}"}'
CURL
chmod +x /usr/local/bin/curl
runuser -u agent -- sh -eu <<'AGENT'
export OPEN_BOT_LLM_TOKEN=fixture
echo desktop >/tmp/opencode/sentinel
mkdir /tmp/opencode/plugin
cd /tmp/opencode/plugin
echo '{"id":"scratch","repo":"example/scratch","version":"1.0.0"}' >open-bot.plugin.json
cat > scratch.test.ts <<'TEST'
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
test("private scratch", () => {
  for (const dir of ["/tmp/opencode", "/tmp", tmpdir()]) {
    const path = mkdtempSync(dir + "/auth-")
    writeFileSync(path + "/state", "ok")
    expect(statSync(path).dev).toBe(statSync(".").dev)
  }
  expect(existsSync("/tmp/opencode/sentinel")).toBe(false)
  writeFileSync("/tmp/opencode/sentinel", "private", { flag: "wx" })
})
TEST
ob-sandbox check
ob-plugin doctor .
# The council diagnostic must resolve the desktop module even in a project
# without path aliases. Bun can run a passing test with a type error.
mkdir diagnostic
(
  cd diagnostic
  echo '{"compilerOptions":{"noEmit":true,"types":[],"skipLibCheck":true},"files":["bad.ts"]}' >tsconfig.json
  echo 'const value: number = "wrong"' >bad.ts
  cat > module.test.ts <<'TEST'
import { expect, test } from "bun:test"
import { verifyPluginServer } from "@open-bot/plugin-server"
test("framework import", () => expect(typeof verifyPluginServer).toBe("function"))
TEST
  status=0
  /usr/bin/ob-sandbox run --timeout 30 --copy -- /opt/open-bot/ts/node_modules/.bin/tsc --noEmit -p tsconfig.json >types.log || status=$?
  test "$status" != 0
  grep 'TS2322' types.log
  /usr/bin/ob-sandbox run --timeout 30 --copy -- /usr/local/bin/bun --install=disable --no-env-file --config=/opt/open-bot/empty-bunfig.toml --tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json test
)
test "$(cat /tmp/opencode/sentinel)" = desktop
test "$(stat -c %U:%a /tmp/opencode)" = agent:755
ob-sandbox run --mem 64 -- sh -ec '
  test ! -e /tmp/opencode/sentinel
  test -f "$OB_SANDBOX_SRC/scratch.test.ts"
  test "$(stat -c %d /tmp/opencode)" = "$(stat -c %d "$OB_SANDBOX_WORK")"
  test "$(df -k --output=size /tmp/opencode | tail -1)" -eq 65536
'
status=0
ob-sandbox run -- sh -c "exit 42" || status=$?
test "$status" = 42
AGENT
# An unavailable staging directory must not run the command.
mount -t tmpfs -o ro,size=1m tmpfs /run
status=0
receipt=$(ob-sandbox run -- touch /unexpected) || status=$?
test "$status" = 3
test ! -e /unexpected
echo "$receipt" | jq -e '.state == "confinement_unverified" and .reason == "scratch_unavailable"'
`),
      },
    )
    const output = result.stdout.toString() + result.stderr.toString()
    expect(result.exitCode, output).toBe(0)
    expect(output).toContain("tests: ok (private loopback)")
    expect(output).toContain("loopback connect=ok")
  },
  60000,
)
