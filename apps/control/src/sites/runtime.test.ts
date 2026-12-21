import { expect, spyOn, test } from "bun:test"
import {
  type Approval,
  digest,
  payload,
  prepare,
  proposal,
  siteInput,
} from "../workers/placement"
import * as runner from "../workers/runner"
import {
  checkSiteSource,
  type SiteApproval,
  siteRuntime,
  siteWorkerBudget,
} from "./runtime"

const image = `sha256:${"a".repeat(64)}`
const signal = new AbortController().signal
const input = { handler: "listNotes", body: "", data: '[{"id":1}]' }
const source = `export default function handle(input: {handler:string; body:string; data:string}) {
  if (input.handler === "increment") {
    const { count, amount } = JSON.parse(input.body)
    return { count: count + amount }
  }
  return JSON.parse(input.data)
}`
function site(group?: string): SiteApproval {
  return {
    site: crypto.randomUUID(),
    owner: "alice",
    public: false,
    build: crypto.randomUUID(),
    digest: digest("build"),
    group,
    source,
    entry: "./src/worker.ts",
  }
}

test("site staging checks syntax, offline imports, compilation and strict types without evaluation", async () => {
  await checkSiteSource("./src/worker.ts", source)
  await checkSiteSource(
    "./worker.js",
    'throw Error("never evaluate"); export default () => ({ok:true})',
  )
  for (const code of [
    'import x from "unknown"; export default () => x',
    'export default () => import("./other.js")',
    "export default function handle(value) { return value }",
    'export default (): number => "bad"',
    "export const handle = () => ({})",
    "export default () => (",
  ])
    await expect(checkSiteSource("./worker.ts", code)).rejects.toThrow()
  await expect(checkSiteSource("./../worker.ts", source)).rejects.toThrow()
  await expect(checkSiteSource("./worker.d.ts", source)).rejects.toThrow()
  await expect(
    checkSiteSource("./worker.js", " ".repeat(65536) + source),
  ).rejects.toThrow()
}, 30000)

test("operator approvals pin every revision field and can be revoked before launch", async () => {
  const ref = site()
  const runtime = siteRuntime("test", image, [ref])
  expect(runtime.approved(ref)).toBe(true)
  for (const change of [
    { site: crypto.randomUUID() },
    { build: crypto.randomUUID() },
    { owner: "eve" },
    { digest: digest("new") },
    { public: true },
  ]) {
    const stale = { ...ref, ...change }
    expect(runtime.approved(stale)).toBe(false)
    await expect(
      runtime.invoke(stale, input, signal, () => {}),
    ).rejects.toThrow()
  }
  await expect(
    runtime.invoke(ref, input, signal, () => {
      throw Error("revoked")
    }),
  ).rejects.toThrow("revoked")
  await expect(
    runtime.invoke(ref, input, AbortSignal.abort(), () => {}),
  ).rejects.toThrow()
  await runtime.shutdown()
  expect(runtime.approved(ref)).toBe(false)
  await expect(runtime.invoke(ref, input, signal, () => {})).rejects.toThrow()
})

test("ambiguous, mixed-owner and oversized groups, mutable images and invalid modules fail closed", () => {
  const ref = site("reports")
  for (const approvals of [
    [ref, { ...ref, build: crypto.randomUUID() }],
    [ref, { ...site("reports"), owner: "bob" }],
    Array.from({ length: 5 }, () => site("reports")),
    [site("")],
    [{ ...ref, source: 'export default () => import("./external")' }],
  ])
    expect(() => siteRuntime("test", image, approvals)).toThrow()
  expect(() => siteRuntime("test", "edge:latest", [ref])).toThrow()
})

test("placements isolate site JSON from plugin actions and bound both wire directions", () => {
  const member: Approval = {
    account: "alice",
    installation: "site",
    revision: "build",
    authority: "approved",
    source,
    digest: digest(source),
    entry: "worker.ts",
    trust: "operator-approved-local",
    input: siteInput,
    target: { effect: "site.json" },
  }
  const plan = { account: member.account, generation: "one", members: [member] }
  expect(() => prepare(plan, image)).toThrow()
  const placement = { ...plan, siteOnly: true as const }
  const plugin: Approval = {
    ...member,
    installation: "plugin",
    target: { effect: "database.receipt" },
  }
  expect(() => prepare({ ...placement, members: [plugin] }, image)).toThrow()
  const mixed: Approval = {
    ...member,
    target: {
      effect: "site.json",
      binding: "LEDGER",
      operation: "record",
      request: siteInput,
    },
  }
  expect(() => prepare({ ...placement, members: [mixed] }, image)).toThrow()
  expect(() =>
    prepare(
      {
        ...placement,
        members: [{ ...member, compiled: "export default () => 1" }],
      },
      image,
    ),
  ).toThrow()
  const [slot] = prepare(placement, image).slots
  const full = "é".repeat(4096)
  expect(payload(slot, { ...input, body: full, data: full })).toEqual({
    input: { ...input, body: full, data: full },
  })
  for (const change of [
    { body: `${full}x` },
    { data: `${full}x` },
    { handler: "!" },
    { cookie: "private" },
  ])
    expect(() => payload(slot, { ...input, ...change })).toThrow()
  const fake = { effect: "database.receipt", row: { amount: 1 } }
  expect(proposal(slot, fake)).toEqual({ effect: "site.json", value: fake })
  let deep: unknown = {}
  for (let i = 0; i < 17; i++) deep = [deep]
  for (const value of [deep, null, 1, { a: Infinity }, [full + full]])
    expect(() => proposal(slot, value)).toThrow()
})

