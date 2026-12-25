import { afterEach, expect, spyOn, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import * as docker from "./docker"
import * as maintenance from "./maintenance"
import { sha256 } from "./passwords"
import { createServer } from "./server"
import { resolveQuota, saveTeamConfig, weeklyWindowStart } from "./team"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
})

function setup() {
  const db = openDatabase(":memory:")
  cleanup.push(() => db.close())
  const server = createServer(db, {} as never, "127.0.0.1", {} as never, {
    port: 0,
  })
  cleanup.push(() => server.stop(true))
  const cores = spyOn(docker, "hostCpuCores").mockResolvedValue(16)
  cleanup.push(() => cores.mockRestore())
  const snapshot = spyOn(maintenance, "backgroundInventory").mockResolvedValue(
    (id) => (id === "owner" ? "running" : undefined),
  )
  cleanup.push(() => snapshot.mockRestore())
  function add(id: string, disabled = false) {
    db.createUser({
      id,
      email: `${id}@mail.test`,
      role: id === "owner" ? "admin" : "user",
      passwordHash: "private-hash",
      createdAt: 1,
      mustChangePassword: false,
      disabled,
    })
  }
  add("owner")
  for (const id of ["owner", "other"]) {
    db.createSession({
      id,
      userId: "owner",
      tokenHash: sha256(id),
      expiresAt: Date.now() + 60_000,
    })
  }
  const report = (path: string, token = "owner") =>
    server.fetch(
      new Request(new URL(`/api/admin/${path}`, server.url), {
        headers: { cookie: `ob_session=${token}` },
      }),
    )
  function record(userId: string, createdAt: number, totalTokens: number) {
    db.recordUsage({
      userId,
      createdAt,
      kind: "chat",
      promptTokens: totalTokens,
      completionTokens: 0,
      totalTokens,
    })
  }
  return { db, server, cores, snapshot, report, add, record }
}

test("Team quotas use one weekly projection with no provider data or per-user reads", async () => {
  const { db, add, record, report } = setup()
  add("z", true)
  add("a")
  add("b")
  saveTeamConfig(db, {
    mode: "team",
    quotaDefaultTokens: 150,
    quotaBehavior: "warn",
  })
  db.setUserQuota("a", 0)
  db.setUserQuota("b", null)
  db.setUserQuota("z", 17)
  db.ensureDesktop({
    userId: "a",
    opencodePassword: "private-password",
    llmToken: "private-token",
    vikingKey: "private-key",
    lastActiveAt: 1,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
  })
  db.updateDesktopLimits("a", { memoryMb: 768, diskGb: 0, cpuCores: 1.5 })
  const now = Date.now()
  const monday = weeklyWindowStart(now)
  record("a", monday - 1, 1000)
  record("a", monday, 7)
  record("a", monday + 1, 13)
  record("z", monday, 17)
  const expected = db.listUsers().map(({ id, email }) => {
    const { used, limitTokens } = resolveQuota(db, id, now)
    const d = db.desktop(id)
    return {
      userId: id,
      email,
      weeklyTokens: db.getUserQuota(id)?.weeklyTokens ?? null,
      used,
      limitTokens,
      memoryMb: d?.memoryMb ?? null,
      diskGb: d?.diskGb ?? null,
      cpuCores: d?.cpuCores ?? null,
    }
  })
  const probes = [
    "listUsers",
    "desktop",
    "getUserQuota",
    "usageSumSince",
  ] as const
  const individual = probes.map((name) => spyOn(db, name))
  const settings = spyOn(db, "getSetting")
  const response = await report("team/quotas")
  expect(await response.json()).toEqual({
    default: 150,
    behavior: "warn",
    hostCores: 16,
    users: expected,
  })
  for (const query of individual) expect(query).not.toHaveBeenCalled()
  expect(
    settings.mock.calls.filter(([key]) => key === "team_config"),
  ).toHaveLength(1)
  expect(response.headers.get("cache-control")).toBe("no-store")
})

test("Team quotas use the current default after the host probe, including a failed probe", async () => {
  const { db, cores, report } = setup()
  saveTeamConfig(db, { quotaDefaultTokens: 600 })
  cores.mockImplementationOnce(async () => {
    saveTeamConfig(db, { quotaDefaultTokens: 0 })
    throw Error("host offline")
  })
  expect(await (await report("team/quotas")).json()).toMatchObject({
    default: 0,
    hostCores: null,
    users: [{ used: 0, limitTokens: null }],
  })
})

