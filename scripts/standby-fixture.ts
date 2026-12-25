import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import {
  appendFileSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  run as execute,
  forcedKeys,
} from "../apps/control/src/nodes/ssh-test-support"
import { captureFleet } from "./capture-fleet"
import { drillStandby } from "./drill-standby"
import { binding } from "./fence-controller"
import { capture, cleanup } from "./fleet-fixture"
import { handoffStandby } from "./handoff-standby"
import { privateDirectory } from "./offline-storage"
import { promoteStandby } from "./promote-standby"
import { restoreNodeStorage } from "./restore-node-storage"
import { observation } from "./standby-witness"

export async function standbyFixture(
  transfer = false,
  fault = "",
  mode: "managed" | "personal" = "managed",
  seed?: (f: ReturnType<typeof capture>) => Promise<void>,
) {
  const f = capture(mode)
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
    if (
      ["ignore-generation", "ignore-marker", "ignore-storage"].includes(fault)
    ) {
      const pattern =
        fault === "ignore-generation"
          ? "managed_service_generation"
          : fault === "ignore-storage"
            ? "standby-storage:*"
            : "standby-maintenance:*"
      db.exec(`CREATE TRIGGER ignore_write BEFORE INSERT ON app_settings
        WHEN NEW.key GLOB '${pattern}' BEGIN SELECT RAISE(IGNORE); END`)
    }
    db.close()
  }
  if (mode === "personal") {
    const home = join(f.root, "a", "alice-home")
    linkSync(join(home, "marker"), join(home, "second"))
    symlinkSync("../alice-tools/marker", join(home, "pointer"))
  }
  await seed?.(f)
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

export async function storageFixture(
  mode: "personal" | "managed" = "managed",
  seed?: Parameters<typeof standbyFixture>[3],
) {
  const f = await standbyFixture(true, "", mode, seed)
  f.receive()
  await handoffStandby(
    f.receiveArgs,
    async (_, r) => `${observation(r, "transferred")}\n`,
    f.id,
  )
  async function promote() {
    f.receive({
      action: "promote-and-rotate",
      witness: { ...f.plan.witness, identity: join(f.host, "promote") },
    })
    await promoteStandby(
      [f.file],
      async (_, r) => `${observation(r, "maintenance")}\n`,
      f.id,
    )
  }
  const destination = join(f.dir, "disk")
  mkdirSync(destination, { mode: 0o700 })
  const path = join(f.dir, "node")
  const plan = {
    action: "stage-node",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 120000,
    target: f.target,
    handoff: f.plan.handoff,
    node: "a",
    destination,
    directoryId: privateDirectory(destination),
  }
  function run(changes: Record<string, unknown> = {}, id = f.id) {
    writeFileSync(path, JSON.stringify({ ...plan, ...changes }), {
      mode: 0o600,
    })
    return restoreNodeStorage([path, f.path], id)
  }
  return {
    ...f,
    plan,
    promote,
    destination,
    run,
    nodePath: path,
    control: join(f.target, "control"),
    output: join(destination, "a"),
  }
}
