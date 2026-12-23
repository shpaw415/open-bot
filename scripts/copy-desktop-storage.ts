// Offline operator tool. Both mounts and the scheduler must stay fenced for
// the entire operation. Never mount, release capacity or publish a generation.
import { spawnSync } from "node:child_process"
import {
  type BigIntStats,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs"
import { isAbsolute, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { fields, operatorFile } from "../apps/control/src/nodes/operator-files"
import { openDesktopInspection } from "../packages/db/src/desktop-inspection"
import type { DesktopMove } from "../packages/db/src/placement"

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Desktop storage unavailable")
}

function stat(path: string) {
  return lstatSync(path, { bigint: true })
}

function identity(file: BigIntStats) {
  return `${file.dev}:${file.ino}`
}

function canonical(path: string) {
  check(
    typeof path === "string" &&
      isAbsolute(path) &&
      realpathSync.native(path) === path,
  )
  return stat(path)
}

function privateDirectory(path: string) {
  const dir = canonical(path)
  check(
    dir.isDirectory() &&
      process.getuid &&
      dir.uid === BigInt(process.getuid()) &&
      (dir.mode & 0o7777n) === 0o700n,
  )
  return identity(dir)
}

// rsync -x alone would silently omit other devices and follow same-device
// bind mounts. Only the individual source volume roots may be mounts.
function mounts() {
  return readFileSync("/proc/self/mountinfo", "utf8")
    .trimEnd()
    .split("\n")
    .map((line) =>
      line
        .split(" ")[4]
        .replace(/\\([0-7]{3})/g, (_, code) =>
          String.fromCharCode(Number.parseInt(code, 8)),
        ),
    )
}

function inspectVolume(root: string, excluded: Set<string>) {
  check(stat(root).isDirectory())
  const links = new Map<string, { count: bigint; names: string[] }>()
  let data = false
  function visit(path: string) {
    const file = stat(path)
    const key = identity(file)
    check(!excluded.has(key))
    if (file.isDirectory()) {
      excluded.add(key)
      for (const name of readdirSync(path, { encoding: "buffer" })) {
        const text = name.toString()
        check(name.equals(Buffer.from(text)))
        visit(join(path, text))
      }
      return
    }
    check(file.isFile() || file.isSymbolicLink())
    if (file.isFile() && file.size > 0n) data = true
    if (file.nlink > 1n) {
      const group = links.get(key) ?? { count: file.nlink, names: [] }
      group.names.push(path.slice(root.length + 1))
      links.set(key, group)
    }
  }
  visit(root)
  check(data)
  // rsync -H restores source links but accepts extra links on a receiver.
  // Compare complete group membership independently of inode numbers.
  return new Set(
    [...links.values()].map(({ count, names }) => {
      check(count === BigInt(names.length))
      return JSON.stringify(names.sort())
    }),
  )
}

function run(command: string[]) {
  // No inherited rsync options, remote shell or path-bearing diagnostics.
  const result = spawnSync(command[0], command.slice(1), {
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 65536,
  })
  check(!result.error && result.status === 0 && result.stdout.length === 0)
}

function transfer(sources: string[], destination: string, verify: boolean) {
  run([
    "/usr/bin/rsync",
    // Double X includes rsync's own attributes (e.g. user.rsync.%stat).
    "-aHAXXx",
    "--super",
    "--numeric-ids",
    "--no-devices",
    "--no-specials",
    "--modify-window=-1",
    ...(verify
      ? ["--dry-run", "--checksum", "--delete", "--itemize-changes"]
      : []),
    "--",
    ...sources,
    `${destination}/`,
  ])
}

type Approval = {
  move: DesktopMove & { state: "reserved" }
  sourceRoot: string
  targetRoot: string
}

export function copyDesktopStorage(args: string[]) {
  const [action, database, path] = args
  check(
    process.platform === "linux" &&
      args.length === 3 &&
      (action === "copy" || action === "verify"),
  )
  const file = canonical(database)
  check(file.isFile())
  const input = operatorFile(path)
  fields(input.value, ["move", "sourceRoot", "targetRoot"])
  const { move, sourceRoot, targetRoot } = input.value as Approval
  const approval = canonical(path)
  for (const root of [sourceRoot, targetRoot]) {
    check(!path.startsWith(`${root}/`) && !database.startsWith(`${root}/`))
  }
  const db = openDesktopInspection(database)
  try {
    const from = privateDirectory(sourceRoot)
    const to = privateDirectory(targetRoot)
    function current() {
      check(input.current() && identity(canonical(database)) === identity(file))
      check(
        privateDirectory(sourceRoot) === from &&
          privateDirectory(targetRoot) === to,
      )
      const reserved = db.reservedMove(move.generation)
      check(reserved && isDeepStrictEqual(move, reserved))
    }
    current()
    const ids = [move.home, move.usrLocal]
    if (move.personalMemory !== null) ids.push(move.personalMemory)
    ids.sort()
    const destination = join(targetRoot, move.generation)
    const sources = ids.map((id) => join(sourceRoot, id))
    // Reject directory aliases (including bind mounts) and operator files
    // even if reached through a different mount path.
    const excluded = new Set([from, to, identity(file), identity(approval)])
    function inspect(directory: string) {
      check(isDeepStrictEqual(readdirSync(directory).sort(), ids))
      const mounted = mounts()
      return ids.map((id) => {
        const volume = join(directory, id)
        check(!mounted.some((path) => path.startsWith(`${volume}/`)))
        return inspectVolume(volume, excluded)
      })
    }
    const groups = inspect(sourceRoot)
    if (action === "copy") {
      check(readdirSync(targetRoot).length === 0)
      current()
      mkdirSync(destination, { mode: 0o700 })
      transfer(sources, destination, false)
      run(["/usr/bin/sync", "-f", "--", destination])
      current()
    }
    check(isDeepStrictEqual(readdirSync(targetRoot), [move.generation]))
    check(!excluded.has(privateDirectory(destination)))
    check(!mounts().some((path) => path.startsWith(`${targetRoot}/`)))
    check(isDeepStrictEqual(groups, inspect(destination)))
    transfer(sources, destination, true)
    current()
    return { ok: true, volumes: ids.length }
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(copyDesktopStorage(process.argv.slice(2))))
  } catch {
    console.log(JSON.stringify({ ok: false, error: "storage unavailable" }))
    process.exitCode = 2
  }
}
