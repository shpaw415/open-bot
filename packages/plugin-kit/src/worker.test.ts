import { expect, expectTypeOf, test } from "bun:test"
import renderer from "../../../examples/chat-renderers/open-bot.plugin.json"
import invoicing from "../../../examples/plugin-services/invoicing/open-bot.plugin.json"
import intake from "../../../examples/workers/intake/open-bot.plugin.json"
import ledger from "../../../examples/workers/ledger/open-bot.plugin.json"
import counter from "../../../examples/workers/room-counter/open-bot.plugin.json"
import type counterHandler from "../../../examples/workers/room-counter/worker"
import sensor from "../../../examples/workers/sensor-hook/open-bot.plugin.json"
import type receive from "../../../examples/workers/sensor-hook/worker"
import station from "../../../examples/workers/station-log/open-bot.plugin.json"
import type save from "../../../examples/workers/station-log/worker"
import schema from "../schema/open-bot.plugin.schema.json"
import type { ManifestIssue, PluginManifest } from "./manifest"
import {
  parsePluginManifest,
  pluginPermissionSummary,
  validatePluginManifest,
} from "./manifest"
import { unknownManifestFields } from "./unknown-fields"
import type { WorkerReceiptHandler, WorkerWebhookHandler } from "./worker"
import {
  matchesWorkerValue,
  type WorkerBindings,
  type WorkerObjectBindings,
  type WorkerObjectInput,
  type WorkerObjectProposal,
  type WorkerShape,
  type WorkerValue,
  workerDescriptor,
  workerMethodMatches,
} from "./worker"
import { validateWorker } from "./worker-validation"

const check = (value: unknown) =>
  parsePluginManifest(JSON.stringify(value), "author")
test("order Worker contracts round-trip only for authoring", () => {
  for (const fixture of [intake, ledger]) {
    const parsed = check(fixture)
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
    expect(check(parsed.manifest)).toEqual(parsed)
    expect<unknown>(parsed.manifest.worker).toEqual(fixture.worker)
    expect(validatePluginManifest(fixture).ok).toBe(false)
    expect(parsePluginManifest(JSON.stringify(parsed.manifest)).ok).toBe(false)
    const summary = pluginPermissionSummary(parsed.manifest).join(" ")
    expect(summary).toContain("orders.v1")
    expect(summary).toContain(
      fixture === intake ? "POST /orders" : "database.receipt",
    )
    expect(summary).not.toContain("into the desktop")
    expect(summary).not.toContain("browser")
  }
})
test("the room example matches the generated bindings and requires explicit grants", () => {
  const parsed = check(counter)
  if (!parsed.ok || !parsed.manifest.worker?.objects)
    throw Error("invalid fixture")
  expect(check(parsed.manifest)).toEqual(parsed)
  expect(validatePluginManifest(counter).ok).toBe(false)
  expect(parsePluginManifest(JSON.stringify(parsed.manifest)).ok).toBe(false)
  const descriptor = workerDescriptor(parsed.manifest.worker)
  expect<unknown>(descriptor.objects).toEqual(counter.worker.objects)
  expect(descriptor.routes).toHaveLength(0)
  const summary = pluginPermissionSummary(parsed.manifest).join(" ")
  expect(summary).toContain("rooms.v1 via ROOMS")
  expect(summary).toContain("room membership, increment and alarm grants")
  type Env = WorkerObjectBindings<typeof descriptor.objects>
  expectTypeOf<typeof counterHandler>().toMatchTypeOf<
    (input: WorkerObjectInput, env: Env) => WorkerObjectProposal
  >()
})
test("the room namespace is closed and exclusive", () => {
  const w = counter.worker
  const room = w.objects[0]
  const declaration = schema.properties.worker.properties.objects.items
  expect([...declaration.required].sort()).toEqual(Object.keys(room).sort())
  expect(declaration.oneOf[0].const).toEqual(room)
  expect(check({ ...counter, dashboard: ledger.dashboard }).ok).toBe(false)
  for (const patch of [
    { triggers: intake.worker.triggers },
    { imports: intake.worker.imports },
    { exports: ledger.worker.exports },
    ...[
      null,
      [],
      [null],
      [room, room],
      ...[
        { binding: "OTHER" },
        { namespace: "other" },
        { version: 2 },
        { methods: [] },
        { methods: ["increment", "delete"] },
        { alarms: false },
        { alarms: undefined },
        { membership: true },
        { grants: ["admin"] },
      ].map((p) => [{ ...room, ...p }]),
    ].map((objects) => ({ objects })),
  ])
    expect(
      check({ ...counter, worker: { ...w, ...patch } }).ok,
      JSON.stringify(patch),
    ).toBe(false)
})
test("desktop services and dependencies stay separate from Worker authoring", () => {
  const dependencies = { accounting: "^3.0.0" }
  const desktop = { ...invoicing, dependencies }
  const parsed = validatePluginManifest(desktop)
  if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
  expect(check(parsed.manifest)).toEqual(parsed)
  expect<unknown>(parsed.manifest.services).toEqual(invoicing.services)
  expect(parsed.manifest.dependencies).toEqual(dependencies)
  const dependencyOnly = {
    ...renderer,
    compatibility: intake.compatibility,
    dependencies,
  }
  expect(validatePluginManifest(dependencyOnly).ok).toBe(true)
  expect(
    validatePluginManifest({ ...desktop, compatibility: intake.compatibility })
      .ok,
  ).toBe(false)
  for (const patch of [
    { dependencies },
    { optionalDependencies: dependencies },
    { services: invoicing.services },
    { compatibility: invoicing.compatibility },
  ]) {
    expect(check({ ...intake, ...patch }).ok).toBe(false)
    expect(validatePluginManifest({ ...intake, ...patch }).ok).toBe(false)
  }
})

