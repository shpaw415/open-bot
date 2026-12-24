import { readBoundedBytes } from "../body-limit"
import {
  type FleetAssets,
  fleetBrowser,
  fleetPost,
  sessionHash,
} from "./fleet-browser"
import { fields, parseOperatorJson } from "./operator-files"
import { unavailable } from "./protocol"
import { type TeamNotes, teamNoteBinding } from "./team-memory"

type Login = {
  binding: ReturnType<typeof teamNoteBinding>
  key: string
  busy: boolean
  lifetime: AbortController
}
const registered = new WeakSet<TeamNotes>()
const headers = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
}
const empty = (status: number) => new Response(null, { status, headers })

// Trusted operator entry point. Team leases are short and never enter the
// personal desktop inventory. Closing the listener does not release storage.
export function teamDashboard(
  handles: readonly TeamNotes[],
  assets: FleetAssets,
  signal: AbortSignal,
) {
  if (signal.aborted || !handles.length || handles.length > 32)
    throw unavailable()
  const logins = new Map<string, Login>()
  const owners = new Set<string>()
  for (const handle of handles) {
    const binding = teamNoteBinding(handle, handles[0])
    const { sessionTokenHash, owner } = binding
    if (
      registered.has(handle) ||
      owners.has(owner) ||
      logins.has(sessionTokenHash)
    )
      throw unavailable()
    try {
      binding.projects()
    } catch {
      throw unavailable()
    }
    owners.add(owner)
    logins.set(sessionTokenHash, {
      binding,
      key: crypto.randomUUID(),
      busy: false,
      lifetime: new AbortController(),
    })
  }
  const teamAssets = { ...assets, team: true }
  // Even a disconnect after dispatch can mean that creation succeeded.
  // Keep names spent across all editors in this exercise.
  const spent = new Set<string>()
  function current(login: Login) {
    if (signal.aborted || login.lifetime.signal.aborted) return null
    try {
      return login.binding.projects()
    } catch {
      login.lifetime.abort()
      logins.delete(login.binding.sessionTokenHash)
      return null
    }
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 25,
    maxRequestBodySize: 65536,
    error: () => empty(503),
    async fetch(req, listener) {
      const host = `127.0.0.1:${listener.port}`
      const origin = `http://${host}`
      const url = new URL(req.url)
      if (
        req.headers.get("host") !== host ||
        url.origin !== origin ||
        url.search ||
        req.headers.has("authorization")
      )
        return empty(403)
      const hash = sessionHash(req)
      const login = hash && logins.get(hash)
      if (!login) return empty(401)
      const projects = current(login)
      if (!projects) return empty(403)
      if (req.method === "GET" || url.pathname === "/fleet/session") {
        const result = fleetBrowser(teamAssets, login.key, req, url, origin)
        return result instanceof Response ? result : empty(403)
      }
      if (!fleetPost(req, origin, login.key)) return empty(403)
      if (url.pathname === "/fleet/projects")
        return Response.json(
          login.binding.discover
            ? projects.map((project) => ({ ...project, discover: true }))
            : projects,
          { headers },
        )
      const create = url.pathname === "/fleet/create"
      const file = url.pathname === "/fleet/project-file"
      const discover = url.pathname === "/fleet/notes"
      if (!file && !create && !discover && url.pathname !== "/fleet/read")
        return empty(404)
      if (req.headers.get("content-type") !== "application/json")
        return empty(400)
      if (login.busy) return empty(409)
      login.busy = true
      const operation = AbortSignal.any([
        signal,
        req.signal,
        login.lifetime.signal,
        AbortSignal.timeout(20000),
      ])
      try {
        const body = parseOperatorJson(
          await readBoundedBytes(req, 65536, undefined, undefined, operation),
        ) as Record<string, unknown>
        fields(
          body,
          discover
            ? ["id", "query"]
            : create
              ? ["id", "name", "text"]
              : ["id", "name"],
        )
        const { id, name, text } = body
        const project = current(login)?.find((project) => project.id === id)
        if (!project || (create && project.readOnly) || operation.aborted)
          return empty(403)
        if (file) {
          if (
            typeof name !== "string" ||
            !project.files?.includes(name) ||
            !login.binding.file
          )
            return empty(403)
          const content = await login.binding.file(project.id, name, operation)
          if (!current(login) || operation.aborted) return empty(403)
          return Response.json({ text: content }, { headers })
        }
        if (discover) {
          if (!login.binding.discover) return empty(403)
          if (typeof body.query !== "string") return empty(400)
          const names = await login.binding.discover(
            project.id,
            body.query,
            operation,
          )
          if (!current(login) || operation.aborted) return empty(403)
          return Response.json({ names }, { headers })
        }
        if (
          typeof name !== "string" ||
          !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)
        )
          return empty(400)
        let content: string | undefined
        if (create) {
          if (
            typeof text !== "string" ||
            !text.trim() ||
            Buffer.byteLength(text) > 8192 ||
            /\p{Surrogate}/u.test(text)
          )
            return empty(400)
          const key = JSON.stringify([id, name])
          if (spent.has(key) || spent.size >= 256) return empty(409)
          spent.add(key)
          content = text
        }
        const result = await login.binding.perform(
          project.id,
          name,
          operation,
          content,
        )
        if (!current(login) || operation.aborted) return empty(403)
        return create
          ? empty(204)
          : Response.json({ text: result }, { headers })
      } catch {
        return empty(current(login) ? 400 : 403)
      } finally {
        login.busy = false
      }
    },
  })
  for (const handle of handles) registered.add(handle)
  const closed = Promise.withResolvers<void>()
  const timer = setInterval(() => {
    // The supervisor already renews each placement. Avoid scanning all
    // project memberships again on every idle timer tick.
    for (const login of logins.values()) {
      if (login.binding.signal.aborted) {
        login.lifetime.abort()
        logins.delete(login.binding.sessionTokenHash)
      }
    }
    if (!logins.size) void close()
  }, 500)
  let stopped = false
  function close() {
    if (!stopped) {
      stopped = true
      clearInterval(timer)
      signal.removeEventListener("abort", close)
      for (const login of logins.values()) login.lifetime.abort()
      logins.clear()
      void server.stop(true).then(closed.resolve, closed.reject)
    }
    return closed.promise
  }
  signal.addEventListener("abort", close, { once: true })
  if (signal.aborted) void close()
  return { port: server.port, close, closed: closed.promise }
}
