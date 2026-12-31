import { afterEach, beforeAll, expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import { join } from "node:path"
import {
  prepareSave,
  prepareSend,
  prepareLink,
  unlock,
} from "../../../web/src/password-manager/vault"
import { PasswordRequests } from "./requests"
import { encode, rsa, unpack, type Ticket } from "./protocol"

const origin = "https://login.example.test",
  dashboard = "https://dashboard.test",
  sessionId = "ses_fixture"
const master = "only a synthetic master password"
const entry = {
  origin,
  username: "test@example.test",
  password: "synthetic-item-one",
}
const other = { origin, username: "test2", password: "synthetic-item-two" }
const saved = await prepareSave("owner", [entry, other], null, master)
let keys: CryptoKeyPair, recipient: string
beforeAll(async () => {
  keys = await crypto.subtle.generateKey(
    { ...rsa, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) },
    false,
    ["encrypt", "decrypt"],
  )
  recipient = encode(await crypto.subtle.exportKey("spki", keys.publicKey))
}, 15000)

const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})
function setup(ttl = 16000, pairTtl = 4000) {
  const db = openDatabase(":memory:")
  const service = new PasswordRequests(ttl, pairTtl)
  const webHeaders = {
    origin: dashboard,
    "sec-fetch-site": "same-origin",
    "x-open-bot-passwords": "1",
    "content-type": "application/json",
  }
  const data = { origin, recipient, sessionId }
  const state = { agent: true, user: true, valid: true, owner: "owner" }
  const events: string[] = []
  function route(req: Request, action: string, agent = false) {
    return service.handle(req, action, {
      owner: state.owner,
      role: agent ? "desktop" : "dashboard",
      db,
      origin: dashboard,
      active: () => (agent ? state.agent : state.user),
      ordinary: async () => state.valid,
      changed: (id) => events.push(id),
    })
  }
  function call(
    action: string,
    value?: unknown,
    agent = false,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ) {
    return route(
      new Request(dashboard + "/api/passwords/" + action, {
        method: value === undefined ? "GET" : "POST",
        headers:
          headers ??
          (agent ? { "content-type": "application/json" } : webHeaders),
        body: value === undefined ? undefined : JSON.stringify(value),
        signal,
      }),
      action,
      agent,
    )
  }
  const start = (signal?: AbortSignal) => call("request", data, true, signal)
  const pending = async () =>
    (await (await call("pending")).json()).ticket as Ticket | null
  const ticket = async () => {
    for (let i = 0; i < 180; i++) {
      const found = await pending()
      if (found) return found
      await Bun.sleep(25)
    }
    throw new Error("No request")
  }
  db.setSetting("password_vault_v1:owner", JSON.stringify(saved.vault.record))
  cleanup.push(() => {
    service.clear()
    db.close()
  })
  return {
    service,
    db,
    state,
    events,
    route,
    data,
    call,
    start,
    pending,
    ticket,
    webHeaders,
  }
}

test("only the waiting CLI obtains the selected pair, one approval wins and the wire stays encrypted", async () => {
  const t = setup()
  const waiting = t.start()
  const request = await t.ticket()
  expect((await t.start()).status).toBe(409)
  const release = await prepareSend(saved.vault, request, entry)
  const results = await Promise.all([
    t.call("send", release),
    t.call("send", release),
  ])
  expect(results.filter((r) => r.ok)).toHaveLength(1)
  const res = await waiting
  expect(res.headers.get("cache-control")).toBe("no-store")
  const payload = await res.json()
  const wire = JSON.stringify([
    request,
    payload,
    release,
    t.events,
    saved.payload,
  ])
  for (const secret of [
    entry.username,
    entry.password,
    other.password,
    master,
    saved.vault.privatePart,
  ])
    expect(wire).not.toContain(secret)
  expect(await unpack(keys.privateKey, request, payload)).toEqual({
    username: entry.username,
    password: entry.password,
  })
  await expect(
    unpack(keys.privateKey, { ...request, id: "stale" }, payload),
  ).rejects.toThrow()
  expect(await t.pending()).toBeNull()
  expect((await t.call("send", release)).ok).toBe(false)
  expect(await (await t.call("pending", undefined, true)).text()).not.toContain(
    entry.username,
  )
})

test("master unlock authenticates owner and revision, signed writes reject stale and forged updates", async () => {
  const t = setup()
  const prior = saved.vault
  await expect(
    unlock("owner", "wrong wrong wrong", prior.record),
  ).rejects.toThrow()
  await expect(unlock("other", master, prior.record)).rejects.toThrow()
  await expect(
    unlock("owner", master, { ...prior.record, revision: crypto.randomUUID() }),
  ).rejects.toThrow()
  const unlocked = await unlock("owner", master, prior.record)
  const waiting = t.start()
  const ticket = await t.ticket()
  const old = await prepareSend(unlocked, ticket, entry)
  const rotated = await prepareSave(
    "owner",
    [other],
    unlocked,
    "test rotation 1234",
  )
  expect(
    (await t.call("vault", { ...rotated.payload, proof: saved.payload.proof }))
      .status,
  ).toBe(403)
  expect((await t.call("vault", rotated.payload)).ok).toBe(true)
  expect((await t.call("vault", rotated.payload)).status).toBe(409)
  expect((await t.call("send", old)).status).toBe(409)
  const forged = { ...prior, record: rotated.vault.record }
  expect(
    (await t.call("send", await prepareSend(forged, ticket, entry))).status,
  ).toBe(403)
  await expect(unlock("owner", master, rotated.vault.record)).rejects.toThrow()
  await expect(
    prepareSend(rotated.vault, ticket, {
      ...entry,
      origin: "https://elsewhere.test",
    }),
  ).rejects.toThrow()
  expect((await t.call("deny", { sessionId, id: ticket.id })).ok).toBe(true)
  expect((await waiting).status).toBe(410)
})

