import { createHash, randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
import { csrfErrorForCookieMutation } from "../backup-api"
import { readBoundedBytes } from "../body-limit"
import { teamMode } from "../team"
import type { desktopCoordinator } from "./coordinator"
import { unavailable } from "./protocol"

export type FrameApproval = {
  owner: string
  tokenHash: string
  generation: string
  sha256: string
}
type Grant<T> = FrameApproval & {
  binding: T
  login: string
  revision: number
  expiresAt: number
  token?: string
}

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
export function unavailableReport(req: Request, status: number) {
  const french = req.headers
    .get("accept-language")
    ?.toLowerCase()
    .startsWith("fr")
  const message = french
    ? "Rapport indisponible. Utilisez Actualiser dans le tableau de bord pour réessayer."
    : "Report unavailable. Select Refresh in the dashboard to try again."
  return new Response(
    `<!doctype html><html lang="${french ? "fr" : "en"}"><meta charset="utf-8"><p>${message}</p></html>`,
    { status, headers: frameHeaders },
  )
}

function deny(status = 403) {
  return Response.json(
    { error: "Frame unavailable" },
    { status, headers: noStore },
  )
}

// A single reviewed, self-contained document per owner. The URL is useful
// only to the approved dashboard login and cannot select a port or subpath.
export type FrameController = Pick<
  ReturnType<typeof desktopCoordinator>,
  "staticFrame" | "status"
>
export function staticFramePilot<T>(
  db: Db,
  coordinator: FrameController,
  select: (owner: string) => string | null,
  policy: {
    service: "preview" | "page"
    endpoint: string
    prefix: string
    handles: (path: string) => boolean
    valid: (owner: string, binding: T) => boolean
    mint: (
      input: Record<string, unknown>,
      grant: Grant<T>,
      current: () => boolean,
      signal: AbortSignal,
    ) => Promise<boolean>
  },
) {
  const grants = new Map<string, Grant<T>>()
  let active = 0

  function valid(grant: Grant<T>) {
    const { owner, generation, tokenHash } = grant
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
      policy.valid(owner, grant.binding) &&
      select(owner) === generation &&
      db.placement.activeByGeneration(generation)?.revision ===
        grant.revision &&
      coordinator.status(grant).phase === "running"
    )
  }

  function approve(
    { owner, generation, tokenHash, sha256 }: FrameApproval,
    binding: T,
  ) {
    const placement = db.placement.activeByGeneration(generation)
    const session = db.sessionByHash(tokenHash)
    if (
      !session ||
      placement?.owner !== owner ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      throw unavailable()
    const grant: Grant<T> = {
      owner,
      binding,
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
    const mint = req.method === "POST" && url.pathname === policy.endpoint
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
        : !url.pathname.startsWith(policy.prefix) ||
          (req.method !== "GET" && req.method !== "HEAD"))
    )
      return deny()
    const session = tokenHash && db.sessionByHash(tokenHash)
    const grant = session && grants.get(session.userId)
    if (
      !grant ||
      grant.tokenHash !== tokenHash ||
      (!mint &&
        (!grant.token ||
          (url.pathname !== `${policy.prefix}${grant.token}/` &&
            url.pathname !== `${policy.prefix}${grant.token}`)))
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
          Array.isArray(input) ||
          !current() ||
          !(await policy.mint(
            input as Record<string, unknown>,
            grant,
            current,
            signal,
          )) ||
          !current()
        )
          return deny()
        grant.token ??= randomBytes(32).toString("base64url")
        return Response.json(
          {
            frameUrl: `${policy.prefix}${grant.token}/`,
            ...(policy.service === "page"
              ? { isolated: false, passive: false, staticFrame: 1 }
              : {}),
            expiresAt: grant.expiresAt,
          },
          { headers: noStore },
        )
      }
      const bytes = await coordinator.staticFrame(
        policy.service,
        grant,
        current,
        signal,
      )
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
    handles: policy.handles,
  }
}
