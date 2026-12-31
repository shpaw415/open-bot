import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("a managed Chrome profile keeps its settings and disables saving new credentials", () => {
  const profile = mkdtempSync(join(tmpdir(), "ob-login-prefs-"))
  try {
    const up = readFileSync(join(import.meta.dir, "screen-up.sh"), "utf8")
    const setup = up.slice(
      up.indexOf("fix_prefs()"),
      up.indexOf("start_group()"),
    )
    const fix = () => {
      const result = Bun.spawnSync(
        [
          "sh",
          "-ec",
          `
        runuser() { shift 3; "$@"; }
        chown() { :; }
        ${setup}
        fix_prefs
      `,
        ],
        { env: { ...process.env, profile } },
      )
      expect(result.exitCode).toBe(0)
      return JSON.parse(
        readFileSync(join(profile, "Default/Preferences"), "utf8"),
      )
    }
    expect(fix()).toMatchObject({
      credentials_enable_service: false,
      credentials_enable_autosignin: false,
      autofill: { profile_enabled: false, credit_card_enabled: false },
    })
    writeFileSync(
      join(profile, "Default/Preferences"),
      JSON.stringify({
        profile: { name: "kept" },
        credentials_enable_service: true,
      }),
    )
    expect(fix()).toMatchObject({
      profile: { name: "kept" },
      credentials_enable_service: false,
    })
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

test("teardown drops the sign-in hold, and boot leaves a replaced manual hold intact", () => {
  const home = mkdtempSync(join(tmpdir(), "ob-stale-login-"))
  try {
    const vnc = join(home, ".open-bot/vnc")
    mkdirSync(vnc, { recursive: true })
    for (const session of ["thread", "paired", "replaced"]) {
      writeFileSync(join(vnc, `${session}.login`), '{"id":"owner"}')
      writeFileSync(
        join(vnc, `${session}.hold`),
        session === "replaced" ? "manual" : "owner",
      )
    }
    const run = (script: string) => {
      const fixture = script
        .replaceAll("/home/agent", home)
        .replaceAll("/run/open-bot", home)
        .replaceAll("/opt/open-bot/chrome-profile.sh down", "echo default")
        .replaceAll("/opt/open-bot", home)
      const result = Bun.spawnSync([
        "sh",
        "-c",
        `
        runuser() { shift 3; "$@"; }
        pkill() { :; }
        ${fixture}
      `,
        "fixture",
        "thread",
      ])
      expect(result.exitCode).toBe(0)
    }
    run(readFileSync(join(import.meta.dir, "screen-down.sh"), "utf8"))
    expect(existsSync(join(vnc, "thread.hold"))).toBe(false)
    expect(existsSync(join(vnc, "thread.login"))).toBe(false)
    expect(existsSync(join(vnc, "thread.login-ended"))).toBe(true)
    const entry = readFileSync(join(import.meta.dir, "entrypoint.sh"), "utf8")
    const start = entry.indexOf("runuser -u agent -- sh -c '")
    run(entry.slice(start, entry.indexOf("\n'\n", start) + 2))
    expect(existsSync(join(vnc, "paired.hold"))).toBe(false)
    expect(existsSync(join(vnc, "paired.login"))).toBe(false)
    expect(existsSync(join(vnc, "replaced.login"))).toBe(false)
    expect(readFileSync(join(vnc, "replaced.hold"), "utf8")).toBe("manual")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("sign-in alone blocks regular desktop commands and the recorder supervisor, but status and stop work", () => {
  const home = mkdtempSync(join(tmpdir(), "ob-login-tools-"))
  try {
    const root = join(home, ".open-bot")
    for (const dir of [
      "vnc",
      "cdp",
      "recordings/thread",
      "thread",
      ".commands",
    ])
      mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, "vnc/thread"), "computer::5902")
    writeFileSync(join(root, "cdp/thread"), "9224")
    writeFileSync(join(root, "thread/display"), "2")
    writeFileSync(join(root, ".commands/thread.lock"), "")
    const started = readFileSync(`/proc/${process.pid}/stat`, "utf8").split(
      " ",
    )[21]
    writeFileSync(
      join(root, ".commands/thread.ticket"),
      `${crypto.randomUUID()} ready ${process.pid} ${started} 2`,
    )
    const guard = join(home, "screen-guard.sh")
    writeFileSync(
      guard,
      readFileSync(join(import.meta.dir, "screen-guard.sh"), "utf8")
        .replace(
          ". /opt/open-bot/screen-ticket.sh",
          readFileSync(join(import.meta.dir, "screen-ticket.sh"), "utf8"),
        )
        .replaceAll("/home/agent", home)
        .replaceAll("/run/open-bot/screens", root)
        .replaceAll("/opt/open-bot", home),
    )
    const env = {
      ...process.env,
      HOME: home,
      OB_COMMAND_TICKET: "",
      OB_RECORD_FEEDER: join(home, "no-feeder.py"),
    }
    // An invalid screen ticket gives the same refusal as a sign-in hold.
    // First prove this screen is usable, then change only the login marker.
    const ready = Bun.spawnSync(
      [
        "sh",
        "-ec",
        'session=thread; guard_no_wake=1; . "$1"; test -n "$OB_COMMAND_TICKET"',
        "fixture",
        guard,
      ],
      { env },
    )
    expect(ready.exitCode).toBe(0)
    writeFileSync(join(root, "vnc/thread.login"), "")
    const run = (command: string, ...args: string[]) => {
      const script = readFileSync(
        join(import.meta.dir, `${command}.sh`),
        "utf8",
      )
        .replaceAll("/home/agent", home)
        .replaceAll("/run/open-bot/screens", root)
        .replaceAll("/opt/open-bot/screen-guard.sh", guard)
        .replaceAll("/opt/open-bot", import.meta.dir)
      return Bun.spawnSync(
        ["sh", "-c", script, command, "--session", "thread", ...args],
        { env },
      )
    }
    const reserved = "Screen changed or is reserved"
    const wait = "Wait for the user to return control"
    for (const [command, verb, refusal] of [
      ["ob-app", "list", reserved],
      ["ob-record", "start", wait],
      ["ob-record", "run", reserved],
      ["ob-page", "read", reserved],
      ["ob-vnc", "capture", wait],
    ]) {
      const result = run(command, verb)
      expect(result.exitCode).toBe(1)
      const message = result.stderr.toString()
      expect(message).not.toContain("until they say")
      expect(message).toContain(refusal)
    }
    expect(JSON.parse(run("ob-tab-sweep").stdout.toString()).swept).toBe(0)
    const nav = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../../apps/control/src/nav/ob-nav.ts"),
        "--session",
        "thread",
        "--goal",
        "Read the title",
      ],
      { env },
    )
    expect(JSON.parse(nav.stdout.toString())).toMatchObject({
      status: "held",
      detail: expect.stringContaining("Wait for the user to return control"),
    })

    // The wrapper may have passed just before control claimed the screen.
    const state = join(root, "recordings/thread/current.json")
    writeFileSync(
      state,
      JSON.stringify({
        pid: 0,
        startedAt: Date.now(),
        file: join(home, "out.mp4"),
      }),
    )
    expect(
      JSON.parse(run("ob-record", "status").stdout.toString()).recording,
    ).toBe(true)
    const child = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "record.ts"),
        "thread",
        "2",
        "run",
      ],
      { env },
    )
    expect(child.exitCode).toBe(1)
    expect(child.stderr.toString()).toContain("user has this screen")
    expect(
      JSON.parse(run("ob-record", "stop").stdout.toString()).recording,
    ).toBe(false)
    expect(
      JSON.parse(run("ob-record", "status").stdout.toString()).recording,
    ).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
