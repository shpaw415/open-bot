import { Database } from "bun:sqlite"
import { afterEach, expect, spyOn, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  forcedKeys,
  startListener,
} from "../apps/control/src/nodes/ssh-test-support"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { captureFleet } from "./capture-fleet"
import { drillStandby } from "./drill-standby"
import { binding } from "./fence-controller"
import { capture, cleanup } from "./fleet-fixture"
import { observation } from "./standby-witness"

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

async function fixture() {
  const f = capture("managed")
  const now = Date.now()
  const receipt = await captureFleet(f.args)
  const host = mkdtempSync(join(homedir(), ".standby-test-"))
  cleanup.push(() => rmSync(host, { recursive: true, force: true }))
  const file = join(f.dir, "plan")
  const latest = join(f.dir, "latest")
  copyFileSync(f.path, latest)
  const record = join(f.dir, "record")
  writeFileSync(record, JSON.stringify(receipt), { mode: 0o600 })
  const handoff = {
    action: "bind",
    issuedAt: now - 1000,
    expiresAt: now + 60000,
    deployment: "west",
    region: "GRA11",
    user: "a".repeat(32),
    creator: "b".repeat(32),
    project: "c".repeat(32),
    instance: crypto.randomUUID(),
    volume: crypto.randomUUID(),
    standby: crypto.randomUUID(),
    archiveSha256: receipt.sha256,
  }
  const { prefix } = binding(handoff, "bind")
  const script = join(host, "witness.ts")
  for (const path of [script, process.execPath])
    expect(path).toMatch(/^\/[a-zA-Z0-9_./@-]+$/)
  const source = join(import.meta.dir, "standby-witness.ts")
  const approval = join(host, "check")
  const token = join(host, "token")
  writeFileSync(join(host, "controller.fence"), `${prefix}sealed\n`, {
    mode: 0o600,
  })
  writeFileSync(approval, JSON.stringify({ ...handoff, action: "check" }), {
    mode: 0o600,
  })
  writeFileSync(token, "fixture-token", { mode: 0o600 })
  const server = {
    id: handoff.instance,
    name: "ob-west-control",
    tenant_id: handoff.project,
    user_id: handoff.creator,
    metadata: { open_bot_role: "control", open_bot_deployment: "west" },
    "os-extended-volumes:volumes_attached": [
      { id: handoff.volume, delete_on_termination: false },
    ],
    status: "SHUTOFF",
    locked: true,
    "OS-EXT-STS:task_state": null,
    "OS-EXT-STS:power_state": 4,
    "OS-EXT-STS:vm_state": "stopped",
  }
  const scope = {
    user: { id: handoff.user },
    project: { id: handoff.project },
    expires_at: new Date(now + 180000).toISOString(),
  }
  writeFileSync(
    script,
    [
      `import { witnessReply } from ${JSON.stringify(source)}`,
      `const send = async (url,init) => {`,
      `  if (init.method !== "GET") throw Error("Unexpected mutation")`,
      `  return Response.json(url.includes("/auth/tokens") ? {token:${JSON.stringify(scope)}} : {servers:[${JSON.stringify(server)}]})`,
      `}`,
      `console.log(await witnessReply(${JSON.stringify([host, approval, token])},process.env.SSH_ORIGINAL_COMMAND,send))`,
    ].join("\n"),
  )
  forcedKeys(host, `${process.execPath} --no-env-file ${script}`)
  const pub = readFileSync(join(host, "host.pub"), "utf8")
    .split(" ")
    .slice(0, 2)
    .join(" ")
  const knownHosts = join(host, "pin")
  writeFileSync(knownHosts, `127.0.0.1 ${pub}\n`, { mode: 0o600 })
  const plan = {
    action: "drill",
    handoff,
    witness: {
      address: "127.0.0.1",
      port: 22,
      user: "observer",
      identity: join(host, "key"),
      knownHosts,
    },
    protectedThrough: now - 2000,
    interruptedAt: now - 1000,
    expiresAt: now + 90000,
    maxRecoveryMs: 90000,
    maxDataLossMs: 1000,
  }
  const save = (changes: Record<string, unknown> = {}) =>
    writeFileSync(file, JSON.stringify({ ...plan, ...changes }), {
      mode: 0o600,
    })
  save()
  const args = [
    file,
    f.scratch,
    f.database,
    latest,
    f.archive,
    f.secret,
    f.path,
    record,
  ]
  const requests: string[] = []
  const id = () => handoff.standby
  const answer = async (_options: string[], request: string) => {
    requests.push(request)
    return `${observation(request, prefix)}\n`
  }
  const run = () => drillStandby(args, answer, id)
  return { ...f, host, plan, file, save, pub, args, requests, id, answer, run }
}

