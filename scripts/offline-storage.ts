// Shared source checks for offline desktop transfers and fleet backups.
import {
  type BigIntStats,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs"
import { isAbsolute, join } from "node:path"

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Desktop storage unavailable")
}

export function stat(path: string) {
  return lstatSync(path, { bigint: true })
}

export function identity(file: BigIntStats) {
  return `${file.dev}:${file.ino}`
}

export function canonical(path: string) {
  check(
    typeof path === "string" &&
      isAbsolute(path) &&
      realpathSync.native(path) === path,
  )
  return stat(path)
}

export function privateDirectory(path: string) {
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
// Track replacements at the same path as well as ancestor and nested mounts.
// Other workloads can add unrelated mounts during a long capture.
export function storageMounts(
  roots: string[],
  info = readFileSync("/proc/self/mountinfo", "utf8"),
) {
  const records = []
  for (const line of info.trimEnd().split("\n")) {
    const [id, , , , encoded] = line.split(" ")
    const path = encoded.replace(/\\([0-7]{3})/g, (_, code) =>
      String.fromCharCode(Number.parseInt(code, 8)),
    )
    if (
      path === "/" ||
      roots.length === 0 ||
      roots.some(
        (root) =>
          path === root ||
          path.startsWith(`${root}/`) ||
          root.startsWith(`${path}/`),
      )
    )
      records.push({ id, path })
  }
  return records
}

export function mounts() {
  return storageMounts([]).map(({ path }) => path)
}

export function inspectVolume(
  root: string,
  excluded: Set<string>,
  observe?: (path: string, file: BigIntStats) => void,
) {
  check(stat(root).isDirectory())
  const links = new Map<string, { count: bigint; names: string[] }>()
  let data = false
  function visit(path: string) {
    const file = stat(path)
    observe?.(path, file)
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
