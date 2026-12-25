import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { askLine } from "../agent-questions"
import * as browsers from "../website-browser"
import {
  discoverWebsite,
  rediscover,
  type Verified,
} from "../website-discovery"
import { websiteName, websiteRoute, websiteRouteCurrent } from "./index"
import * as releases from "./releases"

const original = process.env.OPEN_BOT_PRIVATE_LOGIN
const originalSites = process.env.OPEN_BOT_PRIVATE_LOGIN_SITES

beforeEach(() => {
  process.env.OPEN_BOT_PRIVATE_LOGIN = "1"
})
afterEach(() => {
  mock.restore()
  if (original !== undefined) process.env.OPEN_BOT_PRIVATE_LOGIN = original
  else delete process.env.OPEN_BOT_PRIVATE_LOGIN
  if (originalSites !== undefined)
    process.env.OPEN_BOT_PRIVATE_LOGIN_SITES = originalSites
  else delete process.env.OPEN_BOT_PRIVATE_LOGIN_SITES
})

const shop = "https://shop.example.org"
const facebook = "https://www.facebook.com"
const us = "https://www.amazon.com"
const ca = "https://www.amazon.ca"
function setup() {
  const owner = crypto.randomUUID()
  const close = mock(() => {})
  const run = mock(
    async (
      _cmd: Record<string, unknown>,
    ): Promise<browsers.WebsiteView> => ({}),
  )
  const chrome = { run, close }
  const launch = spyOn(browsers, "startWebsiteBrowser").mockReturnValue(chrome)
  const publish = mock((_verified: Verified) =>
    Response.json({ waiting: true, question: "q1" }),
  )
  const file = async (
    origin: string,
    mode = "auto",
    path = "/",
    extra: Record<string, unknown> = {},
    turn = "turn",
    thread = "thread",
  ) => {
    const body =
      mode === "auto" || mode === "discover"
        ? { origin, path, mode, ...extra }
        : { mode, ...extra }
    const res = await discoverWebsite(
      owner,
      thread,
      turn,
      { origin, path },
      body,
      () => 0,
      async () => true,
      publish,
    )
    return (await res.json()) as Record<string, unknown>
  }
  return { close, run, chrome, launch, publish, file }
}

test("pending, restricted and alias routes never launch Chrome or use generic discovery", async () => {
  const { file, launch, publish } = setup()
  process.env.OPEN_BOT_PRIVATE_LOGIN_SITES =
    "facebook-personal-v1,amazon-ca-v1,amazon-us-v1"
  for (const [origin, path, reason] of [
    [facebook, "/", "route_pending_verification"],
    [facebook, "/other", "unsupported_route"],
    [us, "/ap/signin", "route_pending_verification"],
    [ca, "/", "route_pending_verification"],
    ["https://business.facebook.com", "/", "service_isolation_required"],
    ["https://myaccount.google.com", "/", "google_sign_in_unavailable"],
    [
      "https://accounts.google.com",
      "/o/oauth2/v2/auth",
      "google_oauth_requires_external",
    ],
    ["https://m.facebook.com", "/", "unsupported_route"],
    ["https://amazon.ca", "/", "unsupported_route"],
    ["https://mail.google.com", "/", "unsupported_route"],
  ]) {
    for (const mode of ["auto", "discover", "request", "select"])
      expect(await file(origin, mode, path)).toEqual({
        waiting: false,
        state: "blocked",
        reason,
      })
    expect(websiteRouteCurrent(origin)).toBe(false)
  }
  expect(websiteName("https://www.facebook.com.example.org")).toBe(
    "www.facebook.com.example.org",
  )
  expect(websiteName(us)).toBe("Amazon US")
  expect(websiteName(ca)).toBe("Amazon Canada")
  expect(launch).not.toHaveBeenCalled()
  expect(publish).not.toHaveBeenCalled()
})

