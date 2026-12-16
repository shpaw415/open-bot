import { expect, setSystemTime, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { clearPool, editPool, pooledRequest, poolSecrets, poolStatus } from "./inference-pool"
import { ProviderRefusal } from "./plugin-provider-network"

const ref = { userId: "a", slot: "inference:test", target: "https://example.org", key: "secret-primary" }
const stream = () => new ReadableStream<Uint8Array>()

function fixture(mode = "primary") {
  const db = openDatabase(":memory:")
  db.createUser({
    id: "a", email: "a@localhost", role: "user", passwordHash: "hash", createdAt: 1,
    mustChangePassword: false, disabled: false,
  })
  db.setUserKey("a", ref.slot, {
    apiKey: ref.key, baseUrl: ref.target, gatewayId: "", gatewayToken: "", gatewaySlug: "", accountId: "",
  })
  const edit = (body: Record<string, unknown>) => editPool(db, ref, body)
  expect(edit({ action: "addKey", key: "secret-backup" })).toBe(true)
  if (mode !== "primary") expect(edit({ action: "poolMode", mode })).toBe(true)
  const controller = new AbortController()
  const calls: string[] = []
  const run = (attempt: Parameters<typeof pooledRequest>[4], current = () => true) =>
    pooledRequest(db, ref, controller.signal, current, (key, valid) => {
      calls.push(key)
      return attempt(key, valid)
    })
  return { db, calls, controller, run, edit, status: () => poolStatus(db, ref) }
}

test("dedicated key slots are bounded, target-bound and cleared independently of primary and discovery", () => {
  const { db, edit, status } = fixture()
  db.setSetting(ref.slot, "models")
  for (const key of [null, 1, "", "a\nb", "é", "x".repeat(4097), ref.key, "secret-backup"]) {
    expect(edit({ action: "addKey", key })).toBe(false)
  }
  expect(edit({ action: "poolMode", mode: "random" })).toBe(false)
  expect(edit({ action: "addKey", key: "!" })).toBe(true)
  expect(edit({ action: "addKey", key: "~".repeat(4096) })).toBe(true)
  expect(edit({ action: "addKey", key: "overflow" })).toBe(false)
  for (const index of [0, -1, 4, 1.5, "1"]) expect(edit({ action: "removeKey", index })).toBe(false)
  expect(edit({ action: "removeKey", index: 2 })).toBe(true)
  expect(status().keys.map(k => k.index)).toEqual([0, 1, 3])
  expect(JSON.stringify(status())).not.toContain("secret")
  expect(poolSecrets(db, ref)).toEqual([ref.key, "secret-backup", "~".repeat(4096)])
  expect(poolSecrets(db, { ...ref, target: "elsewhere" })).toEqual([ref.key])
  clearPool(db, "a", ref.slot)
  expect(db.getSetting(ref.slot)).toBe("models")
  expect(db.getUserKeys("a").map(row => row.apiKey)).toEqual([ref.key])
  expect(status()).toEqual({ mode: "primary", keys: [{ index: 0, status: null, cooldownUntil: 0 }] })
})

test("adding a key does not opt into replay or cooldown", async () => {
  const { run, calls } = fixture()
  await expect(run(async () => { throw new ProviderRefusal(429) })).rejects.toThrow()
  await run(async () => stream())
  expect(calls).toEqual([ref.key, ref.key])
})

test("failover skips only cooling keys and restores primary at Retry-After", async () => {
  const { run, calls, status } = fixture("failover")
  const now = Date.now()
  try {
    setSystemTime(now)
    await run(async key => {
      if (key === ref.key) throw new ProviderRefusal(429, 123_456)
      return stream()
    })
    expect(status().keys[0]).toEqual({ index: 0, status: 429, cooldownUntil: now + 123_456 })
    await run(async () => stream())
    setSystemTime(now + 123_456)
    await run(async () => stream())
    expect(calls).toEqual([ref.key, "secret-backup", "secret-backup", ref.key])
    expect(status().keys[0].cooldownUntil).toBe(0)
  } finally {
    setSystemTime()
  }
})

test("exhaustion stops before another dispatch; concurrent success cannot erase a refusal", async () => {
  const { run, calls, status } = fixture("failover")
  const pending = Promise.withResolvers<ReadableStream<Uint8Array>>()
  const first = run(() => pending.promise)
  await expect(run(async key => { throw new ProviderRefusal(key === ref.key ? 401 : 503) })).rejects.toThrow()
  pending.resolve(stream())
  await first
  expect(status().keys.map(k => k.status)).toEqual([401, 503])
  await expect(run(async () => stream())).rejects.toThrow()
  expect(calls).toEqual([ref.key, ref.key, "secret-backup"])
})

test("rotate reserves turns before overlapping attempts settle", async () => {
  const { run, calls } = fixture("rotate")
  await Promise.all(Array.from({ length: 4 }, () => run(async () => stream())))
  expect(calls).toEqual([ref.key, "secret-backup", ref.key, "secret-backup"])
})

test("ambiguous errors, other statuses and stream failures never replay", async () => {
  const { run, calls } = fixture("failover")
  for (const error of [new Error(ref.key), { status: 429 }, new ProviderRefusal(500)]) {
    await expect(run(async () => { throw error })).rejects.toThrow("Provider unavailable")
  }
  const result = await run(async () => new ReadableStream({ start(c) { c.error(new ProviderRefusal(503)) } }))
  await expect(result.getReader().read()).rejects.toThrow()
  expect(calls).toEqual(Array(4).fill(ref.key))
})

test("abort, lost authorization and pool edits stop retries and stale health writes", async () => {
  for (const reason of ["abort", "revoke", "current", "edit"]) {
    const { db, run, calls, controller, edit, status } = fixture("failover")
    let current = true
    let stillValid = true
    await expect(run(async (_, valid) => {
      if (reason === "abort") controller.abort()
      if (reason === "revoke") db.clearUserKey("a", ref.slot)
      if (reason === "current") current = false
      if (reason === "edit") edit({ action: "removeKey", index: 1 })
      stillValid = valid()
      throw new ProviderRefusal(429)
    }, () => current)).rejects.toThrow()
    expect(stillValid).toBe(false)
    expect(calls).toEqual([ref.key])
    expect(status().keys[0].status).toBeNull()
  }
})

test("clear during fallback cancels the stale stream and leaves no health behind", async () => {
  const { db, run, status } = fixture("failover")
  let cancelled = false
  await expect(run(async key => {
    if (key === ref.key) throw new ProviderRefusal(503)
    clearPool(db, "a", ref.slot)
    return new ReadableStream({ cancel() { cancelled = true } })
  })).rejects.toThrow()
  expect(cancelled).toBe(true)
  expect(status()).toEqual({ mode: "primary", keys: [{ index: 0, status: null, cooldownUntil: 0 }] })
})
