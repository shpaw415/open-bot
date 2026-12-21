import type { Db } from "@open-bot/db"
import {
  type PluginDatabase,
  validatePluginDatabase,
} from "@open-bot/plugin-kit"
import {
  workerDescriptor,
  workerMethodMatches,
} from "@open-bot/plugin-kit/worker"
import { receiptTable } from "../plugin-db-engine"
import { unavailable } from "./placement"
import { verifyBundle } from "./stage"

export type Endpoint = { plugin: string; revision: string }
export type Selection = {
  user: string
  consumer: Endpoint
  provider: Endpoint
  binding: string
  operation: string
  ownerConfirmed: true
}
type Descriptor = ReturnType<typeof workerDescriptor>
type Loaded = Endpoint & {
  installation: string
  authority: string
  descriptor: Descriptor
  spec?: PluginDatabase
}

const orderMethod = {
  interface: "orders.v1",
  name: "record",
  request: { id: "string", amount: "integer" },
  response: { receipt: "string" },
} as const

// Preserve the legacy order contract and its stored replay keys. New
// interfaces require explicit host verification and a receipt-only result.
function supported(
  method: Descriptor["imports"][number] | Descriptor["services"][number],
) {
  if (method.interface.startsWith("orders."))
    return workerMethodMatches(method, orderMethod)
  return (
    Object.keys(method.response).length === 1 &&
    method.response.receipt === "string"
  )
}

function webhook(descriptor: Descriptor) {
  const route = descriptor.routes[0]
  if (
    descriptor.routes.length !== 1 ||
    descriptor.imports.length !== 1 ||
    route.method !== "POST" ||
    !supported(route.target) ||
    (route.target.interface === "orders.v1"
      ? route.path !== "/orders" || route.input !== undefined
      : !route.secret || route.path === "/orders")
  )
    throw unavailable()
  return route
}

function provider(descriptor: Descriptor, spec?: PluginDatabase) {
  const service = descriptor.services[0]
  const issues: Parameters<typeof validatePluginDatabase>[2] = []
  if (
    descriptor.services.length !== 1 ||
    service.effect !== "database.receipt" ||
    !supported(service) ||
    !spec ||
    !validatePluginDatabase(spec, "dashboard.database", issues) ||
    issues.length ||
    spec.tables.length !== 1 ||
    spec.tables[0].name !== service.table ||
    !receiptTable(spec.tables[0], service.request)
  )
    throw unavailable()
  return { service, spec }
}

export function pilotRole(descriptor: Descriptor, spec?: PluginDatabase) {
  if (descriptor.objects.length) return descriptor.socket ? "live" : "rooms"
  if (descriptor.services.length) {
    return provider(descriptor, spec).service.interface === "orders.v1"
      ? "ledger"
      : "provider"
  }
  return webhook(descriptor).target.interface === "orders.v1"
    ? "orders"
    : "webhook"
}

function contract(source: Loaded, target: Loaded) {
  if (source.installation === target.installation) throw unavailable()
  const route = webhook(source.descriptor)
  const { service, spec } = provider(target.descriptor, target.spec)
  if (!workerMethodMatches(route.target, service)) throw unavailable()
  const fields = service.interface === "orders.v1" ? undefined : service.request
  const signature = fields
    ? JSON.stringify([
        service.interface,
        service.name,
        Object.keys(fields)
          .sort()
          .map((k) => [k, fields[k]]),
      ])
    : "orders.v1"
  return { route, service, spec, fields, signature }
}