test("reconciles a cold standby, exercises lease and durable reopen, then discards the scratch tree", async () => {
  const f = await fixture()
  const result = await drillStandby(
    f.args,
    async (opts, request) => {
      if (f.requests.length === 2) {
        const items = readdirSync(f.scratch)
        expect(items).toHaveLength(1)
        const work = join(f.scratch, items[0])
        const candidate = join(work, "candidate")
        lockSidecar(
          join(candidate, ".worker-instance.lock"),
          "inspect",
        ).release()
        function markers(dir: string) {
          const db = new Database(join(dir, "open-bot.sqlite"), {
            readonly: true,
          })
          try {
            return db
              .query<{ key: string; value: string }, []>(
                "SELECT key,value FROM app_settings WHERE key GLOB 'standby-drill:*'",
              )
              .all()
          } finally {
            db.close()
          }
        }
        const rows = markers(candidate)
        expect(rows).toHaveLength(1)
        expect(rows[0].value).toMatch(/^[a-f0-9-]{36}$/)
        expect(rows[0].key).toBe(`standby-drill:${rows[0].value}`)
        expect(markers(join(work, "restore/control"))).toEqual([])
        expect(f.db.getSetting(rows[0].key)).toBeNull()
      }
      return f.answer(opts, request)
    },
    f.id,
  )
  expect(result).toEqual({
    ok: true,
    status: "rehearsed",
    recoveryMs: expect.any(Number),
    potentialLossMs: 1000,
    recoveryMet: true,
    dataLossMet: true,
  })
  expect(result.recoveryMs).toBeGreaterThanOrEqual(1000)
  expect(new Set(f.requests).size).toBe(3)
  for (const request of f.requests)
    expect(request).toMatch(/^ob-standby-v1 [a-f0-9]{64}$/)
  expect(readdirSync(f.scratch)).toEqual([])
  f.save({ maxRecoveryMs: 0, maxDataLossMs: 999 })
  expect(await f.run()).toMatchObject({
    ok: false,
    status: "rehearsed",
    recoveryMet: false,
    dataLossMet: false,
  })
  expect(readdirSync(f.scratch)).toEqual([])
})
test("reject stale challenges, lost fence and last-minute export drift without publication", async () => {
  for (const fault of ["replay", "lost", "drift", "withdraw"]) {
    const f = await fixture()
    const exchange = async (opts: string[], request: string) => {
      if (f.requests.length === 2) {
        if (fault === "lost") throw Error("provider")
        if (fault === "replay") return f.answer(opts, f.requests[0])
        if (fault === "drift") f.db.setSetting("late", "private")
        if (fault === "withdraw") f.save()
      }
      return f.answer(opts, request)
    }
    await expect(drillStandby(f.args, exchange, f.id)).rejects.toThrow()
    expect(f.requests.length).toBeGreaterThanOrEqual(2)
    expect(readdirSync(f.scratch)).toEqual([])
  }
})
test("bad timeline, wrong instance, credentials and policy cannot pass", async () => {
  const f = await fixture()
  const p = f.plan
  for (const changes of [
    { action: "promote" },
    { protectedThrough: 0 },
    { protectedThrough: p.interruptedAt + 1 },
    { interruptedAt: p.expiresAt },
    { expiresAt: Date.now() },
    { maxDataLossMs: -1 },
    { maxRecoveryMs: 1.5 },
    { extra: 1 },
  ]) {
    f.save(changes)
    await expect(f.run()).rejects.toThrow()
  }
  f.save()
  await expect(
    drillStandby(f.args, f.answer, () => p.handoff.instance),
  ).rejects.toThrow()
  const leftover = join(f.scratch, "old")
  writeFileSync(leftover, "keep")
  await expect(f.run()).rejects.toThrow()
  expect(readFileSync(leftover, "utf8")).toBe("keep")
  rmSync(leftover)
  chmodSync(f.file, 0o644)
  await expect(f.run()).rejects.toThrow()
  chmodSync(f.file, 0o600)
  writeFileSync(p.witness.knownHosts, `* ${f.pub}\n`)
  await expect(f.run()).rejects.toThrow()
  expect(f.requests).toEqual([])
  const cli = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "drill-standby.ts"),
    ...f.args,
  ])
  expect(cli.exitCode).toBe(2)
  expect(cli.stderr.toString()).toBe("")
  expect(JSON.parse(cli.stdout.toString())).toEqual({
    ok: false,
    status: "unavailable",
  })
})
test("deadline, rollback and substituted handoff interrupt a drill", async () => {
  const f = await fixture()
  f.save({ handoff: { ...f.plan.handoff, volume: crypto.randomUUID() } })
  await expect(f.run()).rejects.toThrow()
  f.save()
  const wall = spyOn(Date, "now")
  const clock = spyOn(performance, "now")
  try {
    for (const fault of ["rollback", "timeout"]) {
      wall.mockReturnValue(f.plan.interruptedAt + 1000)
      clock.mockReturnValue(0)
      await expect(
        drillStandby(
          f.args,
          async (opts, request) => {
            if (fault === "timeout") clock.mockReturnValue(20000)
            else wall.mockReturnValue(f.plan.interruptedAt)
            return f.answer(opts, request)
          },
          f.id,
        ),
      ).rejects.toThrow()
    }
  } finally {
    clock.mockRestore()
    wall.mockRestore()
  }
  expect(readdirSync(f.scratch)).toEqual([])
})
test.skipIf(process.env.TEST_STANDBY_SSH !== "1")(
  "local forced SSH challenges on an isolated recovery set",
  async () => {
    const f = await fixture()
    const listener = await startListener(f.host)
    try {
      const { peer } = listener
      writeFileSync(peer.knownHosts, `[127.0.0.1]:${peer.port} ${f.pub}\n`)
      chmodSync(peer.knownHosts, 0o600)
      f.save({ witness: peer })
      expect((await drillStandby(f.args, undefined, f.id)).ok).toBeTrue()
      expect(readdirSync(f.scratch)).toEqual([])
      writeFileSync(join(f.host, "controller.fence"), "torn")
      await expect(drillStandby(f.args, undefined, f.id)).rejects.toThrow()
      await listener.disconnect()
      await expect(drillStandby(f.args, undefined, f.id)).rejects.toThrow()
    } finally {
      await listener.disconnect()
    }
  },
)
