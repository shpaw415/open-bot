import { Database } from "bun:sqlite"
import { expect, spyOn } from "bun:test"
import { join } from "node:path"
import {
  pluginDatabasePath,
  workerLedgerId,
} from "../../apps/control/src/plugin-db"
import {
  fixture,
  required,
} from "../../apps/control/src/workers/fixtures.test-support"
import {
  management,
  otherCookie,
  ref,
} from "../../apps/control/src/workers/listener.test-support"
import { digest } from "../../apps/control/src/workers/placement"
import type { Listener } from "../../apps/control/src/workers/room.test-support"
import { report } from "../../apps/control/src/workers/sdk.test-support"
import { pauseWorkerSnapshot } from "../../packages/db/src"
import type { Edge } from "./proxy"
import { withSite } from "./site"

export type Placement = "dedicated" | "shared"
export type Sender = { path: string; secret: string }
const lost = "lost-ack"
export function send(
  edge: Edge,
  sender: Sender,
  id: string,
  body: unknown,
  drop = false,
) {
  return edge.request(sender.path, {
    method: "POST",
    body: JSON.stringify(body),
    drop,
    headers: {
      "content-type": "application/json",
      "x-open-bot-event-id": id,
      ...(sender.secret ? { "x-open-bot-worker-secret": sender.secret } : {}),
    },
  })
}

function ledger(h: Listener, account: string, legacy = false) {
  const id = required(
    h.db.installedPlugin(account, legacy ? "order-ledger" : "station-log"),
  ).id
  const db = new Database(pluginDatabasePath(account, workerLedgerId(id)), {
    readonly: true,
  })
  try {
    const table = legacy ? "orders" : "observations"
    const rows = db.query(`SELECT * FROM ${table}`).all() as Array<
      Record<string, unknown>
    >
    const log = db
      .query(
        "SELECT changes, receipt FROM _ob_log LEFT JOIN _ob_worker_deliveries USING(seq) WHERE actor='worker'",
      )
      .all() as Array<{ changes: string; receipt: string }>
    expect(log.length).toBe(rows.length)
    for (const row of rows) {
      const entry = required(
        log.find((change) => change.receipt === row.receipt),
      )
      expect(JSON.parse(entry.changes)).toMatchObject([
        { t: table, k: [row.receipt], r: row },
      ])
    }
    return rows
  } finally {
    db.close()
  }
}

async function privateEvidence(h: Listener, ...secrets: string[]) {
  const copy = join(h.dir, "paused.sqlite")
  const sql = new Database(h.db.objects.path)
  try {
    sql.run("VACUUM INTO ?", [copy])
  } finally {
    sql.close()
  }
  pauseWorkerSnapshot(copy)
  const backup = new Database(copy, { readonly: true })
  try {
    expect(backup.query("SELECT 1 FROM worker_grants").all()).toHaveLength(0)
    expect(
      backup
        .query(
          "SELECT 1 FROM worker_deployments WHERE authority IS NOT NULL OR endpoint_digest IS NOT NULL",
        )
        .all(),
    ).toHaveLength(0)
  } finally {
    backup.close()
  }
  const bytes = Buffer.from(await Bun.file(copy).bytes())
  await Bun.file(copy).delete()
  const trace = JSON.stringify([h.audit.recent(), await h.state()])
  for (const secret of secrets) {
    expect(/^[a-f0-9]{64}$/.test(secret)).toBeTrue()
    expect(bytes.includes(secret) || trace.includes(secret)).toBeFalse()
  }
}

export function cli() {
  return ["sensor-hook", "station-log"].flatMap((kind) => {
    const result = Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      "scripts/plugin-dev.ts",
      "test",
      `examples/workers/${kind}`,
    ])
    expect(result.exitCode).toBe(0)
    const data = JSON.parse(result.stdout.toString())
    expect(data).toMatchObject({
      ok: true,
      mode: "worker",
      deployment: "disabled",
      pluginId: kind,
    })
    return data.requiresOwnerGrant as string[]
  })
}

