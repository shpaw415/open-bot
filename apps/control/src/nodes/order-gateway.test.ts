import { expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { withProxy } from "../../../../scripts/worker-tls.test-support"
import * as storage from "../plugin-db"
import { workerBroker } from "../workers/broker"
import { input, required, user } from "../workers/fixtures.test-support"
import {
  cookie,
  harness,
  management,
  origin,
  path,
  headers as proxyHeaders,
} from "../workers/listener.test-support"
import { reserveOrderGateway } from "../workers/order-gateway"
import { reserveDesktop } from "./fixture.test-support"
import { prepare, target, targets } from "./order-test-support"
import { binding } from "./protocol"
import { docker, type NodeFixture, startNode } from "./ssh-test-support"
import { readGrant } from "./supervisor"
import { workerDigest } from "./worker-grant"
import { workerNode } from "./worker-test-support"

type Gateway = ReturnType<typeof reserveOrderGateway>

test("order gateway validates before reserving and cannot reopen after failure or closure", async () => {
  const h = harness(true, { assigned: true })
  let gateway: Gateway | undefined
  try {
    const { request } = await prepare(h)
    const open = (url = origin) =>
      reserveOrderGateway(
        h.db,
        h.hub,
        { service: h.service, owner: user, origin: url },
        request,
        targets(),
      )
    expect(() => open("http://pilot.example.test")).toThrow()
    expect(h.db.placement.active()).toHaveLength(0)
    gateway = open()
    const g = gateway
    const hashes = {
      intake: workerDigest(g.grants.intake),
      ledger: workerDigest(g.grants.ledger),
    }
    expect(() =>
      g.listen({ ...hashes, ledger: hashes.intake }, () => true),
    ).toThrow()
    expect(() => g.listen(hashes, () => true)).toThrow()
    await Promise.all([g.close(), g.close()])
    expect(() => g.listen(hashes, () => true)).toThrow()
  } finally {
    await gateway?.close()
    await h.cleanup()
  }
}, 30000)

async function withProbe(
  current: () => boolean,
  run: (
    gateway: Gateway,
    send: (signal?: AbortSignal) => Promise<Response>,
  ) => Promise<void>,
) {
  const h = harness(true, { assigned: true })
  let gateway: Gateway | undefined
  try {
    const { request, secret } = await prepare(h)
    await h.stopSetup()
    gateway = reserveOrderGateway(
      h.db,
      h.hub,
      { service: h.service, owner: user, origin },
      request,
      targets(),
    )
    const { intake, ledger } = gateway.grants
    const port = gateway.listen(
      { intake: workerDigest(intake), ledger: workerDigest(ledger) },
      current,
    )
    await run(gateway, (signal) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: {
          ...proxyHeaders,
          "x-original-uri": path,
          "x-open-bot-event-id": request.eventId,
          "x-open-bot-worker-secret": secret,
          "content-type": "application/json",
        },
        signal,
        body: JSON.stringify(input),
      }),
    )
  } finally {
    await gateway?.close()
    await h.cleanup()
  }
}

test("idle approval failure permanently denies the still-bound upstream", async () => {
  const observed = Promise.withResolvers<void>()
  let offline = false
  await withProbe(
    () => {
      if (offline) {
        observed.resolve()
        throw Error("Operator witness unavailable")
      }
      return true
    },
    async (_, send) => {
      offline = true
      const timer = setTimeout(
        () => observed.reject(Error("Missing idle check")),
        5000,
      )
      try {
        await observed.promise
      } finally {
        clearTimeout(timer)
      }
      offline = false
      const response = await send()
      expect(response.status).toBe(404)
      await response.body?.cancel()
    },
  )
}, 30000)

// Pause after SQLite has answered but before the broker rechecks authority.
function interceptLookup(after: () => Promise<void>) {
  const open = storage.workerLedger
  return spyOn(storage, "workerLedger").mockImplementationOnce((...args) => {
    const ledger = open(...args)
    return {
      ...ledger,
      async store(...query) {
        const result = await ledger.store(...query)
        await after()
        return result
      },
    }
  })
}

test("close waits for a pending receipt read after disconnect", async () => {
  await withProbe(
    () => true,
    async (gateway, send) => {
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const lookup = interceptLookup(() => {
        entered.resolve()
        return finish.promise
      })
      try {
        const abort = new AbortController()
        const response = send(abort.signal).catch(() => null)
        await Promise.race([
          entered.promise,
          response.then(() => {
            throw Error("Lookup did not run")
          }),
        ])
        abort.abort()
        expect(await response).toBeNull()
        let closed = false
        const closing = gateway.close().then(() => {
          closed = true
        })
        await Bun.sleep(10)
        expect(closed).toBe(false)
        finish.resolve()
        await closing
        expect(closed).toBe(true)
      } finally {
        finish.resolve()
        lookup.mockRestore()
      }
    },
  )
}, 30000)

