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

function readFileSyncSafe(path: string): string {
  return readFileSync(path, "utf8")
}

function touchSyncReplacement(path: string): void {
  writeFileSync(path, "")
  const now = new Date()
  utimesSync(path, now, now)
}
