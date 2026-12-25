import { Database } from "bun:sqlite"
import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { desktopPlacement } from "../apps/control/src/desktop-placement"
import {
  sandboxInput,
  sandboxProfile,
} from "../apps/control/src/nodes/sandbox-grant"
import type { Peer } from "../apps/control/src/nodes/ssh"
import { run } from "../apps/control/src/nodes/ssh-test-support"
import {
  type WorkerCall,
  workerSnapshot,
} from "../apps/control/src/nodes/worker-grant"
import { runWorkerCall } from "../apps/control/src/nodes/worker-session"
import { workerNode } from "../apps/control/src/nodes/worker-test-support"
import { digest } from "../apps/control/src/workers/placement"
import {
  controlResources,
  workerLimits,
} from "../apps/control/src/workers/resources"
import { openDatabase } from "../packages/db/src"
import { placementStore } from "../packages/db/src/placement"
import { type NovaBootstrap, prepareBootstrap } from "./ovh-bootstrap"
import { instanceStamp } from "./ovh-node-probe"
import { type NovaPool, type NovaProof, ovhFleet } from "./ovh-nova"
import type { UsageConfig } from "./ovh-usage"
import { demandSampler } from "./scaling-demand"
import { scalingPilot } from "./scaling-pilot"
import { previewScalingPlan } from "./scaling-plan"
import { scheduledScalingPilot } from "./scaling-scheduler"
import type { SpendEvidence } from "./scaling-spend"
import { monitoredScalingPilot } from "./scaling-telemetry"

const pool: NovaPool = {
  deployment: "approved",
  project: "a".repeat(32),
  user: "b".repeat(32),
  region: "GRA11",
  flavor: "example-small",
  flavorId: crypto.randomUUID(),
  image: crypto.randomUUID(),
  port: crypto.randomUUID(),
  key: "approved-node",
}
const base = `https://compute.gra11.cloud.ovh.net/v2.1/${pool.project}/servers`
const identity = "https://auth.cloud.ovh.net/v3/auth/tokens?nocatalog"
const list = `${base}/detail?limit=2`
const secret = "test-token-without-authority"
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

function required<T>(value: T | null) {
  if (!value) throw Error("Missing lifecycle")
  return value
}

function reading(scope: string): SpendEvidence {
  const observedAt = Date.now()
  const line = () => ({ accruedMicros: 0, remainingMicros: 0 })
  return {
    scope,
    observedAt,
    period: new Date(observedAt).toISOString().slice(0, 7),
    currency: "CAD",
    fixed: {
      control: line(),
      manual: line(),
      network: line(),
      storage: line(),
      backups: line(),
    },
    hourlyMicros: 75000,
    computeMicros: 0,
  }
}

function setup(kinds = ["desktop"]) {
  const root = mkdtempSync(join(tmpdir(), "ob-nova-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, "db.sqlite")
  const control = openDatabase(path)
  cleanup.push(() => control.close())
  const db = new Database(path)
  cleanup.push(() => db.close())
  const raw = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../deploy/scaling.example.json"),
      "utf8",
    ),
  )
  raw.region = pool.region
  for (const m of [...raw.manual, raw.pool]) {
    m.capacity.cpuMillis = 4000
    m.capacity.memoryMiB = 8192
    m.capacity.kinds = kinds
    m.capacity.volumeSlots = 3
  }
  const text = JSON.stringify(raw)
  function key(name: string) {
    const file = join(root, name)
    run("/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", file)
    return readFileSync(`${file}.pub`, "utf8").split(" ").slice(0, 2).join(" ")
  }
  const bootstrap: NovaBootstrap = {
    probeKey: key("probe"),
    address: "10.10.0.20",
    identity: join(root, "probe"),
    knownHosts: join(root, "pin"),
    images: {
      agent: `sha256:${"1".repeat(64)}`,
      screen: `sha256:${"2".repeat(64)}`,
      memory: `sha256:${"3".repeat(64)}`,
      ...(kinds.includes("worker")
        ? { worker: `sha256:${"4".repeat(64)}` }
        : {}),
      ...(kinds.includes("sandbox")
        ? { sandbox: `sha256:${"5".repeat(64)}` }
        : {}),
    },
  }
  const pin = `${bootstrap.address} ${key("host")}\n`
  writeFileSync(bootstrap.knownHosts, pin, { mode: 0o600 })
  const store = placementStore(db)
  const healthyManual = ["local", "second"]
  for (const m of previewScalingPlan(text).manual) store.register(m)
  store.quota("desktop", 10, 2)
  const desktop = (userId: string) =>
    desktopPlacement(
      { userId, cpuCores: null, memoryMb: null },
      {
        home: `${userId}-home`,
        usrLocal: `${userId}-usr`,
        personalMemory: `${userId}-mem`,
        region: pool.region,
        pinnedNode: null,
        diskMiB: 512,
      },
      `${userId}-wake`,
    )
  for (const id of ["first", "second"])
    store.reserve(desktop(id), healthyManual)
  const calls: { url: string; init: BunFetchRequestInit; locked: boolean }[] =
    []
  const machine = crypto.randomUUID()
  const server: Record<string, unknown> = {
    id: machine,
    status: "ACTIVE",
    tenant_id: pool.project,
    user_id: pool.user,
    key_name: pool.key,
    flavor: { id: pool.flavorId },
    image: { id: pool.image },
    "OS-EXT-STS:task_state": null,
    "os-extended-volumes:volumes_attached": [],
  }
  const cloud = {
    current: true,
    probe: (req: string) =>
      `${[req, "a".repeat(64), "b".repeat(64), instanceStamp(req.split(" ")[2], machine)].join(" ")}\n`,
    loseCreateReply: false,
    servers: [] as unknown[],
    token: {
      project: { id: pool.project },
      user: { id: pool.user },
      expires_at: "2099-01-01T00:00:00Z",
    },
    ports: [
      {
        port_id: pool.port,
        port_state: "ACTIVE",
        fixed_ips: [{ ip_address: bootstrap.address }],
      },
    ],
    intercept: (
      _url: string,
      _init: BunFetchRequestInit,
    ): Response | undefined => undefined,
  }
  async function send(url: string, init: BunFetchRequestInit) {
    calls.push({ url, init, locked: db.inTransaction })
    const override = cloud.intercept(url, init)
    if (override) return override
    if (url === identity) return Response.json({ token: cloud.token })
    if (url === list) return Response.json({ servers: cloud.servers })
    if (url === base && init.method === "POST") {
      const { name, metadata } = JSON.parse(String(init.body)).server
      Object.assign(server, { name, metadata })
      cloud.servers = [server]
      if (cloud.loseCreateReply) throw Error(secret)
      return Response.json({ server: { id: machine } }, { status: 202 })
    }
    if (url === `${base}/${machine}/os-interface`)
      return Response.json({ interfaceAttachments: cloud.ports })
    if (url === `${base}/${machine}` && init.method === "DELETE") {
      cloud.servers = []
      return new Response(null, { status: 204 })
    }
    throw Error("Unexpected request")
  }
  const open = (config = pool, boot: NovaBootstrap | null = bootstrap) =>
    ovhFleet(db, text, config, boot, send, async (options, request, signal) => {
      expect(db.inTransaction).toBeFalse()
      expect(signal?.aborted).toBeFalse()
      expect(options).toContain("ob-probe")
      expect(options).toContain(bootstrap.address)
      return cloud.probe(request)
    })
  const pilotArgs: Parameters<typeof scalingPilot> = [
    control,
    text,
    pool,
    bootstrap,
    { sandboxWaitMs: 1000, workerWaitMs: 500 },
    send,
    async (_options, request) => cloud.probe(request),
  ]
  const pilot = () => scalingPilot(...pilotArgs)
  const scheduler = () => scheduledScalingPilot(...pilotArgs)
  const fleet = open()
  const queued = {
    spend: reading(fleet.spendScope()),
    healthyManual,
    current: () => cloud.current,
    demand: { kind: "queued" as const, request: desktop("alice") },
  }
  const idle = { ...queued, demand: { kind: "idle" as const, idleMs: 300000 } }
  function proof(state: "verified" | "deleted" | "detached") {
    const { node, policy } = required(fleet.status())
    return { state, node, policy, machine }
  }
  async function drain() {
    expect(await fleet.reconcile(queued, secret)).toBe("create")
    expect(await fleet.reconcile(queued, secret, proof("verified"))).toBe(
      "ready",
    )
    expect(await fleet.reconcile(idle, secret, proof("verified"))).toBe(
      "draining",
    )
  }
  const writes = () => calls.filter((c) => c.init.method !== "GET")
  return {
    root,
    key,
    send,
    pilot,
    scheduler,
    desktop,
    open,
    bootstrap,
    text,
    pin,
    fleet,
    queued,
    idle,
    cloud,
    server,
    machine,
    proof,
    drain,
    writes,
    calls,
  }
}

test("one private server, independent readiness, drain and terminal proof across restarts", async () => {
  const {
    fleet,
    bootstrap,
    text,
    open,
    cloud,
    queued,
    idle,
    machine,
    server,
    proof,
    calls,
    writes,
  } = setup()
  expect(await fleet.reconcile(queued, secret)).toBe("create")
  expect(fleet.status()).toMatchObject({ phase: "starting", machine })
  const { node, policy } = required(fleet.status())
  expect(calls.map((c) => c.url)).toEqual([identity, list, list, base])
  expect(JSON.parse(String(writes()[0].init.body))).toEqual({
    server: {
      name: node,
      metadata: {
        open_bot_role: "pool",
        open_bot_deployment: pool.deployment,
        open_bot_node: node,
        open_bot_policy: policy,
      },
      imageRef: pool.image,
      flavorRef: pool.flavorId,
      key_name: pool.key,
      config_drive: true,
      user_data: prepareBootstrap(text, bootstrap).userData(node),
      networks: [{ port: pool.port }],
      min_count: 1,
      max_count: 1,
    },
  })
  server.status = "BUILD"
  expect(await open().reconcile(queued, secret, proof("verified"))).toBe(
    "starting",
  )
  server.status = "ACTIVE"
  expect(await fleet.reconcile(queued, secret)).toBe("starting")
  expect(await fleet.reconcile(queued, secret, proof("verified"))).toBe("ready")
  expect(await fleet.reconcile(idle, secret, proof("verified"))).toBe(
    "draining",
  )
  expect(await fleet.reconcile(idle, secret)).toBe("draining")
  expect(await fleet.reconcile(idle, secret, proof("detached"))).toBe("delete")
  expect(cloud.servers).toHaveLength(0)
  expect(await open().reconcile(idle, secret)).toBe("unknown")
  expect(await open().reconcile(idle, secret, proof("deleted"))).toBe("removed")
  expect(writes().map((c) => [c.init.method, c.url])).toEqual([
    ["POST", base],
    ["DELETE", `${base}/${machine}`],
  ])
  for (const { url, init, locked } of calls) {
    expect(locked).toBeFalse()
    expect(init).toMatchObject({
      redirect: "error",
      proxy: false,
      verbose: false,
      decompress: false,
      keepalive: false,
      tls: { rejectUnauthorized: true },
    })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const headers = new Headers(init.headers)
    expect(headers.get("X-Auth-Token")).toBe(secret)
    expect(headers.get("X-Subject-Token")).toBe(
      url === identity ? secret : null,
    )
    expect(headers.get("X-OpenStack-Nova-API-Version")).toBe(
      url === identity ? null : "2.1",
    )
  }
})

