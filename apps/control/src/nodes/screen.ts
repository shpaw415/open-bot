import type { Db } from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { readBoundedBytes } from "../body-limit"
import {
  DISPLAY_MAX,
  DISPLAY_MIN,
  rfbPortFor,
  screenSessionId,
  vncViewPath,
} from "../screens"
import { teamMode } from "../team"
import type { desktopCoordinator } from "./coordinator"
import { unavailable } from "./protocol"
import { type ScreenSocket, screenSocket } from "./screen-socket"

type Approval = {
  owner: string
  generation: string
  tokenHash: string
  thread: string
  display: number
  // Trusted host evidence for the live, exclusively held thread/display
  // binding. A database record by itself is never sufficient.
  holdId: () => string | null
}
type Grant = Approval & {
  active: boolean
  hold: string
  id: string
  login: string
  expires: number
  socket?: ScreenSocket
}

const view = "/desktop/view/"
const api = "/api/desktop/screen"
const mime = new Map(
  Object.entries({
    html: "text/html",
    js: "text/javascript",
    css: "text/css",
    json: "application/json",
    png: "image/png",
    svg: "image/svg+xml",
    ttf: "font/ttf",
    woff: "font/woff",
    oga: "audio/ogg",
    mp3: "audio/mpeg",
  }),
)

function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  })
}
const denied = () => json({ error: "Assigned screen unavailable" }, 403)

