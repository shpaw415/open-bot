// Called by the desktop verifier on its own disposable UUID. This client
// never opens the desktop benchmark database or inherits its credentials.
import { expect, test } from "bun:test"
import { names } from "../apps/control/src/env"
import { required } from "../apps/control/src/workers/fixtures.test-support"
import { harness, ref } from "../apps/control/src/workers/listener.test-support"
import { docker } from "./worker-metrics"

const account = process.env.DESKTOP_BENCH_USER
const phase = process.env.DESKTOP_BENCH_STATE

test.skipIf(!account)(
  "Orders preserve the disposable desktop and last activity, including with wake-capable hooks",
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
        const results = await Promise.all(
          Array.from({ length: 16 }, async () => {
            const response = await h.send(secret)
            expect(response.status).toBe(200)
            return (await response.json()).receipt
          }),
        )
        expect(new Set(results).size).toBe(1)
        expect(results[0]).toMatch(/^[0-9a-f]{64}$/)
        const dir = h.dir
        await h.cleanup(true)
        h = harness(true, { reopen: dir, account })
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
        expect(h.db.desktop(account)?.lastActiveAt).toBe(now)
      } finally {
        await h.cleanup()
      }
      expect(state()).toBe(before)
    }
  },
  120000,
)
