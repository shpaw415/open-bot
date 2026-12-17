import type { Db } from "@open-bot/db"
import { desktopPhase, endpoint } from "./docker"
import { ensurePluginPageServer, pageStateFor } from "./plugin-pages"

const MAX_REPLY_BYTES = 64 * 1024

export async function postMiddleware(
  db: Db,
  userId: string,
  pluginId: string,
  installId: string,
  payload: { event: string; threadId: string; text: string; messageId?: string },
  signal: AbortSignal,
  stillGranted: () => boolean = () => true,
): Promise<unknown> {
  const { event, threadId, text, messageId } = payload
  function authorized() {
    signal.throwIfAborted()
    const row = db.installedPlugin(userId, pluginId)
    const permissions = row?.manifest.permissions as
      | { messages?: { read?: boolean; events?: unknown } }
      | undefined
    const messages = permissions?.messages
    if (
      !stillGranted() || !row?.enabled || row.id !== installId || row.userId !== userId ||
      row.pluginId !== pluginId || messages?.read !== true ||
      !Array.isArray(messages.events) || !messages.events.includes(event)
    ) throw new Error("Message middleware is not authorized")
    return row
  }

  authorized()
  // Startup is shared with other callers. Stop waiting on abort without
  // cancelling their start or allowing a late completion to send a message.
  const cancelled = Promise.withResolvers<never>()
  cancelled.promise.catch(() => {})
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  const wait = <T>(work: Promise<T>) => {
    work.catch(() => {})
    return Promise.race([work, cancelled.promise])
  }
  try {
    if ((await wait(desktopPhase(userId))) !== "running")
      throw new Error("Desktop is not running")
    const port = await wait(ensurePluginPageServer(userId, authorized()))
    authorized()
    const state = pageStateFor(userId, pluginId)
    if (!state?.token || state.port !== port) throw new Error("Page unavailable")
    const base = await wait(endpoint(userId, "opencode", port))
    function checkTarget() {
      authorized()
      if (pageStateFor(userId, pluginId) !== state)
        throw new Error("Page server changed")
    }
    checkTarget()
    const response = await wait(fetch(new URL("/openbot/messages", base), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-open-bot-page-token": state.token,
        "x-open-bot-middleware": "1",
      },
      body: JSON.stringify({ event, threadId, text, messageId }),
      redirect: "manual",
      signal,
    }))
    const reader = response.body?.getReader()
    try {
      checkTarget()
      if (!response.ok || !reader) throw new Error("Middleware request failed")
      const bytes = new Uint8Array(MAX_REPLY_BYTES)
      let size = 0
      while (true) {
        const chunk = await wait(reader.read())
        checkTarget()
        if (chunk.done) break
        if (size + chunk.value.byteLength > MAX_REPLY_BYTES)
          throw new Error("Middleware reply too large")
        bytes.set(chunk.value, size)
        size += chunk.value.byteLength
      }
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)))
    } finally {
      void reader?.cancel().catch(() => {})
    }
  } finally {
    signal.removeEventListener("abort", abort)
  }
}
