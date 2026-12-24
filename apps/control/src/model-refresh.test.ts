import { describe, expect, mock, test } from "bun:test"
import type { Db, Desktop } from "@open-bot/db"
import * as docker from "./docker"
import { catalogCommands, verboseCatalog } from "./model-refresh-probe"

mock.module("./docker", () => ({
  ...docker,
  endpoint: async () => "http://opencode:4096",
  isRunning: async () => true,
  opencodeExec: async () => ({ code: 0, stdout: "", stderr: "" }),
  pendingRestart: () => undefined,
  restartOpencode: async () => {},
}))

const {
  catalogDiff,
  MODEL_REFRESH_SWEEP_MS,
  catalogSignature,
  createModelCatalogSweep,
  parseServedCatalog,
  refreshUserModelCatalog,
} = await import("./model-refresh")

import type { ModelRefreshDeps, ServedCatalog } from "./model-refresh"

const desktop = { opencodePassword: "secret" } as Desktop

const dbWith = (...ids: string[]) =>
  ({
    desktop: (id: string) => (ids.includes(id) ? desktop : null),
    listUsers: () => ids.map((id) => ({ id, disabled: false })),
    userById: (id: string) =>
      ids.includes(id) ? { id, disabled: false } : null,
  }) as unknown as Db

const catalog = (connected: string[], models: string[]): ServedCatalog => ({
  connected,
  models: new Set(models),
})

type Harness = {
  deps: ModelRefreshDeps
  events: { type: string }[]
  restarts: string[]
  probes: string[]
}

/** Fake deps with a served catalog that can flip when the restart lands. */
function harness(opts: {
  served: ServedCatalog | null
  servedAfterRestart?: ServedCatalog | null
  probe: (providerId: string) => string[] | null
  running?: boolean
}): Harness {
  const events: { type: string }[] = []
  const restarts: string[] = []
  const probes: string[] = []
  let restarted = false
  let now = 0
  const deps: ModelRefreshDeps = {
    running: async () => opts.running ?? true,
    served: async () =>
      restarted && opts.servedAfterRestart !== undefined
        ? opts.servedAfterRestart
        : opts.served,
    probe: async (_userId, providerId) => {
      probes.push(providerId)
      return opts.probe(providerId)
    },
    restart: async (userId) => {
      restarts.push(userId)
      restarted = true
    },
    pending: () => undefined,
    sleep: async (ms) => {
      now += ms
    },
    now: () => now,
  }
  return { deps, events, restarts, probes }
}

const hubFor = (events: { type: string }[]) =>
  ({
    emit: (_userId: string, event: { type: string }) => {
      events.push(event)
    },
  }) as never

describe("catalog parsing", () => {
  test("served catalog keeps only connected providers' models", () => {
    const parsed = parseServedCatalog({
      connected: ["openai"],
      all: [
        { id: "openai", models: { "gpt-1": {}, "gpt-2": {} } },
        { id: "xai", models: { "grok-1": {} } },
      ],
    })
    expect(parsed?.connected).toEqual(["openai"])
    expect([...(parsed?.models ?? [])].sort()).toEqual([
      "openai/gpt-1",
      "openai/gpt-2",
    ])
  })

  test("served catalog is null without a connected list or providers", () => {
    expect(parseServedCatalog(null)).toBeNull()
    expect(parseServedCatalog({ connected: [], all: [] })).toBeNull()
    expect(parseServedCatalog({ connected: ["openai"] })).toBeNull()
  })

  test("plain CLI fallback rejects the entire listing on a mixed provider", async () => {
    const commands = catalogCommands(async () => ({
      code: 0,
      stdout: "openai/gpt-1\nxai/grok-1\n",
    }))
    expect(await commands.probe("u", "openai")).toBeNull()
  })

  test("signature is order-insensitive; diff names both directions", () => {
    expect(catalogSignature(["b/2", "a/1"])).toBe(
      catalogSignature(["a/1", "b/2"]),
    )
    expect(
      catalogDiff(new Set(["a/1", "a/old"]), new Set(["a/1", "a/new"])),
    ).toEqual({ added: ["a/new"], removed: ["a/old"] })
  })
})

