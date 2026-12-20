import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Real-process coverage for the ob-process lifecycle (#241/#267/#245): the
// runner marker, bounded wait, cleanup-aware stop escalation, and the
// legacy answers for jobs started before exit capture.
const script = join(
  import.meta.dir,
  "..",
  "images",
  "opencode",
  "ob-process.sh",
)

async function run(
  home: string,
  args: string[],
  extra: Record<string, string> = {},
) {
  const proc = Bun.spawn(["sh", script, ...args], {
    env: { ...process.env, HOME: home, ...extra },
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

function home() {
  return mkdtempSync(join(tmpdir(), "ob-process-"))
}

async function start(home: string, name: string, cmd: string) {
  const result = await run(home, [
    "start",
    "--name",
    name,
    "--",
    "sh",
    "-c",
    cmd,
  ])
  expect(result.code).toBe(0)
  const line = JSON.parse(result.stdout) as { id: string }
  return line.id
}

function finishedPath(home: string, id: string) {
  return join(home, ".open-bot", "processes", "finished", `${id}.json`)
}

test("wait reports the real exit status captured by the runner marker", async () => {
  const dir = home()
  try {
    const id = await start(dir, "shortjob", "sleep 1; exit 3")
    const waited = await run(dir, ["wait", id, "--timeout", "15"])
    expect(waited.code).toBe(0)
    const receipt = JSON.parse(waited.stdout) as {
      running: boolean
      state: string
      exitCode: number | null
      timeout: boolean
    }
    expect(receipt).toMatchObject({
      running: false,
      state: "exited",
      exitCode: 3,
      timeout: false,
    })
    const history = await run(dir, ["history", "--json"])
    const rows = JSON.parse(history.stdout) as Array<{
      id: string
      exitCode: number | null
      name: string
    }>
    expect(rows.find((row) => row.id === id)).toMatchObject({
      exitCode: 3,
      name: "shortjob",
    })
    const filtered = await run(dir, ["history", "--name", "shortjob", "--json"])
    const named = JSON.parse(filtered.stdout) as Array<{ id: string }>
    expect(named.map((row) => row.id)).toEqual([id])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("wait timeout reports a running job and stop lands a TERM marker", async () => {
  const dir = home()
  try {
    const id = await start(dir, "longjob", "sleep 30")
    const timedOut = await run(dir, ["wait", id, "--timeout", "1"])
    const receipt = JSON.parse(timedOut.stdout) as {
      running: boolean
      state: string
      timeout: boolean
    }
    expect(receipt).toMatchObject({
      running: true,
      state: "running",
      timeout: true,
    })

    const stopped = await run(dir, ["stop", id, "--grace", "5"])
    expect(stopped.code).toBe(0)
    const outcome = JSON.parse(stopped.stdout) as {
      stopped: boolean
      escalated: boolean
      exitCode: number | null
    }
    // The runner traps TERM, so a cooperative child's real exit status
    // (143 = 128+SIGTERM) lands in the marker and rides the receipt.
    expect(outcome).toMatchObject({
      stopped: true,
      escalated: false,
      exitCode: 143,
    })
    expect(existsSync(finishedPath(dir, id))).toBe(true)
    const marker = JSON.parse(readFileSyncSafe(finishedPath(dir, id))) as {
      exitCode: number | null
    }
    expect(marker.exitCode).toBe(143)
    const after = await run(dir, ["wait", id])
    expect((JSON.parse(after.stdout) as { running: boolean }).running).toBe(
      false,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("stop escalates to KILL when a child ignores TERM and kills the whole group", async () => {
  const dir = home()
  try {
    const id = await start(dir, "stubborn", 'trap "" TERM; sleep 30')
    const stopped = await run(dir, ["stop", id, "--grace", "2"])
    expect(stopped.code).toBe(0)
    const outcome = JSON.parse(stopped.stdout) as {
      stopped: boolean
      escalated: boolean
      signal: string
    }
    expect(outcome).toMatchObject({
      stopped: true,
      escalated: true,
      signal: "KILL",
    })
    const marker = JSON.parse(readFileSyncSafe(finishedPath(dir, id))) as {
      signal: string
    }
    expect(marker.signal).toBe("KILL")
    const listed = await run(dir, ["list", "--json"])
    const rows = JSON.parse(listed.stdout) as Array<{ id: string }>
    expect(rows.find((row) => row.id === id)).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("jobs started before exit capture answer exited with an unknown status", async () => {
  const dir = home()
  try {
    const processes = join(dir, ".open-bot", "processes")
    mkdirSync(join(processes, "logs"), { recursive: true })
    writeFileSync(
      join(processes, "p-deadbeef.json"),
      JSON.stringify({
        id: "p-deadbeef",
        name: "legacy",
        session: "s",
        pid: 4000000,
        pgid: 4000000,
        startTime: 123,
        cmd: "old",
        startedAt: 1,
        cwd: "/tmp",
        log: join(processes, "logs", "p-deadbeef.log"),
      }),
    )
    touchSyncReplacement(join(processes, "logs", "p-deadbeef.log"))
    // list prunes the dead row and records the estimated marker; wait then
    // answers from the marker with a null status, never a guess.
    await run(dir, ["list", "--json"])
    const waited = await run(dir, ["wait", "p-deadbeef"])
    expect(waited.code).toBe(0)
    const receipt = JSON.parse(waited.stdout) as {
      running: boolean
      state: string
      exitCode: number | null
    }
    expect(receipt).toMatchObject({
      running: false,
      state: "exited",
      exitCode: null,
    })
    const history = await run(dir, ["history", "--json"])
    const rows = JSON.parse(history.stdout) as Array<{ id: string }>
    expect(rows.find((row) => row.id === "p-deadbeef")).toBeDefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a pruned pre-capture job with no marker answers exited with a note", async () => {
  const dir = home()
  try {
    const processes = join(dir, ".open-bot", "processes")
    mkdirSync(join(processes, "logs"), { recursive: true })
    writeFileSync(join(processes, "logs", "p-cafe0000.log"), "old output\n")
    const waited = await run(dir, ["wait", "p-cafe0000"])
    expect(waited.code).toBe(0)
    const receipt = JSON.parse(waited.stdout) as {
      running: boolean
      state: string
      exitCode: number | null
      note?: string
    }
    expect(receipt).toMatchObject({
      running: false,
      state: "exited",
      exitCode: null,
    })
    expect(receipt.note).toContain("exit status unknown")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wait on an unknown id fails without inventing state", async () => {
  const dir = home()
  try {
    const missing = await run(dir, ["wait", "p-00000000"])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain("no managed process p-00000000")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function readFileSyncSafe(path: string): string {
  return readFileSync(path, "utf8")
}

function touchSyncReplacement(path: string): void {
  writeFileSync(path, "")
  const now = new Date()
  utimesSync(path, now, now)
}

function rowPath(home: string, id: string) {
  return join(home, ".open-bot", "processes", `${id}.json`)
}

async function restartUnderJob(dir: string, id: string) {
  // Let the job print its phase, then take the whole group down the way a
  // container restart does (SIGKILL: the runner cannot land its marker)
  // and mark the row as belonging to an earlier boot.
  await Bun.sleep(700)
  const row = JSON.parse(readFileSync(rowPath(dir, id), "utf8")) as {
    pid: number
    pgid: number
    boot?: string
    argv: string[]
  }
  expect(row.boot).toMatch(/^[0-9]+$/)
  try {
    process.kill(-row.pgid, "SIGKILL")
  } catch {
    process.kill(row.pid, "SIGKILL")
  }
  writeFileSync(
    rowPath(dir, id),
    JSON.stringify({ ...row, boot: `${row.boot}0` }),
  )
  return row
}

test("a job killed by a desktop restart leaves a tombstone and never reads as success (#291)", async () => {
  const dir = home()
  try {
    const id = await start(dir, "campaign", "echo phase-2; sleep 60")
    const row = await restartUnderJob(dir, id)
    expect(row.argv).toEqual(["sh", "-c", "echo phase-2; sleep 60"])
    // No verb has swept yet: `lost` finds the tombstone on its own (it used
    // to depend on a `list` having run first).
    const lostFirst = JSON.parse((await run(dir, ["lost", "--json"])).stdout)
    expect(lostFirst).toHaveLength(1)
    expect(lostFirst[0]).toMatchObject({ id, lastPhase: "phase-2" })
    const marker = JSON.parse(
      readFileSync(finishedPath(dir, id), "utf8"),
    ) as Record<string, unknown>
    expect(marker).toMatchObject({
      id,
      exitCode: null,
      killedBy: "desktop_restart",
      lastPhase: "phase-2",
      argv: ["sh", "-c", "echo phase-2; sleep 60"],
    })
    // wait never reports this as a completion.
    const waited = JSON.parse((await run(dir, ["wait", id])).stdout)
    expect(waited).toMatchObject({
      state: "lost",
      exitCode: null,
      killedBy: "desktop_restart",
    })
    expect(waited.relaunch).toBe(`ob-process relaunch ${id}`)
    // history and lost both list it, scoped by session.
    const history = JSON.parse(
      (await run(dir, ["history", "--json"])).stdout,
    ) as { id: string; killedBy?: string }[]
    expect(history.find((entry) => entry.id === id)?.killedBy).toBe(
      "desktop_restart",
    )
    const lost = JSON.parse((await run(dir, ["lost", "--json"])).stdout)
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({ id, lastPhase: "phase-2" })
    expect(
      JSON.parse(
        (await run(dir, ["lost", "--session", "other", "--json"])).stdout,
      ),
    ).toEqual([])
    const lostText = await run(dir, ["lost"])
    expect(lostText.stderr).toContain("killed by a desktop restart")
    // relaunch re-runs the exact command as a NEW job that records its
    // origin — and a successful relaunch exits 0 (it used to fall through
    // to the usage text and exit 1, which invites a duplicate retry).
    const relaunchedRun = await run(dir, ["relaunch", id])
    expect(relaunchedRun.code).toBe(0)
    expect(relaunchedRun.stderr).toBe("")
    const receipt = JSON.parse(relaunchedRun.stdout)
    expect(receipt).toMatchObject({ ok: true, relaunchOf: id })
    expect(receipt.id).not.toBe(id)
    const newRow = JSON.parse(
      readFileSync(rowPath(dir, receipt.id), "utf8"),
    ) as { relaunchOf?: string; argv: string[]; name: string }
    expect(newRow.relaunchOf).toBe(id)
    expect(newRow.argv).toEqual(["sh", "-c", "echo phase-2; sleep 60"])
    expect(newRow.name).toBe("campaign")
    // the relaunched job is listed as a relaunch of the old one
    const listed = JSON.parse((await run(dir, ["list", "--json"])).stdout)
    expect(
      listed.find((row: { id: string }) => row.id === receipt.id),
    ).toMatchObject({ relaunchOf: id })
    // Relaunching retires the tombstone: lost no longer names it, and a
    // second relaunch is refused rather than starting a duplicate.
    expect(JSON.parse((await run(dir, ["lost", "--json"])).stdout)).toEqual([])
    const again = await run(dir, ["relaunch", id])
    expect(again.code).toBe(1)
    expect(JSON.parse(again.stdout)).toMatchObject({
      ok: false,
      code: "already_relaunched",
      relaunchedAs: receipt.id,
    })
    expect((await run(dir, ["stop", receipt.id])).code).toBe(0)
    // --force is the explicit way to run it again anyway.
    const forced = await run(dir, ["relaunch", id, "--force"])
    expect(forced.code).toBe(0)
    expect((await run(dir, ["stop", JSON.parse(forced.stdout).id])).code).toBe(
      0,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

test("the tombstone never depends on which verb runs first (#291)", async () => {
  // wait, stop, kill and history each used to retire a dead row their own
  // way, without the tombstone and without the launch record.
  for (const verb of ["wait", "stop", "kill", "history", "list"]) {
    const dir = home()
    try {
      const id = await start(dir, "first", "echo phase-9; sleep 60")
      await restartUnderJob(dir, id)
      const takesId = verb === "wait" || verb === "stop" || verb === "kill"
      const first = await run(dir, takesId ? [verb, id] : [verb])
      expect(first.code).toBe(0)
      if (verb === "wait")
        expect(JSON.parse(first.stdout)).toMatchObject({ state: "lost" })
      const marker = JSON.parse(
        readFileSync(finishedPath(dir, id), "utf8"),
      ) as Record<string, unknown>
      expect(marker).toMatchObject({
        id,
        killedBy: "desktop_restart",
        lastPhase: "phase-9",
        argv: ["sh", "-c", "echo phase-9; sleep 60"],
      })
      expect(existsSync(rowPath(dir, id))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}, 60000)

test("relaunch re-runs a job that finished and one that was stopped, without leaking its tag", async () => {
  const dir = home()
  try {
    // finished on its own: the runner's marker merges the launch record
    const finished = await start(
      dir,
      "quick",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a template
      'echo "tag=${OB_RELAUNCH_OF:-unset}"; sleep 1',
    )
    expect((await run(dir, ["wait", finished, "--timeout", "10"])).code).toBe(0)
    const rerun = await run(dir, ["relaunch", finished])
    expect(rerun.code).toBe(0)
    const rerunId = JSON.parse(rerun.stdout).id as string
    expect((await run(dir, ["wait", rerunId, "--timeout", "10"])).code).toBe(0)
    // the relaunch tag is for `start`, never for the job itself
    const rerunLog = join(
      dir,
      ".open-bot",
      "processes",
      "logs",
      `${rerunId}.log`,
    )
    expect(readFileSync(rerunLog, "utf8")).toBe("tag=unset\n")
    // stopped by hand: stop's marker keeps the launch record too
    const stopped = await start(dir, "held", "sleep 60")
    expect((await run(dir, ["stop", stopped])).code).toBe(0)
    const again = await run(dir, ["relaunch", stopped])
    expect(again.code).toBe(0)
    expect(JSON.parse(again.stdout)).toMatchObject({
      ok: true,
      relaunchOf: stopped,
    })
    expect((await run(dir, ["stop", JSON.parse(again.stdout).id])).code).toBe(0)
    // killed outright: the runner's own marker (TERM is caught) merges the
    // launch record too
    const killed = await start(dir, "doomed", "sleep 60")
    expect((await run(dir, ["kill", killed])).code).toBe(0)
    const afterKill = await run(dir, ["relaunch", killed])
    expect(afterKill.code).toBe(0)
    expect(JSON.parse(afterKill.stdout)).toMatchObject({
      ok: true,
      relaunchOf: killed,
    })
    expect(
      (await run(dir, ["stop", JSON.parse(afterKill.stdout).id])).code,
    ).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

test("lost honours --limit, and log reads only the end of a large log", async () => {
  const dir = home()
  try {
    mkdirSync(join(dir, ".open-bot", "processes", "finished"), {
      recursive: true,
    })
    mkdirSync(join(dir, ".open-bot", "processes", "logs"), { recursive: true })
    for (const id of ["p-00000001", "p-00000002", "p-00000003"]) {
      writeFileSync(
        finishedPath(dir, id),
        JSON.stringify({
          id,
          name: id,
          session: "ses_1",
          exitCode: null,
          // recent: the sweep drops markers older than a week
          finishedAt: Math.floor(Date.now() / 1000) + Number(id.slice(-2)),
          killedBy: "desktop_restart",
        }),
      )
    }
    expect(
      JSON.parse((await run(dir, ["lost", "--json"])).stdout),
    ).toHaveLength(3)
    const limited = JSON.parse(
      (await run(dir, ["lost", "--limit", "2", "--json"])).stdout,
    )
    expect(limited.map((row: { id: string }) => row.id)).toEqual([
      "p-00000003",
      "p-00000002",
    ])
    expect((await run(dir, ["lost", "--limit", "0"])).code).toBe(1)
    // a log far bigger than the read window still answers with its last lines
    const log = join(dir, ".open-bot", "processes", "logs", "p-00000001.log")
    const line = "x".repeat(1024)
    const body = Array.from({ length: 3000 }, (_, i) => `${i} ${line}`)
    writeFileSync(log, `${body.join("\n")}\nlast\n`)
    expect(statSync(log).size).toBeGreaterThan(1024 * 1024)
    const tail = await run(dir, ["log", "p-00000001", "--tail", "2"])
    expect(tail.code).toBe(0)
    const lines = tail.stdout.trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe("last")
    expect(lines[0].startsWith("2999 ")).toBe(true)
    // The bound is the read, not the line count: `--tail` caps at 500
    // lines, so with 10 KB lines only the ~100 that fit in the window are
    // answered — never the whole 3 MB file — and the answer says so. (An
    // unbounded `tail -n 500` prints all 300.)
    const wide = join(dir, ".open-bot", "processes", "logs", "p-00000002.log")
    const big = `${"y".repeat(10_240)}\n`
    writeFileSync(
      wide,
      `${Array.from({ length: 300 }, () => big).join("")}the end\n`,
    )
    expect(statSync(wide).size).toBeGreaterThan(3_000_000)
    const window = await run(dir, ["log", "p-00000002", "--tail", "500"])
    expect(window.code).toBe(0)
    const windowed = window.stdout.trimEnd().split("\n")
    expect(windowed.length).toBeGreaterThan(90)
    expect(windowed.length).toBeLessThan(120)
    expect(windowed.at(-1)).toBe("the end")
    expect(window.stderr).toContain("fit in a 1 MiB read")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("relaunch refuses a running job and a job without a launch record", async () => {
  const dir = home()
  try {
    const id = await start(dir, "longjob", "sleep 30")
    const running = await run(dir, ["relaunch", id])
    expect(running.code).toBe(1)
    expect(JSON.parse(running.stdout)).toMatchObject({
      ok: false,
      code: "still_registered",
    })
    await run(dir, ["stop", id])
    const legacyId = "p-01234567"
    mkdirSync(join(dir, ".open-bot", "processes", "finished"), {
      recursive: true,
    })
    writeFileSync(
      finishedPath(dir, legacyId),
      JSON.stringify({ id: legacyId, name: "old", exitCode: 1 }),
    )
    const legacy = await run(dir, ["relaunch", legacyId])
    expect(legacy.code).toBe(1)
    expect(JSON.parse(legacy.stdout)).toMatchObject({
      ok: false,
      code: "no_launch_record",
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

test("log strips NUL bytes from binary output and says so (#291)", async () => {
  const dir = home()
  try {
    const id = "p-abcdef01"
    mkdirSync(join(dir, ".open-bot", "processes", "logs"), {
      recursive: true,
    })
    writeFileSync(
      join(dir, ".open-bot", "processes", "logs", `${id}.log`),
      Buffer.from("pha\0se\0\0 ok\nlast line\n"),
    )
    const result = await run(dir, ["log", id, "--tail", "5"])
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain("\0")
    expect(result.stdout).toContain("phase ok")
    expect(result.stdout).toContain("last line")
    expect(result.stderr).toContain("3 NUL byte(s)")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a job that exits on its own in the same boot keeps its real exit status", async () => {
  const dir = home()
  try {
    const id = await start(dir, "quick", "sleep 1; exit 4")
    await run(dir, ["wait", id, "--timeout", "15"])
    await run(dir, ["list", "--json"])
    const marker = JSON.parse(
      readFileSync(finishedPath(dir, id), "utf8"),
    ) as Record<string, unknown>
    expect(marker.exitCode).toBe(4)
    expect(marker.killedBy).toBeUndefined()
    expect(JSON.parse((await run(dir, ["lost", "--json"])).stdout)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

// A registry row for a job that is long dead: the sweep finds it on the
// next verb and tombstones it (a boot other than the current one).
function deadRow(
  dir: string,
  id: string,
  log: string | Buffer,
  extra: Record<string, unknown> = {},
) {
  const logPath = join(dir, ".open-bot", "processes", "logs", `${id}.log`)
  mkdirSync(join(dir, ".open-bot", "processes", "logs"), { recursive: true })
  writeFileSync(logPath, log)
  writeFileSync(
    rowPath(dir, id),
    JSON.stringify({
      id,
      name: "quiet",
      session: "ses_1",
      pid: 999_999_999,
      pgid: 999_999_999,
      startTime: "1",
      cmd: "sleep 60",
      argv: ["sh", "-c", "sleep 60"],
      cwd: dir,
      log: logPath,
      startedAt: Date.now(),
      boot: "1",
      ...extra,
    }),
  )
  return logPath
}

test("a tombstone keeps its week from the sweep that found it, not from the log's last write", async () => {
  const dir = home()
  const id = "p-0a0b0c01"
  try {
    // A quiet job: its last output is ten days old when the desktop
    // restarts under it. The estimated exit time is that write; the marker
    // must not be a week old the moment it is written.
    const logPath = deadRow(dir, id, "phase-old\n")
    const tenDaysAgo = new Date(Date.now() - 10 * 86400_000)
    utimesSync(logPath, tenDaysAgo, tenDaysAgo)
    expect(
      JSON.parse((await run(dir, ["lost", "--json"])).stdout),
    ).toHaveLength(1)
    const marker = JSON.parse(readFileSyncSafe(finishedPath(dir, id))) as {
      sweptAt: number
      finishedAt: number
    }
    expect(marker.sweptAt).toBeGreaterThan(Math.floor(Date.now() / 1000) - 5)
    expect(marker.finishedAt).toBeLessThan(
      Math.floor(Date.now() / 1000) - 9 * 86400,
    )
    // And it can still be relaunched — it used to answer "not found …
    // older than a week" the moment after `lost` had listed it.
    const relaunched = await run(dir, ["relaunch", id])
    expect(relaunched.code).toBe(0)
    expect(
      (await run(dir, ["stop", JSON.parse(relaunched.stdout).id])).code,
    ).toBe(0)
    // A week after the sweep that found it, the marker goes.
    const later = String(Math.floor(Date.now() / 1000) + 8 * 86400)
    await run(dir, ["list", "--json"], { OB_PROCESS_NOW: later })
    expect(existsSync(finishedPath(dir, id))).toBe(false)
    expect(JSON.parse((await run(dir, ["lost", "--json"])).stdout)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a marker no verb can read is left alone, and takes no verb down", async () => {
  const dir = home()
  try {
    mkdirSync(join(dir, ".open-bot", "processes", "finished"), {
      recursive: true,
    })
    for (const body of [
      "{not json",
      '{"id":"p-0000000a","finishedAt":"soon"}',
    ]) {
      writeFileSync(finishedPath(dir, "p-0000000a"), body)
      const listed = await run(dir, ["list", "--json"])
      expect(listed.code, body).toBe(0)
      expect(JSON.parse(listed.stdout)).toEqual([])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the tombstone's phase is the last line of the log's last 64 KiB, without terminal colour", async () => {
  const dir = home()
  try {
    // The last line before 70 KB of blank lines is outside the window.
    deadRow(dir, "p-0a0b0c02", `PHASE-OLD\n${"\n".repeat(70_000)}`)
    // Inside the window, and dressed in colour the prompt must not see.
    deadRow(
      dir,
      "p-0a0b0c03",
      `PHASE-NEW\n${"\n".repeat(1_000)}\x1b[32;1mBUILDING\x1b[0m stage\n`,
    )
    const lost = JSON.parse((await run(dir, ["lost", "--json"])).stdout) as {
      id: string
      lastPhase: string | null
      relaunchOf?: string | null
    }[]
    const byId = Object.fromEntries(lost.map((row) => [row.id, row]))
    expect(byId["p-0a0b0c02"].lastPhase).toBeNull()
    expect(byId["p-0a0b0c03"].lastPhase).toBe("BUILDING stage")
    // A tombstone was never a relaunch: the field is not there to be null.
    expect(byId["p-0a0b0c03"]).not.toHaveProperty("relaunchOf")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a finished marker left under an id that is running again is retired", async () => {
  const dir = home()
  try {
    // `ob-preview up` re-registers under its deterministic id after a
    // restart; the marker the last sweep left for the old process would
    // answer `wait` and `stop` for the new one.
    const id = await start(dir, "live", "sleep 30")
    mkdirSync(join(dir, ".open-bot", "processes", "finished"), {
      recursive: true,
    })
    writeFileSync(
      finishedPath(dir, id),
      JSON.stringify({
        id,
        name: "live",
        exitCode: null,
        finishedAt: Math.floor(Date.now() / 1000) - 60,
        estimated: true,
        killedBy: "desktop_restart",
      }),
    )
    const waited = JSON.parse(
      (await run(dir, ["wait", id, "--timeout", "1"])).stdout,
    )
    expect(waited).toMatchObject({ running: true, state: "running" })
    expect(JSON.parse((await run(dir, ["lost", "--json"])).stdout)).toEqual([])
    expect(existsSync(finishedPath(dir, id))).toBe(false)
    expect((await run(dir, ["stop", id])).code).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("log answers a log whose end holds no newline, with its readable end", async () => {
  const dir = home()
  try {
    const id = "p-abcdef02"
    mkdirSync(join(dir, ".open-bot", "processes", "logs"), { recursive: true })
    writeFileSync(
      join(dir, ".open-bot", "processes", "logs", `${id}.log`),
      Buffer.concat([
        Buffer.alloc(1024 * 1024 + 4096, 0x61),
        Buffer.from("THE-END"),
      ]),
    )
    const result = await run(dir, ["log", id, "--tail", "5"])
    expect(result.code).toBe(0)
    expect(result.stdout.endsWith("THE-END\n")).toBe(true)
    expect(result.stdout.length).toBeLessThanOrEqual(65_536 + 8)
    expect(result.stderr).toContain("fit in a 1 MiB read")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// `start --env KEY=VALUE` (#392): the job gets the variables without a
// wrapper script, a value is never split, expanded or printed back, and
// `relaunch` replays them.
const ENV_DIR = (home: string) => join(home, ".open-bot", "processes")

function envLog(home: string, id: string) {
  return readFileSync(join(ENV_DIR(home), "logs", `${id}.log`), "utf8")
}

test("start --env requires a command after -- before it creates a log", async () => {
  const dir = home()
  try {
    for (const flags of [[], ["--name", "missing"]]) {
      for (const command of [[], ["EXTRA=value"]]) {
        const result = await run(dir, [
          "start",
          ...flags,
          "--env",
          "MODE=test",
          "--env=PORT=8080",
          "--",
          ...command,
        ])
        expect(result.code).toBe(1)
        expect(result.stderr.startsWith("usage: ob-process start")).toBe(true)
        expect(existsSync(join(ENV_DIR(dir), "logs"))).toBe(false)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the command alone gets --env, even for the runner's own names and PATH", async () => {
  const dir = home()
  try {
    const result = await run(dir, [
      "start",
      "--env=marker=one",
      "--env=job_id=two",
      "--env=job_name=three",
      "--env=rc=four",
      "--env=PATH=/missing",
      "--",
      "/bin/sh",
      "-c",
      'echo "$marker $job_id $job_name $rc $PATH"; /bin/sleep 1; exit 23',
    ])
    expect(result.code).toBe(0)
    const { id } = JSON.parse(result.stdout)
    const waited = await run(dir, ["wait", id, "--timeout", "10"])
    expect(envLog(dir, id)).toBe("one two three four /missing\n")
    expect(JSON.parse(waited.stdout)).toMatchObject({ id, exitCode: 23 })
    const marker = JSON.parse(readFileSync(finishedPath(dir, id), "utf8"))
    expect(marker).toMatchObject({ id, exitCode: 23, estimated: false })
    expect(marker.finishedAt).toBeGreaterThan(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

test("start keeps --env output in the log on immediate exit", async () => {
  const dir = home()
  try {
    const result = await run(dir, [
      "start",
      "--env=LABEL=private-output",
      "--",
      "sh",
      "-c",
      'echo "$LABEL"; exit 3',
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("status 3")
    expect(result.stderr).not.toContain("private-output")
    const id = result.stderr.match(/ob-process log (p-[0-9a-f]+)/)?.[1]
    expect(envLog(dir, id ?? "")).toBe("private-output\n")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("restart keeps --env for relaunch without quoting the job's output in diagnostics", async () => {
  const dir = home()
  try {
    const started = await run(dir, [
      "start",
      "--env=LABEL=private-phase",
      "--",
      "sh",
      "-c",
      'echo "$LABEL"; [ "$OB_TEST_RELAUNCH_FAIL" = yes ] && exit 4; sleep 60',
    ])
    expect(started.code).toBe(0)
    const { id } = JSON.parse(started.stdout)
    await restartUnderJob(dir, id)
    expect(envLog(dir, id)).toBe("private-phase\n")
    const lost = await run(dir, ["lost", "--json"])
    expect(JSON.parse(lost.stdout)).toMatchObject([{ id, lastPhase: null }])
    const marker = JSON.parse(readFileSync(finishedPath(dir, id), "utf8"))
    expect(marker).toMatchObject({
      killedBy: "desktop_restart",
      env: { LABEL: "private-phase" },
      lastPhase: null,
    })
    // A marker already on disk may still contain a log line.
    writeFileSync(
      finishedPath(dir, id),
      JSON.stringify({ ...marker, lastPhase: "private-phase" }),
    )
    const history = await run(dir, ["history", "--json"])
    expect(JSON.parse(history.stdout)[0]).toMatchObject({
      id,
      envNames: ["LABEL"],
    })
    const failed = await run(dir, ["relaunch", id], {
      OB_TEST_RELAUNCH_FAIL: "yes",
    })
    expect(JSON.parse(failed.stdout)).toMatchObject({ code: "start_failed" })
    for (const result of [
      lost,
      history,
      failed,
      await run(dir, ["lost"]),
      await run(dir, ["lost", "--json"]),
      await run(dir, ["wait", id]),
    ]) {
      expect(result.stdout + result.stderr).not.toContain("private-phase")
    }
    const relaunched = await run(dir, ["relaunch", id])
    expect(relaunched.code).toBe(0)
    const next = JSON.parse(relaunched.stdout)
    try {
      expect(next.relaunchOf).toBe(id)
      expect(envLog(dir, next.id)).toBe("private-phase\n")
    } finally {
      await run(dir, ["stop", next.id])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("start --env hands the job its variables, byte for byte, and prints none of them", async () => {
  const dir = home()
  try {
    const hostile = "a b  $HOME `id` 'q' \"d\" * ; =x\\n"
    const result = await run(dir, [
      "start",
      "--name",
      "withenv",
      "--env",
      "PLAIN=one",
      "--env",
      `HOSTILE=${hostile}`,
      "--env=EQ=a=b",
      "--env",
      "EMPTY=",
      "--",
      "sh",
      "-c",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a template
      'printf "[%s][%s][%s][%s][%s]" "$PLAIN" "$HOSTILE" "$EQ" "$EMPTY" "${OB_RELAUNCH_OF:-unset}"; sleep 1',
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain("one")
    expect(result.stdout).not.toContain("HOSTILE")
    const id = (JSON.parse(result.stdout) as { id: string }).id
    // the command shown is the command alone, never the assignments
    const marker = JSON.parse(
      readFileSync(join(ENV_DIR(dir), `${id}.json`), "utf8"),
    ) as {
      cmd: string
      argv: string[]
      env: Record<string, string>
    }
    expect(marker.argv.slice(0, 2)).toEqual(["sh", "-c"])
    expect(marker.cmd.startsWith("sh -c printf")).toBe(true)
    expect(marker.env).toEqual({
      PLAIN: "one",
      HOSTILE: hostile,
      EQ: "a=b",
      EMPTY: "",
    })
    expect((await run(dir, ["wait", id, "--timeout", "10"])).code).toBe(0)
    expect(envLog(dir, id)).toBe(`[one][${hostile}][a=b][][unset]`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a live job's listing and the lost list never print its --env values", async () => {
  const dir = home()
  try {
    const result = await run(dir, [
      "start",
      "--env",
      "API_TOKEN=s3cr3t-value",
      "--",
      "sleep",
      "60",
    ])
    expect(result.code).toBe(0)
    const id = (JSON.parse(result.stdout) as { id: string }).id
    for (const args of [["list"], ["list", "--json"], ["lost", "--json"]]) {
      const listed = await run(dir, args)
      expect(listed.code).toBe(0)
      expect(listed.stdout + listed.stderr).not.toContain("s3cr3t-value")
      expect(listed.stdout + listed.stderr).not.toContain("API_TOKEN")
    }
    expect(JSON.parse((await run(dir, ["list", "--json"])).stdout)[0].cmd).toBe(
      "sleep 60",
    )
    expect((await run(dir, ["stop", id])).code).toBe(0)
    // the finished record keeps the values for `relaunch`, but history only
    // names the variables
    const history = await run(dir, ["history", "--json"])
    expect(history.stdout).not.toContain("s3cr3t-value")
    expect(JSON.parse(history.stdout)[0]).toMatchObject({
      id,
      envNames: ["API_TOKEN"],
    })
    expect(JSON.parse(history.stdout)[0].env).toBeUndefined()
    const text = await run(dir, ["history"])
    expect(text.stdout).not.toContain("s3cr3t-value")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("start refuses a bad --env entry before it launches anything", async () => {
  const dir = home()
  try {
    const cases: [string[], RegExp][] = [
      [["--env", "NOEQUALS"], /bad --env entry 1: expected KEY=VALUE/],
      [["--env", "1BAD=x"], /bad --env key in entry 1: "1BAD"/],
      [["--env", "BA-D=x"], /bad --env key in entry 1: "BA-D"/],
      [["--env", "=x"], /bad --env key in entry 1: ""/],
      [["--env", "OB_PREVIEW_SESSION=x"], /OB_PREVIEW_SESSION is reserved/],
      [["--env=OB_SCREEN_SESSION=x"], /OB_SCREEN_SESSION is reserved/],
      [["--env", "OB_RELAUNCH_OF=p-1"], /OB_RELAUNCH_OF is reserved/],
      [["--env", "OB_SESSION=x"], /OB_SESSION is reserved/],
      [["--env", `BIG=${"x".repeat(8193)}`], /bad --env value for BIG: 8193/],
      [["--env", "A=1", "--env", "NOEQ"], /bad --env entry 2/],
    ]
    for (const [flags, message] of cases) {
      const result = await run(dir, [
        "start",
        ...flags,
        "--",
        "sh",
        "-c",
        "echo started > started.txt; sleep 30",
      ])
      expect(result.code).toBe(1)
      expect(result.stderr).toMatch(message)
      expect(result.stdout).toBe("")
    }
    // the value is never echoed back
    const secret = await run(dir, [
      "start",
      "--env",
      "OB_SESSION=hunter2-secret",
      "--",
      "sleep",
      "30",
    ])
    expect(secret.stderr).not.toContain("hunter2-secret")
    // too many entries
    const many = Array.from({ length: 65 }, (_, i) => ["--env", `K${i}=v`])
    const flooded = await run(dir, [
      "start",
      ...many.flat(),
      "--",
      "sleep",
      "30",
    ])
    expect(flooded.code).toBe(1)
    expect(flooded.stderr).toContain("too many --env entries: the most is 64")
    // a missing value after the flag is a usage error
    expect((await run(dir, ["start", "--env"])).code).toBe(1)
    // nothing was registered for any of them
    expect(existsSync(join(ENV_DIR(dir), "logs"))).toBe(false)
    expect(JSON.parse((await run(dir, ["list", "--json"])).stdout)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

test("64 entries and an 8 KiB value are accepted", async () => {
  const dir = home()
  try {
    const flags = Array.from({ length: 64 }, (_, i) => [
      "--env",
      i === 0 ? `K0=${"y".repeat(8192)}` : `K${i}=v${i}`,
    ])
    const result = await run(dir, [
      "start",
      ...flags.flat(),
      "--",
      "sh",
      "-c",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a template
      'printf "%s:%s:%s" "${#K0}" "$K1" "$K63"; sleep 1',
    ])
    expect(result.code).toBe(0)
    const id = (JSON.parse(result.stdout) as { id: string }).id
    expect((await run(dir, ["wait", id, "--timeout", "10"])).code).toBe(0)
    expect(envLog(dir, id)).toBe("8192:v1:v63")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("relaunch replays --env after completion and stop, and refuses an unreadable record", async () => {
  const dir = home()
  try {
    const started = await run(dir, [
      "start",
      "--env",
      "GREETING=hello world $HOME",
      "--",
      "sh",
      "-c",
      'printf "%s" "$GREETING"; sleep 1',
    ])
    const id = (JSON.parse(started.stdout) as { id: string }).id
    expect((await run(dir, ["wait", id, "--timeout", "10"])).code).toBe(0)
    const rerun = await run(dir, ["relaunch", id])
    expect(rerun.code).toBe(0)
    const rerunId = (JSON.parse(rerun.stdout) as { id: string }).id
    expect((await run(dir, ["wait", rerunId, "--timeout", "10"])).code).toBe(0)
    expect(envLog(dir, rerunId)).toBe("hello world $HOME")
    // the new job keeps its own environment for the next relaunch
    const again = await run(dir, ["relaunch", rerunId])
    expect(again.code).toBe(0)
    const againId = (JSON.parse(again.stdout) as { id: string }).id
    expect((await run(dir, ["wait", againId, "--timeout", "10"])).code).toBe(0)
    expect(envLog(dir, againId)).toBe("hello world $HOME")

    // stopped by hand
    const held = await run(dir, [
      "start",
      "--env",
      "MODE=held",
      "--",
      "sh",
      "-c",
      'printf "%s" "$MODE"; sleep 60',
    ])
    const heldId = (JSON.parse(held.stdout) as { id: string }).id
    expect((await run(dir, ["stop", heldId])).code).toBe(0)
    const heldAgain = await run(dir, ["relaunch", heldId])
    expect(heldAgain.code).toBe(0)
    const heldAgainId = (JSON.parse(heldAgain.stdout) as { id: string }).id
    await Bun.sleep(1200)
    expect(envLog(dir, heldAgainId)).toBe("held")
    expect((await run(dir, ["stop", heldAgainId])).code).toBe(0)

    // a record whose environment is unreadable is refused, never run with
    // part of it missing
    const broken = await run(dir, [
      "start",
      "--env",
      "A=1",
      "--",
      "sh",
      "-c",
      "sleep 1",
    ])
    const brokenId = (JSON.parse(broken.stdout) as { id: string }).id
    expect((await run(dir, ["wait", brokenId, "--timeout", "10"])).code).toBe(0)
    const marker = JSON.parse(readFileSync(finishedPath(dir, brokenId), "utf8"))
    marker.env = { A: 1 }
    writeFileSync(finishedPath(dir, brokenId), JSON.stringify(marker))
    const refused = await run(dir, ["relaunch", brokenId])
    expect(refused.code).not.toBe(0)
    expect(JSON.parse(refused.stdout || refused.stderr)).toMatchObject({
      code: "no_launch_record",
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)

test("a job started without --env keeps no env in its record", async () => {
  const dir = home()
  try {
    const id = await start(dir, "plain", "sleep 1")
    expect((await run(dir, ["wait", id, "--timeout", "10"])).code).toBe(0)
    const marker = JSON.parse(readFileSync(finishedPath(dir, id), "utf8"))
    expect(marker.env).toBeUndefined()
    const row = JSON.parse((await run(dir, ["history", "--json"])).stdout)[0]
    expect(row.envNames).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
