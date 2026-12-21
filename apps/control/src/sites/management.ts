import type { SiteAction, SitesOverview } from "../../../../packages/hosting"
import { sitesPath } from "../../../../packages/hosting"
import { readBoundedBytes } from "../body-limit"
import { HttpError } from "../http-error"
import { randomToken, sha256 } from "../passwords"
import { cookieHash, type Hosting, ownerFor, siteHost, uuid } from "./access"
import { MAX_ARCHIVE_BYTES, parseSiteArchive } from "./archive"
import { checkSiteSource, type SiteRevision } from "./runtime"
import { visitorPath, visitors } from "./visitor"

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
  const host =
    typeof raw.host === "string" &&
    raw.host.length > 0 &&
    raw.host.length <= 254
  if (
    raw.op === "open" &&
    (exact("id", "build", "preview") ||
      (host &&
        raw.preview === false &&
        exact("id", "build", "preview", "host"))) &&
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
  const scoped = (field: string) =>
    exact("id", "confirmed", "generation", field)
  if (
    (raw.op === "claim" || raw.op === "detach" || raw.op === "verify") &&
    host &&
    scoped("host")
  )
    return raw as SiteAction
  if (
    raw.op === "invite" &&
    scoped("email") &&
    typeof raw.email === "string" &&
    raw.email.length <= 254 &&
    raw.email.includes("@")
  )
    return raw as SiteAction
  if (
    raw.op === "uninvite" &&
    scoped("userId") &&
    typeof raw.userId === "string" &&
    raw.userId.length <= 128
  )
    return raw as SiteAction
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

function audience(ctx: Hosting, revision: Omit<SiteRevision, "public">) {
  if (ctx.runtime?.approved({ ...revision, public: true })) return "public"
  if (ctx.runtime?.approved({ ...revision, public: false })) return "private"
}

function overview(ctx: Hosting, owner: string): SitesOverview {
  const certificate = ctx.ready() ? "ready" : "unavailable"
  const { hosting, sites } = ctx.db
  return {
    shared: hosting.shared(owner).flatMap((id) => {
      const route = sites.route(id, false)
      if (!route || (route.public && !route.dynamic)) return []
      const name = sites.summary(id)?.name
      if (!name) return []
      return [
        siteHost(ctx.domain, id, false),
        ...hosting.domains(id).map((d) => d.host),
      ]
        .filter((host) => ctx.registry.resolve(host)?.id === id)
        .map((host) => ({
          id,
          name,
          build: route.build,
          url: `https://${host}`,
        }))
    }),
    sites: ctx.db.sites.list(owner).map(({ owner: _, builds, ...site }) => {
      const domain = siteHost(ctx.domain, site.id, false)
      const { traffic, failures, staticResponses, staticMs, revalidated } =
        ctx.metrics(site.id)
      return {
        ...site,
        domain,
        url: `https://${domain}`,
        certificate,
        domains: hosting.domains(site.id).map(ctx.registry.describe),
        audit: hosting
          .audit(site.id)
          .map(({ event, at, host }) => ({ event, at, detail: host ?? "" })),
        viewers: hosting
          .viewers(site.id)
          .map((id) => ({ id, email: ctx.db.userById(id)?.email ?? "" })),
        traffic,
        failures,
        operations: {
          storageBytes: sites.storage(site.id),
          staticResponses,
          staticMeanMs: staticResponses ? staticMs / staticResponses : 0,
          revalidated,
          activeSockets: ctx.live?.active(site.id) ?? 0,
          worker: ctx.runtime?.metrics?.(site.id),
        },
        builds: builds.map((build) => ({
          ...build,
          approvedAudience: build.worker
            ? audience(ctx, {
                owner,
                site: site.id,
                build: build.id,
                digest: build.digest,
              })
            : undefined,
          preview: `https://${siteHost(ctx.domain, build.id, true)}`,
        })),
      }
    }),
  }
}

function execute(ctx: Hosting, owner: string, hash: string, cmd: SiteAction) {
  const { sites, hosting } = ctx.db
  if (cmd.op === "create") return { id: sites.create(owner, cmd.name) }
  const { id } = cmd
  switch (cmd.op) {
    case "invite":
    case "uninvite": {
      const user =
        cmd.op === "invite"
          ? ctx.db.userByEmail(cmd.email.trim().toLowerCase())?.id
          : cmd.userId
      if (!user) throw Error("Unavailable")
      hosting.viewer(owner, id, cmd.generation, user, cmd.op === "invite")
      break
    }
    case "claim":
    case "detach": {
      let host: string
      try {
        host = cmd.op === "detach" ? cmd.host : ctx.registry.normalize(cmd.host)
      } catch {
        throw new HttpError(400, "Invalid or reserved hostname", "site_host")
      }
      hosting[cmd.op](owner, id, cmd.generation, host)
      break
    }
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
    case "activate": {
      if (!ctx.ready())
        throw new HttpError(409, "Site certificate unavailable", "site_tls")
      const build = sites.get(id)?.builds.find((b) => b.id === cmd.build)
      if (
        build?.worker &&
        !ctx.runtime?.approved({
          site: id,
          owner,
          build: cmd.build,
          public: cmd.public,
          digest: build.digest,
        })
      )
        throw new HttpError(
          409,
          "Worker approval required for this revision and audience",
          "site_approval",
        )
      sites.activate(owner, id, cmd.generation, cmd.build, cmd.public)
      break
    }
    case "open": {
      const key = cmd.preview ? cmd.build : id
      const host = cmd.host ?? siteHost(ctx.domain, key, cmd.preview)
      const route = ctx.registry.resolve(host)
      if (
        !route ||
        route.preview !== cmd.preview ||
        route.id !== id ||
        (route.owner !== owner &&
          (cmd.preview ||
            (route.public && !route.dynamic) ||
            !hosting.allowed(id, owner))) ||
        route.build !== cmd.build
      )
        throw new HttpError(404, "Site unavailable", "site_unavailable")
      return {
        url: `https://${host}/_ob/open`,
        code: ctx.access.code({ session: hash }, host, route),
      }
    }
  }
  return {}
}

export function siteManagement(ctx: Hosting) {
  const { db, dashboard } = ctx
  const origin = new URL(dashboard)
  const visit = visitors(ctx)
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
      peer !== ctx.peer ||
      h.get("host") !== origin.host ||
      h.get("x-forwarded-proto") !== "https" ||
      h.get("x-original-uri") !== path ||
      url.search ||
      h.has("upgrade") ||
      h.has("content-encoding") ||
      (path !== sitesPath &&
        path !== visitorPath &&
        (!upload || !uuid.test(upload))) ||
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
    if (path === visitorPath) return visit(req)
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
        if (bundle.program) {
          if (!ctx.runtime)
            throw new HttpError(
              409,
              "Site Workers are unavailable",
              "site_worker",
            )
          try {
            await checkSiteSource(bundle.program.entry, bundle.program.source)
          } catch {
            throw new HttpError(
              400,
              "Invalid site Worker module",
              "site_module",
            )
          }
          signal.throwIfAborted()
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
      if (cmd.op === "verify") {
        if (caller() !== owner || db.sites.ownerOf(cmd.id) !== owner)
          return siteMissing()
        const binding = db.hosting.domain(cmd.host)
        if (
          binding?.site !== cmd.id ||
          db.sites.summary(cmd.id)?.generation !== cmd.generation
        )
          return siteMissing()
        if (binding.checkedAt > Date.now() - 5000)
          return reply(
            { error: "Wait five seconds before checking again." },
            429,
          )
        // Never keep a SQLite transaction across the network operation.
        await ctx.registry.verify(binding)
        return caller() === owner &&
          db.hosting.domain(cmd.host)?.id === binding.id
          ? reply({ ok: true })
          : siteMissing()
      }
      return db.atomic(() => {
        if (caller() !== owner) return siteMissing()
        if ("id" in cmd && cmd.op !== "open") {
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
