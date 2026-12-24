import { expect, test } from "bun:test"
import { hashPassword, hashPasswordAsync, verifyPassword } from "./passwords"

test("request password checks accept existing hashes and yield to timers", async () => {
  const old = hashPassword("fixture")
  const work = verifyPassword("fixture", old)
  const first = await Promise.race([work, Bun.sleep(0).then(() => "timer")])
  expect(first).toBe("timer")
  expect(await work).toBe(true)
  const fresh = await hashPasswordAsync("fixture")
  expect(fresh).toMatch(/^[a-f0-9]{32}:[a-f0-9]{64}$/)
  expect(await verifyPassword("fixture", fresh)).toBe(true)
  expect(await verifyPassword("different", fresh)).toBe(false)
  expect(await verifyPassword("fixture", "bootstrap:pending")).toBe(false)
})

test("saturated password pool rejects excess submissions and recovers", async () => {
  const tasks = Array.from({ length: 20 }, () => hashPasswordAsync("fixture"))
  await expect(hashPasswordAsync("fixture")).rejects.toMatchObject({
    code: "password_busy",
  })
  await Promise.all(tasks)
  expect(await verifyPassword("fixture", await tasks[0])).toBe(true)
})