describe("refreshUserModelCatalog", () => {
  test("failed daemon probes release the response body and decline redirects", async () => {
    const original = globalThis.fetch
    let cancelled = false
    let redirect: RequestRedirect | undefined
    globalThis.fetch = Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        redirect = init?.redirect
        const stream = new ReadableStream({
          cancel() {
            cancelled = true
          },
        })
        return new Response(stream, { status: 503 })
      },
      { preconnect: original.preconnect },
    )
    try {
      const id = "failed-fetch"
      const result = await refreshUserModelCatalog(dbWith(id), undefined, id)
      expect(result.status).toBe("unavailable")
      expect(redirect).toBe("error")
      expect(cancelled).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })

  test("current catalog: no restart", async () => {
    const h = harness({
      served: catalog(["openai"], ["openai/gpt-1"]),
      probe: () => ["openai/gpt-1"],
    })
    const result = await refreshUserModelCatalog(
      dbWith("u-current"),
      hubFor(h.events),
      "u-current",
      h.deps,
    )
    expect(result.status).toBe("current")
    expect(h.restarts).toEqual([])
  })

  test("new model upstream: restart, then confirm + models.changed", async () => {
    const h = harness({
      served: catalog(["openai"], ["openai/gpt-1"]),
      servedAfterRestart: catalog(["openai"], ["openai/gpt-1", "openai/gpt-2"]),
      probe: () => ["openai/gpt-1", "openai/gpt-2"],
    })
    const result = await refreshUserModelCatalog(
      dbWith("u-drift"),
      hubFor(h.events),
      "u-drift",
      h.deps,
    )
    expect(result.status).toBe("restarted")
    expect(result.added).toEqual(["openai/gpt-2"])
    expect(h.restarts).toEqual(["u-drift"])
    expect(await result.confirmed).toBe(true)
    expect(h.events.map((event) => event.type)).toEqual(["models.changed"])
  })

  test("restart exceptions back off without spending or resetting the retry", async () => {
    const h = harness({
      served: catalog(["p"], ["p/old"]),
      probe: () => ["p/new"],
    })
    const id = "u-restart-error"
    const check = () => refreshUserModelCatalog(dbWith(id), undefined, id, h.deps)
    const restart = h.deps.restart
    for (let i = 0; i < 2; i++) {
      h.deps.restart = async () => {
        await h.deps.sleep(1_000)
        throw new Error("temporary failure")
      }
      await expect(check()).rejects.toThrow("temporary failure")
      h.deps.restart = restart
      await h.deps.sleep(MODEL_REFRESH_SWEEP_MS - 1)
      expect((await check()).status).toBe("suppressed")
      await h.deps.sleep(1)
      expect(await (await check()).confirmed).toBe(false)
      await h.deps.sleep(MODEL_REFRESH_SWEEP_MS)
    }
    expect((await check()).status).toBe("suppressed")
    expect(h.restarts).toHaveLength(2)
  })

  test("late partial confirmation emits once per recovery even with failed probes", async () => {
    const id = "partial-boot"
    const h = harness({
      served: catalog(["a", "b"], ["a/old", "b/old"]),
      servedAfterRestart: catalog(["a", "b"], ["a/new", "b/old"]),
      probe: (p) => [`${p}/new`],
    })
    const check = () => refreshUserModelCatalog(dbWith(id), hubFor(h.events), id, h.deps)
    expect(await (await check()).confirmed).toBe(false)
    expect(h.events).toHaveLength(1)
    h.deps.served = async () => catalog(["a", "b"], ["a/new", "b/new"])
    h.deps.probe = async () => null
    await check()
    await check()
    expect(h.events).toEqual([{ type: "models.changed" }, { type: "models.changed" }])
    expect(h.restarts).toHaveLength(1)
  })

  test("metadata churn shares exponential backoff capped at six hours", async () => {
    const id = "label-churn"
    const served = catalog(["p"], ["p/m"])
    served.metadata = new Map([["p/m", { name: "old" }]])
    const h = harness({ served, probe: () => null })
    let revision = 0
    h.deps.probe = async () => ({ refs: ["p/m"], metadata: new Map([["p/m", { name: `new${revision++}` }]]) })
    const check = () => refreshUserModelCatalog(dbWith(id), undefined, id, h.deps)
    for (const intervals of [1, 2, 4, 8, 16, 24, 24]) {
      const start = h.deps.now()
      expect(await (await check()).confirmed).toBe(false)
      await h.deps.sleep(start + intervals * MODEL_REFRESH_SWEEP_MS - h.deps.now() - 1)
      expect((await check()).status).toBe("suppressed")
      await h.deps.sleep(1)
    }
    expect((await check()).status).toBe("restarted")
  })

  test("persistent drift delays the second retry longer than the first", async () => {
    const h = harness({
      // the daemon keeps serving the old list (restart did not converge)
      served: catalog(["openai"], ["openai/gpt-1"]),
      probe: () => ["openai/gpt-1", "openai/gpt-2"],
    })
    const db = dbWith("u-suppress")
    const first = await refreshUserModelCatalog(
      db,
      hubFor(h.events),
      "u-suppress",
      h.deps,
    )
    expect(first.status).toBe("restarted")
    expect(await first.confirmed).toBe(false)
    const second = await refreshUserModelCatalog(
      db,
      hubFor(h.events),
      "u-suppress",
      h.deps,
    )
    expect(second.status).toBe("suppressed")
    expect(h.restarts).toEqual(["u-suppress"])
    const check = () =>
      refreshUserModelCatalog(db, hubFor(h.events), "u-suppress", h.deps)
    await h.deps.sleep(900_000)
    expect(await (await check()).confirmed).toBe(false)
    await h.deps.sleep(900_000)
    expect((await check()).status).toBe("suppressed")
    expect(h.restarts).toHaveLength(2)
    expect(h.events).toEqual([])
  })

  test("variant drift waits for metadata and missing fields aren't evidence", async () => {
    const live = (variants: unknown) =>
      parseServedCatalog({
        connected: ["p"],
        all: [{ id: "p", models: { m: { variants } } }],
      })
    const h = harness({ served: live({ low: {} }), probe: () => null })
    const check = () =>
      refreshUserModelCatalog(
        dbWith("variants"),
        hubFor(h.events),
        "variants",
        h.deps,
      )
    const probe = (variants: unknown) =>
      verboseCatalog(
        `p/m\n${JSON.stringify({ providerID: "p", id: "m", variants }, null, 2)}`,
        "p",
      )
    h.deps.probe = async () => probe(undefined)
    expect((await check()).status).toBe("current")
    h.deps.probe = async () => probe({ low: {}, high: {} })
    expect(await (await check()).confirmed).toBe(false)
    expect(h.events).toEqual([])
    await h.deps.sleep(900_000)
    h.deps.served = async () =>
      live(h.restarts.length === 2 ? { high: {}, low: {} } : { low: {} })
    expect(await (await check()).confirmed).toBe(true)
    expect(h.events).toEqual([{ type: "models.changed" }])
  })

  test("desktop that stops during discovery stays stopped", async () => {
    const h = harness({ served: catalog(["p"], ["p/a"]), probe: () => ["p/b"] })
    h.deps.prepare = async () => {
      h.deps.running = async () => false
      return new Set()
    }
    await createModelCatalogSweep(dbWith("stopped"), undefined, h.deps)()
    expect(h.restarts).toEqual([])
  })

  test("failed refresh cannot certify cached refs or block a fresh bridge discovery", async () => {
    const id = "failed-refresh"
    const h = harness({ served: catalog(["p"], ["p/old"]), probe: () => null })
    const commands = catalogCommands(async (_, args) => {
      if (args.includes("--refresh")) return { code: 124, stdout: "p/old" }
      if (args.includes("bun")) return { code: 0, stdout: "refreshed:codex\n" }
      return { code: 0, stdout: args.includes("codex") ? "codex/new" : "p/old" }
    })
    const check = () => refreshUserModelCatalog(dbWith(id), undefined, id, { ...h.deps, ...commands })
    expect((await check()).status).toBe("unavailable")
    h.deps.served = async () => catalog(["p", "codex"], ["p/old", h.restarts.length ? "codex/new" : "codex/old"])
    const result = await check()
    expect(result.added).toEqual(["codex/new"])
    expect(await result.confirmed).toBe(true)
    expect((await check()).status).toBe("unavailable")
  })

  test("unsupported refresh and truncated verbose listing fall back to independent plain refs", async () => {
    const calls: string[][] = []
    const commands = catalogCommands(async (_, args) => {
      calls.push(args)
      if (args.includes("--refresh")) return { code: 1, stdout: "p/unsafe" }
      if (args.includes("--verbose"))
        return { code: 0, stdout: 'p/m\n{"providerID":"p","id":"m"}\np/n\n{' }
      return { code: 0, stdout: "p/m\np/n" }
    })
    await commands.prepare("u", ["p"])
    expect(await commands.probe("u", "p")).toEqual(["p/m", "p/n"])
    expect(calls.filter((args) => args.includes("--refresh"))).toHaveLength(1)
  })

  test("all probes failing is unavailable, never a restart", async () => {
    const h = harness({
      served: catalog(["openai"], ["openai/gpt-1"]),
      probe: () => null,
    })
    const result = await refreshUserModelCatalog(
      dbWith("u-probefail"),
      hubFor(h.events),
      "u-probefail",
      h.deps,
    )
    expect(result.status).toBe("unavailable")
    expect(h.restarts).toEqual([])
  })

  test("a matching subset cannot establish freshness or imply removals", async () => {
    const h = harness({
      served: catalog(
        ["openai", "xai"],
        ["openai/gpt-1", "xai/grok-1", "xai/grok-2"],
      ),
      probe: (providerId) =>
        providerId === "openai" ? ["openai/gpt-1"] : null,
    })
    const result = await refreshUserModelCatalog(
      dbWith("u-partial"),
      hubFor(h.events),
      "u-partial",
      h.deps,
    )
    expect(result.status).toBe("unavailable")
    expect(result.removed).toEqual([])
    expect(h.restarts).toEqual([])
  })

  test("sleeping desktop and unreadable daemon are left alone", async () => {
    const sleeping = harness({
      served: catalog(["openai"], ["openai/gpt-1"]),
      probe: () => ["openai/gpt-2"],
      running: false,
    })
    const skipped = await refreshUserModelCatalog(
      dbWith("u-sleeping"),
      hubFor(sleeping.events),
      "u-sleeping",
      sleeping.deps,
    )
    expect(skipped.status).toBe("skipped")
    expect(sleeping.probes).toEqual([])

    const down = harness({ served: null, probe: () => ["openai/gpt-2"] })
    const unavailable = await refreshUserModelCatalog(
      dbWith("u-down"),
      hubFor(down.events),
      "u-down",
      down.deps,
    )
    expect(unavailable.status).toBe("unavailable")
    expect(down.restarts).toEqual([])
  })

  test("overlapping ticks share the inventory and only check running desktops", async () => {
    const sleeping = Array.from({ length: 64 }, (_, i) => `sleeping-${i}`)
    const db = dbWith(...sleeping, "first", "last")
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const h = harness({ served: catalog(["p"], ["p/a"]), probe: () => ["p/a"] })
    let listings = 0
    const checks: string[] = []
    h.deps.inventory = async () => {
      listings++
      return (id) => (sleeping.includes(id) ? "exited" : "running")
    }
    h.deps.running = async (id) => {
      checks.push(id)
      if (id === "last") {
        entered.resolve()
        await release.promise
      }
      return !sleeping.includes(id)
    }
    const sweep = createModelCatalogSweep(db, undefined, h.deps)
    const first = sweep()
    await entered.promise
    const next = sweep()
    release.resolve()
    await Promise.all([first, next])
    expect(checks).toHaveLength(2)
    expect(checks).toEqual(["first", "last"])
    expect(h.probes).toEqual(["p", "p"])
    expect(listings).toBe(1)
    await sweep()
    expect(listings).toBe(2)
    expect(h.probes).toHaveLength(4)
  })

  test("a failed listing falls back to individual checks and isolates desktop failures", async () => {
    const h = harness({
      served: catalog(["openai"], ["openai/gpt-1"]),
      probe: () => ["openai/gpt-1"],
    })
    h.deps.inventory = async () => {
      throw Error("inventory unavailable")
    }
    h.deps.running = async (id) => {
      if (id === "first") throw Error("restarting")
      return true
    }
    await createModelCatalogSweep(
      dbWith("first", "u-sweep"),
      undefined,
      h.deps,
    )()
    expect(h.probes).toEqual(["openai"])
  })

  test("disabling an account during discovery stops further probes and restart", async () => {
    const db = dbWith("disabled")
    const h = harness({
      served: catalog(["p", "q"], ["p/a", "q/b"]),
      probe: () => null,
    })
    const user = db.userById("disabled")
    if (!user) throw new Error("missing account fixture")
    db.userById = () => user
    h.deps.probe = async (_, provider) => {
      h.probes.push(provider)
      user.disabled = true
      return [`${provider}/updated`]
    }
    const result = await refreshUserModelCatalog(
      db,
      hubFor(h.events),
      "disabled",
      h.deps,
    )
    expect(result.status).toBe("skipped")
    expect(h.probes).toEqual(["p"])
    expect(h.restarts).toEqual([])
    expect(h.events).toEqual([])
  })

  test("a desktop replaced during confirmation cannot publish the old refresh", async () => {
    const id = "replaced"
    const db = dbWith(id)
    const h = harness({ served: null, probe: () => ["p/new"] })
    h.deps.served = async () => {
      if (!h.restarts.length) return catalog(["p"], ["p/old"])
      db.desktop = () => ({ ...desktop, opencodePassword: "rotated" })
      return catalog(["p"], ["p/new"])
    }
    const result = await refreshUserModelCatalog(
      db,
      hubFor(h.events),
      id,
      h.deps,
    )
    expect(await result.confirmed).toBe(false)
    expect(h.events).toEqual([])
  })

  test("restart diagnostics report counts without account or model IDs", async () => {
    const id = "private-owner"
    const h = harness({
      served: catalog(["p"], ["p/private-old"]),
      servedAfterRestart: catalog(["p"], ["p/private-new"]),
      probe: () => ["p/private-new"],
    })
    const logs: string[] = []
    const log = console.log
    console.log = (...args) => logs.push(args.join(" "))
    try {
      const result = await refreshUserModelCatalog(
        dbWith(id),
        undefined,
        id,
        h.deps,
      )
      expect(await result.confirmed).toBe(true)
    } finally {
      console.log = log
    }
    expect(logs.join(" ")).toContain("+1/-1")
    expect(logs.join(" ")).not.toContain("private")
  })
})

