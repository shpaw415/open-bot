// Called by the desktop verifier on its own disposable UUID. This client
// never opens the desktop benchmark database or inherits its credentials.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { names } from "../apps/control/src/env"
import { pluginPresence } from "../apps/control/src/plugin-presence"
import {
  fixture,
  required,
} from "../apps/control/src/workers/fixtures.test-support"
import { harness, ref } from "../apps/control/src/workers/listener.test-support"
import {
  activate,
  connect,
  command as increment,
  type Listener,
  secondSession,
} from "../apps/control/src/workers/room.test-support"
import { exerciseSdk } from "../apps/control/src/workers/sdk.test-support"
import { docker } from "./worker-metrics"

const account = process.env.DESKTOP_BENCH_USER
const phase = process.env.DESKTOP_BENCH_STATE

// Bring the only persisted reset forward. The scheduler, isolate and
// commit still run normally, including after a listener restart.
function resetSoon(h: Listener) {
  const sql = new Database(h.db.objects.path)
  try {
    expect(
      sql.run("UPDATE worker_room_alarms_v1 SET due=0 WHERE status='scheduled'")
        .changes,
    ).toBe(1)
  } finally {
    sql.close()
  }
}

test.skipIf(!account)(
  "Orders, live room sockets and alarms preserve the disposable desktop and last activity, including with wake-capable hooks",
  async () => {
    if (
      !account ||
      !/^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(
        account,
      )
    )
      throw Error("Expected a disposable desktop UUID")
    expect(["awake", "asleep"]).toContain(phase ?? "")
    const n = names(account)
    const state = () =>
      docker(
        "inspect",
        "-f",
        "{{.Id}} {{.State.Running}} {{.State.StartedAt}} {{.State.FinishedAt}}",
        n.opencode,
        n.computer,
      )
    const before = state()
    expect(before.split("\n")).toHaveLength(2)
    for (const line of before.split("\n"))
      expect(line.split(" ")[1]).toBe(phase === "awake" ? "true" : "false")
    for (const hooks of [false, true]) {
      let h = harness(true, { account })
      try {
        const now = Date.now() - 3600000
        const untouched = () => {
          expect(pluginPresence(account)).toMatchObject({
            online: false,
            connections: 0,
          })
          expect(h.db.desktop(account)?.lastActiveAt).toBe(now)
          expect(Object.values(h.wakeCounts()).every((n) => n === 0)).toBeTrue()
        }
        const restart = async () => {
          untouched()
          const reopen = h.dir
          await h.cleanup(true)
          h = harness(true, { reopen, account, objects: true, sockets: true })
          expect(!!h.db.installedPlugin(account, "observer")?.enabled).toBe(
            hooks,
          )
          untouched()
        }
        h.db.ensureDesktop({
          userId: account,
          llmToken: crypto.randomUUID(),
          opencodePassword: crypto.randomUUID(),
          vikingKey: crypto.randomUUID(),
          selectedProvider: null,
          selectedModel: null,
          thinkingEffort: null,
          lastActiveAt: now,
        })
        if (hooks)
          h.db.createInstalledPlugin({
            userId: account,
            id: crypto.randomUUID(),
            pluginId: "observer",
            enabled: true,
            readme: null,
            version: "1.0.0",
            createdAt: now,
            updatedAt: now,
            manifest: JSON.stringify({
              id: "observer",
              name: "Observer",
              version: "1.0.0",
              hooks: ["user.online", "user.login"].map((event) => ({
                event,
                run: "script",
                script: "true",
              })),
            }),
          })
        const first = await h.activate()
        const { secret } = await h.run({ op: "rotate", target: ref(first) })
        const current = await h.intake()
        const target = ref(current),
          provider = required(current.route?.providers[0])
        await h.run({ op: "bind", target, provider })
        const grant = required((await h.intake()).route?.grant).id
        await h.run({ op: "share", target, grant, provider })
        const responses = await Promise.all(
          Array.from({ length: 16 }, () => h.send(secret)),
        )
        const orders = h.audit.recent().filter((e) => e.trigger === "order")
        // Record the writer and its waiters without printing credentials,
        // request data or receipts. Never retry a failed burst in the verifier.
        if (responses.some((r) => r.status !== 200))
          console.error("Order burst failed", {
            phase,
            hooks,
            calls: orders.map(
              ({ status, depth, starts, startupMs, queueMs, commitMs }) => ({
                status,
                depth,
                starts,
                startupMs,
                queueMs,
                commitMs,
              }),
            ),
          })
        const results = await Promise.all(
          responses.map(async (response) => {
            expect(response.status).toBe(200)
            return (await response.json()).receipt
          }),
        )
        expect(orders).toHaveLength(16)
        expect(orders.filter((e) => e.depth > 0)).toHaveLength(1)
        expect(orders.filter((e) => e.commitMs !== undefined)).toHaveLength(1)
        expect(new Set(results).size).toBe(1)
        expect(results[0]).toMatch(/^[0-9a-f]{64}$/)
        await restart()
        const retry = await h.send(secret)
        expect(await retry.json()).toEqual({ receipt: results[0] })
        expect(
          (await h.send(secret, { id: "sample", amount: 99 })).status,
        ).toBe(409)
        const view = await h.run({ op: "receipts", target, grant })
        expect(view.deliveries).toEqual([
          { receipt: results[0], at: expect.any(Number) },
        ])
        await h.run({ op: "rotate", target })
        expect((await h.send(secret)).status).toBe(404)
        await h.run({ op: "disable", target: ref(await h.intake()) })
        const counter = await h.service.activate(
          fixture(h.db, "room-counter", undefined, account).stage(),
        )
        const room = "demo",
          roomTarget = {
            plugin: counter.pluginId,
            revision: required(counter.frameRevision),
          }
        const { period } = await h.run({
          op: "grantRoom",
          room,
          target: roomTarget,
          period: null,
          approval: null,
          alarms: true,
        })
        const access = { target: roomTarget, room, period }
        const command = {
          ...access,
          op: "increment",
          amount: 1,
          eventId: "one",
        }
        const receipt = await h.run(command)
        expect(await h.run(command)).toEqual(receipt)
        resetSoon(h)
        const scope = { ...roomTarget, room, user: account, actor: account }
        for (
          let i = 0;
          i < 150 && h.db.objects.projection(scope).sequence < 2;
          i++
        )
          await Bun.sleep(100)
        expect(
          (await h.run({ ...access, op: "replay", after: 0 })).batches,
        ).toEqual([
          { sequence: 1, events: [{ type: "count", value: 1 }] },
          { sequence: 2, events: [{ type: "count", value: 0 }] },
        ])
        const live = await activate(h, account)
        const sender = connect(h)
        const session = secondSession(h, account)
        const peer = connect(h, session)
        const [{ initial }] = await Promise.all([sender.join(), peer.join()])
        untouched()
        sender.send(increment)
        const firstBatch = await sender.next("batch")
        const saved = await sender.next("receipt")
        expect((await peer.next("batch")).events[0].value).toBe(1)
        peer.ws.close()
        await peer.closed

        // Reopen SQLite with the pending alarm and no runner. The sender
        // kept its cursor. The other session lost its last applied position.
        await restart()
        await sender.closed
        const resumed = connect(h)
        const behind = connect(h, session)
        await Promise.all([resumed.next("hello"), behind.next("hello")])
        resumed.send({ type: "resume", cursor: firstBatch.cursor })
        behind.send({ type: "resume", cursor: initial.cursor })
        expect(await behind.next("batch")).toEqual(firstBatch)
        for (const client of [resumed, behind]) {
          expect((await client.next("ready")).sequence).toBe(1)
          client.send({ type: "ping" })
          await client.next("pong")
        }
        resumed.send(increment)
        expect(await resumed.next("receipt")).toEqual(saved)
        resumed.send({ ...increment, amount: 2 })
        expect((await resumed.next("error")).code).toBe("conflict")
        expect(
          required(
            (await h.state()).installed.find(
              (p) => p.plugin === live.target.plugin,
            ),
          ).placement,
        ).toBeUndefined()
        untouched()
        resetSoon(h)
        for (const client of [resumed, behind])
          expect(await client.next("batch")).toMatchObject({
            sequence: 2,
            events: [{ type: "count", value: 0 }],
          })

        await h.logout(session)
        expect(await behind.closed).toBe(1008)
        expect(await connect(h, session).closed).toBe(1006)
        resumed.send({ type: "ping" })
        await resumed.next("pong")
        await h.run({ ...live, op: "revokeRoom" })
        if (phase === "asleep" && hooks) await exerciseSdk(h, account)
        expect(await resumed.closed).toBe(1008)
        untouched()
      } finally {
        await h.cleanup()
      }
      expect(state()).toBe(before)
    }
  },
  120000,
)
