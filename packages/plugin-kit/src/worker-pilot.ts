// Host dashboard contract. No guest code, authentication data or order input.
export type WorkerRef = { plugin: string; revision: string }
export type WorkerDelivery = { receipt: string; at: number }
export type WorkerStatus = WorkerRef & {
  name: string
  version: string
  digest: string
  enabled: boolean
  blocked?: boolean
  placement?: { id: string; peers: string[]; health: string }
  cleanupPending: boolean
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
  connection?: string
}
export type WorkerOverview = {
  unavailable: number
  staged: WorkerCandidate[]
  installed: WorkerStatus[]
}
export type WorkerCommand =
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