test("renderer API 1.2 remains available without opening Worker installation", () => {
  expect(validatePluginManifest(renderer).ok).toBe(true)
  expect(check(renderer).ok).toBe(true)
  const mixed = { ...intake, chat: renderer.chat }
  expect(check(mixed).ok).toBe(false)
  const issues: ManifestIssue[] = []
  expect(validateWorker(mixed, issues)).toBeUndefined()
  expect(issues.map((issue) => issue.path)).toContain("chat")
  const old = { ...intake, compatibility: { minApiVersion: "1.2.0" } }
  expect(validatePluginManifest(old).ok).toBe(false)
  expect(check(old).ok).toBe(false)
})

test("Worker contracts reject mixed privileges, unavailable bindings and unsafe entries", () => {
  const w = intake.worker,
    file = intake.files[0],
    route = w.triggers[0],
    imp = w.imports[0]
  for (const patch of [
    { compatibility: undefined },
    { compatibility: { minApiVersion: "1.1.0" } },
    { compatibility: { minApiVersion: "1.4.0" } },
    { permissions: { voice: true } },
    { setup: { commands: ["true"] } },
    { dashboard: { pages: { entry: file.name } } },
    { dashboard: { tabs: [] } },
    { opencode: {} },
    { cron: [] },
    { files: [] },
    { files: [{ ...file, exec: true }] },
    { files: [{ ...file, exec: undefined }] },
    { files: [{ ...file, vendored: {} }] },
    { files: [file, { ...file, name: "other.ts", source: "other.ts" }] },
    ...[
      null,
      {},
      { entry: "worker.ts" },
      { ...w, entry: "missing.ts" },
      { ...w, imports: [imp, imp] },
      { ...w, imports: [] },
      {
        ...w,
        imports: [{ ...imp, methods: [...imp.methods, ...imp.methods] }],
      },
      { ...w, triggers: [route, route] },
      ...[
        { binding: "MAIL" },
        { operation: "read" },
        { method: "GET" },
        { path: "/../orders" },
        { kind: "socket" },
      ].map((p) => ({ ...w, triggers: [{ ...route, ...p }] })),
    ].map((worker) => ({ worker })),
  ])
    expect(check({ ...intake, ...patch }).ok, JSON.stringify(patch)).toBe(false)
})
test("the receipt effect requires its own database and strict method schemas", () => {
  const service = ledger.worker.exports[0],
    method = service.methods[0]
  const withMethod = (patch: object) => ({
    ...ledger,
    worker: {
      ...ledger.worker,
      exports: [{ ...service, methods: [{ ...method, ...patch }] }],
    },
  })
  expect(check({ ...ledger, dashboard: undefined }).ok).toBe(false)
  expect(
    check({ ...ledger, worker: undefined, compatibility: undefined }).ok,
  ).toBe(false)
  for (const patch of [
    { effect: "shell" },
    { table: "other" },
    { name: "constructor" },
    { request: { id: "any" } },
    { response: {} },
    { request: { constructor: "string" } },
    {
      request: Object.fromEntries(
        Array.from({ length: 17 }, (_, i) => [`a${i}`, "string"]),
      ),
    },
    { sql: "select 1" },
  ])
    expect(check(withMethod(patch)).ok, JSON.stringify(patch)).toBe(false)
  expect(
    unknownManifestFields(withMethod({ sql: "x" })).map((i) => i.path),
  ).toEqual(["worker.exports[0].methods[0].sql"])
})

