import { afterEach, expect, spyOn, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { binding, destinationPin, fenceController } from "./fence-controller"
import { transferReply } from "./handoff-witness"
import type { Transport } from "./nova-session"
import { promotionReply } from "./promotion-witness"
import { observation, witnessReply } from "./standby-witness"

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
const secret = "fixture-only"
const identity = "https://auth.cloud.ovh.net/v3/auth/tokens?nocatalog"
const pending = { ok: false, state: "pending" } as const
const stopped = { ok: true, state: "stopped-and-locked" } as const
const failure = "Controller fence unavailable"
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "fence-"))
  cleanup.push(dir)
  const witness = join(dir, "witness")
  const file = join(witness, "controller.fence")
  const approval = join(dir, "approval")
  const token = join(dir, "token")
  const a = {
    action: "stop-and-lock",
    issuedAt: Date.now() - 1000,
    expiresAt: Date.now() + 60000,
    deployment: "west",
    project: "a".repeat(32),
    region: "GRA11",
    creator: "c".repeat(32),
    user: "b".repeat(32),
    instance: crypto.randomUUID(),
    volume: crypto.randomUUID(),
    standby: crypto.randomUUID(),
    archiveSha256: "e".repeat(64),
  }
  const base = `https://compute.gra11.cloud.ovh.net/v2.1/${a.project}/servers`
  const save = (override: Record<string, unknown> = {}) =>
    writeFileSync(approval, JSON.stringify({ ...a, ...override }), {
      mode: 0o600,
    })
  save({ action: "bind" })
  expect(await fenceController(["--bind", witness, approval])).toEqual({
    ok: true,
    state: "bound",
  })
  save()
  writeFileSync(token, `${secret}\n`, { mode: 0o400 })
  const server = {
    id: a.instance,
    name: "ob-west-control",
    tenant_id: a.project,
    user_id: a.creator,
    metadata: { open_bot_role: "control", open_bot_deployment: "west" },
    "os-extended-volumes:volumes_attached": [
      { id: a.volume, delete_on_termination: false },
    ],
    status: "ACTIVE",
    locked: false,
    "OS-EXT-STS:task_state": null,
    "OS-EXT-STS:power_state": 1,
    "OS-EXT-STS:vm_state": "active",
  }
  function shutdown(locked = false) {
    Object.assign(server, {
      status: "SHUTOFF",
      locked,
      "OS-EXT-STS:power_state": 4,
      "OS-EXT-STS:vm_state": "stopped",
    })
  }
  const scope = {
    user: { id: a.user },
    project: { id: a.project },
    expires_at: new Date(Date.now() + 120000).toISOString(),
  }
  const calls: { url: string; init: BunFetchRequestInit }[] = []
  const send: Transport = async (url, init) => {
    calls.push({ url, init })
    if (url === identity) return Response.json({ token: scope })
    if (url === `${base}/detail?limit=2`)
      return Response.json({ servers: [server] })
    if (url === `${base}/${a.instance}/action`)
      return new Response(null, { status: 202 })
    throw Error("unexpected target")
  }
  const args = ["--fence", witness, approval, token]
  const run = (transport = send) => fenceController(args, transport)
  const verify = (transport: Transport = send) => {
    save({ action: "check" })
    return fenceController(["--check", ...args.slice(1)], transport)
  }
  const posts = () => calls.filter((c) => c.init.method === "POST")
  return {
    dir,
    witness,
    approval,
    token,
    file,
    a,
    save,
    server,
    scope,
    shutdown,
    calls,
    send,
    args,
    run,
    verify,
    posts,
    base,
  }
}