test("reject endpoint injection, extra settings, wrong scope and expired credentials before Nova", async () => {
  const { open, fleet, cloud, queued, calls } = setup()
  for (const patch of [
    { region: "GRA11.evil" },
    { project: "../" },
    { user: "" },
    { port: "" },
    { image: "latest" },
    { key: "a b" },
    { flavor: "other" },
    { flavorId: "../" },
    { extra: "option" },
  ])
    expect(() => open({ ...pool, ...patch })).toThrow()
  expect(await fleet.reconcile(queued, "bad\nheader")).toBe("unknown")
  expect(calls).toHaveLength(0)
  const original = cloud.token
  for (const patch of [
    { user: { id: pool.project } },
    { project: { id: pool.user } },
    { expires_at: "2000-01-01T00:00:00Z" },
    { expires_at: "invalid" },
    { expires_at: "2099" },
    { expires_at: "2099-02-31T00:00:00Z" },
    { expires_at: "2099-02-01T24:00:00Z" },
  ]) {
    cloud.token = { ...original, ...patch }
    expect(await fleet.reconcile(queued, secret)).toBe("unknown")
  }
  expect(calls.map((c) => c.url)).toEqual(Array(7).fill(identity))
  expect(fleet.status()).toBeNull()
})

test("partial, malformed, oversized, redirected or foreign inventories never authorize creation", async () => {
  const { fleet, queued, cloud, writes } = setup()
  const json = { headers: { "Content-Type": "application/json" } }
  for (const response of [
    Response.json({ servers: [{}] }),
    Response.json({ servers: [{}, {}] }),
    Response.json({
      servers: [],
      servers_links: [{ rel: "next", href: "https://example.org" }],
    }),
    Response.json({ servers: null }),
    Response.json({}),
    Response.json({ servers: [] }, { status: 206 }),
    new Response(null, {
      status: 302,
      headers: { location: "https://example.org" },
    }),
    new Response('{"serv\\u0065rs":[{}],"servers":[]}', json),
    new Response('{"servers":[]'),
    new Response('{"servers":[]}', {
      headers: { ...json.headers, "content-encoding": "gzip" },
    }),
    Response.json({ servers: [], noise: "a".repeat(512 * 1024) }),
  ]) {
    cloud.intercept = (url) => (url === list ? response : undefined)
    expect(await fleet.reconcile(queued, secret)).toBe("unknown")
  }
  expect(writes()).toHaveLength(0)
  expect(fleet.status()).toBeNull()
})

test("changed inventory or withdrawal after intent blocks dispatch, uncertain creation never retries", async () => {
  for (const mode of ["withdraw", "occupied", "timeout", "quota"]) {
    const { fleet, open, queued, cloud, writes } = setup()
    let count = 0
    cloud.intercept = (url) => {
      if (url === list && ++count === 2) {
        if (mode === "withdraw") cloud.current = false
        if (mode === "occupied") return Response.json({ servers: [{}] })
      }
      if (url === base) {
        if (mode === "quota")
          return Response.json({ error: secret }, { status: 403 })
        throw Error(secret)
      }
    }
    await expect(fleet.reconcile(queued, secret)).rejects.toThrow(
      /^OVHcloud creation unresolved$/,
    )
    cloud.current = true
    const { node, policy } = required(fleet.status())
    expect(await open().reconcile(queued, secret)).toBe("unknown")
    expect(
      await open().reconcile(queued, secret, {
        node,
        policy,
        state: "never-created",
      }),
    ).toBe("removed")
    expect(writes()).toHaveLength(["quota", "timeout"].includes(mode) ? 1 : 0)
  }
})

test("changes in policy, server identity, proof and port cannot admit or delete another machine", async () => {
  const { fleet, open, cloud, queued, server, proof, writes } = setup()
  expect(await fleet.reconcile(queued, secret)).toBe("create")
  for (const patch of [
    { image: crypto.randomUUID() },
    { port: crypto.randomUUID() },
    { deployment: "new" },
    { project: pool.user },
  ])
    await expect(
      open({ ...pool, ...patch }).reconcile(queued, secret),
    ).rejects.toThrow("stale")
  const verified = proof("verified")
  for (const patch of [
    { policy: "wrong" },
    { node: "wrong" },
    { machine: crypto.randomUUID() },
  ])
    expect(
      await fleet.reconcile(queued, secret, { ...verified, ...patch }),
    ).toBe("starting")
  for (const key of [
    "id",
    "name",
    "tenant_id",
    "user_id",
    "flavor",
    "image",
    "key_name",
    "metadata",
    "status",
    "OS-EXT-STS:task_state",
    "os-extended-volumes:volumes_attached",
  ]) {
    const value = server[key]
    server[key] = "wrong"
    expect(await fleet.reconcile(queued, secret, verified)).toBe("unknown")
    server[key] = value
  }
  cloud.ports.push({ ...cloud.ports[0] })
  expect(await fleet.reconcile(queued, secret, verified)).toBe("unknown")
  expect(fleet.status()?.phase).toBe("starting")
  expect(writes()).toHaveLength(1)
})

test("retain detached holds on reattachment, last moment port changes or lost DELETE response", async () => {
  for (const mode of ["volume", "port", "timeout"]) {
    const { drain, cloud, fleet, idle, server, proof, writes, open } = setup()
    await drain()
    const key = "os-extended-volumes:volumes_attached"
    server[key] = [{ id: "retained" }]
    expect(await fleet.reconcile(idle, secret, proof("detached"))).toBe(
      "unknown",
    )
    server[key] = []
    let count = 0
    cloud.intercept = (url, init) => {
      if (url === list && ++count === 2) {
        if (mode === "volume") server[key] = [{ id: "retained" }]
        if (mode === "port") cloud.ports[0].port_id = crypto.randomUUID()
      }
      if (init.method === "DELETE") throw Error(secret)
      return undefined
    }
    await expect(
      fleet.reconcile(idle, secret, proof("detached")),
    ).rejects.toThrow(/^OVHcloud removal unresolved$/)
    expect(fleet.status()?.phase).toBe("deleting")
    if (mode !== "timeout")
      expect(await open().reconcile(idle, secret, proof("detached"))).toBe(
        "unknown",
      )
    server[key] = []
    cloud.ports[0].port_id = pool.port
    expect(await open().reconcile(idle, secret, proof("detached"))).toBe(
      "deleting",
    )
    expect(writes()).toHaveLength(mode === "timeout" ? 2 : 1)
    expect(fleet.status()?.phase).toBe("deleting")
  }
})

test("recover an accepted POST after a lost reply and admit only an empty, independently verified host", async () => {
  const { open, queued, cloud, fleet, server, machine, proof, writes } = setup()
  cloud.loseCreateReply = true
  cloud.token.expires_at = "2099-01-01T00:00:00.123456Z"
  await expect(fleet.reconcile(queued, secret)).rejects.toThrow(
    /^OVHcloud creation unresolved$/,
  )
  expect(fleet.status()).toMatchObject({ phase: "starting", machine: null })
  const resumed = open()
  expect(await resumed.reconcile(queued, secret)).toBe("starting")
  expect(resumed.status()).toMatchObject({ phase: "starting", machine })
  const key = "os-extended-volumes:volumes_attached"
  for (const disks of [[null], [{ id: crypto.randomUUID() }]]) {
    server[key] = disks
    expect(await resumed.reconcile(queued, secret, proof("verified"))).toBe(
      "unknown",
    )
    expect(resumed.status()?.phase).toBe("starting")
  }
  server[key] = []
  expect(await resumed.reconcile(queued, secret, proof("verified"))).toBe(
    "ready",
  )
  expect(writes()).toHaveLength(1)
})

test("bootstrap is bound to the operation and carries only a restricted key and approved grant", async () => {
  const { fleet, queued, bootstrap, writes, open, calls } = setup()
  expect(await open(pool, null).reconcile(queued, secret)).toBe("unknown")
  expect(calls).toHaveLength(0)
  const invalid: Array<Partial<NovaBootstrap> & { extra?: boolean }> = [
    { address: "1.2.3.4" },
    { address: "10.0.0.5/24" },
    { address: "10.10.0.20\n" },
    { probeKey: `${bootstrap.probeKey} comment` },
    { probeKey: `${bootstrap.probeKey}\nsecond key` },
    { images: { ...bootstrap.images, worker: "latest" } },
    { images: { agent: "latest" } },
    { identity: "/tmp/../key" },
    { knownHosts: bootstrap.identity },
    { extra: true },
  ]
  for (const patch of invalid)
    expect(() => open(pool, { ...bootstrap, ...patch })).toThrow()
  expect(await fleet.reconcile(queued, secret)).toBe("create")
  const payload = Buffer.from(
    JSON.parse(String(writes()[0].init.body)).server.user_data,
    "base64",
  ).toString()
  expect(payload.startsWith("#cloud-config\n")).toBeTrue()
  const config = JSON.parse(payload.slice("#cloud-config\n".length))
  expect(config).toMatchObject({
    users: [],
    disable_root: true,
    ssh_pwauth: false,
    allow_public_ssh_keys: false,
    ssh_deletekeys: true,
    ssh_genkeytypes: ["ed25519"],
  })
  expect(config.write_files).toHaveLength(2)
  const [grant, key] = config.write_files
  expect(grant).toMatchObject({
    path: "/etc/open-bot/capacity.json",
    owner: "ob-probe:ob-probe",
    permissions: "0400",
    defer: true,
  })
  expect(JSON.parse(grant.content)).toMatchObject({
    id: fleet.status()?.node,
    images: bootstrap.images,
    region: pool.region,
    capacity: { kinds: ["desktop"] },
  })
  expect(key).toEqual({
    path: "/etc/ssh/authorized_keys/ob-probe",
    owner: "root:root",
    permissions: "0644",
    defer: true,
    content: `restrict,command="cd /opt/open-bot && exec /usr/local/bin/bun --no-env-file /opt/open-bot/scripts/ovh-node-probe.ts" ${bootstrap.probeKey}\n`,
  })
  for (const value of [
    bootstrap.identity,
    bootstrap.knownHosts,
    secret,
    pool.project,
    pool.user,
    "PRIVATE KEY",
  ])
    expect(payload).not.toContain(value)
  for (const patch of [
    { address: "10.10.0.21" },
    { images: { ...bootstrap.images, agent: `sha256:${"4".repeat(64)}` } },
  ])
    await expect(
      open(pool, { ...bootstrap, ...patch }).reconcile(queued, secret),
    ).rejects.toThrow("stale")
  expect(writes()).toHaveLength(1)
})

test("hold startup on wrong network, mismatched host identity, stale SSH reply and key replacement", async () => {
  const { fleet, queued, bootstrap, cloud, proof, pin, server } = setup()
  await fleet.reconcile(queued, secret)
  const attempt = () => fleet.reconcile(queued, secret, proof("verified"))
  const reply = cloud.probe
  let stale = ""
  cloud.probe = (request) => {
    stale = reply(request)
    return stale.replace(
      instanceStamp(request.split(" ")[2], String(server.id)),
      "0".repeat(64),
    )
  }
  cloud.ports[0].fixed_ips[0].ip_address = "10.10.0.21"
  expect(await attempt()).toBe("unknown")
  expect(stale).toBe("")
  cloud.ports[0].fixed_ips[0].ip_address = bootstrap.address
  for (const line of [
    pin + pin,
    `* ${pin.slice(bootstrap.address.length + 1)}`,
    `${bootstrap.address} ${bootstrap.probeKey}`,
  ]) {
    writeFileSync(bootstrap.knownHosts, line)
    expect(await attempt()).toBe("unknown")
    expect(stale).toBe("")
  }
  writeFileSync(bootstrap.knownHosts, pin)
  expect(await attempt()).toBe("unknown")
  expect(stale).not.toBe("")
  cloud.probe = () => stale
  expect(await attempt()).toBe("unknown")
  cloud.probe = (request) => {
    writeFileSync(bootstrap.knownHosts, pin)
    return reply(request)
  }
  expect(await attempt()).toBe("unknown")
  cloud.probe = (request) => {
    server["os-extended-volumes:volumes_attached"] = [
      { id: crypto.randomUUID() },
    ]
    return reply(request)
  }
  expect(await attempt()).toBe("unknown")
  expect(fleet.status()?.phase).toBe("starting")
  server["os-extended-volumes:volumes_attached"] = []
  cloud.probe = reply
  expect(await attempt()).toBe("ready")
})

