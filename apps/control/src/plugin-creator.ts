import type { Db, User } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import {
  checkoutSlug,
  type DraftLink,
  type Inspection,
  type InstalledEvidence,
  parseInspection,
} from "../../../packages/plugin-kit/src/creator-capabilities"
import { readBoundedJson } from "./body-limit"
import { opencodeExec } from "./docker"
import type { EventHub } from "./events"
import { sha256 } from "./passwords"
import { revision } from "./plugin-configuration-version"
import { activationTarget } from "./plugin-providers"
import { serviceCatalog } from "./plugin-services/broker"

type Link = DraftLink & { session: string; generation: string }
const key = (user: string) => `plugin_creator:${user}`
function links(db: Db, user: string): Link[] {
  const raw = db.getSetting(key(user))
  return raw
    ? (JSON.parse(raw) as Link[]).filter((l) => l.expires > Date.now())
    : []
}
export function forgetCreatorThread(db: Db, user: string, session: string) {
  const rows = links(db, user)
  if (rows.some((r) => r.session === session))
    db.setSetting(
      key(user),
      JSON.stringify(rows.filter((r) => r.session !== session)),
    )
}

type Context = {
  db: Db
  user: User
  hub: Pick<EventHub, "emit">
  current: () => boolean
  live: (session: string) => Promise<number>
  inspect?: (
    user: string,
    slug: string,
    linkOnly: boolean,
  ) => Promise<Inspection | null>
}

const reading = new Map<string, Promise<Inspection | null>>()
export function desktopInspection(
  user: string,
  slug: string,
  linkOnly: boolean,
) {
  const id = JSON.stringify([user, slug, linkOnly])
  let pending = reading.get(id)
  if (!pending) {
    // No shell or project cwd/config. Bound the in-container process too:
    // killing docker exec alone won't necessarily terminate its child.
    pending = opencodeExec(
      user,
      [
        "/usr/bin/env",
        "-i",
        "-C",
        "/opt/open-bot",
        "PATH=/usr/local/bin:/usr/bin:/bin",
        "/usr/bin/timeout",
        "-k",
        "1",
        "5",
        "/usr/local/bin/bun",
        "--no-env-file",
        "--install=disable",
        "--config=/opt/open-bot/empty-bunfig.toml",
        "--tsconfig-override=/opt/open-bot/plugin-server-tsconfig.json",
        "/opt/open-bot/plugin-capabilities.js",
        slug,
        linkOnly ? "link" : "read",
      ],
      7500,
    )
      .then(
        (r) => {
          if (r.code === 3) throw new MissingCheckout()
          return r.code === 0 ? parseInspection(r.stdout) : null
        },
        () => null,
      )
      .finally(() => reading.delete(id))
    reading.set(id, pending)
  }
  return pending
}

class MissingCheckout extends Error {}

function installed(
  db: Db,
  user: User,
  plugin: string,
): InstalledEvidence | null {
  const row = db.installedPlugin(user.id, plugin)
  if (!row) return null
  const m = row.manifest as PluginManifest
  const providers = (m.providers ?? []).map((p) => ({
    name: p.id,
    active: activationTarget(db, user, plugin, p.id)?.active === true,
  }))
  const services = m.services?.imports?.length
    ? serviceCatalog(db, user.id)
        .imports.filter((i) => i.consumer === plugin)
        .map((i) => ({ name: i.binding, active: i.current?.active === true }))
    : []
  return {
    plugin,
    install: row.id,
    frame: row.frameRevision ?? "",
    version: row.version,
    enabled: row.enabled,
    providers,
    services,
  }
}

function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "cache-control": "private, no-store" },
  })
}
const fail = (status: number) =>
  reply({ error: "capabilities_unavailable" }, status)

export async function handleCreatorCapabilities(req: Request, ctx: Context) {
  const { db, user, hub, current, live, inspect = desktopInspection } = ctx
  const linking = req.method === "POST"
  if (
    !current() ||
    user.disabled ||
    user.mustChangePassword ||
    (linking
      ? !req.headers.has("authorization")
      : req.method !== "GET" ||
        req.headers.has("authorization") ||
        req.headers.get("x-open-bot-creator") !== "1")
  )
    return fail(403)
  const q = new URL(req.url).searchParams
  const body = linking
    ? ((await readBoundedJson(req, 1024).catch(() => null)) as Record<
        string,
        unknown
      > | null)
    : null
  const session = linking ? body?.session : q.get("session")
  if (typeof session !== "string" || !/^ses_[\w-]{1,128}$/.test(session))
    return fail(400)
  const rows = () => links(db, user.id).filter((l) => l.session === session)
  const draft = q.get("draft")
  if (!linking && !draft) {
    // This is the only request for ordinary conversations. No Docker call.
    return reply({
      drafts: rows().map(({ id, slug, expires }) => ({ id, slug, expires })),
    })
  }
  const link = linking ? undefined : rows().find((l) => l.id === draft)
  if (!linking && !link) return fail(404)
  const slug = linking ? body?.slug : link?.slug
  if (
    typeof slug !== "string" ||
    !checkoutSlug.test(slug) ||
    (body && Object.keys(body).some((k) => k !== "session" && k !== "slug"))
  )
    return fail(400)
  const valid = () =>
    current() &&
    !db.councilMemberBySession(user.id, session) &&
    !db.sandboxBySession(session) &&
    (!link ||
      rows().some((r) => r.id === link.id && r.generation === link.generation))
  if (!valid()) return fail(403)
  const authorize = async () => {
    if (!valid()) return fail(403)
    const status = await live(session)
    if (!valid()) return fail(403)
    if (status !== 200) return fail(status === 409 || status >= 500 ? 503 : 403)
  }
  const denied = await authorize()
  if (denied) return denied
  // A renewal reads controller status only. The MAC ties it to the exact
  // plugin returned for this checkout, without saving a manifest in settings.
  const proof = (plugin: string) =>
    revision(["creator", user.id, session, link?.id, plugin])
  const plugin = q.get("installed")
  if (link && plugin) {
    if (req.headers.get("x-open-bot-draft") !== proof(plugin)) return fail(403)
    return reply({ installed: installed(db, user, plugin) })
  }
  let read: Inspection | null
  try {
    read = await inspect(user.id, slug, linking)
  } catch (e) {
    return fail(e instanceof MissingCheckout ? 410 : 503)
  }
  const lost = await authorize()
  if (lost) return lost
  if (!read) return fail(503)
  if (!link) {
    const all = links(db, user.id)
    const matches = (l: Link) => l.session === session && l.slug === slug
    const old = all.find(matches)
    const id =
      old?.generation === read.generation ? old.id : crypto.randomUUID()
    const next: Link = {
      id,
      slug,
      session,
      generation: read.generation,
      expires: Date.now() + 30 * 86400000,
    }
    db.setSetting(
      key(user.id),
      JSON.stringify([next, ...all.filter((l) => !matches(l))].slice(0, 64)),
    )
    hub.emit(user.id, {
      type: "plugin.creator.changed",
      properties: { session },
    })
    return reply({ linked: true })
  }
  if (link.generation !== read.generation) return fail(410)
  if (!read.facts) return fail(422)
  const facts = { ...read.facts, revisions: { ...read.facts.revisions } }
  for (const [k, v] of Object.entries(facts.revisions))
    facts.revisions[k as keyof typeof facts.revisions] = revision([
      link.id,
      k,
      v,
    ])
  return reply({
    facts,
    checked: Date.now(),
    snapshot: sha256(JSON.stringify(facts)),
    proof: proof(facts.plugin),
  })
}
