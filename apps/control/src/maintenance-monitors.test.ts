import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { Db } from "@open-bot/db"
import * as docker from "./docker"
import { isSessionSendLocked, withSessionSendLock } from "./session-send-lock"
import * as shell from "./shell"
import {
  hardwareStats,
  memoryLatchedFor,
  memoryPressureDecision,
  startStatsSampler,
} from "./stats"
import { startStuckWatch, sweepStuck } from "./stuck"
import { startSubscriptionUsageMonitor } from "./subscription-usage"

afterEach(() => mock.restore())

test("sleeping desktops cost no per-user Docker probes across three monitors", async () => {
  const ticks: (() => Promise<void>)[] = []
  spyOn(globalThis, "setInterval").mockImplementation(((
    tick: () => Promise<void>,
  ) => {
    ticks.push(tick)
    return 0
  }) as unknown as typeof setInterval)
  const idle = Array.from({ length: 1000 }, (_, i) => `idle${i}`)
  const users = [...idle, "absent", "restarting", "live"]
  const subscriptions: boolean[] = []
  const db = {
    activeDesktops: () => users.map((userId) => ({ userId })),
    listUsers: () => users.map((id) => ({ id, disabled: false })),
    getSetting: () => null,
    desktop: () => null,
  } as unknown as Db
  let fail = true
  const list = spyOn(shell, "docker").mockImplementation(async () => {
    if (fail) throw Error("Docker unavailable")
    return [
      ...idle.map((id) => `ob-oc-${id} exited`),
      "ob-oc-restarting running",
      "ob-oc-live running",
    ].join("\n")
  })
  const phases = spyOn(docker, "desktopPhase").mockImplementation(async (id) =>
    id === "live" ? "running" : "starting",
  )
  spyOn(docker, "fetchDesktopSubscriptionUsage").mockImplementation(
    async (_, active) => {
      subscriptions.push(active === true)
      return []
    },
  )
  const run = spyOn(shell, "sh").mockResolvedValue({
    code: 1,
    stdout: "",
    stderr: "",
  })
  const exec = spyOn(docker, "desktopExec").mockResolvedValue({
    code: 1,
    stdout: "",
    stderr: "",
  })
  startStatsSampler(db)
  startStuckWatch(db)
  startSubscriptionUsageMonitor(db)
  expect(ticks).toHaveLength(3)
  const sweep = () => Promise.all(ticks.map((tick) => tick()))
  await sweep()
  expect(list).toHaveBeenCalledTimes(1)
  expect(phases).not.toHaveBeenCalled()
  fail = false
  await Promise.all([sweep(), sweep()])
  expect(list).toHaveBeenCalledTimes(2)
  expect(phases.mock.calls.map(([id]) => id).sort()).toEqual([
    "live",
    "live",
    "live",
    "restarting",
    "restarting",
    "restarting",
  ])
  expect(subscriptions).toEqual([true])
  expect(run).toHaveBeenCalledTimes(4)
  expect(exec).toHaveBeenCalledTimes(1)
  expect(exec.mock.calls[0]?.[0]).toBe("live")
  await sweep()
  expect(subscriptions).toEqual([true, false])
})