test("filtered usage only reads matching accounts and preserves orphan labels", async () => {
  const { db, report, add, record } = setup()
  add("a")
  add("b")
  record("a", Date.now(), 11)
  record("b", Date.now(), 9)
  record("orphan", Date.now(), 5)
  const users = spyOn(db, "listUsers")
  for (const [id, amount, email] of [
    ["a", 11, "a@mail.test"],
    ["orphan", 5, "orphan"],
  ] as const) {
    const result = await report(`usage?userId=${id}&days=7`)
    const body = await result.json()
    expect(body.totals.totalTokens).toBe(amount)
    expect(body.daily).toHaveLength(7)
    expect(body.daily.at(-1).users).toMatchObject([{ userId: id, email }])
  }
  expect(users).not.toHaveBeenCalled()
})

test("the user list needs one Docker inventory across the whole instance", async () => {
  const { add, report, snapshot } = setup()
  for (let i = 0; i < 25; i++) add(`member-${i}`)
  const result = await report("users")
  const body = await result.json()
  expect(snapshot).toHaveBeenCalledTimes(1)
  expect(body.users).toHaveLength(26)
  expect(body.users.at(-1)).toMatchObject({ id: "owner", desktop: "running" })
  expect(body.users[0].desktop).toBe("sleeping")
  expect(result.headers.get("cache-control")).toBe("no-store")
})

test("fallback probes are bounded even when Docker inventory is unavailable", async () => {
  const { add, report, snapshot } = setup()
  snapshot.mockRejectedValueOnce(Error("unavailable"))
  for (let i = 0; i < 26; i++) add(`member-${i}`)
  let active = 0
  let peak = 0
  const phase = spyOn(docker, "desktopPhase").mockImplementation(async (id) => {
    peak = Math.max(peak, ++active)
    await Bun.sleep(1)
    --active
    return id === "owner" ? "starting" : "running"
  })
  cleanup.push(() => phase.mockRestore())
  const body = await (await report("users")).json()
  expect(body.users).toHaveLength(27)
  expect(body.users.at(-1).desktop).toBe("starting")
  expect(peak).toBeLessThanOrEqual(8)
})

for (const change of [
  "logout",
  "disable",
  "password reset",
  "demote",
] as const) {
  test(`withhold Team quotas after ${change} during the host probe`, async () => {
    const { db, cores, report } = setup()
    cores.mockImplementationOnce(async () => {
      if (change === "logout") db.deleteSession("owner")
      if (change === "disable") db.setDisabled("owner", true)
      if (change === "password reset") db.forcePasswordReset("owner")
      if (change === "demote") db.setRole("owner", "user")
      return 9
    })
    const response = await report("team/quotas")
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: "admin only" })
    if (change === "logout")
      expect((await report("team/quotas", "other")).status).toBe(200)
  })
}
test("the accounts report rechecks access when the inventory arrives", async () => {
  const { db, snapshot, report } = setup()
  snapshot.mockImplementationOnce(async () => {
    db.deleteSession("owner")
    return () => "running"
  })
  expect((await report("users")).status).toBe(403)
})

for (const change of ["logout", "failed probe", "low CPU", "deleted target"]) {
  test(`no quota change after caller or target disappears during host probe (${change})`, async () => {
    const { db, server, cores, add } = setup()
    add("member")
    cores.mockImplementationOnce(async () => {
      if (change === "deleted target") db.deleteUser("member")
      else db.deleteSession("owner")
      if (change === "failed probe") throw Error("internal detail")
      return change === "low CPU" ? 1 : 16
    })
    using tune = spyOn(docker, "applyDesktopCpuLimit").mockResolvedValue(true)
    const result = await server.fetch(
      new Request(new URL("/api/admin/team/quota", server.url), {
        method: "PUT",
        headers: {
          origin: server.url.origin,
          cookie: "ob_session=owner",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          userId: "member",
          weeklyTokens: 77,
          cpuCores: 2,
        }),
      }),
    )
    expect(cores).toHaveBeenCalledTimes(1)
    expect(result.status).toBe(change === "deleted target" ? 404 : 403)
    expect(db.getUserQuota("member")).toBeNull()
    expect(tune).not.toHaveBeenCalled()
  })
}

for (const state of ["unavailable", "restarting"]) {
  test(`a revoked login stops fallback inspections before the next batch (${state})`, async () => {
    const { db, report, snapshot, add } = setup()
    for (let i = 0; i < 20; i++) add(`test-${i}`)
    if (state === "unavailable") snapshot.mockRejectedValueOnce(Error(state))
    else snapshot.mockResolvedValueOnce(() => state)
    using phase = spyOn(docker, "desktopPhase").mockImplementation(async () => {
      db.deleteSession("owner")
      return "sleeping"
    })
    const result = await report("users")
    expect(result.status).toBe(403)
    expect(phase.mock.calls.length).toBeLessThanOrEqual(8)
  })
}
