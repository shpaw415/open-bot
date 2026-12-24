import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { scalingJournal } from "../packages/db/src/scaling"
import { type FleetAdapter, type ScaleSample, scaleFleet } from "./scale-fleet"
import { label, previewScalingPlan } from "./scaling-plan"

export type NovaPool = {
  deployment: string
  project: string
  user: string
  region: string
  flavor: string
  flavorId: string
  image: string
  key: string
  port: string
}

type Target = Parameters<FleetAdapter["create"]>[0]
type Observation = Awaited<ReturnType<FleetAdapter["observe"]>>
// Host evidence is separate from provider status. The trusted sampler must
// fence the proof, configuration and credentials together through current().
export type NovaProof = { node: string; policy: string } & (
  | { state: "never-created" }
  | { state: "verified" | "detached" | "deleted"; machine: string }
)
type Transport = (url: string, init: BunFetchRequestInit) => Promise<Response>
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const identity = /^[a-f0-9]{32}$/
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error("OVHcloud fleet check failed")
}
function object(value: unknown) {
  requireValid(value && typeof value === "object" && !Array.isArray(value))
  return value as Record<string, unknown>
}
function machineId(value: unknown) {
  requireValid(typeof value === "string" && uuid.test(value))
  return value
}

function validExpiry(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)
  )
    return false
  // Reject rollover dates and times normalized by Date.parse.
  const expires = Date.parse(value)
  return (
    expires > Date.now() + 15000 &&
    new Date(expires).toISOString().slice(0, 19) === value.slice(0, 19)
  )
}

function approved(pool: NovaPool, text: string) {
  const plan = previewScalingPlan(text)
  const {
    deployment,
    project,
    user,
    region,
    flavor,
    flavorId,
    image,
    key,
    port,
  } = pool
  requireValid(
    typeof project === "string" &&
      identity.test(project) &&
      typeof user === "string" &&
      identity.test(user) &&
      typeof region === "string" &&
      /^[A-Z]{2,12}[0-9]{1,3}$/.test(region) &&
      region === plan.region &&
      plan.pool &&
      flavor === plan.pool.flavor,
  )
  label(deployment, "deployment")
  label(key, "key")
  machineId(flavorId)
  machineId(image)
  machineId(port)
  const config = {
    deployment,
    project,
    user,
    region,
    flavor,
    flavorId,
    image,
    key,
    port,
  }
  requireValid(isDeepStrictEqual(config, pool))
  return config
}

async function readJson(response: Response) {
  const limit = 512 * 1024
  requireValid(
    response.body &&
      !response.headers.has("content-encoding") &&
      response.headers.get("content-type")?.split(";")[0]?.trim() ===
        "application/json",
  )
  const reader = response.body.getReader()
  const bytes = new Uint8Array(limit)
  let offset = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      requireValid(offset + chunk.value.length <= limit)
      bytes.set(chunk.value, offset)
      offset += chunk.value.length
    }
  } finally {
    reader.releaseLock()
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, offset),
  )
  // JSON.parse collapses duplicate keys, including escaped aliases. In
  // valid JSON each colon outside a string must survive as one object key.
  let keys = 0
  const parsed = JSON.parse(text, (_, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      keys += Object.keys(value).length
    return value
  })
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g))
    if (token === ":") keys--
  requireValid(keys === 0)
  return object(parsed)
}

