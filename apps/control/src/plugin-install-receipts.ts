import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"
import {
  ArtifactTransferError,
  type ArtifactTransferProgress,
} from "./plugin-artifact"

// Bounded per-user journal in the existing settings store. Never persist the
// request (which can contain secret settings) or the full installed manifest.
const LIMIT = 32
const PROGRESS_PERSIST_INTERVAL_MS = 400
const epoch = crypto.randomUUID()
const active = new WeakMap<Db, Map<string, string>>()

export type InstallResumeTarget = {
  pluginId: string
  version: string
  reviewDigest: string
  allowUnreviewed?: boolean
}

export type InstallProgress = {operationId?: string} & ((
  step: string,
  transfer?: ArtifactTransferProgress,
) => void)

type Receipt = {
  id: string
  fingerprint: string
  epoch: string
  state: "running" | "completed" | "failed" | "unknown"
  step: string
  startedAt: number
  updatedAt: number
  httpStatus?: number
  transfer?: ArtifactTransferProgress
  resumeTarget?: InstallResumeTarget
  result?: Record<string, unknown>
}

function extractResumeTarget(
  body: Record<string, unknown>,
): InstallResumeTarget | undefined {
  if (body.local === true || body.path) return undefined
  const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : ""
  const version = typeof body.version === "string" ? body.version.trim() : ""
  const reviewDigest =
    typeof body.reviewDigest === "string" ? body.reviewDigest.trim() : ""
  if (!pluginId || !version || !/^[a-f0-9]{64}$/.test(reviewDigest)) {
    return undefined
  }
  return {
    pluginId,
    version,
    reviewDigest,
    ...(body.allowUnreviewed === true ? { allowUnreviewed: true } : {}),
  }
}

const key = (userId: string) => `plugin_install_receipts:${userId}`
function read(db: Db, userId: string): Receipt[] {
  const raw = db.getSetting(key(userId))
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as Receipt[]) : []
  } catch {
    return []
  }
}
function save(db: Db, userId: string, receipt: Receipt) {
  const rows = read(db, userId).filter((row) => row.id !== receipt.id)
  rows.push(receipt)
  db.setSetting(key(userId), JSON.stringify(rows.slice(-LIMIT)))
}
function response(receipt: Receipt) {
  const { fingerprint: _, epoch: __, result, ...operation } = receipt
  return Response.json(
    { ...result, operation },
    {
      status: receipt.state === "running" ? 202 : 200,
      headers: { "cache-control": "no-store" },
    },
  )
}

// Only Worker operations are visible to the protected deployment panel.
// The journal can survive a crash on either side of the atomic promotion.
export function workerOperation(db: Db, userId: string, id?: string) {
  const row = read(db, userId)
    .reverse()
    .find((r) => r.step === "activating_worker" && (!id || r.id === id))
  if (!row) return
  return {
    id: row.id,
    failure:
      row.state !== "failed"
        ? undefined
        : row.result?.code === "worker_commit"
          ? ("commit" as const)
          : row.result?.code === "worker_validation"
            ? ("validation" as const)
            : ("deployment" as const),
    state:
      row.state === "running" && row.epoch !== epoch
        ? ("unknown" as const)
        : row.state,
  }
}

export function installationState(db:Db,user:string,id?:string){
  if(!id)return "completed"
  const item=read(db,user).find(r=>r.id===id)
  return !item || item.state==="running" && item.epoch!==epoch ? "unknown":item.state
}

export function installReceipt(db: Db, userId: string, id: string) {
  const receipt = read(db, userId).find((row) => row.id === id)
  if (!receipt)
    return Response.json(
      {
        error: "install receipt not found; completion is not verified",
        code: "install_receipt_missing",
      },
      { status: 404 },
    )
  if (receipt.state === "running" && receipt.epoch !== epoch) {
    receipt.state = "unknown"
    if (
      receipt.transfer?.phase === "downloading" ||
      receipt.transfer?.phase === "verifying_integrity"
    ) {
      receipt.transfer = {
        ...receipt.transfer,
        phase: "interrupted",
        resumable:
          receipt.transfer.downloadedBytes > 0 && receipt.transfer.resumable,
      }
    }
    receipt.result = {
      error:
        "control plane restarted during install; inspect the last step and installed plugin before explicitly retrying",
      code: "install_interrupted",
    }
    save(db, userId, receipt)
  }
  return response(receipt)
}