test("pins the Terraform controller and volume, requires a fresh GET after each accepted action and every check", async () => {
  const f = await fixture()
  expect(await f.run()).toEqual(pending)
  expect(readFileSync(f.file, "utf8")).toEndWith("\nstop\n")
  f.shutdown()
  expect(await f.run()).toEqual(pending)
  f.shutdown(true)
  expect(await f.run()).toEqual(stopped)
  const history = readFileSync(f.file, "utf8")
  expect(history).toEndWith("\nstop\nlock\nsealed\n")
  expect(history).not.toContain(f.a.instance)
  expect(history).not.toContain(secret)
  expect(await f.verify()).toEqual(stopped)
  expect(readFileSync(f.file, "utf8")).toEqual(history)
  expect(f.calls).toHaveLength(10)
  expect(f.posts().map((c) => JSON.parse(String(c.init.body)))).toEqual([
    { "os-stop": null },
    { lock: null },
  ])
  for (const { url, init } of f.calls) {
    const headers = new Headers(init.headers)
    expect(headers.get("X-Auth-Token")).toBe(secret)
    expect(headers.get("Cache-Control")).toBe("no-cache, no-store")
    expect(headers.get("X-Subject-Token")).toBe(
      url === identity ? secret : null,
    )
    expect(headers.get("X-OpenStack-Nova-API-Version")).toBe(
      url === identity ? null : "2.9",
    )
    expect(init).toMatchObject({
      redirect: "error",
      proxy: false,
      credentials: "omit",
      verbose: false,
      decompress: false,
      tls: { rejectUnauthorized: true },
    })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    if (init.method === "POST")
      expect(url).toBe(`${f.base}/${f.a.instance}/action`)
    else expect(init.method).toBe("GET")
  }
  f.server.locked = false
  await expect(f.verify()).rejects.toThrow(failure)
  f.save()
  await expect(f.run()).rejects.toThrow(failure)
  expect(f.posts()).toHaveLength(2)
})

test("lost responses never replay a stop or lock even after reopening the journal", async () => {
  const f = await fixture()
  const lost: Transport = async (url, init) => {
    const result = await f.send(url, init)
    if (init.method === "POST") {
      const intent = readFileSync(f.file, "utf8")
      if (!intent.endsWith(f.server.status === "ACTIVE" ? "stop\n" : "lock\n"))
        return result
      throw Error(secret)
    }
    return result
  }
  for (let i = 1; i <= 2; i++) {
    await expect(f.run(lost)).rejects.toThrow(failure)
    await expect(f.run()).rejects.toThrow(failure)
    expect(f.posts()).toHaveLength(i)
    f.shutdown(i === 2)
  }
  expect(await f.run()).toEqual(stopped)
  expect(f.posts()).toHaveLength(2)
})

test("never issues an action on ambiguous, mismatched, busy or inconsistent provider inventory", async () => {
  const f = await fixture()
  const s = f.server
  for (const change of [
    { id: f.a.standby },
    { tenant_id: "other" },
    { user_id: "other" },
    { name: "other" },
    { metadata: { ...s.metadata, open_bot_role: "pool" } },
    { metadata: { ...s.metadata, open_bot_deployment: "east" } },
    { metadata: { ...s.metadata, extra: true } },
    { "os-extended-volumes:volumes_attached": [] },
    {
      "os-extended-volumes:volumes_attached": [
        { id: f.a.volume, delete_on_termination: true },
      ],
    },
    {
      "os-extended-volumes:volumes_attached": [
        { id: crypto.randomUUID(), delete_on_termination: false },
      ],
    },
    { "OS-EXT-STS:task_state": "powering-off" },
    { "OS-EXT-STS:vm_state": "stopped" },
    { "OS-EXT-STS:power_state": 4 },
    { status: "SHUTOFF" },
    { status: "ERROR" },
    { locked: true },
    { locked: null },
    { locked: undefined },
  ]) {
    await expect(
      f.run(async (url, init) =>
        url === identity || init.method === "POST"
          ? f.send(url, init)
          : Response.json({ servers: [{ ...s, ...change }] }),
      ),
    ).rejects.toThrow(failure)
  }
  for (const result of [
    { servers: [] },
    { servers: [s, s] },
    { servers: [s], servers_links: [{ rel: "next" }] },
  ]) {
    await expect(
      f.run(async (url, init) =>
        url === identity || init.method === "POST"
          ? f.send(url, init)
          : Response.json(result),
      ),
    ).rejects.toThrow(failure)
  }
  expect(f.posts()).toHaveLength(0)
  expect(readFileSync(f.file, "utf8")).toEndWith("bound\n")
})

