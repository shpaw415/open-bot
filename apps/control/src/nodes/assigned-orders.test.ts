import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { subscribeDbChanges } from "../db-events"
import { pluginDatabasePath, workerLedgerId } from "../plugin-db"
import { input, required, user } from "../workers/fixtures.test-support"
import { harness, path, ref } from "../workers/listener.test-support"
import type { Peer } from "./ssh"
import { docker } from "./ssh-test-support"
import { workerDigest } from "./worker-grant"
import { workerNode } from "./worker-test-support"

type Harness = ReturnType<typeof harness>
async function prepare(h: Harness, secure = true) {
  const first = await h.activate()
  const { secret } = secure
    ? await h.run({ op: "rotate", target: ref(first) })
    : { secret: "" }
  const current = await h.intake()
  const consumer = ref(current)
  const provider = required(current.route?.providers[0])
  await h.run({ op: "bind", target: consumer, provider })
  const grant = required((await h.intake()).route?.grant).id
  for (const id of ["a", "b"])
    h.db.placement.register({
      id,
      region: "east",
      kinds: ["worker"],
      cpuMillis: 2000,
      memoryMiB: 512,
      diskMiB: 2048,
      volumeSlots: 1,
    })
  h.db.placement.quota("worker", 4, 2)
  const request = { user, consumer, input, eventId: "event-1" }
  const receipts = async () =>
    (await h.run({ op: "receipts", target: consumer, grant })).deliveries
  return {
    pilot: required(h.assignedOrders),
    secret,
    request,
    receipts,
    provider,
    grant,
  }
}

function target(peer: Peer, node: string) {
  return {
    peer,
    node,
    region: "east",
    diskMiB: 128,
    expiresAt: Date.now() + 90000,
  }
}

function targets() {
  const peer = {
    address: "127.0.0.1",
    port: 2222,
    user: "pilot",
    identity: "/test/intake",
    knownHosts: "/test/hosts",
  }
  const intake = target(peer, "a")
  const ledger = target({ ...peer, identity: "/test/ledger" }, "b")
  return { intake, ledger }
}

test("an assigned order needs the listener owner and an active endpoint credential", async () => {
  const h = harness(true, { assigned: true })
  try {
    const { pilot, request } = await prepare(h, false)
    expect(() => pilot.verify(h.db, h.service, "bob")).toThrow()
    expect(() => pilot.reserve(request, targets())).toThrow()
    expect(h.db.placement.active()).toHaveLength(0)
  } finally {
    await h.cleanup()
  }
}, 30000)

test("assigned orders reserve both nodes atomically and fence replaced grants", async () => {
  const h = harness(true, { assigned: true })
  try {
    const { pilot, request, secret, receipts, provider, grant } =
      await prepare(h)
    const { intake, ledger } = targets()
    expect(() =>
      pilot.reserve(request, {
        intake,
        ledger: { ...ledger, node: "missing" },
      }),
    ).toThrow()
    expect(h.db.placement.active()).toHaveLength(0)
    expect(() => pilot.reserve(request, { intake, ledger: intake })).toThrow()
    expect(() =>
      pilot.reserve({ ...request, eventId: "" }, { intake, ledger }),
    ).toThrow()
    h.db.setRole(user, "user")
    expect(() => pilot.reserve(request, { intake, ledger })).toThrow()
    expect(h.db.placement.active()).toHaveLength(0)
    h.db.setRole(user, "admin")
    const { grants, arm } = pilot.reserve(request, { intake, ledger })
    const hashes = {
      intake: workerDigest(grants.intake),
      ledger: workerDigest(grants.ledger),
    }
    expect(() =>
      arm({ ...hashes, ledger: hashes.intake }, () => true),
    ).toThrow()
    expect((await h.send(secret)).status).toBe(503)
    let checks = 0
    arm(hashes, () => {
      checks++
      return false
    })
    expect(() => arm(hashes, () => true)).toThrow()
    expect(
      (await h.send(secret, input, path, { "x-open-bot-event-id": "other" }))
        .status,
    ).toBe(503)
    expect((await h.send(secret, { ...input, amount: 5 })).status).toBe(503)
    expect(checks).toBe(0)
    expect(await receipts()).toEqual([])
    const endpoint = request.consumer
    await h.run({ op: "revoke", target: endpoint, grant })
    await h.run({ op: "bind", target: endpoint, provider })
    expect((await h.send(secret)).status).toBe(503)
    expect(checks).toBe(0)
    expect(h.db.placement.active().map((r) => r.observed)).toEqual([
      "pending",
      "pending",
    ])
  } finally {
    await h.cleanup()
  }
}, 30000)

