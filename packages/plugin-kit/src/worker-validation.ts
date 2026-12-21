import type { ManifestIssue, PluginManifest } from "./manifest"
import {
  isWorkerShape,
  isWorkerSocket,
  type PluginWorker,
  ROOM_PROTOCOL,
  ROOM_PROTOCOL_V2,
  WORKER_API_VERSION,
  WORKER_BINDING,
  WORKER_ENTRY,
  WORKER_INTERFACE,
  WORKER_ITEMS_MAX,
  WORKER_NAME,
  WORKER_PATH,
} from "./worker"

function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}
function matches(v: unknown, p: RegExp): v is string {
  return (
    typeof v === "string" && p.test(v) && !Object.hasOwn(Object.prototype, v)
  )
}
const allowed = new Set([
  "$schema",
  "id",
  "name",
  "description",
  "version",
  "author",
  "repo",
  "category",
  "tags",
  "compatibility",
  "worker",
  "files",
  "dashboard",
])

// Run after ordinary metadata, file, database and unknown-field checks.
export function validateWorker(
  input: Record<string, unknown>,
  issues: ManifestIssue[],
): PluginWorker | undefined {
  const issue = (path: string, message: string) => {
    issues.push({ path, message })
  }
  for (const key of Object.keys(input))
    if (!allowed.has(key)) issue(key, "not supported in a Worker-only plugin")
  const w = input.worker
  if (!record(w)) {
    issue("worker", "expected a Worker object")
    return
  }
  if (
    !record(input.compatibility) ||
    input.compatibility.minApiVersion !== WORKER_API_VERSION
  )
    issue(
      "compatibility.minApiVersion",
      `Workers require plugin API ${WORKER_API_VERSION}`,
    )
  const file =
    Array.isArray(input.files) && input.files.length === 1
      ? input.files[0]
      : undefined
  if (
    !matches(w.entry, WORKER_ENTRY) ||
    !file ||
    file.name !== w.entry ||
    file.exec !== false ||
    file.vendored !== undefined ||
    typeof file.source !== "string" ||
    !file.source.endsWith(w.entry.slice(-3))
  )
    issue(
      "worker.entry",
      "declare one matching .js or .ts files[].name and source with exec: false and no vendored code",
    )
  const dashboard = input.dashboard as PluginManifest["dashboard"]
  if (
    dashboard &&
    (Object.keys(dashboard).some((key) => key !== "database") ||
      !dashboard.database)
  )
    issue("dashboard", "only dashboard.database is supported for a Worker")
  const tables = new Set(dashboard?.database?.tables.map((t) => t.name))
  function each(
    value: unknown,
    path: string,
    visit: (item: Record<string, unknown>, path: string) => void,
  ) {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.length > WORKER_ITEMS_MAX
    ) {
      issue(path, "expected 1–8 entries")
      return
    }
    value.forEach((entry, index) => {
      const item = `${path}[${index}]`
      if (!record(entry)) issue(item, "expected an object")
      else visit(entry, item)
    })
  }
  const bindings = new Map<string, Set<string>>()
  const services = new Set<string>()
  function service(
    item: Record<string, unknown>,
    path: string,
    provider: boolean,
  ) {
    if (
      !matches(item.interface, WORKER_INTERFACE) ||
      services.has(item.interface)
    )
      issue(
        `${path}.interface`,
        "expected a unique versioned interface such as orders.v1",
      )
    else services.add(item.interface)
    const names = new Set<string>()
    if (!provider) {
      if (!matches(item.binding, WORKER_BINDING) || bindings.has(item.binding))
        issue(`${path}.binding`, "expected a unique uppercase binding")
      else bindings.set(item.binding, names)
    }
    each(item.methods, `${path}.methods`, (method, p) => {
      if (!matches(method.name, WORKER_NAME) || names.has(method.name))
        issue(`${p}.name`, "expected a unique method name")
      else names.add(method.name)
      for (const key of ["request", "response"])
        if (!isWorkerShape(method[key]))
          issue(
            `${p}.${key}`,
            "expected 1–16 named string, integer or boolean fields",
          )
      if (provider) {
        if (method.effect !== "database.receipt")
          issue(`${p}.effect`, "only database.receipt is supported")
        if (typeof method.table !== "string" || !tables.has(method.table))
          issue(`${p}.table`, "expected a table declared in dashboard.database")
      }
    })
  }
  if (
    w.socket !== undefined &&
    (w.objects === undefined || !isWorkerSocket(w.socket))
  )
    issue(
      "worker.socket",
      "declare /rooms with the exact ROOMS protocol, methods and events",
    )
  if (w.objects !== undefined) {
    if (
      dashboard ||
      w.exports !== undefined ||
      w.imports !== undefined ||
      w.triggers !== undefined
    )
      issue(
        "worker.objects",
        "a room counter cannot declare a database, exports, imports or triggers",
      )
    const room =
      Array.isArray(w.objects) && w.objects.length === 1 && w.objects[0]
    if (!record(room)) issue("worker.objects", "expected one room namespace")
    else {
      const path = "worker.objects[0]"
      if (room.binding !== "ROOMS") issue(`${path}.binding`, "expected ROOMS")
      if (room.namespace !== "rooms")
        issue(`${path}.namespace`, "expected rooms")
      if (room.version !== 1 && room.version !== 2)
        issue(`${path}.version`, "expected room version 1 or 2")
      const v2 = room.version === 2
      if (
        !Array.isArray(room.methods) ||
        room.methods.length !== (v2 ? 2 : 1) ||
        room.methods[0] !== "increment" ||
        (v2 && room.methods[1] !== "decrement")
      )
        issue(
          `${path}.methods`,
          v2
            ? "expected increment and decrement"
            : "expected only the increment method",
        )
      if (room.alarms !== true)
        issue(`${path}.alarms`, "expected reset alarm support")
      if (
        isWorkerSocket(w.socket) &&
        w.socket.protocol !== (v2 ? ROOM_PROTOCOL_V2 : ROOM_PROTOCOL)
      )
        issue("worker.socket.protocol", "match the declared room version")
    }
  } else if (w.exports !== undefined) {
    if (w.triggers !== undefined || w.imports !== undefined)
      issue(
        "worker.exports",
        "a receipt provider cannot declare imports or triggers",
      )
    each(w.exports, "worker.exports", (item, p) => service(item, p, true))
  } else {
    if (dashboard)
      issue(
        "dashboard.database",
        "only a receipt provider may declare a database",
      )
    each(w.imports, "worker.imports", (item, p) => service(item, p, false))
    const secrets = new Set<string>()
    const paths = new Set<string>()
    each(w.triggers, "worker.triggers", (t, p) => {
      if (t.kind !== "webhook" || t.method !== "POST")
        issue(p, "only POST webhook triggers are supported")
      if (!matches(t.path, WORKER_PATH) || paths.has(t.path))
        issue(`${p}.path`, "expected a unique literal route such as /orders")
      else paths.add(t.path)
      if (t.input !== undefined && !isWorkerShape(t.input))
        issue(`${p}.input`, "expected a closed Worker request shape")
      if (t.secret !== undefined) {
        if (
          !matches(t.secret, WORKER_BINDING) ||
          bindings.has(t.secret) ||
          secrets.has(t.secret)
        )
          issue(
            `${p}.secret`,
            "expected a distinct uppercase verification binding",
          )
        else secrets.add(t.secret)
      }
      if (typeof t.binding !== "string" || !bindings.has(t.binding))
        issue(`${p}.binding`, "undeclared Worker binding")
      else if (
        typeof t.operation !== "string" ||
        !bindings.get(t.binding)?.has(t.operation)
      )
        issue(`${p}.operation`, "undeclared Worker method")
    })
  }
  if (!issues.length) return w as PluginWorker
}
