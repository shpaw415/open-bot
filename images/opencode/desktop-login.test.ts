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
    for (const dir of ["vnc", "cdp", "recordings/thread"])
      mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, "vnc/thread"), "computer::5902")
    writeFileSync(join(root, "cdp/thread"), "9224")
    writeFileSync(join(root, "vnc/thread.login"), "")
    const env = {
      ...process.env,
      HOME: home,
      OB_RECORD_FEEDER: join(home, "no-feeder.py"),
    }
    const run = (command: string, ...args: string[]) => {
      const script = readFileSync(
        join(import.meta.dir, `${command}.sh`),
        "utf8",
      )
        .replaceAll("/home/agent", home)
        .replaceAll("/opt/open-bot", import.meta.dir)
      return Bun.spawnSync(
        ["sh", "-c", script, command, "--session", "thread", ...args],
        { env },
      )
    }
    for (const [command, verb] of [
      ["ob-app", "list"],
      ["ob-record", "start"],
      ["ob-page", "read"],
      ["ob-vnc", "capture"],
    ]) {
      const result = run(command, verb)
      expect(result.exitCode).toBe(1)
      const message = result.stderr.toString()
      expect(message).not.toContain("until they say")
      expect(message).toContain(
        command === "ob-app"
          ? "Wait for sign-in to finish"
          : "Wait for Open-Bot to resume the task",
      )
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
      detail: expect.stringContaining("wait for Open-Bot to resume the task"),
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
    const child = run("ob-record", "run")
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