test("checks are read-only, approval is exact and private and a handoff cannot be redirected", async () => {
  const f = await fixture()
  await expect(f.verify()).rejects.toThrow(failure)
  expect(existsSync(f.file)).toBeTrue()
  for (const change of [
    { action: "check" },
    { extra: 1 },
    { issuedAt: Date.now() + 10000 },
    { expiresAt: Date.now() - 1 },
    { expiresAt: Date.now() + 310000 },
    { standby: f.a.instance },
    { archiveSha256: null },
    { region: "GRA11.invalid" },
    { instance: ["a"] },
    { project: "elsewhere" },
    { deployment: "../other" },
  ]) {
    f.save(change)
    await expect(f.run()).rejects.toThrow(failure)
  }
  f.save()
  chmodSync(f.approval, 0o644)
  await expect(f.run()).rejects.toThrow(failure)
  chmodSync(f.approval, 0o600)
  chmodSync(f.token, 0o644)
  await expect(f.run()).rejects.toThrow(failure)
  chmodSync(f.token, 0o400)
  const alias = join(f.dir, "alias")
  linkSync(f.token, alias)
  await expect(f.run()).rejects.toThrow(failure)
  rmSync(alias)
  expect(f.calls).toHaveLength(0)
  f.shutdown(true)
  expect(await f.run()).toEqual(stopped)
  f.calls.length = 0
  for (const change of [
    { standby: crypto.randomUUID() },
    { archiveSha256: "b".repeat(64) },
    { user: "d".repeat(32) },
    { volume: crypto.randomUUID() },
  ]) {
    f.save(change)
    await expect(f.run()).rejects.toThrow(failure)
  }
  expect(f.calls).toHaveLength(0)
})

test("revocation, competing calls and journal replacement fail closed", async () => {
  const f = await fixture()
  let competing = false
  await expect(
    f.run(async (url, init) => {
      const result = await f.send(url, init)
      if (url !== identity) {
        await expect(f.run()).rejects.toThrow(failure)
        competing = true
        f.save()
      }
      return result
    }),
  ).rejects.toThrow(failure)
  expect(competing).toBeTrue()
  await expect(
    f.run(async (url, init) => {
      const result = await f.send(url, init)
      renameSync(f.file, `${f.file}.old`)
      symlinkSync(`${f.file}.old`, f.file)
      return result
    }),
  ).rejects.toThrow(failure)
  await expect(f.run()).rejects.toThrow(failure)
  rmSync(f.file)
  writeFileSync(f.file, "partial", { mode: 0o600 })
  await expect(f.run()).rejects.toThrow(failure)
  expect(f.posts()).toHaveLength(0)
  const cli = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "fence-controller.ts"),
    ...f.args,
  ])
  expect(cli.exitCode).toBe(2)
  expect(cli.stderr.length).toBe(0)
  expect(JSON.parse(cli.stdout.toString())).toEqual({
    ok: false,
    state: "unavailable",
  })
})

