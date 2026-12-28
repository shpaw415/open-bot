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

// Shell-fixture tests for the per-thread screen scripts: heal must recover a
// Chromium that died (e.g. ob-chrome closetab on the last tab exits the
// browser) instead of refusing because the session's own Xvfb row "holds"
// the display, and screen-up must reclaim a display claim whose owner has no
// live Xvfb while still refusing a genuinely live one.

const HEAL_SRC = join(import.meta.dir, "..", "images/opencode/screen-heal.sh")
const UP_SRC = join(import.meta.dir, "..", "images/opencode/screen-up.sh")
const LIST_SRC = join(import.meta.dir, "..", "images/opencode/screen-list.sh")
const ENTRY_SRC = join(import.meta.dir, "..", "images/opencode/entrypoint.sh")

type Sandbox = {
  tmp: string
  bin: string
  run: string
  home: string
  profiles: string
  x11: string
  state: string
  listFile: string
  pgrepExtra: string
  pgrepPids: string
  sudoLog: string
  fakeLog: string
  logFile: string
  servers: ReturnType<typeof Bun.listen>[]
  helpers: Bun.Subprocess[]
}

function rewrite(source: string, s: Sandbox): string {
  return source
    .replaceAll("/run/open-bot/screens", s.run)
    .replaceAll("/home/agent/.open-bot", s.home)
    .replaceAll("/home/agent/.config/chromium-threads", s.profiles)
    .replaceAll("/tmp/.X11-unix", s.x11)
    .replaceAll("/tmp/open-bot-", `${s.state}/open-bot-`)
    .replaceAll(
      "/opt/open-bot/chrome-profile.sh",
      join(s.bin, "chrome-profile.sh"),
    )
    .replaceAll("/opt/open-bot/screen-list.sh", join(s.bin, "screen-list.sh"))
    .replaceAll("/opt/open-bot/screen-up.sh", join(s.bin, "screen-up.sh"))
    .replaceAll(
      "/opt/open-bot/screen-ensure.sh",
      join(s.bin, "screen-ensure.sh"),
    )
    .replaceAll(
      "/opt/open-bot/sync-chromium.sh",
      join(s.bin, "sync-chromium.sh"),
    )
    .replaceAll(
      "/opt/google/chrome/google-chrome",
      "/nonexistent-google-chrome",
    )
}