for (const loss of ["approval", "admin"])
  test.skipIf(
    process.env.TEST_NODE_DOCKER !== "1" ||
      process.env.TEST_WORKER_DOCKER !== "1",
  )(
    `HTTPS orders commit once while the desktop sleeps and fence retries on loss of ${loss}`,
    async () => {
      const h = harness(true, { assigned: true })
      const nodes: Awaited<ReturnType<typeof workerNode>>[] = []
      let desktop: NodeFixture | undefined
      let gateway: Gateway | undefined
      try {
        const store = h.db.placement
        const { placement } = reserveDesktop(store)
        const { node, generation } = store.desktopIntent(placement, "sleeping")
        store.observe(node, generation, "sleeping", "sleeping", 1)
        const sleeping = store.activeByGeneration(generation)
        const output = process.env.OB_GATEWAY_REPORT_DIR
        if (!output) desktop = await startNode(placement)
        const { ids } = readGrant(output ?? required(desktop).dir, {
          binding: binding(placement),
          members: 3,
        })
        const states = () =>
          docker(
            "inspect",
            "--format",
            "{{.State.Status}} {{.State.StartedAt}}",
            ...ids,
          )
        const before = states()
        expect(
          before.split("\n").every((line) => line.startsWith("created ")),
        ).toBe(true)
        const { request, secret, grant } = await prepare(h)
        await h.stopSetup()
        const observer = workerBroker(h.db, h.service, h.hub)
        const receipts = () =>
          observer.deliveries(user, request.consumer, "/orders", grant, () => {
            expect(h.db.userById(user)?.role).toBe("admin")
          })
        nodes.push(await workerNode())
        nodes.push(await workerNode())
        const [first, second] = nodes
        gateway = reserveOrderGateway(
          h.db,
          h.hub,
          { service: h.service, owner: user, origin, audit: h.audit },
          request,
          {
            intake: target(first.peer, "a"),
            ledger: target(second.peer, "b"),
          },
        )
        const g = gateway
        const hashes = {
          intake: first.provision(g.grants.intake),
          ledger: second.provision(g.grants.ledger),
        }
        let approved = true
        const port = g.listen(hashes, () => approved)
        expect(() => g.listen(hashes, () => true)).toThrow()
        const headers = {
          "x-open-bot-event-id": request.eventId,
          "x-open-bot-worker-secret": secret,
        }
        await withProxy(port, async (post) => {
          const send = () => post(path, input, headers)
          for (const [route, extra] of [
            [management, { cookie }],
            [path.replace(user, "bob"), {}],
            [`${path}?x=1`, {}],
            [path, { cookie }],
            [path, { "x-open-bot-event-id": "other" }],
            [path, { "x-open-bot-worker-secret": "a".repeat(64) }],
          ] as const) {
            const rejected = await post(route, input, { ...headers, ...extra })
            expect(rejected.status).toBe(404)
            await rejected.body?.cancel()
          }
          const altered = () => post(path, { ...input, amount: 3 }, headers)
          expect((await altered()).status).toBe(503)
          expect(await receipts()).toHaveLength(0)
          const offset = h.audit.recent().length
          const attempts = await Promise.allSettled([send(), send()])
          // Report only the two initial deliveries. Never export the audit
          // records, request headers, grant handles or receipts.
          const entries = h.audit.recent().slice(offset)
          const deliveries = entries.map(
            ({ depth, elapsedMs, stage, status }) => ({
              depth,
              elapsedMs: Math.ceil(required(elapsedMs)),
              stage: stage ?? "ingress",
              status,
            }),
          )
          if (output)
            writeFileSync(
              join(output, `gateway-${loss}.json`),
              JSON.stringify({ gateway: loss, deliveries }),
              { flag: "wx", mode: 0o600 },
            )
          const results = attempts.map((attempt) => {
            if (attempt.status === "rejected")
              throw Error("Gateway request failed")
            return attempt.value
          })
          expect(results.map((r) => r.status)).toEqual([200, 200])
          expect(deliveries.map((d) => d.depth).sort()).toEqual([0, 2])
          expect(entries.find((e) => e.depth === 0)?.queueMs).toBeGreaterThan(0)
          const receipt = await results[0].json()
          expect(receipt.receipt).toMatch(/^[a-f0-9]{64}$/)
          expect(await results[1].json()).toEqual(receipt)
          expect(await (await send()).json()).toEqual(receipt)
          expect((await altered()).status).toBe(503)
          expect(await receipts()).toHaveLength(1)
          // Withdraw between a successful receipt lookup and its delivery.
          // A check only at request admission would leak the stored receipt.
          const lookup = interceptLookup(async () => {
            if (loss === "admin") h.db.setRole(user, "user")
            else approved = false
          })
          try {
            expect((await send()).status).toBe(503)
            expect(lookup).toHaveBeenCalledTimes(1)
          } finally {
            lookup.mockRestore()
          }
          if (loss === "admin") h.db.setRole(user, "admin")
          else approved = true
          expect((await send()).status).toBe(404)
        })
        await g.close()
        expect(store.activeByGeneration(generation)).toEqual(sleeping)
        expect(states()).toEqual(before)
        for (const grant of Object.values(g.grants))
          expect(
            store.activeByGeneration(grant.assignment.generation),
          ).toMatchObject({ desired: "stopped", observed: "stopped" })
      } finally {
        await gateway?.close()
        await Promise.all(nodes.map((n) => n.close()))
        await desktop?.close()
        await h.cleanup()
      }
    },
    60000,
  )