test("withdrawal after SSH and before the final Nova response fences admission", async () => {
  const { fleet, queued, bootstrap, cloud, proof, pin } = setup()
  await fleet.reconcile(queued, secret)
  let reads = 0
  cloud.intercept = (url) => {
    if (url === list && ++reads === 2) writeFileSync(bootstrap.knownHosts, pin)
    return undefined
  }
  await expect(
    fleet.reconcile(queued, secret, proof("verified")),
  ).rejects.toThrow("stale")
  expect(fleet.status()?.phase).toBe("starting")
})

test("a matching private key is required before intent and must survive the final create check", async () => {
  const { bootstrap, open, queued, fleet, cloud, writes, pin } = setup()
  const other = pin.trim().slice(bootstrap.address.length + 1)
  for (const patch of [
    { identity: `${bootstrap.identity}-missing` },
    { probeKey: other },
  ]) {
    expect(
      await open(pool, { ...bootstrap, ...patch }).reconcile(queued, secret),
    ).toBe("unknown")
    expect(fleet.status()).toBeNull()
  }
  let reads = 0
  cloud.intercept = (url) => {
    if (url === list && ++reads === 2)
      writeFileSync(bootstrap.identity, readFileSync(bootstrap.identity))
    return undefined
  }
  await expect(fleet.reconcile(queued, secret)).rejects.toThrow(
    "creation unresolved",
  )
  expect(writes()).toHaveLength(0)
  expect(fleet.status()?.phase).toBe("starting")
})

test("host pins may arrive after provisioning and key loss cannot prevent deletion", async () => {
  const { bootstrap, queued, fleet, idle, proof, pin } = setup()
  rmSync(bootstrap.knownHosts)
  expect(await fleet.reconcile(queued, secret)).toBe("create")
  expect(await fleet.reconcile(queued, secret, proof("verified"))).toBe(
    "unknown",
  )
  writeFileSync(bootstrap.knownHosts, pin, { mode: 0o600 })
  expect(await fleet.reconcile(queued, secret, proof("verified"))).toBe("ready")
  rmSync(bootstrap.identity)
  expect(await fleet.reconcile(idle, secret, proof("verified"))).toBe(
    "draining",
  )
  expect(await fleet.reconcile(idle, secret, proof("detached"))).toBe("delete")
  expect(await fleet.reconcile(idle, secret, proof("deleted"))).toBe("removed")
})

test("a cancelled wake during Nova inventory cannot commit a create", async () => {
  const f = setup()
  const sample = demandSampler(
    { sandboxWaitMs: 3000, workerWaitMs: 500 },
    () => 100,
  )
  const view = {
    manual: f.queued.healthyManual.map((id) => ({ id, availableMiB: 8192 })),
    observedAt: 100,
    pending: [
      {
        reason: "capacity" as const,
        request: f.queued.demand.request,
        enteredAt: 100,
        capacitySince: 100,
        deadline: 20000,
      },
    ],
    idle: null,
    current: f.queued.current,
  }
  f.cloud.intercept = (url) => {
    if (url === list) sample({ ...view, pending: [] })
    return undefined
  }
  await expect(
    f.fleet.reconcile({ ...sample(view).input, spend: f.queued.spend }, secret),
  ).rejects.toThrow()
  expect(f.writes()).toHaveLength(0)
  expect(f.fleet.status()).toBeNull()
  f.cloud.intercept = () => undefined
  expect(
    await f.fleet.reconcile(
      { ...sample(view).input, spend: f.queued.spend },
      secret,
    ),
  ).toBe("create")
  expect(f.writes()).toHaveLength(1)
})

function billingClock() {
  const now = spyOn(Date, "now").mockReturnValue(
    Date.UTC(2028, 1, 29, 23, 59, 30),
  )
  cleanup.push(() => now.mockRestore())
  return now
}

test("exact retained projections and higher live rates freeze a new purchase at equality", async () => {
  billingClock()
  const { fleet, queued, writes } = setup()
  const { spend } = queued
  spend.fixed.storage = { accruedMicros: 12000000, remainingMicros: 9000000 }
  spend.computeMicros = 1000000
  expect(fleet.spendReport(spend)).toMatchObject({
    phase: "empty",
    currency: "CAD",
    period: "2028-02",
    budget: "100.000000",
    alert: "capacity",
    frozen: true,
    accrued: "13.000000",
    projected: "47.000000",
    withCapacity: "100.000000",
  })
  expect(await fleet.reconcile(queued, secret)).toBe("budget")
  spend.fixed.storage.remainingMicros--
  spend.hourlyMicros++
  expect(await fleet.reconcile(queued, secret)).toBe("budget")
  spend.hourlyMicros = 1
  expect(fleet.spendReport(spend)).toMatchObject({
    withCapacity: "99.999999",
    alert: null,
    frozen: false,
    compute: { hourly: "0.075000" },
  })
  expect(writes()).toEqual([])
  expect(await fleet.reconcile(queued, secret)).toBe("create")
})

test("missing, stale, partial, malformed or foreign spend evidence cannot buy a VM", async () => {
  billingClock()
  const { fleet, queued, open, writes } = setup()
  const { spend } = queued
  const foreign = open({ ...pool, project: pool.user })
  for (const invalid of [
    undefined,
    { ...spend, period: "2028-03" },
    { ...spend, currency: "USD" },
    { ...spend, scope: foreign.spendScope() },
    { ...spend, observedAt: Date.now() + 1 },
    { ...spend, observedAt: Date.now() - 60000 },
    { ...spend, hourlyMicros: 0 },
    { ...spend, computeMicros: 1.5 },
    { ...spend, computeMicros: -1 },
    { ...spend, computeMicros: 2 ** 53 },
    { ...spend, extra: "hidden" },
    {
      ...spend,
      fixed: {
        ...spend.fixed,
        backups: { accruedMicros: NaN, remainingMicros: 1 },
      },
    },
    {
      ...spend,
      fixed: { ...spend.fixed, network: undefined },
    } as unknown as SpendEvidence,
  ]) {
    expect(fleet.spendReport(invalid)).toMatchObject({
      alert: "unavailable",
      frozen: true,
    })
    expect(await fleet.reconcile({ ...queued, spend: invalid }, secret)).toBe(
      "budget",
    )
  }
  expect(fleet.status()).toBeNull()
  expect(writes()).toEqual([])
})

test("an occupied slot is priced through deletion and prior charges survive replacement", async () => {
  billingClock()
  const { fleet, queued, idle, proof, open, writes } = setup()
  const old = queued.spend
  const fresh = () => ({
    ...reading(fleet.spendScope()),
    computeMicros: 64925000,
  })
  function active(phase: string) {
    const report = open().spendReport(fresh())
    expect(report).toMatchObject({
      phase,
      alert: "projected",
      frozen: true,
      projected: "100.000000",
      compute: { accrued: "64.925000", projected: "65.000000" },
    })
    for (const id of [
      old.scope,
      pool.project,
      pool.deployment,
      "alice",
      fleet.status()?.node,
    ])
      if (id) expect(JSON.stringify(report)).not.toContain(id)
  }
  expect(await fleet.reconcile(queued, secret)).toBe("create")
  active("starting")
  expect(
    await fleet.reconcile(
      { ...queued, spend: fresh() },
      secret,
      proof("verified"),
    ),
  ).toBe("ready")
  active("ready")
  expect(
    await fleet.reconcile(
      { ...queued, spend: fresh() },
      secret,
      proof("verified"),
    ),
  ).toBe("keep")
  expect(
    await fleet.reconcile(
      { ...idle, spend: undefined },
      secret,
      proof("verified"),
    ),
  ).toBe("draining")
  active("draining")
  expect(await fleet.reconcile(idle, secret, proof("detached"))).toBe("delete")
  active("deleting")
  expect(await fleet.reconcile(idle, secret, proof("deleted"))).toBe("removed")
  expect(fleet.spendReport(fresh())).toMatchObject({
    phase: "removed",
    projected: "99.925000",
    alert: "capacity",
  })
  for (const spend of [old, fresh()])
    expect(await open().reconcile({ ...queued, spend }, secret)).toBe("budget")
  expect(writes()).toHaveLength(2)
})

test("spend approval expires at UTC rollover or withdrawal before the final POST", async () => {
  const now = billingClock()
  for (const cut of ["first", "second", "backward"]) {
    const at = Date.UTC(2028, 1, 29, 23, 59, 30)
    now.mockReturnValue(at)
    const { fleet, queued, cloud, writes } = setup()
    let reads = 0
    cloud.intercept = (url) => {
      if (url === list && ++reads === (cut === "first" ? 1 : 2))
        now.mockReturnValue(cut === "backward" ? at - 1 : at + 30000)
      return undefined
    }
    if (cut === "first") {
      expect(await fleet.reconcile(queued, secret)).toBe("budget")
      expect(fleet.status()).toBeNull()
    } else {
      await expect(fleet.reconcile(queued, secret)).rejects.toThrow(
        "creation unresolved",
      )
      expect(fleet.status()?.phase).toBe("starting")
    }
    expect(writes()).toEqual([])
  }
})

test("current UTC month and large sums cannot understate spend", () => {
  billingClock().mockReturnValue(Date.UTC(2028, 2, 1))
  const { fleet, queued } = setup()
  expect(fleet.spendReport(queued.spend)).toMatchObject({
    withCapacity: "90.800000",
  })
  const spend = queued.spend
  spend.computeMicros = Number.MAX_SAFE_INTEGER
  spend.fixed.network.accruedMicros = Number.MAX_SAFE_INTEGER
  expect(fleet.spendReport(spend)).toMatchObject({
    accrued: "18014398509.481982",
    alert: "spent",
    frozen: true,
  })
})

test("spending evidence rejects live properties at every level without invoking them", async () => {
  billingClock()
  const { fleet, queued, writes } = setup()
  let reads = 0
  for (const path of [
    "timestamp",
    "fixed",
    "charge",
    "amount",
    "proxy",
    "hidden",
  ]) {
    const spend = reading(fleet.spendScope())
    const get = () => {
      reads++
      return Date.now()
    }
    if (path === "timestamp")
      Object.defineProperty(spend, "observedAt", { get })
    if (path === "fixed") Object.defineProperty(spend, "fixed", { get })
    if (path === "charge")
      Object.defineProperty(spend.fixed, "control", { get })
    if (path === "amount")
      Object.defineProperty(spend.fixed.control, "accruedMicros", { get })
    if (path === "proxy") spend.fixed = new Proxy(spend.fixed, { get })
    if (path === "hidden") Object.defineProperty(spend, "other", { value: 123 })
    expect(fleet.spendReport(spend)).toMatchObject({
      alert: "unavailable",
      frozen: true,
    })
    expect(await fleet.reconcile({ ...queued, spend }, secret)).toBe("budget")
  }
  expect(reads).toBe(0)
  expect(writes()).toEqual([])
  expect(fleet.status()).toBeNull()
})

function pilotView(f: ReturnType<typeof setup>) {
  const observedAt = performance.now()
  return {
    observedAt,
    manual: f.queued.healthyManual.map((id) => ({ id, availableMiB: 8192 })),
    current: f.queued.current,
    idle: null,
    pending: [
      { reason: "policy" as const },
      { reason: "database" as const },
      {
        reason: "capacity" as const,
        request: f.queued.demand.request,
        enteredAt: observedAt,
        capacitySince: observedAt,
        deadline: observedAt + 10000,
      },
    ],
  }
}

