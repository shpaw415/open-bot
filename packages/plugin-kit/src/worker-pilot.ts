// Host dashboard contract. No guest code, authentication data or order input.
export type WorkerRef = { plugin: string; revision: string }
export type WorkerDelivery = { receipt: string; at: number }
export type RoomStatus = {
  version?: 1 | 2
  decrement?: boolean
  live?: { connections: { id: string; backlog: number }[] }
  room: string
  period: string | null
  approval: string
  granted: boolean
  floor: number | null
  alarms: boolean
  status: "scheduled" | "paused" | "failed" | null
  due: number | null
  attempts: number
}
export type WorkerStatus = WorkerRef & {
  name: string
  version: string
  digest: string
  enabled: boolean
  blocked?: boolean
  placement?: {
    id: string
    peers: string[]
    health: string
    recentFailure?: true
  }
  cleanupPending: boolean
  socket?: true
  roomVersion?: 1 | 2
  rooms?: RoomStatus[]
  route?: {
    path: string
    interface?: string
    secret?: string
    tables?: Record<string, string>
    secured: boolean
    binding: string
    operation: string
    providers: WorkerRef[]
    grant?: { id: string; provider: WorkerRef }
  }
}
// The dashboard echoes the scope it displayed. Older clients only know orders.
export function workerDisclosure(
  route: NonNullable<WorkerStatus["route"]>,
  provider: WorkerRef,
) {
  if (!route.secret) return undefined
  return {
    path: route.path,
    secret: route.secret,
    binding: route.binding,
    interface: route.interface,
    operation: route.operation,
    effect: "database.receipt",
    table: route.tables?.[provider.plugin],
  }
}
export type WorkerCandidate = {
  plugin: string
  version: string
  digest: string
  id: string
  parent: string | null
  namespace?: "rooms.v1" | "rooms.v2"
  socket?: true
  connection?: string
}
export type WorkerSource = {
  council: string
  upload?: { manifest: string; filename: string; source: string }
}
export type WorkerPreview = {
  plugin: string
  version: string
  revision: string
  digest: string
  parent: string | null
  role: "webhook" | "provider" | "orders" | "ledger" | "rooms" | "live"
}
export type WorkerDiscard = { plugin: string; id: string; digest: string }
export type WorkerAlert =
  | "validation"
  | "commit"
  | "deployment"
  | "interrupted"
  | "blocked"
  | "cleanup"
  | "quota"
  | "dispatch"
  | "alarm"
  | "runner"
export type WorkerOperations = {
  alerts: WorkerAlert[]
  calls: number
  starts: number
  failures: number
  maxQueueMs: number
  refusals: Record<
    "calls" | "starts" | "queue" | "site" | "http" | "sockets" | "storage",
    number
  >
  queued: number
  reservations: number
  reservedMiB: number
  workingBytes: number | null
  cleanupFailed: number
  limits: {
    calls: number
    starts: number
    queued: number
    reservations: number
  }
  groups: number
  draining: number
  sockets: number
  backlogBytes: number
  storage: {
    bundleBytes: number
    ledgerBytes: number | null
    rooms: number
    entries: number
    failedAlarms: number
  }
}
export type WorkerOverview = {
  operations?: WorkerOperations
  latest?: { id: string; state: "unknown" | "running" | "failed" | "completed" }
  discardable?: WorkerDiscard[]
  previous?: WorkerCandidate[]
  unavailable: number
  staged: WorkerCandidate[]
  installed: WorkerStatus[]
}
type RoomTarget = { target: WorkerRef; room: string; period: string }
export type WorkerCommand =
  | { op: "inspect"; source: WorkerSource }
  | { op: "stage"; source: WorkerSource; preview: WorkerPreview }
  | { op: "discard"; candidate: WorkerDiscard }
  | { op: "rollback"; candidate: WorkerCandidate; operationId: string }
  | { op: "remove"; target: WorkerRef; digest: string }
  | {
      op: "grantRoom"
      version?: 2
      from?: 1 | 2 | null
      decrement?: boolean
      target: WorkerRef
      room: string
      period: string | null
      alarms: boolean
      approval: string | null
    }
  | (RoomTarget & { op: "disconnectRoom"; connection: string })
  | (RoomTarget & { op: "revokeRoom" })
  | {
      op: "cancelAlarm"
      target: WorkerRef
      room: string
      period: string | null
      approval: string
    }
  | (RoomTarget & {
      op: "increment" | "decrement"
      eventId: string
      amount: number
    })
  | (RoomTarget & { op: "replay"; after: number | null })
  | { op: "activate"; candidate: WorkerCandidate; operationId: string }
  | { op: "progress"; operationId: string }
  | {
      op: "bind"
      target: WorkerRef
      provider: WorkerRef
      disclosure?: ReturnType<typeof workerDisclosure>
    }
  | { op: "revoke" | "receipts"; target: WorkerRef; grant: string }
  | { op: "share"; target: WorkerRef; grant: string; provider: WorkerRef }
  | {
      op:
        | "drain"
        | "dedicate"
        | "disconnect"
        | "rotate"
        | "clear"
        | "disable"
        | "resume"
      target: WorkerRef
      connection?: string
    }