test("owner only, ordinary thread only, strict origin and request schema, bounded starts", async () => {
  const t = setup()
  for (const action of ["vault", "helper", "pending", "pair", "send", "deny"])
    expect((await t.call(action, undefined, true)).status).toBe(403)
  for (const headers of [
    { "sec-fetch-site": "cross-site" },
    { origin: "https://other.test" },
    { authorization: "Bearer fake" },
    { "x-open-bot-passwords": "" },
  ])
    expect(
      (
        await t.call("vault", saved.payload, false, undefined, {
          ...t.webHeaders,
          ...headers,
        } as Record<string, string>)
      ).status,
    ).toBe(403)
  expect((await t.call("request", t.data)).ok).toBe(false)
  expect(
    (await t.call("request", { ...t.data, reason: "extra" }, true)).ok,
  ).toBe(false)
  expect(
    (
      await t.call(
        "request",
        { ...t.data, origin: "https://name@login.example.test" },
        true,
      )
    ).ok,
  ).toBe(false)
  expect(
    (await t.call("request", { ...t.data, origin: origin + "/url" }, true)).ok,
  ).toBe(false)
  t.state.valid = false
  expect((await t.start()).status).toBe(403)
  t.state.valid = true
  t.db.councilMemberBySession = () => ({}) as never
  expect((await t.start()).status).toBe(403)
  expect((await t.start()).status).toBe(429)
})

test("cross-account access, changed session, signatures, rotated requester token and logout fail closed", async () => {
  const t = setup()
  const waiting = t.start()
  const ticket = await t.ticket()
  const send = await prepareSend(saved.vault, ticket, entry)
  t.state.owner = "other"
  expect(await t.pending()).toBeNull()
  expect((await t.call("send", send)).ok).toBe(false)
  t.state.owner = "owner"
  for (const change of [
    { sessionId: "ses_b" },
    { proof: saved.payload.proof },
    { box: other.password },
    { id: "another" },
  ]) {
    expect((await t.call("send", { ...send, ...change })).ok).toBe(false)
  }
  t.state.user = false
  expect((await t.call("send", send)).ok).toBe(false)
  t.state.user = true
  t.state.agent = false
  expect((await t.call("send", send)).ok).toBe(false)
  expect((await waiting).status).toBe(410)
  expect(await t.pending()).toBeNull()
  t.state.agent = true
  const next = t.start()
  const approval = await prepareSend(saved.vault, await t.ticket(), entry)
  t.state.valid = false
  expect((await t.call("send", approval)).status).toBe(410)
  expect((await next).status).toBe(410)
})

test("disconnect, reset, timeout and cleanup close the original request and its live link", async () => {
  const t = setup()
  const ctrl = new AbortController()
  const waiting = t.start(ctrl.signal)
  const ticket = await t.ticket()
  const link = await prepareLink(saved.vault, ticket, "bitwarden", dashboard)
  const pending = t.call("pair", link.payload)
  await Bun.sleep(30)
  ctrl.abort()
  expect((await waiting).status).toBe(410)
  expect((await pending).ok).toBe(false)
  const second = t.start()
  await t.ticket()
  t.service.clear("owner", sessionId)
  expect((await second).status).toBe(410)
  t.db.resetDesktopState("owner")
  expect(t.db.getSetting("password_vault_v1:owner")).toBe(
    JSON.stringify(saved.vault.record),
  )
  t.db.deleteUser("owner")
  expect(t.db.getSetting("password_vault_v1:owner")).toBeNull()
  const expiring = setup(40)
  expect((await expiring.start()).status).toBe(410)
  expect(await expiring.pending()).toBeNull()
})

test("actual CLI waits beyond the listener idle limit and writes only the approved JSON once", async () => {
  const t = setup()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 1,
    fetch(req, s) {
      if (
        req.headers.get("authorization") !== "Bearer synthetic" ||
        !req.url.endsWith("/api/passwords/request")
      )
        return new Response("", { status: 403 })
      s.timeout(req, 0)
      return t.route(req, "request", true)
    },
  })
  const proc = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../../../../scripts/ob-password.ts"),
      "request",
      "--session",
      sessionId,
      "--origin",
      origin,
    ],
    {
      env: {
        OPEN_BOT_CONTROL_URL: String(server.url),
        OPEN_BOT_LLM_TOKEN: "synthetic",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  try {
    const ticket = await t.ticket()
    await Bun.sleep(1400)
    expect(proc.exitCode).toBeNull()
    expect(
      (await t.call("send", await prepareSend(saved.vault, ticket, other)))
        .status,
    ).toBe(200)
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stderr).text()).toBe("")
    expect(await new Response(proc.stdout).text()).toBe(
      JSON.stringify({ username: other.username, password: other.password }) +
        "\n",
    )
  } finally {
    server.stop(true)
    if (proc.exitCode === null) proc.kill()
  }
}, 18000)
