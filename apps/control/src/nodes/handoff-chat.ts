import type { Db } from "@open-bot/db"
import { waitingForAnswer } from "../agent-questions"
import { wakeableSessionRow } from "../delegations"
import { sha256 } from "../passwords"
import { unavailable } from "./protocol"
import type { HistoryQuery } from "./service-http"
import { messagesFor, sessionRows, sessionStatus } from "./session-snapshot"

export function checkHandoffThread(thread: unknown): asserts thread is string {
  if (typeof thread !== "string" || !/^ses_[\w-]{1,128}$/.test(thread))
    throw unavailable()
}

export function handoffThreadReady(db: Db, owner: string, thread: string) {
  const deletion = db.threadDeletion(owner)
  if (
    deletion?.expiresAt === null &&
    deletion.ids.includes(thread, deletion.done)
  )
    return false
  return (
    !db.sandboxBySession(thread) &&
    !db.councilMemberBySession(owner, thread) &&
    !waitingForAnswer(db.threadQuestion(owner, thread)?.state) &&
    db.threadQueueHeadId(owner, thread) === null
  )
}

// The operator keeps only this digest. Preserve message order, part content
// and metadata. Even a different serialization order may require review.
export async function chatFingerprint(
  db: Db,
  owner: string,
  source: string,
  thread: string,
  current: () => boolean,
  read: (query: HistoryQuery) => Promise<unknown>,
) {
  checkHandoffThread(thread)
  function check() {
    if (!current()) throw unavailable()
  }
  async function idle() {
    check()
    const status = sessionStatus(db, await read({ kind: "status" }))
    if (Object.hasOwn(status, thread) && status[thread].type !== "idle")
      throw unavailable()
    check()
  }
  check()
  const row = sessionRows(db, await read({ kind: "sessions" })).find(
    (row) => row.id === thread,
  )
  if (!row?.title?.trim() || !wakeableSessionRow(row)) throw unavailable()
  await idle()
  const data = await read({ kind: "messages", session: thread })
  const messages = messagesFor(data, thread) as {
    info: {
      id: string
      role: string
      parentID?: unknown
      summary?: unknown
      error?: unknown
      finish?: unknown
      time?: { completed?: unknown }
    }
    parts: {
      type: string
      text?: string
      synthetic?: unknown
      ignored?: unknown
    }[]
  }[]
  // Empty shells and tool-only responses cannot witness a text exchange.
  const hasText = (message: (typeof messages)[number]) =>
    // User messages may carry ordinary diff metadata in summary.
    (message.info.role === "user"
      ? message.info.summary !== true
      : !message.info.summary) &&
    message.parts.some(
      (part) =>
        part.type === "text" &&
        !part.synthetic &&
        !part.ignored &&
        part.text?.trim(),
    )
  let user: (typeof messages)[number] | undefined
  for (const message of messages) {
    if (message.info.role === "user") user = message
  }
  const last = messages.at(-1)
  // An idle status can arrive before the final message update.
  if (
    !user ||
    !hasText(user) ||
    last?.info.role !== "assistant" ||
    last.info.parentID !== user.info.id ||
    last.info.error != null ||
    last.info.finish !== "stop" ||
    !Number.isFinite(last.info.time?.completed) ||
    !hasText(last)
  )
    throw unavailable()
  await idle()
  const digest = sha256(
    JSON.stringify(["ob-handoff-chat-v1", owner, source, thread, messages]),
  )
  check()
  return digest
}
