import { expect, spyOn } from "bun:test"
import { join } from "node:path"
import type {
  WorkerOverview,
  WorkerStatus,
} from "../../../../packages/plugin-kit/src/worker-pilot"
import * as wake from "../desktop-wake"
import * as docker from "../docker"
import { sha256 } from "../passwords"
import {
  pluginDbRoot,
  setPluginDbRootForTests,
  stopPluginDatabases,
} from "../plugin-db"
import * as hooks from "../plugin-hooks"
import * as pages from "../plugin-pages"
import { createServer } from "../server"
import { assignedOrderPilot } from "./assigned-orders"
import { assignedRoomPilot } from "./assigned-rooms"
import { workerAudit } from "./audit"
import { fixture, input, required, setup, user } from "./fixtures.test-support"

export const origin = "https://pilot.example.test"
export const management = "/api/worker-pilot"
export const path = "/worker-hooks/v1/alice/order-intake/orders"
const tokenValue = crypto.randomUUID()
const otherToken = crypto.randomUUID()
export const otherCookie = `ob_session=${otherToken}`
export const cookie = `ob_session=${tokenValue}`
export const headers = {
  host: "pilot.example.test",
  "x-forwarded-proto": "https",
}
export const ref = (s: WorkerStatus) => ({
  plugin: s.plugin,
  revision: s.revision,
})

export function harness(
  enabled = true,
  options: Parameters<typeof setup>[1] & {
    assigned?: true
    assignedRooms?: true
    objects?: true
    sockets?: true
  } = {},
) {
  const { db, service, close, dir, instance } = setup(undefined, options)
  const account = options.account ?? user
  const audit = workerAudit()
  const assignedOrders = options.assigned
    ? assignedOrderPilot(db, service, account)
    : undefined
  const assignedRooms = options.assignedRooms
    ? assignedRoomPilot(db, service, account)
    : undefined
  const previous = pluginDbRoot()
  setPluginDbRootForTests(join(dir, "plugin-db"))
  const lifecycle = spyOn(hooks, "dispatchPluginLifecycle").mockResolvedValue(
    undefined,
  )
  const spies = [
    lifecycle,
    spyOn(wake, "wakeDesktop").mockRejectedValue(Error("unexpected wake")),
    spyOn(pages, "ensurePluginPageServer").mockRejectedValue(
      Error("unexpected spawn"),
    ),
    spyOn(pages, "launchPluginPageServer").mockRejectedValue(
      Error("unexpected launch"),
    ),
    spyOn(db, "touchDesktop"),
    spyOn(docker, "startDesktop").mockRejectedValue(
      Error("unexpected desktop"),
    ),
    spyOn(docker, "opencodeExec").mockRejectedValue(Error("unexpected exec")),
    spyOn(pages, "wakeDesktopForPage").mockRejectedValue(
      Error("unexpected page"),
    ),
  ]
  if (!options.reopen && !options.snapshot)
    db.createUser({
      ...required(db.userById(account)),
      id: "bob",
      email: "bob@invalid",
    })
  if (!options.reopen)
    for (const [actor, token] of [
      [account, "owner"],
      ["bob", "other"],
    ]) {
      if (options.snapshot) db.deleteSession(token)
      db.createSession({
        id: token,
        userId: actor,
        tokenHash: sha256(token === "owner" ? tokenValue : otherToken),
        expiresAt: Date.now() + 600000,
      })
    }
  const hub = new Proxy({}, { get: () => () => {} })
  const server = createServer(db, {} as never, "127.0.0.1", hub as never, {
    port: 0,
    workerPilot: enabled
      ? {
          audit,
          assignedOrders,
          assignedRooms,
          objects: options.objects,
          sockets: options.sockets,
          owner: account,
          origin,
          proxyIp: "127.0.0.1",
          service,
        }
      : undefined,
  })
  const base = `http://127.0.0.1:${server.port}`
  async function request(route: string, init: RequestInit = {}) {
    const res = await fetch(base + route, {
      ...init,
      headers: { ...headers, "x-original-uri": route, ...init.headers },
      redirect: "manual",
    })
    expect(res.headers.get("cache-control")).toBe("no-store")
    return res
  }
  const post = (action: unknown, extra: Record<string, string> = {}) =>
    request(management, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json", ...extra },
      body: JSON.stringify({ confirmed: true, action }),
    })
  async function run(action: unknown) {
    const res = await post(action)
    const value = await res.json()
    expect(res.status).toBe(200)
    return value
  }
  async function state(): Promise<WorkerOverview> {
    const res = await request(management, { headers: { cookie } })
    expect(res.status).toBe(200)
    return res.json()
  }
  async function activate() {
    for (const kind of ["intake", "ledger"])
      fixture(db, kind, undefined, account).stage()
    const info = await state()
    expect(info.staged.length).toBe(2)
    for (const candidate of info.staged) {
      const operationId = crypto.randomUUID()
      expect(
        (await run({ op: "activate", candidate, operationId })).state,
      ).toBe("running")
      let status = "running"
      for (let i = 0; i < 30 && status === "running"; i++) {
        status = (await run({ op: "progress", operationId })).state
        if (status === "running") await Bun.sleep(5)
      }
      expect(status).toBe("completed")
    }
    return intake()
  }
  const intake = async () =>
    required((await state()).installed.find((s) => s.route))
  const send = (
    secret: string,
    order: unknown = input,
    route = path.replace("/alice/", `/${account}/`),
    extra: Record<string, string> = {},
  ) =>
    request(route, {
      method: "POST",
      body: JSON.stringify(order),
      headers: {
        "content-type": "application/json",
        "x-open-bot-worker-secret": secret,
        "x-open-bot-event-id": "event-1",
        ...extra,
      },
    })
  async function logout(session: string) {
    expect(lifecycle).not.toHaveBeenCalled()
    const res = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: session, origin: base },
      redirect: "manual",
    })
    expect(res.status).toBe(200)
    // Logout itself dispatches one event. No room open or close may add one.
    expect(lifecycle).toHaveBeenCalledTimes(1)
    expect(lifecycle).toHaveBeenCalledWith(db, account, "user.logout")
    lifecycle.mockClear()
  }
  function wakeCounts() {
    return Object.fromEntries(
      [
        "lifecycle",
        "wake",
        "ensurePage",
        "spawn",
        "touch",
        "start",
        "exec",
        "pageWake",
      ].map((key, i) => [key, spies[i].mock.calls.length]),
    )
  }
  async function cleanup(keep = false) {
    server.stop(true)
    await assignedOrders?.shutdown()
    await assignedRooms?.shutdown()
    stopPluginDatabases()
    setPluginDbRootForTests(previous)
    const calls = spies.map((s) => s.mock.calls.length)
    for (const spy of spies) spy.mockRestore()
    await close(keep)
    expect(calls).toEqual(spies.map(() => 0))
  }
  return {
    hub: hub as never,
    stopSetup: () => server.stop(true),
    assignedOrders,
    assignedRooms,
    audit,
    instance,
    dir,
    wakeCounts,
    logout,
    request,
    post,
    run,
    state,
    intake,
    activate,
    send,
    db,
    cleanup,
    service,
    port: server.port,
  }
}
