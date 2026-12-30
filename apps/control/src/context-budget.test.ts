import { expect, test } from "bun:test"
import { compactionSettings, contextBudget } from "./context-budget"

test("OpenCode 1.19.6 budgets use either input reserve or capped output", () => {
  const limit = { context: 200000, output: 64000 }
  const cfg = { auto: true }
  expect(contextBudget(limit, cfg, true)).toEqual({
    context: 200000,
    usable: 168000,
    estimated: true,
    auto: true,
  })
  expect(contextBudget({ ...limit, output: 0 }, cfg, false)?.usable).toBe(
    168000,
  )
  expect(contextBudget({ ...limit, input: 150000 }, cfg, false)?.usable).toBe(
    130000,
  )
  expect(
    contextBudget({ ...limit, input: 150000, output: 4000 }, cfg, false)
      ?.usable,
  ).toBe(146000)
  expect(
    contextBudget(
      { ...limit, input: 150000 },
      { auto: false, reserved: 1000 },
      false,
    ),
  ).toMatchObject({ usable: 149000, auto: false })
  expect(contextBudget(limit, { auto: true, reserved: 1 }, false)?.usable).toBe(
    168000,
  )
  for (const context of [NaN, 0, 1, -5, 100000.5, "200000", Infinity])
    expect(contextBudget({ ...limit, context }, cfg, false)).toBeUndefined()
  expect(contextBudget(limit, undefined, false)).toBeUndefined()
  expect(contextBudget({ ...limit, input: 1 }, cfg, false)).toBeUndefined()
})

test("daemon config is projected without secrets and fails independently", async () => {
  let config: unknown = {
    apiKey: "private",
    compaction: { auto: false, reserved: 10, other: "secret" },
  }
  const daemon = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json(config),
  })
  const settings = () => compactionSettings(daemon.url.origin, {})
  try {
    expect(await settings()).toEqual({ auto: false, reserved: 10 })
    config = {}
    expect((await settings())?.auto).toBe(true)
    for (const invalid of [
      null,
      { auto: "yes" },
      { reserved: -1 },
      { reserved: Infinity },
    ]) {
      config = { compaction: invalid }
      expect(await settings()).toBeUndefined()
    }
  } finally {
    daemon.stop(true)
  }
  expect(await settings()).toBeUndefined()
})

test("sandbox listing uses the same broker model limits as launch", async () => {
  const { listSandboxThreads, LOCKED_SANDBOX_PROFILE, sandboxOpencodeConfig } =
    await import("./sandbox")
  const profile = { ...LOCKED_SANDBOX_PROFILE, model: "example/custom" }
  const row = { sessionId: "s", profile: JSON.stringify(profile), id: "box" }
  const db = { liveSandboxes: () => [row] }
  const { threads } = await (
    await listSandboxThreads(db as never, { id: "user" } as never, {
      resolveDaemon: async () => null,
    })
  ).json()
  const config = sandboxOpencodeConfig(profile, {
    brokerBase: "http://host",
    brokerToken: "private",
    mcp: {},
  })
  const models = Object.entries(config.provider["open-bot-sandbox"].models)
  expect(models).toHaveLength(3)
  for (const [modelID, spec] of models)
    expect(threads[0].contextModels).toContainEqual({
      modelID,
      providerID: "open-bot-sandbox",
      budget: {
        context: spec.limit.context,
        usable: spec.limit.context - spec.limit.output,
        auto: true,
        estimated: false,
      },
    })
})
