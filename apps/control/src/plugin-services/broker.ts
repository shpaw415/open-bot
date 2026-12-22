import type { Db, InstalledPlugin } from "@open-bot/db"
import {
  implementsService,
  matchesServiceShape,
  type PluginManifest,
  type ServiceImport,
} from "@open-bot/plugin-kit"
import { readBoundedJson } from "../body-limit"
import { HttpError } from "../http-error"
import { managedPlugin } from "../pack-plugin-state"
import { sha256 } from "../passwords"
import { pageServerByToken, pageStateFor } from "../plugin-pages"
import { grants, replaceGrants, track } from "./grants"
import { approvedWorker } from "./policy"
import { runService, type ServiceRunner, serviceImage } from "./service-runtime"

const denied = () =>
  new HttpError(403, "Service binding unavailable or revoked", "service_denied")
const invalid = () =>
  new HttpError(400, "Invalid service request", "service_invalid")
const services = (row: InstalledPlugin) =>
  (row.manifest as PluginManifest).services
function usable(db: Db, row: InstalledPlugin) {
  return (
    !!row.frameRevision &&
    row.enabled &&
    row.applied.init?.ok !== false &&
    !managedPlugin(db, row.userId, row.pluginId)
  )
}

function evaluate(
  db: Db,
  consumer: InstalledPlugin,
  request: ServiceImport,
  provider: InstalledPlugin,
) {
  if (
    provider.userId !== consumer.userId ||
    provider.id === consumer.id ||
    (consumer.source === "local" && !consumer.applied.review?.snapshot) ||
    provider.source !== "local" ||
    !usable(db, consumer) ||
    !usable(db, provider)
  )
    return
  const contract = services(provider)?.exports?.find((p) =>
    implementsService(p, request),
  )
  if (!contract) return
  const source = provider.applied.serviceWorkers?.[contract.entry]
  if (
    !source ||
    !approvedWorker(
      db,
      provider.pluginId,
      provider.version,
      contract.entry,
      source,
    )
  )
    return
  const revision = sha256(
    JSON.stringify([
      consumer.userId,
      consumer.id,
      consumer.frameRevision,
      request,
      provider.id,
      provider.frameRevision,
      provider.version,
      contract,
      sha256(source),
      serviceImage,
    ]),
  )
  return { source, revision }
}

export function serviceCatalog(db: Db, user: string) {
  const rows = db.installedPlugins(user)
  const saved = grants(db, user)
  const providers = rows.filter((p) => services(p)?.exports?.length)
  const imports = rows.flatMap((consumer) =>
    (services(consumer)?.imports ?? []).map((request) => {
      const current = saved.find(
        (g) =>
          g.consumer === consumer.pluginId && g.binding === request.binding,
      )
      const choices = providers.flatMap((provider) => {
        const candidate = evaluate(db, consumer, request, provider)
        return candidate
          ? [
              {
                id: provider.pluginId,
                version: provider.version,
                revision: candidate.revision,
              },
            ]
          : []
      })
      return {
        ...request,
        consumer: consumer.pluginId,
        version: consumer.version,
        choices,
        current: current
          ? {
              id: current.id,
              provider: current.provider,
              active: choices.some(
                (c) =>
                  c.id === current.provider && c.revision === current.revision,
              ),
            }
          : null,
      }
    }),
  )
  return {
    imports,
    providers: providers.map((p) => ({
      id: p.pluginId,
      version: p.version,
      interfaces: services(p)?.exports?.map((c) => c.interface),
    })),
  }
}

async function read(req: Request) {
  if (
    req.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/json"
  )
    throw invalid()
  const body = await readBoundedJson(req, 32768).catch((e) => {
    if (e instanceof HttpError) throw e
    throw invalid()
  })
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid()
  return body
}

export async function editServiceGrant(req: Request, db: Db, user: string) {
  const { consumer, binding, provider, revision, current } = await read(req)
  if (typeof consumer !== "string" || typeof binding !== "string")
    throw invalid()
  const matches = (g: { consumer: string; binding: string }) =>
    g.consumer === consumer && g.binding === binding
  const existing = grants(db, user).find(matches)
  if ((existing?.id ?? null) !== current)
    throw new HttpError(
      409,
      "Binding changed. Review it again.",
      "service_changed",
    )
  if (provider === null && existing) replaceGrants(db, user, matches)
  else {
    const choice = serviceCatalog(db, user)
      .imports.find(matches)
      ?.choices.find((c) => c.id === provider && c.revision === revision)
    if (!choice)
      throw new HttpError(
        409,
        "Provider changed. Review it again.",
        "service_changed",
      )
    replaceGrants(db, user, matches, {
      id: crypto.randomUUID(),
      consumer,
      binding,
      provider: choice.id,
      revision: choice.revision,
    })
  }
  return serviceCatalog(db, user)
}

const counts = new Map<string, number>()
let total = 0
export async function invokeService(
  req: Request,
  db: Db,
  run: ServiceRunner = runService,
  admit?: (userId: string) => boolean,
) {
  const token = req.headers.get("x-open-bot-page-token") ?? ""
  const owner = pageServerByToken(token)
  if (
    !owner ||
    req.method !== "POST" ||
    req.headers.has("authorization") ||
    req.headers.has("cookie")
  )
    throw denied()
  const { userId, pluginId } = owner
  const { binding, method, input, ...extra } = await read(req)
  if (
    typeof binding !== "string" ||
    typeof method !== "string" ||
    Object.keys(extra).length
  )
    throw invalid()
  function authorized() {
    const user = db.userById(userId)
    const page = pageStateFor(userId, pluginId)
    const consumer = db.installedPlugin(userId, pluginId)
    if (
      !user ||
      user.disabled ||
      user.mustChangePassword ||
      !page ||
      page.token !== token ||
      !consumer ||
      page.revision !== consumer.frameRevision
    )
      throw denied()
    const request = services(consumer)?.imports?.find(
      (r) => r.binding === binding,
    )
    const spec = request?.methods.find((m) => m.name === method)
    const grant = grants(db, userId).find(
      (g) => g.consumer === pluginId && g.binding === binding,
    )
    if (!request || !spec || !grant) throw denied()
    const provider = db.installedPlugin(userId, grant.provider)
    const target = provider && evaluate(db, consumer, request, provider)
    if (!target || grant.revision !== target.revision) throw denied()
    return { source: target.source, id: grant.id, spec }
  }
  const call = authorized()
  if (!matchesServiceShape(call.spec.input, input)) throw invalid()
  const count = counts.get(userId) ?? 0
  if (total >= 8 || count >= 2 || (admit && !admit(userId)))
    throw new HttpError(429, "Service is busy", "service_busy")
  const controller = new AbortController()
  const signal = AbortSignal.any([
    controller.signal,
    req.signal,
    AbortSignal.timeout(10000),
  ])
  const stop = track(call.id, controller)
  counts.set(userId, count + 1)
  total++
  try {
    signal.throwIfAborted()
    const output = await run(call.source, method, input, signal)
    if (signal.aborted || authorized().id !== call.id) throw denied()
    if (!matchesServiceShape(call.spec.output, output))
      throw new HttpError(
        502,
        "Service response does not match its declared contract",
        "service_output",
      )
    return Response.json(
      { output },
      { headers: { "cache-control": "no-store" } },
    )
  } finally {
    stop()
    total--
    const left = (counts.get(userId) ?? 1) - 1
    if (left) counts.set(userId, left)
    else counts.delete(userId)
  }
}
