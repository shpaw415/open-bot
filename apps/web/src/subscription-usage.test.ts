import { afterEach, expect, mock, spyOn, test } from "bun:test"
import {
  loadSubscriptionUsage,
  resetSubscriptionUsageStore,
  triggerSubscriptionUsageRefresh,
} from "./subscription-usage"

afterEach(() => {
  resetSubscriptionUsageStore()
  mock.restore()
})

const usage = (refreshedAt: number) => ({
  items: [],
  thresholdPercent: 5,
  refreshedAt,
})

test("a new session in the same turn gets its own read and drops the late reply", async () => {
  const old = Promise.withResolvers<Response>()
  const next = Promise.withResolvers<Response>()
  const requests = spyOn(globalThis, "fetch")
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(next.promise)
  const stale = loadSubscriptionUsage()
  resetSubscriptionUsageStore()
  const current = loadSubscriptionUsage()
  expect(requests).toHaveBeenCalledTimes(2)
  expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  old.resolve(Response.json(usage(1)))
  expect(await stale).toBeNull()
  expect(loadSubscriptionUsage()).toBe(current)
  next.resolve(Response.json(usage(2)))
  expect(await current).toEqual(usage(2))
})

test("refresh supersedes a passive read and shares one result with concurrent readers", async () => {
  const old = Promise.withResolvers<Response>()
  const requests = spyOn(globalThis, "fetch")
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(Response.json(usage(3)))
  const stale = loadSubscriptionUsage()
  const refresh = triggerSubscriptionUsageRefresh()
  expect(loadSubscriptionUsage()).toBe(refresh)
  expect(triggerSubscriptionUsageRefresh()).toBe(refresh)
  expect(requests.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(requests.mock.calls[1]?.[1]?.method).toBe("POST")
  expect(await refresh).toEqual(usage(3))
  old.resolve(Response.json(usage(1)))
  expect(await stale).toBeNull()
  expect(requests).toHaveBeenCalledTimes(2)
})