const ssh = test.skipIf(
  process.env.TEST_NODE_DOCKER !== "1" ||
    process.env.TEST_WORKER_DOCKER !== "1",
)
for (const scenario of ["commit", "withdraw"] as const)
  ssh(
    `assigned orders over two restricted SSH connections: ${scenario}`,
    async () => {
      const h = harness(true, { assigned: true })
      const nodes: Awaited<ReturnType<typeof workerNode>>[] = []
      let unsubscribe: (() => void) | undefined
      try {
        const { pilot, request, secret, receipts, provider } = await prepare(h)
        const storage = workerLedgerId(
          required(h.db.installedPlugin(user, provider.plugin)).id,
        )
        const changes: unknown[] = []
        unsubscribe = subscribeDbChanges(`${user}\0${storage}`, (event) =>
          changes.push(event),
        )
        nodes.push(await workerNode())
        nodes.push(await workerNode())
        const [first, second] = nodes
        const { grants, arm } = pilot.reserve(request, {
          intake: target(first.peer, "a"),
          ledger: target(second.peer, "b"),
        })
        for (const value of [secret, request.eventId, input.id])
          expect(JSON.stringify(grants)).not.toContain(value)
        const hashes = {
          intake: first.provision(grants.intake),
          ledger: second.provision(grants.ledger),
        }
        const stopped = () =>
          Object.values(grants).every(
            (g) =>
              h.db.placement.activeByGeneration(g.assignment.generation)
                ?.observed === "stopped",
          )
        let withdrawn = false
        arm(hashes, () => {
          if (scenario === "withdraw" && stopped()) withdrawn = true
          return !withdrawn
        })
        expect((await h.send("0".repeat(64))).status).toBe(404)
        const responses = await Promise.all([h.send(secret), h.send(secret)])
        const commit = scenario === "commit"
        expect(responses.map((r) => r.status)).toEqual(
          commit ? [200, 200] : [503, 503],
        )
        expect(stopped()).toBeTrue()
        expect(withdrawn).toBe(!commit)
        for (const [node, grant] of [
          [first, grants.intake],
          [second, grants.ledger],
        ] as const) {
          expect(readFileSync(join(node.dir, "worker.lock"), "utf8")).toBe(
            `${workerDigest(grant)}X`,
          )
          expect(
            docker(
              "ps",
              "-aq",
              "--filter",
              `label=open-bot.worker=node-${grant.assignment.generation}`,
            ),
          ).toBe("")
        }
        if (commit) {
          const receipt = await responses[0].json()
          expect(receipt.receipt).toMatch(/^[a-f0-9]{64}$/)
          expect(await responses[1].json()).toEqual(receipt)
          expect(await (await h.send(secret)).json()).toEqual(receipt)
          expect((await h.send(secret, { ...input, amount: 7 })).status).toBe(
            409,
          )
        } else expect((await h.send(secret)).status).toBe(503)
        const count = commit ? 1 : 0
        expect(await receipts()).toHaveLength(count)
        expect(changes).toHaveLength(count)
        const db = new Database(pluginDatabasePath(user, storage), {
          readonly: true,
        })
        try {
          expect(db.query("SELECT count(*) AS rows FROM orders").get()).toEqual(
            { rows: count },
          )
        } finally {
          db.close()
        }
      } finally {
        try {
          unsubscribe?.()
          await Promise.all(nodes.map((n) => n.close()))
        } finally {
          await h.cleanup()
        }
      }
    },
    40000,
  )
