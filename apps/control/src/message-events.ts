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
  const replies = new Map<string, Reply>()
  function forget(key: string) {
    const reply = replies.get(key)
    if (!reply) return
    clearTimeout(reply.timer)
    clearTimeout(reply.expires)
    replies.delete(key)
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
      if (info ? info.id !== thread || !wakeableSessionRow(info) : !await ordinary(db, user, thread)) return
      if (!db.councilMemberBySession(user, thread)) await observeMessage(db, user, thread, name, "")
      return
    }
    const id = p.messageID ?? part?.messageID ?? info?.id
    if (typeof id !== "string" || !id) return
    const key = JSON.stringify([user, thread, id])
    const reply = replies.get(key)
    if (event.type === "message.updated" && info) {
      if (info.role !== "assistant" || info.summary) return
      if (!info.time?.completed && !info.error) {
        if (reply || !["message.received", "message.beforeRender", "message.stream", "message.error"].some(e => hasMessageEvent(db, user, e))) return
        if (replies.size >= 64) forget(replies.keys().next().value!)
        replies.set(key, { visible: ordinary(db, user, thread).catch(() => false), parts: new Map(), buffer: "", expires: setTimeout(() => forget(key), 15 * 60_000).unref() })
        return
      }
    }
    if (!reply) return
    const state = reply
    async function flush() {
      if (state.sending) await state.sending
      if (!await state.visible || !state.buffer) return
      const chunk = state.buffer
      state.buffer = ""
      state.sending = observeMessage(db, user, thread!, "message.stream", chunk, id!)
      await state.sending
    }
    if (event.type === "message.part.removed" && p.partID) state.parts.delete(p.partID)
    if (event.type === "message.removed") forget(key)
    if (event.type === "message.updated") {
      forget(key)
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
      forget(key)
      return
    }
    if (!delta) return
    state.buffer += delta
    if (!state.timer) state.timer = setTimeout(() => {
      if (replies.get(key) !== state) return
      void flush().finally(() => { state.timer = undefined })
    }, 250).unref()
  }
}