test("only the desktop that triggered creation sees its server prepare, until placement", async () => {
  const f = setup()
  const { resume, progress, tick, spendScope } = f.pilot()
  const { read, db } = progress
  resume()
  const enteredAt = performance.now()
  function queue() {
    const snapshot = pilotView(f)
    const timing = {
      reason: "capacity" as const,
      enteredAt,
      capacitySince: enteredAt,
      deadline: enteredAt + 10000,
    }
    return {
      ...snapshot,
      pending: ["first", "alice", "bob"].map((owner) => ({
        ...timing,
        request: f.desktop(owner),
      })),
    }
  }
  expect(await tick(queue(), secret, undefined)).toBe("budget")
  expect(read("alice", "alice-wake")?.stage).toBe("queued")
  expect(await tick(queue(), secret, reading(spendScope()))).toBe("create")
  expect(read("first", "first-wake")).toBeNull()
  expect(read("alice", "alice-wake")?.stage).toBe("provisioning")
  expect(read("bob", "bob-wake")?.stage).toBe("queued")
  expect(read("bob", "alice-wake")).toBeNull()
  expect(read("alice", "bob-wake")).toBeNull()
  expect(f.pilot().progress.read("alice", "alice-wake")).toBeNull()
  expect(
    await tick(queue(), secret, reading(spendScope()), f.proof("verified")),
  ).toBe("ready")
  expect(read("alice", "alice-wake")?.stage).toBe("prepared")
  const node = required(f.fleet.status()).node
  db.placement.reserve(f.desktop("alice"), [node])
  expect(read("alice", "alice-wake")).toBeNull()
  expect(read("bob", "bob-wake")?.stage).toBe("queued")
  expect(f.writes()).toHaveLength(1)
  expect(JSON.stringify(f.writes())).not.toContain("alice")
})

test("a changed job deadline cannot inherit the prior server even with identical placement fields", async () => {
  const f = setup()
  const pilot = f.pilot()
  pilot.resume()
  const snapshot = pilotView(f)
  const read = () => pilot.progress.read("alice", "alice-wake")
  await pilot.tick(snapshot, secret, reading(pilot.spendScope()))
  expect(read()?.stage).toBe("provisioning")
  for (const item of snapshot.pending) {
    if (item.reason === "capacity") item.deadline += 100
  }
  await pilot.tick(snapshot, secret, reading(pilot.spendScope()))
  expect(read()?.stage).toBe("queued")
})

test("progress expires with the scheduler, and pause and revocation discard observations", async () => {
  const f = setup()
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const pilot = f.pilot()
  pilot.resume()
  const read = () => pilot.progress.read("alice", "alice-wake")
  await pilot.tick(pilotView(f), secret, reading(pilot.spendScope()))
  expect(read()).toEqual({ stage: "provisioning", validForMs: 10000 })
  clock.mockReturnValue(11000)
  expect(read()).toBeNull()
  const replacement = pilotView(f)
  for (const item of replacement.pending) {
    if (item.reason === "capacity")
      item.request = { ...item.request, generation: "new-wake" }
  }
  const next = () => pilot.progress.read("alice", "new-wake")
  await pilot.tick(replacement, secret, reading(pilot.spendScope()))
  expect(read()).toBeNull()
  expect(next()?.stage).toBe("queued")
  f.cloud.current = false
  expect(next()).toBeNull()
  f.cloud.current = true
  expect(next()).toBeNull()
  await pilot.tick(replacement, secret, reading(pilot.spendScope()))
  expect(next()?.stage).toBe("queued")
  pilot.admin.pause()
  expect(next()).toBeNull()
})

test("the pilot exposes only bounded aggregate observations and starts paused on every restart", async () => {
  const f = setup()
  const controller = f.pilot()
  const { admin, resume, tick } = controller
  const spend = reading(controller.spendScope())
  expect(admin.view().paused).toBeTrue()
  await expect(tick(pilotView(f), secret, spend)).rejects.toThrow()
  expect(f.calls).toHaveLength(0)
  resume()
  expect(
    await tick(pilotView(f), secret, { ...spend, computeMicros: 100000000 }),
  ).toBe("budget")
  const status = admin.view()
  expect(status).toMatchObject({
    paused: false,
    busy: false,
    phase: "empty",
    result: "budget",
    reading: {
      hosts: 2,
      minAvailableMiB: 8192,
      waiting: { desktop: { count: 1 } },
      blocked: { policy: 1, database: 1 },
      costs: { alert: "spent", currency: "CAD", budget: "100.000000" },
    },
  })
  for (const value of [
    "alice",
    "local",
    "second",
    secret,
    spend.scope,
    pool.project,
  ])
    expect(JSON.stringify(status)).not.toContain(value)
  if (status.reading) status.reading.hosts = 999
  expect(admin.view().reading?.hosts).toBe(2)
  expect(await tick(pilotView(f), secret, spend)).toBe("create")
  expect(admin.view()).toMatchObject({
    phase: "starting",
    reading: { costs: null },
  })
  expect(f.pilot().admin.view()).toMatchObject({
    paused: true,
    phase: "starting",
    reading: null,
  })
  const fresh = reading(controller.spendScope())
  expect(await tick(pilotView(f), secret, fresh)).toBe("starting")
  expect(admin.view().reading?.costs).toMatchObject({ alert: null })
  admin.pause()
  expect(admin.view()).toMatchObject({ paused: true, reading: null })
  expect(f.writes()).toHaveLength(1)
})

test("pause before or after intent fences the purchase and cannot race operator resume", async () => {
  for (const cut of [1, 2]) {
    const f = setup()
    const { admin, tick, resume, spendScope } = f.pilot()
    const spend = reading(spendScope())
    let lists = 0
    f.cloud.intercept = (url) => {
      if (url === list && ++lists === cut) {
        admin.pause()
        expect(admin.view()).toMatchObject({ paused: true, busy: true })
        expect(resume).toThrow()
      }
      return undefined
    }
    resume()
    const pending = tick(pilotView(f), secret, spend)
    await expect(tick(pilotView(f), secret, spend)).rejects.toThrow(
      "unavailable",
    )
    await expect(pending).rejects.toThrow()
    expect(lists).toBe(cut)
    expect(f.writes()).toHaveLength(0)
    expect(admin.view()).toMatchObject({
      paused: true,
      busy: false,
      result: "failed",
      phase: cut === 1 ? "empty" : "starting",
    })
  }
})

test("a subthreshold Worker expires on screen without blocking another purchase", async () => {
  const f = setup()
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const pilot = f.pilot()
  pilot.resume()
  const snapshot = pilotView(f)
  const worker = {
    reason: "capacity" as const,
    enteredAt: 1000,
    capacitySince: 1000,
    deadline: 1050,
    request: {
      ...f.queued.demand.request,
      kind: "worker" as const,
      generation: "worker",
      workload: "worker",
      volumes: [],
      cpuMillis: 2000,
      memoryMiB: 512,
    },
  }
  const input = { ...snapshot, pending: [worker] }
  const spend = reading(pilot.spendScope())
  expect(await pilot.tick(input, secret, spend)).toBe("blocked")
  expect(pilot.admin.view().reading).toMatchObject({
    validForMs: 50,
    waiting: { worker: { count: 1 } },
  })
  clock.mockReturnValue(1050)
  expect(pilot.admin.view().reading).toBeNull()
  f.cloud.intercept = (url) => {
    if (url === list) clock.mockReturnValue(1200)
    return undefined
  }
  expect(
    await pilot.tick(
      {
        ...pilotView(f),
        pending: [...snapshot.pending, { ...worker, deadline: 1100 }],
      },
      secret,
      spend,
    ),
  ).toBe("create")
  expect(pilot.admin.view().reading).toBeNull()
})

test("a revoked or failing observation stays hidden until fresh evidence arrives", async () => {
  const f = setup()
  const pilot = f.pilot()
  pilot.resume()
  for (const throws of [false, true]) {
    let live = true
    const snapshot = {
      ...pilotView(f),
      current: () => {
        if (!live && throws) throw Error(secret)
        return live
      },
    }
    expect(await pilot.tick(snapshot, secret)).toBe("budget")
    expect(pilot.admin.view().reading).not.toBeNull()
    live = false
    expect(pilot.admin.view().reading).toBeNull()
    live = true
    expect(pilot.admin.view().reading).toBeNull()
  }
})

function scheduled() {
  const f = setup(["desktop", "worker", "sandbox"])
  const scheduler = f.scheduler()
  const db = scheduler.admin.db
  db.placement.quota("worker", 4, 2)
  db.placement.quota("sandbox", 4, 2)
  db.createUser({
    id: "alice",
    email: "alice@example.test",
    passwordHash: "unused",
    createdAt: 1,
    mustChangePassword: false,
    role: "user",
    disabled: false,
    marketplaceApiKey: null,
  })
  db.ensureDesktop({
    userId: "alice",
    llmToken: "fixture",
    opencodePassword: "unused",
    vikingKey: "unused",
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: 1,
  })
  const enteredAt = performance.now()
  const lease = { enteredAt, deadline: enteredAt + 60000, current: () => true }
  function hosts(availableMiB = 8192) {
    return {
      manual: f.queued.healthyManual.map((id) => ({ id, availableMiB })),
      observedAt: performance.now(),
      current: f.queued.current,
      idle: null,
    }
  }
  const spend = () => reading(scheduler.spendScope())
  const request = f.desktop("alice")
  return { ...f, scheduler, db, lease, hosts, spend, request }
}

test("scheduler follows a personal desktop from full manual nodes to a single verified reservation", async () => {
  const {
    scheduler: s,
    db,
    request,
    lease,
    hosts,
    spend,
    proof,
    writes,
    server,
  } = scheduled()
  expect(() => s.enqueue(request, lease)).toThrow()
  s.resume()
  const job = s.enqueue(request, lease)
  const read = () => s.progress.read("alice", "alice-wake")
  expect(() => s.enqueue(request, lease)).toThrow()
  request.volumes.length = 0
  expect(await s.tick(hosts(), secret, spend())).toBe("create")
  expect(read()?.stage).toBe("provisioning")
  expect(() => job.reserveDesktop(() => true)).toThrow()
  const verified = proof("verified")
  const managed = {
    id: verified.node,
    machine: verified.machine,
    availableMiB: 8192,
  }
  const check = () => s.tick({ ...hosts(), managed }, secret, spend(), verified)
  expect(await check()).toBe("ready")
  expect(read()?.stage).toBe("prepared")
  expect(() => job.reserveDesktop(() => false)).toThrow()
  server.status = "BUILD"
  expect(await check()).toBe("keep")
  expect(() => job.reserveDesktop(() => true)).toThrow()
  expect(read()?.stage).toBe("queued")
  server.status = "ACTIVE"
  managed.availableMiB = 128
  expect(await check()).toBe("keep")
  expect(() => job.reserveDesktop(() => true)).toThrow()
  expect(read()?.stage).toBe("queued")
  managed.availableMiB = 8192
  expect(await check()).toBe("keep")
  expect(read()?.stage).toBe("prepared")
  const placed = job.reserveDesktop(
    (node, group) => node === verified.node && group.volumes.length === 3,
  )
  expect(placed).toMatchObject({
    node: verified.node,
    owner: "alice",
    observed: "pending",
  })
  expect(db.placement.active()).toHaveLength(3)
  expect(read()).toBeNull()
  expect(() => job.reserveDesktop(() => true)).toThrow()
  expect(writes()).toHaveLength(1)
})

test("scheduler uses manual capacity first and fences changed limits, grants, hosts and stale offers", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const { scheduler: s, db, request, lease, hosts, spend, writes } = scheduled()
  s.resume()
  const job = s.enqueue(request, lease)
  const first = required(db.placement.activeByGeneration("first-wake"))
  db.placement.stop(first.node, first.generation)
  db.placement.removed(first.node, first.generation)
  const tick = () => s.tick(hosts(), secret, spend())
  expect(await tick()).toBe("blocked")
  const claim = () => job.reserveDesktop(() => true)
  db.updateDesktopLimits("alice", { memoryMb: 2048 })
  expect(claim).toThrow()
  db.updateDesktopLimits("alice", { memoryMb: null })
  db.placement.drain(first.node, true)
  expect(claim).toThrow()
  db.placement.drain(first.node, false)
  clock.mockReturnValue(16000)
  expect(claim).toThrow()
  await tick()
  expect(() =>
    job.reserveDesktop(() => {
      job.cancel()
      return true
    }),
  ).toThrow()
  expect(db.placement.activeByGeneration(request.generation)).toBeFalsy()
  expect(claim).toThrow()
  const next = s.enqueue({ ...request, generation: "fresh" }, lease)
  await tick()
  expect(next.reserveDesktop(() => true).node).toBe(first.node)
  expect(writes()).toHaveLength(0)
})

