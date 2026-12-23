import type { Db } from "@open-bot/db"
import { parseSessionStatusMap } from "../session-state"
import { unavailable } from "./protocol"

const sessionId = /^ses_[\w-]{1,128}$/
const maxSessions = 10000

function checkIds(db: Db, ids: string[]) {
  if (ids.length > maxSessions || new Set(ids).size !== ids.length)
    throw unavailable()
  for (const id of ids) {
    if (typeof id !== "string" || !sessionId.test(id)) throw unavailable()
  }
  if (db.containsSandboxSession(ids)) throw unavailable()
}

export function sessionStatus(db: Db, value: unknown) {
  const status = parseSessionStatusMap(value)
  if (!status) throw unavailable()
  checkIds(db, Object.keys(status))
  return status
}

export function sessionRows(db: Db, value: unknown) {
  if (!Array.isArray(value) || value.length > maxSessions) throw unavailable()
  const ids: string[] = []
  for (const row of value) {
    if (
      !row ||
      (row.title !== undefined && typeof row.title !== "string") ||
      (row.parentID !== undefined &&
        (typeof row.parentID !== "string" || !sessionId.test(row.parentID))) ||
      (row.time !== undefined &&
        (!row.time ||
          typeof row.time !== "object" ||
          Array.isArray(row.time) ||
          (row.time.created !== undefined &&
            !Number.isFinite(row.time.created)) ||
          (row.time.updated !== undefined &&
            !Number.isFinite(row.time.updated))))
    )
      throw unavailable()
    ids.push(row.id)
  }
  checkIds(db, ids)
  return value as { id: string; title?: string; parentID?: string }[]
}
