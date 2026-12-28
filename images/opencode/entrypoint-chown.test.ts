import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const entrypoint = readFileSync(join(import.meta.dir, "entrypoint.sh"), "utf8")

// The script as the shell reads it: continuations joined, comments gone.
const script = entrypoint
  .replace(/\s*\\\n\s*/g, " ")
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .map((line) => line.trim())

const RESTORE_IF = "if [ -f /home/agent/.open-bot/need-full-chown ]; then"
const RESTORE_FLAG = "rm -f /home/agent/.open-bot/need-full-chown"
const WHOLE_HOME = "chown -R agent:agent /home/agent"
const TOP_LEVEL =
  "chown agent:agent /home/agent/workspace /home/agent/.config /home/agent/.local /home/agent/.local/share"

const NARROWED = [
  "find",
  "/home/agent/.open-bot",
  "/home/agent/.local/bin",
  "/home/agent/.config/opencode",
  "/home/agent/.config/chromium",
  "/home/agent/.config/chromium-threads",
  "/home/agent/.config/open-bot-chrome",
  "/home/agent/.openviking",
  "/home/agent/.local/share/opencode",
  "/home/agent/plugins-create",
  "/home/agent/.bun",
  "/tmp/opencode",
  "'('",
  "!",
  "-user",
  "agent",
  "-o",
  "!",
  "-group",
  "agent",
  "')'",
  "-exec",
  "chown",
  "-h",
  "agent:agent",
  "{}",
  "+",
]

// The narrowed command as the script spells it, one token per word.
function narrowedCommand(): string[] {
  const narrowed = script.filter((line) => line.startsWith("find "))
  expect(narrowed).toHaveLength(1)
  return narrowed[0].split(/\s+/)
}

// Whoever runs the test, as chown spells it: uid:gid.
const uid = process.getuid?.()
const gid = process.getgid?.()
const self = `${uid}:${gid}`

// An owner no entry of the test has, so find selects everything. Root (0)
// is a real owner on a machine that runs the suite as root.
const OTHER = uid === 0 ? 65534 : 0

// The command as argv, run without root: its roots move onto temp trees
// (round-robin) and its owner onto whoever runs the test. `user` is the
// owner it selects by (`-group` keeps the runner's group), so the test can
// pretend the files are someone else's.
function localArgv(
  command: string[],
  roots: string[],
  user: number | undefined = uid,
) {
  let next = 0
  return command.map((token, index) =>
    token.startsWith("/home/agent/") || token === "/tmp/opencode"
      ? roots[next++ % roots.length]
      : token === "agent"
        ? String(command[index - 1] === "-group" ? gid : user)
        : token === "agent:agent"
          ? self
          : token.replace(/^'|'$/g, ""),
  )
}

// #337: a chown rewrites the ctime of every file it visits, and the file
// guards on the desktop compare ctime. The boot pass therefore touches only
// entries that are not already agent:agent; the whole-home pass stays for a
// volume restore, which no live session is misled by.
describe("the chown passes of the entrypoint (#337)", () => {
  test("the whole home is chowned recursively on a restore only", () => {
    const recursive = script.filter((line) =>
      /\bchown\b.*\s-R(\s|$)/.test(line),
    )
    expect(recursive).toEqual([WHOLE_HOME])
    const restore = script.indexOf(RESTORE_IF)
    const wholeHome = script.indexOf(WHOLE_HOME)
    expect(restore).toBeGreaterThan(-1)
    expect(wholeHome).toBeGreaterThan(restore)
    expect(wholeHome).toBeLessThan(script.indexOf(RESTORE_FLAG))
    // The plain chown of the top-level directories is not this pass's.
    expect(script).toContain(TOP_LEVEL)
  })

  test("the recursive list is chowned through find, only where the owner is not agent", () => {
    expect(narrowedCommand()).toEqual(NARROWED)
  })

  test("run as the current user, it leaves an owned file's ctime alone", async () => {
    const command = narrowedCommand()
    const home = mkdtempSync(join(tmpdir(), "ob-boot-chown-"))
    const roots = [join(home, "workspace"), join(home, "plugins-create")]
    for (const root of roots) mkdirSync(join(root, "pkg"), { recursive: true })
    const owned = join(roots[0], "pkg", "index.ts")
    writeFileSync(owned, "export {}\n")
    writeFileSync(join(roots[1], "pkg", "index.ts"), "export {}\n")
    // A dangling link and a link to a file outside both trees, where a
    // root setup script can leave one.
    const outside = join(home, "outside.txt")
    writeFileSync(outside, "outside\n")
    const dangling = join(roots[1], "pkg", "dangling")
    const outward = join(roots[1], "pkg", "outward")
    symlinkSync(join(roots[1], "pkg", "gone"), dangling)
    symlinkSync(outside, outward)

    try {
      await Bun.sleep(20)
      const before = statSync(owned).ctimeMs
      const kept = Bun.spawnSync(localArgv(command, roots), {
        stdout: "pipe",
        stderr: "pipe",
      })
      expect([kept.exitCode, String(kept.stderr)]).toEqual([0, ""])
      expect(statSync(owned).ctimeMs).toBe(before)

      // Not vacuous. What the command replaced — the same owner, chowned
      // wholesale — moves the ctime although nothing changes hands.
      await Bun.sleep(20)
      const old = spawnSync("chown", ["-R", self, ...roots])
      expect(old.status).toBe(0)
      expect(statSync(owned).ctimeMs).not.toBe(before)

      // And the predicate still reaches an entry whose owner differs: with
      // another owner named, every file is selected and chowned (to the
      // same owner, so it needs no root) — and its ctime moves.
      await Bun.sleep(20)
      const settled = statSync(owned).ctimeMs
      const link = lstatSync(outward).ctimeMs
      const target = statSync(outside).ctimeMs
      const selecting = Bun.spawnSync(localArgv(command, roots, OTHER), {
        stdout: "pipe",
        stderr: "pipe",
      })
      expect([selecting.exitCode, String(selecting.stderr)]).toEqual([0, ""])
      expect(statSync(owned).ctimeMs).not.toBe(settled)

      // The links were selected too, and `-h` changed them and nothing
      // else: under the script's `set -e` the dangling one must not stop
      // the boot, and the file outside the trees is left alone. Without
      // `-h` the dangling link fails the command and the other link's
      // target is chowned.
      expect(lstatSync(outward).ctimeMs).not.toBe(link)
      expect(statSync(outside).ctimeMs).toBe(target)
      expect(lstatSync(dangling).isSymbolicLink()).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("#387 creates and owns /tmp/opencode and ~/.bun and never runs bun as root", () => {
    const mkdirLine = script.find((line) => line.startsWith("mkdir -p /home/agent/workspace"))
    expect(mkdirLine).toBeTruthy()
    expect(mkdirLine).toContain("/tmp/opencode")
    expect(mkdirLine).toContain("/home/agent/.bun/install/cache")
    const narrowed = narrowedCommand()
    expect(narrowed).toContain("/tmp/opencode")
    expect(narrowed).toContain("/home/agent/.bun")
    // Every `bun ` invocation in entrypoint.sh must run via `run "..."` as agent, never as root.
    const bunLines = script.filter((line) => /(?:^|[\s"(])bun\s/.test(line))
    expect(bunLines.length).toBeGreaterThan(0)
    for (const line of bunLines) {
      expect(line).toMatch(/\brun\s+"bun\s/)
    }
  })
})
