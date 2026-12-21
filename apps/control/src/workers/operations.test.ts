import { expect, spyOn, test } from "bun:test"
import { HttpError } from "../http-error"
import { fixture, required } from "./fixtures.test-support"
import { harness, otherCookie, ref } from "./listener.test-support"

for (const replace of [false, true])
  test(`group drain waits for a committed receipt and fences ${replace ? "replacement" : "new work"}`, async () => {
    const h = harness()
    const held = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>()
    const dispatch = spyOn(h.service, "dispatch").mockImplementation(
      async (binding, input) => {
        if (binding.plugin === "order-intake")
          return { binding: "LEDGER", operation: "record", input }
        held.resolve()
        await finish.promise
        return { effect: "database.receipt", row: input }
      },
    )
    try {
      const { secret } = await h.run({
        op: "rotate",
        target: ref(await h.activate()),
      })
      const current = await h.intake(),
        target = ref(current),
        provider = required(current.route?.providers[0])
      await h.run({ op: "bind", target, provider })
      const grant = required((await h.intake()).route?.grant).id
      const share = { op: "share", target, provider, grant }
      await h.run(share)
      const connection = required((await h.intake()).placement).id
      const drain = { op: "drain", target: provider, connection }
      expect((await h.post(drain, { cookie: otherCookie })).status).toBe(404)
      expect((await h.post({ ...drain, connection: undefined })).status).toBe(
        409,
      )
      const delivery = h.send(secret)
      await Promise.race([
        held.promise,
        delivery.then(() => {
          throw Error("missing provider")
        }),
      ])
      const draining = h.post(drain)
      for (let i = 0; i < 20 && !(await h.state()).operations?.draining; i++)
        await Bun.sleep(5)
      const sample = required((await h.state()).operations)
      expect(sample).toMatchObject({ groups: 1, draining: 1 })
      expect(sample.storage.bundleBytes).toBeGreaterThan(0)
      for (const value of [
        connection,
        grant,
        secret,
        provider.plugin,
        target.plugin,
        target.revision,
      ])
        expect(JSON.stringify(sample).includes(value)).toBeFalse()
      expect((await h.post(drain)).status).toBe(409)
      expect((await h.send(secret)).status).toBe(503)
      expect(dispatch).toHaveBeenCalledTimes(2)
      if (replace) {
        await h.run({ ...drain, op: "disconnect" })
        await h.run(share)
        finish.resolve()
        expect((await delivery).status).toBe(503)
        expect((await draining).status).toBe(409)
        expect(required((await h.intake()).placement).id).not.toBe(connection)
      } else {
        finish.resolve()
        const answer = await delivery
        expect(answer.status).toBe(200)
        expect((await draining).status).toBe(200)
        expect((await h.state()).operations?.groups).toBe(0)
        expect(await (await h.send(secret)).json()).toEqual(await answer.json())
        expect(dispatch).toHaveBeenCalledTimes(2)
        expect(
          (await h.run({ op: "receipts", target, grant })).deliveries,
        ).toHaveLength(1)
      }
    } finally {
      finish.resolve()
      dispatch.mockRestore()
      await h.cleanup()
    }
  })

test("storage refusals expose only a counter and a fixed alert", async () => {
  const h = harness()
  try {
    const { secret } = await h.run({
      op: "rotate",
      target: ref(await h.activate()),
    })
    const current = await h.intake()
    await h.run({
      op: "bind",
      target: ref(current),
      provider: required(current.route?.providers[0]),
    })
    const before = required((await h.state()).operations).refusals.storage
    const dispatch = spyOn(h.service, "dispatch").mockRejectedValueOnce(
      new HttpError(400, "private-sentinel", "plugin_db_full"),
    )
    const response = await h.send(secret)
    dispatch.mockRestore()
    expect(response.status).toBe(503)
    const sample = required((await h.state()).operations)
    expect(sample.refusals.storage).toBe(before + 1)
    expect(sample.alerts).toContain("quota")
    expect(JSON.stringify(sample) + (await response.text())).not.toContain(
      "private-sentinel",
    )
  } finally {
    await h.cleanup()
  }
})

test("owner storage excludes another account's staged payload and ledger reservations", async () => {
  const h = harness()
  try {
    await h.activate()
    const current = await h.intake()
    await h.run({
      op: "bind",
      target: ref(current),
      provider: required(current.route?.providers[0]),
    })
    const before = required((await h.state()).operations).storage
    expect(h.db.workers.usage("bob").ledgers).toHaveLength(0)
    expect(h.db.workers.usage("bob").storage.bundleBytes).toBe(0)
    fixture(h.db, "ledger", undefined, "bob").stage()
    expect(h.db.workers.usage("bob").storage.bundleBytes).toBeGreaterThan(0)
    expect((await h.state()).operations?.storage).toEqual(before)
  } finally {
    await h.cleanup()
  }
})