test("policy, quota and live interruption can never become a purchase", async () => {
  const {
    scheduler: s,
    request,
    lease,
    hosts,
    spend,
    db,
    cloud,
    writes,
  } = scheduled()
  s.resume()
  const job = s.enqueue(request, lease)
  const tick = () => s.tick(hosts(), secret, spend())
  db.setSetting("team_config", JSON.stringify({ mode: "team" }))
  expect(await tick()).toBe("blocked")
  expect(s.admin.view().reading?.blocked.policy).toBe(1)
  db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
  db.placement.quota("desktop", 2, 1)
  expect(await tick()).toBe("blocked")
  expect(s.admin.view().reading?.blocked.quota).toBe(1)
  db.placement.quota("desktop", 3, 1)
  job.block("storage")
  expect(await tick()).toBe("blocked")
  expect(s.admin.view().reading?.blocked.storage).toBe(1)
  job.block(null)
  cloud.intercept = (url) => {
    if (url === list) job.cancel()
    return undefined
  }
  await expect(tick()).rejects.toThrow()
  expect(s.status()).toBeNull()
  expect(writes()).toHaveLength(0)
})

test("scheduler resets Worker and sandbox waits on interruptions and honors the original Worker deadline", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const { scheduler: s, request, lease, hosts, spend, writes } = scheduled()
  s.resume()
  const worker = s.enqueue(
    {
      ...request,
      kind: "worker",
      workload: "api",
      generation: "api",
      memoryMiB: 512,
      cpuMillis: 2000,
      volumes: [],
    },
    lease,
  )
  const sandbox = s.enqueue(
    {
      ...request,
      kind: "sandbox",
      workload: "box",
      generation: "box",
      memoryMiB: 1024,
      cpuMillis: 1000,
      volumes: ["scratch-box"],
    },
    lease,
  )
  const tick = () => s.tick(hosts(0), secret, spend())
  expect(await tick()).toBe("blocked")
  clock.mockReturnValue(1499)
  worker.block("provider")
  sandbox.block("database")
  clock.mockReturnValue(10900)
  worker.block(null)
  sandbox.block(null)
  expect(await tick()).toBe("blocked")
  clock.mockReturnValue(11899)
  expect(await tick()).toBe("blocked")
  expect(s.admin.view().reading?.waiting.worker.count).toBe(0)
  expect(() => worker.block(null)).toThrow()
  clock.mockReturnValue(11900)
  expect(await tick()).toBe("create")
  expect(() => sandbox.reserveDesktop(() => true)).toThrow()
  expect(writes()).toHaveLength(1)
})

test("overflow and emergency pause retire tickets and prevent a partial queue from scaling", async () => {
  const { scheduler: s, request, lease, hosts, spend, writes } = scheduled()
  s.resume()
  const original = s.enqueue(request, lease)
  for (let i = 0; i < 63; i++)
    s.enqueue(
      { ...request, owner: `u${i}`, workload: `u${i}`, generation: `w${i}` },
      lease,
    )
  expect(() =>
    s.enqueue({ ...request, generation: "overflow" }, lease),
  ).toThrow()
  expect(s.admin.view().paused).toBeTrue()
  await expect(s.tick(hosts(), secret, spend())).rejects.toThrow()
  s.resume()
  expect(() => original.block("policy")).toThrow()
  const fresh = s.enqueue({ ...request, generation: "new" }, lease)
  s.admin.pause()
  expect(() => fresh.block(null)).toThrow()
  expect(writes()).toHaveLength(0)
})

test("scheduler rechecks the purchasing account and available capacity across both Nova inventory reads", async () => {
  for (const cut of [1, 2]) {
    const {
      scheduler: s,
      db,
      request,
      lease,
      hosts,
      spend,
      writes,
      cloud,
    } = scheduled()
    s.resume()
    s.enqueue(request, lease)
    let lists = 0
    cloud.intercept = (url) => {
      if (url === list && ++lists === cut) {
        if (cut === 1) db.updateDesktopLimits("alice", { cpuCores: 1 })
        else db.placement.quota("desktop", 2, 1)
      }
      return undefined
    }
    await expect(s.tick(hosts(), secret, spend())).rejects.toThrow()
    expect(s.status()?.phase ?? "empty").toBe(cut === 1 ? "empty" : "starting")
    expect(writes()).toHaveLength(0)
  }
})

test("scheduler rejects malformed requests before they can stall an unrelated desktop", async () => {
  const { scheduler: s, request, lease, hosts, spend } = scheduled()
  s.resume()
  const id = "a".repeat(125)
  expect(() =>
    s.enqueue(
      {
        ...request,
        kind: "sandbox",
        generation: id,
        workload: id,
        volumes: [`scratch-${id}`],
        cpuMillis: 1000,
        memoryMiB: 1024,
      },
      lease,
    ),
  ).toThrow("invalid")
  s.enqueue(request, lease)
  expect(await s.tick(hosts(), secret, spend())).toBe("create")
})

test("scheduler prefers a newly freed manual node even when the verified VM sorts first", async () => {
  const { scheduler: s, request, db, lease, hosts, spend, proof } = scheduled()
  s.resume()
  const job = s.enqueue(request, lease)
  expect(await s.tick(hosts(), secret, spend())).toBe("create")
  const verified = proof("verified")
  const managed = {
    id: verified.node,
    machine: verified.machine,
    availableMiB: 8192,
  }
  db.placement.stop("second", "second-wake")
  db.placement.removed("second", "second-wake")
  expect(await s.tick({ ...hosts(), managed }, secret, spend(), verified)).toBe(
    "ready",
  )
  expect(job.reserveDesktop(() => true).node).toBe("second")
})

test("scheduler expires blocked counts without shortening a desktop purchase", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const { scheduler: s, request, lease, hosts, spend, cloud } = scheduled()
  s.resume()
  const worker = {
    ...request,
    kind: "worker" as const,
    generation: "short",
    workload: "api",
    volumes: [],
    cpuMillis: 2000,
    memoryMiB: 512,
  }
  s.enqueue(worker, { ...lease, deadline: 1100 }).block("provider")
  expect(await s.tick(hosts(), secret, spend())).toBe("blocked")
  expect(s.admin.view().reading).toMatchObject({
    validForMs: 100,
    blocked: { provider: 1 },
  })
  clock.mockReturnValue(1100)
  expect(s.admin.view().reading).toBeNull()
  s.enqueue(
    { ...worker, generation: "second-call" },
    { ...lease, enteredAt: 1100, deadline: 1200 },
  ).block("provider")
  s.enqueue(request, lease)
  cloud.intercept = (url) => {
    if (url === list) clock.mockReturnValue(1250)
    return undefined
  }
  expect(await s.tick(hosts(), secret, spend())).toBe("create")
  expect(s.admin.view().reading).toBeNull()
  expect(s.progress.read("alice", "alice-wake")?.stage).toBe("provisioning")
})

test("scheduler counts transient work between samples before draining and replacing an idle machine", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const {
    scheduler: s,
    request,
    lease,
    hosts,
    spend,
    writes,
    proof,
    db,
    cloud,
  } = scheduled()
  s.resume()
  const ticket = s.enqueue(request, lease)
  expect(await s.tick(hosts(), secret, spend())).toBe("create")
  const verified = proof("verified")
  const managed = {
    id: verified.node,
    machine: verified.machine,
    availableMiB: 8192,
  }
  expect(await s.tick({ ...hosts(), managed }, secret, spend(), verified)).toBe(
    "ready",
  )
  const placed = ticket.reserveDesktop(() => true)
  db.placement.stop(placed.node, placed.generation)
  db.placement.removed(placed.node, placed.generation)
  async function idle(seconds: number) {
    clock.mockReturnValue(1000 + seconds * 1000)
    return s.tick(
      { ...hosts(), idle: { node: placed.node, epoch: 1 } },
      secret,
      spend(),
      verified,
    )
  }
  for (let i = 0; i < 300; i += 10) expect(await idle(i)).toBe("keep")
  const next = () => ({
    ...lease,
    enteredAt: performance.now(),
    deadline: performance.now() + 60000,
  })
  s.enqueue({ ...request, generation: "withdrawn" }, next()).cancel()
  for (let i = 300; i < 600; i += 10) expect(await idle(i)).toBe("keep")
  expect(await idle(600)).toBe("draining")
  expect(await s.tick(hosts(), secret, spend(), proof("detached"))).toBe(
    "delete",
  )
  expect(await s.tick(hosts(), secret, spend(), proof("deleted"))).toBe(
    "removed",
  )
  const replacement = crypto.randomUUID()
  cloud.intercept = (_url, init) =>
    init.method === "POST"
      ? Response.json({ server: { id: replacement } }, { status: 202 })
      : undefined
  s.enqueue({ ...request, generation: "replacement" }, next())
  expect(await s.tick(hosts(), secret, spend())).toBe("create")
  expect(s.status()?.node).not.toBe(placed.node)
  expect(s.status()?.machine).toBe(replacement)
  expect(writes().map((w) => w.init.method)).toEqual(["POST", "DELETE", "POST"])
})

function monitored(live?: { peer: Peer; image: string }, usage?: UsageConfig) {
  const f = scheduled()
  const { db, key, root, bootstrap } = f
  if (live) bootstrap.images.worker = live.image
  const plan = join(root, "plan")
  const inventory = join(root, "inventory")
  const entries = f.queued.healthyManual.map((id, i) => {
    key(id)
    const knownHosts = join(root, `${id}-pin`)
    const address = !i && live ? live.peer.address : `10.10.0.${i + 3}`
    writeFileSync(knownHosts, `${address} ${key(`${id}-host`)}\n`, {
      mode: 0o600,
    })
    return {
      id,
      images: bootstrap.images,
      peer: {
        address,
        port: !i && live ? live.peer.port : 22,
        user: "probe",
        identity: join(root, id),
        knownHosts,
      },
    }
  })
  writeFileSync(plan, f.text, { mode: 0o600 })
  writeFileSync(inventory, JSON.stringify(entries), { mode: 0o600 })
  const telemetry = {
    memory: [9000, 9000, 9000],
    activity: "empty",
    alter: async (_index: number, line: string, _signal?: AbortSignal) => line,
    requests: [] as string[],
  }
  const open = (reserveMiB = 512) =>
    monitoredScalingPilot(
      db,
      { plan, inventory, reserveMiB, usage },
      pool,
      bootstrap,
      { workerWaitMs: 500, sandboxWaitMs: 1000 },
      f.send,
      async (opts, request, signal) => {
        expect(db.scaling.inTransaction).toBeFalse()
        if (request.startsWith("ob-capacity-v1 ")) return f.cloud.probe(request)
        telemetry.requests.push(request)
        const index = opts.includes(bootstrap.address)
          ? 2
          : opts.includes(entries[0].peer.address)
            ? 0
            : 1
        const host = "abc"[index].repeat(64)
        const daemon = "def"[index].repeat(64)
        const stamp =
          index === 2
            ? ` ${telemetry.activity} ${instanceStamp(request.split(" ")[2], f.machine)}`
            : ""
        return telemetry.alter(
          index,
          `${request} ${host} ${daemon} ${telemetry.memory[index]}${stamp}\n`,
          signal,
        )
      },
    )
  const controller = open()
  controller.resume()
  const activity = { current: f.queued.current, idle: () => null }
  const tick = (verified = false) =>
    controller.tick(
      activity,
      secret,
      reading(controller.spendScope()),
      verified ? f.proof("verified") : undefined,
    )
  return {
    ...f,
    open,
    entries,
    plan,
    inventory,
    telemetry,
    controller,
    activity,
    tick,
  }
}

