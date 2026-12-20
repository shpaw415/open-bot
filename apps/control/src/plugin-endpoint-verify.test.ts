import { describe, expect, test } from "bun:test"
import type { InstalledPlugin } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import {
  ENDPOINT_VERIFY_BUILD_TIMEOUT_MS,
  ENDPOINT_VERIFY_ROUTE_TIMEOUT_MS,
  verifyPluginEndpoint,
  verifyRoute,
} from "./plugin-endpoint-verify"

const SECRET = "top-secret-hook"

function install(pages: Record<string, unknown>, secured = false) {
  return {
    id: "u1-hook-pro",
    userId: "u1",
    pluginId: "hook-pro",
    version: "1.0.0",
    enabled: true,
    webhookToken: secured ? SECRET : null,
    manifest: {
      dashboard: { pages: { entry: "server.ts", public: true, ...pages } },
    },
  } as unknown as InstalledPlugin
}

const ORIGIN = "https://open.test"

type Call = { url: string; headers: Record<string, string> }

// The internet as the test stages it: what the public origin answers, by
// path, and what was asked of it.
function internet(answers: Record<string, Response | Error>) {
  const asked: Call[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    asked.push({
      url: `${url.origin}${url.pathname}`,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    })
    const answer = answers[`${url.origin}${url.pathname}`]
    if (answer instanceof Error) throw answer
    return answer ?? new Response("no staging", { status: 599 })
  }) as unknown as typeof globalThis.fetch
  return { asked, fetch }
}

const buildAnswer = (build: string) =>
  new Response(JSON.stringify({ build }), {
    headers: { "content-type": "application/json" },
  })

const run = (
  row: InstalledPlugin,
  options: {
    publicOrigin?: string
    answers?: Record<string, Response | Error>
    internal?: () => Promise<Response | undefined>
    localBuild?: string
    timeouts?: { build?: number; route?: number }
  } = {},
) => {
  const net = internet(options.answers ?? {})
  const internalStatuses: number[] = []
  const internal = options.internal ?? (async () => new Response("ok"))
  return verifyPluginEndpoint({
    db: {} as never,
    row,
    publicOrigin: options.publicOrigin ?? ORIGIN,
    localBuild: options.localBuild ?? "0123456789abcdef",
    fetch: net.fetch,
    internal: async (route) => {
      internalStatuses.push(1)
      expect(route).toBe(
        (row.manifest as PluginManifest).dashboard?.pages?.publicRoutes?.[0] ??
          "/",
      )
      return internal()
    },
    timeouts: options.timeouts ?? { build: 500, route: 2_000 },
  }).then((answer) => ({ answer, asked: net.asked, internalStatuses }))
}

describe("the route --verify asks for", () => {
  test("an absent publicRoutes list means every route is public, so / is asked", () => {
    expect(
      verifyRoute({ dashboard: { pages: { entry: "s" } } } as PluginManifest),
    ).toBe("/")
  })

  test("the first exact entry is asked; wildcards are skipped, never guessed", () => {
    expect(
      verifyRoute({
        dashboard: {
          pages: { entry: "s", publicRoutes: ["/share/*", "/api/info", "/x"] },
        },
      } as PluginManifest),
    ).toBe("/api/info")
    expect(
      verifyRoute({
        dashboard: {
          pages: { entry: "s", publicRoutes: ["/share/*", "/dl/*"] },
        },
      } as PluginManifest),
    ).toBeNull()
    expect(
      verifyRoute({
        dashboard: { pages: { entry: "s", publicRoutes: ["/bad**", "/ok"] } },
      } as PluginManifest),
    ).toBe("/ok")
  })
})

