import { afterEach, expect, test } from "bun:test"
import { EventHub } from "../events"
import { createServer } from "../server"
import { account } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { type ScalingAdmin, scalingAdmin } from "./scaling-admin"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

function setup(enabled = true) {
  const f = fixture()
  const { db } = f
  const login = account(db, "operator")
  account(db, "regular")
  db.setRole("operator", "admin")
  let paused = false
  const pilot: ScalingAdmin = {
    db,
    view: () => ({
      paused,
      busy: false,
      result: "none",
      phase: "empty",
      reading: null,
    }),
    pause() {
      paused = true
    },
  }
  const hub = new EventHub(async () => null)
  const server = createServer(db, {} as never, "127.0.0.1", hub, {
    port: 0,
    scalingPilot: enabled ? pilot : undefined,
  })
  cleanup.push(async () => {
    await server.stop(true)
    f.close()
  })
  const origin = `http://127.0.0.1:${server.port}`
  const url = `${origin}/api/admin/scaling`
  const headers = {
    origin,
    cookie: "ob_session=operator",
    "x-open-bot-scaling": "pause",
  }
  const get = (cookie = headers.cookie) => fetch(url, { headers: { cookie } })
  const pause = (options: RequestInit = {}) =>
    fetch(`${url}/pause`, { method: "POST", headers, ...options })
  return { db, hub, pilot, get, pause, headers, url, origin, login, server }
}

test("scaling requires the same pilot DB and a loopback server, and is absent by default", async () => {
  const f = setup(false)
  expect((await f.get()).status).toBe(404)
  expect((await f.pause()).status).toBe(404)
  const other = setup()
  for (const [hostname, pilot] of [
    ["0.0.0.0", f.pilot],
    ["127.0.0.1", other.pilot],
  ] as const)
    expect(() =>
      createServer(f.db, {} as never, hostname, f.hub, {
        port: 0,
        scalingPilot: pilot,
      }),
    ).toThrow("loopback")
})

test("only the live admin session can read or pause, with no cross-origin or body inputs", async () => {
  const { get, pause, headers, db, pilot, origin } = setup()
  const result = await get()
  expect(result.headers.get("cache-control")).toBe("no-store")
  expect(await result.json()).toEqual(pilot.view())
  const me = (token: string) =>
    fetch(`${origin}/api/me`, {
      headers: { cookie: `ob_session=${token}` },
    }).then((r) => r.json())
  expect(await me("operator")).toMatchObject({ scalingPilot: true })
  expect(await me("regular")).not.toHaveProperty("scalingPilot")
  expect((await get("ob_session=regular")).status).toBe(403)
  expect((await get("")).status).toBe(403)
  for (const init of [
    { headers: { ...headers, cookie: "ob_session=regular" } },
    { headers: { ...headers, authorization: "Bearer ignored" } },
    { headers: { ...headers, origin: "https://other.test" } },
    { headers: { ...headers, "sec-fetch-site": "cross-site" } },
    { headers: { ...headers, "x-open-bot-scaling": "resume" } },
    { headers: { ...headers, "x-open-bot-desktop-handle": "desktop" } },
    { body: "{}" },
  ])
    expect((await pause(init)).status).toBe(403)
  expect(pilot.view().paused).toBeFalse()
  expect(await (await pause()).json()).toMatchObject({ paused: true })
  db.setDisabled("operator", true)
  expect((await get()).status).toBe(403)
  db.setDisabled("operator", false)
  db.forcePasswordReset("operator")
  expect((await get()).status).toBe(403)
})

test("recheck the administrator after reading a delayed empty body", async () => {
  const f = setup()
  const url = new URL(`${f.url}/pause`)
  let finish = () => {}
  const body = new ReadableStream({
    start(controller) {
      finish = () => controller.close()
    },
  })
  const req = new Request(url, {
    method: "POST",
    body,
    headers: { ...f.headers, host: url.host },
  })
  const response = scalingAdmin(
    f.pilot,
    req,
    url,
    f.login.sessionTokenHash,
    Number(url.port),
  )
  f.db.setRole("operator", "user")
  finish()
  expect((await response).status).toBe(403)
  expect(f.pilot.view().paused).toBeFalse()
})