export function screenPilot(
  db: Db,
  coordinator: Pick<ReturnType<typeof desktopCoordinator>, "screen">,
  generationFor: (owner: string) => string | null,
  viewer: ReadonlyMap<string, Uint8Array>,
) {
  // Serve only an operator-supplied snapshot of the patched noVNC tree.
  // Never run JavaScript from a workload on the dashboard origin.
  const files = new Map<
    string,
    { type: string; body: Uint8Array<ArrayBuffer> }
  >()
  for (const [name, bytes] of viewer) {
    if (
      name !== "vnc.html" &&
      !/^(app|core|vendor)\/[a-zA-Z0-9_./-]+\.(js|css|json|png|svg|ttf|woff|mp3|oga)$/.test(
        name,
      )
    )
      continue
    const type = mime.get(name.split(".").at(-1) ?? "")
    if (type) files.set(view + name, { type, body: new Uint8Array(bytes) })
  }
  if (!files.has(`${view}vnc.html`)) throw unavailable()
  const grants = new Map<
    string,
    { grant: Grant; source: NonNullable<ReturnType<typeof coordinator.screen>> }
  >()
  let sockets = 0
  function revoke(grant: Grant) {
    if (grants.get(grant.owner)?.grant !== grant) return
    grant.active = false
    grants.delete(grant.owner)
    // A route check can run inside the HTTP parser's write callback.
    if (grant.socket) queueMicrotask(grant.socket.close)
  }

  function valid(grant: Grant) {
    const { owner, thread, display, generation, tokenHash } = grant
    const session = db.sessionByHash(tokenHash)
    const user = db.userById(owner)
    const row = db.threadScreen(owner, thread)
    return (
      session?.id === grant.login &&
      session.userId === owner &&
      session.expiresAt > Date.now() &&
      grant.expires > Date.now() &&
      !!user &&
      !user.disabled &&
      !user.mustChangePassword &&
      teamMode(db) === "personal" &&
      generationFor(owner) === generation &&
      !db.sandboxBySession(thread) &&
      !db.councilMemberBySession(owner, thread) &&
      row?.display === display &&
      row.rfbPort === rfbPortFor(display) &&
      !db
        .threadScreens(owner)
        .some(
          (other) =>
            other.sessionId !== thread &&
            (other.display === display || other.rfbPort === row.rfbPort),
        ) &&
      grant.holdId() === grant.hold
    )
  }

  function approve(input: Approval) {
    const { owner, thread, display, tokenHash } = input
    const session = db.sessionByHash(tokenHash)
    if (
      !session ||
      !thread.startsWith("ses_") ||
      thread.length <= 4 ||
      screenSessionId(thread) !== thread ||
      !Number.isInteger(display) ||
      display < DISPLAY_MIN ||
      display > DISPLAY_MAX
    )
      throw unavailable()
    const hold = input.holdId()
    if (typeof hold !== "string" || !hold.trim()) throw unavailable()
    const grant: Grant = {
      ...input,
      hold,
      active: true,
      id: crypto.randomUUID(),
      login: session.id,
      expires: Math.min(session.expiresAt, Date.now() + 300000),
    }
    const source = coordinator.screen(
      grant,
      () => grant.active && valid(grant),
      () => revoke(grant),
    )
    if (!source) throw unavailable()
    for (const { grant: previous } of grants.values()) {
      if (previous.owner === owner || previous.expires <= Date.now())
        revoke(previous)
    }
    grants.set(owner, { grant, source })
    return () => revoke(grant)
  }

  async function serve(
    req: Request,
    url: URL,
    tokenHash: string,
    port: number,
    upgrade: (socket: ScreenSocket) => boolean,
  ) {
    const host = `127.0.0.1:${port}`
    const origin = `http://${host}`
    const path = url.pathname
    try {
      if (
        !port ||
        req.headers.get("host") !== host ||
        req.headers.has("authorization") ||
        (req.headers.has("origin") && req.headers.get("origin") !== origin) ||
        csrfErrorForCookieMutation(req, url, origin)
      )
        return denied()
      const login = tokenHash && db.sessionByHash(tokenHash)
      if (!login) return json({ error: "unauthorized" }, 401)
      const entry = grants.get(login.userId)
      if (
        !entry ||
        entry.grant.tokenHash !== tokenHash ||
        !entry.source.current()
      )
        return denied()
      const { grant, source } = entry
      const { thread, id } = grant
      if (req.headers.has("upgrade")) {
        if (
          req.method !== "GET" ||
          req.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
          req.headers.get("origin") !== origin ||
          path !== `${view}websockify` ||
          url.search !== `?token=${id}` ||
          req.headers.has("sec-websocket-protocol")
        )
          return denied()
        if (grant.socket || sockets >= 4)
          return json({ error: "Screen busy" }, 409)
        const socket = screenSocket(source, thread, () => {
          grant.socket = undefined
          sockets--
        })
        grant.socket = socket
        sockets++
        try {
          if (upgrade(socket)) return undefined
        } catch {
          /* release the reservation on failed upgrades */
        }
        socket.close()
        return denied()
      }
      if (req.method === "GET") {
        if (path === "/api/desktop" && !url.search)
          return json({ phase: "running", error: null })
        if (path === `${api}/hold` && url.search === `?sessionId=${thread}`)
          return json({ sessionId: thread, held: true })
        const file = files.get(path)
        if (!file) return denied()
        if (path === `${view}vnc.html`) {
          const params = url.searchParams
          if (
            params.size !== 4 ||
            params.get("path") !== vncViewPath(id) ||
            params.get("autoconnect") !== "1" ||
            !["0", "1"].includes(params.get("view_only") ?? "") ||
            !["off", "scale"].includes(params.get("resize") ?? "")
          )
            return denied()
        }
        return new Response(file.body, {
          headers: {
            "content-type": file.type,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "content-security-policy": `default-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://${host}/desktop/view/websockify`,
          },
        })
      }
      if (
        req.method !== "POST" ||
        path !== api ||
        url.search ||
        req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
          "application/json"
      )
        return denied()
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(5000)])
      const bytes = await readBoundedBytes(
        req,
        1024,
        undefined,
        undefined,
        signal,
      )
      const body = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      )
      if (
        body?.sessionId !== thread ||
        Object.keys(body).length !== 1 ||
        signal.aborted ||
        !source.current()
      )
        return denied()
      return json({ sessionId: thread, path: vncViewPath(id), held: true })
    } catch {
      return denied()
    }
  }
  return {
    approve,
    activeThread(owner: string) {
      const entry = grants.get(owner)
      try {
        return entry?.source.current() ? entry.grant.thread : null
      } catch {
        return null
      }
    },
    serve,
    handles: isDesktopPath,
  }
}

export function isDesktopPath(path: string) {
  return (
    /^\/api\/threads\/[^/]+\/screen(?:\/release)?$/.test(path) ||
    path === "/api/desktop" ||
    path.startsWith("/api/desktop/") ||
    path.startsWith("/desktop/")
  )
}
