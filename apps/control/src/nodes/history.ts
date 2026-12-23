import type { Db } from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { pageMessages, parseMessagePageQuery } from "../messages-page"
import { readSyncRequest, syncMessages } from "../messages-sync"
import { trimDashboardMessages } from "../messages-trim"
import { parseSessionStatusMap } from "../session-state"
import type { HistoryQuery } from "./chat-http"
import type { desktopCoordinator } from "./coordinator"
import { desktopEventHub } from "./event-hub"
import { unavailable } from "./protocol"

const sessionId = /^ses_[\w-]{1,128}$/
const maxSessions = 10000

function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

function queryFor(req: Request, url: URL): HistoryQuery | null {
  const path = url.pathname
  const messages =
    /^\/api\/opencode\/session\/(ses_[\w-]{1,128})\/message(\/sync)?$/.exec(
      path,
    )
  if (req.method === "POST" && messages?.[2] && !url.search)
    return { kind: "messages", session: messages[1] }
  if (req.method !== "GET") return null
  for (const key of url.searchParams.keys()) {
    if (url.searchParams.getAll(key).length !== 1) return null
    if (key === "passive" && url.searchParams.get(key) === "1") continue
    if (messages && (key === "limit" || key === "before")) continue
    return null
  }
  if (path === "/api/opencode/session") return { kind: "sessions" }
  if (path === "/api/opencode/session/status") return { kind: "status" }
  if (messages && !messages[2])
    return { kind: "messages", session: messages[1] }
  return null
}

// Fail the whole snapshot instead of letting the browser reconcile a partial
// list as a deletion. A message response must belong to the requested thread.
function messagesFor(value: unknown, session: string): unknown[] {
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

function sessionsFor(db: Db, kind: "sessions" | "status", value: unknown) {
  let ids: string[]
  if (kind === "status") {
    const status = parseSessionStatusMap(value)
    if (!status) throw unavailable()
    ids = Object.keys(status)
  } else {
    if (!Array.isArray(value) || value.length > maxSessions) throw unavailable()
    ids = []
    for (const row of value) {
      if (
        !row ||
        (row.title !== undefined && typeof row.title !== "string") ||
        (row.parentID !== undefined &&
          (typeof row.parentID !== "string" ||
            !sessionId.test(row.parentID))) ||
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
  }
  if (ids.length > maxSessions || new Set(ids).size !== ids.length)
    throw unavailable()
  for (const id of ids) {
    if (typeof id !== "string" || !sessionId.test(id)) throw unavailable()
  }
  if (db.containsSandboxSession(ids)) throw unavailable()
  return value
}

// One isolated control server shares the exact owner selection and event hub.
// Intercept the entire OpenCode namespace so no miss can fall through to a
// local daemon, including while a desktop moves or a grant is withdrawn.
export function desktopHistory(
  db: Db,
  coordinator: Pick<
    ReturnType<typeof desktopCoordinator>,
    "events" | "history"
  >,
  generationFor: (owner: string) => string | null,
) {
  const hub = desktopEventHub(db, coordinator, generationFor)
  let active = 0
  async function serve(
    req: Request,
    url: URL,
    tokenHash: string,
    origin: string,
    holdOpen: () => void,
  ) {
    const session = tokenHash && db.sessionByHash(tokenHash)
    if (!session || session.expiresAt <= Date.now())
      return json({ error: "unauthorized" }, 401)
    const { userId: owner, id: loginId } = session
    const query = queryFor(req, url)
    if (!query) return json({ error: "unsupported history request" }, 400)
    if (csrfErrorForCookieMutation(req, url, origin))
      return json({ error: "forbidden" }, 403)
    if (active >= 4) return json({ error: "history busy" }, 503)
    active++
    try {
      const thread = query.kind === "messages" ? query.session : null
      const generation = generationFor(owner)
      if (!generation) return json({ error: "desktop unavailable" }, 503)
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30000)])
      function authorized() {
        if (signal.aborted || generationFor(owner) !== generation) return false
        const current = db.sessionByHash(tokenHash)
        const user = db.userById(owner)
        return (
          current?.userId === owner &&
          current.id === loginId &&
          current.expiresAt > Date.now() &&
          !!user &&
          !user.disabled &&
          !user.mustChangePassword &&
          !(thread && db.sandboxBySession(thread))
        )
      }
      if (!authorized()) return json({ error: "forbidden" }, 403)

      const source = coordinator.history({ owner, generation }, authorized)
      if (!source) return json({ error: "desktop_asleep" }, 503)
      holdOpen()
      const sync =
        req.method === "POST" ? await readSyncRequest(req, signal) : null
      if (sync instanceof Response) return sync
      if (!source.current()) throw unavailable()
      const value = await source.read(query, signal)
      if (!source.current()) throw unavailable()
      if (query.kind !== "messages")
        return json(sessionsFor(db, query.kind, value))
      const messages = messagesFor(value, query.session)
      const live = hub.harnessSteps(owner)
      if (sync) {
        const outcome = db.threadScreenOutcome(owner, query.session)
        const reply = await syncMessages(
          messages,
          sync,
          outcome ? { stamp: outcome.stamp, kind: outcome.kind } : null,
          live,
        )
        if (!source.current()) throw unavailable()
        return json(reply)
      }
      const paging = parseMessagePageQuery(url.searchParams)
      if (!paging) return json(trimDashboardMessages(messages, undefined, live))
      const page = pageMessages(messages, paging)
      if (!page)
        return json(
          { error: "unknown before cursor", code: "message_cursor_unknown" },
          400,
        )
      return json({
        ...page,
        messages: trimDashboardMessages(page.messages, undefined, live),
      })
    } catch {
      // A 404/410 on sync instructs browser storage to erase its local copy.
      // A failed node read never proves that a conversation was deleted.
      return json({ error: "history unavailable" }, 502)
    } finally {
      active--
    }
  }
  return { db, hub, serve }
}