test("telemetry takes manual and managed headroom from a single fresh challenge", async () => {
  const {
    controller: c,
    db,
    request,
    lease,
    telemetry,
    tick,
    writes,
  } = monitored()
  db.placement.stop("local", "first-wake")
  db.placement.removed("local", "first-wake")
  const job = c.enqueue(request, lease)
  // A free reservation slot cannot override physical memory pressure.
  telemetry.memory[0] = request.memoryMiB + 511
  expect(await tick()).toBe("create")
  expect(c.admin.view().reading?.minAvailableMiB).toBe(request.memoryMiB - 1)
  telemetry.memory[2] = 1
  expect(await tick(true)).toBe("ready")
  expect(() => job.reserveDesktop(() => true)).toThrow()
  expect(c.progress.read("alice", "alice-wake")?.stage).toBe("queued")
  telemetry.memory[2] = request.memoryMiB + 512
  expect(await tick(true)).toBe("keep")
  expect(c.progress.read("alice", "alice-wake")?.stage).toBe("prepared")
  expect(job.reserveDesktop(() => true).node).toBe(required(c.status()).node)
  expect(writes()).toHaveLength(1)
  const nonces = telemetry.requests.map((line) => line.split(" ")[2])
  expect(nonces).toHaveLength(8)
  expect(new Set(nonces).size).toBe(3)
  expect(new Set(nonces.slice(-3)).size).toBe(1)
  expect(telemetry.requests.join(" ")).not.toContain(secret)
})

test("telemetry rejects stale challenges, missing data, duplicate hosts or daemons and out-of-range readings", async () => {
  const { controller: c, telemetry, tick, calls, open } = monitored()
  for (const amount of [0, 0.5, NaN, Infinity, -1])
    expect(() => open(amount)).toThrow()
  let stale = ""
  telemetry.alter = async (i, line) => {
    if (!i) stale = line
    return line
  }
  expect(await tick()).toBe("blocked")
  expect(c.admin.view().reading?.minAvailableMiB).toBe(8192)
  const before = calls.length
  for (const change of [
    (_s: string) => stale,
    (s: string) => s.replace("a".repeat(64), "b".repeat(64)),
    (s: string) => s.replace("d".repeat(64), "e".repeat(64)),
    (s: string) => s.replace("9000\n", "-1\n"),
    (s: string) => s.replace("9000\n", "2147483648\n"),
    (s: string) => s.replace("9000\n", "\n"),
    (s: string) => s.replace("9000\n", "01\n"),
    (s: string) => `${s}extra`,
    () => {
      throw Error("private node diagnostic")
    },
  ]) {
    telemetry.alter = async (i, line) => (i === 0 ? change(line) : line)
    await expect(tick()).rejects.toThrow("unavailable")
    expect(c.admin.view()).toMatchObject({
      paused: true,
      busy: false,
      reading: null,
    })
    expect(calls.length).toBe(before)
    c.resume()
  }
})

test("telemetry requires a distinct managed host and the matching Nova machine stamp", async () => {
  const { controller: c, request, lease, tick, telemetry, writes } = monitored()
  c.enqueue(request, lease)
  expect(await tick()).toBe("create")
  for (const alter of [
    (s: string) => s.replace(/ [a-f0-9]{64}\n$/, "\n"),
    (s: string) => s.replace("c".repeat(64), "a".repeat(64)),
    (s: string) => s.replace(/ [a-f0-9]{64}\n$/, ` ${"0".repeat(64)}\n`),
  ]) {
    telemetry.alter = async (i, line) => (i === 2 ? alter(line) : line)
    await expect(tick(true)).rejects.toThrow("unavailable")
    expect(c.status()?.phase).toBe("starting")
    c.resume()
  }
  expect(writes()).toHaveLength(1)
})

test("telemetry counts SSH time against freshness and pause aborts a live sweep", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const { controller: c, telemetry, tick, calls } = monitored()
  telemetry.alter = async (_i, line) => {
    clock.mockReturnValue(16000)
    return line
  }
  await expect(tick()).rejects.toThrow("unavailable")
  expect(calls).toHaveLength(0)
  c.resume()
  const release = Promise.withResolvers<void>()
  telemetry.alter = async (_i, line, signal) => {
    await release.promise
    expect(signal?.aborted).toBeTrue()
    return line
  }
  const pending = tick()
  expect(c.admin.view().busy).toBeTrue()
  await expect(tick()).rejects.toThrow()
  c.admin.pause()
  expect(c.resume).toThrow()
  release.resolve()
  await expect(pending).rejects.toThrow()
  expect(calls).toHaveLength(0)
})

test("telemetry revokes offers and purchases on operator file replacement", async () => {
  for (const cut of ["ssh", "POST", "reserve"]) {
    const {
      controller: c,
      telemetry,
      tick,
      entries,
      request,
      lease,
      writes,
      cloud,
      db,
    } = monitored()
    const file = entries[1].peer.knownHosts
    const revoke = () => writeFileSync(file, "withdrawn")
    if (cut === "reserve") {
      db.placement.stop("local", "first-wake")
      db.placement.removed("local", "first-wake")
    }
    const job = c.enqueue(request, lease)
    if (cut === "ssh")
      telemetry.alter = async (i, line) => {
        if (i === 1) revoke()
        return line
      }
    if (cut === "POST") {
      let count = 0
      cloud.intercept = (url) => {
        if (url === list && ++count === 2) revoke()
        return undefined
      }
    }
    if (cut === "reserve") {
      expect(await tick()).toBe("blocked")
      revoke()
      expect(() => job.reserveDesktop(() => true)).toThrow()
    } else await expect(tick()).rejects.toThrow()
    expect(writes()).toHaveLength(0)
    expect(db.placement.activeByGeneration(request.generation)).toBeFalsy()
  }
})

test("telemetry cannot replace frozen spending evidence during SSH or invoke supplied getters", async () => {
  const { controller: c, lease, request, activity, writes } = monitored()
  c.enqueue(request, lease)
  const spent = reading(c.spendScope())
  spent.computeMicros = 100000000
  const pass = c.tick(activity, secret, spent)
  spent.computeMicros = 0
  expect(await pass).toBe("budget")
  let invoked = false
  Object.defineProperty(spent, "hourlyMicros", {
    get() {
      invoked = true
      return 1
    },
  })
  expect(await c.tick(activity, secret, spent)).toBe("budget")
  expect(invoked).toBeFalse()
  expect(writes()).toHaveLength(0)
})

test("telemetry retains the approved managed host key across verified sweeps", async () => {
  const {
    controller: c,
    request,
    lease,
    tick,
    bootstrap,
    key,
    calls,
    telemetry,
  } = monitored()
  c.enqueue(request, lease)
  expect(await tick()).toBe("create")
  expect(await tick(true)).toBe("ready")
  const before = [calls.length, telemetry.requests.length]
  writeFileSync(
    bootstrap.knownHosts,
    `${bootstrap.address} ${key("other-host")}\n`,
  )
  await expect(tick(true)).rejects.toThrow("unavailable")
  expect(c.admin.view().paused).toBeTrue()
  expect([calls.length, telemetry.requests.length]).toEqual(before)
  expect(c.status()?.phase).toBe("ready")
})

function bills() {
  const costs = { control: 0, pool: 0, fail: false }
  const usage: UsageConfig = {
    account: "ca",
    controlProject: "e".repeat(32),
    token: () => "private-billing-token",
    maxAgeSeconds: 60,
    send: async (url) => {
      const compute = url.includes(pool.project)
      if (costs.fail && compute) throw Error("private-billing-token")
      const now = new Date(Date.now()).toISOString()
      return Response.json({
        lastUpdate: now,
        period: { from: `${now.slice(0, 7)}-01T00:00:00Z`, to: now },
        totalPrice: {
          currencyCode: "CAD",
          value: compute ? costs.pool : costs.control,
        },
      })
    },
  }
  return { usage, costs }
}

test("project totals only raise the independent forecast and either failure freezes purchases", async () => {
  const { usage, costs } = bills()
  const {
    controller: c,
    tick,
    request,
    lease,
    activity,
    writes,
  } = monitored(undefined, usage)
  c.enqueue(request, lease)
  costs.control = 60
  costs.pool = 40
  const shared = reading(c.spendScope())
  shared.fixed.manual = shared.fixed.control
  expect(await c.tick(activity, secret, shared)).toBe("budget")
  expect(c.admin.view().reading?.costs).toMatchObject({
    accrued: "100.000000",
    alert: "spent",
  })
  costs.control = 0
  const estimate = reading(c.spendScope())
  estimate.fixed.control.accruedMicros = 60000000
  const pending = c.tick(activity, secret, estimate)
  estimate.fixed.control.accruedMicros = 0
  expect(await pending).toBe("budget")
  expect(c.admin.view().reading?.costs?.accrued).toBe("100.000000")
  costs.fail = true
  costs.pool = 0
  expect(await tick()).toBe("budget")
  expect(c.admin.view().reading?.costs).toBeNull()
  expect(JSON.stringify(c.admin.view())).not.toContain("private-billing-token")
  expect(writes()).toHaveLength(0)
  costs.fail = false
  expect(await c.tick(activity, secret)).toBe("budget")
  expect(await tick()).toBe("create")
})

test("billing checks authority and private files before reading credentials and sending each request", async () => {
  for (const cut of ["lease", "inventory", "credential", "second", "reuse"]) {
    const { usage } = bills()
    let authorized = cut !== "lease"
    let credentials = 0
    let sent = 0
    usage.token = () => {
      credentials++
      if (cut === "credential") authorized = false
      return cut === "reuse" ? secret : "billing-token"
    }
    usage.send = async () => {
      sent++
      if (cut === "second") authorized = false
      return Response.json({})
    }
    const {
      controller: c,
      activity,
      inventory,
      calls,
      tick,
      telemetry,
      lease,
      request,
      writes,
    } = monitored(undefined, usage)
    c.enqueue(request, lease)
    activity.current = () => authorized
    if (cut === "inventory") writeFileSync(inventory, "[]")
    if (cut === "reuse") {
      expect(await tick()).toBe("budget")
      expect(writes()).toHaveLength(0)
    } else {
      await expect(tick()).rejects.toThrow("unavailable")
      expect(c.admin.view().paused).toBeTrue()
      expect(calls).toHaveLength(0)
      expect(telemetry.requests).toHaveLength(0)
    }
    expect(credentials).toBe(cut === "lease" || cut === "inventory" ? 0 : 1)
    expect(sent).toBe(cut === "second" ? 1 : 0)
  }
})

test("emergency pause cancels both billing reads before SSH and Nova", async () => {
  const { usage } = bills()
  const signals: AbortSignal[] = []
  usage.send = async (_url, init) => {
    const signal = init.signal as AbortSignal
    signals.push(signal)
    await new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true }),
    )
    throw Error("private-billing-token")
  }
  const {
    controller: c,
    tick,
    request,
    lease,
    writes,
    telemetry,
  } = monitored(undefined, usage)
  c.enqueue(request, lease)
  const pending = tick()
  expect(signals).toHaveLength(2)
  await expect(tick()).rejects.toThrow()
  c.admin.pause()
  await expect(pending).rejects.toThrow()
  expect(signals.every((s) => s.aborted)).toBeTrue()
  expect(telemetry.requests).toHaveLength(0)
  expect(writes()).toHaveLength(0)
})

test("an expired project read fences the final Nova create request", async () => {
  // Both project reports must be timestamped at the start of the read.
  const wall = spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 9, 10))
  const clock = spyOn(performance, "now").mockReturnValue(100)
  cleanup.push(
    () => wall.mockRestore(),
    () => clock.mockRestore(),
  )
  const { usage } = bills()
  usage.maxAgeSeconds = 1
  const {
    controller: c,
    tick,
    request,
    lease,
    cloud,
    writes,
  } = monitored(undefined, usage)
  c.enqueue(request, lease)
  let count = 0
  cloud.intercept = (url) => {
    if (url === list && ++count === 2) clock.mockReturnValue(1100)
    return undefined
  }
  await expect(tick()).rejects.toThrow()
  expect(count).toBe(2)
  expect(writes()).toHaveLength(0)
  expect(c.status()?.phase).toBe("starting")
})