function nova(
  pool: NovaPool,
  token: string,
  proof: NovaProof | undefined,
  current: () => boolean,
  send: Transport,
  journal: ReturnType<typeof scalingJournal>,
): FleetAdapter {
  const base = `https://compute.${pool.region.toLowerCase()}.cloud.ovh.net/v2.1/${pool.project}/servers`
  function pending(target: Target, machine: string | null) {
    const row = journal.latest()
    requireValid(
      row &&
        row.node === target.node &&
        row.policy === target.policy &&
        row.phase === (machine ? "deleting" : "starting") &&
        row.machine === machine &&
        !journal.held(row.node),
    )
    return row
  }
  const signal = AbortSignal.timeout(15000)
  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ) {
    const auth = path === "identity"
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "Cache-Control": "no-store",
      "X-Auth-Token": token,
    }
    if (auth) headers["X-Subject-Token"] = token
    else headers["X-OpenStack-Nova-API-Version"] = "2.1"
    if (body) headers["Content-Type"] = "application/json"
    requireValid(current() === true && !signal.aborted)
    const response = await send(
      auth
        ? "https://auth.cloud.ovh.net/v3/auth/tokens?nocatalog"
        : base + path,
      {
        method,
        headers,
        signal,
        body: body ? JSON.stringify(body) : undefined,
        tls: { rejectUnauthorized: true },
        proxy: false,
        redirect: "error",
        keepalive: false,
        decompress: false,
        verbose: false,
        credentials: "omit",
      },
    )
    try {
      requireValid(
        !response.redirected &&
          response.status ===
            (method === "POST" ? 202 : method === "DELETE" ? 204 : 200),
      )
      const data = method === "DELETE" ? {} : await readJson(response)
      requireValid(!signal.aborted && current() === true)
      return data
    } finally {
      void response.body?.cancel().catch(() => {})
    }
  }
  async function authenticate() {
    requireValid(
      typeof token === "string" &&
        /^[A-Za-z0-9_.~+-]{1,8192}={0,2}$/.test(token),
    )
    const scope = object((await request("GET", "identity")).token)
    requireValid(
      object(scope.project).id === pool.project &&
        object(scope.user).id === pool.user &&
        validExpiry(scope.expires_at),
    )
  }
  function metadata(target: Target) {
    return {
      open_bot_role: "pool",
      open_bot_deployment: pool.deployment,
      open_bot_policy: target.policy,
      open_bot_node: target.node,
    }
  }
  async function inventory(target: Target | null): Promise<Observation> {
    const list = await request("GET", "/detail?limit=2")
    // A dedicated regional project has room for one server. Never follow
    // pagination links or select a subset of an ambiguous inventory.
    requireValid(
      Array.isArray(list.servers) &&
        list.servers.length <= 1 &&
        (list.servers_links === undefined ||
          (Array.isArray(list.servers_links) && !list.servers_links.length)),
    )
    if (!target) return { state: list.servers.length ? "unknown" : "empty" }
    const matches =
      proof?.node === target.node && proof.policy === target.policy
    if (!list.servers.length) {
      if (matches && proof.state === "never-created")
        return { ...target, state: proof.state }
      if (matches && proof.state === "deleted")
        return {
          ...target,
          state: proof.state,
          dedicated: true,
          machine: machineId(proof.machine),
        }
      return { state: "unknown" }
    }
    const server = object(list.servers[0])
    const machine = machineId(server.id)
    requireValid(
      server.name === target.node &&
        server.tenant_id === pool.project &&
        server.user_id === pool.user &&
        object(server.flavor).id === pool.flavorId &&
        object(server.image).id === pool.image &&
        server.key_name === pool.key &&
        isDeepStrictEqual(server.metadata, metadata(target)),
    )
    const owned = { ...target, machine, dedicated: true as const }
    if (server.status === "BUILD") return { ...owned, state: "busy" }
    requireValid(
      server.status === "ACTIVE" && server["OS-EXT-STS:task_state"] === null,
    )
    if (
      !matches ||
      (proof.state !== "verified" && proof.state !== "detached") ||
      proof.machine !== machine
    )
      return { ...owned, state: "busy" }
    const attachments = server["os-extended-volumes:volumes_attached"]
    requireValid(Array.isArray(attachments))
    // Admission starts with an ephemeral root. Only an admitted node may
    // hold data disks, and they must all be gone before deletion.
    if (proof.state === "detached" || journal.latest()?.phase !== "ready")
      requireValid(!attachments.length)
    for (const disk of attachments) machineId(object(disk).id)
    const ports = (await request("GET", `/${machine}/os-interface`))
      .interfaceAttachments
    requireValid(
      Array.isArray(ports) &&
        ports.length === 1 &&
        object(ports[0]).port_id === pool.port &&
        object(ports[0]).port_state === "ACTIVE",
    )
    return { ...owned, state: proof.state }
  }
  return {
    async observe(target) {
      try {
        await authenticate()
        return await inventory(target)
      } catch {
        return { state: "unknown" }
      }
    },
    async create(target) {
      try {
        requireValid((await inventory(null)).state === "empty")
        const intent = pending(target, null)
        const created = await request("POST", "", {
          server: {
            name: target.node,
            metadata: metadata(target),
            imageRef: pool.image,
            flavorRef: pool.flavorId,
            key_name: pool.key,
            networks: [{ port: pool.port }],
            min_count: 1,
            max_count: 1,
          },
        })
        journal.next(intent, {
          phase: "binding",
          machine: machineId(object(created.server).id),
        })
      } catch {
        throw Error("OVHcloud creation unresolved")
      }
    },
    async remove(target) {
      try {
        const observed = await inventory(target)
        requireValid(
          observed.state === "detached" && observed.machine === target.machine,
        )
        pending(target, target.machine)
        await request("DELETE", `/${target.machine}`)
      } catch {
        throw Error("OVHcloud removal unresolved")
      }
    },
  }
}

// Isolated, trusted operator process only. Do not export the raw mutators.
export function ovhFleet(
  db: Database,
  text: string,
  config: NovaPool,
  send: Transport = fetch,
) {
  const pool = approved(config, text)
  const deployment =
    "ovh-" +
    createHash("sha256").update(JSON.stringify(pool)).digest("base64url")
  const journal = scalingJournal(db)
  function reconcile(sample: ScaleSample, token: string, proof?: NovaProof) {
    const { current } = sample
    const provider = nova(
      pool,
      token,
      structuredClone(proof),
      () => !db.inTransaction && current() === true,
      send,
      journal,
    )
    return scaleFleet(db, text, deployment, provider).reconcile(sample)
  }
  return { reconcile, status: journal.latest }
}