// Control-only registry. Expose only compatible same-account choices. Install
// identity, schema, effect, table and version are derived from verified code.
export function workerRegistry(db: Db, image: string) {
  function load(user: string, endpoint: Endpoint): Loaded {
    const { plugin, revision } = endpoint
    const row = db.installedPlugin(user, plugin)
    if (
      !row?.enabled ||
      !revision ||
      row.frameRevision !== revision ||
      !row.applied.worker
    )
      throw unavailable()
    const d = db.workers.deployment(row.id)
    if (
      !d?.authority ||
      !db.workers.authorized(user, plugin, revision, d.authority)
    )
      throw unavailable()
    const bundle = db.workers.bundle(user, plugin, "active")
    if (
      !bundle ||
      d.bundleId !== bundle.id ||
      row.applied.worker.digest !== bundle.digest
    )
      throw unavailable()
    const { manifest } = verifyBundle(
      bundle.payload,
      bundle.digest,
      user,
      plugin,
      image,
    )
    if (!manifest.worker) throw unavailable()
    return {
      plugin,
      revision,
      installation: row.id,
      authority: d.authority,
      descriptor: workerDescriptor(manifest.worker),
      spec: manifest.dashboard?.database,
    }
  }
  // One synchronous dashboard snapshot can match many intakes. Parse each
  // verified provider just once. Binding and dispatch always reload authority.
  function discovery(user: string) {
    const services = db.installedPlugins(user).flatMap((row) => {
      if (!row.enabled || !row.frameRevision || !row.applied.worker) return []
      const provider = { plugin: row.pluginId, revision: row.frameRevision }
      try {
        const target = load(user, provider)
        return target.descriptor.services.length ? [{ provider, target }] : []
      } catch {
        return []
      }
    })
    return (consumer: Endpoint) => {
      const source = load(user, consumer)
      return services.flatMap(({ provider, target }) => {
        try {
          const { route, service, signature } = contract(source, target)
          if (
            !db.workers.ledgerCompatible(
              user,
              target.installation,
              service.table,
              signature,
            )
          )
            return []
          return [
            {
              provider,
              binding: route.binding,
              operation: route.operation,
              interface: service.interface,
              effect: service.effect,
              table: service.table,
            },
          ]
        } catch {
          return []
        }
      })
    }
  }
  function discover(user: string, consumer: Endpoint) {
    return discovery(user)(consumer)
  }
  function bind(choice: Selection) {
    if (choice.ownerConfirmed !== true) throw unavailable()
    const { user, binding, operation } = choice
    const source = load(user, choice.consumer)
    const target = load(user, choice.provider)
    const { route, service, signature } = contract(source, target)
    if (binding !== route.binding || operation !== route.operation)
      throw unavailable()
    const prior = db.workers.grant(
      user,
      source.installation,
      binding,
      operation,
    )
    const id = db.workers.bind(
      user,
      {
        consumer: source.installation,
        consumerRevision: source.revision,
        provider: target.installation,
        providerRevision: target.revision,
        binding,
        operation,
      },
      service.table,
      signature,
    )
    return { id, previous: prior?.grantId }
  }
  function resolve(user: string, consumer: Endpoint, path: string) {
    const source = load(user, consumer)
    const trigger = source.descriptor.routes[0]
    if (!trigger || trigger.path !== path || trigger.method !== "POST")
      throw unavailable()
    const grant = () =>
      db.workers.grant(
        user,
        source.installation,
        trigger.binding,
        trigger.operation,
      )
    const g = grant()
    if (!g || g.consumerRevision !== source.revision) throw unavailable()
    const grantId = g.grantId
    const target = load(user, {
      plugin: g.providerPlugin,
      revision: g.providerRevision,
    })
    if (target.installation !== g.provider) throw unavailable()
    const { route, service, spec, fields } = contract(source, target)
    function check() {
      if (
        grant()?.grantId !== grantId ||
        !db.workers.authorized(
          user,
          source.plugin,
          source.revision,
          source.authority,
        ) ||
        !db.workers.authorized(
          user,
          target.plugin,
          target.revision,
          target.authority,
        )
      )
        throw unavailable()
    }
    check()
    return { source, target, route, service, spec, fields, grantId, check }
  }
  return { load, discover, discovery, bind, resolve }
}