export function startInstall(
  db: Db,
  userId: string,
  id: string,
  body: Record<string, unknown>,
  run: (progress: InstallProgress) => Promise<Response>,
  initialStep:
    | "activating_worker"
    | "validating_request" = "validating_request",
  completed?:()=>void,
): Response {
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(id))
    return Response.json(
      { error: "invalid install operationId" },
      { status: 400 },
    )
  const fingerprint = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(body))
    .digest("hex")
  const prior = read(db, userId).find((row) => row.id === id)
  if (prior) {
    if (prior.fingerprint !== fingerprint)
      return Response.json(
        { error: "operationId already belongs to another install" },
        { status: 409 },
      )
    return installReceipt(db, userId, id)
  }
  let users = active.get(db)
  if (!users) {
    users = new Map()
    active.set(db, users)
  }
  const busy = users.get(userId)
  if (busy)
    return Response.json(
      {
        error: `an install is already running; inspect ob-plugin install-status ${busy}`,
        code: "install_busy",
        operationId: busy,
      },
      { status: 409 },
    )
  const resumeTarget = extractResumeTarget(body)
  const receipt: Receipt = {
    id,
    fingerprint,
    epoch,
    state: "running",
    step: initialStep,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ...(resumeTarget ? { resumeTarget } : {}),
  }
  save(db, userId, receipt)
  users.set(userId, id)
  let lastSavedAt = Date.now()
  const progress: InstallProgress = (step, transfer) => {
    const stepChanged = receipt.step !== step
    const phaseChanged =
      transfer !== undefined && receipt.transfer?.phase !== transfer.phase
    receipt.step = step
    if (transfer !== undefined) receipt.transfer = transfer
    const now = Date.now()
    receipt.updatedAt = now
    if (
      stepChanged ||
      phaseChanged ||
      now - lastSavedAt >= PROGRESS_PERSIST_INTERVAL_MS
    ) {
      save(db, userId, receipt)
      lastSavedAt = now
    }
  }
  // Start only after publishing the durable receipt. A lost HTTP response or
  // caller timeout cannot cancel the job or cause a second mutation.
  void Promise.resolve()
    .then(async () => {
      try {
        const res = await run(progress)
        const result = (await res.json()) as Record<string, unknown>
        receipt.httpStatus = res.status
        receipt.state = res.ok && !!result.plugin ? "completed" : "failed"
        if (receipt.state === "completed") {
          const plugin = result.plugin as Record<string, unknown>
          const existingWarnings = Array.isArray(plugin.warnings)
            ? [...plugin.warnings]
            : []
          if (
            typeof result.warning === "string" &&
            result.warning.trim() &&
            !existingWarnings.includes(result.warning)
          ) {
            existingWarnings.push(result.warning)
          }
          receipt.result = {
            plugin: {
              pluginId: plugin.pluginId,
              version: plugin.version,
              name: plugin.name,
              source: plugin.source,
              page: plugin.page,
              mcp: plugin.mcp,
              warnings: existingWarnings,
              shortcuts: plugin.shortcuts,
              init: plugin.init
                ? { ok: (plugin.init as { ok: boolean }).ok }
                : null,
            },
            ...(typeof result.securityStatus === "string"
              ? { securityStatus: result.securityStatus }
              : {}),
            ...(typeof result.warning === "string"
              ? { warning: result.warning }
              : {}),
          }
        } else receipt.result = result
      } catch (error) {
        receipt.state = "failed"
        receipt.httpStatus = error instanceof HttpError ? error.status : 500
        if (error instanceof ArtifactTransferError) {
          receipt.transfer = error.transfer
        }
        receipt.result = {
          error: error instanceof Error ? error.message : "install failed",
          code: error instanceof HttpError ? error.code : "install_failed",
          ...(error instanceof ArtifactTransferError
            ? { transfer: error.transfer }
            : {}),
        }
      } finally {
        receipt.updatedAt = Date.now()
        save(db, userId, receipt)
        users.delete(userId)
        if(receipt.state==="completed")completed?.()
      }
    })
    .catch((error) =>
      console.error("install receipt persistence failed", error),
    )
  return response(receipt)
}