test("site compute budgets count actual shared dispatch, queue delay and quota refusals", async () => {
  const first = site("reports")
  const second = site("reports")
  const gate = Promise.withResolvers<void>()
  const start = spyOn(runner, "launch").mockImplementation(() => ({
    ready: gate.promise,
    alive: true,
    async retire() {},
    async invoke() {
      return { ok: true }
    },
  }))
  const runtime = siteRuntime("test", image, [first, second])
  const command = {
    handler: "increment",
    body: '{"count":2,"amount":1}',
    data: "",
  }
  const call = (ref: SiteApproval, body = input, abort = signal) =>
    runtime.invoke(ref, body, abort, () => {})
  try {
    const active = call(first)
    const peer = call(second)
    const abort = new AbortController()
    const waiting = call(first, command, abort.signal)
    await Bun.sleep(10)
    abort.abort()
    await expect(waiting).rejects.toThrow()
    expect(runtime.metrics(first.site).queueMs).toBeGreaterThan(5)
    gate.resolve()
    await Promise.all([active, peer])
    expect(start).toHaveBeenCalledTimes(1)
    expect(runtime.metrics(first.site)).toMatchObject({
      workerCalls: 1,
      coldStarts: 1,
      workerDenied: 0,
    })
    expect(runtime.metrics(second.site)).toMatchObject({
      workerCalls: 1,
      coldStarts: 0,
      workerDenied: 0,
    })
    const snapshot = runtime.metrics(first.site)
    snapshot.workerCalls = 0
    for (let i = 1; i < 120; i++) await call(first, command)
    await expect(call(first)).rejects.toThrow()
    expect(runtime.metrics(first.site)).toMatchObject({
      workerCalls: 120,
      coldStarts: 1,
      workerDenied: 1,
    })
    expect(await call(second)).toEqual({ ok: true })
    expect(runtime.metrics(second.site)).toMatchObject({
      workerCalls: 2,
      coldStarts: 0,
      workerDenied: 0,
    })
    expect(runtime.metrics("unknown")).toEqual({
      workerCalls: 0,
      coldStarts: 0,
      queueMs: 0,
      workerDenied: 0,
    })
    expect(start).toHaveBeenCalledTimes(1)
  } finally {
    gate.resolve()
    start.mockRestore()
    await runtime.shutdown()
  }
  expect(runtime.metrics(first.site).workerDenied).toBe(1)
})

test("cold-start limits survive failed launches and reset without clearing totals", async () => {
  let now = 0
  const budget = siteWorkerBudget(() => now)
  for (let i = 0; i < 6; i++) {
    expect(budget.allows(true)).toBeTrue()
    budget.charge(true)
  }
  now = 59999
  expect(budget.allows(true)).toBeFalse()
  expect(budget.allows(false)).toBeTrue()
  budget.charge(false)
  now = 60000
  expect(budget.allows(true)).toBeTrue()
  budget.charge(true)
  expect(budget.snapshot()).toEqual({
    workerCalls: 8,
    coldStarts: 7,
    queueMs: 0,
    workerDenied: 1,
  })

  const ref = site()
  const start = spyOn(runner, "launch").mockImplementation(() => {
    throw Error("runner unavailable")
  })
  const runtime = siteRuntime("test", image, [ref])
  try {
    await expect(runtime.invoke(ref, input, signal, () => {})).rejects.toThrow()
    expect(runtime.metrics(ref.site)).toMatchObject({
      workerCalls: 1,
      coldStarts: 1,
      workerDenied: 0,
    })
  } finally {
    start.mockRestore()
    await runtime.shutdown()
  }
})

function containers(instance: string) {
  const result = Bun.spawnSync([
    "docker",
    "ps",
    "-aq",
    "--filter",
    `label=open-bot.worker=${instance}`,
  ])
  expect(result.exitCode).toBe(0)
  return result.stdout.toString().trim().split("\n").filter(Boolean)
}

test.skipIf(process.env.TEST_WORKER_DOCKER !== "1")(
  "real site workers start lazily, share only by approval, recheck access and retire",
  async () => {
    const instance = `test-${crypto.randomUUID()}`
    const a = site("reports")
    const b = { ...site("reports"), source: "export default () => ({ok:true})" }
    const c = site()
    const runtime = siteRuntime(instance, process.env.TEST_WORKER_IMAGE ?? "", [
      a,
      b,
      c,
    ])
    try {
      expect(containers(instance)).toHaveLength(0)
      const call = (ref: SiteApproval) =>
        runtime.invoke(ref, input, signal, () => {})
      expect(await Promise.all([call(a), call(b)])).toEqual([
        [{ id: 1 }],
        { ok: true },
      ])
      expect(containers(instance)).toHaveLength(1)
      expect(runtime.metrics(a.site).coldStarts).toBe(1)
      expect(runtime.metrics(b.site).coldStarts).toBe(0)
      expect(runtime.metrics(c.site).workerCalls).toBe(0)
      expect(
        await runtime.invoke(
          c,
          {
            handler: "increment",
            body: '{"count":5,"amount":2,"room":"news"}',
            data: "",
          },
          signal,
          () => {},
        ),
      ).toEqual({ count: 7 })
      expect(containers(instance)).toHaveLength(2)
      for (const revokeAt of [2, 3, 4]) {
        let checks = 0
        await expect(
          runtime.invoke(a, input, signal, () => {
            if (++checks === revokeAt) throw Error("revoked")
          }),
        ).rejects.toThrow()
        expect(checks).toBe(revokeAt)
      }
      expect(await call(b)).toEqual({ ok: true })
    } finally {
      await runtime.shutdown()
    }
    expect(containers(instance)).toHaveLength(0)
    expect(runtime.metrics(c.site)).toMatchObject({
      workerCalls: 1,
      coldStarts: 1,
      workerDenied: 0,
    })
  },
  60000,
)
