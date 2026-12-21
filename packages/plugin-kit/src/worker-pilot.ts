// Host dashboard contract. No guest code, authentication data or order input.
export type WorkerRef = { plugin: string; revision: string }
export type WorkerDelivery = { receipt: string; at: number }
export type RoomStatus = {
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
  placement?: { id: string; peers: string[]; health: string }
  cleanupPending: boolean
  socket?: true
  rooms?: RoomStatus[]
  route?: {
    path: string
    secured: boolean
    binding: string
    operation: string
    providers: WorkerRef[]
    grant?: { id: string; provider: WorkerRef }
  }
}
export type WorkerCandidate = {
  plugin: string
  version: string
  digest: string
  id: string
  parent: string | null
  namespace?: "rooms.v1"
  socket?: true
  connection?: string
}
export type WorkerOverview = {
  unavailable: number
  staged: WorkerCandidate[]
  installed: WorkerStatus[]
}
type RoomTarget = { target: WorkerRef; room: string; period: string }
export type WorkerCommand =
  | {
      op: "grantRoom"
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
  | (RoomTarget & { op: "increment"; eventId: string; amount: number })
  | (RoomTarget & { op: "replay"; after: number | null })
  | { op: "activate"; candidate: WorkerCandidate; operationId: string }
  | { op: "progress"; operationId: string }
  | { op: "bind"; target: WorkerRef; provider: WorkerRef }
  | { op: "revoke" | "receipts"; target: WorkerRef; grant: string }
  | { op: "share"; target: WorkerRef; grant: string; provider: WorkerRef }
  | {
      op: "dedicate" | "disconnect" | "rotate" | "clear" | "disable" | "resume"
      target: WorkerRef
      connection?: string
    }
