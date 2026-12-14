import type { Db } from "@open-bot/db"
import { HttpError } from "./http-error"

// Bounded per-user journal in the existing settings store. Never persist the
// request (which can contain secret settings) or the full installed manifest.
const LIMIT = 32
const epoch = crypto.randomUUID()
const active = new WeakMap<Db, Map<string, string>>()
export type InstallProgress = (step: string) => void
type Receipt = {
  id: string
  fingerprint: string
  epoch: string
  state: "running" | "completed" | "failed" | "unknown"
  step: string
  startedAt: number
  updatedAt: number
  httpStatus?: number
  result?: Record<string, unknown>
}

const key = (userId: string) => `plugin_install_receipts:${userId}`
function read(db: Db, userId: string): Receipt[] {
  return JSON.parse(db.getSetting(key(userId)) ?? "[]")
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
  const receipt: Receipt = {
    id,
    fingerprint,
    epoch,
    state: "running",
    step: "validating_request",
    startedAt: Date.now(),
    updatedAt: Date.now(),
  }
  save(db, userId, receipt)
  users.set(userId, id)
  const progress: InstallProgress = (step) => {
    receipt.step = step
    receipt.updatedAt = Date.now()
    save(db, userId, receipt)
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
          receipt.result = {
            plugin: {
              pluginId: plugin.pluginId,
              version: plugin.version,
              name: plugin.name,
              source: plugin.source,
              page: plugin.page,
              mcp: plugin.mcp,
              warnings: plugin.warnings ?? [],
              shortcuts: plugin.shortcuts,
              init: plugin.init
                ? { ok: (plugin.init as { ok: boolean }).ok }
                : null,
            },
          }
        } else receipt.result = result
      } catch (error) {
        receipt.state = "failed"
        receipt.httpStatus = error instanceof HttpError ? error.status : 500
        receipt.result = {
          error: error instanceof Error ? error.message : "install failed",
          code: error instanceof HttpError ? error.code : "install_failed",
        }
      } finally {
        receipt.updatedAt = Date.now()
        save(db, userId, receipt)
        users.delete(userId)
      }
    })
    .catch((error) =>
      console.error("install receipt persistence failed", error),
    )
  return response(receipt)
}