test("verified scale-in and recovery continue through a billing outage", async () => {
  const { usage, costs } = bills()
  const { interval, at, observe, proof, writes } = await idlePool(usage)
  costs.fail = true
  await interval(0)
  expect(await at(300)).toBe("draining")
  expect(await observe(proof("detached"))).toBe("delete")
  expect(await observe(proof("deleted"))).toBe("removed")
  expect(writes().map((w) => w.init.method)).toEqual(["POST", "DELETE"])
})

test("telemetry preserves spending expiry from sweep entry through the final Nova request", async () => {
  const now = Date.UTC(2026, 9, 10)
  const wall = spyOn(Date, "now").mockReturnValue(now)
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(
    () => wall.mockRestore(),
    () => clock.mockRestore(),
  )
  for (const cut of ["sweep", "rollback", "dispatch"]) {
    wall.mockReturnValue(now)
    clock.mockReturnValue(1000)
    const {
      controller: c,
      request,
      lease,
      activity,
      telemetry,
      cloud,
      writes,
    } = monitored()
    c.enqueue(request, lease)
    const spend = reading(c.spendScope())
    spend.observedAt -= 59000
    telemetry.alter = async (_i, line) => {
      clock.mockReturnValue(cut === "sweep" ? 3000 : 1600)
      if (cut === "rollback") wall.mockReturnValue(now - 1)
      return line
    }
    let count = 0
    cloud.intercept = (url) => {
      if (url === list && ++count === 2) clock.mockReturnValue(2050)
      return undefined
    }
    const result = c.tick(activity, secret, spend)
    if (cut === "dispatch") {
      await expect(result).rejects.toThrow()
      expect(count).toBe(2)
    } else {
      expect(await result).toBe("budget")
      expect(c.status()).toBeNull()
      expect(c.admin.view().reading?.costs).toBeNull()
    }
    expect(writes()).toHaveLength(0)
  }
})

function serviceFixture(live?: { peer: Peer; image: string }) {
  const f = monitored(live)
  const { db, bootstrap, entries } = f
  const owner = "alice"
  const source = readFileSync(
    join(import.meta.dir, "../examples/workers/ledger/worker.ts"),
    "utf8",
  )
  const call: WorkerCall = {
    image: bootstrap.images.worker,
    audience: "orders",
    input: { id: "synthetic-order", amount: 3 },
    placement: {
      account: owner,
      generation: "release",
      members: [
        {
          account: owner,
          installation: "ledger",
          revision: "approved",
          authority: "orders",
          source,
          digest: digest(source),
          entry: "worker.ts",
          trust: "operator-approved-local",
          input: { id: "string", amount: "integer" },
          target: { effect: "database.receipt" },
        },
      ],
    },
  }
  const login = { owner, sessionTokenHash: "approved-session" }
  db.createSession({
    id: "session",
    userId: owner,
    tokenHash: login.sessionTokenHash,
    expiresAt: Date.now() + 60000,
  })
  const plan = {
    profile: "locked" as const,
    image: bootstrap.images.sandbox,
    diskMiB: 128,
    region: pool.region,
    idleMs: 2000,
    expiresAt: Date.now() + 60000,
    input: { source: "/home/agent/demo.txt", text: "private sandbox input" },
  }
  const peer = {
    ...entries[0].peer,
    identity: "/keys/worker",
    knownHosts: "/keys/host",
    user: "runner",
  }
  function free() {
    db.placement.stop("local", "first-wake")
    db.placement.removed("local", "first-wake")
  }
  return { ...f, login, call, peer, plan, free }
}

function startSmallDesktop({ db, free }: ReturnType<typeof serviceFixture>) {
  free()
  // Leave room for one Worker even with this desktop pending.
  const desktop = desktopPlacement(
    { userId: "small", cpuCores: 1, memoryMb: 1024 },
    {
      home: "small-home",
      usrLocal: "small-usr",
      personalMemory: null,
      region: pool.region,
      pinnedNode: null,
      diskMiB: 512,
    },
    "small-wake",
  )
  db.placement.reserve(desktop, ["local"])
}

test("scheduled Workers still prefer fitting manual capacity during a wake over a ready VM", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const f = serviceFixture()
  const { controller, call, lease, tick, peer, writes } = f
  const ticket = controller.enqueueWorker(call, 128, lease)
  expect(await tick()).toBe("blocked")
  clock.mockReturnValue(1600)
  expect(await tick()).toBe("create")
  startSmallDesktop(f)
  expect(await tick(true)).toBe("ready")
  expect(ticket.reserveWorker(() => peer).assignment.node).toBe("local")
  expect(writes()).toHaveLength(1)
})

test("scheduled Workers avoid a desktop wake and require the chosen peer before committing", async () => {
  const f = serviceFixture()
  const { controller, db, call, peer, lease, entries, tick, writes } = f
  startSmallDesktop(f)
  db.placement.stop("second", "second-wake")
  db.placement.removed("second", "second-wake")
  const ticket = controller.enqueueWorker(call, 128, lease)
  expect(await tick()).toBe("blocked")
  expect(() => ticket.reserveWorker(() => peer)).toThrow()
  expect(db.placement.active()).toHaveLength(1)
  const grant = ticket.reserveWorker((node) => {
    expect(node).toBe("second")
    return { ...peer, address: entries[1].peer.address }
  })
  expect(grant.assignment).toMatchObject({
    node: "second",
    pinnedNode: "second",
  })
  expect(writes()).toHaveLength(0)
})

test("service tickets bind a Worker grant to the approved host and original invocation deadline", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const {
    controller: c,
    call,
    peer,
    lease,
    entries,
    free,
    tick,
    db,
    writes,
  } = serviceFixture()
  free()
  const original = structuredClone(call)
  const ticket = c.enqueueWorker(call, 128, lease)
  call.input = { id: "replaced", amount: 4 }
  expect(() => ticket.reserveWorker(() => peer)).toThrow()
  expect(await tick()).toBe("blocked")
  for (const bad of [
    null,
    entries[0].peer,
    { ...peer, port: 23 },
    { ...peer, address: entries[1].peer.address },
  ])
    expect(() => ticket.reserveWorker(() => bad)).toThrow()
  expect(db.placement.active().some((r) => r.kind === "worker")).toBeFalse()
  clock.mockReturnValue(9000)
  const grant = ticket.reserveWorker((node, intent) => {
    expect(node).toBe("local")
    expect(JSON.stringify(intent)).not.toContain("synthetic-order")
    intent.audience = "replaced"
    return peer
  })
  expect(grant).toMatchObject({
    ...workerSnapshot(original, peer, "plugin"),
    assignment: {
      kind: "worker",
      node: "local",
      pinnedNode: "local",
      observed: "pending",
      owner: "alice",
    },
  })
  expect(grant.expiresAt - Date.now()).toBeLessThanOrEqual(2000)
  expect(JSON.stringify(grant)).not.toContain("synthetic-order")
  expect(() => ticket.reserveWorker(() => peer)).toThrow()
  expect(writes()).toHaveLength(0)
})

test("service tickets respect shared Worker limits without charging a call or buying capacity", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const {
    controller: c,
    call,
    lease,
    free,
    tick,
    writes,
    telemetry,
    peer,
  } = serviceFixture()
  const pool = Symbol()
  for (let i = 0; i < workerLimits.perAccount; i++) {
    const held = controlResources.reserve(
      "alice",
      Symbol(),
      pool,
      workerLimits,
      { idle: () => false, close() {} },
    )
    if (!held) throw Error("missing Worker reservation")
    cleanup.push(held.release)
  }
  const before = controlResources.usage("alice")
  telemetry.memory.fill(0)
  const ticket = c.enqueueWorker(call, 128, lease)
  expect(await tick()).toBe("blocked")
  clock.mockReturnValue(2000)
  expect(await tick()).toBe("blocked")
  expect(writes()).toHaveLength(0)
  free()
  telemetry.memory.fill(9000)
  await tick()
  expect(() => ticket.reserveWorker(() => peer)).toThrow()
  expect(c.admin.view().reading?.blocked).toMatchObject({ quota: 1, policy: 0 })
  expect(controlResources.usage("alice")).toEqual(before)
})

test("service tickets reject malformed calls, incompatible images, ineligible logins and expired sandbox grants", () => {
  const { controller: c, lease, login, plan, call } = serviceFixture()
  for (const patch of [
    { image: plan.image },
    { input: {} },
    { audience: "" },
    { placement: { ...call.placement, group: "shared" } },
  ])
    expect(() => c.enqueueWorker({ ...call, ...patch }, 128, lease)).toThrow()
  expect(() => c.enqueueWorker(call, 0, lease)).toThrow()
  expect(() => c.enqueueWorker(call, 128, lease, "site")).toThrow()
  expect(() =>
    c.enqueueSandbox({ ...login, owner: "other" }, plan, lease),
  ).toThrow()
  for (const patch of [
    { image: call.image },
    { idleMs: 1 },
    { expiresAt: Date.now() + 5000 },
    { input: { ...plan.input, source: "/home/agent/.env" } },
  ])
    expect(() =>
      c.enqueueSandbox(login, { ...plan, ...patch }, lease),
    ).toThrow()
})

test("service tickets keep sandbox grants private and recheck the live login and quota", async () => {
  const {
    controller: c,
    lease,
    login,
    plan,
    db,
    tick,
    free,
    writes,
  } = serviceFixture()
  free()
  const hash = sandboxInput(plan.input).inputHash
  const ticket = c.enqueueSandbox(login, plan, lease)
  plan.input.text = "replaced"
  expect(await tick()).toBe("blocked")
  expect(() => ticket.reserveSandbox(() => false)).toThrow()
  const grant = ticket.reserveSandbox((node, snapshot) => {
    expect(node).toBe("local")
    snapshot.image = "mutated"
    return true
  })
  expect(grant.inputHash).toBe(hash)
  expect(sandboxProfile(grant).network).toBe("off")
  expect(JSON.stringify(grant)).not.toContain("private sandbox input")
  expect(grant.assignment.volumes).toEqual([
    `scratch-${grant.assignment.generation}`,
  ])
  const pending = c.enqueueSandbox(login, plan, lease)
  await tick()
  db.placement.quota("sandbox", 1, 1)
  expect(() => pending.reserveSandbox(() => true)).toThrow()
  db.placement.quota("sandbox", 4, 2)
  db.deleteSession("session")
  expect(() => pending.reserveSandbox(() => true)).toThrow()
  expect(writes()).toHaveLength(0)
})

test("service tickets distinguish local sandbox quota from withdrawn login", async () => {
  const {
    controller: c,
    login,
    lease,
    plan,
    db,
    tick,
    writes,
  } = serviceFixture()
  c.enqueueSandbox(login, plan, lease)
  for (let i = 0; i < 3; i++) {
    const id = `local-${i}`
    db.createSandboxThread({
      id,
      userId: "alice",
      sessionId: id,
      profileId: null,
      profile: "{}",
      container: id,
      network: id,
      tokenHash: id,
      state: "running",
      createdAt: 1,
      expiresAt: plan.expiresAt,
      lastActiveAt: 1,
    })
  }
  await tick()
  expect(c.admin.view().reading?.blocked).toMatchObject({ quota: 1, policy: 0 })
  db.deleteSession("session")
  await tick()
  expect(c.admin.view().reading?.blocked).toMatchObject({ quota: 0, policy: 1 })
  expect(writes()).toHaveLength(0)
})

