import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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

async function run(home: string, args: string[]) {
  const proc = Bun.spawn(["sh", script, ...args], {
    env: { ...process.env, HOME: home },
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

type RegistryRow = {
  id: string
  name: string
  session: string
  pid: number
  pgid: number
  startTime: number
  cmd: string
  argv?: string[]
  cwd: string
  log: string
  bootMarker?: string
  startedAt: number
  state?: string
  [key: string]: unknown
}

function registryPath(home: string, id: string) {
  return join(home, ".open-bot", "processes", `${id}.json`)
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, "utf8")) as RegistryRow
}

// Every control character except tab and newline (the text `log` keeps).
function controlChars(text: string) {
  return [...text].filter((char) => {
    const code = char.charCodeAt(0)
    return (code < 0x20 && char !== "\n" && char !== "\t") || code === 0x7f
  })
}

// A job the desktop restarted under: its whole process group is killed
// with KILL (the runner never lands an exit marker) and the registry row
// carries the previous boot's marker.
async function loseToRestart(dir: string, id: string) {
  const path = registryPath(dir, id)
  const row = readJson(path)
  process.kill(-row.pgid, "SIGKILL")
  await Bun.sleep(200)
  row.bootMarker = "0:1"
  writeFileSync(path, JSON.stringify(row))
}

async function startIn(dir: string, name: string, cwd: string, cmd: string) {
  const proc = Bun.spawn(
    ["sh", script, "start", "--name", name, "--", "sh", "-c", cmd],
    { env: { ...process.env, HOME: dir }, cwd, stdout: "pipe" },
  )
  const stdout = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  return (JSON.parse(stdout) as { id: string }).id
}

test("a job the desktop restarted under becomes a lost tombstone instead of being pruned (#291)", async () => {
  const dir = home()
  try {
    const id = await start(
      dir,
      "phases",
      'echo "phase 1 done"; sleep 0.2; echo "phase 2: building"; sleep 30',
    )
    await Bun.sleep(300)
    const row = readJson(registryPath(dir, id))
    // The boot marker is recorded at registration: PID 1's start time
    // over the host boot time.
    expect(row.bootMarker).toMatch(/^\d+:\d+$/)
    await loseToRestart(dir, id)

    const listed = await run(dir, ["list", "--json"])
    const rows = JSON.parse(listed.stdout) as Array<
      RegistryRow & {
        state: string
        finished?: string
        killedBy?: string
        lastPhase?: string
        exitCode?: number | null
      }
    >
    const lost = rows.find((item) => item.id === id)
    expect(lost).toMatchObject({
      state: "lost",
      finished: "desktop_restart",
      killedBy: "desktop_restart",
      lastPhase: "phase 2: building",
    })
    expect(lost?.cpuPercent).toBeNull()

    const marker = readJson(finishedPath(dir, id))
    expect(marker.exitCode).toBeNull()
    expect(marker.killedBy).toBe("desktop_restart")
    expect(marker.lastPhase).toBe("phase 2: building")
    // The tombstone carries what a relaunch needs.
    expect(marker.cwd).toBe(row.cwd)
    expect(marker.argv).toEqual(row.argv)

    const history = await run(dir, ["history", "--json"])
    expect(
      (
        JSON.parse(history.stdout) as Array<{ id: string; killedBy?: string }>
      ).find((item) => item.id === id),
    ).toMatchObject({ exitCode: null, killedBy: "desktop_restart" })
    expect((await run(dir, ["history"])).stdout).toContain("desktop_restart")

    const waited = await run(dir, ["wait", id])
    expect(JSON.parse(waited.stdout)).toMatchObject({
      running: false,
      state: "lost",
      exitCode: null,
      killedBy: "desktop_restart",
      relaunch: `ob-process relaunch ${id}`,
    })

    // Idempotent: a second sweep keeps one tombstone and never rewrites
    // it, and `kill` on a tombstone keeps it listed.
    const again = await run(dir, ["list", "--json"])
    expect(
      (JSON.parse(again.stdout) as Array<{ id: string; state: string }>)
        .filter((item) => item.id === id)
        .map((item) => item.state),
    ).toEqual(["lost"])
    expect(readJson(finishedPath(dir, id))).toEqual(marker)
    const killed = await run(dir, ["kill", id])
    expect(killed.code).toBe(0)
    expect(JSON.parse(killed.stdout)).toMatchObject({
      killed: false,
      exited: true,
      state: "lost",
      exitCode: null,
    })
    expect(
      (
        JSON.parse((await run(dir, ["list", "--json"])).stdout) as string[]
      ).some((item) => (item as { id: string }).id === id),
    ).toBe(true)
    const text = await run(dir, ["list"])
    expect(text.stdout).toContain("Lost with a desktop restart")
    expect(text.stdout).toContain("ob-process relaunch ID")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a job that finished before the restart keeps its real exit status", async () => {
  const dir = home()
  try {
    const id = await start(dir, "before", "sleep 1; exit 3")
    const waited = await run(dir, ["wait", id, "--timeout", "15"])
    expect((JSON.parse(waited.stdout) as { exitCode: number }).exitCode).toBe(3)
    // The runner marker exists; the row is still there until a sweep.
    const path = registryPath(dir, id)
    const row = readJson(path)
    row.bootMarker = "0:1"
    writeFileSync(path, JSON.stringify(row))
    const listed = await run(dir, ["list", "--json"])
    expect(
      (JSON.parse(listed.stdout) as Array<{ id: string }>).some(
        (item) => item.id === id,
      ),
    ).toBe(false)
    expect(existsSync(registryPath(dir, id))).toBe(false)
    const history = await run(dir, ["history", "--json"])
    const kept = (
      JSON.parse(history.stdout) as Array<Record<string, unknown>>
    ).find((item) => item.id === id)
    expect(kept).toMatchObject({ exitCode: 3, estimated: false })
    expect(kept?.killedBy).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("wait on a job the desktop restarted under reports lost, never a clean exit", async () => {
  const dir = home()
  try {
    const id = await start(dir, "stale", "sleep 30")
    await loseToRestart(dir, id)
    // No `list` ran: wait alone classifies the dead row.
    const waited = await run(dir, ["wait", id, "--timeout", "5"])
    expect(waited.code).toBe(0)
    expect(JSON.parse(waited.stdout)).toMatchObject({
      running: false,
      state: "lost",
      exitCode: null,
      killedBy: "desktop_restart",
    })
    expect(readJson(finishedPath(dir, id)).killedBy).toBe("desktop_restart")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a same-boot death is still pruned, never a tombstone", async () => {
  const dir = home()
  try {
    const id = await start(dir, "samedoom", "sleep 30")
    const row = readJson(registryPath(dir, id))
    process.kill(-row.pgid, "SIGKILL")
    await Bun.sleep(200)
    const listed = await run(dir, ["list", "--json"])
    expect(
      (JSON.parse(listed.stdout) as Array<{ id: string }>).some(
        (item) => item.id === id,
      ),
    ).toBe(false)
    const marker = readJson(finishedPath(dir, id))
    expect(marker.exitCode).toBeNull()
    expect(marker.killedBy).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

test("log strips NUL and control characters and flags them once (#291)", async () => {
  const dir = home()
  try {
    const processes = join(dir, ".open-bot", "processes")
    mkdirSync(join(processes, "logs"), { recursive: true })
    writeFileSync(
      join(processes, "logs", "p-cafe0001.log"),
      Buffer.concat([
        Buffer.from("phase 1\r\nphase 2: building"),
        Buffer.from([0x00, 0x00, 0x00]),
        Buffer.from(" artifact \x1b[31mRED\x1b[0m done\x1b\n"),
        Buffer.from([0xff, 0xfe]),
        Buffer.from("\nphase 3\n"),
      ]),
    )
    const result = await run(dir, ["log", "p-cafe0001", "--tail", "10"])
    expect(result.code).toBe(0)
    // Text only: no NUL, escape, or other control byte reaches stdout.
    expect(controlChars(result.stdout)).toEqual([])
    expect(result.stdout).toContain("phase 1")
    expect(result.stdout).toContain("phase 2: building")
    expect(result.stdout).toContain(" artifact RED done")
    expect(result.stdout).toContain("phase 3")
    expect(result.stdout).toContain("\uFFFD")
    // Flagged exactly once, on stderr, and never as a binary-file warning.
    expect(result.stderr.match(/NUL bytes stripped/g)).toHaveLength(1)
    expect(result.stderr).toContain("3 NUL bytes stripped")
    expect(result.stderr).not.toMatch(/binary file/i)

    // A clean text log prints no warning at all.
    writeFileSync(join(processes, "logs", "p-cafe0002.log"), "plain\n")
    const clean = await run(dir, ["log", "p-cafe0002"])
    expect(clean.code).toBe(0)
    expect(clean.stdout).toBe("plain\n")
    expect(clean.stderr).toBe("")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("relaunch re-runs the stored argv in the stored cwd as a new job (#288)", async () => {
  const dir = home()
  const work = mkdtempSync(join(tmpdir(), "ob-process-cwd-"))
  try {
    // One argument is longer than the old 256-character cmd cap and
    // another holds spaces: both must survive registration exactly.
    const longArg = `token-${"x".repeat(300)}`
    const id = await startIn(
      dir,
      "relaunchable",
      work,
      `pwd; printf '%s' "$0"; sleep 30`,
    )
    const path = registryPath(dir, id)
    const row = readJson(path)
    const longCmd = `sleep 30 # ${longArg}`
    const longId = await startIn(dir, "longcmd", work, longCmd)
    const longRow = readJson(registryPath(dir, longId))
    expect(longRow.cmd.length).toBeGreaterThan(256)
    expect(longRow.cmd).toBe(`sh -c ${longCmd}`)
    expect(longRow.argv).toEqual(["sh", "-c", longCmd])
    await loseToRestart(dir, id)
    await run(dir, ["list", "--json"])

    // A running job is never duplicated.
    const running = await run(dir, ["relaunch", longId])
    expect(running.code).toBe(1)
    expect(JSON.parse(running.stderr)).toMatchObject({
      ok: false,
      id: longId,
      code: "still_running",
    })

    const relaunched = await run(dir, ["relaunch", id])
    expect(relaunched.code).toBe(0)
    const receipt = JSON.parse(relaunched.stdout) as {
      ok: boolean
      id: string
      relaunchOf?: string
    }
    expect(receipt.ok).toBe(true)
    expect(receipt.relaunchOf).toBe(id)
    expect(receipt.id).not.toBe(id)
    const fresh = readJson(registryPath(dir, receipt.id))
    expect(fresh.relaunchOf).toBe(id)
    expect(fresh.argv).toEqual(row.argv)
    expect(fresh.cwd).toBe(row.cwd)
    expect(fresh.session).toBe(row.session)
    // The new job belongs to the current boot, not the lost one.
    expect(fresh.bootMarker).not.toBe("0:1")
    expect(fresh.bootMarker).toMatch(/^\d+:\d+$/)
    // The predecessor's tombstone points at its successor.
    expect(readJson(finishedPath(dir, id)).relaunchedBy).toBe(receipt.id)
    expect((await run(dir, ["history"])).stdout).toContain(
      `relaunched as ${receipt.id}`,
    )
    await run(dir, ["stop", receipt.id, "--grace", "1"])
    await run(dir, ["stop", longId, "--grace", "1"])

    // Legacy rows hold one whitespace-joined line: a certainly-whole one is
    // split (announced); one that reached the old cap may be cut and is
    // refused rather than run as a different command.
    const processes = join(dir, ".open-bot", "processes")
    mkdirSync(join(processes, "finished"), { recursive: true })
    const legacy: RegistryRow = {
      id: "p-1e6ac001",
      name: "legacy",
      session: "unknown",
      pid: 4000000,
      pgid: 4000000,
      startTime: 1,
      cmd: "sh -c 'sleep 2'",
      startedAt: 1,
      cwd: work,
      log: join(processes, "logs", "p-1e6ac001.log"),
    }
    writeFileSync(join(processes, "p-1e6ac001.json"), JSON.stringify(legacy))
    const split = await run(dir, ["relaunch", "p-1e6ac001"])
    expect(split.code).toBe(0)
    expect(JSON.parse(split.stderr)).toMatchObject({ argvSource: "cmd-split" })
    expect(
      readJson(
        registryPath(dir, (JSON.parse(split.stdout) as { id: string }).id),
      ).argv,
    ).toEqual(["sh", "-c", "sleep 2"])
    writeFileSync(
      join(processes, "p-00000002.json"),
      JSON.stringify({ ...legacy, id: "p-00000002", cmd: "x".repeat(256) }),
    )
    const truncated = await run(dir, ["relaunch", "p-00000002"])
    expect(truncated.code).toBe(1)
    expect(JSON.parse(truncated.stderr)).toMatchObject({
      ok: false,
      code: "cmd_truncated",
    })
    const missing = await run(dir, ["relaunch", "p-00000003"])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain("no managed process p-00000003")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
}, 60_000)

function readFileSyncSafe(path: string): string {
  return readFileSync(path, "utf8")
}

function touchSyncReplacement(path: string): void {
  writeFileSync(path, "")
  const now = new Date()
  utimesSync(path, now, now)
}
