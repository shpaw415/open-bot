import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync } from "node:fs"
import { join } from "node:path"
import { operatorInput } from "../apps/control/src/nodes/operator-files"
import { check, privateDirectory, storageMounts } from "./offline-storage"

export const fleetFormat = "open-bot-fleet-v1"
export const tarOptions = [
  "/usr/bin/tar",
  "--numeric-owner",
  "--acls",
  "--xattrs",
  "--xattrs-include=*",
]
export const archiveEnv = { LC_ALL: "C", PATH: "/usr/bin:/bin" }

export function archiveKey(secret: string) {
  const password = operatorInput(secret)
  const key = password.bytes.toString("utf8").replace(/\n$/, "")
  check(/^[a-f0-9]{64}$/.test(key))
  return { key, current: password.current }
}

export function sync(path: string) {
  const fd = openSync(path, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export async function temporary<T>(
  parent: string,
  run: (dir: string) => Promise<T>,
) {
  const path = mkdtempSync(join(parent, ".capture-"))
  const id = privateDirectory(path)
  try {
    return await run(path)
  } finally {
    check(privateDirectory(path) === id)
    check(
      !storageMounts([path]).some(
        (m) => m.path === path || m.path.startsWith(`${path}/`),
      ),
    )
    rmSync(path, { recursive: true })
  }
}
