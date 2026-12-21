// Authoring contract only. Neither a route nor an import is a grant.

import type { WorkerSocket } from "./worker-room"

export * from "./worker-room"

export const WORKER_API_VERSION = "1.3.0"
export const WORKER_FIELDS_MAX = 16
export const WORKER_ITEMS_MAX = 8
export const WORKER_STRING_BYTES = 1024
export const WORKER_ENTRY = /^[a-z0-9][a-z0-9._-]{0,60}\.(js|ts)$/
export const WORKER_BINDING = /^[A-Z][A-Z0-9_]{0,31}$/
export const WORKER_INTERFACE = /^[a-z][a-z0-9-]{0,31}\.v[1-9][0-9]{0,3}$/
export const WORKER_NAME = /^[a-z][a-zA-Z0-9_]{0,31}$/
export const WORKER_PATH = /^\/[a-z][a-z0-9-]{0,62}$/

export type WorkerShape = Record<string, "string" | "integer" | "boolean">
export type WorkerValue<S extends WorkerShape> = {
  [K in keyof S]: { string: string; integer: number; boolean: boolean }[S[K]]
}
export type WorkerMethod = {
  name: string
  request: WorkerShape
  response: WorkerShape
}
export type WorkerExport = WorkerMethod & {
  effect: "database.receipt"
  table: string
}
export type WorkerImport = {
  binding: string
  interface: string
  methods: readonly WorkerMethod[]
}
export type WorkerService = { interface: string; methods: WorkerExport[] }
// The pilot supports one namespace with two closed state versions. The host
// selects the authorized room and passes a fresh snapshot for each invocation.
export type WorkerObject = {
  binding: "ROOMS"
  namespace: "rooms"
  alarms: true
} & (
  | { version: 1; methods: readonly ["increment"] }
  | { version: 2; methods: readonly ["increment", "decrement"] }
)
export type WorkerObjectInput = {
  room: string
  count: number
  amount: number
  alarm: boolean
}
export type WorkerObjectInputV2 = WorkerObjectInput & {
  version: 2
  peak: number
  method: "increment" | "decrement" | "reset"
  alarms: boolean
}
export type WorkerObjectChange = {
  count: number
  /** For commands, -1 preserves an alarm, 0 cancels it, and 1,000–86,400,000 replaces it. */
  alarmMs: number
}
export type WorkerObjectProposal = WorkerObjectChange & {
  effect: "object.commit"
}
export type WorkerObjectBindings<O extends readonly WorkerObject[]> = {
  [Object in O[number] as Object["binding"]]: {
    getByName(name: string): {
      commit(change: WorkerObjectChange): WorkerObjectProposal
    }
  }
}
export type WorkerTrigger = {
  kind: "webhook"
  /** Host-only credential name. The handler never receives the header. */
  secret?: string
  /** Ingress defaults to the selected method request. */
  input?: WorkerShape
  method: "POST"
  path: string
  binding: string
  operation: string
}
export type PluginWorker = { entry: string } & (
  | {
      objects: readonly [WorkerObject]
      socket?: WorkerSocket
      imports?: never
      triggers?: never
      exports?: never
    }
  | {
      objects?: never
      socket?: never
      imports?: WorkerImport[]
      triggers?: WorkerTrigger[]
      exports?: WorkerService[]
    }
)

// A handler returns one proposed action. Control supplies its identity and
// checks the selected method and arguments before doing anything.
export type WorkerCall<
  T,
  B extends string = string,
  M extends string = string,
> = {
  binding: B
  operation: M
  input: T
}
export type WorkerReceipt<T> = { effect: "database.receipt"; row: T }
export type WorkerProvider<T> = { receipt(row: T): WorkerReceipt<T> }
export type WorkerBindings<I extends readonly WorkerImport[]> = {
  [Service in I[number] as Service["binding"]]: {
    [M in Service["methods"][number] as M["name"]]: (
      input: WorkerValue<M["request"]>,
    ) => WorkerCall<WorkerValue<M["request"]>, Service["binding"], M["name"]>
  }
}

/** Check standalone handlers against the declared method and wire shapes. */
export type WorkerWebhookHandler<
  Input extends WorkerShape,
  Binding extends string,
  Method extends WorkerMethod,
> = (
  input: WorkerValue<Input>,
  env: {
    [Key in Binding]: {
      [Op in Method["name"]]: (
        value: WorkerValue<Method["request"]>,
      ) => WorkerCall<WorkerValue<Method["request"]>, Binding, Op>
    }
  },
) => WorkerCall<WorkerValue<Method["request"]>, Binding, Method["name"]>

