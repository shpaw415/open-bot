import { randomBytes } from "node:crypto"
import type { Db } from "@open-bot/db"
import { workerDescriptor } from "@open-bot/plugin-kit/worker"
import type {
  WorkerCandidate,
  WorkerCommand,
  WorkerOverview,
  WorkerRef,
  WorkerStatus,
} from "../../../../packages/plugin-kit/src/worker-pilot"
import { installReceipt } from "../plugin-install-receipts"
import { auditBinding, auditOwner } from "./audit"
import type { workerBroker } from "./broker"
import type { deploymentService } from "./deployments"
import type { workerObjects } from "./objects"
import { digest, unavailable } from "./placement"
import type { roomGateway } from "./room-gateway"
import { verifyBundle } from "./stage"

type Service = ReturnType<typeof deploymentService>
type Broker = ReturnType<typeof workerBroker>
const ref = (row: WorkerRef) => ({ plugin: row.plugin, revision: row.revision })
const same = (a: WorkerRef, b: WorkerRef) =>
  a.plugin === b.plugin && a.revision === b.revision
function exact(value: unknown, keys: string) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(keys.split(" "))
  )
    throw unavailable()
}

// The pilot operator is also the sole owner. Never take user, deployment
// authority, image, service name, DB target or process group from the browser.
export function workerOwner(
  db: Db,
  service: Service,
  broker: Broker,
  user: string,
  objects?: ReturnType<typeof workerObjects>,
  rooms?: ReturnType<typeof roomGateway>,
) {
  function candidate(plugin: string): WorkerCandidate {
    const bundle = db.workers.bundle(user, plugin, "staged")
    if (!bundle || bundle.createdAt < Date.now() - 86400000) throw unavailable()
    if (
      (db.installedPlugin(user, plugin)?.frameRevision ?? null) !==
      bundle.parentRevision
    )
      throw unavailable()
    const { manifest } = verifyBundle(
      bundle.payload,
      bundle.digest,
      user,
      plugin,
      service.image,
    )
    const room = manifest.worker?.objects?.length
    if ((room && !objects) || (manifest.worker?.socket && !rooms))
      throw unavailable()
    const connection = bundle.parentRevision
      ? service.placement({ user, plugin, revision: bundle.parentRevision })?.id
      : undefined
    return {
      plugin,
      version: manifest.version,
      ...(manifest.worker?.socket ? { socket: true as const } : {}),
      ...(room ? { namespace: "rooms.v1" as const } : {}),
      digest: bundle.digest,
      id: bundle.id,
      parent: bundle.parentRevision,
      connection,
    }
  }
  function status(
    plugin: string,
    providersFor?: ReturnType<Broker["discovery"]>,
  ): WorkerStatus {
    const row = db.installedPlugin(user, plugin)
    const bundle = db.workers.bundle(user, plugin, "active")
    if (
      !row?.applied.worker ||
      !row.frameRevision ||
      !bundle ||
      row.applied.worker.digest !== bundle.digest
    )
      throw unavailable()
    const d = db.workers.deployment(row.id)
    if (!d || d.bundleId !== bundle.id) throw unavailable()
    const { manifest } = verifyBundle(
      bundle.payload,
      bundle.digest,
      user,
      plugin,
      service.image,
    )
    if (!manifest.worker) throw unavailable()
    const revision = row.frameRevision
    const target = { plugin, revision }
    const enabled = !!(row.enabled && d.authority && d.revision === revision)
    const result: WorkerStatus = {
      ...target,
      name: manifest.name,
      version: manifest.version,
      digest: bundle.digest,
      enabled,
      placement: service.placement({ user, ...target }),
      cleanupPending: service.cleanupPending(user, plugin),
    }
    if (manifest.worker.objects?.length) {
      if (!objects) throw unavailable()
      result.rooms = enabled ? objects.list(target) : []
      if (manifest.worker.socket) {
        if (!rooms) throw unavailable()
        result.socket = true
        result.rooms = result.rooms.map((row) => ({
          ...row,
          live: rooms.status(target, row.room, row.period),
        }))
      }
    }
    const route = workerDescriptor(manifest.worker).routes[0]
    if (route && route.method === "POST" && route.path === "/orders") {
      const { binding, operation } = route
      const providers = enabled
        ? (providersFor ?? broker.discovery(user))(target).map(
            (p) => p.provider,
          )
        : []
      const grant = db.workers.grant(user, row.id, binding, operation)
      const provider = providers.find(
        (p) =>
          p.plugin === grant?.providerPlugin &&
          p.revision === grant.providerRevision,
      )
      result.route = {
        binding,
        operation,
        path: `/worker-hooks/v1/${user}/${plugin}/orders`,
        secured: enabled && !!d.endpointDigest,
        providers,
        grant:
          grant && provider && grant.consumerRevision === revision
            ? { id: grant.grantId, provider }
            : undefined,
      }
    }
    return result
  }
  function overview(): WorkerOverview {
    let unavailable = 0
    const staged = db.workers.candidates(user).flatMap((r) => {
      try {
        return [candidate(r.plugin)]
      } catch {
        unavailable++
        return []
      }
    })
    const providersFor = broker.discovery(user)
    const installed: WorkerStatus[] = []
    for (const row of db.installedPlugins(user)) {
      if (!row.applied.worker || !row.frameRevision) continue
      try {
        installed.push(status(row.pluginId, providersFor))
      } catch {
        const plugin = row.pluginId,
          revision = row.frameRevision
        installed.push({
          plugin,
          revision,
          name: plugin,
          version: row.version,
          digest: row.applied.worker.digest,
          blocked: true,
          enabled: row.enabled,
          placement: service.placement({ user, plugin, revision }),
          cleanupPending: service.cleanupPending(user, plugin),
        })
      }
    }
    return { staged, installed, unavailable }
  }
  async function progress(id: string) {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
      throw unavailable()
    const result = (await installReceipt(db, user, id).json()) as {
      operation?: { state?: string }
    }
    if (
      !["running", "completed", "failed"].includes(
        result.operation?.state ?? "",
      )
    )
      throw unavailable()
    return { state: result.operation?.state }
  }
  async function command(
    action: WorkerCommand,
    check: () => void,
    signal: AbortSignal,
  ) {
    check()
    auditOwner(action.op)
    if (action.op === "progress") {
      exact(action, "op operationId")
      return progress(action.operationId)
    }
    if (action.op === "activate") {
      exact(action, "candidate op operationId")
      exact(
        action.candidate,
        [
          action.candidate.connection && "connection",
          "digest",
          "id",
          action.candidate.namespace && "namespace",
          "parent",
          "plugin",
          action.candidate.socket && "socket",
          "version",
        ]
          .filter(Boolean)
          .join(" "),
      )
      const c = candidate(action.candidate.plugin)
      if (
        c.socket !== action.candidate.socket ||
        c.namespace !== action.candidate.namespace ||
        c.connection !== action.candidate.connection ||
        c.id !== action.candidate.id ||
        c.digest !== action.candidate.digest ||
        c.parent !== action.candidate.parent ||
        c.version !== action.candidate.version ||
        typeof action.operationId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(action.operationId)
      )
        throw unavailable()
      auditOwner(action.op, c.digest)
      const res = service.install(
        action.operationId,
        { user, ...c, ownerConfirmed: true },
        () => {
          check()
          if (
            c.parent &&
            service.placement({ user, plugin: c.plugin, revision: c.parent })
              ?.id !== c.connection
          )
            throw unavailable()
        },
      )
      if (!res.ok) throw unavailable()
      return { state: "running" }
    }
    exact(action.target, "plugin revision")
    const identity = { user, ...ref(action.target) }
    if (
      action.op === "disable" ||
      action.op === "disconnect" ||
      action.op === "rotate" ||
      action.op === "clear"
    ) {
      exact(action, action.connection ? "connection op target" : "op target")
      const checked = () => {
        check()
        auditOwner(action.op, identity.revision)
        if (service.placement(identity)?.id !== action.connection)
          throw unavailable()
      }
      checked()
      if (action.op === "disable") await service.disable(identity, checked)
      else if (action.op === "disconnect") {
        if (status(identity.plugin).rooms?.some((r) => r.granted))
          throw unavailable()
        await service.disconnect(identity)
      } else {
        const current = status(action.target.plugin)
        if (!same(current, action.target) || !current.enabled || !current.route)
          throw unavailable()
        const secret =
          action.op === "rotate" ? randomBytes(32).toString("hex") : null
        await service.rotate(identity, secret ? digest(secret) : null, checked)
        check()
        return secret ? { secret } : {}
      }
      return {}
    }
    const current = status(action.target.plugin)
    if (!same(current, action.target)) throw unavailable()
    const target = ref(current)
    auditOwner(action.op, target.revision)
    const route = current.route
    switch (action.op) {
      case "disconnectRoom": {
        exact(action, "connection op period room target")
        if (!rooms || !current.socket || !current.enabled) throw unavailable()
        rooms.disconnect(target, action.room, action.period, action.connection)
        return {}
      }
      case "grantRoom":
      case "revokeRoom":
      case "cancelAlarm":
      case "increment":
      case "replay": {
        if (!objects || !current.rooms || !current.enabled) throw unavailable()
        const { room, period } = action
        if (typeof room !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(room))
          throw unavailable()
        if (action.op === "grantRoom") {
          exact(action, "alarms approval op period room target")
          if (typeof action.alarms !== "boolean") throw unavailable()
          return db.atomic(() => {
            check()
            const scope = objects.roomScope(
              target,
              room,
              period,
              action.approval,
            )
            return { period: db.objects.grant(scope, action.alarms) }
          })
        }
        if (action.op === "cancelAlarm") {
          exact(action, "approval op period room target")
          if (
            typeof action.approval !== "string" ||
            !current.rooms.some((r) => r.room === room && r.status)
          )
            throw unavailable()
          return db.atomic(() => {
            check()
            db.objects.cancel(
              objects.roomScope(target, room, period, action.approval),
            )
            return {}
          })
        }
        if (typeof period !== "string" || !period) throw unavailable()
        if (action.op === "increment") {
          exact(action, "amount eventId op period room target")
          return {
            receipt: await objects.increment(
              target,
              room,
              period,
              action.eventId,
              action.amount,
              check,
              signal,
            ),
          }
        }
        return db.atomic(() => {
          check()
          const scope = objects.roomScope(target, room, period)
          if (action.op === "replay") {
            exact(action, "after op period room target")
            return action.after === null
              ? { projection: db.objects.projection(scope) }
              : { batches: db.objects.replay(scope, action.after) }
          }
          exact(action, "op period room target")
          db.objects.revoke(scope)
          return {}
        })
      }
      case "bind":
        exact(action, "op provider target")
        exact(action.provider, "plugin revision")
        if (
          !route ||
          route.grant ||
          !route.providers.some((p) => same(p, action.provider))
        )
          throw unavailable()
        broker.bind({
          user,
          consumer: target,
          provider: ref(action.provider),
          binding: route.binding,
          operation: route.operation,
          ownerConfirmed: true,
        })
        break
      case "revoke":
      case "receipts":
      case "share": {
        const grant = route?.grant
        if (!grant || grant.id !== action.grant) throw unavailable()
        auditBinding(target.revision, grant.provider.revision, grant.id)
        if (action.op === "share") {
          exact(action, "grant op provider target")
          exact(action.provider, "plugin revision")
          if (!same(grant.provider, action.provider)) throw unavailable()
          const members = [identity, { user, ...grant.provider }]
          const name = `orders-${digest(JSON.stringify(members)).slice(0, 16)}`
          service.connect(members, service.placementKey(members, name), name)
        } else {
          exact(action, "grant op target")
          if (action.op === "receipts")
            return {
              deliveries: await broker.deliveries(
                user,
                target,
                "/orders",
                grant.id,
                check,
              ),
            }
          if (!broker.revoke(user, grant.id)) throw unavailable()
        }
        break
      }
      default:
        exact(action, "op target")
        switch (action.op) {
          case "dedicate":
            service.connect([identity], service.placementKey([identity]))
            break
          case "resume": {
            const bundle = db.workers.bundle(user, current.plugin, "active")
            if (!bundle) throw unavailable()
            await service.resume(
              {
                user,
                plugin: current.plugin,
                id: bundle.id,
                digest: current.digest,
                parent: current.revision,
                ownerConfirmed: true,
              },
              check,
            )
            break
          }
          default:
            throw unavailable()
        }
    }
    return {}
  }
  return { overview, command }
}
