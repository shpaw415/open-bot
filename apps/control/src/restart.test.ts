import { beforeEach, describe, expect, mock, test } from "bun:test"
import type { Desktop } from "@open-bot/db"
import {
  captureOpencodeAuth,
  pendingRestart,
  restartOpencode,
  syncOpencodeAuth,
} from "./docker"
import * as shellModule from "./shell"

const shCalls: string[][] = []
const shInputs: (string | undefined)[] = []
const shResult = { code: 0, stdout: "", stderr: "" }
mock.module("./shell", () => ({
  ...shellModule,
  docker: async (args: string[]) => args[0] === "inspect" ? "127.0.0.1" : "",
  sh: async (args: string[], input?: string) => {
    // docker.ts's isRunning probes the container through sh — answer it so
    // capture/sync reach the code under test.
    if (args.includes("inspect")) {
      return { code: 0, stdout: "true\n", stderr: "" }
    }
    shCalls.push(args)
    shInputs.push(input)
    return shResult
  },
}))

beforeEach(() => {
  shCalls.length = 0
})

const desktop = { opencodePassword: "secret" } as Desktop
const pkillCount = () => shCalls.filter((args) => args.includes("pkill")).length

type HubEvent = { type: string }
const fakeHub = (events: HubEvent[]) => ({
  emit: (_userId: string, event: HubEvent) => {
    events.push(event)
  },
})

describe("restartOpencode", () => {
  for (const status of [200, 503]) {
    test(`the serving probe closes its unused HTTP ${status} body and refuses redirects`, async () => {
      let cancelled = false
      let redirect: RequestRedirect | undefined
      const original = globalThis.fetch
      globalThis.fetch = Object.assign(
        async (_url: RequestInfo | URL, init?: RequestInit) => {
          redirect = init?.redirect
          const body = new ReadableStream({
            cancel() {
              cancelled = true
            },
          })
          return new Response(body, { status })
        },
        { preconnect: original.preconnect },
      )
      try {
        const id = `status-${status}`
        let checks = 0
        await restartOpencode(id, {
          desktop,
          busy: async () => ++checks === 1,
        })
        await pendingRestart(id)
        expect(cancelled).toBe(true)
        expect(redirect).toBe("error")
        expect(pkillCount()).toBe(status === 200 ? 1 : 0)
      } finally {
        globalThis.fetch = original
      }
    })
  }

  test("a superseded request cannot restart after the idle check", async () => {
    let current = true
    await restartOpencode("u-stale-idle", {
      desktop,
      current: () => current,
      busy: async () => {
        current = false
        return false
      },
    })
    expect(pkillCount()).toBe(0)
    expect(pendingRestart("u-stale-idle")).toBeUndefined()
  })

  test("a deferred restart rechecks its owner after the serving probe", async () => {
    let current = true
    let checks = 0
    await restartOpencode("u-stale-drain", {
      desktop,
      current: () => current,
      pollMs: 1,
      busy: async () => ++checks <= 2,
      serving: async () => {
        current = false
        return true
      },
    })
    await pendingRestart("u-stale-drain")
    expect(current).toBe(false)
    expect(pkillCount()).toBe(0)
    expect(pendingRestart("u-stale-drain")).toBeUndefined()
  })

  test("kills immediately when the desktop is idle", async () => {
    await restartOpencode("u-idle", {
      desktop,
      busy: async () => false,
      serving: async () => true,
    })
    expect(pkillCount()).toBe(1)
    expect(pendingRestart("u-idle")).toBeUndefined()
  })

  test("defers while busy and kills once idle, without blocking the caller", async () => {
    const busyCounts: number[] = []
    await restartOpencode("u-defer", {
      desktop,
      pollMs: 2,
      busy: async () => {
        busyCounts.push(1)
        return busyCounts.length <= 3
      },
      serving: async () => true,
    })
    // the caller is back before the restart fired
    expect(pkillCount()).toBe(0)
    const run = pendingRestart("u-defer")
    expect(run).toBeDefined()
    await run
    expect(pkillCount()).toBe(1)
    expect(pendingRestart("u-defer")).toBeUndefined()
  })

  test("coalesces concurrent requests into one restart", async () => {
    const busyCounts: number[] = []
    const busyFour = async () => {
      busyCounts.push(1)
      return busyCounts.length <= 4
    }
    void restartOpencode("u-coalesce", {
      desktop,
      pollMs: 2,
      busy: busyFour,
      serving: async () => true,
    })
    await restartOpencode("u-coalesce", {
      desktop,
      pollMs: 2,
      busy: async () => true,
      serving: async () => true,
    })
    // both callers are back and exactly one poller is pending
    expect(pkillCount()).toBe(0)
    const run = pendingRestart("u-coalesce")
    expect(run).toBeDefined()
    await run
    expect(pkillCount()).toBe(1)
    // once idle again, a fresh request kills immediately
    await restartOpencode("u-coalesce", {
      desktop,
      busy: async () => false,
      serving: async () => true,
    })
    expect(pkillCount()).toBe(2)
  })

  async function pauseDrain(id: string, current: () => boolean, serving: boolean) {
    let first = true
    const idle = Promise.withResolvers<boolean>()
    await restartOpencode(id, {
      desktop,
      current,
      busy: async () => {
        if (!first) return idle.promise
        first = false
        return true
      },
      serving: async () => serving,
    })
    return () => idle.resolve(false)
  }

  test("an unrelated restart joining a conditional drain keeps its own request", async () => {
    const id = "u-shared"
    let current = true
    const release = await pauseDrain(id, () => current, true)
    await restartOpencode(id, { desktop, busy: async () => true })
    current = false
    release()
    await pendingRestart(id)
    expect(pkillCount()).toBe(1)
    expect(pendingRestart(id)).toBeUndefined()
  })

  test("a replacement desktop does not inherit an obsolete serving probe", async () => {
    const id = "u-replaced"
    let current = true
    const release = await pauseDrain(id, () => current, false)
    const old = pendingRestart(id)
    current = false
    let calls = 0
    await restartOpencode(id, {
      desktop: { ...desktop, opencodePassword: "rotated" },
      busy: async () => ++calls === 1,
      serving: async () => true,
    })
    release()
    await Promise.all([old, pendingRestart(id)])
    expect(pkillCount()).toBe(1)
    expect(pendingRestart(id)).toBeUndefined()
  })

  test("gives up waiting at the deadline and kills anyway", async () => {
    const events: HubEvent[] = []
    await restartOpencode("u-deadline", {
      desktop,
      hub: fakeHub(events) as never,
      maxWaitMs: 15,
      pollMs: 5,
      busy: async () => true,
      serving: async () => true,
    })
    const run = pendingRestart("u-deadline")
    await run
    expect(pkillCount()).toBe(1)
    expect(events.map((event) => event.type)).toEqual([
      "opencode.restart.pending",
      "opencode.restart.forced",
    ])
  })

  test("skips the kill when the server stopped serving on its own", async () => {
    const busyCounts: number[] = []
    await restartOpencode("u-down", {
      desktop,
      pollMs: 2,
      busy: async () => {
        busyCounts.push(1)
        return busyCounts.length <= 2
      },
      serving: async () => false,
    })
    await pendingRestart("u-down")
    expect(pkillCount()).toBe(0)
  })

  test("force kills right away even while busy", async () => {
    await restartOpencode("u-force", {
      desktop,
      force: true,
      busy: async () => true,
      serving: async () => true,
    })
    expect(pkillCount()).toBe(1)
    expect(pendingRestart("u-force")).toBeUndefined()
  })
})

