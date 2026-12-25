import { afterEach, expect, spyOn, test } from "bun:test"
import { projectUsage, type UsageConfig } from "./ovh-usage"

const controlProject = "a".repeat(32)
const pool = "b".repeat(32)
const now = Date.UTC(2026, 11, 24)
const params = { period: "2026-12", currency: "CAD" }
const report = {
  lastUpdate: new Date(now - 1000).toISOString(),
  period: { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
  totalPrice: { currencyCode: "CAD", value: 2 },
  details: [{ value: 10, text: '"key": {}' }],
}
const raw = JSON.stringify(report)
const config: UsageConfig = {
  account: "ca",
  controlProject,
  token: () => "billing-token",
  maxAgeSeconds: 60,
  send: async () => Response.json(report),
}
const stop = new AbortController().signal
function read(send: UsageConfig["send"]) {
  return projectUsage(pool, { ...config, send })(stop, params)
}
function json(text: string) {
  return new Response(text, { headers: { "content-type": "application/json" } })
}
afterEach(() => {
  spyOn(Date, "now").mockRestore()
  spyOn(performance, "now").mockRestore()
})

test("pins the two project reads and limits bearer delivery to the selected account", async () => {
  spyOn(Date, "now").mockReturnValue(now)
  for (const account of ["ca", "eu", "us"] as const) {
    const calls: string[] = []
    const options: UsageConfig = {
      ...config,
      account,
      send: async (url, init) => {
        calls.push(url)
        expect(init).toMatchObject({
          method: "GET",
          tls: { rejectUnauthorized: true },
          proxy: false,
          credentials: "omit",
          redirect: "error",
          decompress: false,
          verbose: false,
          keepalive: false,
        })
        expect(new Headers(init.headers).get("Authorization")).toBe(
          "Bearer billing-token",
        )
        expect(init.signal).toBeInstanceOf(AbortSignal)
        return url.includes(pool)
          ? Response.json(report)
          : json(raw.replace('"value":2', '"value":1.0000000000000000001'))
      },
    }
    const collect = projectUsage(pool, options)
    options.controlProject = pool
    options.token = () => "changed"
    const result = await collect(stop, params)
    expect(calls).toEqual(
      [controlProject, pool].map(
        (id) =>
          `https://api.${account}.ovhcloud.com/v1/cloud/project/${id}/usage/current`,
      ),
    )
    expect(result).toMatchObject({ control: 1000001, pool: 2000000 })
    expect(result?.fresh()).toBeTrue()
  }
})

test("refuses ambiguous identities, unbounded ages and invalid credentials before transport", async () => {
  spyOn(Date, "now").mockReturnValue(now)
  for (const change of [
    { account: "evil.test" },
    { controlProject: pool },
    { controlProject: "../usage" },
    { maxAgeSeconds: 0 },
    { maxAgeSeconds: 86401 },
    { maxAgeSeconds: 1.5 },
  ])
    expect(() =>
      projectUsage(pool, { ...config, ...change } as UsageConfig),
    ).toThrow()
  let sent = false
  for (const token of ["", "abc\nheader", "x".repeat(8193)]) {
    const collect = projectUsage(pool, {
      ...config,
      token: () => token,
      send: async () => {
        sent = true
        return Response.json(report)
      },
    })
    expect(await collect(stop, params)).toBeUndefined()
  }
  expect(sent).toBeFalse()
})

test("rounds exact positive decimals up, refuses malformed and unsafe project totals", async () => {
  spyOn(Date, "now").mockReturnValue(now)
  for (const [value, amount] of [
    ["9.9e-7", 1],
    ["1e-350", 1],
    ["0", 0],
    ["9007199254.740991", Number.MAX_SAFE_INTEGER],
  ] as const) {
    const result = await read(async () =>
      json(raw.replace('"value":2', `"value":${value}`)),
    )
    expect(result?.pool).toBe(amount)
  }
  for (const bad of [
    ...[
      "-1e-500",
      "-0",
      "null",
      "true",
      '"2"',
      "9007199254.7409911",
      "1e500",
      "{}",
    ].map((v) => raw.replace('"value":2', `"value":${v}`)),
    raw.replace('"value":2', '"v\\u0061lue":0,"value":2'),
    raw.replace("CAD", "USD"),
    raw.replace("12-01", "12-02"),
    raw.replace("12-01", "11-31"),
    raw.replace("2027-01-01", "2027-01-02"),
    raw.replace("2027-01-01", "2026-12-02"),
    ...[now + 1, now - 60000].map((t) =>
      JSON.stringify({ ...report, lastUpdate: new Date(t).toISOString() }),
    ),
    raw + " ".repeat(512 * 1024),
    "[]",
    "{}",
  ]) {
    expect(
      await read(async (url) =>
        url.includes(pool) ? json(bad) : Response.json(report),
      ),
    ).toBeUndefined()
  }
})

test("rejects partial reads, transport errors, unexpected headers, cancellation and redirects", async () => {
  spyOn(Date, "now").mockReturnValue(now)
  for (const fail of [
    () => Response.json(report, { status: 403 }),
    () => Response.json(report, { status: 206 }),
    () => new Response(raw),
    () => Response.json(report, { headers: { "content-encoding": "gzip" } }),
    () =>
      Object.defineProperty(Response.json(report), "redirected", {
        value: true,
      }),
    () => {
      throw Error("private provider error")
    },
  ])
    expect(
      await read(async (url) =>
        url.includes(pool) ? Response.json(report) : fail(),
      ),
    ).toBeUndefined()
  const controller = new AbortController()
  const collect = projectUsage(pool, {
    ...config,
    send: async () => {
      controller.abort()
      return Response.json(report)
    },
  })
  expect(await collect(controller.signal, params)).toBeUndefined()
})

test("a clock rollback between project reads invalidates the pair", async () => {
  spyOn(Date, "now")
    .mockReturnValueOnce(now)
    .mockReturnValueOnce(now + 2000)
    .mockReturnValue(now + 1000)
  const result = await read(async (url) =>
    Response.json({
      ...report,
      lastUpdate: new Date(url.includes(pool) ? now : now + 2000).toISOString(),
    }),
  )
  expect(result).toBeUndefined()
})

test("oldest provider deadline counts network time, clock rollback and the UTC month boundary", async () => {
  const wall = spyOn(Date, "now").mockReturnValue(now)
  const clock = spyOn(performance, "now").mockReturnValue(100)
  const result = await read(async (url) => {
    clock.mockReturnValue(110)
    return Response.json(
      url.includes(pool)
        ? report
        : { ...report, lastUpdate: new Date(now - 59000).toISOString() },
    )
  })
  expect(result?.until).toBe(1100)
  clock.mockReturnValue(1100)
  expect(result?.fresh()).toBeFalse()
  clock.mockReturnValue(110)
  expect(result?.fresh()).toBeFalse()
  const rollback = await read(config.send)
  wall.mockReturnValue(now - 1)
  expect(rollback?.fresh()).toBeFalse()
  const end = Date.UTC(2027, 0, 1)
  wall.mockReturnValue(end - 10)
  const month = await read(async () =>
    Response.json({ ...report, lastUpdate: new Date(end - 10).toISOString() }),
  )
  expect(month?.until).toBe(120)
  wall.mockReturnValue(end)
  expect(month?.fresh()).toBeFalse()
})
