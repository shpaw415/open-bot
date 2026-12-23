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

// Fail the whole snapshot instead of letting the browser reconcile a partial
// list as a deletion. A message response must belong to the requested thread.
export function messagesFor(value: unknown, session: string): unknown[] {
  if (!Array.isArray(value) || value.length > 100000) throw unavailable()
  const ids = new Set<string>()
  for (const row of value) {
    const id = row?.info?.id
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 256 ||
      ids.has(id) ||
      row.info.sessionID !== session ||
      (row.info.role !== "user" && row.info.role !== "assistant") ||
      !Array.isArray(row.parts)
    )
      throw unavailable()
    for (const part of row.parts) {
      if (
        !part ||
        typeof part !== "object" ||
        Array.isArray(part) ||
        typeof part.type !== "string" ||
        !part.type.trim() ||
        (part.type === "text" && typeof part.text !== "string") ||
        (part.type === "reasoning" && typeof part.text !== "string") ||
        (part.sessionID !== undefined && part.sessionID !== session) ||
        (part.messageID !== undefined && part.messageID !== id)
      )
        throw unavailable()
    }
    ids.add(id)
  }
  return value
}
