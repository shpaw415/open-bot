import type { Db } from "@open-bot/db"
import { type PluginManifest, SERVICE_SOURCE_MAX } from "@open-bot/plugin-kit"
import { HttpError } from "../http-error"
import { sha256 } from "../passwords"
import { teamMode } from "../team"

export function approvedWorker(
  db: Db,
  id: string,
  version: string,
  entry: string,
  source: string,
) {
  if (
    !source?.trim() ||
    Buffer.byteLength(source) > SERVICE_SOURCE_MAX ||
    teamMode(db) === "team"
  )
    return false
  const pin = `${id}@${version}/${entry}=${sha256(source)}`
  return (process.env.OPEN_BOT_SERVICE_WORKERS ?? "")
    .split(",")
    .some((value) => value.trim() === pin)
}

export function freezeWorkers(
  db: Db,
  manifest: PluginManifest,
  files: { name: string; content: string; exec?: boolean }[],
) {
  const sources: Record<string, string> = {}
  for (const service of manifest.services?.exports ?? []) {
    const file = files.find((f) => f.name === service.entry)
    if (
      !file ||
      file.exec !== false ||
      !approvedWorker(
        db,
        manifest.id,
        manifest.version,
        service.entry,
        file.content,
      )
    )
      throw new HttpError(
        403,
        `Service worker ${service.entry} needs an exact operator-approved source pin on a personal instance`,
        "service_not_approved",
      )
    sources[service.entry] = file.content
  }
  return sources
}
