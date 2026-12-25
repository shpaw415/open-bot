import { expect, test } from "bun:test"
import { accountSweep, desktopInventory } from "./maintenance"

test("one Docker inventory separates sleeping, live, and missing desktops", async () => {
  let calls = 0
  const state = await desktopInventory(async (args) => {
    calls++
    expect(args).toContain("-a")
    return "ob-oc-one running\nob-oc-two exited\n"
  })
  expect(state("one")).toBe("running")
  expect(state("two")).toBe("exited")
  expect(state("none")).toBeUndefined()
  expect(calls).toBe(1)
  await expect(
    desktopInventory(async () => {
      throw Error("unavailable")
    }),
  ).rejects.toThrow("unavailable")
})

test("sweeps bound fanout, skip overlapping runs, isolate failures and back off", async () => {
  const visits: string[] = []
  const errors: unknown[] = []
  let active = 0
  let peak = 0
  const sweep = accountSweep(
    async (id) => {
      visits.push(id)
      peak = Math.max(peak, ++active)
      await Bun.sleep(1)
      active--
      if (id === "2") throw Error("deferred")
    },
    (error) => errors.push(error),
  )
  const entries = Array.from({ length: 12 }, (_, i) => ({ userId: String(i) }))
  await Promise.all([sweep(entries), sweep(entries)])
  expect(peak).toBe(4)
  expect(visits).toHaveLength(12)
  expect(errors).toHaveLength(1)
  await sweep(entries)
  expect(visits).toHaveLength(23)
  expect(errors).toHaveLength(1)
})