test("a revoked command cannot start a second CLI process", async () => {
  const calls: string[][] = []
  const commands = catalogCommands(async (_, args) => {
    calls.push(args)
    return { code: 0, stdout: "truncated" }
  })
  await commands.prepare("u", ["codex", "openai"], () => false)
  await commands.prepare("u", ["cloudflare-workers-ai"], () => false)
  expect(await commands.probe("u", "openai", () => false)).toBeNull()
  expect(calls).toHaveLength(3)
})

test("bridge-only desktops refresh config without a models.dev command", async () => {
  const calls: string[][] = []
  const commands = catalogCommands(async (_, args) => {
    calls.push(args)
    return { code: 0, stdout: "refreshed:codex\n" }
  })
  expect([...(await commands.prepare("u", ["claude-code"]))]).toEqual([])
  expect([...(await commands.prepare("u", ["codex", "muse-code"]))]).toEqual([
    "muse-code",
  ])
  expect(calls).toHaveLength(1)
  expect(calls[0]).toContain("bun")
  await commands.prepare("u", ["codex", "openai"])
  expect(calls.filter((args) => args.includes("--refresh"))).toHaveLength(1)
})

test("Workers AI lifecycle badges follow the connected desktop without restarting for status alone", async () => {
  const { chatModelDeprecated } = await import("./model-refresh")
  const provider = "cloudflare-workers-ai"
  const id = "@cf/example/chat"
  const ref = `${provider}/${id}`
  const served = catalog([provider], [ref])
  served.metadata = new Map([[ref, { status: "active" }]])
  const h = harness({ served, probe: () => null })
  let status = "deprecated"
  h.deps.probe = async () => ({ refs: [ref], metadata: new Map([[ref, { status }]]) })
  const db = dbWith("worker-status")
  const check = createModelCatalogSweep(db, hubFor(h.events), h.deps)
  await check()
  await check()
  expect(chatModelDeprecated("worker-status", provider, id)).toBe(true)
  expect(chatModelDeprecated("other", provider, id)).toBe(false)
  expect(chatModelDeprecated("worker-status", "custom", id)).toBe(false)
  expect(h.events).toEqual([{ type: "models.changed" }])
  status = "active"
  await check()
  expect(chatModelDeprecated("worker-status", provider, id)).toBe(false)
  expect(h.events).toHaveLength(2)
  expect(h.restarts).toEqual([])
  status = "deprecated"
  await check()
  expect(chatModelDeprecated("worker-status", provider, id)).toBe(true)
  db.listUsers = () => []
  await check()
  expect(chatModelDeprecated("worker-status", provider, id)).toBe(false)
})

test("Workers AI limit merge precedes the probe and a failed merge isolates that provider", async () => {
  const steps: string[] = []
  const commands = catalogCommands(async (_, args) => {
    if (args.includes("--refresh")) steps.push("refresh")
    if (args.includes("/opt/open-bot/workers-ai-limits.ts")) {
      steps.push("limits")
      return { code: 1, stdout: "" }
    }
    return { code: 0, stdout: "" }
  })
  expect([...(await commands.prepare("u", ["cloudflare-workers-ai", "other"]))]).toEqual(["cloudflare-workers-ai"])
  expect(steps).toEqual(["refresh", "limits"])
  await commands.prepare("u", ["other"])
  expect(steps).toEqual(["refresh", "limits", "refresh"])
})