test("built-in origin selects one approved route and returns only a waiting receipt", async () => {
  const { file, run, publish, chrome } = setup()
  const gate = spyOn(releases, "liveRoute").mockReturnValue(true)
  for (const [origin, path, version, phase] of [
    [facebook, "/login/", "facebook-personal-v1", "credentials"],
    [us, "/ap/signin", "amazon-us-v1", "username"],
    [ca, "/ap/signin", "amazon-ca-v1", "username"],
  ] as const) {
    const first = { phase, recipient: origin }
    run.mockResolvedValue(first)
    expect(await file(origin, "discover")).toEqual({
      waiting: true,
      question: "q1",
    })
    expect(run.mock.calls.at(-2)?.[0]).toMatchObject({
      action: "discover",
      origin,
      path,
      builtin: { origin, path },
    })
    expect(run.mock.calls.at(-1)?.[0]).toEqual({ action: "verify" })
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      privateLogin: true,
      loginPath: path,
      fields: phase,
      routeVersion: version,
      recipient: origin,
      route: [],
    })
    expect(websiteRouteCurrent(origin, version)).toBe(true)
    expect(websiteRouteCurrent(origin, "other")).toBe(false)
    expect(
      await rediscover(
        { origin, path },
        [],
        chrome,
        origin,
        () => true,
        version,
      ),
    ).toEqual(first)
    expect(await file(origin)).toMatchObject({ reason: "already_requested" })
  }
  gate.mockReturnValue(false)
  const before = run.mock.calls.length
  expect(
    await rediscover(
      { origin: us, path: "/ap/signin" },
      [],
      chrome,
      us,
      () => true,
      "amazon-us-v1",
    ),
  ).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(before)
  expect(websiteRouteCurrent(us, "amazon-us-v1")).toBe(false)
})

test("untrusted paths, fields, alternate providers and changed recipes stop before publication", async () => {
  const { file, launch, run, close, publish } = setup()
  const gate = spyOn(releases, "liveRoute").mockReturnValue(true)
  expect(await file(us, "auto", "/alt")).toMatchObject({
    reason: "unsupported_route",
  })
  expect(await file(us, "auto", "/", { builtin: {} })).toMatchObject({
    reason: "invalid",
  })
  expect(await file(us, "request", "/", { mapping: {} })).toMatchObject({
    reason: "stale",
  })
  expect(await file(us, "select", "/", { handle: "h1" })).toMatchObject({
    reason: "stale",
  })
  expect(launch).not.toHaveBeenCalled()
  run.mockResolvedValueOnce({ phase: "credentials", recipient: us })
  expect(await file(us)).toMatchObject({ reason: "unsupported_route" })
  run.mockResolvedValueOnce({ phase: "username", recipient: ca })
  expect(await file(us)).toMatchObject({ reason: "unsupported_route" })
  run.mockResolvedValueOnce({
    recipient: facebook,
    entries: [{ label: "sign_in", handle: "h1" }],
  })
  expect(await file(facebook)).toMatchObject({ reason: "ambiguous" })
  run
    .mockResolvedValueOnce({ recipient: us, phase: "username" })
    .mockImplementationOnce(async () => {
      gate.mockReturnValue(false)
      return { recipient: us, phase: "username" }
    })
  expect(await file(us)).toMatchObject({ reason: "stale" })
  expect(close).toHaveBeenCalledTimes(4)
  expect(publish).not.toHaveBeenCalled()
})

test("generic private flow follows a unique same-origin entry and refuses ambiguous retries", async () => {
  const { file, run, publish, chrome } = setup()
  const first = { phase: "credentials" as const, recipient: shop }
  const sign = { label: "sign_in" as const, handle: "a" }
  const other = { label: "facebook" as const, handle: "b" }
  for (const entries of [[other], [sign, other]]) {
    run.mockResolvedValueOnce({ recipient: shop, entries })
    expect(await file(shop, "discover")).toEqual({
      state: "blocked",
      reason: "ambiguous",
      waiting: false,
    })
  }
  run
    .mockResolvedValueOnce({ recipient: shop, entries: [sign] })
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(first)
  expect(await file(shop)).toEqual({ waiting: true, question: "q1" })
  expect(publish.mock.calls[0][0]).toMatchObject({
    route: ["sign_in"],
    recipient: shop,
  })
  run.mockResolvedValueOnce({ recipient: shop, entries: [sign, other] })
  expect(
    await rediscover(
      { origin: shop, path: "/" },
      ["sign_in"],
      chrome,
      shop,
      () => true,
    ),
  ).toBeUndefined()
  expect(run.mock.calls.at(-1)?.[0].action).toBe("discover")
})

