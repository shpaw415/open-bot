import { reactReceipt, verifyReceipt } from "./plugin-react"
import type { Db } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import type { PluginToolFile } from "./docker"
import { HttpError } from "./http-error"
import { sha256 } from "./passwords"

export type FrozenPlugin = {
  reactUi?: import("@open-bot/db").PluginAppliedLog["reactUi"]
  manifest: PluginManifest
  files: PluginToolFile[]
  guide: string | null
}

export function frozenPlugin(
  db: Db,
  ref: string,
  id: string,
  version: string,
): FrozenPlugin {
  const raw =
    typeof ref === "string" &&
    /^[a-f0-9]{64}$/.test(ref) &&
    db.getSetting(`pack_snapshot:${ref}`)
  const data = raw && sha256(raw) === ref && (JSON.parse(raw) as FrozenPlugin)
  if (!data || data.manifest.id !== id || data.manifest.version !== version)
    throw new HttpError(
      409,
      `Missing or mismatched plugin snapshot: ${id}@${version}`,
      "pack_snapshot",
    )
  if (data.manifest.dashboard?.pages?.uiRuntime)
    verifyReceipt(
      data.reactUi,
      reactReceipt(data.manifest, data.files, undefined, data.reactUi?.runtimeDigest),
    )
  return data
}

// Keep retired installs locked: enabling a private payload after the last
// grant ended must go through reconciliation, never the personal toggle.
// What a pack is to an install now — held, or released by a removed pack and
// so removable — is `packHold` in pack-state.ts, which reads the catalog.
export type ManagedPlugin = {
  settings?: import("./pack-plugins").PackPlugin["settings"]
  snapshot?: string
  artifact?: string | null
  personalEnabled?: boolean
  retired?: boolean
}

export function managedPlugin(
  db: Db,
  userId: string,
  id: string,
): ManagedPlugin | null {
  const raw = db.getSetting(`pack_plugin:${userId}:${id}`)
  return raw ? JSON.parse(raw) : null
}

export function saveManagedPlugin(
  db: Db,
  userId: string,
  id: string,
  value: ManagedPlugin | null,
) {
  db.setSetting(
    `pack_plugin:${userId}:${id}`,
    value ? JSON.stringify(value) : "",
  )
}

// Share the queue with personal installs, toggles and background updates.
const tails = new Map<string, Promise<void>>()
export async function serializePlugins<T>(
  userId: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(userId)
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  tails.set(userId, next)
  try {
    if (previous) await previous
    return await run()
  } finally {
    release()
    if (tails.get(userId) === next) tails.delete(userId)
  }
}

export const packSync = Symbol("pack sync")