function shim(s: Sandbox, name: string, body: string) {
  const path = join(s.bin, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

async function makeSandbox(): Promise<Sandbox> {
  const tmp = mkdtempSync(join(tmpdir(), "screen-heal-test-"))
  const s: Sandbox = {
    tmp,
    bin: join(tmp, "bin"),
    run: join(tmp, "run"),
    home: join(tmp, "home", ".open-bot"),
    profiles: join(tmp, "profiles"),
    x11: join(tmp, "X11-unix"),
    state: join(tmp, "state"),
    listFile: join(tmp, "screen-list.txt"),
    pgrepExtra: join(tmp, "pgrep-extra.txt"),
    pgrepPids: join(tmp, "pgrep-pids.txt"),
    sudoLog: join(tmp, "sudo.log"),
    fakeLog: join(tmp, "fake.log"),
    logFile: join(tmp, "home", ".open-bot", "screens.log"),
    servers: [],
    helpers: [],
  }
  for (const dir of [s.bin, s.run, s.home, s.profiles, s.x11, s.state]) {
    mkdirSync(dir, { recursive: true })
  }
  // Command shims. pgrep/pkill restrict their /proc scan to processes whose
  // cmdline mentions the sandbox, so a host Xvfb on the same display number
  // can never flip a test.
  shim(
    s,
    "pgrep",
    `[ "$1" = "-f" ] || exit 1
pattern=$2
if [ -s "$PGREP_EXTRA" ] && grep -Eq -- "$pattern" "$PGREP_EXTRA"; then
  # A match reports the fixture's fake servers (one pid per line), like the
  # real pgrep -f, so a script that reads /proc/<pid> of each hit works.
  cat "$PGREP_PIDS" 2>/dev/null
  exit 0
fi
for d in /proc/[0-9]*; do
  [ -r "$d/cmdline" ] || continue
  # real pgrep never reports itself; the shim's own argv holds the pattern
  [ "$d" = "/proc/$$" ] && continue
  cmd=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null) || continue
  case "$cmd" in *"$SANDBOX"*) ;; *) continue ;; esac
  printf '%s' "$cmd" | grep -Eq -- "$pattern" && exit 0
done
exit 1`,
  )
  shim(
    s,
    "pkill",
    `[ "$1" = "-f" ] || exit 0
pattern=$2
for d in /proc/[0-9]*; do
  [ -r "$d/cmdline" ] || continue
  [ "$d" = "/proc/$$" ] && continue
  cmd=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null) || continue
  case "$cmd" in *"$SANDBOX"*) ;; *) continue ;; esac
  printf '%s' "$cmd" | grep -Eq -- "$pattern" && kill "\${d#/proc/}" 2>/dev/null || true
done
exit 0`,
  )
  shim(
    s,
    "sudo",
    `[ "$1" = "-n" ] && shift
printf '%s\\n' "$*" >> "$SUDO_LOG"
exec "$@"`,
  )
  shim(s, "curl", "exit 0")
  // The process-level helper has its own real Chrome integration tests.
  shim(
    s,
    "chrome-profile.sh",
    'if [ "$1" = prepare ]; then echo start; else echo ok; fi',
  )
  shim(
    s,
    "screen-ensure.sh",
    'printf "ensure %s\\n" "$1" >> "$SUDO_LOG"; echo "screen capacity: another session holds the display" >&2; exit 1',
  )
  shim(
    s,
    "runuser",
    `while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$1" = "--" ] && shift
exec "$@"`,
  )
  shim(s, "chown", "exit 0")
  shim(
    s,
    "chromium",
    `printf 'chromium %s\\n' "$*" >> "$FAKE_LOG"
exec sleep 4`,
  )
  shim(
    s,
    "openbox",
    `printf 'openbox %s\\n' "$*" >> "$FAKE_LOG"
exec sleep 4`,
  )
  const xvfb = join(s.bin, "xvfb-fake.js")
  writeFileSync(
    xvfb,
    `const display = (process.argv[2] ?? ":0").replace(/^:/, "")
await Bun.listen({
  unix: \`\${process.env.FAKE_X11}/X\${display}\`,
  socket: { open() {}, data() {}, close() {}, error() {} },
})
setTimeout(() => process.exit(0), 6000)
`,
  )
  shim(s, "Xvfb", `exec bun "${xvfb}" "$@"`)
  shim(s, "screen-list.sh", 'cat "$SCREEN_LIST_FIXTURE" 2>/dev/null || true')
  shim(
    s,
    "sync-chromium.sh",
    'printf \'sync %s\\n\' "$*" >> "$FAKE_LOG"\nexit 0',
  )
  writeFileSync(
    join(s.bin, "screen-up.sh"),
    rewrite(await Bun.file(UP_SRC).text(), s),
  )
  chmodSync(join(s.bin, "screen-up.sh"), 0o755)
  writeFileSync(
    join(s.bin, "screen-heal.sh"),
    rewrite(await Bun.file(HEAL_SRC).text(), s),
  )
  chmodSync(join(s.bin, "screen-heal.sh"), 0o755)
  // The real listing script under its own name: the shim above answers the
  // other scripts' screen-list calls from a fixture file.
  writeFileSync(
    join(s.bin, "screen-list-real.sh"),
    rewrite(await Bun.file(LIST_SRC).text(), s),
  )
  chmodSync(join(s.bin, "screen-list-real.sh"), 0o755)
  return s
}

function cleanup(s: Sandbox) {
  for (const helper of s.helpers) helper.kill()
  for (const server of s.servers) server.stop(true)
  rmSync(s.tmp, { recursive: true, force: true })
}

function socketAt(s: Sandbox, display: number) {
  const server = Bun.listen({
    unix: join(s.x11, `X${display}`),
    socket: { open() {}, data() {}, close() {}, error() {} },
  })
  s.servers.push(server)
  return server
}

// A live pid for xvfb.pid (the heal fast path and screen-up's relaunch
// branch both require one).
function livePid(s: Sandbox): number {
  const helper = Bun.spawn(["sleep", "30"])
  s.helpers.push(helper)
  return helper.pid
}

// A stand-in Xvfb for display DISPLAY: argv[0] is the real server's command
// line and, when SESSION is given, its environment carries the owner marker
// start_group stamps on every screen process. SESSION null models a server
// from a pre-marker image.
function xvfbPid(s: Sandbox, session: string | null, display: number): number {
  const helper = Bun.spawn(
    [
      "bash",
      "-c",
      `exec -a "Xvfb :${display} -screen 0 1920x1200x24" sleep 60`,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        ...(session ? { OB_SCREEN_SESSION: session } : {}),
      },
      stdout: "ignore",
      stderr: "ignore",
    },
  )
  s.helpers.push(helper)
  return helper.pid
}

function writeRunDir(
  s: Sandbox,
  session: string,
  display: number,
  pid: number,
) {
  const dir = join(s.run, session)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "display"), String(display))
  writeFileSync(join(dir, "xvfb.pid"), String(pid))
  writeFileSync(join(dir, "last-active"), "")
}