test("only authenticated current scope and unambiguous responses are usable", async () => {
  const f = await fixture()
  for (const override of [
    { user: { id: "other" } },
    { project: { id: "other" } },
    { expires_at: new Date().toISOString() },
  ]) {
    await expect(
      f.run(async (url, init) =>
        url === identity
          ? Response.json({ token: { ...f.scope, ...override } })
          : f.send(url, init),
      ),
    ).rejects.toThrow(failure)
  }
  expect(f.calls).toHaveLength(0)
  const valid = JSON.stringify({ servers: [f.server] })
  for (const response of [
    new Response(null, { status: 302 }),
    new Response(null, { status: 404 }),
    new Response(`{"servers":[],${valid.slice(1)}`, {
      headers: { "content-type": "application/json" },
    }),
    new Response(valid + " ".repeat(530000), {
      headers: { "content-type": "application/json" },
    }),
  ]) {
    await expect(
      f.run(async (url, init) =>
        url === identity || init.method === "POST"
          ? f.send(url, init)
          : response,
      ),
    ).rejects.toThrow(failure)
  }
  expect(f.posts()).toHaveLength(0)
})
test("a lost or empty journal cannot silently rearm a prior stop", async () => {
  const f = await fixture()
  expect(await f.run()).toEqual(pending)
  rmSync(f.file)
  await expect(f.run()).rejects.toThrow(failure)
  expect(existsSync(f.file)).toBeFalse()
  f.save({ action: "bind" })
  await expect(
    fenceController(["--bind", f.witness, f.approval], f.send),
  ).rejects.toThrow(failure)
  f.save()
  writeFileSync(f.file, "", { mode: 0o600 })
  await expect(f.run()).rejects.toThrow(failure)
  expect(f.posts()).toHaveLength(1)
})
test("a suspended witness, clock rollback or credential withdrawal cancels the observation", async () => {
  const f = await fixture()
  for (const jump of [-1, 15000]) {
    const start = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(start)
    try {
      await expect(
        f.run(async (url, init) => {
          const response = await f.send(url, init)
          if (url !== identity) clock.mockReturnValue(start + jump)
          return response
        }),
      ).rejects.toThrow(failure)
    } finally {
      clock.mockRestore()
    }
  }
  expect(f.posts()).toHaveLength(0)
  await expect(
    f.run(async (url, init) => {
      const response = await f.send(url, init)
      if (init.method === "POST") chmodSync(f.token, 0o600)
      return response
    }),
  ).rejects.toThrow(failure)
  expect(f.posts()).toHaveLength(1)
  await expect(f.run()).rejects.toThrow(failure)
  expect(f.posts()).toHaveLength(1)
})
test("stale identity or server observations cannot seal a handoff or confirm a previous lock", async () => {
  const f = await fixture()
  f.shutdown(true)
  for (const key of ["age", "date"]) {
    for (const value of key === "age"
      ? ["1", "invalid", "-1"]
      : ["bad", new Date(Date.now() - 500000).toUTCString()]) {
      for (const auth of [true, false]) {
        const stale: Transport = async (url, init) => {
          const response = await f.send(url, init)
          if ((url === identity) === auth) response.headers.set(key, value)
          return response
        }
        await expect(f.run(stale)).rejects.toThrow(failure)
        expect(readFileSync(f.file, "utf8")).toEndWith("bound\n")
      }
    }
  }
  expect(await f.run()).toEqual(stopped)
  await expect(
    f.verify(async (url, init) => {
      const response = await f.send(url, init)
      if (url !== identity) response.headers.set("Age", "500")
      return response
    }),
  ).rejects.toThrow(failure)
  expect(f.posts()).toHaveLength(0)
})

test("standby witness only answers fresh checks of the sealed handoff and cannot request a mutation", async () => {
  const f = await fixture()
  const request = `ob-standby-v1 ${"e".repeat(64)}`
  const paths = [f.witness, f.approval, f.token]
  const reply = (message = request) => witnessReply(paths, message, f.send)
  await expect(reply()).rejects.toThrow()
  f.save({ action: "check" })
  for (const message of [
    "--fence",
    request,
    `${request}\n`,
    `${request} extra`,
    request.slice(1),
  ]) {
    await expect(reply(message)).rejects.toThrow()
  }
  expect(f.calls).toHaveLength(0)
  f.shutdown(true)
  f.save()
  expect(await f.run()).toEqual(stopped)
  f.save({ action: "check" })
  const { prefix } = binding(f.a, "stop-and-lock")
  const before = f.calls.length
  expect(await reply()).toBe(observation(request, prefix))
  expect(await reply(request.replaceAll("e", "f"))).not.toBe(
    observation(request, prefix),
  )
  expect(f.calls.length - before).toBe(4)
  f.shutdown(false)
  await expect(reply()).rejects.toThrow()
  expect(f.posts()).toHaveLength(0)
})

