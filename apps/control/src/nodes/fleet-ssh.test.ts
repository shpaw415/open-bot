import { expect, test } from "bun:test"
import { createServer } from "../server"
import { account, personalMemory } from "./event-test-support"
import { fleetFixture } from "./fixture.test-support"
import { desktopFleet } from "./fleet"
import { desktopHistory } from "./history"
import { type Assignment, binding } from "./protocol"
import { startNode } from "./ssh-test-support"

type NodeFixture = Awaited<ReturnType<typeof startNode>>

function entry(row: Assignment, host: NodeFixture) {
  const { identity: lifecycle, ...peer } = host.peer
  const { owner, node, generation } = row
  return {
    ...peer,
    node,
    grants: [
      {
        owner,
        generation,
        digest: binding(row),
        lifecycle,
        services: host.services,
      },
    ],
  }
}

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "one personal dashboard keeps two SSH desktops and their memories independent",
  async () => {
    const { db, store, placement, second, close } = fleetFixture()
    let firstHost: NodeFixture | undefined
    let secondHost: NodeFixture | undefined
    try {
      firstHost = await startNode(placement, "alice")
      secondHost = await startNode(second, "bob")
      const first = entry(placement, firstHost)
      const other = entry(second, secondHost)
      const { coordinator, generationFor, revoke } = desktopFleet(
        store,
        [first, other],
        (owner, digest) => {
          if (digest !== binding(owner === "alice" ? placement : second))
            throw Error("Wrong grant")
          return `fixture${owner}`
        },
      )
      // Edits to operator input cannot redirect an already approved connection.
      first.port = other.port
      first.grants[0].services.chat = other.grants[0].services.chat
      for (const owner of ["alice", "bob"]) {
        account(db, owner)
        personalMemory(db, owner, `fixture-root${owner}`)
      }
      account(db, "carol")
      const historyPilot = desktopHistory(db, coordinator, generationFor, {
        memory: true,
      })
      const server = createServer(
        db,
        {} as never,
        "127.0.0.1",
        historyPilot.hub,
        { port: 0, historyPilot },
      )
      const origin = `http://127.0.0.1:${server.port}`
      const headers = (owner: string) => ({
        origin,
        cookie: `ob_session=${owner}`,
        "content-type": "application/json",
      })
      const history = (owner: string) =>
        fetch(`${origin}/api/opencode/session`, { headers: headers(owner) })
      async function verify(owner: string) {
        expect(await (await history(owner)).json()).toEqual([
          { id: "ses_demo", title: owner },
        ])
        const recall = await fetch(`${origin}/api/companion/context`, {
          method: "POST",
          headers: headers(owner),
          body: JSON.stringify({
            name: "memory_recall",
            args: { query: "salut 🌍" },
          }),
        })
        expect(await recall.json()).toEqual({
          ok: true,
          memories: [
            { uri: "viking://user/agent/memories/greeting.md", text: owner },
          ],
        })
      }
      try {
        firstHost.pin("next")
        expect(await coordinator.reconcile()).toMatchObject({
          ready: 1,
          unresolved: 1,
        })
        await verify("bob")
        firstHost.pin("host")
        expect(await coordinator.reconcile()).toMatchObject({
          ready: 2,
          unresolved: 0,
        })
        await Promise.all([verify("alice"), verify("bob")])
        expect((await history("carol")).status).toBe(503)
        const stream = await coordinator.open({
          ...placement,
          service: "screen",
          signal: new AbortController().signal,
          authorized: () => true,
        })
        try {
          expect(revoke(binding(placement))).toBe(true)
          await expect(stream.write(Buffer.from("GET /"))).rejects.toThrow()
          expect((await history("alice")).status).toBe(503)
          expect(await coordinator.reconcile()).toMatchObject({
            ready: 1,
            unresolved: 1,
          })
          await verify("bob")
        } finally {
          stream.close()
        }
      } finally {
        await server.stop(true)
        await coordinator.shutdown()
      }
    } finally {
      close()
      await Promise.all([firstHost?.close(), secondHost?.close()])
    }
  },
  60000,
)