async function run(
  s: Sandbox,
  script: "screen-heal.sh" | "screen-up.sh" | "screen-list-real.sh",
  ...args: string[]
) {
  const proc = Bun.spawn(["sh", join(s.bin, script), ...args], {
    cwd: s.tmp,
    env: {
      ...process.env,
      PATH: `${s.bin}:${process.env.PATH ?? ""}`,
      SANDBOX: s.tmp,
      PGREP_EXTRA: s.pgrepExtra,
      PGREP_PIDS: s.pgrepPids,
      SUDO_LOG: s.sudoLog,
      FAKE_LOG: s.fakeLog,
      SCREEN_LIST_FIXTURE: s.listFile,
      FAKE_X11: s.x11,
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

test("closing the last tab heals on the next CLI call instead of refusing", async () => {
  const s = await makeSandbox()
  try {
    const pid = livePid(s)
    writeRunDir(s, "ses_a", 3, pid)
    socketAt(s, 3)
    mkdirSync(join(s.home, "cdp"), { recursive: true })
    writeFileSync(join(s.home, "cdp", "ses_a"), "9225")
    writeFileSync(s.listFile, `ses_a 3 4711\n`)
    writeFileSync(s.pgrepExtra, "")
    // The allocator, not local sudo, knows which profile belongs here.
    shim(
      s,
      "screen-ensure.sh",
      'printf "ensure %s\\n" "$1" >> "$SUDO_LOG"; exec "$SANDBOX/bin/screen-up.sh" "$1" 3',
    )
    const result = await run(s, "screen-heal.sh", "ses_a")
    expect(result.code).toBe(0)
    expect(await Bun.file(s.sudoLog).text()).toBe("ensure ses_a\n")
    expect(await Bun.file(s.fakeLog).text()).toContain("chromium")
    expect(await Bun.file(s.logFile).text()).toContain(" up ses_a relaunch")
  } finally {
    cleanup(s)
  }
}, 20000)

test("another live session holding the display still blocks the heal", async () => {
  const s = await makeSandbox()
  try {
    const pid = livePid(s)
    writeRunDir(s, "ses_a", 3, pid)
    socketAt(s, 3)
    mkdirSync(join(s.home, "cdp"), { recursive: true })
    writeFileSync(join(s.home, "cdp", "ses_a"), "9225")
    writeFileSync(s.listFile, `ses_b 3 4711\n`)
    writeFileSync(s.pgrepExtra, "")
    const result = await run(s, "screen-heal.sh", "ses_a")
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("another session holds the display")
    expect(await Bun.file(s.logFile).text()).toContain(
      "heal ses_a refused display:3",
    )
    expect(await Bun.file(s.sudoLog).text()).toBe("ensure ses_a\n")
  } finally {
    cleanup(s)
  }
}, 20000)

test("a healthy screen exits the fast path without healing", async () => {
  const s = await makeSandbox()
  try {
    const pid = livePid(s)
    writeRunDir(s, "ses_a", 3, pid)
    socketAt(s, 3)
    mkdirSync(join(s.home, "cdp"), { recursive: true })
    writeFileSync(join(s.home, "cdp", "ses_a"), "9225")
    writeFileSync(s.listFile, "")
    writeFileSync(s.pgrepExtra, `user-data-dir=${s.profiles}/ses_a\n`)
    mkdirSync(join(s.home, "vnc"), { recursive: true })
    writeFileSync(join(s.home, "vnc", "ses_a"), "computer::5903")
    const result = await run(s, "screen-heal.sh", "ses_a")
    expect(result.code).toBe(0)
    expect(await Bun.file(s.sudoLog).exists()).toBe(false)
    expect(await Bun.file(s.fakeLog).exists()).toBe(false)
  } finally {
    cleanup(s)
  }
}, 20000)

test("a live screen with a mismatched CDP binding requests allocator recovery", async () => {
  const s = await makeSandbox()
  try {
    writeRunDir(s, "ses_a", 3, livePid(s))
    socketAt(s, 3)
    mkdirSync(join(s.home, "cdp"), { recursive: true })
    mkdirSync(join(s.home, "vnc"), { recursive: true })
    writeFileSync(join(s.home, "cdp", "ses_a"), "9226")
    writeFileSync(join(s.home, "vnc", "ses_a"), "computer::5904")
    writeFileSync(s.listFile, "ses_a 3 4711\n")
    writeFileSync(s.pgrepExtra, `user-data-dir=${s.profiles}/ses_a\n`)
    const result = await run(s, "screen-heal.sh", "ses_a")
    expect(result.code).toBe(1)
    expect(await Bun.file(s.sudoLog).text()).toBe("ensure ses_a\n")
    expect(await Bun.file(s.fakeLog).exists()).toBe(false)
  } finally {
    cleanup(s)
  }
}, 20000)

test("screen-up refuses a display held by another live session", async () => {
  const s = await makeSandbox()
  try {
    const owner = xvfbPid(s, "ses_b", 3)
    writeRunDir(s, "ses_b", 3, owner)
    socketAt(s, 3)
    writeFileSync(s.pgrepExtra, "Xvfb :3 -screen 0 1920x1200x24\n")
    writeFileSync(s.pgrepPids, `${owner}\n`)
    const result = await run(s, "screen-up.sh", "ses_a", "3")
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("display 3 is in use by another session")
    expect(await Bun.file(s.logFile).text()).toContain(
      "refused ses_a owner:ses_b",
    )
    expect(await Bun.file(join(s.home, "vnc", "ses_a")).exists()).toBe(false)
    expect(await Bun.file(join(s.home, "cdp", "ses_a")).exists()).toBe(false)
  } finally {
    cleanup(s)
  }
}, 20000)

test("screen-up reclaims a stale claim whose owner has no live Xvfb", async () => {
  const s = await makeSandbox()
  try {
    // ses_b's claim + socket survive (crashed container), but no Xvfb is
    // alive on the display: the takeover must proceed, not refuse.
    writeRunDir(s, "ses_b", 3, 99999999)
    socketAt(s, 3)
    writeFileSync(s.pgrepExtra, "")
    const result = await run(s, "screen-up.sh", "ses_a", "3")
    expect(result.stderr).not.toContain("in use by another session")
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ok 3")
    expect(
      (await Bun.file(join(s.run, "ses_a", "display")).text()).trim(),
    ).toBe("3")
    const log = await Bun.file(s.fakeLog).text()
    expect(log).toContain("chromium")
    expect(await Bun.file(s.logFile).text()).toContain(" up ses_a start")
  } finally {
    cleanup(s)
  }
}, 30000)

test("a same-session display claim never blocks its own screen-up", async () => {
  const s = await makeSandbox()
  try {
    // Own run_dir claims display 3 with a stale pid and no socket: the
    // ownership loop skips it and the takeover restarts the screen.
    writeRunDir(s, "ses_a", 3, 99999999)
    writeFileSync(s.pgrepExtra, "")
    const result = await run(s, "screen-up.sh", "ses_a", "3")
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ok 3")
    expect(await Bun.file(s.fakeLog).text()).toContain("chromium")
  } finally {
    cleanup(s)
  }
}, 30000)

const listedSessions = (stdout: string) =>
  stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[0])

test("a stale claim is retired once a new owner holds the display (#289)", async () => {
  const s = await makeSandbox()
  try {
    // ses_a took display 3 over after ses_b's Xvfb died (container restart):
    // ses_a's own Xvfb is live and marked, ses_b's claim and pid file
    // survived in /run. Before the owner marker, ses_a's own Xvfb answered
    // for ses_b's claim and every ensure of the real owner was refused.
    const owner = xvfbPid(s, "ses_a", 3)
    writeRunDir(s, "ses_a", 3, owner)
    writeRunDir(s, "ses_b", 3, 99999999)
    socketAt(s, 3)
    writeFileSync(s.pgrepExtra, "Xvfb :3 -screen 0 1920x1200x24\n")
    writeFileSync(s.pgrepPids, `${owner}\n`)
    const result = await run(s, "screen-up.sh", "ses_a", "3")
    expect(result.stderr).not.toContain("in use by another session")
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ok 3")
    expect(await Bun.file(join(s.run, "ses_b", "display")).exists()).toBe(false)
    // Only the claim is retired; the dead owner's run_dir is not touched.
    expect(await Bun.file(join(s.run, "ses_b", "xvfb.pid")).exists()).toBe(true)
    const log = await Bun.file(s.logFile).text()
    expect(log).toContain("stale-claim ses_a owner:ses_b")
    expect(log).not.toContain("refused ses_a")
  } finally {
    cleanup(s)
  }
}, 30000)

test("screen-up still refuses a display whose owner runs a pre-marker Xvfb", async () => {
  const s = await makeSandbox()
  try {
    const owner = xvfbPid(s, null, 3)
    writeRunDir(s, "ses_b", 3, owner)
    socketAt(s, 3)
    writeFileSync(s.pgrepExtra, "Xvfb :3 -screen 0 1920x1200x24\n")
    writeFileSync(s.pgrepPids, `${owner}\n`)
    const result = await run(s, "screen-up.sh", "ses_a", "3")
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("display 3 is in use by another session")
    expect(await Bun.file(s.logFile).text()).toContain(
      "refused ses_a owner:ses_b",
    )
  } finally {
    cleanup(s)
  }
}, 20000)

test("screen-up refuses an unlisted Xvfb that still backs another session's browser", async () => {
  const s = await makeSandbox()
  try {
    // ses_b lost its run_dir, so it left no claim and is not listed, but its
    // Xvfb and Chromium are alive: a working screen, never a stale one.
    const other = xvfbPid(s, "ses_b", 3)
    socketAt(s, 3)
    writeFileSync(
      s.pgrepExtra,
      "Xvfb :3 -screen 0 1920x1200x24\nuser-data-dir=" +
        s.profiles +
        "/ses_b\n",
    )
    writeFileSync(s.pgrepPids, `${other}\n`)
    const result = await run(s, "screen-up.sh", "ses_a", "3")
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("display 3 is in use by another session")
    expect(await Bun.file(s.logFile).text()).toContain(
      "refused-unlisted ses_a owner:ses_b",
    )
    expect(await Bun.file(join(s.run, "ses_a", "display")).exists()).toBe(false)
  } finally {
    cleanup(s)
  }
}, 20000)

test("screen-up reclaims an orphaned Xvfb whose session has no browser left", async () => {
  const s = await makeSandbox()
  try {
    const other = xvfbPid(s, "ses_b", 3)
    socketAt(s, 3)
    writeFileSync(s.pgrepExtra, "Xvfb :3 -screen 0 1920x1200x24\n")
    writeFileSync(s.pgrepPids, `${other}\n`)
    const result = await run(s, "screen-up.sh", "ses_a", "3")
    expect(result.stderr).not.toContain("in use by another session")
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ok 3")
  } finally {
    cleanup(s)
  }
}, 30000)

test("screen-list drops a session whose Xvfb died on a display another session took over", async () => {
  const s = await makeSandbox()
  try {
    const owner = xvfbPid(s, "ses_a", 3)
    writeRunDir(s, "ses_a", 3, owner)
    writeRunDir(s, "ses_b", 3, 99999999)
    socketAt(s, 3)
    // ses_b's Chromium is still up: the pid-file rule listed it on ses_a's
    // Xvfb, and the allocator refused the whole user with a binding conflict.
    writeFileSync(
      s.pgrepExtra,
      "Xvfb :3 -screen 0 1920x1200x24\nuser-data-dir=" +
        s.profiles +
        "/ses_b\n",
    )
    writeFileSync(s.pgrepPids, `${owner}\n`)
    const result = await run(s, "screen-list-real.sh")
    expect(result.code).toBe(0)
    expect(listedSessions(result.stdout)).toEqual(["ses_a"])
  } finally {
    cleanup(s)
  }
}, 20000)

test("screen-list keeps a session that runs a pre-marker Xvfb", async () => {
  const s = await makeSandbox()
  try {
    const owner = xvfbPid(s, null, 3)
    writeRunDir(s, "ses_a", 3, owner)
    socketAt(s, 3)
    writeFileSync(s.pgrepExtra, "Xvfb :3 -screen 0 1920x1200x24\n")
    writeFileSync(s.pgrepPids, `${owner}\n`)
    const result = await run(s, "screen-list-real.sh")
    expect(listedSessions(result.stdout)).toEqual(["ses_a"])
  } finally {
    cleanup(s)
  }
}, 20000)

test("the desktop entrypoint sweeps screen claims and X sockets before anything starts", async () => {
  const entry = await Bun.file(ENTRY_SRC).text()
  const sweep = entry.indexOf("rm -rf /run/open-bot/screens")
  expect(sweep).toBeGreaterThan(0)
  expect(entry.indexOf("rm -f /tmp/.X11-unix/X[0-9]*")).toBeGreaterThan(0)
  // Ahead of the first thing that can own or serve a screen.
  expect(sweep).toBeLessThan(entry.indexOf("seed-muse.sh"))
})
