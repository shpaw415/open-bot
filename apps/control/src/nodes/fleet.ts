import { isIP } from "node:net"
import { resolve } from "node:path"
import type { Db } from "@open-bot/db"
import { desktopCoordinator } from "./coordinator"
import { binding, unavailable } from "./protocol"
import { requireService, type Service } from "./route-protocol"
import { desktopRoutes } from "./routes"
import { type Peer, sshExchange, sshOptions } from "./ssh"

type Host = Omit<Peer, "identity">
type Grant = {
  owner: string
  generation: string
  digest: string
  lifecycle: string
  services: Partial<Record<Service, string>>
}

export type DesktopNode = Host & {
  node: string
  grants: readonly Grant[]
}

// Canonicalize IPv6 for duplicate checks. Require an explicit IPv4 literal
// for mapped destinations so one endpoint cannot be listed in both families.
export function fleetEndpoint(address: string, port: number) {
  if (typeof address !== "string" || address.includes("%")) throw unavailable()
  const family = isIP(address)
  if (!family) throw unavailable()
  const ip = family === 6 ? new URL(`http://[${address}]`).hostname : address
  if (
    ip === "0.0.0.0" ||
    ip === "[::]" ||
    /^\[::ffff:[a-f0-9]+:[a-f0-9]+\]$/.test(ip)
  )
    throw unavailable()
  return `${ip}:${port}`
}

// Fixed operator inventory for one isolated controller. A reservation alone
// never grants access. Copy the approved routes before accepting any work.
export function desktopInventory(
  store: Pick<Db["placement"], "activeByGeneration">,
  inventory: readonly DesktopNode[],
) {
  const owners = new Map<string, string>()
  const grants = new Map<
    string,
    {
      owner: string
      generation: string
      node: string
      revision: number
      lifecycle: Peer
      routes: Map<Service, Peer>
    }
  >()
  const nodes = new Set<string>()
  const endpoints = new Set<string>()
  const paths = new Set<string>()
  function claim(values: Set<string>, value: string) {
    if (values.has(value)) throw unavailable()
    values.add(value)
  }
  function claimPath(path: string) {
    if (typeof path !== "string" || path !== resolve(path) || path === "/")
      throw unavailable()
    claim(paths, path)
  }

  for (const {
    node,
    address,
    port,
    user,
    knownHosts,
    grants: entries,
  } of inventory) {
    claim(nodes, node)
    if (!entries.length || typeof user !== "string") throw unavailable()
    claim(endpoints, fleetEndpoint(address, port))
    claimPath(knownHosts)
    function peer(identity: string) {
      claimPath(identity)
      const target = { address, port, user, knownHosts, identity }
      sshOptions(target)
      return target
    }
    for (const { owner, generation, digest, lifecycle, services } of entries) {
      const row = store.activeByGeneration(generation)
      if (
        !row ||
        row.node !== node ||
        row.owner !== owner ||
        binding(row) !== digest ||
        owners.has(owner) ||
        grants.has(digest)
      )
        throw unavailable()

      const routes = new Map<Service, Peer>()
      for (const service of Object.keys(services) as Service[]) {
        requireService(row, service)
        const identity = services[service]
        if (!identity) throw unavailable()
        routes.set(service, peer(identity))
      }
      if (
        !routes.has("chat") ||
        !routes.has("screen") ||
        (row.volumes.length === 3 && !routes.has("memory"))
      )
        throw unavailable()
      grants.set(digest, {
        owner,
        generation,
        node,
        revision: row.revision,
        lifecycle: peer(lifecycle),
        routes,
      })
      owners.set(owner, digest)
    }
  }

  function lookup(node: string, digest: string) {
    const grant = grants.get(digest)
    if (!grant || grant.node !== node) throw unavailable()
    return grant
  }
  return { owners, grants, lookup }
}

export function desktopFleet(
  store: Db["placement"],
  inventory: readonly DesktopNode[],
  password: (owner: string, digest: string) => string,
) {
  const { owners, grants, lookup } = desktopInventory(store, inventory)
  const coordinator = desktopCoordinator(store, {
    approved: (node, digest) => grants.get(digest)?.node === node,
    lifecycle: (node, digest) => sshExchange(lookup(node, digest).lifecycle),
    routes: desktopRoutes(store, (node, digest, service) => {
      const peer = lookup(node, digest).routes.get(service)
      if (!peer) throw unavailable()
      return peer
    }),
    password(owner, digest) {
      if (grants.get(digest)?.owner !== owner) throw unavailable()
      return password(owner, digest)
    },
  })

  return {
    coordinator: {
      ...coordinator,
      shutdown() {
        grants.clear()
        owners.clear()
        return coordinator.shutdown()
      },
    },
    hasService(owner: string, service: Service) {
      const digest = owners.get(owner)
      return !!digest && grants.get(digest)?.routes.has(service) === true
    },
    generationFor(owner: string) {
      const digest = owners.get(owner)
      const grant = digest && grants.get(digest)
      if (!grant) return null
      const row = store.activeByGeneration(grant.generation)
      return row && row.desired !== "stopped" && binding(row) === digest
        ? grant.generation
        : null
    },
    revoke(digest: string) {
      const grant = grants.get(digest)
      if (!grant) return false
      owners.delete(grant.owner)
      return grants.delete(digest)
    },
  }
}