export async function deliver(
  h: Listener,
  edge: Edge,
  account: string,
  placement: Placement,
  grants: string[],
) {
  for (const kind of ["sensor-hook", "station-log"])
    fixture(h.db, kind, undefined, account)
  let sent: Sender | undefined
  let receipt = ""
  await withSite(h, edge, account, async (notes) => {
    const sender: Sender = await edge.browser({ account, placement, grants })
    sent = sender
    const hook = required(
      (await h.state()).installed.find((i) => i.plugin === "sensor-hook"),
    )
    const route = required(hook.route)
    expect(route.path).toBe(sender.path)
    expect(route.grant?.provider.plugin).toBe("station-log")
    expect(hook.placement?.peers).toEqual(
      placement === "shared" ? ["station-log"] : [],
    )
    const { secret, path } = sender
    const dispatch = spyOn(h.service, "dispatch")
    try {
      for (const invalid of [
        { secret: "", path },
        { secret: "a".repeat(64), path },
        { secret, path: `${path}-wrong` },
      ])
        expect((await send(edge, invalid, "bad", report)).status).toBe(404)
      expect(
        (
          await edge.request(path, {
            headers: { "x-open-bot-worker-secret": secret },
          })
        ).status,
      ).toBe(405)
      expect((await send(edge, sender, "invalid event", report)).status).toBe(
        400,
      )
      expect(
        (await send(edge, sender, "bad", { ...report, connected: 1 })).status,
      ).toBe(400)
      expect(dispatch).not.toHaveBeenCalled()
      const [response] = await Promise.all([
        send(edge, sender, "first", report),
        notes(),
      ])
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(Object.keys(body)).toEqual(["receipt"])
      expect(body.receipt).toMatch(/^[a-f0-9]{64}$/)
      expect(dispatch.mock.calls.map((c) => c[1])).toEqual([
        report,
        { station: "unit-4", temperature: -12, online: true },
      ])
      // The site competes for the same account budget and can evict an idle runner.
      const first = required(
        h.audit.recent().find((e) => e.trigger === "order" && e.status === 200),
      )
      expect(first.starts).toBe(placement === "shared" ? 1 : 2)
      const sample = required((await h.state()).operations)
      expect(sample.calls).toBeGreaterThanOrEqual(2)
      expect(sample.starts).toBeGreaterThanOrEqual(first.starts)
      expect(sample.groups).toBe(first.starts)
      expect(sample.reservations).toBeGreaterThan(0)
      expect(sample.reservedMiB).toBe(sample.reservations * 512)
      if (sample.workingBytes !== null)
        expect(sample.workingBytes).toBeGreaterThan(0)
      expect(sample.storage.ledgerBytes).toBeGreaterThan(0)
      for (const value of [
        sender.secret,
        body.receipt,
        account,
        "station-log",
        "unit-4",
        required(route.grant).id,
      ])
        expect(JSON.stringify(sample).includes(value)).toBeFalse()
      expect(ledger(h, account)).toMatchObject([
        {
          station: "UNIT-4",
          temperature: -12,
          online: 1,
          receipt: body.receipt,
        },
      ])
      expect((await edge.browser({ receipt: body.receipt })).history).toBeTrue()
      expect(
        (await edge.request(management, { headers: { cookie: otherCookie } }))
          .status,
      ).toBe(404)
      const denied = await h.post(
        { op: "receipts", target: ref(hook), grant: required(route.grant).id },
        { cookie: otherCookie },
      )
      expect(denied.status).toBe(404)
      expect((await send(edge, sender, lost, report, true)).type).toBe("error")
      const rows = ledger(h, account)
      expect(rows).toHaveLength(2)
      receipt = String(
        required(rows.find((row) => row.receipt !== body.receipt)).receipt,
      )
      expect(
        JSON.stringify(dispatch.mock.calls.map((c) => c[1])).includes(secret),
      ).toBeFalse()
      await privateEvidence(h, secret)
    } finally {
      dispatch.mockRestore()
    }
  })
  return { sender: required(sent), receipt }
}

