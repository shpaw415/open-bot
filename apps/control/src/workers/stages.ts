// The host and the release verifier accept only these diagnostic labels.
export const workerStages = [
  "lookup",
  "queue",
  "capacity",
  "startup",
  "authorize",
  "invoke",
  "proposal",
  "ledger",
  "committed",
  "notified",
  "retired",
  "expired",
  "aborted",
] as const
export type WorkerStage = (typeof workerStages)[number]
