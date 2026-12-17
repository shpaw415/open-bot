import type { Db } from "@open-bot/db"
import type { HubEvent } from "./events"
import { wakeableSessionRow } from "./delegations"
import { ordinaryMessageThread } from "./thread-queue"
import { displayMessage, hasMessageEvent, observeMessage } from "./message-middleware"

type Reply = {
  visible: Promise<boolean>
  parts: Map<string, string>
  buffer: string
  timer?: ReturnType<typeof setTimeout>
  sending?: Promise<void>
  expires: ReturnType<typeof setTimeout>
}

// Only live assistant text is eligible. Never replay transcript history on reconnect.
export function messageEvents(db: Db, emit: (user: string, event: HubEvent) => void,
  ordinary = ordinaryMessageThread) {
  const repliesByUser = new Map<string, Map<string, Reply>>()
  function userReplies(user: string): Map<string, Reply> {
    let map = repliesByUser.get(user)
    if (!map) {
      map = new Map()
      repliesByUser.set(user, map)
    }
    return map
  }
  function forget(user: string, key: string) {
    const map = repliesByUser.get(user)
    const reply = map?.get(key)
    if (!map || !reply) return
    clearTimeout(reply.timer)
    clearTimeout(reply.expires)
    map.delete(key)
    if (map.size === 0) repliesByUser.delete(user)
  }
  return async (user: string, event: HubEvent) => {
    const p = event.properties as {
      sessionID?: string; messageID?: string; partID?: string; field?: string; delta?: string
      info?: { id: string; sessionID?: string; role?: string; summary?: boolean; time?: { completed?: number }; error?: unknown }
      part?: { sessionID: string; messageID: string; id: string; type: string; text?: string; synthetic?: boolean; ignored?: boolean }
    } | undefined
    if (!p) return
    const { info, part } = p
    const session = event.type.startsWith("session.")
    const thread = session ? p.sessionID ?? info?.id : p.sessionID ?? part?.sessionID ?? info?.sessionID
    if (typeof thread !== "string" || !thread) return
    if (session) {
      const name = event.type === "session.created" ? "thread.created" : event.type === "session.deleted" ? "thread.deleted" : event.type === "session.idle" ? "thread.idle" : null
      if (!name || !hasMessageEvent(db, user, name)) return
      if (db.sandboxBySession?.(thread)) return
      if (info ? info.id !== thread || !wakeableSessionRow(info) : !await ordinary(db, user, thread)) return
      if (!db.councilMemberBySession(user, thread)) await observeMessage(db, user, thread, name, "")
      return
    }
    const id = p.messageID ?? part?.messageID ?? info?.id
    if (typeof id !== "string" || !id) return
    const key = JSON.stringify([thread, id])
    const map = repliesByUser.get(user)
    const reply = map?.get(key)
    if (event.type === "message.updated" && info) {
      if (info.role !== "assistant" || info.summary) return
      if (!info.time?.completed && !info.error) {
        if (reply || !["message.received", "message.beforeRender", "message.stream", "message.error"].some(e => hasMessageEvent(db, user, e))) return
        const bucket = userReplies(user)
        if (bucket.size >= 64) forget(user, bucket.keys().next().value!)
        bucket.set(key, { visible: ordinary(db, user, thread).catch(() => false), parts: new Map(), buffer: "", expires: setTimeout(() => forget(user, key), 15 * 60_000).unref() })
        return
      }
      if (!reply && info.error && hasMessageEvent(db, user, "message.error")) {
        if (await ordinary(db, user, thread).catch(() => false)) {
          await observeMessage(db, user, thread, "message.error", "", id)
        }
        return
      }
    }
    if (!reply) return
    const state = reply
    function flush(): Promise<void> {
      const prev = state.sending ?? Promise.resolve()
      const next = prev.catch(() => {}).then(async () => {
        if (!await state.visible || !state.buffer) return
        const chunk = state.buffer
        state.buffer = ""
        await observeMessage(db, user, thread!, "message.stream", chunk, id!)
      })
      state.sending = next
      return next
    }
    function scheduleFlush() {
      if (state.timer || !state.buffer) return
      state.timer = setTimeout(() => {
        if (repliesByUser.get(user)?.get(key) !== state) return
        void flush().finally(() => {
          state.timer = undefined
          if (repliesByUser.get(user)?.get(key) === state && state.buffer) {
            scheduleFlush()
          }
        })
      }, 250).unref()
    }
    if (event.type === "message.part.removed" && p.partID) state.parts.delete(p.partID)
    if (event.type === "message.removed") forget(user, key)
    if (event.type === "message.updated") {
      forget(user, key)
      if (!await state.visible) return
      await flush()
      if (info?.error) return observeMessage(db, user, thread, "message.error", "", id)
      const text = [...state.parts.values()].join("\n")
      if (!text.trim()) return
      const change = await displayMessage(db, user, thread, id, text)
      if (change) emit(user, {type:"middleware.display", properties:{ thread, id, ...change }})
      await observeMessage(db, user, thread, "message.received", text, id)
      return
    }
    let delta = ""
    if (event.type === "message.part.updated" && part?.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string") {
      const old = state.parts.get(part.id) ?? ""
      if (part.text.startsWith(old)) delta = part.text.slice(old.length)
      state.parts.set(part.id, part.text)
    } else if (event.type === "message.part.delta" && p.field === "text" && p.partID && state.parts.has(p.partID) && typeof p.delta === "string") {
      delta = p.delta
      state.parts.set(p.partID, state.parts.get(p.partID)! + delta)
    } else return
    if (state.parts.size > 128 || state.buffer.length + delta.length > 256000 || [...state.parts.values()].reduce((n,t) => n + t.length, 0) > 256000) {
      forget(user, key)
      return
    }
    if (!delta) return
    state.buffer += delta
    scheduleFlush()
  }
}