test("the two descriptors agree on the wire contract, with no implicit widening", () => {
  const describe = (value: unknown) => {
    const parsed = check(value)
    if (!parsed.ok || !parsed.manifest.worker) throw Error("invalid fixture")
    return workerDescriptor(parsed.manifest.worker)
  }
  const target = describe(intake).routes[0].target
  const service = describe(ledger).services[0]
  expect(workerMethodMatches(target, service)).toBe(true)
  for (const patch of [
    { name: "other" },
    { interface: "orders.v2" },
    { request: { id: "string" } as const },
    { response: { ok: "boolean" } as const },
  ]) {
    expect(workerMethodMatches(target, { ...service, ...patch })).toBe(false)
  }
  const valid = { id: "a", amount: 1 }
  expect(matchesWorkerValue(target.request, valid)).toBe(true)
  for (const input of [
    null,
    [],
    {},
    { id: "x" },
    { ...valid, extra: true },
    { ...valid, amount: 1.1 },
    { ...valid, amount: 2 ** 53 },
    { ...valid, id: "é".repeat(513) },
  ])
    expect(matchesWorkerValue(target.request, input)).toBe(false)
  const imports = [
    {
      binding: "LEDGER",
      interface: "orders.v1",
      methods: [
        {
          name: "record",
          request: { id: "string", amount: "integer" },
          response: { receipt: "string" },
        },
      ],
    },
  ] as const
  type Env = WorkerBindings<typeof imports>
  expectTypeOf<Parameters<Env["LEDGER"]["record"]>[0]>().toEqualTypeOf<{
    readonly id: string
    readonly amount: number
  }>()
  expectTypeOf<WorkerValue<WorkerShape>[string]>().toEqualTypeOf<
    string | number | boolean
  >()
})

test("unvalidated marketplace data cannot hide desktop permissions", () => {
  const raw = {
    ...intake,
    worker: { triggers: [{}] },
    services: { imports: [{}] },
    setup: { commands: ["true"] },
  } as unknown as PluginManifest
  const summary = pluginPermissionSummary(raw).join(" ")
  expect(summary).toContain("Invalid service declaration")
  expect(summary).toContain("Invalid Worker declaration")
  expect(summary).toContain("shell command")
})

test("the sensor SDK keeps webhook input, verifier and private service separate", () => {
  type Input = { device: "string"; degrees: "integer"; connected: "boolean" }
  type Request = {
    station: "string"
    temperature: "integer"
    online: "boolean"
  }
  type Method = {
    name: "observe"
    request: Request
    response: { receipt: "string" }
  }
  expectTypeOf<typeof receive>().toMatchTypeOf<
    WorkerWebhookHandler<Input, "LOG", Method>
  >()
  expectTypeOf<typeof save>().toMatchTypeOf<WorkerReceiptHandler<Request>>()
  for (const file of [sensor, station]) {
    const result = check(file)
    if (!result.ok) throw Error("Invalid SDK starter")
    expect(validatePluginManifest(file).ok).toBeFalse()
    expect(check(result.manifest)).toEqual(result)
    const text = pluginPermissionSummary(result.manifest).join(" ")
    expect(text).toContain(
      file === sensor ? "SENSOR_TOKEN (verify only)" : "observations",
    )
  }
  const worker = sensor.worker
  for (const patch of [
    { secret: "LOG" },
    { secret: "not-a-binding" },
    { input: {} },
    { input: { a: "float" } },
    { token: "secret" },
  ]) {
    expect(
      check({
        ...sensor,
        worker: { ...worker, triggers: [{ ...worker.triggers[0], ...patch }] },
      }).ok,
    ).toBeFalse()
  }
})
