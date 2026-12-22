import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
  isWorkerShape,
  matchesWorkerValue,
  WORKER_API_VERSION,
  WORKER_BINDING,
  WORKER_ENTRY,
  WORKER_NAME,
  type WorkerCall,
  type WorkerObjectProposal,
  type WorkerReceipt,
  type WorkerShape,
  type WorkerValue,
} from "@open-bot/plugin-kit/worker"
import { checkWorkerModule } from "../../../../packages/plugin-kit/src/worker-module"
import { workerLimits } from "./resources"

export const runtime = {
  edge: "1.83.0",
  adapter: 2,
  sdk: WORKER_API_VERSION,
  policy: 1,
} as const
export const unavailable = () => new Error("Worker unavailable")
export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex")

// Host records only. The adapter never takes a placement or authority from a manifest.
// The broker must recheck persisted authority before any effect.
export type Approval = {
  account: string
  installation: string
  revision: string
  authority: string
  digest: string
  entry: string
  source: string
  compiled?: string
  trust: "operator-approved-local"
  sharing?: string
  input: WorkerShape
  target:
    | { binding: string; operation: string; request: WorkerShape }
    | { effect: "database.receipt" }
    | { effect: "object.commit" }
    | { effect: "site.json" }
}
export type Placement = {
  siteOnly?: true
  account: string
  generation: string
  group?: string
  members: readonly Approval[]
}
type Value = WorkerValue<WorkerShape>
export type Proposal =
  | WorkerCall<Value>
  | WorkerReceipt<Value>
  | WorkerObjectProposal
  | { effect: "site.json"; value: object }

export const siteInput = {
  handler: "string",
  body: "string",
  data: "string",
} as const

export const objectInput = {
  room: "string",
  count: "integer",
  amount: "integer",
  alarm: "boolean",
} as const

export const objectInputV2 = {
  ...objectInput,
  version: "integer",
  peak: "integer",
  method: "string",
  alarms: "boolean",
} as const

function validObjectInput(
  shape: WorkerShape,
  value: unknown,
): value is WorkerValue<typeof objectInput> {
  if (!Object.hasOwn(shape, "version"))
    return matchesWorkerValue(objectInput, value)
  return (
    matchesWorkerValue(objectInputV2, value) &&
    value.version === 2 &&
    value.peak >= value.count &&
    (value.alarm
      ? value.alarms && value.method === "reset"
      : value.method === "increment" ||
        (value.method === "decrement" && value.count >= value.amount))
  )
}

// Only the host selects an entity, a delivery and a sequence. The same closed
// proposal applies to both incremental commands and explicit alarm grants.
export function objectProposal(value: unknown): WorkerObjectProposal {
  if (
    !matchesWorkerValue(
      { effect: "string", count: "integer", alarmMs: "integer" } as const,
      value,
    )
  )
    throw unavailable()
  const { effect, count, alarmMs } = value
  if (
    effect !== "object.commit" ||
    count < 0 ||
    (alarmMs !== -1 && alarmMs !== 0 && (alarmMs < 1000 || alarmMs > 86400000))
  )
    throw unavailable()
  return { effect, count, alarmMs }
}

export function compileModule(
  entry: string,
  source: string,
  compiled?: string,
) {
  checkWorkerModule(entry, Buffer.from(source))
  const loader = entry.endsWith(".ts") ? "ts" : "js"
  const output =
    compiled ?? new Bun.Transpiler({ loader }).transformSync(source)
  checkWorkerModule("handler.js", Buffer.from(output))
  return output
}

