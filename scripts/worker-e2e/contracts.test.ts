import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import sensor from "../../examples/workers/sensor-hook/open-bot.plugin.json"
import { parsePluginManifest } from "../../packages/plugin-kit/src/manifest"
import { workerDescriptor } from "../../packages/plugin-kit/src/worker"
import { asserted, checkPrivateOutput, measurements } from "./evidence"

function projects(kind: "sites" | "workers", file: string) {
  const root = join(import.meta.dir, "../../examples", kind)
  return readdirSync(root, { withFileTypes: true })
    .filter((f) => f.isDirectory())
    .map((f) => ({
      name: f.name,
      raw: readFileSync(join(root, f.name, file), "utf8"),
    }))
}

// A new starter, route, method or grant must have a corresponding journey.
// Enumerate actual manifests, not just the fixtures imported by a test.
test("every example binding has an explicit Worker journey", () => {
  const actual: string[] = []
  for (const { name, raw } of projects("workers", "open-bot.plugin.json")) {
    const result = parsePluginManifest(raw, "author")
    if (!result.ok || !result.manifest.worker)
      throw Error("Invalid Worker example")
    const d = workerDescriptor(result.manifest.worker)
    for (const r of d.routes)
      actual.push(
        `${name} ${r.method} ${r.path} ${r.secret ?? "legacy"} ${r.binding}.${r.operation}`,
      )
    for (const i of d.imports)
      actual.push(`${name} ${i.binding} ${i.interface}.${i.name}`)
    for (const m of d.services)
      actual.push(`${name} ${m.interface}.${m.name} ${m.effect} ${m.table}`)
    for (const o of d.objects)
      actual.push(
        `${name} ${o.binding} ${o.namespace}.v${o.version} ${o.methods.join(",")} alarms=${o.alarms}`,
      )
    if (d.socket)
      actual.push(
        `${name} ${d.socket.path} ${d.socket.binding} ${d.socket.protocol}`,
      )
  }
  expect(actual.sort()).toEqual(
    [
      "sensor-hook POST /readings SENSOR_TOKEN LOG.observe",
      "sensor-hook LOG telemetry.v1.observe",
      "station-log telemetry.v1.observe database.receipt observations",
      "intake POST /orders legacy LEDGER.record",
      "intake LEDGER orders.v1.record",
      "ledger orders.v1.record database.receipt orders",
      "room-counter ROOMS rooms.v1 increment alarms=true",
      "live-room ROOMS rooms.v1 increment alarms=true",
      "occupancy ROOMS rooms.v2 increment,decrement alarms=true",
      "occupancy /rooms ROOMS openbot.rooms.v2",
      "live-room /rooms ROOMS openbot.rooms.v1",
    ].sort(),
  )
  const sites = projects("sites", "open-bot.app.json")
    .map(({ name, raw }) => ({ name, ...JSON.parse(raw) }))
    .filter((s) => s.worker || s.bindings || s.sockets)
  expect(sites).toHaveLength(1)
  expect(sites[0].name).toBe("field-notes")
  expect(sites[0].bindings).toEqual({
    DB: { kind: "sqlite", access: "read" },
    ROOMS: { kind: "durableObject", namespace: "rooms" },
  })
  expect(sites[0].sockets).toEqual([
    { path: "/live", binding: "ROOMS", access: "member" },
  ])
  expect(sites[0].worker.routes).toEqual([
    {
      method: "GET",
      path: "/api/notes",
      handler: "listNotes",
      access: "public",
    },
    {
      method: "POST",
      path: "/api/search",
      handler: "search",
      access: "member",
    },
  ])
})

test("future Worker capabilities cannot be requested as ambient bindings", () => {
  for (const binding of ["AI", "MAIL", "TEAM_PACK", "DESKTOP"]) {
    const check = (worker: unknown) =>
      parsePluginManifest(JSON.stringify({ ...sensor, worker }), "author").ok
    expect(check({ ...sensor.worker, bindings: { [binding]: {} } })).toBeFalse()
    expect(
      check({
        ...sensor.worker,
        triggers: [{ ...sensor.worker.triggers[0], binding }],
      }),
    ).toBeFalse()
  }
})

test("missing, skipped or unasserted evidence cannot clear a required case", () => {
  const xml =
    '<testsuites tests="1" failures="0" skipped="0"><testcase name="test" assertions="1" /></testsuites>'
  expect(asserted(xml, ["test"])).toBe(1)
  for (const bad of [
    "",
    xml.replace('skipped="0"', 'skipped="1"'),
    xml.replace('assertions="1"', 'assertions="0"'),
    xml.replace('tests="1"', 'tests="2"'),
  ])
    expect(() => asserted(bad, ["test"])).toThrow()
  expect(() => asserted(xml, ["absent"])).toThrow()
  const rows = ["dedicated", "shared", "legacy"]
    .map((placement, i) =>
      JSON.stringify({
        phase: "awake",
        placement,
        commits: i === 2 ? 1 : 2,
        dispatches: i === 2 ? 2 : 4,
        starts: 2,
        wake: 0,
        elapsedMs: 20,
        commitMs: 2,
        unexpected: "private",
      }),
    )
    .join("\n")
  expect(JSON.stringify(measurements(rows, "awake"))).not.toContain("private")
  for (const bad of [
    "",
    rows.replace('"wake":0', '"wake":1'),
    rows.replace("legacy", "duplicate"),
  ])
    expect(() => measurements(bad, "awake")).toThrow()
})

test("captured output rejects credential material without disclosing it", () => {
  for (const input of [
    "ab".repeat(32),
    "ob_session=private",
    "__Host-ob_site=private",
  ]) {
    expect(() => checkPrivateOutput("ok", `diagnostic ${input}`)).toThrow(
      "Unexpected credential material in Worker diagnostics",
    )
  }
})