test("simultaneous hardware refreshes share probes and timeout falls back to history", async () => {
  let tick!: () => Promise<void>
  spyOn(globalThis, "setInterval").mockImplementation(((work: typeof tick) => {
    tick = work
    return 0
  }) as unknown as typeof setInterval)
  const userId = "sample"
  const db = {
    activeDesktops: () => [{ userId }],
    getSetting: () => null,
    desktop: () => null,
  } as unknown as Db
  spyOn(shell, "docker").mockResolvedValue("ob-oc-sample running")
  spyOn(docker, "desktopPhase").mockResolvedValue("running")
  let used = "1GiB"
  const run = spyOn(shell, "sh").mockImplementation(async (args) => {
    const output: Record<string, string> = {
      stats: JSON.stringify({ CPUPerc: "30%", MemUsage: `${used} / 4GiB` }),
      inspect: "4294967296 1000000000",
      ps: "10MB",
      exec: "500\t/home/agent",
    }
    return { code: 0, stdout: output[args[1] ?? ""] ?? "", stderr: "" }
  })
  const exec = spyOn(docker, "desktopExec").mockResolvedValue({
    code: 0,
    stdout: "/dev/sda1 20000000 100 19999900 1% /",
    stderr: "",
  })
  startStatsSampler(db)
  await tick()
  const requests = await Promise.all(
    Array.from({ length: 10 }, () => hardwareStats(userId, db)),
  )
  expect(run).toHaveBeenCalledTimes(8)
  expect(exec).toHaveBeenCalledTimes(2)
  expect(run.mock.calls.every(([, , timeout]) => timeout === 15_000)).toBe(true)
  expect(exec.mock.calls[0]?.[3]).toBe(15_000)
  expect(run.mock.calls[2]?.[0]).toContain("name=^/ob-oc-sample$")
  expect(requests[0]?.sample?.diskUsed).toBe(10_000_500)
  expect(requests[0]?.history).toHaveLength(1)
  expect(run.mock.calls[3]?.[0].slice(5, 10)).toEqual([
    "timeout",
    "-k",
    "1s",
    "12s",
    "du",
  ])
  memoryPressureDecision(userId, 0.85)
  used = "n/a"
  await tick()
  expect(memoryLatchedFor(userId)).toBe(true)
  used = "1GiB"
  await tick()
  expect(memoryLatchedFor(userId)).toBe(false)
  run.mockRejectedValueOnce(new Error("timed out"))
  const stale = await hardwareStats(userId, db)
  expect(stale.cached).toBe(true)
  expect(stale.sample).toEqual(stale.history.at(-1) ?? null)
  expect((await hardwareStats(userId, db)).cached).toBe(false)
})

test("the watchdog skips held sessions and rechecks the turn before an abort", async () => {
  const userId = "watchdog"
  const db = {
    listUsers: () => [{ id: userId }],
    desktop: () => ({ opencodePassword: "example" }),
  } as unknown as Db
  spyOn(docker, "desktopPhase").mockResolvedValue("running")
  spyOn(docker, "endpoint").mockResolvedValue("http://desktop.test")
  const now = Date.now()
  const reads = new Map<string, number>()
  const aborts: string[] = []
  let status = 0
  spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    const [, , session = "", operation] = new URL(url).pathname.split("/")
    if (session === "status") {
      const busy = { type: "busy" }
      return Response.json({
        held: busy,
        changed: busy,
        idle: ++status === 1 ? busy : { type: "idle" },
        hung: busy,
      })
    }
    if (operation === "message") {
      const count = (reads.get(session) ?? 0) + 1
      reads.set(session, count)
      const start =
        now - 3_600_000 + (session === "changed" && count > 1 ? 1000 : 0)
      return Response.json([
        {
          parts: [
            { type: "tool", state: { status: "running", time: { start } } },
          ],
        },
      ])
    }
    if (operation === "abort") {
      if (isSessionSendLocked(userId, session)) aborts.push(session)
      else aborts.push("unlocked")
    }
    return new Response(null, { status: 409 })
  }) as typeof fetch)
  await withSessionSendLock(userId, "held", () =>
    sweepStuck(db, undefined, now),
  )
  expect(reads.has("held")).toBe(false)
  expect(reads.get("changed")).toBe(2)
  expect(reads.get("idle")).toBe(1)
  expect(aborts).toEqual(["hung"])
  expect(isSessionSendLocked(userId, "hung")).toBe(false)
})

test("queued prompt dispatch stays locked through a rejected predecessor", async () => {
  const first = withSessionSendLock("owner", "thread", async () => {
    throw new Error("failed")
  })
  const second = withSessionSendLock("owner", "thread", async () => {
    expect(isSessionSendLocked("owner", "thread")).toBe(true)
  })
  await first.catch(() => {
    expect(isSessionSendLocked("owner", "thread")).toBe(true)
    expect(isSessionSendLocked("other", "thread")).toBe(false)
  })
  await second
  expect(isSessionSendLocked("owner", "thread")).toBe(false)
})
