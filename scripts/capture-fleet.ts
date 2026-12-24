// Run only on a trusted, fenced recovery host. These checks can detect drift,
// but cannot establish exclusive access to a remote disk or stop its writers.
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  sha256File,
  streamToFileWithHash,
  verifyEncryptedFileComplete,
} from "../apps/control/src/backup-crypto"
import {
  operatorFile,
  operatorInput,
} from "../apps/control/src/nodes/operator-files"
import { type Approval, checkFleetSources } from "./backup-fleet"
import { controlSources, snapshotControl } from "./capture-control"
import {
  canonical,
  check,
  identity,
  privateDirectory,
  storageMounts,
} from "./offline-storage"

function sources(database: string, path: string, exclude: string[]) {
  const hash = createHash("sha256")
  function observe(name: string, file: BigIntStats) {
    // SQLite may create shared memory files as part of a read. Track actual
    // database and WAL changes independently of plugin directory timestamps.
    const directory = file.isDirectory() && name.startsWith("plugin-db")
    hash.update(
      JSON.stringify([
        name,
        identity(file),
        directory ? null : String(file.size),
        directory ? null : String(file.ctimeNs),
      ]),
    )
  }
  const control = controlSources(database, observe)
  const summary = checkFleetSources(["--check", database, path], {
    exclude,
    observe,
  })
  return { control, summary, digest: hash.digest("hex") }
}

function sync(path: string) {
  const fd = openSync(path, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

async function temporary<T>(parent: string, run: (dir: string) => Promise<T>) {
  const path = mkdtempSync(join(parent, ".capture-"))
  const id = privateDirectory(path)
  try {
    return await run(path)
  } finally {
    check(privateDirectory(path) === id)
    rmSync(path, { recursive: true })
  }
}

async function encrypt(
  stage: string,
  approval: Approval,
  control: ReturnType<typeof controlSources>,
  file: string,
  key: string,
) {
  // Rewrite only member names and hard link references. Guest symlink targets
  // are data, even if they start with "./". Treat tar warnings as failures.
  const diagnostics = join(stage, "diagnostics")
  const log = openSync(diagnostics, "wx", 0o600)
  try {
    const tar = Bun.spawn(
      [
        "/usr/bin/tar",
        "--format=pax",
        "--numeric-owner",
        "--acls",
        "--xattrs",
        "--xattrs-include=*",
        "--sparse",
        "--transform=flags=rh;s,^\\./,volumes/,",
        "-czf",
        "-",
        "-C",
        stage,
        "manifest.json",
        "control",
        "-C",
        control.root,
        ...control.media,
        "-C",
        approval.root,
        ...approval.nodes.map(({ id }) => `./${id}`),
      ],
      {
        env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: log,
      },
    )
    try {
      const result = await streamToFileWithHash(tar.stdout, file, key)
      check((await tar.exited) === 0 && canonical(diagnostics).size === 0n)
      return result
    } finally {
      if (tar.exitCode === null) tar.kill("SIGKILL")
      await tar.exited
    }
  } finally {
    closeSync(log)
  }
}

export async function captureFleet(args: string[]) {
  check(process.platform === "linux" && args.length === 5)
  const [database, path, secret, scratch, archive] = args
  const output = dirname(archive)
  const input = operatorFile(path)
  const approval = input.value as Approval
  const password = operatorInput(secret)
  const key = password.bytes.toString("utf8").replace(/\n$/, "")
  check(/^[a-f0-9]{64}$/.test(key))
  check(
    join(output, basename(archive)) === archive &&
      !lstatSync(archive, { throwIfNoEntry: false }),
  )
  const roots = [
    dirname(database),
    approval.root,
    scratch,
    output,
    secret,
    path,
  ]
  for (const root of roots) {
    check(root !== "/" && roots.every((other) => !other.startsWith(`${root}/`)))
  }
  function boundaries() {
    const file = canonical(secret)
    check(file.nlink === 1n && input.current() && password.current())
    const exclude = [
      identity(file),
      privateDirectory(scratch),
      privateDirectory(output),
    ]
    check(
      new Set([
        ...exclude,
        identity(canonical(dirname(database))),
        identity(canonical(path)),
      ]).size === 5,
    )
    return { exclude, mounted: storageMounts(roots) }
  }
  const before = boundaries()
  const initial = sources(database, path, before.exclude)
  check(input.current() && password.current())
  const { root: _, ...inventory } = approval
  const { summary, control } = initial
  const db = new Database(database, { readonly: true })
  const version = () => db.query("PRAGMA data_version").values()[0][0]
  try {
    const start = version()
    return await temporary(output, async (dir) => {
      const file = join(dir, "archive")
      const result = await temporary(scratch, async (stage) => {
        await snapshotControl(control, stage)
        const manifest = {
          format: "open-bot-fleet-v1",
          createdAt: Date.now(),
          inventory,
          summary,
        }
        writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest), {
          mode: 0o600,
          flag: "wx",
        })
        return encrypt(stage, approval, control, file, key)
      })
      sync(file)
      const sealed = canonical(file)
      await verifyEncryptedFileComplete(file, key)
      check((await sha256File(file)) === result.sha256)
      check(isDeepStrictEqual(initial, sources(database, path, before.exclude)))
      check(start === version() && isDeepStrictEqual(before, boundaries()))
      const final = canonical(file)
      check(
        identity(sealed) === identity(final) &&
          sealed.ctimeNs === final.ctimeNs &&
          final.nlink === 1n &&
          final.size === BigInt(result.bytes),
      )
      // Atomic no-replace publication on the destination filesystem.
      linkSync(file, archive)
      sync(output)
      return { ...summary, ...result }
    })
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await captureFleet(process.argv.slice(2))))
  } catch {
    console.log(
      JSON.stringify({ ok: false, error: "fleet capture unavailable" }),
    )
    process.exitCode = 2
  }
}
