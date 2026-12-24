import { Database } from "bun:sqlite"
import { afterEach, expect, spyOn, test } from "bun:test"
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  run as execute,
  forcedKeys,
  startListener,
} from "../apps/control/src/nodes/ssh-test-support"
import { lockSidecar } from "../apps/control/src/workers/lease"
import { workerSupervisor } from "../apps/control/src/workers/supervisor"
import { captureFleet } from "./capture-fleet"
import { drillStandby } from "./drill-standby"
import { binding, destinationPin } from "./fence-controller"
import { capture, cleanup } from "./fleet-fixture"
import { handoffStandby } from "./handoff-standby"
import { promoteStandby } from "./promote-standby"
import { standbyTree } from "./standby-tree"
import { observation } from "./standby-witness"

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

async function fixture(transfer = false, fault = "") {
  const f = capture("managed")
  const target = join(f.scratch, "received")
  if (transfer) {
    const db = new Database(f.database)
    db.exec(`INSERT INTO cron_jobs(id,user_id,name,message,kind,created_at,claimed_due_at,next_run_at) VALUES('job','alice','name','private','every',1,100,200);
        INSERT INTO sessions VALUES('s','alice','login',7777777777777);
        INSERT INTO thread_relay_grants VALUES('g','alice','target','token',1,1,7777777777777,NULL,NULL);
        INSERT INTO thread_relay_grants VALUES('old','bob','target','old',0,1,7777777777777,10,5);`)
    if (fault === "insert")
      db.exec(`CREATE TRIGGER fail_maintenance BEFORE INSERT ON app_settings
      WHEN NEW.key GLOB 'standby-maintenance:*' BEGIN SELECT RAISE(ABORT, 'stop'); END`)
    if (fault === "ignore-generation" || fault === "ignore-marker") {
      const pattern =
        fault === "ignore-generation"
          ? "managed_service_generation"
          : "standby-maintenance:*"
      db.exec(`CREATE TRIGGER ignore_write BEFORE INSERT ON app_settings
        WHEN NEW.key GLOB '${pattern}' BEGIN SELECT RAISE(IGNORE); END`)
    }
    db.close()
  }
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
  const source = join(
    import.meta.dir,
    transfer ? "handoff-witness.ts" : "standby-witness.ts",
  )
  const approval = join(host, "check")
  const token = join(host, "token")
  writeFileSync(join(host, "controller.fence"), `${prefix}sealed\n`, {
    mode: 0o600,
  })
  writeFileSync(
    approval,
    JSON.stringify(
      transfer
        ? { ...handoff, action: "transfer", target }
        : { ...handoff, action: "check" },
    ),
    {
      mode: 0o600,
    },
  )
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
  function writeWitness(path: string, handler: string, module: string) {
    writeFileSync(
      path,
      [
        `import { ${handler} as witnessReply } from ${JSON.stringify(module)}`,
        `const send = async (url,init) => {`,
        `  if (init.method !== "GET") throw Error("Unexpected mutation")`,
        `  return Response.json(url.includes("/auth/tokens") ? {token:${JSON.stringify(scope)}} : {servers:[${JSON.stringify(server)}]})`,
        `}`,
        `console.log(await witnessReply(${JSON.stringify([host, approval, token])},process.env.SSH_ORIGINAL_COMMAND,send))`,
      ].join("\n"),
    )
  }
  writeWitness(script, transfer ? "transferReply" : "witnessReply", source)
  forcedKeys(host, `${process.execPath} --no-env-file ${script}`)
  if (transfer) {
    const promotion = join(host, "promote.ts")
    writeWitness(
      promotion,
      "promotionReply",
      join(import.meta.dir, "promotion-witness.ts"),
    )
    execute(
      "/usr/bin/ssh-keygen",
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(host, "promote"),
    )
    appendFileSync(
      join(host, "authorized_keys"),
      `restrict,command="${process.execPath} --no-env-file ${promotion}" ${readFileSync(join(host, "promote.pub"), "utf8")}`,
    )
  }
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
  const receive = (changes: Record<string, unknown> = {}) =>
    writeFileSync(
      file,
      JSON.stringify({
        action: "receive",
        issuedAt: now,
        expiresAt: plan.expiresAt,
        target,
        handoff,
        witness: plan.witness,
        ...changes,
      }),
    )
  const receiveArgs = [file, ...args.slice(2)]
  return {
    ...f,
    host,
    plan,
    file,
    save,
    pub,
    args,
    requests,
    id,
    answer,
    run,
    receive,
    receiveArgs,
    target,
    prefix,
  }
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
    { action: "promote-and-rotate" },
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

test.skipIf(process.env.TEST_STANDBY_SSH !== "1")(
  "only a separate one-use SSH transfer publishes a held standby without restoring dashboard or relay access",
  async () => {
    const f = await fixture(true)
    const listener = await startListener(f.host)
    try {
      const { peer } = listener
      writeFileSync(peer.knownHosts, `[127.0.0.1]:${peer.port} ${f.pub}\n`)
      chmodSync(peer.knownHosts, 0o600)
      const run = () => handoffStandby(f.receiveArgs, undefined, f.id)
      const other = join(f.scratch, "other")
      f.receive({ witness: peer, target: other })
      await expect(run()).rejects.toThrow()
      expect(readdirSync(f.scratch)).toEqual([])
      f.receive({ witness: peer })
      expect(await run()).toEqual({ ok: true, status: "held" })
      const pin = destinationPin(f.prefix, f.target)
      const control = join(f.target, "control")
      expect(
        JSON.parse(readFileSync(join(control, ".standby-hold"), "utf8")).pin,
      ).toBe(pin)
      const transferredTree = standbyTree(f.target)
      expect(readFileSync(join(f.host, "controller.fence"), "utf8")).toEndWith(
        `transferred ${pin} ${transferredTree}\n`,
      )
      expect(() => workerSupervisor(control, {})).toThrow(
        "Standby is held offline",
      )
      expect(readFileSync(join(control, ".worker-instance.lock"))).toHaveLength(
        0,
      )
      const db = new Database(join(control, "open-bot.sqlite"), {
        readonly: true,
      })
      try {
        expect(db.query("SELECT * FROM sessions").values()).toEqual([])
        expect(
          db
            .query("SELECT revoked_at FROM thread_relay_grants ORDER BY id")
            .values(),
        ).toEqual([[expect.any(Number)], [10]])
        expect(
          db.query("SELECT draining FROM placement_nodes").values(),
        ).toEqual([[1], [1]])
      } finally {
        db.close()
      }
      expect(f.db.sessionByHash("login")?.userId).toBe("alice")
      expect(
        readFileSync(join(f.target, "volumes/b/ob-viking-team/marker"), "utf8"),
      ).toBe("private")
      await expect(run()).rejects.toThrow()
      expect(readdirSync(f.scratch)).toEqual(["received"])

      const promote = () => promoteStandby([f.file], undefined, f.id)
      f.receive({
        action: "promote",
        witness: { ...peer, identity: join(f.host, "promote") },
      })
      await expect(promote()).rejects.toThrow()
      f.receive({ witness: peer })
      await expect(promote()).rejects.toThrow()
      writeFileSync(
        join(f.host, "check"),
        JSON.stringify({
          ...f.plan.handoff,
          action: "promote-and-rotate",
          target: f.target,
        }),
      )
      f.receive({ action: "promote-and-rotate", witness: peer })
      await expect(promote()).rejects.toThrow()
      f.receive({
        action: "promote-and-rotate",
        witness: { ...peer, identity: join(f.host, "promote") },
      })
      const lease = lockSidecar(join(control, ".worker-instance.lock"))
      try {
        await expect(promote()).rejects.toThrow()
      } finally {
        lease.release()
      }
      expect(await promote()).toEqual({
        ok: true,
        status: "maintenance",
        pausedJobs: 1,
      })
      expect(readFileSync(join(f.host, "controller.fence"), "utf8")).toEndWith(
        "maintenance-v2\n",
      )
      expect(() => workerSupervisor(control, {})).toThrow(
        "Standby is held offline",
      )
      const promoted = new Database(join(control, "open-bot.sqlite"), {
        readonly: true,
      })
      try {
        expect(
          promoted
            .query(
              "SELECT 1 FROM desktops WHERE llm_token='private' OR opencode_password='private' OR viking_key='private'",
            )
            .get(),
        ).toBeNull()
        expect(
          promoted
            .query("SELECT enabled,claimed_due_at,next_run_at FROM cron_jobs")
            .values(),
        ).toEqual([[0, 100, 200]])
        expect(
          promoted
            .query("SELECT value FROM app_settings WHERE key=?")
            .values(`standby-maintenance:${pin}`),
        ).toEqual([[transferredTree]])
      } finally {
        promoted.close()
      }
      await expect(promote()).rejects.toThrow()
    } finally {
      await listener.disconnect()
    }
  },
)
test("no handoff request for a drill, substituted archive, wrong machine, existing destination or drift", async () => {
  const f = await fixture(true)
  const run = () => handoffStandby(f.receiveArgs, f.answer, f.id)
  await expect(run()).rejects.toThrow()
  f.receive({ issuedAt: 0 })
  await expect(run()).rejects.toThrow()
  f.receive({ expiresAt: Date.now() + 19000 })
  await expect(run()).rejects.toThrow()
  f.receive({ handoff: { ...f.plan.handoff, archiveSha256: "e".repeat(64) } })
  await expect(run()).rejects.toThrow()
  f.receive()
  await expect(
    handoffStandby(f.receiveArgs, f.answer, () => f.plan.handoff.instance),
  ).rejects.toThrow()
  mkdirSync(f.target)
  await expect(run()).rejects.toThrow()
  rmSync(f.target, { recursive: true })
  f.db.setSetting("changed", "private")
  await expect(run()).rejects.toThrow()
  expect(f.requests).toEqual([])
  expect(readdirSync(f.scratch)).toEqual([])
})

test("changed finals, missing hold, ambiguous transfer and withdrawn approval keep the destination closed", async () => {
  for (const fault of [
    "withdraw",
    "lost",
    "replay",
    "marker",
    "database",
    "wal",
    "drift",
    "exists",
  ]) {
    const f = await fixture(true)
    f.receive()
    let calls = 0
    await expect(
      handoffStandby(
        f.receiveArgs,
        async (_, request) => {
          calls++
          if (fault === "withdraw") f.receive()
          if (fault === "lost") throw Error("acknowledgement lost")
          if (fault === "replay") return observation("other", "transferred")
          const control = join(
            f.scratch,
            readdirSync(f.scratch)[0],
            "restore/control",
          )
          if (fault === "marker") rmSync(join(control, ".standby-hold"))
          if (fault === "database") rmSync(join(control, "open-bot.sqlite"))
          if (fault === "wal")
            writeFileSync(join(control, "open-bot.sqlite-wal"), "late")
          if (fault === "drift") f.db.setSetting("late", "private")
          if (fault === "exists") mkdirSync(f.target)
          return `${observation(request, "transferred")}\n`
        },
        f.id,
      ),
    ).rejects.toThrow()
    expect(calls).toBe(1)
    if (fault === "exists") expect(readdirSync(f.target)).toEqual([])
    else expect(readdirSync(f.scratch)).toEqual([])
  }
})

test("SSH must reply within 20 seconds but the final scan uses the receive deadline", async () => {
  for (const fault of ["slow reply", "expired", "slow scan"]) {
    const f = await fixture(true)
    f.receive()
    const clock = spyOn(performance, "now").mockReturnValue(0)
    try {
      let contacted = false
      const result = handoffStandby(
        f.receiveArgs,
        async (_, request) => {
          contacted = true
          // The receiver samples elapsed time for the plan and SSH response,
          // then again after the final source and staged database checks.
          const reply = fault === "slow reply" ? 20000 : 50
          clock
            .mockReturnValueOnce(reply)
            .mockReturnValueOnce(reply)
            .mockReturnValue(fault === "expired" ? 91000 : 22000)
          return `${observation(request, "transferred")}\n`
        },
        f.id,
      )
      if (fault === "slow scan") expect((await result).status).toBe("held")
      else {
        await expect(result).rejects.toThrow()
        expect(readdirSync(f.scratch)).toEqual([])
      }
      expect(contacted).toBe(true)
    } finally {
      clock.mockRestore()
    }
  }
})

test("promotion keeps the startup hold and jobs intact on lost acknowledgement, approval withdrawal or volume drift", async () => {
  for (const fault of ["lost", "withdraw", "volume", "swap", "sidecar"]) {
    const f = await fixture(true)
    f.receive()
    await handoffStandby(
      f.receiveArgs,
      async (_, request) => `${observation(request, "transferred")}\n`,
      f.id,
    )
    f.receive({
      action: "promote-and-rotate",
      witness: { ...f.plan.witness, identity: join(f.host, "promote") },
    })
    const control = join(f.target, "control")
    const path = join(control, "open-bot.sqlite")
    let attempts = 0
    await expect(
      promoteStandby(
        [f.file],
        async (_, request) => {
          attempts++
          if (fault === "lost") throw Error("lost")
          if (fault === "withdraw") f.receive()
          if (fault === "volume")
            writeFileSync(
              join(f.target, "volumes/b/ob-viking-team/marker"),
              "changed",
            )
          if (fault === "swap") {
            const bytes = readFileSync(path)
            rmSync(path)
            writeFileSync(path, bytes)
          }
          if (fault === "sidecar")
            writeFileSync(join(control, ".worker-instance.lock"), "changed")
          return `${observation(request, "maintenance")}\n`
        },
        f.id,
      ),
    ).rejects.toThrow()
    expect(attempts).toBe(1)
    expect(() => workerSupervisor(control, {})).toThrow(
      "Standby is held offline",
    )
    const db = new Database(path, { readonly: true })
    try {
      expect(db.query("SELECT enabled FROM cron_jobs").values()).toEqual([[1]])
      expect(
        db
          .query(
            "SELECT 1 FROM app_settings WHERE key GLOB 'standby-maintenance:*'",
          )
          .get(),
      ).toBeNull()
    } finally {
      db.close()
    }
  }
})

test("promotion must use the transfer witness and a different client key", async () => {
  const f = await fixture(true)
  f.receive()
  await handoffStandby(
    f.receiveArgs,
    async (_, r) => `${observation(r, "transferred")}\n`,
    f.id,
  )
  let attempts = 0
  const run = () =>
    promoteStandby(
      [f.file],
      async (_, r) => {
        attempts++
        return `${observation(r, "maintenance")}\n`
      },
      f.id,
    )
  f.receive({ action: "promote-and-rotate" })
  await expect(run()).rejects.toThrow()
  const alternate = readFileSync(join(f.host, "key.pub"), "utf8")
    .split(" ")
    .slice(0, 2)
    .join(" ")
  writeFileSync(f.plan.witness.knownHosts, `127.0.0.1 ${alternate}\n`)
  f.receive({
    action: "promote-and-rotate",
    witness: { ...f.plan.witness, identity: join(f.host, "promote") },
  })
  await expect(run()).rejects.toThrow()
  expect(attempts).toBe(0)
})

test("maintenance changes are atomic on insert failure, expiry before commit and expiry after commit", async () => {
  for (const fault of [
    "insert",
    "ignore-generation",
    "ignore-marker",
    "expiry",
    "after",
  ]) {
    const f = await fixture(true, fault)
    f.receive()
    await handoffStandby(
      f.receiveArgs,
      async (_, r) => `${observation(r, "transferred")}\n`,
      f.id,
    )
    f.receive({
      action: "promote-and-rotate",
      witness: { ...f.plan.witness, identity: join(f.host, "promote") },
    })
    const path = join(f.target, "control/open-bot.sqlite")
    let written = false
    let contacted = false
    const clock = spyOn(performance, "now").mockImplementation(() => {
      if (existsSync(`${path}-journal`)) {
        written = true
        if (fault === "expiry") return 120000
      } else if (written && fault === "after") return 120000
      return 0
    })
    try {
      await expect(
        promoteStandby(
          [f.file],
          async (_, r) => {
            contacted = true
            return `${observation(r, "maintenance")}\n`
          },
          f.id,
        ),
      ).rejects.toThrow()
    } finally {
      clock.mockRestore()
    }
    expect(contacted).toBe(true)
    if (fault === "expiry" || fault === "after") expect(written).toBe(true)
    const db = new Database(path, { readonly: true })
    try {
      const committed = fault === "after"
      expect(
        db.query("SELECT 1 FROM desktops WHERE llm_token='private'").values(),
      ).toHaveLength(committed ? 0 : 2)
      expect(
        db
          .query(
            "SELECT 1 FROM app_settings WHERE key='managed_service_generation'",
          )
          .values(),
      ).toHaveLength(committed ? 1 : 0)
      expect(f.db.desktop("alice")?.llmToken).toBe("private")
      expect(
        db
          .query("SELECT enabled,claimed_due_at,next_run_at FROM cron_jobs")
          .values(),
      ).toEqual([[committed ? 0 : 1, 100, 200]])
      expect(
        db
          .query(
            "SELECT 1 FROM app_settings WHERE key GLOB 'standby-maintenance:*'",
          )
          .values(),
      ).toHaveLength(committed ? 1 : 0)
    } finally {
      db.close()
    }
  }
})
