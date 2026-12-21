import type { SiteAction, SitesOverview } from "../../../../packages/hosting"
import { sitesPath } from "../../../../packages/hosting"
import { readBoundedBytes } from "../body-limit"
import { HttpError } from "../http-error"
import { randomToken, sha256 } from "../passwords"
import { cookieHash, type Hosting, ownerFor, siteHost, uuid } from "./access"
import { MAX_ARCHIVE_BYTES, parseSiteArchive } from "./archive"

function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  })
}
export const siteMissing = () => reply({ error: "Site unavailable" }, 404)
function malformed(): never {
  throw new HttpError(400, "Invalid site request", "invalid_site")
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return malformed()
  }
}
function action(text: string): SiteAction {
  const obj = parse(text)
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return malformed()
  const raw = obj as Record<string, unknown>
  const exact = (...keys: string[]) =>
    Object.keys(raw).length === keys.length + 1 &&
    keys.every((key) => Object.hasOwn(raw, key))
  if (
    raw.op === "create" &&
    exact("name") &&
    typeof raw.name === "string" &&
    raw.name.trim() === raw.name &&
    raw.name.length > 0 &&
    raw.name.length <= 64
  )
    return raw as SiteAction
  if (typeof raw.id !== "string" || !uuid.test(raw.id)) return malformed()
  const build = typeof raw.build === "string" && uuid.test(raw.build)
  if (
    raw.op === "open" &&
    exact("id", "build", "preview") &&
    build &&
    typeof raw.preview === "boolean"
  )
    return raw as SiteAction
  if (raw.confirmed !== true) return malformed()
  if ((raw.op === "rotate" || raw.op === "revoke") && exact("id", "confirmed"))
    return raw as SiteAction
  if (
    typeof raw.generation !== "number" ||
    !Number.isSafeInteger(raw.generation) ||
    raw.generation < 1
  )
    return malformed()
  if (raw.op === "remove" && exact("id", "confirmed", "generation"))
    return raw as SiteAction
  if (
    raw.op === "activate" &&
    exact("id", "confirmed", "generation", "build", "public") &&
    build &&
    typeof raw.public === "boolean"
  )
    return raw as SiteAction
  return malformed()
}

function overview(ctx: Hosting, owner: string): SitesOverview {
  const certificate = ctx.ready() ? "ready" : "unavailable"
  return {
    sites: ctx.db.sites.list(owner).map(({ owner: _, builds, ...site }) => {
      const domain = siteHost(ctx.domain, site.id, false)
      return {
        ...site,
        domain,
        url: `https://${domain}`,
        certificate,
        ...ctx.metrics(site.id),
        builds: builds.map((build) => ({
          ...build,
          preview: `https://${siteHost(ctx.domain, build.id, true)}`,
        })),
      }
    }),
  }
}

function execute(ctx: Hosting, owner: string, hash: string, cmd: SiteAction) {
  const { sites } = ctx.db
  if (cmd.op === "create") return { id: sites.create(owner, cmd.name) }
  const { id } = cmd
  switch (cmd.op) {
    case "rotate": {
      const token = randomToken()
      sites.token(owner, id, sha256(token))
      return { token }
    }
    case "revoke":
      sites.token(owner, id, null)
      break
    case "remove":
      sites.remove(owner, id, cmd.generation)
      break
    case "activate":
      if (!ctx.ready())
        throw new HttpError(409, "Site certificate unavailable", "site_tls")
      sites.activate(owner, id, cmd.generation, cmd.build, cmd.public)
      break
    case "open": {
      const key = cmd.preview ? cmd.build : id
      const route = sites.route(key, cmd.preview)
      if (
        !ctx.ready() ||
        !route ||
        route.id !== id ||
        route.owner !== owner ||
        route.build !== cmd.build
      )
        throw Error("Unavailable")
      const host = siteHost(ctx.domain, key, cmd.preview)
      return {
        url: `https://${host}/_ob/open`,
        code: ctx.access.code(hash, host, route),
      }
    }
  }
  return {}
}

