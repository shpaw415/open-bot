// Run only from bench-worker-desktop on a disposable desktop created by it.
// The parent captures all output. Only successful, validated metrics leave it.
import { expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { required } from "../apps/control/src/workers/fixtures.test-support"
import {
  cookie,
  harness,
  management,
} from "../apps/control/src/workers/listener.test-support"
import {
  beforeLedgerMigration,
  cli,
  deliver,
  legacyDelivery,
  replay,
} from "./worker-e2e/delivery"
import { desktopGuard } from "./worker-e2e/desktop"
import { withEdge } from "./worker-e2e/proxy"
import { joinRooms, resumeRoom } from "./worker-e2e/rooms"
import { runners } from "./worker-metrics"

const account = process.env.DESKTOP_BENCH_USER
const phase = process.env.DESKTOP_BENCH_STATE

for (const placement of ["dedicated", "shared", "legacy"] as const) {
  test.skipIf(!account || process.env.TEST_WORKER_E2E !== "1")(
    `${placement} Worker delivery across restart`,
    async () => {
      if (!account) throw Error("Missing desktop")
      const desktop = desktopGuard(account, phase)
      const start = performance.now()
      const legacy = placement === "legacy"
      const grants = cli()
      let h = harness(false, { account })
      const check = desktop.observe(h, true)
      const timings: { depth: number; starts: number; commitMs?: number }[] = []
      const restart = async (migrate = false) => {
        check(h)
        desktop.checkState()
        const reopen = h.dir,
          file = h.db.objects.path
        timings.push(...h.audit.recent().filter((e) => e.trigger === "order"))
        await h.cleanup(true)
        try {
          expect(runners(h.instance)).toHaveLength(0)
          if (migrate) beforeLedgerMigration(file)
          h = harness(true, { account, reopen, objects: true, sockets: true })
        } catch (error) {
          rmSync(reopen, { recursive: true, force: true })
          throw error
        }
        check(h)
      }
      try {
        await withEdge(async (edge) => {
          await edge.start(required(h.port))
          expect(
            (await edge.request(management, { headers: { cookie } })).status,
          ).toBe(404)
          expect(
            (
              await edge.request(
                `/worker-hooks/v1/${account}/sensor-hook/readings`,
                { method: "POST" },
              )
            ).status,
          ).toBe(404)
        })
        await restart()
        const delivery = await withEdge((edge) =>
          legacy
            ? legacyDelivery(h, edge, account)
            : deliver(h, edge, account, placement, grants),
        )
        const room = !legacy
          ? await withEdge(async (edge) => {
              await edge.start(required(h.port))
              return joinRooms(h, edge, account, placement === "shared")
            })
          : undefined
        await restart(legacy)
        await withEdge(async (edge) => {
          await edge.start(required(h.port))
          expect(
            (await edge.request(management, { headers: { cookie } })).status,
          ).toBe(200)
          await replay(h, edge, account, delivery, legacy)
          if (room) await resumeRoom(h, edge, room)
        })
        check(h)
        timings.push(...h.audit.recent().filter((e) => e.trigger === "order"))
        const commits = timings.filter((e) => e.commitMs !== undefined)
        expect(commits).toHaveLength(legacy ? 1 : 2)
        expect(timings.reduce((n, e) => n + e.depth, 0)).toBe(
          2 * commits.length,
        )
        const wake = Object.values(h.wakeCounts()).reduce((n, v) => n + v, 0)
        console.log(
          JSON.stringify({
            phase,
            placement,
            dispatches: 2 * commits.length,
            commits: commits.length,
            starts: timings.reduce((n, e) => n + e.starts, 0),
            commitMs: Math.ceil(
              commits.reduce((n, e) => n + (e.commitMs ?? 0), 0),
            ),
            elapsedMs: Math.ceil(performance.now() - start),
            wake,
          }),
        )
      } finally {
        await h.cleanup()
        expect(runners(h.instance)).toHaveLength(0)
        desktop.checkState()
      }
    },
    180000,
  )
}
