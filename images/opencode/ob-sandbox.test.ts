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
    expect(run(["check", "--loopback"], tmpdir()).stdout).toContain("private loopback")
    expect(run(["check", "--network"], tmpdir()).code).toBe(2)
    expect(run(["run", "--", "true"], tmpdir()).stdout).not.toContain("private loopback")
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
    expect(source).toContain("remount,ro,bind")
    expect(source).toContain("remount,rw,bind")
    expect(source).toContain("/home/agent/.ob-sandbox-probe")
    expect(source).toContain("/opt/open-bot/.ob-sandbox-probe")
    expect(source).toContain("/proc")
  })

  test("preserves NODE_PATH, mounts /opt/open-bot read-only, and hides /home/agent for external dirs", () => {
    expect(source).toContain('NODE_PATH="${NODE_PATH:-/opt/open-bot/node_modules}"')
    expect(source).toContain("if [ -d /opt/open-bot ]; then")
    expect(source).toContain("mount --bind /opt/open-bot /opt/open-bot")
    expect(source).toContain("mount -o remount,ro,bind /opt/open-bot")
    expect(source).toContain("mount -t tmpfs -o size=1m,ro tmpfs /home/agent")
  })
})
