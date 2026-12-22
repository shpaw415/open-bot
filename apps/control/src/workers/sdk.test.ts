import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { pauseWorkerSnapshot } from "@open-bot/db"
import { workerDisclosure } from "../../../../packages/plugin-kit/src/worker-pilot"
import { pluginDatabasePath, workerLedgerId } from "../plugin-db"
import { fixture, required, user } from "./fixtures.test-support"
import { harness, ref } from "./listener.test-support"
import { exerciseSdk, report, sensors } from "./sdk.test-support"

const dockerTest = test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")
dockerTest(
  "two independent SDK plugins and a dynamic site share capacity without waking a desktop",
  async () => {
    const h = harness()
    try {
      await exerciseSdk(h)
    } finally {
      await h.cleanup()
    }
  },
  30000,
)

dockerTest(
  "private transform, bound typed SQLite insert, deterministic replay, rotation and no secret material",
  async () => {
    const h = harness()
    try {
      const { route, secret, target, grant, current } = await sensors(h)
      const send = (body: unknown) => h.send(secret, body, route.path)
      expect(
        (
          await h.send(
            secret,
            report,
            route.path.replace("/readings", "/orders"),
          )
        ).status,
      ).toBe(404)
      expect((await h.send("a".repeat(64), report, route.path)).status).toBe(
        404,
      )
      for (const body of [
        { ...report, device: secret },
        { ...report, extra: 1 },
        { ...report, connected: 1 },
        { ...report, degrees: 3.5 },
        { ...report, device: "a\0b" },
        { id: "sample", amount: 2 },
      ])
        expect((await send(body)).status).toBe(400)
      expect(
        (
          await h.send(secret, report, route.path, {
            "x-open-bot-event-id": secret,
          })
        ).status,
      ).toBe(400)
      expect(h.audit.recent().some((e) => e.depth > 0)).toBeFalse()
      const dispatch = spyOn(h.service, "dispatch")
      const result = await send(report)
      expect(result.status).toBe(200)
      const { receipt } = await result.json()
      expect(receipt).toMatch(/^[a-f0-9]{64}$/)
      expect(dispatch.mock.calls.map((c) => c[1])).toEqual([
        report,
        { station: "unit-4", temperature: -12, online: true },
      ])
      expect(
        await (
          await send({ connected: true, degrees: -12, device: report.device })
        ).json(),
      ).toEqual({ receipt })
      expect((await send({ ...report, connected: false })).status).toBe(409)
      expect(dispatch).toHaveBeenCalledTimes(2)
      dispatch.mockRestore()
      expect(
        (await h.run({ op: "receipts", target, grant })).deliveries,
      ).toEqual([{ receipt, at: expect.any(Number) }])
      const id = required(h.db.installedPlugin(user, "station-log")).id
      const ledger = new Database(
        pluginDatabasePath(user, workerLedgerId(id)),
        { readonly: true },
      )
      try {
        expect(
          ledger
            .query("SELECT station,temperature,online FROM observations")
            .all(),
        ).toEqual([{ station: "UNIT-4", temperature: -12, online: 1 }])
      } finally {
        ledger.close()
      }
      const copy = join(h.dir, "backup.sqlite")
      const sql = new Database(h.db.objects.path)
      try {
        sql.run("VACUUM INTO ?", [copy])
      } finally {
        sql.close()
      }
      pauseWorkerSnapshot(copy)
      const backup = new Database(copy, { readonly: true })
      try {
        expect(
          backup
            .query(
              "SELECT * FROM worker_deployments WHERE authority IS NOT NULL OR endpoint_digest IS NOT NULL",
            )
            .all(),
        ).toEqual([])
        expect(backup.query("SELECT * FROM worker_grants").all()).toEqual([])
      } finally {
        backup.close()
      }
      expect(
        JSON.stringify([h.audit.recent(), await h.state()]).includes(secret),
      ).toBeFalse()
      expect((await Bun.file(copy).text()).includes(secret)).toBeFalse()
      await h.run({
        op: "rotate",
        target,
        connection: (await current()).placement?.id,
      })
      expect((await send(report)).status).toBe(404)
      expect((await current()).route?.grant).toBeUndefined()
    } finally {
      await h.cleanup()
    }
  },
  30000,
)

