import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { names } from "../../apps/control/src/env"
import { pluginPresence } from "../../apps/control/src/plugin-presence"
import type { Listener } from "../../apps/control/src/workers/room.test-support"
import { docker } from "../worker-metrics"
// Bring the only persisted reset forward. The scheduler, isolate and
// commit still run normally, including after a listener restart.
export function resetSoon(h: Listener) {
  const sql = new Database(h.db.objects.path)
  try {
    expect(
      sql.run("UPDATE worker_room_alarms_v1 SET due=0 WHERE status='scheduled'")
        .changes,
    ).toBe(1)
  } finally {
    sql.close()
  }
}

export function desktopGuard(account: string, phase: string | undefined) {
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
  function observe(h: Listener, hooks: boolean) {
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
    return (h: Listener) => {
      expect(pluginPresence(account)).toMatchObject({
        online: false,
        connections: 0,
      })
      expect(h.db.desktop(account)?.lastActiveAt).toBe(now)
      expect(Object.values(h.wakeCounts()).every((n) => n === 0)).toBeTrue()
    }
  }
  return { observe, checkState: () => expect(state()).toBe(before) }
}