test("service tickets recheck session loss before paying for sandbox capacity", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const {
    controller: c,
    lease,
    login,
    plan,
    db,
    tick,
    cloud,
    writes,
    telemetry,
  } = serviceFixture()
  telemetry.memory.fill(0)
  c.enqueueSandbox(login, plan, lease)
  expect(await tick()).toBe("blocked")
  clock.mockReturnValue(2200)
  let lists = 0
  cloud.intercept = (url) => {
    if (url === list && ++lists === 2) db.deleteSession("session")
    return undefined
  }
  await expect(tick()).rejects.toThrow()
  expect(lists).toBe(2)
  expect(writes()).toHaveLength(0)
})

test("service tickets can reserve a verified VM but cannot renew a timed-out Worker", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const {
    controller: c,
    lease,
    peer,
    call,
    tick,
    bootstrap,
    writes,
    telemetry,
  } = serviceFixture()
  telemetry.memory = [0, 0, 9000]
  const worker = c.enqueueWorker(call, 128, lease)
  expect(await tick()).toBe("blocked")
  clock.mockReturnValue(1600)
  expect(await tick()).toBe("create")
  expect(() => worker.reserveWorker(() => peer)).toThrow()
  expect(await tick(true)).toBe("ready")
  const managed = { ...peer, address: bootstrap.address }
  clock.mockReturnValue(11000)
  expect(() => worker.reserveWorker(() => managed)).toThrow()
  const fresh = c.enqueueWorker(call, 128, { ...lease, enteredAt: 11000 })
  expect(await tick(true)).toBe("keep")
  expect(() => fresh.reserveWorker(() => peer)).toThrow()
  expect(fresh.reserveWorker(() => managed).assignment.node).toBe(
    required(c.status()).node,
  )
  expect(writes()).toHaveLength(1)
})

test.skipIf(
  process.env.TEST_NODE_DOCKER !== "1" ||
    process.env.TEST_WORKER_DOCKER !== "1",
)(
  "service tickets deliver a scheduled API Worker to the real SSH runner once",
  async () => {
    const image = process.env.TEST_WORKER_IMAGE
    if (!image) throw Error("Provide the pinned Worker image")
    const listener = await workerNode()
    try {
      const { peer } = listener
      const {
        controller: c,
        call,
        free,
        lease,
        tick,
        db,
        writes,
      } = serviceFixture({ peer, image })
      free()
      const ticket = c.enqueueWorker(call, 128, lease)
      await tick()
      const grant = ticket.reserveWorker(() => peer)
      const approval = {
        peer,
        current: lease.current,
        digest: listener.provision(grant),
      }
      const invoke = () =>
        runWorkerCall(db, call, grant, approval, AbortSignal.timeout(10000))
      expect(await invoke()).toEqual({
        effect: "database.receipt",
        row: { id: "synthetic-order", amount: 3 },
      })
      await expect(invoke()).rejects.toThrow()
      expect(
        db.placement.activeByGeneration(grant.assignment.generation)?.observed,
      ).toBe("stopped")
      expect(writes()).toHaveLength(0)
    } finally {
      await listener.close()
    }
  },
)

test("service ticket expiry during final inventory fences only its own purchase", async () => {
  const wall = spyOn(Date, "now")
  const clock = spyOn(performance, "now")
  cleanup.push(
    () => wall.mockRestore(),
    () => clock.mockRestore(),
  )
  const now = Date.UTC(2026, 9, 10)
  for (const mode of ["blocked", "subthreshold", "purchasing"]) {
    clock.mockReturnValue(1000)
    wall.mockReturnValue(now)
    const {
      controller: c,
      lease,
      request,
      call,
      tick,
      cloud,
      writes,
      telemetry,
    } = serviceFixture()
    telemetry.memory.fill(0)
    const worker = c.enqueueWorker(call, 128, { ...lease, deadline: 1800 })
    if (mode === "purchasing") {
      expect(await tick()).toBe("blocked")
      clock.mockReturnValue(1600)
      wall.mockReturnValue(now + 600)
    } else {
      if (mode === "blocked") worker.block("provider")
      c.enqueue(request, lease)
    }
    let reads = 0
    cloud.intercept = (url) => {
      if (url === list && ++reads === 2) {
        clock.mockReturnValue(1800)
        wall.mockReturnValue(now + 800)
      }
      return undefined
    }
    if (mode === "purchasing") {
      await expect(tick()).rejects.toThrow()
      expect(writes()).toHaveLength(0)
    } else {
      expect(await tick()).toBe("create")
      expect(writes()).toHaveLength(1)
    }
    expect(reads).toBe(2)
  }
})

async function idlePool(usage?: UsageConfig) {
  const clock = spyOn(performance, "now").mockReturnValue(1000)
  cleanup.push(() => clock.mockRestore())
  const f = monitored(undefined, usage)
  const { controller: c, request, lease, tick, proof, db, activity } = f
  const ticket = c.enqueue(request, lease)
  expect(await tick()).toBe("create")
  expect(await tick(true)).toBe("ready")
  ticket.cancel()
  const verified = proof("verified")
  const { node } = verified
  const idle = { ...activity, idle: () => ({ node, epoch: 1 }) }
  const observe = (evidence?: NovaProof) =>
    c.tick(idle, secret, reading(c.spendScope()), evidence)
  function at(seconds: number) {
    clock.mockReturnValue(1000 + 1000 * seconds)
    return observe(verified)
  }
  async function interval(start: number) {
    for (let i = start; i < start + 300; i += 10)
      expect(await at(i)).toBe("keep")
  }
  function transient() {
    const generation = crypto.randomUUID()
    db.placement.reserve({ ...request, generation }, [node])
    db.placement.stop(node, generation)
    db.placement.removed(node, generation)
  }
  return { ...f, node, at, interval, transient, observe }
}

test("scale-in restarts idle after completed assignments and cancelled moves between observations", async () => {
  const { db, node, interval, at, transient } = await idlePool()
  expect(() => db.scaling.idleMark(node)).toThrow()
  await interval(0)
  transient()
  await interval(300)
  db.placement.stop("local", "first-wake")
  db.placement.stopped("local", "first-wake")
  const move = {
    node: "local",
    generation: "transfer",
    source: "first-wake",
    revision: 0,
    owner: "first",
    destination: node,
    home: "first-home",
    usrLocal: "first-usr",
    personalMemory: "first-mem",
  }
  db.placement.reserveMove(move, [node])
  db.placement.cancelMove({ ...move, destinationUnused: true })
  await interval(600)
  expect(await at(900)).toBe("draining")
})

test("scale-in rechecks placement history under the drain lock after Nova inventory", async () => {
  const { cloud, transient, interval, at, controller: c } = await idlePool()
  await interval(0)
  let race = true
  cloud.intercept = (url) => {
    if (race && url === list) {
      race = false
      transient()
    }
    return undefined
  }
  expect(await at(300)).toBe("keep")
  expect(race).toBeFalse()
  expect(c.status()?.phase).toBe("ready")
  await interval(310)
  expect(await at(610)).toBe("draining")
})

test("scale-in needs continuous verified inventory, empty Docker and no retained owner", async () => {
  const {
    telemetry,
    cloud,
    server,
    db,
    node,
    request,
    interval,
    at,
    observe,
    proof,
    writes,
  } = await idlePool()
  db.placement.reserve(request, [node])
  db.placement.stop(node, request.generation)
  db.placement.stopped(node, request.generation)
  await interval(0)
  db.placement.removed(node, request.generation)
  await interval(300)
  telemetry.activity = "busy"
  expect(await at(600)).toBe("keep")
  telemetry.activity = "empty"
  await interval(610)
  server.status = "BUILD"
  expect(await at(910)).toBe("keep")
  server.status = "ACTIVE"
  await interval(920)
  cloud.servers = []
  expect(await at(1220)).toBe("unknown")
  cloud.servers = [server]
  await interval(1230)
  expect(await at(1530)).toBe("draining")
  const before = telemetry.requests.length
  expect(await observe(proof("detached"))).toBe("delete")
  const probes = telemetry.requests
    .slice(before)
    .filter((req) => req.startsWith("ob-activity-v1 "))
  expect(new Set(probes).size).toBe(2)
  expect(await observe(proof("deleted"))).toBe("removed")
  expect(writes().map((w) => w.init.method)).toEqual(["POST", "DELETE"])
})

test("scale-in refuses missing or invalid vacancy and prevents deletion after a busy report", async () => {
  const {
    telemetry,
    controller: c,
    proof,
    interval,
    at,
    observe,
    writes,
    calls,
    request,
  } = await idlePool()
  await interval(0)
  expect(await at(300)).toBe("draining")
  const before = calls.length
  for (const activity of ["busy", "", "EMPTY", "unknown", "empty extra"]) {
    telemetry.activity = activity
    await expect(observe(proof("detached"))).rejects.toThrow("unavailable")
    expect(c.admin.view().paused).toBeTrue()
    expect(c.status()?.phase).toBe("draining")
    expect(calls.length).toBe(before)
    c.resume()
  }
  telemetry.activity = "empty"
  const enteredAt = performance.now()
  const pending = c.enqueue(request, {
    enteredAt,
    deadline: enteredAt + 60000,
    current: () => true,
  })
  let challenges = 0
  telemetry.alter = async (i, line) =>
    i === 2 && ++challenges === 2 ? line.replace(" empty ", " busy ") : line
  await expect(observe(proof("detached"))).rejects.toThrow("removal unresolved")
  expect(challenges).toBe(2)
  expect(c.status()?.phase).toBe("deleting")
  expect(c.admin.view().paused).toBeTrue()
  await expect(observe()).rejects.toThrow()
  c.resume()
  expect(() => pending.block(null)).toThrow()
  expect(await observe()).toBe("deleting")
  expect(writes().map((w) => w.init.method)).toEqual(["POST"])
})

test("scale-in keeps a drained VM when independent activity evidence goes missing or changes", async () => {
  const {
    interval,
    at,
    controller: c,
    proof,
    activity,
    node,
    writes,
  } = await idlePool()
  await interval(0)
  expect(await at(300)).toBe("draining")
  const release = (idle: () => { node: string; epoch: number } | null) =>
    c.tick(
      { ...activity, idle },
      secret,
      reading(c.spendScope()),
      proof("detached"),
    )
  for (const value of [
    null,
    { node: "local", epoch: 1 },
    { node, epoch: -1 },
  ]) {
    await expect(release(() => value)).rejects.toThrow("unavailable")
    expect(c.status()?.phase).toBe("draining")
    c.resume()
  }
  let epoch = 0
  await expect(release(() => ({ node, epoch: ++epoch }))).rejects.toThrow(
    "removal unresolved",
  )
  expect(epoch).toBe(2)
  expect(writes().map((w) => w.init.method)).toEqual(["POST"])
})

test("scale-in emergency pause interrupts the last SSH sweep before deletion", async () => {
  const {
    telemetry,
    controller: c,
    interval,
    at,
    proof,
    observe,
    writes,
  } = await idlePool()
  await interval(0)
  expect(await at(300)).toBe("draining")
  let count = 0
  let interrupted = false
  telemetry.alter = async (i, line, signal) => {
    if (i === 2 && ++count === 2) {
      c.admin.pause()
      interrupted = signal?.aborted === true
    }
    return line
  }
  await expect(observe(proof("detached"))).rejects.toThrow("removal unresolved")
  expect(interrupted).toBeTrue()
  expect(c.admin.view().paused).toBeTrue()
  expect(writes().map((w) => w.init.method)).toEqual(["POST"])
})

test("scale-in rechecks provider attachments after the last SSH response", async () => {
  const {
    telemetry,
    controller: c,
    interval,
    at,
    proof,
    observe,
    writes,
    server,
  } = await idlePool()
  await interval(0)
  expect(await at(300)).toBe("draining")
  let count = 0
  telemetry.alter = async (i, line) => {
    if (i === 2 && ++count === 2)
      server["os-extended-volumes:volumes_attached"] = [
        { id: crypto.randomUUID() },
      ]
    return line
  }
  await expect(observe(proof("detached"))).rejects.toThrow("removal unresolved")
  expect(count).toBe(2)
  expect(c.status()?.phase).toBe("deleting")
  expect(writes().map((w) => w.init.method)).toEqual(["POST"])
})