describe("verifyPluginEndpoint", () => {
  test("the public GET observes cold startup before the internal check and skips signed links", async () => {
    const order: string[] = []
    const answer = await verifyPluginEndpoint({
      db: {} as never,
      row: install({ publicRoutes: ["/ping", "/dl-signed/*"] }),
      publicOrigin: ORIGIN,
      localBuild: "0123456789abcdef",
      fetch: (async (url: string) => {
        if (url.endsWith("/api/build")) return buildAnswer("0123456789abcdef")
        order.push(new URL(url).pathname)
        return new Response(null, { status: 503 })
      }) as unknown as typeof fetch,
      internal: async (route) => {
        order.push(route)
        return new Response("pong")
      },
    })
    expect(order).toEqual(["/hooks/u1/hook-pro/ping", "/ping"])
    expect(answer.ok).toBe(false)
    expect(answer.public?.status).toBe(503)
    expect(answer.notes.join(" ")).toContain("startup readiness")
    expect(answer.notes.join(" ")).toContain("wildcard")
  })

  test("a matching build and one status from both sides verifies", async () => {
    const { answer, asked } = await run(
      install({ publicRoutes: ["/api/info"] }),
      {
        answers: {
          [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef"),
          [`${ORIGIN}/hooks/u1/hook-pro/api/info`]: new Response("info"),
        },
      },
    )
    expect(answer).toEqual({
      pluginId: "hook-pro",
      publicOrigin: ORIGIN,
      build: {
        matches: true,
        local: "0123456789abcdef",
        public: "0123456789abcdef",
      },
      route: "/api/info",
      internal: { status: 200 },
      public: { status: 200 },
      ok: true,
      notes: [],
    })
    // Two requests through the internet: the build, then the route.
    expect(asked.map((call) => call.url)).toEqual([
      `${ORIGIN}/api/build`,
      `${ORIGIN}/hooks/u1/hook-pro/api/info`,
    ])
    // An open install's request carries nothing that could be a secret.
    expect(asked[1]?.headers).toEqual({})
  })

  test("another installation's build is named, and nothing verifies against it", async () => {
    const { answer } = await run(install({}), {
      answers: {
        [`${ORIGIN}/api/build`]: buildAnswer("abcdef0123456789"),
        [`${ORIGIN}/hooks/u1/hook-pro/`]: new Response("info"),
      },
    })
    expect(answer.build).toEqual({
      matches: false,
      local: "0123456789abcdef",
      public: "abcdef0123456789",
    })
    expect(answer.route).toBe("/")
    expect(answer.ok).toBe(false)
    expect(answer.notes).toHaveLength(1)
    expect(answer.notes[0]).toContain("a different dashboard build")
    expect(answer.notes[0]).toContain("abcdef0123456789")
    expect(answer.notes[0]).toContain("0123456789abcdef")
  })

  test("a status that differs between the two sides names the intermediary", async () => {
    // The shape of #416/#417: a 404 stored before a reinstall, replayed
    // from the internet while the control plane answers 200.
    const cached = await run(install({}), {
      answers: {
        [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef"),
        [`${ORIGIN}/hooks/u1/hook-pro/`]: new Response("not found", {
          status: 404,
        }),
      },
    })
    expect(cached.answer.internal).toEqual({ status: 200 })
    expect(cached.answer.public).toEqual({ status: 404 })
    expect(cached.answer.ok).toBe(false)
    expect(cached.answer.notes).toHaveLength(1)
    expect(cached.answer.notes[0]).toContain(
      "the public origin answers 404 where this control plane answers 200",
    )
    expect(cached.answer.notes[0]).toContain("storing or rewriting")

    // The other way round is just as wrong: an answer from the internet
    // that this control plane never gave.
    const foreign = await run(
      install({}),
      {
        answers: {
          [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef"),
          [`${ORIGIN}/hooks/u1/hook-pro/`]: new Response(null, {
            status: 302,
          }),
        },
      },
      // The default internal answer is a 200.
    )
    expect(foreign.answer.public).toEqual({ status: 302 })
    expect(foreign.answer.internal).toEqual({ status: 200 })
    expect(foreign.answer.notes[0]).toContain("answers 302 where")
  })

  test("the same refusal from both sides is the route's own, not the edge's", async () => {
    const { answer } = await run(install({ publicRoutes: ["/api/info"] }), {
      answers: {
        [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef"),
        [`${ORIGIN}/hooks/u1/hook-pro/api/info`]: new Response("no", {
          status: 404,
        }),
      },
      internal: async () => new Response("no", { status: 404 }),
    })
    expect(answer.internal).toEqual({ status: 404 })
    expect(answer.public).toEqual({ status: 404 })
    expect(answer.ok).toBe(false)
    expect(answer.notes).toHaveLength(1)
    expect(answer.notes[0]).toContain("both paths answer 404")
    expect(answer.notes[0]).toContain("/api/info")
  })

  test("without a public origin nothing is asked through the internet, and the control plane still answers", async () => {
    const { answer, asked } = await run(
      install({ publicRoutes: ["/api/info"] }),
      { publicOrigin: "" },
    )
    expect(asked).toEqual([])
    expect(answer.publicOrigin).toBe("")
    expect(answer.build).toEqual({
      matches: false,
      local: "0123456789abcdef",
      public: null,
      error: "no public origin is configured",
    })
    expect(answer.internal).toEqual({ status: 200 })
    expect(answer.public).toBeNull()
    expect(answer.ok).toBe(false)
    expect(answer.notes).toHaveLength(1)
    expect(answer.notes[0]).toContain("no public origin is configured")
  })

  test("a list of wildcards only requests no route and says why", async () => {
    const { answer, asked, internalStatuses } = await run(
      install({ publicRoutes: ["/share/*", "/dl-signed/*"] }),
      {
        answers: { [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef") },
      },
    )
    expect(answer.route).toBeNull()
    expect(answer.internal).toBeNull()
    expect(answer.public).toBeNull()
    expect(answer.ok).toBe(false)
    expect(internalStatuses).toEqual([])
    expect(asked.map((call) => call.url)).toEqual([`${ORIGIN}/api/build`])
    expect(answer.notes[0]).toContain("no exact route")
  })

  test("even a matching dashboard build never receives a webhook secret", async () => {
    for (const build of ["0123456789abcdef", "abcdef0123456789", "none"]) {
      const { answer, asked } = await run(
        install({ publicRoutes: ["/api/info"] }, true),
        {
          answers: { [`${ORIGIN}/api/build`]: buildAnswer(build) },
        },
      )
      expect(asked).toEqual([{ url: `${ORIGIN}/api/build`, headers: {} }])
      expect(answer.public).toBeNull()
      expect(answer.internal).toEqual({ status: 200 })
      expect(answer.ok).toBe(false)
      expect(answer.notes.join(" ")).toContain("secured endpoint")
      expect(JSON.stringify(answer)).not.toContain(SECRET)
    }
  })

  test("untrusted build replies are bounded and cannot inject diagnostics", async () => {
    for (const response of [
      buildAnswer("bad\nline"),
      new Response("not json"),
      new Response(
        JSON.stringify({
          build: "0123456789abcdef",
          padding: "x".repeat(1024),
        }),
      ),
      buildAnswer("none"),
    ]) {
      const { answer } = await run(install({}), {
        answers: { [`${ORIGIN}/api/build`]: response },
      })
      expect(answer.build.matches).toBe(false)
      expect(answer.build.public).toBeNull()
      expect(answer.build.error).toContain("no build id")
      expect(JSON.stringify(answer)).not.toContain("bad")
    }
  })

  test("an unreachable public origin is reported, not thrown", async () => {
    const { answer } = await run(install({}), {
      answers: {
        [`${ORIGIN}/api/build`]: new Error("Unable to connect"),
        [`${ORIGIN}/hooks/u1/hook-pro/`]: new Error("Unable to connect"),
      },
      localBuild: "0123456789abcdef",
    })
    expect(answer.build).toEqual({
      matches: false,
      local: "0123456789abcdef",
      public: null,
      error: "/api/build could not be reached",
    })
    // An open install is still asked through the origin, and the origin
    // still cannot be reached: said, with the budget.
    expect(answer.public).toBeNull()
    expect(answer.internal).toEqual({ status: 200 })
    expect(answer.notes.join("\n")).toContain("could not be reached")
    expect(answer.ok).toBe(false)
  })

  test("a public origin that times out is named with its budget", async () => {
    const { answer } = await run(install({}), {
      answers: {
        [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef"),
        // What fetch throws when AbortSignal.timeout fires.
        [`${ORIGIN}/hooks/u1/hook-pro/`]: Object.assign(
          new Error("timed out"),
          {
            name: "TimeoutError",
          },
        ),
      },
      localBuild: "0123456789abcdef",
      timeouts: { build: 100, route: 100 },
    })
    expect(answer.public).toBeNull()
    expect(answer.internal).toEqual({ status: 200 })
    expect(answer.ok).toBe(false)
    expect(answer.notes.join("\n")).toContain("did not answer within 100ms")
  })

  test("a control plane request that outlives its budget is reported as unanswered", async () => {
    const { answer } = await run(install({ publicRoutes: ["/api/info"] }), {
      answers: {
        [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef"),
        [`${ORIGIN}/hooks/u1/hook-pro/api/info`]: new Response("info"),
      },
      internal: () => new Promise(() => {}) as Promise<Response | undefined>,
      timeouts: { build: 500, route: 50 },
    })
    expect(answer.internal).toBeNull()
    expect(answer.public).toEqual({ status: 200 })
    expect(answer.ok).toBe(false)
    expect(answer.notes.join("\n")).toContain("did not answer within 50ms")
  })

  test("a cold start the control plane is still waiting on reads as its own status", async () => {
    const { answer } = await run(install({}), {
      answers: {
        [`${ORIGIN}/api/build`]: buildAnswer("0123456789abcdef"),
        [`${ORIGIN}/hooks/u1/hook-pro/`]: new Response("starting", {
          status: 503,
        }),
      },
      internal: async () =>
        new Response(JSON.stringify({ code: "plugin_page_starting" }), {
          status: 503,
          headers: { "retry-after": "2" },
        }),
    })
    expect(answer.internal).toEqual({ status: 503 })
    expect(answer.public).toEqual({ status: 503 })
    expect(answer.ok).toBe(false)
    expect(answer.notes).toHaveLength(1)
    expect(answer.notes[0]).toContain("both paths answer 503")
  })

  test("the budgets are the documented ones", () => {
    expect(ENDPOINT_VERIFY_BUILD_TIMEOUT_MS).toBe(5_000)
    expect(ENDPOINT_VERIFY_ROUTE_TIMEOUT_MS).toBe(20_000)
  })
})