test("the broker refuses an undeclared operation, extra fields and a provider-selected table", async () => {
  const h = harness()
  try {
    const { secret, route, target, grant } = await sensors(h)
    const reading = { station: "a", temperature: 0, online: false }
    const dispatch = spyOn(h.service, "dispatch").mockResolvedValueOnce({
      binding: "LOG",
      operation: "erase",
      input: reading,
    })
    expect((await h.send(secret, report, route.path)).status).toBe(503)
    expect(dispatch).toHaveBeenCalledTimes(1)
    for (const proposal of [
      { row: { ...reading, receipt: "wrong" } },
      { table: "other", row: reading },
    ]) {
      dispatch
        .mockResolvedValueOnce({
          binding: "LOG",
          operation: "observe",
          input: reading,
        })
        .mockResolvedValueOnce({ effect: "database.receipt", ...proposal })
      expect((await h.send(secret, report, route.path)).status).toBe(503)
    }
    expect(dispatch).toHaveBeenCalledTimes(5)
    dispatch.mockRestore()
    expect((await h.run({ op: "receipts", target, grant })).deliveries).toEqual(
      [],
    )
  } finally {
    await h.cleanup()
  }
})
test("reordered service fields remain compatible but the same SQLite affinity cannot change the pinned type", async () => {
  const h = harness()
  try {
    const { current, target } = await sensors(h)
    const change = (name: string, transform: (s: string) => string) =>
      h.service.activate(
        fixture(h.db, name, undefined, user, transform).stage(),
      )
    await change("station-log", (s) =>
      s.replace(
        /"temperature": "integer",\s*"online": "boolean"/,
        '"online": "boolean", "temperature": "integer"',
      ),
    )
    const provider = required((await current()).route?.providers[0])
    const disclosure = workerDisclosure(
      required((await current()).route),
      provider,
    )
    expect((await h.post({ op: "bind", target, provider })).status).toBe(409)
    expect(
      (
        await h.post({
          op: "bind",
          target,
          provider,
          disclosure: { ...disclosure, table: "other" },
        })
      ).status,
    ).toBe(409)
    await h.run({ op: "bind", target, provider, disclosure })
    const integer = (s: string) =>
      s.replace('"online": "boolean"', '"online": "integer"')
    await change("station-log", integer)
    expect((await current()).route?.providers).toEqual([])
    await change("sensor-hook", integer)
    await h.run({ op: "rotate", target: ref(await current()) })
    const hook = await current()
    expect(hook.route?.providers).toEqual([])
    const replacement = ref(
      required(
        (await h.state()).installed.find((p) => p.plugin === "station-log"),
      ),
    )
    expect(
      (
        await h.post({
          op: "bind",
          target: ref(hook),
          provider: replacement,
          disclosure,
        })
      ).status,
    ).toBe(409)
    expect((await current()).route?.grant).toBeUndefined()
  } finally {
    await h.cleanup()
  }
})

dockerTest(
  "restored control and typed ledger replay only after fresh owner authorization",
  async () => {
    const snapshot = mkdtempSync(join(tmpdir(), "ob-deploy-"))
    let h = harness()
    try {
      const { secret, route, grant } = await sensors(h)
      const response = await h.send(secret, report, route.path)
      expect(response.status).toBe(200)
      const receipt = await response.json()
      const id = required(h.db.installedPlugin(user, "station-log")).id
      const ledger = pluginDatabasePath(user, workerLedgerId(id))
      // Quiescent pair. Restore into a distinct directory and session.
      for (const file of [h.db.objects.path, ledger]) {
        const target = join(snapshot, relative(h.dir, file))
        mkdirSync(dirname(target), { recursive: true })
        const source = new Database(file, { readonly: true })
        try {
          source.run("VACUUM INTO ?", [target])
        } finally {
          source.close()
        }
      }
      pauseWorkerSnapshot(join(snapshot, "live.sqlite"))
      await h.cleanup()
      h = harness(true, { snapshot: basename(snapshot) })
      h.db.workers.recover()
      const { installed, operations } = await h.state()
      expect(operations?.groups).toBe(0)
      expect(operations?.storage.ledgerBytes).toBeGreaterThan(0)
      expect(JSON.stringify(operations)).not.toContain("UNIT-4")
      expect(installed).toHaveLength(2)
      for (const item of installed) {
        expect(item.enabled).toBeFalse()
        expect(item.placement).toBeUndefined()
        expect(item.route?.grant).toBeUndefined()
      }
      expect((await h.send(secret, report, route.path)).status).toBe(404)
      for (const item of installed)
        await h.run({ op: "resume", target: ref(item) })
      const fresh = await h.run({ op: "rotate", target: ref(await h.intake()) })
      const hook = await h.intake(),
        target = ref(hook),
        current = required(hook.route)
      const provider = required(current.providers[0])
      expect((await h.send(fresh.secret, report, route.path)).status).toBe(503)
      expect((await h.post({ op: "receipts", target, grant })).status).toBe(409)
      await h.run({
        op: "bind",
        target,
        provider,
        disclosure: workerDisclosure(current, provider),
      })
      const replay = await h.send(fresh.secret, report, route.path)
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(receipt)
      expect(
        h.audit.recent().some((e) => e.depth > 0 || e.commitMs !== undefined),
      ).toBeFalse()
    } finally {
      rmSync(snapshot, { recursive: true, force: true })
      await h.cleanup()
    }
  },
  30000,
)