// Recreate the previous ledger layout in this disposable orders-only database.
// Persist both independent legacy hashes before applying the real migration.
export async function legacyDelivery(h: Listener, edge: Edge, account: string) {
  await edge.start(required(h.port))
  const first = await h.activate()
  const { secret } = await h.run({ op: "rotate", target: ref(first) })
  const hook = await h.intake(),
    target = ref(hook),
    provider = required(hook.route?.providers[0])
  await h.run({ op: "bind", target, provider })
  const grant = required((await h.intake()).route?.grant).id
  await h.run({ op: "share", target, provider, grant })
  const sender = { secret, path: required(hook.route).path }
  expect(
    (await send(edge, sender, lost, { id: "sample", amount: 2 }, true)).type,
  ).toBe("error")
  const installation = required(h.db.installedPlugin(account, hook.plugin)).id
  const receipt = digest(
    JSON.stringify([account, installation, "POST", "/orders", lost]),
  )
  expect(ledger(h, account, true)).toEqual([
    {
      receipt,
      id: "sample",
      amount: 2,
      fingerprint: digest(JSON.stringify(["sample", 2])),
    },
  ])
  return { sender, receipt }
}

export function beforeLedgerMigration(file: string) {
  const db = new Database(file, { readwrite: true, create: false })
  try {
    expect(db.query("SELECT contract FROM worker_ledgers").all()).toEqual([
      { contract: "orders.v1" },
    ])
    // Restore the complete pre-0056 layout. Leaving a later journal entry
    // would cause the migrator to skip the ledger upgrade.
    db.exec(`DROP TRIGGER worker_room_version_guard;
      DROP TRIGGER worker_room_event_guard;
      ALTER TABLE worker_room_log_v1 DROP COLUMN peak;
      ALTER TABLE worker_rooms_v1 DROP COLUMN peak;
      ALTER TABLE worker_rooms_v1 DROP COLUMN state_version;
      ALTER TABLE worker_rooms_v1 DROP COLUMN can_decrement;
      ALTER TABLE worker_ledgers DROP COLUMN contract;`)
    expect(
      db.run("DELETE FROM __drizzle_migrations WHERE created_at>=1797829234061")
        .changes,
    ).toBe(2)
  } finally {
    db.close()
  }
}

export async function replay(
  h: Listener,
  edge: Edge,
  account: string,
  delivery: { sender: Sender; receipt: string },
  legacy = false,
) {
  const { sender, receipt } = delivery
  if (legacy) {
    const db = new Database(h.db.objects.path, { readonly: true })
    try {
      expect(db.query("SELECT contract FROM worker_ledgers").all()).toEqual([
        { contract: "orders.v1" },
      ])
    } finally {
      db.close()
    }
  }
  const body = legacy
    ? { amount: 2, id: "sample" }
    : { connected: true, degrees: -12, device: report.device }
  const responses = await Promise.all(
    Array.from({ length: 16 }, () => send(edge, sender, lost, body)),
  )
  for (const response of responses) {
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ receipt })
  }
  const audit = h.audit.recent().filter((e) => e.trigger === "order")
  expect(audit).toHaveLength(16)
  expect(
    audit.every((e) => !e.depth && !e.starts && e.commitMs === undefined),
  ).toBeTrue()
  expect(
    (
      await send(
        edge,
        sender,
        lost,
        legacy ? { ...body, amount: 3 } : { ...body, connected: false },
      )
    ).status,
  ).toBe(409)
  const rows = ledger(h, account, legacy)
  expect(rows).toHaveLength(legacy ? 1 : 2)
  expect(rows.filter((row) => row.receipt === receipt)).toHaveLength(1)
  const hook = await h.intake()
  const rotated = await h.run({ op: "rotate", target: ref(hook) })
  await privateEvidence(h, sender.secret, rotated.secret)
  expect((await send(edge, sender, lost, body)).status).toBe(404)
  expect((await h.intake()).route?.grant).toBeUndefined()
}