export function prepare(placement: Placement, image: string) {
  const { account, group, generation, members } = placement
  if (
    !account ||
    !generation ||
    !members.length ||
    members.length > workerLimits.members ||
    (group !== undefined && !group) ||
    (!group && members.length !== 1)
  )
    throw unavailable()
  const seen = new Set<string>()
  const slots = members.map((m) => {
    if (
      m.account !== account ||
      !m.installation ||
      !m.revision ||
      !m.authority ||
      m.trust !== "operator-approved-local" ||
      m.sharing !== group ||
      seen.has(m.installation) ||
      !WORKER_ENTRY.test(m.entry) ||
      digest(m.source) !== m.digest ||
      !isWorkerShape(m.input)
    )
      throw unavailable()
    seen.add(m.installation)
    const target = structuredClone(m.target)
    // Site responses are inert data. Neither plugins nor sites may join a
    // group in the other protocol, even when owned by the same account.
    const site = "effect" in target && target.effect === "site.json"
    if (
      site !== (placement.siteOnly === true) ||
      (site && Object.keys(target).length !== 1)
    )
      throw unavailable()
    if ("binding" in target) {
      if (
        !WORKER_BINDING.test(target.binding) ||
        !WORKER_NAME.test(target.operation) ||
        !isWorkerShape(target.request)
      )
        throw unavailable()
    } else if (target.effect === "site.json") {
      if (m.compiled !== undefined || !isDeepStrictEqual(m.input, siteInput))
        throw unavailable()
    } else if (target.effect === "object.commit") {
      if (
        !isDeepStrictEqual(m.input, objectInput) &&
        !isDeepStrictEqual(m.input, objectInputV2)
      )
        throw unavailable()
    } else if (target.effect !== "database.receipt") throw unavailable()
    const source = compileModule(m.entry, m.source, m.compiled)
    const key = digest(
      JSON.stringify([
        account,
        m.installation,
        m.digest,
        digest(source),
        m.revision,
        m.authority,
        m.input,
        target,
      ]),
    )
    return {
      installation: m.installation,
      input: structuredClone(m.input),
      target,
      key,
      source,
    }
  })
  const key = digest(
    JSON.stringify([
      runtime,
      image,
      account,
      group,
      generation,
      slots.map((s) => s.key),
    ]),
  )
  return { account, group, key, slots }
}
export type Prepared = ReturnType<typeof prepare>
type Slot = Prepared["slots"][number]

export function payload(slot: Slot, value: unknown) {
  const { target } = slot
  if ("effect" in target && target.effect === "site.json") {
    if (!value || typeof value !== "object" || Object.keys(value).length !== 3)
      throw unavailable()
    const { handler, body, data } = value as Record<string, unknown>
    if (
      typeof handler !== "string" ||
      !WORKER_NAME.test(handler) ||
      typeof body !== "string" ||
      Buffer.byteLength(body) > 8192 ||
      typeof data !== "string" ||
      Buffer.byteLength(data) > 8192
    )
      throw unavailable()
    return { input: { handler, body, data } }
  }
  if ("effect" in target && target.effect === "object.commit") {
    if (
      !validObjectInput(slot.input, value) ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(value.room) ||
      value.count < 0 ||
      (value.alarm
        ? value.amount !== 0
        : value.amount < 1 || value.amount > 1000)
    )
      throw unavailable()
    return { input: structuredClone(value), object: true }
  }
  if (!matchesWorkerValue(slot.input, value)) throw unavailable()
  const input = structuredClone(value)
  return "binding" in target
    ? { input, binding: target.binding, operation: target.operation }
    : { input }
}

// The supervisor already bounded the wire response. Check depth before
// serializing it again, and reject numbers that would silently become null.
function checkJson(value: unknown, depth: number) {
  if (depth > 16) throw unavailable()
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) checkJson(item, depth + 1)
  } else if (
    value !== null &&
    typeof value !== "string" &&
    typeof value !== "boolean" &&
    !Number.isFinite(value)
  )
    throw unavailable()
}

export function proposal(slot: Slot, value: unknown): Proposal {
  const { target } = slot
  if ("effect" in target && target.effect === "site.json") {
    if (!value || typeof value !== "object") throw unavailable()
    checkJson(value, 0)
    if (Buffer.byteLength(JSON.stringify(value)) > 16384) throw unavailable()
    return { effect: "site.json", value }
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw unavailable()
  const a = value as Record<string, unknown>
  if ("binding" in target) {
    if (
      Object.keys(a).length !== 3 ||
      a.binding !== target.binding ||
      a.operation !== target.operation ||
      !matchesWorkerValue(target.request, a.input)
    )
      throw unavailable()
    return {
      binding: target.binding,
      operation: target.operation,
      input: a.input,
    }
  }
  if (target.effect === "object.commit") return objectProposal(value)
  if (
    Object.keys(a).length !== 2 ||
    a.effect !== "database.receipt" ||
    !matchesWorkerValue(slot.input, a.row)
  )
    throw unavailable()
  return { effect: "database.receipt", row: a.row }
}
