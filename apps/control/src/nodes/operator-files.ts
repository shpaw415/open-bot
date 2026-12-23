import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs"
import { isAbsolute } from "node:path"
import type { DesktopNode } from "./fleet"

function invalid(): never {
  throw new Error("Invalid desktop preflight input")
}

export function fields(value: unknown, names: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((name) => Object.hasOwn(value, name))
  )
    invalid()
}

export function parseOperatorJson(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const nodes = JSON.parse(text)
  // JSON.parse silently keeps the last duplicate. Compare member counts
  // outside strings, including escaped names.
  const members = (json: string) =>
    json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1
  if (members(text) !== members(JSON.stringify(nodes))) invalid()
  return nodes
}

function inventory(nodes: unknown): DesktopNode[] {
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
  return nodes
}

export function operatorFile(path: string) {
  const { bytes, current } = operatorInput(path)
  return { value: parseOperatorJson(bytes), current }
}

export function operatorInput(path: string) {
  if (!isAbsolute(path)) invalid()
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
      bytes,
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

export function fleetFiles(database: string, path: string) {
  if (!isAbsolute(database)) invalid()
  const file = lstatSync(database, { bigint: true })
  if (!file.isFile()) invalid()
  const input = operatorFile(path)
  return {
    nodes: inventory(input.value),
    current() {
      const now = lstatSync(database, { bigint: true })
      return now.dev === file.dev && now.ino === file.ino && input.current()
    },
  }
}
