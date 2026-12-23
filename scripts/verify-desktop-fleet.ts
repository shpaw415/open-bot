// Run from a trusted checkout with a private, independently reviewed inventory.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs"
import { isAbsolute } from "node:path"
import type { DesktopNode } from "../apps/control/src/nodes/fleet"
import { inspectDesktops } from "../apps/control/src/nodes/preflight"
import { openDesktopInspection } from "../packages/db/src/desktop-inspection"

function invalid(): never {
  throw new Error("Invalid desktop preflight input")
}

function fields(value: unknown, names: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((name) => Object.hasOwn(value, name))
  )
    invalid()
}

function parse(bytes: Uint8Array): DesktopNode[] {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const nodes = JSON.parse(text)
  if (!Array.isArray(nodes) || nodes.length > 32) invalid()
  for (const node of nodes) {
    fields(node, ["node", "address", "port", "user", "knownHosts", "grants"])
    if (!Array.isArray(node.grants)) invalid()
    for (const grant of node.grants) {
      fields(grant, ["owner", "generation", "digest", "lifecycle", "services"])
      if (
        !grant.services ||
        typeof grant.services !== "object" ||
        Array.isArray(grant.services)
      )
        invalid()
    }
  }
  // JSON.parse silently keeps the last duplicate. After validating the
  // shape, compare member counts outside strings, including escaped names.
  const members = (json: string) =>
    json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1
  if (members(text) !== members(JSON.stringify(nodes))) invalid()
  return nodes
}

function readInventory(path: string) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const file = fstatSync(fd, { bigint: true })
    if (
      !file.isFile() ||
      !process.getuid ||
      file.uid !== BigInt(process.getuid()) ||
      ![0o400n, 0o600n].includes(file.mode & 0o7777n) ||
      file.size > 65536n
    )
      invalid()
    const bytes = Buffer.alloc(Number(file.size))
    if (readSync(fd, bytes) !== bytes.length) invalid()
    return {
      nodes: parse(bytes),
      current() {
        const now = lstatSync(path, { bigint: true })
        return (
          now.dev === file.dev &&
          now.ino === file.ino &&
          now.ctimeNs === file.ctimeNs
        )
      },
    }
  } finally {
    closeSync(fd)
  }
}

export async function verifyDesktopFleet(args: string[]) {
  if (args.length !== 2 || !args.every(isAbsolute)) invalid()
  const [database, path] = args
  const file = lstatSync(database, { bigint: true })
  if (!file.isFile()) invalid()
  const inventory = readInventory(path)
  const db = openDesktopInspection(database)
  try {
    function current() {
      const now = lstatSync(database, { bigint: true })
      return now.dev === file.dev && now.ino === file.ino && inventory.current()
    }
    const results = await inspectDesktops(db, inventory.nodes, current)
    if (!current()) invalid()
    return { ok: results.every((status) => status === "ready"), results }
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  try {
    const report = await verifyDesktopFleet(process.argv.slice(2))
    console.log(JSON.stringify(report))
    if (!report.ok) process.exitCode = 1
  } catch {
    console.log(JSON.stringify({ ok: false, error: "preflight unavailable" }))
    process.exitCode = 2
  }
}
