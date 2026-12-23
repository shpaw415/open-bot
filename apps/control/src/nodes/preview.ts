import { createHash, randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { readBoundedBytes } from "../body-limit"
import { wakeableSessionRow } from "../delegations"
import { parsePreviewFramePath } from "../plugin-frame-proxy"
import { teamMode } from "../team"
import type { desktopCoordinator } from "./coordinator"
import { unavailable } from "./protocol"
import { sessionRows } from "./session-snapshot"

type Approval = {
  owner: string
  tokenHash: string
  generation: string
  thread: string
  sha256: string
}
type Grant = Approval & {
  login: string
  revision: number
  expiresAt: number
  token?: string
}
const endpoint = "/api/preview/frame"
const noStore = { "cache-control": "no-store" }
const frameHeaders = {
  ...noStore,
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
}
function deny(status = 403) {
  return Response.json(
    { error: "Preview unavailable" },
    { status, headers: noStore },
  )
}

// A single reviewed, self-contained document per owner. The URL is useful
// only to the approved dashboard login and cannot select a port or subpath.
export function previewPilot(
  db: Db,
  coordinator: Pick<
    ReturnType<typeof desktopCoordinator>,
    "preview" | "history" | "status"
  >,
  select: (owner: string) => string | null,
) {
  const grants = new Map<string, Grant>()
  let active = 0

  function valid(grant: Grant) {
    const { owner, thread, generation, tokenHash } = grant
    const session = db.sessionByHash(tokenHash)
    const user = db.userById(owner)
    return (
      grant.expiresAt > Date.now() &&
      session?.id === grant.login &&
      session.userId === owner &&
      session.expiresAt > Date.now() &&
      !!user &&
      !user.disabled &&
      !user.mustChangePassword &&
      teamMode(db) === "personal" &&
      !db.sandboxBySession(thread) &&
      select(owner) === generation &&
      db.placement.activeByGeneration(generation)?.revision ===
        grant.revision &&
      coordinator.status(grant).phase === "running"
    )
  }

  function approve({ owner, thread, generation, tokenHash, sha256 }: Approval) {
    const placement = db.placement.activeByGeneration(generation)
    const session = db.sessionByHash(tokenHash)
    if (
      !session ||
      placement?.owner !== owner ||
      !/^ses_[\w-]{1,128}$/.test(thread) ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      throw unavailable()
    const grant: Grant = {
      owner,
      thread,
      generation,
      tokenHash,
      sha256,
      revision: placement.revision,
      login: session.id,
      expiresAt: Math.min(Date.now() + 300000, session.expiresAt),
    }
    if (!valid(grant)) throw unavailable()
    for (const [key, entry] of grants)
      if (entry.expiresAt <= Date.now()) grants.delete(key)
    grants.set(owner, grant)
    return () => {
      if (grants.get(owner) === grant) grants.delete(owner)
    }
  }

  async function serve(
    req: Request,
    url: URL,
    tokenHash: string,
    port: number,
    holdOpen: () => void,
  ) {
    const host = `127.0.0.1:${port}`
    const origin = `http://${host}`
    const mint = req.method === "POST" && url.pathname === endpoint
    const frame = parsePreviewFramePath(url.pathname)
    const site = req.headers.get("sec-fetch-site")
    if (
      !port ||
      req.headers.get("host") !== host ||
      url.search ||
      req.headers.has("upgrade") ||
      req.headers.has("authorization") ||
      (site && site !== "same-origin" && site !== "none") ||
      (req.headers.has("origin") && req.headers.get("origin") !== origin) ||
      [...req.headers.keys()].some((k) => k.startsWith("x-open-bot-")) ||
      (mint
        ? csrfErrorForCookieMutation(req, url, origin) ||
          req.headers
            .get("content-type")
            ?.split(";")[0]
            .trim()
            .toLowerCase() !== "application/json"
        : !frame ||
          frame.raw !== "/" ||
          (req.method !== "GET" && req.method !== "HEAD"))
    )
      return deny()
    const session = tokenHash && db.sessionByHash(tokenHash)
    const grant = session && grants.get(session.userId)
    if (
      !grant ||
      grant.tokenHash !== tokenHash ||
      (!mint && grant.token !== frame?.token)
    )
      return deny(401)
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30000)])
    const current = () =>
      !signal.aborted && grants.get(grant.owner) === grant && valid(grant)
    // The dashboard interprets only 401 as expired. Its local probe must
    // also work while both body transfer slots are occupied.
    if (req.method === "HEAD") {
      try {
        return current()
          ? new Response(null, { headers: frameHeaders })
          : deny(401)
      } catch {
        return deny(401)
      }
    }
    if (active >= 2) return deny(503)
    active++
    try {
      if (!current()) return deny(401)
      holdOpen()
      if (mint) {
        let input: unknown
        try {
          const bytes = await readBoundedBytes(
            req,
            1024,
            undefined,
            undefined,
            signal,
          )
          input = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          )
        } catch {
          return deny(400)
        }
        if (
          !input ||
          typeof input !== "object" ||
          Object.keys(input).length !== 1 ||
          !("sessionId" in input) ||
          input.sessionId !== grant.thread ||
          !current()
        )
          return deny()
        const source = coordinator.history(grant, current)
        if (!source) return deny(503)
        const rows = sessionRows(
          db,
          await source.read({ kind: "sessions" }, signal),
        )
        const row = rows.find((row) => row.id === grant.thread)
        if (
          !row?.title?.trim() ||
          !wakeableSessionRow(row) ||
          !source.current()
        )
          return deny()
        grant.token ??= randomBytes(32).toString("base64url")
        return Response.json(
          {
            frameUrl: `${endpoint}/${grant.token}/`,
            expiresAt: grant.expiresAt,
          },
          { headers: noStore },
        )
      }
      const bytes = await coordinator.preview(grant, current, signal)
      if (
        createHash("sha256").update(bytes).digest("hex") !== grant.sha256 ||
        !current()
      )
        return deny(502)
      return new Response(bytes, { headers: frameHeaders })
    } catch {
      return deny(502)
    } finally {
      active--
    }
  }
  return {
    approve,
    serve,
    handles: (path: string) =>
      path === "/api/preview" || path.startsWith("/api/preview/"),
  }
}