export function siteManagement(ctx: Hosting) {
  const { db, dashboard } = ctx
  const origin = new URL(dashboard)
  const calls = new Map<string, number>()
  const uploading = new Set<string>()
  let start = performance.now()
  return async (req: Request, peer?: string) => {
    const url = new URL(req.url)
    const h = req.headers
    const path = url.pathname
    const upload = /^\/api\/hosting\/sites\/([a-f0-9-]{36})\/upload$/.exec(
      path,
    )?.[1]
    if (
      peer !== "127.0.0.1" ||
      h.get("host") !== origin.host ||
      h.get("x-forwarded-proto") !== "https" ||
      h.get("x-original-uri") !== path ||
      url.search ||
      h.has("upgrade") ||
      h.has("content-encoding") ||
      (path !== sitesPath && (!upload || !uuid.test(upload))) ||
      (req.method !== "POST" && (upload || req.method !== "GET")) ||
      Array.from(h.keys()).some((k) => k.startsWith("x-open-bot-"))
    )
      return siteMissing()
    const auth = h.get("authorization")
    const deploy = auth && /^Bearer ([0-9a-f]{64})$/.exec(auth)?.[1]
    if (
      auth !== null &&
      (!deploy || !upload || h.has("cookie") || h.has("origin"))
    )
      return siteMissing()
    const session = cookieHash(req, "ob_session")
    const token = deploy ? sha256(deploy) : undefined
    if (
      !token &&
      (((req.method === "POST" || h.has("origin")) &&
        h.get("origin") !== dashboard) ||
        (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin"))
    )
      return reply({ error: "Expected dashboard origin" }, 403)

    // Repeat the same authority check after a streamed body. A rotated token
    // or signed-out account must not retain permission to finish the upload.
    function caller() {
      if (token) return upload ? db.sites.deployOwner(upload, token) : undefined
      const user = ownerFor(db, session)
      if (!upload || (user && db.sites.ownerOf(upload) === user)) return user
    }
    let site: string | undefined
    let acquired: string | undefined
    try {
      const owner = caller()
      if (!owner) return siteMissing()
      if (performance.now() - start >= 60000) {
        start = performance.now()
        calls.clear()
      }
      // Upload-only credentials cannot consume the owner's revocation budget.
      const key = upload ? `site:${upload}` : `owner:${owner}`
      const count = calls.get(key) ?? 0
      if (
        count >= (upload ? 12 : 240) ||
        (!count && calls.size >= 1024) ||
        (upload && (uploading.size >= 2 || uploading.has(upload)))
      )
        return reply({ error: "Hosting is busy. Try again." }, 429)
      calls.set(key, count + 1)
      if (req.method === "GET") return reply(overview(ctx, owner))
      const type = h.get("content-type")?.split(";")[0].trim()
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30000)])
      if (upload) {
        if (type !== "application/x-tar") return malformed()
        site = upload
        uploading.add(upload)
        acquired = upload
        const bytes = await readBoundedBytes(
          req,
          MAX_ARCHIVE_BYTES,
          undefined,
          undefined,
          signal,
        )
        signal.throwIfAborted()
        if (caller() !== owner) return siteMissing()
        let bundle: ReturnType<typeof parseSiteArchive>
        try {
          bundle = parseSiteArchive(bytes)
        } catch (err) {
          throw new HttpError(
            400,
            err instanceof Error ? err.message : "Invalid site archive",
            "site_archive",
          )
        }
        return db.atomic(() => {
          if (caller() !== owner) return siteMissing()
          return reply({
            ok: true,
            build: db.sites.upload(owner, upload, bundle),
          })
        })
      }
      if (type !== "application/json" || !session) return malformed()
      const cmd = action(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await readBoundedBytes(
            req,
            2048,
            "invalid_site",
            "Invalid site request",
            signal,
          ),
        ),
      )
      signal.throwIfAborted()
      return db.atomic(() => {
        if (caller() !== owner) return siteMissing()
        if ("id" in cmd) {
          if (db.sites.ownerOf(cmd.id) !== owner) return siteMissing()
          site = cmd.id
        }
        return reply({ ok: true, ...execute(ctx, owner, session, cmd) })
      })
    } catch (error) {
      const message =
        error instanceof HttpError
          ? error.message
          : error instanceof Error && error.message === "Site storage limit"
            ? "Site storage limit reached"
            : "Site or revision unavailable. Refresh and try again."
      if (site) {
        const { failures } = ctx.metrics(site)
        failures.unshift({ at: Date.now(), message })
        failures.length = Math.min(5, failures.length)
      }
      return reply(
        { error: message },
        error instanceof HttpError ? error.status : 409,
      )
    } finally {
      if (acquired) uploading.delete(acquired)
    }
  }
}