// Shared OpenCode provider auth (team mode): capture and fan-out shell
// wrappers. These live here because this file owns the ./shell mock that the
// shared docker module binds to in the full-suite run order.
describe("opencode auth capture and sync", () => {
  test("capture reads the auth file once the container answers running", async () => {
    shResult.code = 0
    shResult.stdout = JSON.stringify({ zai: { type: "api", key: "k" } })
    shResult.stderr = ""
    const auth = await captureOpencodeAuth("u1")
    expect(auth).toEqual({ zai: { type: "api", key: "k" } })
    expect(shCalls.at(-1)?.includes("cat")).toBe(true)
  })

  test("capture skips the container when it is not running", async () => {
    shResult.code = 1
    shResult.stdout = ""
    expect(await captureOpencodeAuth("u1")).toBeNull()
  })

  test("sync pipes the entries payload and parses changed ids", async () => {
    shResult.code = 0
    shResult.stdout = '{"changed":["zai"],"verified":true,"legacyChecked":true,"blocked":0,"openaiBlocked":false}'
    shResult.stderr = ""
    const result = await syncOpencodeAuth("u1", { zai: { type: "api" } })
    expect(result).toEqual({ changed: ["zai"] })
    expect(
      shCalls.at(-1)?.some((arg) => arg.includes("apply-opencode-auth.sh")),
    ).toBe(true)
    expect(JSON.parse(shInputs.at(-1) ?? "{}")).toEqual({
      entries: { zai: { type: "api" } },
      verify: true, legacy: [],
    })
  })

  test("sync names the missing image script", async () => {
    shResult.code = 127
    shResult.stdout = ""
    shResult.stderr = "sh: /opt/open-bot/apply-opencode-auth.sh: not found"
    await expect(syncOpencodeAuth("u1", { zai: { type: "api" } })).rejects.toThrow(
      /desktop unavailable|missing opencode auth setup/,
    )
    shResult.stdout = ""
    shResult.stderr = ""
  })
})