test("manual-only publication requires independent proof for the same destination", async () => {
  const { file, run, publish } = setup()
  const candidate = {
    phase: "code" as const,
    recipient: shop,
    manualSafe: true,
  }
  for (const change of [
    { manualSafe: false },
    { recipient: facebook },
    { external: true },
    { refused: true },
    { unavailable: true },
    { ambiguous: true },
    { reason: "locked" as const },
    { phase: "username" as const },
  ]) {
    run.mockResolvedValueOnce({ ...candidate, ...change })
    expect(await file(shop)).toMatchObject({ state: "blocked" })
  }
  run
    .mockResolvedValueOnce(candidate)
    .mockResolvedValueOnce({ ...candidate, phase: "password" })
  expect(await file(shop)).toMatchObject({ reason: "stale" })
  expect(publish).not.toHaveBeenCalled()
  run.mockResolvedValue(candidate)
  expect(await file(shop)).toEqual({ waiting: true, question: "q1" })
  expect(publish.mock.calls[0][0]).toMatchObject({
    manualOnly: true,
    privateLogin: true,
    recipient: shop,
  })
  expect(publish.mock.calls[0][0].fields).toBeUndefined()
})

test("one in-flight request per recipient, with no new attempt budget in a repeated turn", async () => {
  const { file, run, publish, launch } = setup()
  const first = { phase: "username" as const, recipient: shop }
  const flight = Promise.withResolvers<browsers.WebsiteView>()
  run.mockImplementationOnce(() => flight.promise).mockResolvedValue(first)
  const active = file(shop)
  expect(await file(shop, "auto", "/", {}, "other", "another")).toMatchObject({
    reason: "occupied",
  })
  flight.resolve(first)
  expect(await active).toMatchObject({ waiting: true })
  expect(await file(shop)).toMatchObject({ reason: "already_requested" })
  expect(publish).toHaveBeenCalledTimes(1)
  expect(launch).toHaveBeenCalledTimes(1)
  expect(await file(shop, "auto", "/", {}, "new turn")).toMatchObject({
    waiting: true,
  })
})

test("private instructions ask for one service origin, never an agent-selected field", () => {
  const line = askLine("ses_abc", true)
  expect(line).toContain(
    "ob-chrome --session ses_abc login HTTPS_LOGIN_URL once",
  )
  expect(line).toContain("Never guess")
  expect(line).not.toMatch(/choice_required|form_ready|Find the login page/)
  expect(websiteRoute(shop, "/wp-login.php")).toEqual({ kind: "generic" })
})

test("only an active administrator can read bounded aggregate login counts", async () => {
  const { handleAdmin } = await import("../admin")
  const { countLogin } = await import("./metrics")
  const url = new URL("https://dashboard.example.org/api/admin/website-login")
  const read = (admin: boolean, current = true, bearer = false) =>
    handleAdmin(
      new Request(
        url,
        bearer ? { headers: { authorization: "Bearer desktop" } } : {},
      ),
      url,
      {} as import("@open-bot/db").Db,
      { role: admin ? "admin" : "user" } as import("@open-bot/db").User,
      undefined,
      undefined,
      url.origin,
      () => current,
    )
  countLogin("amazon-us-v1", "manualStarted")
  countLogin("amazon-us-v1", "manualCompleted")
  countLogin("https://private.example.org/login?secret=example", "changed")
  expect((await read(false)).status).toBe(403)
  expect((await read(true, false)).status).toBe(403)
  expect((await read(true, true, true)).status).toBe(403)
  const response = await read(true)
  expect(response.headers.get("cache-control")).toBe("no-store")
  const report = await response.json()
  expect(JSON.stringify(report)).not.toContain("example")
  expect(report.totals).toContainEqual(
    expect.objectContaining({
      version: "amazon-us-v1",
      manualStarted: 1,
      manualCompleted: 1,
    }),
  )
  expect(report.totals).toContainEqual(
    expect.objectContaining({ version: "generic" }),
  )
  delete process.env.OPEN_BOT_PRIVATE_LOGIN
  expect((await read(true)).status).toBe(404)
})