export type WorkerReceiptHandler<Request extends WorkerShape> = (
  input: WorkerValue<Request>,
  env: WorkerProvider<WorkerValue<Request>>,
) => WorkerReceipt<WorkerValue<Request>>

function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}
export function isWorkerShape(v: unknown): v is WorkerShape {
  if (!record(v)) return false
  const fields = Object.entries(v)
  return (
    fields.length > 0 &&
    fields.length <= WORKER_FIELDS_MAX &&
    fields.every(
      ([key, type]) =>
        WORKER_NAME.test(key) &&
        !Object.hasOwn(Object.prototype, key) &&
        (type === "string" || type === "integer" || type === "boolean"),
    )
  )
}

export function matchesWorkerValue<S extends WorkerShape>(
  schema: S,
  input: unknown,
): input is WorkerValue<S> {
  if (
    !record(input) ||
    !isWorkerShape(schema) ||
    Object.keys(input).length !== Object.keys(schema).length
  )
    return false
  return Object.entries(schema).every(([name, type]) => {
    if (!Object.hasOwn(input, name)) return false
    const value = input[name]
    if (type === "integer") return Number.isSafeInteger(value)
    if (type === "boolean") return typeof value === "boolean"
    return (
      typeof value === "string" &&
      value.length <= WORKER_STRING_BYTES &&
      new TextEncoder().encode(value).length <= WORKER_STRING_BYTES
    )
  })
}

// Bind by exact version, operation and closed wire shapes, independent of field order.
// This establishes compatibility only. An owner must grant the specific binding.
export function workerMethodMatches(
  requested: WorkerMethod & { interface: string },
  provided: WorkerMethod & { interface: string },
): boolean {
  function same(a: WorkerShape, b: WorkerShape) {
    return (
      Object.keys(a).length === Object.keys(b).length &&
      Object.entries(a).every(
        ([key, type]) => Object.hasOwn(b, key) && b[key] === type,
      )
    )
  }
  return (
    requested.interface === provided.interface &&
    requested.name === provided.name &&
    same(requested.request, provided.request) &&
    same(requested.response, provided.response)
  )
}

export function workerDescriptor(worker: PluginWorker) {
  const imports = (worker.imports ?? []).flatMap((service) =>
    service.methods.map((method) => ({
      binding: service.binding,
      interface: service.interface,
      ...method,
    })),
  )
  const routes = (worker.triggers ?? []).map((trigger) => {
    const target = imports.find(
      (m) => m.binding === trigger.binding && m.name === trigger.operation,
    )
    if (!target) throw new Error("Unresolved Worker trigger")
    return { ...trigger, target }
  })
  const services = (worker.exports ?? []).flatMap((service) =>
    service.methods.map((method) => ({
      interface: service.interface,
      ...method,
    })),
  )
  return {
    entry: worker.entry,
    routes,
    imports,
    services,
    objects: worker.objects ?? [],
    ...(worker.socket ? { socket: worker.socket } : {}),
  }
}

export function workerPermissionSummary(worker: PluginWorker): string[] {
  const { routes, imports, services, objects, socket } =
    workerDescriptor(worker)
  return [
    "Worker preview only. Deployment is disabled.",
    ...objects.map((o) =>
      o.version === 2
        ? `Persistent occupancy rooms.v2 via ${o.binding} (count and peak, membership, increment, optional decrement and reset alarm)`
        : `Persistent room counter ${o.namespace}.v${o.version} via ${o.binding} (requires room membership, increment and alarm grants)`,
    ),
    ...(socket
      ? [
          `Owner-only WebSocket ${socket.path} · ${socket.protocol} via ${socket.binding} (${socket.protocol === "openbot.rooms.v2" ? "increment, authorized decrement and replay count and peak" : "increment and replay count events"} in approved rooms)`,
        ]
      : []),
    ...routes.map(
      (r) =>
        `Authenticated ${r.method} ${r.path} → ${r.binding}.${r.operation}${r.secret ? ` · ${r.secret} (verify only)` : ""}`,
    ),
    ...imports.map(
      (m) =>
        `Requests ${m.interface}.${m.name} via ${m.binding} (requires a separate grant)`,
    ),
    ...services.map(
      (m) => `Provides ${m.interface}.${m.name} with ${m.effect} on ${m.table}`,
    ),
  ]
}