test("one fresh sealed transfer across concurrent requests and lost replies, with read-only checks afterward", async () => {
  const f = await fixture()
  const { prefix } = binding(f.a, "stop-and-lock")
  const target = "/srv/cold/held"
  const pin = destinationPin(prefix, target)
  const tree = "b".repeat(64)
  const request = () => `ob-handoff-v2 ${pin} ${tree} ${"a".repeat(64)}`
  const paths = [f.witness, f.approval, f.token]
  const receive = (message = request()) => transferReply(paths, message, f.send)
  f.save({ action: "transfer", target })
  await expect(receive()).rejects.toThrow()
  expect(f.calls).toHaveLength(0)
  f.shutdown(true)
  f.save()
  expect(await f.run()).toEqual(stopped)
  f.save({ action: "check" })
  await expect(receive()).rejects.toThrow()
  f.save({ action: "transfer", target: "/srv/cold/wrong" })
  await expect(receive()).rejects.toThrow()
  f.save({ action: "transfer", target })
  await expect(witnessReply(paths, request(), f.send)).rejects.toThrow()
  await expect(receive(`${request()} extra`)).rejects.toThrow()
  f.shutdown(false)
  await expect(receive()).rejects.toThrow()
  expect(readFileSync(f.file, "utf8")).toEndWith("sealed\n")
  f.shutdown(true)
  const results = await Promise.allSettled([receive(), receive()])
  expect(results.filter((r) => r.status === "fulfilled")).toEqual([
    { status: "fulfilled", value: observation(request(), "transferred") },
  ])
  expect(readFileSync(f.file, "utf8")).toEndWith(
    `sealed\ntransferred ${pin} ${tree}\n`,
  )
  const sent = f.calls.length
  await expect(receive()).rejects.toThrow()
  expect(f.calls.length).toBe(sent)
  expect(await f.verify()).toEqual(stopped)
  expect(f.posts()).toHaveLength(0)
  const promote = (digest = tree) =>
    promotionReply(
      paths,
      `ob-promote-v2 ${pin} ${digest} ${"c".repeat(64)}`,
      f.send,
    )
  await expect(promote()).rejects.toThrow()
  f.save({ action: "promote", target })
  await expect(promote()).rejects.toThrow()
  f.save({ action: "promote-and-rotate", target })
  await expect(
    promotionReply(
      paths,
      `ob-promote-v1 ${pin} ${tree} ${"c".repeat(64)}`,
      f.send,
    ),
  ).rejects.toThrow()
  await expect(promote("c".repeat(64))).rejects.toThrow()
  await expect(receive()).rejects.toThrow()
  f.shutdown(false)
  await expect(promote()).rejects.toThrow()
  f.shutdown(true)
  const attempts = await Promise.allSettled([promote(), promote()])
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  expect(readFileSync(f.file, "utf8")).toEndWith("maintenance-v2\n")
  await expect(promote()).rejects.toThrow()
  expect(await f.verify()).toEqual(stopped)
  expect(f.posts()).toHaveLength(0)
  writeFileSync(
    f.file,
    `${prefix}sealed\ntransferred ${pin} ${tree}\nmaintenance\n`,
  )
  expect(await f.verify()).toEqual(stopped)
  f.save({ action: "promote-and-rotate", target })
  await expect(promote()).rejects.toThrow()
  writeFileSync(f.file, `${prefix}sealed\ntransferred ${pin}\n`)
  expect(await f.verify()).toEqual(stopped)
  f.save({ action: "promote-and-rotate", target })
  await expect(promote()).rejects.toThrow()
  writeFileSync(f.file, `${prefix}sealed\ntransferred ${pin}`)
  await expect(f.verify()).rejects.toThrow()
  f.save({ action: "transfer", target })
  await expect(receive()).rejects.toThrow()
})
